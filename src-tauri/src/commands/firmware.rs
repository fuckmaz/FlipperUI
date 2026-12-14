//! Tauri commands for the firmware-flash tool.
//!
//! `firmware_providers` / `firmware_fetch_directory` back the source picker;
//! `firmware_flash` runs the whole self-update pipeline (download → verify →
//! unpack → upload to `/ext/update` → `SystemUpdateRequest` → reboot into the
//! on-device updater), streaming `firmware-flash-progress` events the modal
//! renders as a live console.

use std::cell::Cell;
use std::collections::HashSet;
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, AppHandle, State};

use crate::commands::client::{connection_handle, execute_connection, retire_connection_owner};
use crate::commands::device::{
    device_info_from_handshake, list_ports, monitor_connection_owner, DeviceInfo,
};
use crate::error::{FlipperError, Result};
use crate::flipper::capabilities::normalize_device_handshake;
use crate::flipper::client::FlipperClient;
use crate::flipper::connection_actor::ConnectionHandle;
use crate::flipper::firmware;
use crate::flipper::transport::TransportKind;
use crate::flipper::{session, storage};
use crate::operation::{CancelOutcome, CommitOutcome, OperationName, OperationRegistry};
use crate::state::AppState;
use crate::sync::recover_lock;

const FIRMWARE_RECONNECT_TIMEOUT: Duration = Duration::from_secs(120);
const FIRMWARE_RECONNECT_INITIAL_BACKOFF: Duration = Duration::from_millis(250);
const FIRMWARE_RECONNECT_MAX_BACKOFF: Duration = Duration::from_secs(2);
const RESOURCE_MANIFEST_PATH: &str = "/ext/Manifest";
const MAX_RESOURCE_MANIFEST_BYTES: usize = 512 * 1024;

struct BoundedBytes {
    bytes: Vec<u8>,
    limit: usize,
    exceeded: bool,
}

impl BoundedBytes {
    fn new(limit: usize) -> Self {
        Self {
            bytes: Vec::new(),
            limit,
            exceeded: false,
        }
    }
}

