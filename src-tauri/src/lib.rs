mod native_workspace;
mod workspace_picker;

use native_workspace::model::*;
use native_workspace::{WorkspaceError, WorkspaceManager, WorkspaceResult};
use std::sync::{Mutex, MutexGuard};
use tauri::{Manager, State};

type WorkspaceState = Mutex<WorkspaceManager>;

fn manager<'a>(
    state: &'a State<'_, WorkspaceState>,
) -> WorkspaceResult<MutexGuard<'a, WorkspaceManager>> {
    state.lock().map_err(|_| {
        WorkspaceError::new(
            "WORKSPACE_MANAGER_POISONED",
            "Native workspace manager lock was poisoned.",
            true,
            None,
        )
    })
}

#[tauri::command]
fn workspace_create(
    state: State<'_, WorkspaceState>,
    request: WorkspaceCreateRequest,
) -> WorkspaceResult<WorkspaceOpenSnapshot> {
    manager(&state)?.create(request)
}
#[tauri::command]
fn workspace_open(
    state: State<'_, WorkspaceState>,
    request: WorkspaceOpenRequest,
) -> WorkspaceResult<WorkspaceOpenSnapshot> {
    manager(&state)?.open(request)
}
#[tauri::command]
fn workspace_read(
    state: State<'_, WorkspaceState>,
    request: WorkspaceReadRequest,
) -> WorkspaceResult<WorkspaceOpenSnapshot> {
    manager(&state)?.read(request)
}
#[tauri::command]
fn workspace_save_working_copy(
    state: State<'_, WorkspaceState>,
    request: SaveWorkingCopyRequest,
) -> WorkspaceResult<WorkspaceMutationResult> {
    manager(&state)?.save_working_copy(request)
}
#[tauri::command]
fn workspace_checkpoint(
    state: State<'_, WorkspaceState>,
    request: CheckpointRequest,
) -> WorkspaceResult<WorkspaceMutationResult> {
    manager(&state)?.checkpoint(request)
}
#[tauri::command]
fn workspace_restore_revision(
    state: State<'_, WorkspaceState>,
    request: RestoreRevisionRequest,
) -> WorkspaceResult<WorkspaceMutationResult> {
    manager(&state)?.restore_revision(request)
}
#[tauri::command]
fn workspace_update_revision_refs(
    state: State<'_, WorkspaceState>,
    request: UpdateRevisionRefsRequest,
) -> WorkspaceResult<WorkspaceMutationResult> {
    manager(&state)?.update_revision_refs(request)
}
#[tauri::command]
fn workspace_switch_revision_line(
    state: State<'_, WorkspaceState>,
    request: SwitchRevisionLineRequest,
) -> WorkspaceResult<WorkspaceMutationResult> {
    manager(&state)?.switch_revision_line(request)
}
#[tauri::command]
fn workspace_fork(
    state: State<'_, WorkspaceState>,
    request: ForkRequest,
) -> WorkspaceResult<WorkspaceOpenSnapshot> {
    manager(&state)?.fork(request)
}
#[tauri::command]
fn workspace_close(
    state: State<'_, WorkspaceState>,
    request: SessionRequest,
) -> WorkspaceResult<()> {
    manager(&state)?.close(request)
}
#[tauri::command]
fn workspace_verify(
    state: State<'_, WorkspaceState>,
    request: SessionRequest,
) -> WorkspaceResult<WorkspaceVerificationResult> {
    manager(&state)?.verify(request)
}
#[tauri::command]
fn workspace_repair(
    state: State<'_, WorkspaceState>,
    request: RepairRequest,
) -> WorkspaceResult<WorkspaceVerificationResult> {
    manager(&state)?.repair(request)
}

