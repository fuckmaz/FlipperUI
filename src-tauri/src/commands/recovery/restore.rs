//! Rebuild a confirmed plan on the same connection. Files are staged beside
//! their destination. Cancellation takes effect between publications, never
//! between moving the original aside and installing its replacement.
use super::*;
use crate::commands::client::{connection_handle, disconnect_failed_batch, execute_connection};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Confirmation {
    preview_id: u64,
    confirmed: bool,
    allow_overwrites: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
enum Outcome {
    Created,
    Replaced,
    Unchanged,
    Cancelled,
    Failed,
    NotRun,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreReport {
    // Same order as the confirmed preview, including unattempted entries.
    outcomes: Vec<Outcome>,
    error: Option<String>,
}

fn invalid(message: impl Into<String>) -> FlipperError {
    FlipperError::InvalidInput(message.into())
}

// A backup may start below a volume root. Any implicit parents must also
// appear in the preview so every mkdir has been reviewed.
pub(super) fn include_parents(manifest: &mut BackupManifest) -> Result<()> {
    let mut paths = HashSet::new();
    for entry in &manifest.entries {
        if entry.device_path.split('/').nth(1) == Some("any")
            || entry
                .device_path
                .split('/')
                .any(|part| part.ends_with(['.', ' ']))
            || !paths.insert(entry.device_path.to_lowercase())
        {
            return Err(invalid(format!(
                "Ambiguous restore path: {}",
                entry.device_path
            )));
        }
    }
    let mut parents = HashSet::new();
    for root in &manifest.roots {
        let mut current = root.as_str();
        while let Some((parent, _)) = current.rsplit_once('/') {
            if parent.is_empty() || !parents.insert(parent) {
                break;
            }
            if manifest.entries.len() >= MAX_BACKUP_ENTRIES || !paths.insert(parent.to_lowercase())
            {
                return Err(invalid("Too many entries or ambiguous restore parents"));
            }
            let device_path = DevicePath::try_from(parent)?;
            manifest.entries.push(BackupManifestEntry {
                relative_path: relative_path_for_device(&device_path),
                device_path,
                kind: BackupEntryKind::Directory,
                size: 0,
                sha256: None,
                device_md5: None,
            });
            current = parent;
        }
    }
    manifest
        .entries
        .sort_by(|a, b| a.device_path.cmp(&b.device_path));
    Ok(())
}

pub(super) fn fingerprint(manifest: &BackupManifest, preview: &RestorePreview) -> Result<[u8; 32]> {
    let mut hash = Sha256::new();
    let encoding_error = |err: serde_json::Error| FlipperError::Internal(err.to_string());
    serde_json::to_writer(&mut hash, manifest).map_err(encoding_error)?;
    for action in &preview.actions {
        serde_json::to_writer(&mut hash, &action.existing).map_err(encoding_error)?;
    }
    Ok(hash.finalize().into())
}

fn authorize(
    receipt: &mut Option<(u64, [u8; 32])>,
    confirmation: &Confirmation,
    manifest: &BackupManifest,
    preview: &RestorePreview,
) -> Result<()> {
    if !confirmation.confirmed || (preview.overwrite_count > 0 && !confirmation.allow_overwrites) {
        return Err(invalid(
            "Confirm the restore and any file replacements first",
        ));
    }
    if receipt.take() != Some((confirmation.preview_id, fingerprint(manifest, preview)?)) {
        return Err(invalid(
            "The connection, backup or device contents changed. Preview again.",
        ));
    }
    if preview.actions.iter().any(|a| {
        a.action == RestoreActionKind::TypeConflict
            || (a.device_path.is_root() && a.action != RestoreActionKind::KeepDirectory)
    }) {
        return Err(invalid(
            "Resolve type conflicts and check storage availability before restoring",
        ));
    }
    Ok(())
}

trait RestoreDevice: PreviewDevice {
    fn mkdir(&mut self, path: &DevicePath) -> Result<()>;
    fn upload(
        &mut self,
        path: &DevicePath,
        reader: &mut dyn Read,
        size: u64,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<()>;
    fn rename(&mut self, from: &DevicePath, to: &DevicePath) -> Result<()>;
    fn remove(&mut self, path: &DevicePath) -> Result<()>;
}

struct FlipperRestoreDevice<'a> {
    client: &'a mut FlipperClient,
    fatal: Option<FlipperError>,
}

impl FlipperRestoreDevice<'_> {
    // Cleanup and rollback must not issue another RPC after losing framing.
    fn rpc<T>(&mut self, work: impl FnOnce(&mut FlipperClient) -> Result<T>) -> Result<T> {
        if self.fatal.is_some() {
            return Err(FlipperError::NotConnected);
        }
        match work(self.client) {
            Err(error) if crate::error::is_fatal_transport_error(&error) => {
                let reason = error.to_string();
                self.fatal = Some(error);
                Err(FlipperError::ConnectionFatal(reason))
            }
            result => result,
        }
    }
}

impl PreviewDevice for FlipperRestoreDevice<'_> {
    fn inspect(&mut self, path: &DevicePath) -> Result<Option<DeviceSnapshot>> {
        self.rpc(|client| FlipperPreviewDevice { client }.inspect(path))
    }
}

