//! Application library scanning.
//!
//! Walks one or more roots (default `/ext/apps`, plus any user-configured
//! extra dirs) recursively, collects `.fap` files, and returns lightweight
//! [`AppEntry`] records. Unlike the SubGhz / IR scans we don't read the
//! file body — metadata parsing from the ELF-embedded FAP manifest would
//! be a separate, heavier pass. Filename + parent-dir + size is enough to
//! drive the library table today.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::flipper::client::FlipperClient;
use crate::flipper::library_walk;
use crate::flipper::storage;

/// Metadata for a single `.fap` on the device.
///
/// `category` is the name of the immediate parent directory (e.g.
/// `/ext/apps/Tools/foo.fap` → `Some("Tools")`). Apps sitting loose at
/// `/ext/apps/foo.fap` come back with `None` — the UI can show those
/// under a synthetic "Uncategorized" bucket.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AppEntry {
    #[serde(deserialize_with = "crate::commands::path::deserialize_device_path_string")]
    pub path: String,
    /// Filename without the `.fap` suffix.
    pub name: String,
    pub category: Option<String>,
    pub size: u32,
    /// Parent root the scan discovered this app under (e.g. `/ext/apps`).
    #[serde(deserialize_with = "crate::commands::path::deserialize_device_path_string")]
    pub root: String,
    #[serde(default)]
    pub mtime: Option<u32>,
    #[serde(default)]
    pub md5: Option<String>,
}

/// Scan a set of roots for `.fap` files and return a deduped list.
///
/// Dedupe key is the full path — if the same file appears via two
/// overlapping roots (e.g. the user added `/ext/apps/Tools` as an extra
/// dir when `/ext/apps` is already scanned), we keep the first discovery.
pub fn scan_index_batch(
    client: &mut FlipperClient,
    files: &[library_walk::IndexedFile],
    cached: &HashMap<String, AppEntry>,
) -> Result<Vec<AppEntry>> {
    let mut entries = Vec::with_capacity(files.len());
    for file in files {
        let current_mtime = storage::storage_timestamp(client, &file.path).ok();
        if let Some(cached_entry) = cached.get(&file.path) {
            if library_walk::cache_is_fresh(
                cached_entry.mtime,
                cached_entry.size,
                cached_entry.md5.as_deref(),
                current_mtime,
                file,
                library_walk::CacheIntegrity::TimestampSizeAndMd5,
            ) {
                let mut hit = cached_entry.clone();
                hit.mtime = current_mtime;
                hit.size = file.size;
                hit.md5 = file.md5.clone();
                hit.root = file.root.clone();
                entries.push(hit);
                continue;
            }
        }
        let name = library_walk::file_basename(&file.path)
            .strip_suffix_ignore_case(".fap")
            .unwrap_or_else(|| library_walk::file_basename(&file.path).to_string());
        let category = parent_dir_name(&file.path, &file.root);
        entries.push(AppEntry {
            path: file.path.clone(),
            name,
            category,
            size: file.size,
            root: file.root.clone(),
            mtime: current_mtime,
            md5: file.md5.clone(),
        });
    }
    Ok(entries)
}

/// Parse a specific list of `.fap` paths without walking any directory.
///
/// Used by the upload-completion path so freshly-installed apps can be merged
/// into the library view without re-walking the apps roots. The matching root
/// is picked as the longest path-prefix from `roots` that contains the file;
/// paths that match no root are dropped.
pub fn parse_paths(
    client: &mut FlipperClient,
    paths: &[String],
    roots: &[String],
) -> Result<Vec<AppEntry>> {
    let normalized_roots: Vec<String> = roots
        .iter()
        .map(|r| r.trim_end_matches('/').to_string())
        .filter(|r| !r.is_empty())
        .collect();

    let mut entries = Vec::with_capacity(paths.len());

    for path in paths {
        if !library_walk::has_extension_ci(path, ".fap") {
            continue;
        }
        let stat = match storage::storage_stat(client, path) {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(?e, %path, "skipping unstattable .fap path");
                continue;
            }
        };
        if stat.r#type == 1 {
            continue;
        }

        let Some(root) = pick_root(path, &normalized_roots) else {
            tracing::warn!(%path, "no matching apps root, skipping");
            continue;
        };

        let mtime = storage::storage_timestamp(client, path).ok();
        let name = library_walk::file_basename(path)
            .strip_suffix_ignore_case(".fap")
            .unwrap_or_else(|| library_walk::file_basename(path).to_string());
        let category = parent_dir_name(path, &root);

        entries.push(AppEntry {
            path: path.clone(),
            name,
            category,
            size: stat.size,
            root,
            mtime,
            md5: (!stat.md5sum.trim().is_empty()).then_some(stat.md5sum),
        });
    }

    Ok(entries)
}