#[tauri::command]
fn cache_lookup(
    state: State<'_, WorkspaceState>,
    request: CacheLookupRequest,
) -> WorkspaceResult<CacheLookupResult> {
    manager(&state)?.cache_lookup(request)
}
#[tauri::command]
fn cache_quarantine(
    state: State<'_, WorkspaceState>,
    request: CacheQuarantineRequest,
) -> WorkspaceResult<CacheQuarantineResult> {
    manager(&state)?.cache_quarantine(request)
}
#[tauri::command]
fn cache_write_begin(
    state: State<'_, WorkspaceState>,
    request: CacheWriteBeginRequest,
) -> WorkspaceResult<CacheWriteBeginResult> {
    manager(&state)?.cache_write_begin(request)
}
#[tauri::command]
fn cache_write_chunk(
    state: State<'_, WorkspaceState>,
    request: CacheWriteChunkRequest,
) -> WorkspaceResult<()> {
    manager(&state)?.cache_write_chunk(request)
}
#[tauri::command]
fn cache_write_commit(
    state: State<'_, WorkspaceState>,
    request: CacheWriteCommitRequest,
) -> WorkspaceResult<CacheLookupResult> {
    manager(&state)?.cache_write_commit(request)
}
#[tauri::command]
fn cache_read_chunk(
    state: State<'_, WorkspaceState>,
    request: CacheReadChunkRequest,
) -> WorkspaceResult<CacheReadChunkResult> {
    manager(&state)?.cache_read_chunk(request)
}
#[tauri::command]
fn cache_stats(
    state: State<'_, WorkspaceState>,
    request: SessionRequest,
) -> WorkspaceResult<CacheStats> {
    manager(&state)?.cache_stats(request)
}
#[tauri::command]
fn cache_prune_preview(
    state: State<'_, WorkspaceState>,
    request: CachePruneRequest,
) -> WorkspaceResult<CachePrunePreview> {
    manager(&state)?.cache_prune_preview(request)
}
#[tauri::command]
fn cache_prune_apply(
    state: State<'_, WorkspaceState>,
    request: CachePruneApplyRequest,
) -> WorkspaceResult<CachePruneResult> {
    manager(&state)?.cache_prune_apply(request)
}
#[tauri::command]
fn cache_verify_repair(
    state: State<'_, WorkspaceState>,
    request: SessionRequest,
) -> WorkspaceResult<CacheRepairResult> {
    manager(&state)?.cache_verify_repair(request)
}

#[tauri::command]
fn workspace_record_build(
    state: State<'_, WorkspaceState>,
    request: RecordBuildRequest,
) -> WorkspaceResult<WorkspaceMutationResult> {
    manager(&state)?.record_build(request)
}
#[tauri::command]
fn portable_workspace_export(
    state: State<'_, WorkspaceState>,
    request: PortableExportRequest,
) -> WorkspaceResult<PortableExportResult> {
    manager(&state)?.export_portable(request)
}
#[tauri::command]
fn portable_workspace_import(
    state: State<'_, WorkspaceState>,
    request: PortableImportRequest,
) -> WorkspaceResult<WorkspaceOpenSnapshot> {
    manager(&state)?.import_portable(request)
}
#[tauri::command]
fn recent_workspaces_list(
    state: State<'_, WorkspaceState>,
) -> WorkspaceResult<Vec<RecentWorkspace>> {
    manager(&state)?.recent_list()
}
#[tauri::command]
fn recent_workspace_remove(
    state: State<'_, WorkspaceState>,
    request: RecentRemoveRequest,
) -> WorkspaceResult<()> {
    manager(&state)?.recent_remove(request)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(workspace_picker::WorkspacePickerState::default())
        .setup(|app| {
            let app_data = app
                .path()
                .app_data_dir()
                .map_err(|error| format!("Unable to resolve app-data directory: {error}"))?;
            app.manage(Mutex::new(WorkspaceManager::new(
                app_data.join("recent-workspaces-v1.json"),
            )));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            workspace_picker::workspace_pick_location,
            workspace_create,
            workspace_open,
            workspace_read,
            workspace_save_working_copy,
            workspace_checkpoint,
            workspace_restore_revision,
            workspace_update_revision_refs,
            workspace_switch_revision_line,
            workspace_fork,
            workspace_close,
            workspace_verify,
            workspace_repair,
            cache_lookup,
            cache_quarantine,
            cache_write_begin,
            cache_write_chunk,
            cache_write_commit,
            cache_read_chunk,
            cache_stats,
            cache_prune_preview,
            cache_prune_apply,
            cache_verify_repair,
            workspace_record_build,
            portable_workspace_export,
            portable_workspace_import,
            recent_workspaces_list,
            recent_workspace_remove
        ])
        .run(tauri::generate_context!())
        .expect("error while running app-3d-asset-forge");
}