impl Write for BoundedBytes {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        if self.bytes.len().saturating_add(buffer.len()) > self.limit {
            self.exceeded = true;
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "resource manifest exceeds verification limit",
            ));
        }
        self.bytes.extend_from_slice(buffer);
        Ok(buffer.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Static descriptor of a firmware source, surfaced to the source picker.
#[derive(Serialize)]
pub struct ProviderInfo {
    pub id: String,
    pub name: String,
    pub blurb: String,
}

/// The streamed flash-progress event payload (`firmware-flash-progress`).
///
/// `message` empty == a pure progress tick (move the footer bar, don't log a
/// line). Non-empty == a log line. `pct` is present for `download`/`upload`.
#[derive(Serialize, Clone)]
pub struct FlashProgress {
    #[serde(rename = "operationId")]
    operation_id: u64,
    /// download | verify | prepare | upload | install | reboot | done | error
    stage: String,
    message: String,
    pct: Option<u32>,
    /// info | ok | warn | error
    level: String,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FirmwareCancelStatus {
    Cancelled,
    TooLate,
    StaleOperation,
    NoActiveOperation,
}

#[derive(Serialize)]
pub struct FirmwareCancelResponse {
    status: FirmwareCancelStatus,
    message: String,
}

/// Where the bundle comes from. Remote sources identify a registered catalog
/// entry; URLs and checksums are deliberately not accepted from the webview.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum FlashSource {
    Remote {
        provider_id: String,
        channel_id: String,
        version: String,
        timestamp: u64,
        selection_token: String,
    },
    Local {
        local_path: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FlashOptions {
    /// Remove any existing bundle dir before uploading.
    clean: bool,
}

fn emit(
    on_progress: &Channel<FlashProgress>,
    operation_id: u64,
    stage: &str,
    level: &str,
    message: impl Into<String>,
    pct: Option<u32>,
) {
    let _ = on_progress.send(FlashProgress {
        operation_id,
        stage: stage.to_string(),
        message: message.into(),
        pct,
        level: level.to_string(),
    });
}

fn human_size(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = KB * 1024.0;
    let b = bytes as f64;
    if b < KB {
        format!("{bytes} B")
    } else if b < MB {
        format!("{:.1} KB", b / KB)
    } else {
        format!("{:.2} MB", b / MB)
    }
}

fn overall_pct(done: u64, total: u64) -> u32 {
    if total == 0 {
        return 100;
    }
    ((done.saturating_mul(100)) / total).min(100) as u32
}

fn ensure_not_cancelled(cancelled: &dyn Fn() -> bool) -> Result<()> {
    if cancelled() {
        Err(FlipperError::TransferCancelled)
    } else {
        Ok(())
    }
}

fn begin_firmware_commit(registry: &OperationRegistry, operation_id: u64) -> Result<()> {
    let outcome = registry.begin_commit(OperationName::Firmware, operation_id);
    match outcome {
        CommitOutcome::Started => Ok(()),
        CommitOutcome::Cancelled => Err(FlipperError::TransferCancelled),
        CommitOutcome::Stale => Err(FlipperError::Internal(
            "firmware operation is no longer active".into(),
        )),
    }
}

/// Cancel only the active firmware flash. Once the operation crosses the
/// updater-request commit barrier, cancellation cannot safely claim success:
/// the device may already be staging or rebooting.
#[tauri::command]
pub fn cancel_firmware_flash(
    operation_id: u64,
    state: State<AppState>,
) -> Result<FirmwareCancelResponse> {
    let outcome = state
        .operations
        .cancel(OperationName::Firmware, operation_id);
    let response = match outcome {
        CancelOutcome::Requested | CancelOutcome::AlreadyRequested => FirmwareCancelResponse {
            status: FirmwareCancelStatus::Cancelled,
            message: "Firmware cancellation requested".into(),
        },
        CancelOutcome::TooLate => FirmwareCancelResponse {
            status: FirmwareCancelStatus::TooLate,
            message: "The updater request has started; it is too late to cancel safely".into(),
        },
        CancelOutcome::Stale => FirmwareCancelResponse {
            status: FirmwareCancelStatus::StaleOperation,
            message: "That firmware operation has already finished; cancellation was rejected"
                .into(),
        },
        CancelOutcome::Unknown => FirmwareCancelResponse {
            status: FirmwareCancelStatus::NoActiveOperation,
            message: "No matching firmware flash is active".into(),
        },
    };
    Ok(response)
}

/// Send the UPDATE reboot and always invalidate the client slot afterwards.
/// Even a reported write failure may have partially reached the device, so the
/// old transport must never be reused.
#[cfg(test)]
fn reboot_into_updater(client_slot: &mut Option<FlipperClient>) -> Result<()> {
    let result = match client_slot.as_mut() {
        Some(client) => session::reboot(client, 2),
        None => Err(FlipperError::NotConnected),
    };
    *client_slot = None;
    result
}

/// Treat "already exists" as success for an mkdir that's only there to ensure a
/// directory is present.
fn ignore_already_exists(r: Result<()>) -> Result<()> {
    match r {
        // ERROR_STORAGE_EXIST = 6
        Err(FlipperError::Rpc { status: 6, .. }) => Ok(()),
        other => other,
    }
}

/// Cleaning an absent update directory is success; every other storage error
/// must be surfaced rather than silently turning a denied/failed clean into a
/// mixed old/new update bundle.
fn ignore_not_exist(r: Result<()>) -> Result<()> {
    match r {
        // ERROR_STORAGE_NOT_EXIST = 7
        Err(FlipperError::Rpc { status: 7, .. }) => Ok(()),
        other => other,
    }
}

#[cfg(test)]
fn is_fatal_device_error(error: &FlipperError) -> bool {
    match error {
        FlipperError::Serial(_) => true,
        FlipperError::Io(io) => !matches!(
            io.kind(),
            std::io::ErrorKind::Interrupted | std::io::ErrorKind::WouldBlock
        ),
        FlipperError::Decode(_) | FlipperError::Encode(_) => true,
        _ => false,
    }
}

/// Map a non-OK `UpdateResultCode` to an actionable message.
fn update_code_message(code: i32) -> String {
    let detail = match code {
        1 => "manifest path is invalid",
        2 => "manifest folder not found",
        3 => "manifest is invalid",
        4 => "an update stage file is missing",
        5 => "a stage failed its integrity check",
        6 => "manifest pointer error",
        7 => "firmware target mismatch (wrong hardware)",
        8 => "manifest version is outdated for this firmware",
        9 => "internal storage is full",
        _ => "unspecified updater error",
    };
    format!("Flipper rejected the update: {detail} (code {code})")
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FirmwareVerificationExpectation {
    hardware_uid: String,
    firmware_version: String,
    resource_timestamp: Option<u64>,
}

#[derive(Debug, PartialEq, Eq)]
struct InstalledFirmwareState {
    hardware_uid: String,
    firmware_version: String,
    resource_timestamp: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ReconnectSchedule {
    deadline: Instant,
    next_backoff: Duration,
}

impl ReconnectSchedule {
    fn new(now: Instant, timeout: Duration) -> Self {
        Self {
            deadline: now + timeout,
            next_backoff: FIRMWARE_RECONNECT_INITIAL_BACKOFF,
        }
    }

    fn retry_after(&mut self, now: Instant) -> Option<Duration> {
        let remaining = self.deadline.checked_duration_since(now)?;
        if remaining.is_zero() {
            return None;
        }
        let delay = self.next_backoff.min(remaining);
        self.next_backoff = self
            .next_backoff
            .saturating_mul(2)
            .min(FIRMWARE_RECONNECT_MAX_BACKOFF);
        Some(delay)
    }
}

fn parse_resource_manifest_timestamp(bytes: &[u8]) -> Result<u64> {
    if bytes.len() > MAX_RESOURCE_MANIFEST_BYTES {
        return Err(FlipperError::Internal(format!(
            "installed resource manifest exceeds {MAX_RESOURCE_MANIFEST_BYTES} bytes"
        )));
    }
    let text = std::str::from_utf8(bytes)
        .map_err(|_| FlipperError::Internal("installed resource manifest is not UTF-8".into()))?;
    let mut timestamp = None;
    for line in text.lines() {
        let Some((key, value)) = line.trim().split_once(':') else {
            continue;
        };
        if key.trim() == "T" {
            if timestamp.is_some() {
                return Err(FlipperError::Internal(
                    "installed resource manifest contains duplicate timestamps".into(),
                ));
            }
            let parsed = value.trim().parse::<u64>().map_err(|_| {
                FlipperError::Internal(
                    "installed resource manifest has an invalid timestamp".into(),
                )
            })?;
            if parsed == 0 {
                return Err(FlipperError::Internal(
                    "installed resource manifest timestamp is zero".into(),
                ));
            }
            timestamp = Some(parsed);
        }
    }
    timestamp.ok_or_else(|| {
        FlipperError::Internal("installed resource manifest has no timestamp".into())
    })
}

fn verify_installed_firmware(
    expected: &FirmwareVerificationExpectation,
    installed: &InstalledFirmwareState,
) -> Result<()> {
    if installed.hardware_uid != expected.hardware_uid {
        return Err(FlipperError::Internal(format!(
            "reconnected device UID mismatch (expected {}, got {})",
            expected.hardware_uid, installed.hardware_uid
        )));
    }
    if installed.firmware_version.trim() != expected.firmware_version.trim() {
        return Err(FlipperError::Internal(format!(
            "installed firmware version mismatch (expected {}, got {})",
            expected.firmware_version, installed.firmware_version
        )));
    }
    if let Some(timestamp) = expected.resource_timestamp {
        if installed.resource_timestamp != timestamp {
            return Err(FlipperError::Internal(format!(
                "installed resources mismatch (expected timestamp {timestamp}, got {})",
                installed.resource_timestamp
            )));
        }
    }
    Ok(())
}

fn reconcile_target_version(
    catalog_version: Option<String>,
    bundle_version: &str,
) -> Result<String> {
    let bundle_version = bundle_version.trim();
    if let Some(catalog_version) = catalog_version {
        if bundle_version != catalog_version.trim() {
            return Err(FlipperError::Internal(format!(
                "firmware bundle version mismatch (catalog {catalog_version}, bundle {bundle_version})"
            )));
        }
    }
    Ok(bundle_version.to_string())
}

enum ReconnectProbe {
    Ready {
        info: Box<DeviceInfo>,
        client: Box<FlipperClient>,
    },
    Retry(String),
    Rejected(FlipperError),
}

fn probe_reconnected_device(expected: &FirmwareVerificationExpectation) -> ReconnectProbe {
    let ports = match list_ports() {
        Ok(ports) => ports,
        Err(error) => return ReconnectProbe::Retry(error.to_string()),
    };
    let mut last_error = "waiting for the Flipper USB port".to_string();
    for port in ports.into_iter().filter(|port| port.is_flipper) {
        let mut client = match session::open_session(&port.name) {
            Ok(client) => client,
            Err(error) => {
                last_error = error.to_string();
                continue;
            }
        };
        let info_map = match session::get_device_info(&mut client) {
            Ok(info) => info,
            Err(error) => {
                last_error = error.to_string();
                continue;
            }
        };
        let info =
            match device_info_from_handshake(port.name.clone(), &info_map, TransportKind::Serial) {
                Ok(info) => info,
                Err(error) => return ReconnectProbe::Rejected(error),
            };
        if info.hardware_uid.as_deref() != Some(expected.hardware_uid.as_str()) {
            last_error = format!("ignoring a different Flipper on {}", port.name);
            continue;
        }
        let manifest_size = match storage::storage_stat(&mut client, RESOURCE_MANIFEST_PATH) {
            Ok(file) => file.size as usize,
            Err(error) => {
                last_error = format!("device returned before resources were readable: {error}");
                continue;
            }
        };
        if manifest_size > MAX_RESOURCE_MANIFEST_BYTES {
            return ReconnectProbe::Rejected(FlipperError::Internal(format!(
                "installed resource manifest exceeds {MAX_RESOURCE_MANIFEST_BYTES} bytes"
            )));
        }
        let mut manifest = BoundedBytes::new(MAX_RESOURCE_MANIFEST_BYTES);
        let manifest_result = storage::storage_read_to_writer(
            &mut client,
            RESOURCE_MANIFEST_PATH,
            &mut manifest,
            None,
            |_done, _total| {},
            || false,
        );
        if manifest.exceeded {
            return ReconnectProbe::Rejected(FlipperError::Internal(format!(
                "installed resource manifest exceeds {MAX_RESOURCE_MANIFEST_BYTES} bytes"
            )));
        }
        if let Err(error) = manifest_result {
            last_error = format!("device returned before resources were readable: {error}");
            continue;
        }
        let resource_timestamp = match parse_resource_manifest_timestamp(&manifest.bytes) {
            Ok(timestamp) => timestamp,
            Err(error) => return ReconnectProbe::Rejected(error),
        };
        let installed = InstalledFirmwareState {
            hardware_uid: info.hardware_uid.clone().unwrap_or_default(),
            firmware_version: info.firmware_version.clone().unwrap_or_default(),
            resource_timestamp,
        };
        if let Err(error) = verify_installed_firmware(expected, &installed) {
            return ReconnectProbe::Rejected(error);
        }
        return ReconnectProbe::Ready {
            info: Box::new(info),
            client: Box::new(client),
        };
    }
    ReconnectProbe::Retry(last_error)
}

async fn reconnect_and_verify(
    expected: FirmwareVerificationExpectation,
    state: &AppState,
    app: AppHandle,
    on_progress: &Channel<FlashProgress>,
    operation_id: u64,
) -> Result<DeviceInfo> {
    let mut schedule = ReconnectSchedule::new(Instant::now(), FIRMWARE_RECONNECT_TIMEOUT);
    loop {
        let probe_expected = expected.clone();
        let probe =
            tauri::async_runtime::spawn_blocking(move || probe_reconnected_device(&probe_expected))
                .await
                .map_err(|error| FlipperError::Internal(error.to_string()))?;
        match probe {
            ReconnectProbe::Ready { info, client } => {
                let owner = ConnectionHandle::spawn(*client)
                    .map_err(crate::commands::client::map_actor_error)?;
                let lifecycle = Arc::clone(&state.connection_lifecycle);
                let lifecycle_guard = lifecycle.lock().await;
                let installed_owner = {
                    let mut slot = recover_lock(&state.connection_owner, "connection-owner");
                    if slot.is_some() {
                        false
                    } else {
                        *slot = Some(owner.clone());
                        true
                    }
                };
                if !installed_owner {
                    drop(lifecycle_guard);
                    let _ = owner.shutdown().await;
                    return Err(FlipperError::ConnectionBusy);
                }
                monitor_connection_owner(
                    owner,
                    Arc::clone(&state.connection_owner),
                    Arc::clone(&state.connection_lifecycle),
                    Arc::clone(&state.ble_cancel_tx),
                    app,
                );
                return Ok(*info);
            }
            ReconnectProbe::Rejected(error) => return Err(error),
            ReconnectProbe::Retry(reason) => {
                let Some(delay) = schedule.retry_after(Instant::now()) else {
                    return Err(FlipperError::ConnectionTimeout {
                        message: format!(
                            "firmware updater did not reconnect a verified device: {reason}"
                        ),
                        command_id: None,
                    });
                };
                emit(
                    on_progress,
                    operation_id,
                    "reconnect",
                    "info",
                    format!("Waiting for updated device: {reason}"),
                    None,
                );
                tokio::time::sleep(delay).await;
            }
        }
    }
}

/// Ensure every ancestor directory of `rel_path` exists under `base`, recording
/// what we've made so repeated prefixes aren't re-created. Flat bundles (the
/// common case) hit this zero times.
fn ensure_parent_dirs(
    client: &mut FlipperClient,
    base: &str,
    rel_path: &str,
    made: &mut HashSet<String>,
    cancelled: &dyn Fn() -> bool,
) -> Result<()> {
    let Some((dir_part, _)) = rel_path.rsplit_once('/') else {
        return Ok(());
    };
    let mut acc = base.to_string();
    for seg in dir_part.split('/') {
        acc.push('/');
        acc.push_str(seg);
        if made.insert(acc.clone()) {
            ensure_not_cancelled(cancelled)?;
            ignore_already_exists(storage::storage_mkdir(client, &acc))?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn firmware_providers() -> Vec<ProviderInfo> {
    firmware::PROVIDERS
        .iter()
        .map(|p| ProviderInfo {
            id: p.id.to_string(),
            name: p.name.to_string(),
            blurb: p.blurb.to_string(),
        })
        .collect()
}

/// Fetch + normalize a provider's `directory.json`. Pure network — no device
/// lock — so it works even while a transfer is busy.
#[tauri::command(rename_all = "snake_case")]
pub async fn firmware_fetch_directory(provider_id: String) -> Result<firmware::FirmwareCatalog> {
    let p = firmware::provider(&provider_id).ok_or_else(|| {
        FlipperError::Internal(format!("unknown firmware provider: {provider_id}"))
    })?;
    tauri::async_runtime::spawn_blocking(move || firmware::fetch_catalog(p))
        .await
        .map_err(|e| FlipperError::Internal(e.to_string()))?
}

/// Run the full self-update pipeline. Emits `firmware-flash-progress` events
/// throughout. Success is reported only after the same device reconnects and
/// its installed firmware and resource manifest pass post-install verification.
#[tauri::command]
pub async fn firmware_flash(
    source: FlashSource,
    options: FlashOptions,
    state: State<'_, AppState>,
    app: AppHandle,
    on_progress: Channel<FlashProgress>,
) -> Result<()> {
    let owner = Arc::clone(&state.connection_owner);
    let operations = Arc::clone(&state.operations);
    let operation = operations.begin(OperationName::Firmware)?;
    let operation_id = operation.id();
    let cancelled = operation.cancel_token();
    let _operation = operation;
    emit(
        &on_progress,
        operation_id,
        "download",
        "info",
        "Preparing firmware operation…",
        Some(0),
    );
    let committed = Arc::new(AtomicBool::new(false));
    let committed_in_job = Arc::clone(&committed);
    let handle = connection_handle(&owner)?;
    let progress_for_job = on_progress.clone();

    let result = execute_connection(&handle, move |client| {
        let on_progress = progress_for_job;
        let is_cancelled = || cancelled.load(Ordering::Acquire);
        ensure_not_cancelled(&is_cancelled)?;
        let baseline_info = session::get_device_info(client)?;
        let baseline = normalize_device_handshake(&baseline_info, client.kind())?;

        // ── 1. Acquire the bundle bytes ────────────────────────────────────
        let (
            bytes,
            expected_sha256,
            expected_firmware_version,
            expected_resource_timestamp,
        ): (Vec<u8>, Option<String>, Option<String>, Option<u64>) = match source {
            FlashSource::Local { local_path } => {
                emit(
                    &on_progress,
                    operation_id,
                    "download",
                    "info",
                    format!("Reading {local_path}"),
                    None,
                );
                let data = firmware::read_local_archive(std::path::Path::new(&local_path))?;
                emit(
                    &on_progress,
                    operation_id,
                    "download",
                    "ok",
                    format!(
                        "Loaded {} ({})",
                        short_name(&local_path),
                        human_size(data.len() as u64)
                    ),
                    Some(100),
                );
                (data, None, None, None)
            }
            FlashSource::Remote {
                provider_id,
                channel_id,
                version,
                timestamp,
                selection_token,
            } => {
                let provider = firmware::provider(&provider_id).ok_or_else(|| {
                    FlipperError::Internal(format!("unknown firmware provider: {provider_id}"))
                })?;
                emit(
                    &on_progress,
                    operation_id,
                    "download",
                    "info",
                    "Resolving the selected build from the provider catalog…",
                    Some(0),
                );
                let resolved = firmware::resolve_firmware(
                    provider,
                    &channel_id,
                    &version,
                    timestamp,
                    &selection_token,
                )?;
                emit(
                    &on_progress,
                    operation_id,
                    "download",
                    "info",
                    format!("Downloading {}", resolved.label),
                    Some(0),
                );
                let last_pct = Cell::new(-1i32);
                let download_progress = on_progress.clone();
                let data = firmware::download(
                    &resolved.url,
                    provider.download_hosts,
                    |done, total| {
                        let pct = overall_pct(done, total) as i32;
                        if pct != last_pct.get() {
                            last_pct.set(pct);
                            emit(
                                &download_progress,
                                operation_id,
                                "download",
                                "info",
                                "",
                                Some(pct as u32),
                            );
                        }
                    },
                    &is_cancelled,
                )?;
                emit(
                    &on_progress,
                    operation_id,
                    "download",
                    "ok",
                    format!("Downloaded {}", human_size(data.len() as u64)),
                    Some(100),
                );
                (
                    data,
                    Some(resolved.sha256),
                    Some(version),
                    Some(timestamp),
                )
            }
        };

        if is_cancelled() {
            return Err(FlipperError::TransferCancelled);
        }

        // ── 2. Verify checksum ─────────────────────────────────────────────
        // Online bundles always have a backend-resolved mandatory checksum.
        // Local archives have no trusted expected value, but remain fully
        // subject to the structural and resource validation below.
        if let Some(expected) = expected_sha256 {
            emit(
                &on_progress,
                operation_id,
                "verify",
                "info",
                "Verifying SHA-256…",
                None,
            );
            let actual = firmware::sha256_hex(&bytes);
            if !actual.eq_ignore_ascii_case(&expected) {
                emit(
                    &on_progress,
                    operation_id,
                    "verify",
                    "error",
                    "Checksum mismatch — aborting",
                    None,
                );
                return Err(FlipperError::Internal(
                    "SHA-256 mismatch: the download is corrupt or was tampered with".into(),
                ));
            }
            emit(
                &on_progress,
                operation_id,
                "verify",
                "ok",
                "Checksum verified",
                None,
            );
        } else {
            emit(
                &on_progress,
                operation_id,
                "verify",
                "info",
                "Local archive — validating structure and resource limits",
                None,
            );
        }

        // ── 3. Unpack the .tgz ─────────────────────────────────────────────
        emit(
            &on_progress,
            operation_id,
            "prepare",
            "info",
            "Unpacking update bundle…",
            None,
        );
        let bundle = firmware::unpack_update_archive(&bytes)?;
        let expected_firmware_version =
            reconcile_target_version(expected_firmware_version, &bundle.firmware_version)?;
        let dir = format!("/ext/update/{}", bundle.top_dir);
        let manifest_path = format!("{dir}/{}", bundle.manifest_rel);
        let verification = FirmwareVerificationExpectation {
            hardware_uid: baseline.hardware_uid,
            firmware_version: expected_firmware_version,
            resource_timestamp: expected_resource_timestamp,
        };
        let total = bundle.total_bytes();
        emit(
            &on_progress,
            operation_id,
            "prepare",
            "ok",
            format!("{} files · {}", bundle.files.len(), human_size(total)),
            None,
        );

        // ── 4. Device IO: upload → stage update → reboot ───────────────────
        // This complete sequence is one actor job, so no other RPC can observe
        // a partially-cleaned or partially-uploaded staging directory.
        let device_result: Result<()> = (|| {
            ensure_not_cancelled(&is_cancelled)?;

            if options.clean {
                ensure_not_cancelled(&is_cancelled)?;
                emit(
                    &on_progress,
                    operation_id,
                    "upload",
                    "info",
                    "Clearing /ext/update…",
                    None,
                );
                ignore_not_exist(storage::storage_delete(client, &dir, true))?;
            }

            ensure_not_cancelled(&is_cancelled)?;
            ignore_already_exists(storage::storage_mkdir(client, "/ext/update"))?;
            ensure_not_cancelled(&is_cancelled)?;
            ignore_already_exists(storage::storage_mkdir(client, &dir))?;

            let mut made_dirs: HashSet<String> = HashSet::new();
            let mut done: u64 = 0;
            let last_up_pct = Cell::new(-1i32);
            for file in &bundle.files {
                ensure_not_cancelled(&is_cancelled)?;
                ensure_parent_dirs(
                    client,
                    &dir,
                    &file.rel_path,
                    &mut made_dirs,
                    &is_cancelled,
                )?;
                ensure_not_cancelled(&is_cancelled)?;
                let remote = format!("{dir}/{}", file.rel_path);
                emit(
                    &on_progress,
                    operation_id,
                    "upload",
                    "info",
                    format!(
                        "↑ {}  ({})",
                        file.rel_path,
                        human_size(file.data.len() as u64)
                    ),
                    Some(overall_pct(done, total)),
                );
                let start = done;
                let upload_progress = on_progress.clone();
                storage::storage_write(
                    client,
                    &remote,
                    &file.data,
                    |sent, _| {
                        let cur = start.saturating_add(sent as u64);
                        let pct = overall_pct(cur, total) as i32;
                        if pct != last_up_pct.get() {
                            last_up_pct.set(pct);
                            emit(
                                &upload_progress,
                                operation_id,
                                "upload",
                                "info",
                                "",
                                Some(pct as u32),
                            );
                        }
                    },
                    is_cancelled,
                )?;
                ensure_not_cancelled(&is_cancelled)?;
                done = done.saturating_add(file.data.len() as u64);
            }
            ensure_not_cancelled(&is_cancelled)?;
            emit(
                &on_progress,
                operation_id,
                "upload",
                "ok",
                "Upload complete",
                Some(100),
            );

            // Atomically cross the irreversible boundary immediately before
            // the updater request. A concurrent cancel either marks the
            // operation first and prevents this call, or observes Committing
            // and reports that it is too late. Once committed, request_update
            // and reboot are one uninterrupted sequence.
            ensure_not_cancelled(&is_cancelled)?;
            emit(
                &on_progress,
                operation_id,
                "install",
                "info",
                "Sending update request…",
                None,
            );
            begin_firmware_commit(&operations, operation_id)?;
            committed_in_job.store(true, Ordering::Release);
            let code = session::request_update(client, &manifest_path)?;
            if code != 0 {
                let msg = update_code_message(code);
                emit(
                    &on_progress,
                    operation_id,
                    "install",
                    "error",
                    msg.clone(),
                    None,
                );
                return Err(FlipperError::Internal(msg));
            }
            emit(
                &on_progress,
                operation_id,
                "install",
                "ok",
                "Update staged on device",
                None,
            );

            emit(
                &on_progress,
                operation_id,
                "reboot",
                "info",
                "Rebooting into updater…",
                None,
            );
            let reboot_result = session::reboot(client, 2);
            if let Err(error) = reboot_result {
                emit(
                    &on_progress,
                    operation_id,
                    "reboot",
                    "error",
                    "Updater start is indeterminate — check the device screen and reconnect before retrying",
                    None,
                );
                return Err(error);
            }
            Ok(())
        })();
        device_result?;

        Ok(verification)
    })
    .await;

    // Once the updater request begins, the old transport is never reusable,
    // even if the reboot write reports an error after partially reaching the
    // device. Retire the actor rather than returning its client to shared state.
    if committed.load(Ordering::Acquire) {
        let lifecycle = Arc::clone(&state.connection_lifecycle);
        let _lifecycle = lifecycle.lock().await;
        if retire_connection_owner(&owner, &handle) {
            let _ = handle.shutdown().await;
            if let Some(cancel) = recover_lock(&state.ble_cancel_tx, "ble-cancel-slot").take() {
                let _ = cancel.send(());
            }
        }
    }
    let verification = result?;
    emit(
        &on_progress,
        operation_id,
        "reconnect",
        "info",
        "Updater started — waiting for the device to return…",
        None,
    );
    let installed =
        reconnect_and_verify(verification, &state, app, &on_progress, operation_id).await?;
    emit(
        &on_progress,
        operation_id,
        "verify-install",
        "ok",
        format!(
            "Installed firmware {} and resources verified",
            installed.firmware_version.as_deref().unwrap_or("unknown")
        ),
        None,
    );
    emit(
        &on_progress,
        operation_id,
        "done",
        "ok",
        "Firmware update completed and the device reconnected",
        Some(100),
    );
    Ok(())
}

fn short_name(path: &str) -> String {
    path.rsplit(['/', '\\']).next().unwrap_or(path).to_string()
}

#[cfg(test)]
mod tests {
    use std::io;
    use std::io::Write as _;
    use std::time::Duration;

    use crate::flipper::client::FlipperClient;
    use crate::flipper::transport::{Transport, TransportKind};

    use super::{
        ensure_not_cancelled, ignore_not_exist, is_fatal_device_error,
        parse_resource_manifest_timestamp, reboot_into_updater, reconcile_target_version,
        verify_installed_firmware, FirmwareVerificationExpectation, FlashOptions, FlashSource,
        InstalledFirmwareState, ReconnectSchedule, FIRMWARE_RECONNECT_MAX_BACKOFF,
        MAX_RESOURCE_MANIFEST_BYTES,
    };
    use crate::error::FlipperError;

    struct FailingWriteTransport;

    impl Transport for FailingWriteTransport {
        fn read_exact(&mut self, _buf: &mut [u8]) -> io::Result<()> {
            Err(io::Error::new(io::ErrorKind::UnexpectedEof, "no reads"))
        }

        fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
            Ok(0)
        }

        fn write_all(&mut self, _buf: &[u8]) -> io::Result<()> {
            Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "reboot write failed",
            ))
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }

        fn set_timeout(&mut self, _dur: Duration) -> io::Result<()> {
            Ok(())
        }

        fn unread(&mut self, _bytes: &[u8]) {}

        fn kind(&self) -> TransportKind {
            TransportKind::Serial
        }
    }

    #[test]
    fn remote_flash_source_accepts_only_catalog_identity() {
        let selected = serde_json::json!({
            "kind": "remote",
            "provider_id": "official",
            "channel_id": "release",
            "version": "1.4.3",
            "timestamp": 1_765_000_000u64,
            "selection_token": "a".repeat(64),
        });
        assert!(serde_json::from_value::<FlashSource>(selected).is_ok());
    }

    #[test]
    fn remote_flash_source_rejects_webview_url_and_checksum() {
        let untrusted = serde_json::json!({
            "kind": "remote",
            "provider_id": "official",
            "channel_id": "release",
            "version": "1.4.3",
            "timestamp": 1_765_000_000u64,
            "selection_token": "a".repeat(64),
            "url": "https://evil.test/firmware.tgz",
            "sha256": "a".repeat(64),
            "label": "untrusted",
        });
        assert!(serde_json::from_value::<FlashSource>(untrusted).is_err());
    }

    #[test]
    fn flash_options_reject_stale_security_fields() {
        assert!(serde_json::from_value::<FlashOptions>(serde_json::json!({
            "clean": true,
        }))
        .is_ok());

        let stale = serde_json::json!({
            "clean": true,
            "verify": false,
            "url": "https://evil.test/firmware.tgz",
            "sha256": "a".repeat(64),
        });
        assert!(serde_json::from_value::<FlashOptions>(stale).is_err());
    }

    #[test]
    fn updater_reboot_propagates_write_failure_and_clears_client() {
        let mut client = Some(FlipperClient::new(Box::new(FailingWriteTransport)));
        let result = reboot_into_updater(&mut client);
        assert!(result.is_err());
        assert!(client.is_none());
    }

    #[test]
    fn cancellation_barrier_prevents_the_next_mutation_stage() {
        assert!(ensure_not_cancelled(&|| false).is_ok());
        assert!(matches!(
            ensure_not_cancelled(&|| true),
            Err(FlipperError::TransferCancelled)
        ));
    }

    #[test]
    fn resource_manifest_requires_one_nonzero_timestamp() {
        assert_eq!(
            parse_resource_manifest_timestamp(b"V:0\nT:1765000000\nD:resource-pack\n")
                .expect("valid resource manifest"),
            1_765_000_000
        );

        for invalid in [
            b"V:0\nD:resource-pack\n".as_slice(),
            b"V:0\nT:0\n".as_slice(),
            b"V:0\nT:not-a-number\n".as_slice(),
            b"V:0\nT:1\nT:2\n".as_slice(),
            &[0xff, 0xfe],
        ] {
            assert!(parse_resource_manifest_timestamp(invalid).is_err());
        }
        assert!(
            parse_resource_manifest_timestamp(&vec![b'x'; MAX_RESOURCE_MANIFEST_BYTES + 1])
                .is_err()
        );

        let mut bounded = super::BoundedBytes::new(4);
        bounded.write_all(b"1234").unwrap();
        assert!(bounded.write_all(b"5").is_err());
        assert!(bounded.exceeded);
    }

    #[test]
    fn remote_install_verification_requires_exact_identity_and_payload() {
        let expected = FirmwareVerificationExpectation {
            hardware_uid: "uid-123".into(),
            firmware_version: "1.4.3".into(),
            resource_timestamp: Some(1_765_000_000),
        };
        let installed = InstalledFirmwareState {
            hardware_uid: "uid-123".into(),
            firmware_version: "1.4.3".into(),
            resource_timestamp: 1_765_000_000,
        };
        assert!(verify_installed_firmware(&expected, &installed).is_ok());

        let mut mismatch = installed;
        mismatch.hardware_uid = "uid-456".into();
        assert!(verify_installed_firmware(&expected, &mismatch).is_err());
        mismatch.hardware_uid = "uid-123".into();
        mismatch.firmware_version = "1.4.2".into();
        assert!(verify_installed_firmware(&expected, &mismatch).is_err());
        mismatch.firmware_version = "1.4.3".into();
        mismatch.resource_timestamp = 1_764_999_999;
        assert!(verify_installed_firmware(&expected, &mismatch).is_err());
    }

    #[test]
    fn local_install_verification_requires_manifest_version_and_same_device() {
        let expected = FirmwareVerificationExpectation {
            hardware_uid: "uid-123".into(),
            firmware_version: "custom-build".into(),
            resource_timestamp: None,
        };
        let installed = InstalledFirmwareState {
            hardware_uid: "uid-123".into(),
            firmware_version: "custom-build".into(),
            resource_timestamp: 42,
        };
        assert!(verify_installed_firmware(&expected, &installed).is_ok());
        assert_eq!(
            reconcile_target_version(None, " custom-build ").unwrap(),
            "custom-build"
        );
        assert!(reconcile_target_version(Some("catalog-build".into()), "other-build").is_err());
    }

    #[test]
    fn reconnect_schedule_is_bounded_and_deterministic() {
        let start = std::time::Instant::now();
        let mut schedule = ReconnectSchedule::new(start, Duration::from_secs(5));
        assert_eq!(
            schedule.retry_after(start),
            Some(Duration::from_millis(250))
        );
        assert_eq!(
            schedule.retry_after(start + Duration::from_millis(250)),
            Some(Duration::from_millis(500))
        );
        assert_eq!(
            schedule.retry_after(start + Duration::from_millis(750)),
            Some(Duration::from_secs(1))
        );
        assert_eq!(
            schedule.retry_after(start + Duration::from_millis(1_750)),
            Some(FIRMWARE_RECONNECT_MAX_BACKOFF)
        );
        assert_eq!(
            schedule.retry_after(start + Duration::from_millis(4_750)),
            Some(Duration::from_millis(250))
        );
        assert_eq!(schedule.retry_after(start + Duration::from_secs(5)), None);
        assert_eq!(schedule.retry_after(start + Duration::from_secs(6)), None);
    }

    #[test]
    fn clean_delete_ignores_only_storage_not_exist() {
        assert!(ignore_not_exist(Err(FlipperError::Rpc {
            status: 7,
            command_id: 1,
        }))
        .is_ok());
        for status in [5, 6, 8, 9, 10, 11] {
            assert!(ignore_not_exist(Err(FlipperError::Rpc {
                status,
                command_id: 1,
            }))
            .is_err());
        }
    }

    #[test]
    fn fatal_device_error_classifier_matches_transport_failures() {
        assert!(is_fatal_device_error(&FlipperError::Io(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "gone",
        ))));
        assert!(!is_fatal_device_error(&FlipperError::TransferCancelled));
        assert!(!is_fatal_device_error(&FlipperError::Rpc {
            status: 9,
            command_id: 1,
        }));
    }
}
