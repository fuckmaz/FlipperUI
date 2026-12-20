//! Backend foundation for device backup and recovery.
//!
//! A backup is a directory bundle containing `manifest.json` and streamed file
//! payloads below `files/`. The bundle is assembled in an operation-owned
//! sibling directory. Publication uses an exclusive destination-directory
//! claim and an incomplete marker: existing paths are never replaced, and a
//! failed staged publication remains visibly incomplete instead of appearing
//! restorable. Restore support intentionally starts with a read-only preview:
//! it validates the complete local bundle, inspects current device entries,
//! and reports every action/conflict without issuing writes.

pub mod restore;

use std::cell::RefCell;
use std::collections::{BTreeMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{ipc::Channel, State};

use crate::commands::client::with_connection;
use crate::commands::path::DevicePath;
use crate::error::{FlipperError, Result};
use crate::flipper::client::FlipperClient;
use crate::flipper::storage;
use crate::operation::{require_cancelled, CommitOutcome, OperationName, ProgressTracker};
use crate::state::AppState;

const BACKUP_SCHEMA_VERSION: u32 = 1;
const MANIFEST_FILE_NAME: &str = "manifest.json";
const FILES_DIRECTORY: &str = "files";
const INCOMPLETE_MARKER_FILE_NAME: &str = ".flipperui-backup-incomplete";
const MAX_BACKUP_ROOTS: usize = 3;
const MAX_BACKUP_ENTRIES: usize = 100_000;
const MAX_DEVICE_PATH_BYTES: usize = 4_096;
const MAX_MANIFEST_BYTES: u64 = 16 * 1024 * 1024;
const HASH_BUFFER_BYTES: usize = 64 * 1024;
const TEMP_CREATE_ATTEMPTS: u32 = 64;
const STORAGE_NOT_EXIST_STATUS: i32 = 7;
const TEMP_OWNER_MARKER_FILE_NAME: &str = ".flipperui-temp-owner";

static TEMP_OWNER_NONCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BackupEntryKind {
    Directory,
    File,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BackupManifestEntry {
    kind: BackupEntryKind,
    device_path: DevicePath,
    relative_path: String,
    size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_md5: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BackupManifest {
    schema_version: u32,
    backup_id: String,
    created_at_unix_ms: u64,
    roots: Vec<DevicePath>,
    entries: Vec<BackupManifestEntry>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryStage {
    Scan,
    Backup,
    Verify,
    Preview,
    Restore,
    Done,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryProgress {
    operation_id: u64,
    stage: RecoveryStage,
    completed: u64,
    total: u64,
    percent: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackupSummary {
    schema_version: u32,
    backup_id: String,
    destination_path: String,
    roots: Vec<DevicePath>,
    entry_count: usize,
    file_count: usize,
    directory_count: usize,
    total_bytes: u64,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RestoreActionKind {
    CreateDirectory,
    KeepDirectory,
    CreateFile,
    SkipIdentical,
    OverwriteFile,
    TypeConflict,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RestoreAction {
    #[serde(skip)]
    existing: Option<DeviceSnapshot>,
    device_path: DevicePath,
    entry_kind: BackupEntryKind,
    action: RestoreActionKind,
    conflict: bool,
    reason: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RestorePreview {
    preview_id: u64,
    schema_version: u32,
    backup_id: String,
    dry_run: bool,
    actions: Vec<RestoreAction>,
    create_count: usize,
    overwrite_count: usize,
    skip_count: usize,
    conflict_count: usize,
}

#[derive(Debug, Clone)]
struct PlannedEntry {
    kind: BackupEntryKind,
    device_path: DevicePath,
    size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct DeviceSnapshot {
    kind: BackupEntryKind,
    size: u64,
    md5: Option<String>,
}

trait PreviewDevice {
    fn inspect(&mut self, path: &DevicePath) -> Result<Option<DeviceSnapshot>>;
}

struct FlipperPreviewDevice<'a> {
    client: &'a mut FlipperClient,
}

impl PreviewDevice for FlipperPreviewDevice<'_> {
    fn inspect(&mut self, path: &DevicePath) -> Result<Option<DeviceSnapshot>> {
        let entry = match storage::storage_stat(self.client, path) {
            Ok(entry) => entry,
            Err(FlipperError::Rpc { status, .. }) if status == STORAGE_NOT_EXIST_STATUS => {
                return Ok(None)
            }
            Err(error) => return Err(error),
        };
        match entry.r#type {
            0 => {
                let md5 = storage::storage_md5sum(self.client, path)?;
                if !is_hex_digest(&md5, 32) {
                    return Err(FlipperError::UnexpectedResponse);
                }
                Ok(Some(DeviceSnapshot {
                    kind: BackupEntryKind::File,
                    size: entry.size as u64,
                    md5: Some(md5.to_ascii_lowercase()),
                }))
            }
            1 => Ok(Some(DeviceSnapshot {
                kind: BackupEntryKind::Directory,
                size: 0,
                md5: None,
            })),
            kind => {
                tracing::warn!(device_path = %path, entry_kind = kind, "unexpected storage type");
                Err(FlipperError::UnexpectedResponse)
            }
        }
    }
}

struct Sha256Writer<W> {
    inner: W,
    hasher: Sha256,
}

impl<W> Sha256Writer<W> {
    fn new(inner: W) -> Self {
        Self {
            inner,
            hasher: Sha256::new(),
        }
    }

    fn finish(self) -> (W, String) {
        (self.inner, format!("{:x}", self.hasher.finalize()))
    }
}

impl<W: Write> Write for Sha256Writer<W> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        let written = self.inner.write(bytes)?;
        self.hasher.update(&bytes[..written]);
        Ok(written)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

struct BoundedWriter<W> {
    inner: W,
    written: usize,
    limit: usize,
}

impl<W> BoundedWriter<W> {
    fn new(inner: W, limit: usize) -> Self {
        Self {
            inner,
            written: 0,
            limit,
        }
    }

    fn into_inner(self) -> W {
        self.inner
    }
}

impl<W: Write> Write for BoundedWriter<W> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() > self.limit.saturating_sub(self.written) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "backup manifest exceeds its byte limit",
            ));
        }
        let written = self.inner.write(bytes)?;
        self.written = self.written.saturating_add(written);
        Ok(written)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

struct OwnedBackupDirectory {
    path: PathBuf,
    owner_token: String,
    committed: bool,
}

impl OwnedBackupDirectory {
    fn allocate(target: &Path, operation_id: u64) -> Result<Self> {
        if path_exists_without_following(target)? {
            return Err(FlipperError::InvalidInput(format!(
                "backup destination already exists: {}",
                target.display()
            )));
        }
        let parent = target.parent().ok_or_else(|| {
            FlipperError::InvalidInput("backup destination must have a parent directory".into())
        })?;
        std::fs::create_dir_all(parent).map_err(|source| FlipperError::LocalIo {
            action: "creating the backup parent directory",
            source,
        })?;
        let name = target
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("backup");
        for attempt in 0..TEMP_CREATE_ATTEMPTS {
            let path = target.with_file_name(format!(
                ".{name}.flipperui-{operation_id}-{attempt}.backup-part"
            ));
            match std::fs::create_dir(&path) {
                Ok(()) => {
                    let nonce = TEMP_OWNER_NONCE.fetch_add(1, Ordering::Relaxed);
                    let timestamp = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|duration| duration.as_nanos())
                        .unwrap_or_default();
                    let owner_token = format!(
                        "{}-{operation_id}-{attempt}-{nonce}-{timestamp}",
                        std::process::id()
                    );
                    if let Err(source) =
                        std::fs::write(path.join(TEMP_OWNER_MARKER_FILE_NAME), &owner_token)
                    {
                        let _ = std::fs::remove_dir(&path);
                        return Err(FlipperError::LocalIo {
                            action: "marking backup temporary-directory ownership",
                            source,
                        });
                    }
                    return Ok(Self {
                        path,
                        owner_token,
                        committed: false,
                    });
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(source) => {
                    return Err(FlipperError::LocalIo {
                        action: "creating a unique backup temporary directory",
                        source,
                    })
                }
            }
        }
        Err(FlipperError::ConnectionBusy)
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn commit(mut self, target: &Path) -> Result<()> {
        // `std::fs::rename` is not a portable no-replace primitive for
        // directories (macOS can replace an existing empty destination).
        // Claim the final directory with exclusive creation instead. Only this
        // claimant can populate it, and the marker keeps interrupted staged
        // publication distinguishable from a complete backup.
        match std::fs::create_dir(target) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(FlipperError::InvalidInput(format!(
                    "backup destination appeared before commit: {}",
                    target.display()
                )))
            }
            Err(source) => {
                return Err(FlipperError::LocalIo {
                    action: "claiming the backup destination",
                    source,
                })
            }
        }

        let marker_path = target.join(INCOMPLETE_MARKER_FILE_NAME);
        let mut marker = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&marker_path)
            .map_err(|source| FlipperError::LocalIo {
                action: "marking an incomplete backup publication",
                source,
            })?;
        marker
            .write_all(b"FlipperUI backup publication is incomplete.\n")
            .and_then(|()| marker.sync_all())
            .map_err(|source| FlipperError::LocalIo {
                action: "synchronizing the incomplete backup marker",
                source,
            })?;

        std::fs::rename(
            self.path.join(FILES_DIRECTORY),
            target.join(FILES_DIRECTORY),
        )
        .map_err(|source| FlipperError::LocalIo {
            action: "publishing backup payloads into the claimed destination",
            source,
        })?;
        // Publish the manifest after all payloads. The incomplete marker still
        // makes the bundle unusable until this manifest is durable and the
        // marker is removed as the final completion step.
        std::fs::rename(
            self.path.join(MANIFEST_FILE_NAME),
            target.join(MANIFEST_FILE_NAME),
        )
        .map_err(|source| FlipperError::LocalIo {
            action: "publishing the backup manifest into the claimed destination",
            source,
        })?;
        std::fs::remove_file(self.path.join(TEMP_OWNER_MARKER_FILE_NAME)).map_err(|source| {
            FlipperError::LocalIo {
                action: "releasing backup temporary-directory ownership",
                source,
            }
        })?;
        std::fs::remove_dir(&self.path).map_err(|source| FlipperError::LocalIo {
            action: "removing the empty backup staging directory",
            source,
        })?;
        std::fs::remove_file(marker_path).map_err(|source| FlipperError::LocalIo {
            action: "completing backup publication",
            source,
        })?;
        self.committed = true;
        Ok(())
    }
}

fn path_exists_without_following(path: &Path) -> Result<bool> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(source) => Err(FlipperError::LocalIo {
            action: "checking the backup destination",
            source,
        }),
    }
}