impl RestoreDevice for FlipperRestoreDevice<'_> {
    fn mkdir(&mut self, path: &DevicePath) -> Result<()> {
        self.rpc(|client| storage::storage_mkdir(client, path))
    }
    fn upload(
        &mut self,
        path: &DevicePath,
        mut reader: &mut dyn Read,
        size: u64,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<()> {
        self.rpc(|client| {
            storage::storage_write_from_reader(
                client,
                path,
                &mut reader,
                size,
                |_, _| {},
                cancelled,
                || check_cancelled(cancelled),
            )
        })?;
        Ok(())
    }
    fn rename(&mut self, from: &DevicePath, to: &DevicePath) -> Result<()> {
        self.rpc(|client| storage::storage_rename(client, from, to))
    }
    fn remove(&mut self, path: &DevicePath) -> Result<()> {
        self.rpc(|client| storage::storage_delete(client, path, false))
    }
}

struct HashingReader(File, Sha256);
impl Read for HashingReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let len = self.0.read(buf)?;
        self.1.update(&buf[..len]);
        Ok(len)
    }
}

fn recheck(device: &mut dyn RestoreDevice, action: &RestoreAction) -> Result<()> {
    if device.inspect(&action.device_path)? != action.existing {
        return Err(invalid(format!(
            "{} changed. Preview again.",
            action.device_path
        )));
    }
    Ok(())
}

fn install_file(
    device: &mut dyn RestoreDevice,
    root: &Path,
    entry: &BackupManifestEntry,
    action: &RestoreAction,
    cancelled: &dyn Fn() -> bool,
) -> Result<Outcome> {
    let target = &entry.device_path;
    let (parent, _) = target
        .rsplit_once('/')
        .ok_or_else(|| invalid("Missing parent"))?;
    let parent = DevicePath::try_from(parent)?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let staged = parent.join_child(&format!(".fu{nonce:x}.tmp"))?;
    let original = parent.join_child(&format!(".fu{nonce:x}.old"))?;
    if device.inspect(&staged)?.is_some()
        || staged.eq_ignore_ascii_case(target)
        || original.eq_ignore_ascii_case(target)
    {
        return Err(invalid("Restore staging path is already in use"));
    }
    let (file, size) = open_confined_bundle_file(root, &entry.relative_path)?;
    if size != entry.size {
        return Err(invalid("Backup file size changed"));
    }
    let mut reader = HashingReader(file, Sha256::new());
    let matches_backup = |snapshot: DeviceSnapshot| {
        snapshot.kind == BackupEntryKind::File
            && snapshot.size == size
            && snapshot.md5 == entry.device_md5
    };
    let prepare = (|| {
        check_cancelled(cancelled)?;
        device.upload(&staged, &mut reader, size, cancelled)?;
        check_cancelled(cancelled)?;
        let hash = format!("{:x}", reader.1.finalize());
        let verified = device.inspect(&staged)?.is_some_and(matches_backup);
        if !verified || entry.sha256.as_ref() != Some(&hash) {
            return Err(invalid("Staged file failed integrity verification"));
        }
        if action.existing.is_some() && device.inspect(&original)?.is_some() {
            return Err(invalid("Restore rollback path is already in use"));
        }
        recheck(device, action)?;
        check_cancelled(cancelled)
    })();
    if let Err(error) = prepare {
        return match device.inspect(&staged) {
            Ok(None) => Err(error),
            Ok(Some(snapshot))
                if snapshot.kind == BackupEntryKind::File && device.remove(&staged).is_ok() =>
            {
                Err(error)
            }
            _ => Err(invalid(format!(
                "{error}. Check for an unfinished upload at {staged}"
            ))),
        };
    }

    // No cancellation from here through cleanup. A failed RPC may mean a lost
    // acknowledgement. Never overwrite an uncertain destination during rollback.
    if action.existing.is_some() {
        device
            .rename(target, &original)
            .map_err(|e| invalid(format!("{e}. Check {target}, {original} and {staged}")))?;
    }
    if let Err(error) = device.rename(&staged, target) {
        if action.existing.is_some()
            && matches!(device.inspect(target), Ok(None))
            && device.rename(&original, target).is_ok()
        {
            if device.remove(&staged).is_ok() {
                return Err(invalid(format!("{error}. Original file restored.")));
            }
            return Err(invalid(format!(
                "{error}. Original file restored. Check {staged}."
            )));
        }
        return Err(invalid(format!(
            "{error}. Check {target} and {staged}{}",
            if action.existing.is_some() {
                format!(". Original may be at {original}")
            } else {
                String::new()
            }
        )));
    }
    if action.existing.is_some() {
        // Keep the rollback copy until the destination itself verifies.
        let installed = device.inspect(target).map_err(|e| {
            invalid(format!(
                "{e}. Cannot verify replacement. Original saved at {original}"
            ))
        })?;
        if !installed.is_some_and(matches_backup) {
            return Err(invalid(format!(
                "Replacement failed verification. Original saved at {original}"
            )));
        }
        device.remove(&original).map_err(|e| {
            invalid(format!(
                "Replacement installed. Original may remain at {original}. {e}"
            ))
        })?;
        Ok(Outcome::Replaced)
    } else {
        Ok(Outcome::Created)
    }
}

