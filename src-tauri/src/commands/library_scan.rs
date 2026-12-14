use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::ipc::Channel;

use crate::commands::client::with_connection;
use crate::commands::path::DevicePath;
use crate::error::{FlipperError, Result};
use crate::flipper::client::FlipperClient;
use crate::flipper::connection_actor::ConnectionHandle;
use crate::flipper::library_walk::{self, DirectoryIndex, IndexedDirectory, IndexedFile};
use crate::flipper::storage;

/// At most this many directory-list RPCs execute in one actor job. Returning
/// to the async command between batches lets queued telemetry and UI work run.
const DIRECTORY_BATCH_SIZE: usize = 4;
/// File parsing can include a timestamp plus body read, so keep this batch
/// deliberately small as well.
const FILE_BATCH_SIZE: usize = 4;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgressEvent {
    pub operation_id: u64,
    pub scanned: u32,
    pub total: u32,
    pub current_path: String,
}

type ScanBatch<E> = fn(&mut FlipperClient, &[IndexedFile], &HashMap<String, E>) -> Result<Vec<E>>;

#[derive(Clone, Debug)]
struct PendingDirectory {
    path: DevicePath,
    root: DevicePath,
    is_root: bool,
}

#[derive(Clone, Debug)]
struct ListedEntry {
    name: String,
    file_type: i32,
    size: u32,
    md5: String,
}

struct DirectoryIndexBuilder {
    pending: VecDeque<PendingDirectory>,
    excluded: Vec<String>,
    seen_directories: HashSet<String>,
    seen_files: HashSet<String>,
    index: DirectoryIndex,
    unavailable_root_is_empty: bool,
}

impl DirectoryIndexBuilder {
    fn new(
        roots: Vec<DevicePath>,
        excluded: Vec<DevicePath>,
        unavailable_root_is_empty: bool,
    ) -> Self {
        let pending = roots
            .into_iter()
            .map(|root| PendingDirectory {
                path: root.clone(),
                root,
                is_root: true,
            })
            .collect();
        Self {
            pending,
            excluded: excluded.into_iter().map(DevicePath::into_string).collect(),
            seen_directories: HashSet::new(),
            seen_files: HashSet::new(),
            index: DirectoryIndex::default(),
            unavailable_root_is_empty,
        }
    }

    fn is_finished(&self) -> bool {
        self.pending.is_empty()
    }

    fn process_batch_with<F>(&mut self, max_directories: usize, mut list: F) -> Result<Vec<String>>
    where
        F: FnMut(&DevicePath) -> Result<Vec<ListedEntry>>,
    {
        let mut visited = Vec::new();
        for _ in 0..max_directories {
            let Some(pending) = self.pending.pop_front() else {
                break;
            };
            if library_walk::is_excluded(pending.path.as_str(), &self.excluded)
                || !self
                    .seen_directories
                    .insert(pending.path.as_str().to_owned())
            {
                continue;
            }
            let entries = match list(&pending.path) {
                Ok(entries) => entries,
                Err(error) if pending.is_root && self.unavailable_root_is_empty => {
                    tracing::warn!(
                        ?error,
                        root = %pending.path,
                        "optional library root unavailable; skipping"
                    );
                    visited.push(pending.path.into_string());
                    continue;
                }
                Err(error) => return Err(error),
            };

            let entry_count = entries.len() as u32;
            let mut largest_file: Option<IndexedFile> = None;
            for entry in entries {
                let child = pending.path.join_child(&entry.name)?;
                if library_walk::is_excluded(child.as_str(), &self.excluded) {
                    continue;
                }
                if entry.file_type == 1 {
                    self.pending.push_back(PendingDirectory {
                        path: child,
                        root: pending.root.clone(),
                        is_root: false,
                    });
                    continue;
                }
                let path = child.into_string();
                let file = IndexedFile {
                    path: path.clone(),
                    root: pending.root.to_string(),
                    size: entry.size,
                    md5: (!entry.md5.trim().is_empty()).then_some(entry.md5),
                };
                if largest_file
                    .as_ref()
                    .is_none_or(|largest| file.size > largest.size)
                {
                    largest_file = Some(file.clone());
                }
                if self.seen_files.insert(path) {
                    self.index.files.push(file);
                }
            }
            self.index.directories.push(IndexedDirectory {
                path: pending.path.to_string(),
                entry_count,
                largest_file,
            });
            visited.push(pending.path.into_string());
        }
        Ok(visited)
    }

    fn finish(self) -> DirectoryIndex {
        self.index
    }
}

/// Build the shared directory index without monopolizing the connection actor.
/// Every returned child path has crossed the typed `DevicePath::join_child`
/// boundary before it becomes a string in the reusable index.
pub async fn build_directory_index<F>(
    owner: Arc<Mutex<Option<ConnectionHandle>>>,
    roots: Vec<DevicePath>,
    excluded: Vec<DevicePath>,
    unavailable_root_is_empty: bool,
    cancelled: Arc<AtomicBool>,
    mut on_directory: F,
) -> Result<DirectoryIndex>
where
    F: FnMut(u32, &str) + Send,
{
    let mut builder = DirectoryIndexBuilder::new(roots, excluded, unavailable_root_is_empty);
    let mut visited_total = 0u32;
    while !builder.is_finished() {
        if cancelled.load(Ordering::Acquire) {
            return Err(FlipperError::TransferCancelled);
        }
        let (next, visited) = with_connection(Arc::clone(&owner), move |client| {
            let visited = builder.process_batch_with(DIRECTORY_BATCH_SIZE, |path| {
                storage::storage_list(client, path.as_str()).map(|entries| {
                    entries
                        .into_iter()
                        .map(|entry| ListedEntry {
                            name: entry.name,
                            file_type: entry.r#type,
                            size: entry.size,
                            md5: entry.md5sum,
                        })
                        .collect()
                })
            })?;
            Ok((builder, visited))
        })
        .await?;
        builder = next;
        for path in visited {
            visited_total = visited_total.saturating_add(1);
            on_directory(visited_total, &path);
        }
        tokio::task::yield_now().await;
    }
    Ok(builder.finish())
}

