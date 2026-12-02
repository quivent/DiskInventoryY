//! Tauri commands for DiskInventoryY.

mod capacity;
mod space_management;
mod fmvision_bridge;
mod inventory;
mod item_actions;
pub mod types;

pub use disk_scanner::{DiskScanner, ScanConfig, ScanResult, SizeMetric, TopologyNode};
pub use fmvision_bridge::run as run_fmvision_bridge;
pub use types::{
    default_priority_rules, format_size, CacheEntry, DirNode, PriorityRule, ScanEntry,
    ScanProgress, ScanState,
};

use inventory::{ActiveScan, ScanOptions};
use item_actions::CleanupAction;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, EventTarget, Manager, State, Webview, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[tauri::command]
async fn list_dir(path: String, include_cloud: bool) -> Result<Vec<ScanEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        inventory::list_dir(Path::new(&path), include_cloud)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn cancel_scan(active: State<'_, ActiveScan>, scan_id: u32) -> bool {
    active.cancel(scan_id)
}

#[tauri::command]
fn get_disk_info(path: String) -> Result<(u64, u64, u64), String> {
    capacity::get_disk_info(&path)
}

#[tauri::command]
async fn space_management_status(app: AppHandle) -> Result<space_management::Status, String> {
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || space_management::status(&home))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn preview_space_cleanup(app: AppHandle) -> Result<space_management::Preview, String> {
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || space_management::preview(&home))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn recent_disk_writers(app: AppHandle) -> Result<Vec<space_management::RecentWriter>, String> {
    let home = app.path().home_dir().map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || space_management::recent_writers(&home))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn run_space_cleanup(app: AppHandle) -> Result<bool, String> {
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let confirmed = app.dialog().message("Run the registered disk watcher now? It may permanently remove eligible idle build caches under its existing cleanup policy. Active builds are checked again before removal.")
            .title("Run scheduled cleanup now?")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom("Run cleanup".into(), "Cancel".into()))
            .blocking_show();
        if confirmed { space_management::start(&home)?; }
        Ok(confirmed)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn reveal_in_finder(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || item_actions::reveal_in_finder(Path::new(&path)))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn open_disk_access() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(item_actions::open_disk_access)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn copy_path(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || item_actions::copy_path(&path))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn can_trash_artifact(app: AppHandle, path: PathBuf) -> bool {
    let Ok(home) = app.path().home_dir() else {
        return false;
    };
    tauri::async_runtime::spawn_blocking(move || item_actions::user_artifact(&path, &home).is_ok())
        .await
        .unwrap_or(false)
}

#[tauri::command]
async fn trash_artifact(
    app: AppHandle,
    active: State<'_, ActiveScan>,
    path: PathBuf,
) -> Result<bool, String> {
    confirm_cleanup(
        app,
        active.inner().clone(),
        path,
        CleanupAction::TrashArtifact,
    )
    .await
}

#[tauri::command]
async fn can_delete_chrome_clones(path: PathBuf) -> bool {
    tauri::async_runtime::spawn_blocking(move || item_actions::chrome_clone_folder(&path).is_ok())
        .await
        .unwrap_or(false)
}

#[tauri::command]
async fn delete_chrome_clones(
    app: AppHandle,
    active: State<'_, ActiveScan>,
    path: PathBuf,
) -> Result<bool, String> {
    confirm_cleanup(
        app,
        active.inner().clone(),
        path,
        CleanupAction::DeleteChromeClones,
    )
    .await
}

async fn confirm_cleanup(
    app: AppHandle,
    active: ActiveScan,
    path: PathBuf,
    action: CleanupAction,
) -> Result<bool, String> {
    let home = app.path().home_dir().map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let prepared = action.prepare(&path, &home)?;
        let prompt = prepared.prompt();
        let confirmed = app
            .dialog()
            .message(prompt.message)
            .title(prompt.title)
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                prompt.confirm_label.into(),
                "Cancel".into(),
            ))
            .blocking_show();
        if !confirmed {
            return Ok(false);
        }
        prepared.finish(&active, &home)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn scan_streaming(
    webview: Webview,
    active: State<'_, ActiveScan>,
    path: String,
    unshared: bool,
    metric: Option<SizeMetric>,
    include_cloud: bool,
    artifacts_only: bool,
    scan_id: u32,
) -> Result<ScanResult, String> {
    let scan = active.begin(scan_id)?;
    let options = ScanOptions {
        metric: metric.unwrap_or_else(|| SizeMetric::from_legacy_unshared(unshared)),
        include_cloud,
        artifacts_only,
    };
    tauri::async_runtime::spawn_blocking(move || {
        inventory::scan_streaming(PathBuf::from(path), options, scan, |event, payload| {
            let _ = webview.emit_to(EventTarget::webview(webview.label()), event, payload);
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Install the same scan state and permission-aware native dialogs in a host.
pub fn configure(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
        .manage(ActiveScan::default())
        .plugin(tauri_plugin_dialog::init())
}

/// Stop a scan when the host closes the DiskInventoryY webview.
pub fn cancel_scan_on_close(app: &AppHandle) {
    app.state::<ActiveScan>().cancel_current();
}

/// Dispatch DiskInventoryY commands from a webview the host has authorized.
pub fn commands() -> impl Fn(tauri::ipc::Invoke<Wry>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        list_dir,
        cancel_scan,
        scan_streaming,
        get_disk_info,
        space_management_status,
        preview_space_cleanup,
        recent_disk_writers,
        run_space_cleanup,
        reveal_in_finder,
        open_disk_access,
        copy_path,
        can_trash_artifact,
        trash_artifact,
        can_delete_chrome_clones,
        delete_chrome_clones
    ]
}

#[cfg(feature = "standalone")]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    configure(tauri::Builder::default())
        .invoke_handler(commands())
        .run(tauri::generate_context!())
        .expect("error while running DiskInventoryY");
}
