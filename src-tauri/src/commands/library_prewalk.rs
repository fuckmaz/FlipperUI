//! Tauri command for the pre-scan directory size/density walk.
//!
//! Frontend flow: each library view calls `library_prewalk` first; if the
//! returned list is non-empty the user picks dirs to add to the persistent
//! exclusion list, then the real scan starts. See
//! [`crate::flipper::library_prewalk`] for the walker itself.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, State};

use crate::commands::library_scan::build_directory_index;
use crate::commands::path::DevicePath;
use crate::error::Result;
use crate::flipper::library_prewalk::{self, DirStat};
use crate::operation::{require_cancelled, OperationName};
use crate::state::AppState;

/// Which library the prewalk is being run for. Used purely to route to the
/// existing per-library cancel flag — the prewalk itself is library-agnostic.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PrewalkLibrary {
    Subghz,
    Infrared,
    Nfc,
    Rfid,
    Badusb,
}

#[derive(Serialize, Clone)]
pub struct PrewalkProgressEvent {
    #[serde(rename = "operationId")]
    operation_id: u64,
    visited: u32,
    current_path: String,
}

/// Walk `roots` recursively, returning only the directories that crossed the
/// entry-count or large-file thresholds. Emits `library-prewalk-progress`
/// events so the UI can show motion during slow (BLE) walks.
#[tauri::command(rename_all = "snake_case")]
pub async fn library_prewalk(
    library: PrewalkLibrary,
    roots: Vec<DevicePath>,
    excluded_dirs: Vec<DevicePath>,
    state: State<'_, AppState>,
    on_progress: Channel<PrewalkProgressEvent>,
) -> Result<Vec<DirStat>> {
    let _ = library;
    let operation = state.operations.begin(OperationName::LibraryPrewalk)?;
    let operation_id = operation.id();
    let cancelled = operation.cancel_token();
    let initial_path = roots.first().map(ToString::to_string).unwrap_or_default();
    let _ = on_progress.send(PrewalkProgressEvent {
        operation_id,
        visited: 0,
        current_path: initial_path,
    });
    let _operation = operation;
    let index = build_directory_index(
        Arc::clone(&state.connection_owner),
        roots,
        excluded_dirs,
        true,
        cancelled,
        move |visited, current_path| {
            let _ = on_progress.send(PrewalkProgressEvent {
                operation_id,
                visited,
                current_path: current_path.to_string(),
            });
        },
    )
    .await?;
    Ok(library_prewalk::flagged(library_prewalk::from_index(index)))
}

#[tauri::command]
pub fn cancel_library_prewalk(operation_id: u64, state: State<AppState>) -> Result<()> {
    require_cancelled(
        state
            .operations
            .cancel(OperationName::LibraryPrewalk, operation_id),
    )
}