impl Drop for OwnedBackupDirectory {
    fn drop(&mut self) {
        let owns_path = std::fs::read_to_string(self.path.join(TEMP_OWNER_MARKER_FILE_NAME))
            .is_ok_and(|token| token == self.owner_token);
        if !self.committed && owns_path {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }
}

fn send_progress(
    channel: &Channel<RecoveryProgress>,
    operation_id: u64,
    stage: RecoveryStage,
    snapshot: crate::operation::ProgressSnapshot,
) {
    let _ = channel.send(RecoveryProgress {
        operation_id,
        stage,
        completed: snapshot.completed,
        total: snapshot.total,
        percent: snapshot.percent,
    });
}

fn check_cancelled(cancelled: &dyn Fn() -> bool) -> Result<()> {
    if cancelled() {
        Err(FlipperError::TransferCancelled)
    } else {
        Ok(())
    }
}

fn validate_roots(roots: &mut [DevicePath]) -> Result<()> {
    if roots.is_empty() {
        return Err(FlipperError::InvalidInput(
            "backup must include at least one device path".into(),
        ));
    }
    if roots.len() > MAX_BACKUP_ROOTS {
        return Err(FlipperError::InvalidInput(format!(
            "backup may include at most {MAX_BACKUP_ROOTS} roots"
        )));
    }
    roots.sort();
    for pair in roots.windows(2) {
        let parent = pair[0].as_str();
        let child = pair[1].as_str();
        if child == parent || child.starts_with(&format!("{parent}/")) {
            return Err(FlipperError::InvalidInput(format!(
                "backup roots overlap: {parent} and {child}"
            )));
        }
    }
    if roots.len() > 1 && roots.iter().any(|root| root.as_str() == "/any") {
        return Err(FlipperError::InvalidInput(
            "/any cannot be combined with another backup root".into(),
        ));
    }
    Ok(())
}

fn scan_backup_plan(
    client: &mut FlipperClient,
    roots: &[DevicePath],
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<PlannedEntry>> {
    let mut pending = Vec::new();
    for root in roots.iter().rev() {
        let entry = storage::storage_stat(client, root)?;
        pending.push(PlannedEntry {
            kind: storage_kind(entry.r#type)?,
            device_path: root.clone(),
            size: entry.size as u64,
        });
    }

    let mut plan = Vec::new();
    while let Some(entry) = pending.pop() {
        check_cancelled(cancelled)?;
        if plan.len() >= MAX_BACKUP_ENTRIES {
            return Err(FlipperError::InvalidInput(format!(
                "backup exceeds the {MAX_BACKUP_ENTRIES}-entry limit"
            )));
        }
        if entry.device_path.as_str().len() > MAX_DEVICE_PATH_BYTES {
            return Err(FlipperError::InvalidDevicePath {
                path: entry.device_path.to_string(),
                reason: format!("path exceeds {MAX_DEVICE_PATH_BYTES} bytes"),
            });
        }
        if entry.kind == BackupEntryKind::Directory {
            let retained = plan.len().saturating_add(pending.len());
            let remaining = MAX_BACKUP_ENTRIES.saturating_sub(retained);
            let children = storage::storage_list_bounded(client, &entry.device_path, remaining)?;
            for child in children.into_iter().rev() {
                let child_path = entry.device_path.join_child(&child.name)?;
                pending.push(PlannedEntry {
                    kind: storage_kind(child.r#type)?,
                    device_path: child_path,
                    size: child.size as u64,
                });
            }
        }
        plan.push(entry);
    }
    plan.sort_by(|left, right| left.device_path.cmp(&right.device_path));
    if plan
        .windows(2)
        .any(|pair| pair[0].device_path == pair[1].device_path)
    {
        return Err(FlipperError::InvalidInput(
            "device listing contains duplicate backup paths".into(),
        ));
    }
    Ok(plan)
}

fn storage_kind(kind: i32) -> Result<BackupEntryKind> {
    match kind {
        0 => Ok(BackupEntryKind::File),
        1 => Ok(BackupEntryKind::Directory),
        _ => Err(FlipperError::UnexpectedResponse),
    }
}

fn relative_path_for_device(path: &DevicePath) -> String {
    let digest = format!("{:x}", Sha256::digest(path.as_str().as_bytes()));
    format!("{FILES_DIRECTORY}/{}/{}", &digest[..2], digest)
}

fn safe_join(root: &Path, relative: &str) -> Result<PathBuf> {
    let path = Path::new(relative);
    if path.components().any(|component| {
        !matches!(component, Component::Normal(_))
            || component.as_os_str().to_string_lossy().is_empty()
    }) {
        return Err(FlipperError::InvalidInput(format!(
            "backup manifest contains an unsafe relative path: {relative}"
        )));
    }
    Ok(root.join(path))
}

fn reject_symlink_components(root: &Path, relative: &str) -> Result<PathBuf> {
    let joined = safe_join(root, relative)?;
    let root_metadata =
        std::fs::symlink_metadata(root).map_err(|source| FlipperError::LocalIo {
            action: "inspecting the backup directory",
            source,
        })?;
    if root_metadata.file_type().is_symlink() || !root_metadata.is_dir() {
        return Err(FlipperError::InvalidInput(
            "backup path must be a real directory, not a symlink".into(),
        ));
    }
    let mut current = root.to_path_buf();
    for component in Path::new(relative).components() {
        let Component::Normal(component) = component else {
            return Err(FlipperError::InvalidInput(
                "backup relative path escaped its root".into(),
            ));
        };
        current.push(component);
        let metadata =
            std::fs::symlink_metadata(&current).map_err(|source| FlipperError::LocalIo {
                action: "inspecting a backup entry",
                source,
            })?;
        if metadata.file_type().is_symlink() {
            return Err(FlipperError::InvalidInput(format!(
                "backup entry traverses a symlink: {}",
                current.display()
            )));
        }
    }
    Ok(joined)
}

/// Open one regular bundle file and retain that handle for all metadata/read
/// work. Canonical containment plus component checks reject static symlink
/// escapes. Recovery operations are single-flight inside FlipperUI; hostile
/// concurrent mutation by another local process is outside this local-backup
/// boundary and must not be treated as supported synchronization.
fn open_confined_bundle_file(root: &Path, relative: &str) -> Result<(File, u64)> {
    let path = reject_symlink_components(root, relative)?;
    let canonical_root = std::fs::canonicalize(root).map_err(|source| FlipperError::LocalIo {
        action: "canonicalizing the backup directory",
        source,
    })?;
    let file = File::open(&path).map_err(|source| FlipperError::LocalIo {
        action: "opening a backup bundle file",
        source,
    })?;
    let canonical_path = std::fs::canonicalize(&path).map_err(|source| FlipperError::LocalIo {
        action: "canonicalizing a backup bundle file",
        source,
    })?;
    if !canonical_path.starts_with(&canonical_root) {
        return Err(FlipperError::InvalidInput(format!(
            "backup file escapes its bundle root: {relative}"
        )));
    }
    let metadata = file.metadata().map_err(|source| FlipperError::LocalIo {
        action: "reading backup file metadata from its open handle",
        source,
    })?;
    if !metadata.is_file() {
        return Err(FlipperError::InvalidInput(format!(
            "backup entry is not a regular file: {relative}"
        )));
    }
    Ok((file, metadata.len()))
}

fn is_lower_hex(value: &str, expected_length: usize) -> bool {
    value.len() == expected_length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn is_hex_digest(value: &str, expected_length: usize) -> bool {
    value.len() == expected_length && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn validate_manifest(manifest: &BackupManifest) -> Result<()> {
    if manifest.schema_version != BACKUP_SCHEMA_VERSION {
        return Err(FlipperError::InvalidInput(format!(
            "unsupported backup schema version {}",
            manifest.schema_version
        )));
    }
    if manifest.backup_id.is_empty()
        || manifest.backup_id.len() > 128
        || !manifest
            .backup_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(FlipperError::InvalidInput(
            "backup ID has an invalid format".into(),
        ));
    }
    let mut roots = manifest.roots.clone();
    validate_roots(&mut roots)?;
    if roots != manifest.roots {
        return Err(FlipperError::InvalidInput(
            "backup manifest roots must be sorted".into(),
        ));
    }
    if manifest.entries.is_empty() || manifest.entries.len() > MAX_BACKUP_ENTRIES {
        return Err(FlipperError::InvalidInput(format!(
            "backup manifest entry count must be between 1 and {MAX_BACKUP_ENTRIES}"
        )));
    }

    let mut paths = BTreeMap::new();
    let mut relative_paths = HashSet::with_capacity(manifest.entries.len());
    let mut previous: Option<&DevicePath> = None;
    for entry in &manifest.entries {
        if previous.is_some_and(|path| path >= &entry.device_path) {
            return Err(FlipperError::InvalidInput(
                "backup manifest entries must be unique and sorted".into(),
            ));
        }
        previous = Some(&entry.device_path);
        if entry.device_path.as_str().len() > MAX_DEVICE_PATH_BYTES {
            return Err(FlipperError::InvalidDevicePath {
                path: entry.device_path.to_string(),
                reason: format!("path exceeds {MAX_DEVICE_PATH_BYTES} bytes"),
            });
        }
        let root = manifest.roots.iter().find(|root| {
            entry.device_path == **root
                || entry
                    .device_path
                    .as_str()
                    .starts_with(&format!("{}/", root.as_str()))
        });
        if root.is_none() {
            return Err(FlipperError::InvalidInput(format!(
                "manifest entry {} is outside every declared root",
                entry.device_path
            )));
        }
        let expected_relative = relative_path_for_device(&entry.device_path);
        if entry.relative_path != expected_relative {
            return Err(FlipperError::InvalidInput(format!(
                "manifest relative path for {} is not canonical",
                entry.device_path
            )));
        }
        safe_join(Path::new("."), &entry.relative_path)?;
        if !relative_paths.insert(entry.relative_path.as_str()) {
            return Err(FlipperError::InvalidInput(
                "backup manifest contains a local path collision".into(),
            ));
        }
        match entry.kind {
            BackupEntryKind::Directory
                if entry.size != 0 || entry.sha256.is_some() || entry.device_md5.is_some() =>
            {
                return Err(FlipperError::InvalidInput(format!(
                    "directory entry {} contains file integrity fields",
                    entry.device_path
                )))
            }
            BackupEntryKind::File => {
                if !entry
                    .sha256
                    .as_deref()
                    .is_some_and(|hash| is_lower_hex(hash, 64))
                    || !entry
                        .device_md5
                        .as_deref()
                        .is_some_and(|hash| is_lower_hex(hash, 32))
                {
                    return Err(FlipperError::InvalidInput(format!(
                        "file entry {} has invalid integrity hashes",
                        entry.device_path
                    )));
                }
            }
            BackupEntryKind::Directory => {}
        }
        paths.insert(entry.device_path.as_str(), entry);
    }

    for root in &manifest.roots {
        if !paths.contains_key(root.as_str()) {
            return Err(FlipperError::InvalidInput(format!(
                "backup root {root} has no manifest entry"
            )));
        }
    }
    for entry in &manifest.entries {
        let root = manifest
            .roots
            .iter()
            .find(|root| {
                entry.device_path == **root
                    || entry
                        .device_path
                        .as_str()
                        .starts_with(&format!("{}/", root.as_str()))
            })
            .expect("root membership was checked above");
        if entry.device_path != *root {
            let parent = entry
                .device_path
                .as_str()
                .rsplit_once('/')
                .map(|(parent, _)| parent)
                .unwrap_or_default();
            if !paths
                .get(parent)
                .is_some_and(|parent| parent.kind == BackupEntryKind::Directory)
            {
                return Err(FlipperError::InvalidInput(format!(
                    "manifest entry {} has no directory parent",
                    entry.device_path
                )));
            }
        }
    }
    Ok(())
}

fn write_manifest(root: &Path, manifest: &BackupManifest) -> Result<()> {
    write_manifest_with_limit(root, manifest, MAX_MANIFEST_BYTES as usize)
}

fn write_manifest_with_limit(
    root: &Path,
    manifest: &BackupManifest,
    byte_limit: usize,
) -> Result<()> {
    validate_manifest(manifest)?;
    let path = root.join(MANIFEST_FILE_NAME);
    let file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path)
        .map_err(|source| FlipperError::LocalIo {
            action: "creating the backup manifest",
            source,
        })?;
    let mut writer = BoundedWriter::new(BufWriter::new(file), byte_limit);
    serde_json::to_writer_pretty(&mut writer, manifest).map_err(|error| {
        FlipperError::InvalidInput(format!("serializing backup manifest: {error}"))
    })?;
    writer
        .write_all(b"\n")
        .and_then(|()| writer.flush())
        .map_err(|source| FlipperError::LocalIo {
            action: "flushing the backup manifest",
            source,
        })?;
    writer
        .into_inner()
        .into_inner()
        .map_err(|error| FlipperError::LocalIo {
            action: "finalizing the backup manifest",
            source: error.into_error(),
        })?
        .sync_all()
        .map_err(|source| FlipperError::LocalIo {
            action: "synchronizing the backup manifest",
            source,
        })
}

fn read_manifest(root: &Path) -> Result<BackupManifest> {
    if path_exists_without_following(&root.join(INCOMPLETE_MARKER_FILE_NAME))? {
        return Err(FlipperError::InvalidInput(
            "backup publication is incomplete and cannot be restored".into(),
        ));
    }
    if !path_exists_without_following(&root.join(MANIFEST_FILE_NAME))? {
        return Err(FlipperError::InvalidInput(
            "backup publication is incomplete because its manifest is missing".into(),
        ));
    }
    let (file, manifest_bytes) = open_confined_bundle_file(root, MANIFEST_FILE_NAME)?;
    if manifest_bytes > MAX_MANIFEST_BYTES {
        return Err(FlipperError::InvalidInput(format!(
            "backup manifest must be a regular file no larger than {MAX_MANIFEST_BYTES} bytes"
        )));
    }
    let manifest: BackupManifest = serde_json::from_reader(BufReader::new(file))
        .map_err(|error| FlipperError::InvalidInput(format!("invalid backup manifest: {error}")))?;
    validate_manifest(&manifest)?;
    Ok(manifest)
}

fn hash_file(
    mut file: File,
    cancelled: &dyn Fn() -> bool,
    mut progress: impl FnMut(u64),
) -> Result<(u64, String, String)> {
    let mut hasher = Sha256::new();
    let mut md5 = md5::Md5::new();
    let mut buffer = vec![0_u8; HASH_BUFFER_BYTES];
    let mut bytes = 0_u64;
    loop {
        check_cancelled(cancelled)?;
        let read = file
            .read(&mut buffer)
            .map_err(|source| FlipperError::LocalIo {
                action: "reading a backup payload",
                source,
            })?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        md5.update(&buffer[..read]);
        bytes = bytes.saturating_add(read as u64);
        progress(bytes);
    }
    Ok((
        bytes,
        format!("{:x}", hasher.finalize()),
        format!("{:x}", md5.finalize()),
    ))
}

fn verify_backup_files(
    root: &Path,
    cancelled: &dyn Fn() -> bool,
    mut progress: impl FnMut(u64, u64),
) -> Result<BackupManifest> {
    let manifest = read_manifest(root)?;
    let total = manifest
        .entries
        .iter()
        .filter(|entry| entry.kind == BackupEntryKind::File)
        .fold(0_u64, |sum, entry| sum.saturating_add(entry.size));
    progress(0, total);
    let mut completed = 0_u64;
    for entry in &manifest.entries {
        check_cancelled(cancelled)?;
        match entry.kind {
            BackupEntryKind::Directory => {}
            BackupEntryKind::File => {
                let (file, handle_size) = open_confined_bundle_file(root, &entry.relative_path)?;
                if handle_size != entry.size {
                    return Err(FlipperError::IntegrityMismatch {
                        algorithm: "size",
                        expected: entry.size.to_string(),
                        actual: handle_size.to_string(),
                    });
                }
                let start = completed;
                let (actual_size, actual_hash, actual_md5) =
                    hash_file(file, cancelled, |current| {
                        progress(start.saturating_add(current).min(total), total);
                    })?;
                if actual_size != entry.size {
                    return Err(FlipperError::IntegrityMismatch {
                        algorithm: "size",
                        expected: entry.size.to_string(),
                        actual: actual_size.to_string(),
                    });
                }
                let expected_hash = entry.sha256.as_deref().expect("validated manifest hash");
                if actual_hash != expected_hash {
                    return Err(FlipperError::IntegrityMismatch {
                        algorithm: "sha256",
                        expected: expected_hash.into(),
                        actual: actual_hash,
                    });
                }
                if entry.device_md5.as_deref() != Some(&actual_md5) {
                    return Err(FlipperError::IntegrityMismatch {
                        algorithm: "md5",
                        expected: entry.device_md5.clone().unwrap_or_default(),
                        actual: actual_md5,
                    });
                }
                completed = completed.saturating_add(actual_size);
                progress(completed, total);
            }
        }
    }
    Ok(manifest)
}

fn create_backup(
    client: &mut FlipperClient,
    roots: Vec<DevicePath>,
    target: PathBuf,
    temporary: OwnedBackupDirectory,
    operation_id: u64,
    operation: crate::operation::OperationLease,
    channel: Channel<RecoveryProgress>,
) -> Result<BackupSummary> {
    let cancelled = operation.cancel_token();
    let is_cancelled = || cancelled.load(Ordering::Acquire);
    let scan_tracker = RefCell::new(ProgressTracker::default());
    send_progress(
        &channel,
        operation_id,
        RecoveryStage::Scan,
        scan_tracker.borrow_mut().update(0, 0),
    );
    let plan = scan_backup_plan(client, &roots, &is_cancelled)?;
    let total_bytes = plan
        .iter()
        .filter(|entry| entry.kind == BackupEntryKind::File)
        .fold(0_u64, |sum, entry| sum.saturating_add(entry.size));
    send_progress(
        &channel,
        operation_id,
        RecoveryStage::Scan,
        scan_tracker
            .borrow_mut()
            .finish(plan.len() as u64, plan.len() as u64),
    );

    let backup_tracker = RefCell::new(ProgressTracker::default());
    send_progress(
        &channel,
        operation_id,
        RecoveryStage::Backup,
        backup_tracker.borrow_mut().update(0, total_bytes),
    );
    let mut completed = 0_u64;
    let mut manifest_entries = Vec::with_capacity(plan.len());
    std::fs::create_dir(temporary.path().join(FILES_DIRECTORY)).map_err(|source| {
        FlipperError::LocalIo {
            action: "creating the backup payload root",
            source,
        }
    })?;
    for entry in plan {
        check_cancelled(&is_cancelled)?;
        let relative_path = relative_path_for_device(&entry.device_path);
        let local_path = safe_join(temporary.path(), &relative_path)?;
        match entry.kind {
            BackupEntryKind::Directory => {
                manifest_entries.push(BackupManifestEntry {
                    kind: entry.kind,
                    device_path: entry.device_path,
                    relative_path,
                    size: 0,
                    sha256: None,
                    device_md5: None,
                });
            }
            BackupEntryKind::File => {
                let parent = local_path.parent().ok_or_else(|| {
                    FlipperError::Internal("backup payload path has no parent".into())
                })?;
                std::fs::create_dir_all(parent).map_err(|source| FlipperError::LocalIo {
                    action: "creating a backup payload parent",
                    source,
                })?;
                let file = OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(&local_path)
                    .map_err(|source| FlipperError::LocalIo {
                        action: "creating a backup payload",
                        source,
                    })?;
                let expected_md5 = storage::storage_md5sum(client, &entry.device_path)?;
                if !is_hex_digest(&expected_md5, 32) {
                    return Err(FlipperError::InvalidInput(format!(
                        "device returned a malformed MD5 for {}",
                        entry.device_path
                    )));
                }
                let start = completed;
                let mut writer = Sha256Writer::new(file);
                let summary = storage::storage_read_to_writer_exact(
                    client,
                    &entry.device_path,
                    &mut writer,
                    Some(entry.size),
                    Some(&expected_md5),
                    |received, _| {
                        let snapshot = backup_tracker
                            .borrow_mut()
                            .update(start.saturating_add(received), total_bytes);
                        send_progress(&channel, operation_id, RecoveryStage::Backup, snapshot);
                    },
                    is_cancelled,
                )?;
                if summary.bytes != entry.size {
                    return Err(FlipperError::IntegrityMismatch {
                        algorithm: "size",
                        expected: entry.size.to_string(),
                        actual: summary.bytes.to_string(),
                    });
                }
                let (file, sha256) = writer.finish();
                file.sync_all().map_err(|source| FlipperError::LocalIo {
                    action: "synchronizing a backup payload",
                    source,
                })?;
                completed = completed.saturating_add(summary.bytes);
                manifest_entries.push(BackupManifestEntry {
                    kind: entry.kind,
                    device_path: entry.device_path,
                    relative_path,
                    size: summary.bytes,
                    sha256: Some(sha256),
                    device_md5: Some(summary.md5),
                });
            }
        }
    }
    check_cancelled(&is_cancelled)?;
    let created_at_unix_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| {
            FlipperError::Internal(format!("system clock before Unix epoch: {error}"))
        })?
        .as_millis()
        .try_into()
        .map_err(|_| FlipperError::Internal("backup timestamp overflowed u64".into()))?;
    let backup_id = format!("{created_at_unix_ms}-{}-{operation_id}", std::process::id());
    let manifest = BackupManifest {
        schema_version: BACKUP_SCHEMA_VERSION,
        backup_id: backup_id.clone(),
        created_at_unix_ms,
        roots: roots.clone(),
        entries: manifest_entries,
    };
    write_manifest(temporary.path(), &manifest)?;
    check_cancelled(&is_cancelled)?;
    match operation.begin_commit() {
        CommitOutcome::Started => {}
        CommitOutcome::Cancelled => return Err(FlipperError::TransferCancelled),
        CommitOutcome::Stale => {
            return Err(FlipperError::Internal(
                "backup operation is no longer active".into(),
            ))
        }
    }
    temporary.commit(&target)?;
    send_progress(
        &channel,
        operation_id,
        RecoveryStage::Done,
        backup_tracker.borrow_mut().finish(completed, total_bytes),
    );

    let file_count = manifest
        .entries
        .iter()
        .filter(|entry| entry.kind == BackupEntryKind::File)
        .count();
    Ok(BackupSummary {
        schema_version: manifest.schema_version,
        backup_id,
        destination_path: target.to_string_lossy().into_owned(),
        roots,
        entry_count: manifest.entries.len(),
        file_count,
        directory_count: manifest.entries.len() - file_count,
        total_bytes,
    })
}

fn build_restore_preview(
    preview_id: u64,
    manifest: &BackupManifest,
    device: &mut dyn PreviewDevice,
    cancelled: &dyn Fn() -> bool,
    mut progress: impl FnMut(u64, u64),
) -> Result<RestorePreview> {
    let total = manifest.entries.len() as u64;
    progress(0, total);
    let mut actions = Vec::with_capacity(manifest.entries.len());
    for (index, entry) in manifest.entries.iter().enumerate() {
        check_cancelled(cancelled)?;
        let existing = device.inspect(&entry.device_path)?;
        let (action, conflict, reason) = match (entry.kind, &existing) {
            (_, _)
                if entry.device_path.is_root()
                    && (entry.kind != BackupEntryKind::Directory
                        || !matches!(&existing, Some(snapshot) if snapshot.kind == BackupEntryKind::Directory)) =>
            {
                (
                    RestoreActionKind::TypeConflict,
                    true,
                    "storage volume is unavailable or invalid".into(),
                )
            }
            (BackupEntryKind::Directory, None) => (
                RestoreActionKind::CreateDirectory,
                false,
                "directory is missing".into(),
            ),
            (
                BackupEntryKind::Directory,
                Some(DeviceSnapshot {
                    kind: BackupEntryKind::Directory,
                    ..
                }),
            ) => (
                RestoreActionKind::KeepDirectory,
                false,
                "directory already exists".into(),
            ),
            (BackupEntryKind::Directory, Some(_)) => (
                RestoreActionKind::TypeConflict,
                true,
                "backup directory collides with a device file".into(),
            ),
            (BackupEntryKind::File, None) => (
                RestoreActionKind::CreateFile,
                false,
                "file is missing".into(),
            ),
            (
                BackupEntryKind::File,
                Some(DeviceSnapshot {
                    kind: BackupEntryKind::Directory,
                    ..
                }),
            ) => (
                RestoreActionKind::TypeConflict,
                true,
                "backup file collides with a device directory".into(),
            ),
            (BackupEntryKind::File, Some(existing))
                if existing.size == entry.size
                    && existing
                        .md5
                        .as_deref()
                        .zip(entry.device_md5.as_deref())
                        .is_some_and(|(actual, expected)| {
                            actual.eq_ignore_ascii_case(expected)
                        }) =>
            {
                (
                    RestoreActionKind::SkipIdentical,
                    false,
                    "device file matches the backup MD5 and size".into(),
                )
            }
            (BackupEntryKind::File, Some(_)) => (
                RestoreActionKind::OverwriteFile,
                true,
                "device file differs from the backup".into(),
            ),
        };
        actions.push(RestoreAction {
            existing,
            device_path: entry.device_path.clone(),
            entry_kind: entry.kind,
            action,
            conflict,
            reason,
        });
        progress(index as u64 + 1, total);
    }

    let create_count = actions
        .iter()
        .filter(|action| {
            matches!(
                action.action,
                RestoreActionKind::CreateDirectory | RestoreActionKind::CreateFile
            )
        })
        .count();
    let overwrite_count = actions
        .iter()
        .filter(|action| action.action == RestoreActionKind::OverwriteFile)
        .count();
    let skip_count = actions
        .iter()
        .filter(|action| {
            matches!(
                action.action,
                RestoreActionKind::KeepDirectory | RestoreActionKind::SkipIdentical
            )
        })
        .count();
    let conflict_count = actions.iter().filter(|action| action.conflict).count();
    Ok(RestorePreview {
        preview_id,
        schema_version: manifest.schema_version,
        backup_id: manifest.backup_id.clone(),
        dry_run: true,
        actions,
        create_count,
        overwrite_count,
        skip_count,
        conflict_count,
    })
}

/// Create a versioned, integrity-checked backup directory.
///
/// Device files stream directly into an operation-owned temporary bundle.
/// Publication exclusively claims a new destination and marks it incomplete
/// until its payload tree and manifest have both been staged. Existing paths
/// are never overwritten.
#[tauri::command]
pub fn backup_begin(state: State<AppState>) -> Result<u64> {
    state.operations.mint_id(OperationName::Backup)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn backup_create(
    operation_id: u64,
    destination_path: String,
    mut roots: Vec<DevicePath>,
    state: State<'_, AppState>,
    on_progress: Channel<RecoveryProgress>,
) -> Result<BackupSummary> {
    let operation = state
        .operations
        .begin_with_id(OperationName::Backup, operation_id)?;
    validate_roots(&mut roots)?;
    let target = PathBuf::from(destination_path);
    let temporary = OwnedBackupDirectory::allocate(&target, operation_id)?;
    with_connection(Arc::clone(&state.connection_owner), move |client| {
        create_backup(
            client,
            roots,
            target,
            temporary,
            operation_id,
            operation,
            on_progress,
        )
    })
    .await
}

/// Validate a complete backup bundle and preview its restore actions.
///
/// This command has no device-write capability. It only performs local reads,
/// device stat/MD5 requests, and returns `dryRun: true`.
#[tauri::command]
pub fn backup_restore_preview_begin(state: State<AppState>) -> Result<u64> {
    state.operations.mint_id(OperationName::RestorePreview)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn backup_restore_preview(
    operation_id: u64,
    backup_path: String,
    state: State<'_, AppState>,
    on_progress: Channel<RecoveryProgress>,
) -> Result<RestorePreview> {
    let operation = state
        .operations
        .begin_with_id(OperationName::RestorePreview, operation_id)?;
    let cancelled = operation.cancel_token();
    let manifest = verified_plan(
        PathBuf::from(backup_path),
        operation_id,
        Arc::clone(&cancelled),
        on_progress.clone(),
    )
    .await?;
    with_connection(Arc::clone(&state.connection_owner), move |client| {
        let _operation = operation;
        client.restore_receipt = None;
        let preview = inspect_plan(
            &manifest,
            client,
            operation_id,
            operation_id,
            &cancelled,
            &on_progress,
        )?;
        check_cancelled(&|| cancelled.load(Ordering::Acquire))?;
        client.restore_receipt = Some((operation_id, restore::fingerprint(&manifest, &preview)?));
        let total = manifest.entries.len() as u64;
        send_progress(
            &on_progress,
            operation_id,
            RecoveryStage::Done,
            ProgressTracker::default().finish(total, total),
        );
        Ok(preview)
    })
    .await
}

async fn verified_plan(
    root: PathBuf,
    operation_id: u64,
    local_cancelled: Arc<std::sync::atomic::AtomicBool>,
    local_progress: Channel<RecoveryProgress>,
) -> Result<BackupManifest> {
    tauri::async_runtime::spawn_blocking(move || {
        let tracker = RefCell::new(ProgressTracker::default());
        let mut manifest = verify_backup_files(
            &root,
            &|| local_cancelled.load(Ordering::Acquire),
            |completed, total| {
                let snapshot = tracker.borrow_mut().update(completed, total);
                send_progress(
                    &local_progress,
                    operation_id,
                    RecoveryStage::Verify,
                    snapshot,
                );
            },
        )?;
        restore::include_parents(&mut manifest)?;
        Ok(manifest)
    })
    .await
    .map_err(|error| FlipperError::Internal(error.to_string()))?
}

fn inspect_plan(
    manifest: &BackupManifest,
    client: &mut FlipperClient,
    preview_id: u64,
    operation_id: u64,
    cancelled: &std::sync::atomic::AtomicBool,
    on_progress: &Channel<RecoveryProgress>,
) -> Result<RestorePreview> {
    let mut tracker = ProgressTracker::default();
    build_restore_preview(
        preview_id,
        manifest,
        &mut FlipperPreviewDevice { client },
        &|| cancelled.load(Ordering::Acquire),
        |completed, total| {
            send_progress(
                on_progress,
                operation_id,
                RecoveryStage::Preview,
                tracker.update(completed, total),
            );
        },
    )
}

#[tauri::command]
pub fn cancel_backup(operation_id: u64, state: State<AppState>) -> Result<()> {
    require_cancelled(state.operations.cancel(OperationName::Backup, operation_id))
}

#[tauri::command]
pub fn cancel_restore_preview(operation_id: u64, state: State<AppState>) -> Result<()> {
    require_cancelled(
        state
            .operations
            .cancel(OperationName::RestorePreview, operation_id),
    )
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Barrier};

    use super::*;

    static TEST_ID: AtomicU64 = AtomicU64::new(0);

    pub(super) fn test_dir(label: &str) -> PathBuf {
        let id = TEST_ID.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "flipperui-recovery-{label}-{}-{id}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn sha256(bytes: &[u8]) -> String {
        format!("{:x}", Sha256::digest(bytes))
    }

    pub(super) fn valid_manifest(contents: &[u8]) -> BackupManifest {
        let root = DevicePath::try_from("/ext").unwrap();
        let file_path = DevicePath::try_from("/ext/card.nfc").unwrap();
        BackupManifest {
            schema_version: BACKUP_SCHEMA_VERSION,
            backup_id: "fixture-1".into(),
            created_at_unix_ms: 1,
            roots: vec![DevicePath::try_from("/ext").unwrap()],
            entries: vec![
                BackupManifestEntry {
                    kind: BackupEntryKind::Directory,
                    relative_path: relative_path_for_device(&root),
                    device_path: root,
                    size: 0,
                    sha256: None,
                    device_md5: None,
                },
                BackupManifestEntry {
                    kind: BackupEntryKind::File,
                    relative_path: relative_path_for_device(&file_path),
                    device_path: file_path,
                    size: contents.len() as u64,
                    sha256: Some(sha256(contents)),
                    device_md5: Some(format!("{:x}", md5::Md5::digest(contents))),
                },
            ],
        }
    }

    pub(super) fn write_fixture(root: &Path, manifest: &BackupManifest, contents: &[u8]) {
        let file = manifest
            .entries
            .iter()
            .find(|entry| entry.kind == BackupEntryKind::File)
            .unwrap();
        std::fs::create_dir_all(root.join(&file.relative_path).parent().unwrap()).unwrap();
        std::fs::write(root.join(&file.relative_path), contents).unwrap();
        write_manifest(root, manifest).unwrap();
    }

    fn prepare_staged_bundle(staged: &OwnedBackupDirectory, owner: &str) {
        std::fs::create_dir(staged.path().join(FILES_DIRECTORY)).unwrap();
        std::fs::write(staged.path().join(FILES_DIRECTORY).join("owner"), owner).unwrap();
        std::fs::write(staged.path().join(MANIFEST_FILE_NAME), owner).unwrap();
    }

    #[test]
    fn manifest_validation_rejects_version_traversal_duplicates_and_missing_parents() {
        let contents = b"fixture";
        let valid = valid_manifest(contents);
        validate_manifest(&valid).unwrap();

        let mut wrong_version = valid.clone();
        wrong_version.schema_version += 1;
        assert!(validate_manifest(&wrong_version).is_err());

        let mut traversal = valid.clone();
        traversal.entries[1].relative_path = "../../outside".into();
        assert!(validate_manifest(&traversal).is_err());

        let mut duplicate = valid.clone();
        duplicate.entries.push(duplicate.entries[1].clone());
        assert!(validate_manifest(&duplicate).is_err());

        let mut missing_parent = valid.clone();
        missing_parent.entries[1].device_path =
            DevicePath::try_from("/ext/folder/card.nfc").unwrap();
        missing_parent.entries[1].relative_path =
            relative_path_for_device(&missing_parent.entries[1].device_path);
        assert!(validate_manifest(&missing_parent).is_err());
    }

    #[test]
    fn verification_rejects_tampered_payload_before_preview() {
        let root = test_dir("tamper");
        let manifest = valid_manifest(b"trusted");
        write_fixture(&root, &manifest, b"altered");

        let error = verify_backup_files(&root, &|| false, |_, _| {}).unwrap_err();
        assert!(matches!(
            error,
            FlipperError::IntegrityMismatch {
                algorithm: "sha256",
                ..
            }
        ));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn preexisting_empty_destination_is_never_replaced() {
        let parent = test_dir("preexisting-empty");
        let target = parent.join("device-backup");
        let staged = OwnedBackupDirectory::allocate(&target, 41).unwrap();
        let staged_path = staged.path().to_path_buf();
        prepare_staged_bundle(&staged, "staged");
        std::fs::create_dir(&target).unwrap();

        assert!(staged.commit(&target).is_err());
        assert_eq!(std::fs::read_dir(&target).unwrap().count(), 0);
        assert!(!staged_path.exists());
        std::fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn competing_destination_claims_publish_exactly_one_bundle() {
        let parent = test_dir("competing-claim");
        let target = parent.join("device-backup");
        let first = OwnedBackupDirectory::allocate(&target, 51).unwrap();
        let second = OwnedBackupDirectory::allocate(&target, 52).unwrap();
        let first_path = first.path().to_path_buf();
        let second_path = second.path().to_path_buf();
        prepare_staged_bundle(&first, "first");
        prepare_staged_bundle(&second, "second");
        let barrier = Arc::new(Barrier::new(3));

        let first_barrier = Arc::clone(&barrier);
        let first_target = target.clone();
        let first_commit = std::thread::spawn(move || {
            first_barrier.wait();
            first.commit(&first_target)
        });
        let second_barrier = Arc::clone(&barrier);
        let second_target = target.clone();
        let second_commit = std::thread::spawn(move || {
            second_barrier.wait();
            second.commit(&second_target)
        });
        barrier.wait();
        let outcomes = [
            first_commit.join().unwrap().is_ok(),
            second_commit.join().unwrap().is_ok(),
        ];

        assert_eq!(outcomes.into_iter().filter(|success| *success).count(), 1);
        let owner = std::fs::read_to_string(target.join(FILES_DIRECTORY).join("owner")).unwrap();
        assert!(matches!(owner.as_str(), "first" | "second"));
        assert!(!target.join(INCOMPLETE_MARKER_FILE_NAME).exists());
        assert!(!first_path.exists());
        assert!(!second_path.exists());
        std::fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn incomplete_marker_and_missing_manifest_are_never_previewable() {
        for with_marker in [false, true] {
            let root = test_dir("incomplete");
            if with_marker {
                std::fs::write(root.join(INCOMPLETE_MARKER_FILE_NAME), b"incomplete").unwrap();
            }
            assert!(read_manifest(&root).is_err());
            std::fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn aggregate_manifest_limit_is_enforced_while_serializing() {
        let root = test_dir("manifest-bound");
        let manifest = valid_manifest(b"fixture");
        let error = write_manifest_with_limit(&root, &manifest, 64).unwrap_err();
        assert!(matches!(error, FlipperError::InvalidInput(_)));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_or_abandoned_staging_cleans_only_its_owned_directory() {
        let parent = test_dir("owned-cleanup");
        let target = parent.join("device-backup");
        let staged = OwnedBackupDirectory::allocate(&target, 61).unwrap();
        let staged_path = staged.path().to_path_buf();
        std::fs::write(staged.path().join("partial"), b"partial").unwrap();
        drop(staged);
        assert!(!staged_path.exists());

        let replaced = OwnedBackupDirectory::allocate(&target, 62).unwrap();
        let replaced_path = replaced.path().to_path_buf();
        std::fs::write(
            replaced.path().join(TEMP_OWNER_MARKER_FILE_NAME),
            b"different owner",
        )
        .unwrap();
        drop(replaced);
        assert!(
            replaced_path.exists(),
            "drop must not recursively delete a path whose ownership marker changed"
        );
        std::fs::remove_dir_all(replaced_path).unwrap();
        std::fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn verification_cancellation_is_observed_before_payload_reads() {
        let root = test_dir("cancel");
        let manifest = valid_manifest(b"fixture");
        write_fixture(&root, &manifest, b"fixture");
        let mut progress = Vec::new();
        let error =
            verify_backup_files(&root, &|| true, |done, total| progress.push((done, total)))
                .unwrap_err();
        assert!(matches!(error, FlipperError::TransferCancelled));
        assert_eq!(progress, [(0, b"fixture".len() as u64)]);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn device_md5_must_be_nonempty_well_formed_hex() {
        assert!(is_hex_digest("0123456789abcdefABCDEF0123456789", 32));
        for invalid in [
            "",
            "0123456789abcdef",
            "0123456789abcdef0123456789abcdeg",
            " 123456789abcdef0123456789abcdef",
        ] {
            assert!(!is_hex_digest(invalid, 32), "{invalid:?}");
        }
    }

    #[test]
    fn long_device_components_map_to_portable_fixed_width_names() {
        let long_name = "n".repeat(240);
        let path = DevicePath::try_from(format!("/ext/{long_name}")).unwrap();
        let relative = relative_path_for_device(&path);
        let components = Path::new(&relative)
            .components()
            .map(|component| component.as_os_str().to_string_lossy().len())
            .collect::<Vec<_>>();
        assert_eq!(components, [5, 2, 64]);
        assert!(components.iter().all(|length| *length <= 64));

        let mut manifest = valid_manifest(b"fixture");
        manifest.entries[1].device_path = path;
        manifest.entries[1].relative_path = relative;
        validate_manifest(&manifest).unwrap();
    }

    struct FakePreviewDevice {
        entries: BTreeMap<String, DeviceSnapshot>,
        inspected: Vec<String>,
        writes: usize,
    }

    impl PreviewDevice for FakePreviewDevice {
        fn inspect(&mut self, path: &DevicePath) -> Result<Option<DeviceSnapshot>> {
            self.inspected.push(path.to_string());
            Ok(self.entries.get(path.as_str()).cloned())
        }
    }

    #[test]
    fn restore_preview_is_a_dry_run_with_explicit_collision_actions() {
        let contents = b"fixture";
        let manifest = valid_manifest(contents);
        let mut device = FakePreviewDevice {
            entries: BTreeMap::from([
                (
                    "/ext".into(),
                    DeviceSnapshot {
                        kind: BackupEntryKind::Directory,
                        size: 0,
                        md5: None,
                    },
                ),
                (
                    "/ext/card.nfc".into(),
                    DeviceSnapshot {
                        kind: BackupEntryKind::File,
                        size: contents.len() as u64,
                        md5: Some("ffffffffffffffffffffffffffffffff".into()),
                    },
                ),
            ]),
            inspected: Vec::new(),
            writes: 0,
        };

        let preview =
            build_restore_preview(1, &manifest, &mut device, &|| false, |_, _| {}).unwrap();

        assert!(preview.dry_run);
        assert_eq!(preview.overwrite_count, 1);
        assert_eq!(preview.conflict_count, 1);
        assert_eq!(
            preview
                .actions
                .iter()
                .map(|action| action.action)
                .collect::<Vec<_>>(),
            [
                RestoreActionKind::KeepDirectory,
                RestoreActionKind::OverwriteFile
            ]
        );
        assert_eq!(device.inspected, ["/ext", "/ext/card.nfc"]);
        assert_eq!(device.writes, 0, "preview must never perform device writes");
    }
}