fn pick_root(path: &str, roots: &[String]) -> Option<String> {
    roots
        .iter()
        .filter(|r| path == r.as_str() || path.starts_with(&format!("{r}/")))
        .max_by_key(|r| r.len())
        .cloned()
}

/// The immediate parent directory name, unless the parent *is* the root.
/// `/ext/apps/Tools/foo.fap` under root `/ext/apps` → `Some("Tools")`
/// `/ext/apps/foo.fap`       under root `/ext/apps` → `None`
fn parent_dir_name(path: &str, root: &str) -> Option<String> {
    let root = root.trim_end_matches('/');
    let parent = path.rsplit_once('/').map(|(p, _)| p)?;
    if parent == root {
        return None;
    }
    parent.rsplit_once('/').map(|(_, n)| n.to_string())
}

/// Small helper to avoid pulling in `heck` or writing ad-hoc slicing inline.
trait StripSuffixIgnoreCase {
    fn strip_suffix_ignore_case(&self, suffix: &str) -> Option<String>;
}
impl StripSuffixIgnoreCase for str {
    fn strip_suffix_ignore_case(&self, suffix: &str) -> Option<String> {
        if self.len() < suffix.len() {
            return None;
        }
        let (head, tail) = self.split_at(self.len() - suffix.len());
        if tail.eq_ignore_ascii_case(suffix) {
            Some(head.to_string())
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parent_dir_name_unnested() {
        assert_eq!(parent_dir_name("/ext/apps/foo.fap", "/ext/apps"), None);
    }

    #[test]
    fn parent_dir_name_nested() {
        assert_eq!(
            parent_dir_name("/ext/apps/Tools/foo.fap", "/ext/apps"),
            Some("Tools".into())
        );
    }

    #[test]
    fn parent_dir_name_deeply_nested() {
        assert_eq!(
            parent_dir_name("/ext/apps/Games/Chess/chess.fap", "/ext/apps"),
            Some("Chess".into())
        );
    }

    #[test]
    fn strip_suffix_ignore_case_works() {
        assert_eq!(
            "foo.FAP".strip_suffix_ignore_case(".fap"),
            Some("foo".into())
        );
        assert_eq!(
            "foo.fap".strip_suffix_ignore_case(".FAP"),
            Some("foo".into())
        );
        assert_eq!("foo.txt".strip_suffix_ignore_case(".fap"), None);
    }

    #[test]
    fn exclusion_logic() {
        let excluded = vec!["/ext/apps/Debug".to_string()];
        assert!(library_walk::is_excluded("/ext/apps/Debug", &excluded));
        assert!(library_walk::is_excluded(
            "/ext/apps/Debug/x.fap",
            &excluded
        ));
        assert!(!library_walk::is_excluded("/ext/apps/Debugger", &excluded));
        assert!(!library_walk::is_excluded(
            "/ext/apps/Tools/x.fap",
            &excluded
        ));
    }

    #[test]
    fn fap_extension_match() {
        assert!(library_walk::has_extension_ci("foo.fap", ".fap"));
        assert!(library_walk::has_extension_ci("foo.FAP", ".fap"));
        assert!(!library_walk::has_extension_ci("foo.txt", ".fap"));
        assert!(!library_walk::has_extension_ci("fap", ".fap"));
        assert!(library_walk::has_extension_ci("a.fap", ".fap"));
    }
}