/// Shared bounded scanner used by Sub-GHz, infrared, NFC, RFID, BadUSB, and
/// apps. Library-specific code only filters indexed files and parses a batch;
/// recursive traversal and actor yielding live here once.
#[allow(clippy::too_many_arguments)]
pub async fn run_library_scan<E>(
    owner: Arc<Mutex<Option<ConnectionHandle>>>,
    cancelled: Arc<AtomicBool>,
    operation_id: u64,
    on_progress: Channel<ScanProgressEvent>,
    roots: Vec<DevicePath>,
    excluded: Vec<DevicePath>,
    unavailable_root_is_empty: bool,
    cached: Option<Vec<E>>,
    key_of: fn(&E) -> &str,
    accepts: fn(&IndexedFile) -> bool,
    scan_batch: ScanBatch<E>,
) -> Result<Vec<E>>
where
    E: Send + Sync + 'static,
{
    let cached = cached
        .unwrap_or_default()
        .into_iter()
        .map(|entry| {
            let key = DevicePath::try_from(key_of(&entry))?.into_string();
            Ok((key, entry))
        })
        .collect::<Result<HashMap<_, _>>>()?;
    let index = build_directory_index(
        Arc::clone(&owner),
        roots,
        excluded,
        unavailable_root_is_empty,
        Arc::clone(&cancelled),
        |_, _| {},
    )
    .await?;
    let files = index.files.into_iter().filter(accepts).collect::<Vec<_>>();
    let total = files.len() as u32;
    let cached = Arc::new(cached);
    let mut entries = Vec::with_capacity(files.len());
    let mut scanned = 0u32;

    for chunk in files.chunks(FILE_BATCH_SIZE) {
        if cancelled.load(Ordering::Acquire) {
            return Err(FlipperError::TransferCancelled);
        }
        let batch = chunk.to_vec();
        for (offset, file) in batch.iter().enumerate() {
            let _ = on_progress.send(ScanProgressEvent {
                operation_id,
                scanned: scanned.saturating_add(offset as u32),
                total,
                current_path: file.path.clone(),
            });
        }
        let cached_for_batch = Arc::clone(&cached);
        let mut parsed = with_connection(Arc::clone(&owner), move |client| {
            scan_batch(client, &batch, &cached_for_batch)
        })
        .await?;
        entries.append(&mut parsed);
        scanned = scanned.saturating_add(chunk.len() as u32);
        tokio::task::yield_now().await;
    }
    let _ = on_progress.send(ScanProgressEvent {
        operation_id,
        scanned: total,
        total,
        current_path: String::new(),
    });
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn entry(name: &str, file_type: i32, size: u32) -> ListedEntry {
        ListedEntry {
            name: name.into(),
            file_type,
            size,
            md5: String::new(),
        }
    }

    #[test]
    fn index_batches_are_bounded_and_allow_interleaving() {
        let mut tree = HashMap::from([
            (
                "/ext/nfc".to_string(),
                vec![entry("a", 1, 0), entry("root.nfc", 0, 4)],
            ),
            ("/ext/nfc/a".to_string(), vec![entry("nested.nfc", 0, 8)]),
        ]);
        let mut builder = DirectoryIndexBuilder::new(
            vec![DevicePath::try_from("/ext/nfc").unwrap()],
            vec![],
            false,
        );
        let first = builder
            .process_batch_with(1, |path| Ok(tree.remove(path.as_str()).unwrap()))
            .unwrap();
        assert_eq!(first, ["/ext/nfc"]);
        assert!(!builder.is_finished());
        let observed_between_batches = "telemetry-ran";
        let second = builder
            .process_batch_with(1, |path| Ok(tree.remove(path.as_str()).unwrap()))
            .unwrap();
        assert_eq!(observed_between_batches, "telemetry-ran");
        assert_eq!(second, ["/ext/nfc/a"]);
        let index = builder.finish();
        assert_eq!(index.directories.len(), 2);
        assert_eq!(index.files.len(), 2);
    }

    #[test]
    fn malformed_device_child_never_enters_the_index() {
        let mut builder = DirectoryIndexBuilder::new(
            vec![DevicePath::try_from("/ext/nfc").unwrap()],
            vec![],
            false,
        );
        let result = builder.process_batch_with(1, |_| Ok(vec![entry("../escape.nfc", 0, 1)]));
        assert!(result.is_err());
        assert!(builder.index.files.is_empty());
    }

    #[test]
    fn overlapping_roots_are_deduplicated_by_canonical_path() {
        let mut builder = DirectoryIndexBuilder::new(
            vec![
                DevicePath::try_from("/ext/apps").unwrap(),
                DevicePath::try_from("/ext/apps/Tools").unwrap(),
            ],
            vec![],
            false,
        );
        builder
            .process_batch_with(4, |path| match path.as_str() {
                "/ext/apps" => Ok(vec![entry("Tools", 1, 0)]),
                "/ext/apps/Tools" => Ok(vec![entry("demo.fap", 0, 5)]),
                _ => unreachable!(),
            })
            .unwrap();
        assert_eq!(builder.finish().files.len(), 1);
    }
}