fn apply(
    device: &mut dyn RestoreDevice,
    root: &Path,
    manifest: &BackupManifest,
    preview: &RestorePreview,
    cancelled: &dyn Fn() -> bool,
    mut progress: impl FnMut(u64, u64),
) -> RestoreReport {
    let total = manifest.entries.len();
    let mut report = RestoreReport {
        outcomes: vec![Outcome::NotRun; total],
        error: None,
    };
    progress(0, total as u64);
    for (i, (entry, action)) in manifest.entries.iter().zip(&preview.actions).enumerate() {
        let result = (|| {
            check_cancelled(cancelled)?;
            match action.action {
                RestoreActionKind::CreateFile | RestoreActionKind::OverwriteFile => {
                    install_file(device, root, entry, action, cancelled)
                }
                RestoreActionKind::CreateDirectory => {
                    recheck(device, action)?;
                    check_cancelled(cancelled)?;
                    device.mkdir(&entry.device_path)?;
                    Ok(Outcome::Created)
                }
                RestoreActionKind::KeepDirectory | RestoreActionKind::SkipIdentical => {
                    Ok(Outcome::Unchanged)
                }
                RestoreActionKind::TypeConflict => Err(invalid("Unresolved type conflict")),
            }
        })();
        match result {
            Ok(outcome) => report.outcomes[i] = outcome,
            Err(error) => {
                report.outcomes[i] = if matches!(error, FlipperError::TransferCancelled) {
                    Outcome::Cancelled
                } else {
                    Outcome::Failed
                };
                report.error = Some(format!("{}: {error}", entry.device_path));
                break;
            }
        }
        progress(i as u64 + 1, total as u64);
    }
    report
}

#[tauri::command]
pub fn backup_restore_apply_begin(state: State<AppState>) -> Result<u64> {
    state.operations.mint_id(OperationName::RestoreApply)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn backup_restore_apply(
    operation_id: u64,
    backup_path: String,
    confirmation: Confirmation,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    on_progress: Channel<RecoveryProgress>,
) -> Result<RestoreReport> {
    let operation = state
        .operations
        .begin_with_id(OperationName::RestoreApply, operation_id)?;
    let cancelled = operation.cancel_token();
    let root = PathBuf::from(backup_path);
    let manifest = verified_plan(
        root.clone(),
        operation_id,
        Arc::clone(&cancelled),
        on_progress.clone(),
    )
    .await?;
    let handle = connection_handle(&state.connection_owner)?;
    // A fatal RPC must reach the actor as an error. Return the partial
    // report separately so the UI can still show affected paths.
    let (partial, receiver) = std::sync::mpsc::sync_channel(1);
    let result = execute_connection(&handle, move |client| {
        let _operation = operation;
        if !confirmation.confirmed
            || client.restore_receipt.as_ref().map(|r| r.0) != Some(confirmation.preview_id)
        {
            return Err(invalid(
                "Preview this backup on the connected device and confirm the restore.",
            ));
        }
        let preview = inspect_plan(
            &manifest,
            client,
            confirmation.preview_id,
            operation_id,
            &cancelled,
            &on_progress,
        )?;
        authorize(
            &mut client.restore_receipt,
            &confirmation,
            &manifest,
            &preview,
        )?;
        let mut tracker = ProgressTracker::default();
        let mut device = FlipperRestoreDevice {
            client,
            fatal: None,
        };
        let report = apply(
            &mut device,
            &root,
            &manifest,
            &preview,
            &|| cancelled.load(Ordering::Acquire),
            |done, total| {
                send_progress(
                    &on_progress,
                    operation_id,
                    RecoveryStage::Restore,
                    tracker.update(done, total),
                );
            },
        );
        if let Some(error) = device.fatal {
            let _ = partial.send(report);
            return Err(error);
        }
        if report.error.is_none() {
            let total = manifest.entries.len() as u64;
            send_progress(
                &on_progress,
                operation_id,
                RecoveryStage::Done,
                tracker.finish(total, total),
            );
        }
        Ok(report)
    })
    .await;
    if let Err(FlipperError::ConnectionFatal(reason)) = &result {
        disconnect_failed_batch(&state, &handle, &app, reason).await;
        if let Ok(report) = receiver.try_recv() {
            return Ok(report);
        }
    }
    result
}

#[tauri::command]
pub fn cancel_restore_apply(operation_id: u64, state: State<AppState>) -> Result<()> {
    require_cancelled(
        state
            .operations
            .cancel(OperationName::RestoreApply, operation_id),
    )
}

#[cfg(test)]
mod tests;
