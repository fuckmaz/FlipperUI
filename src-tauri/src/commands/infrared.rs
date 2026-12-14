use std::sync::Arc;

use tauri::{ipc::Channel, State};

use crate::commands::library_scan::{run_library_scan, ScanProgressEvent};
use crate::commands::path::DevicePath;
use crate::error::Result;
use crate::flipper::infrared::{self, IrEntry};
use crate::flipper::library_walk;
use crate::operation::{require_cancelled, OperationName};
use crate::state::AppState;

/// Recursively scan a directory for .ir files and parse their signal blocks.
/// Emits `infrared-scan-progress` events as it works.
#[tauri::command(rename_all = "snake_case")]
pub async fn infrared_scan(
    root: DevicePath,
    excluded_dirs: Vec<DevicePath>,
    cached: Option<Vec<IrEntry>>,
    state: State<'_, AppState>,
    on_progress: Channel<ScanProgressEvent>,
) -> Result<Vec<IrEntry>> {
    let operation = state.operations.begin(OperationName::InfraredScan)?;
    let operation_id = operation.id();
    let cancelled = operation.cancel_token();
    let _ = on_progress.send(ScanProgressEvent {
        operation_id,
        scanned: 0,
        total: 0,
        current_path: root.to_string(),
    });
    let _operation = operation;
    run_library_scan(
        Arc::clone(&state.connection_owner),
        cancelled,
        operation_id,
        on_progress,
        vec![root],
        excluded_dirs,
        false,
        cached,
        |entry| &entry.path,
        |file| library_walk::has_extension_ci(&file.path, ".ir"),
        infrared::scan_index_batch,
    )
    .await
}

#[tauri::command]
pub fn infrared_cancel_scan(operation_id: u64, state: State<AppState>) -> Result<()> {
    require_cancelled(
        state
            .operations
            .cancel(OperationName::InfraredScan, operation_id),
    )
}
