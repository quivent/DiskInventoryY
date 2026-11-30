//! Tauri commands for DiskInventoryY.

mod item_actions;
pub mod types;

pub use disk_scanner::{DiskScanner, ScanConfig, ScanResult, TopologyNode};
pub use types::{
    default_priority_rules, format_size, CacheEntry, DirNode, PriorityRule, ScanEntry,
    ScanProgress, ScanState,
};

use disk_scanner::{allocated_size, is_cloud_provider_root, scan_root, SizeMetric};
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[derive(Default)]
struct ActiveScan(Arc<Mutex<Option<(u32, Arc<AtomicBool>)>>>);

struct ScanGuard(Arc<Mutex<Option<(u32, Arc<AtomicBool>)>>>);

impl Drop for ScanGuard {
    fn drop(&mut self) {
        *self.0.lock().unwrap_or_else(|error| error.into_inner()) = None;
    }
}

#[tauri::command]
async fn list_dir(path: String, include_cloud: bool) -> Result<Vec<ScanEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = scan_root(&PathBuf::from(path)).map_err(|error| error.to_string())?;
        let device = std::fs::metadata(&root)
            .map_err(|error| error.to_string())?
            .dev();
        let entries = std::fs::read_dir(root).map_err(|error| error.to_string())?;
        Ok(entries
            .take(120)
            .filter_map(|entry| {
                let entry = entry.ok()?;
                let metadata = entry.metadata().ok()?;
                if metadata.dev() != device || (!metadata.is_dir() && !metadata.is_file()) {
                    return None;
                }
                let path = entry.path();
                if metadata.is_dir() && !include_cloud && is_cloud_provider_root(&path) {
                    return None;
                }
                Some(ScanEntry {
                    path,
                    name: entry.file_name().to_string_lossy().into_owned(),
                    size: if metadata.is_file() {
                        allocated_size(&metadata)
                    } else {
                        0
                    },
                    is_directory: metadata.is_dir(),
                    is_symlink: false,
                    modified_time: None,
                    child_count: None,
                })
            })
            .collect())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn cancel_scan(active: State<'_, ActiveScan>, scan_id: u32) -> bool {
    if let Some((_, cancel)) = active
        .0
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .as_ref()
        .filter(|(id, _)| *id == scan_id)
    {
        cancel.store(true, Ordering::Relaxed);
        true
    } else {
        false
    }
}

#[tauri::command]
fn get_disk_info(path: String) -> Result<(u64, u64, u64), String> {
    let path = scan_root(&PathBuf::from(path)).map_err(|error| error.to_string())?;
    let info = disk_scanner::get_disk_info(&path).ok_or("Could not read volume capacity")?;
    Ok((info.total_capacity, info.used, info.available))
}

#[tauri::command]
async fn reveal_in_finder(path: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    if !path.is_absolute() || !path.exists() {
        return Err("The selected item is unavailable".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let status = std::process::Command::new("/usr/bin/open")
            .arg("-R")
            .arg(path)
            .status()
            .map_err(|error| error.to_string())?;
        if status.success() {
            Ok(())
        } else {
            Err("Finder could not reveal the selected item".into())
        }
    })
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
    let home = app.path().home_dir().map_err(|error| error.to_string())?;
    let active = Arc::clone(&active.0);
    tauri::async_runtime::spawn_blocking(move || {
        let (path, before) = item_actions::user_artifact(&path, &home)?;
        let name = path
            .file_name()
            .unwrap_or(path.as_os_str())
            .to_string_lossy();
        let confirmed = app
            .dialog()
            .message(format!(
                "{}\n\nYou can restore this folder from the Trash.",
                path.display()
            ))
            .title(format!("Move “{name}” to Trash?"))
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Move to Trash".into(),
                "Cancel".into(),
            ))
            .blocking_show();
        if !confirmed {
            return Ok(false);
        }
        let scan = active.lock().unwrap_or_else(|error| error.into_inner());
        if scan.is_some() {
            return Err("Stop the current scan before moving artifacts to Trash".into());
        }
        let (path, after) = item_actions::user_artifact(&path, &home)?;
        if (before.dev(), before.ino()) != (after.dev(), after.ino()) {
            return Err("The folder changed. Rescan before moving it to Trash.".into());
        }
        item_actions::move_to_trash(&path)?;
        Ok(true)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn scan_streaming(
    app: AppHandle,
    active: State<'_, ActiveScan>,
    path: String,
    unshared: bool,
    include_cloud: bool,
    artifacts_only: bool,
    scan_id: u32,
) -> Result<ScanResult, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut active = active.0.lock().unwrap_or_else(|error| error.into_inner());
        if active.is_some() {
            return Err("A scan is already running".into());
        }
        *active = Some((scan_id, Arc::clone(&cancel)));
    }
    let guard = ScanGuard(Arc::clone(&active.0));

    let result = tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let scanner = DiskScanner::new(ScanConfig {
            num_workers: num_cpus::get().min(12),
            coverage_pct: None,
            max_depth: 4,
            max_children: Some(40),
            retain_all_root_entries: true,
            include_cloud,
            artifacts_only,
            metric: if unshared {
                SizeMetric::Unshared
            } else {
                SizeMetric::Allocated
            },
            ..Default::default()
        });
        let progress = scanner.progress();
        std::thread::scope(|scope| {
            let (stop, stopped) = mpsc::channel::<()>();
            let progress_app = app.clone();
            scope.spawn(move || {
                while stopped.recv_timeout(Duration::from_millis(125))
                    == Err(mpsc::RecvTimeoutError::Timeout)
                {
                    let _ = progress_app.emit(
                        "scan-progress",
                        serde_json::json!({
                            "scan_id": scan_id,
                            "progress": progress.snapshot(),
                        }),
                    );
                }
            });
            let result = scanner.scan_with(PathBuf::from(path), &cancel, |node, _| {
                let children = &node.children[..node.children.len().min(20)];
                let _ = app.emit(
                    "dir-scanned",
                    serde_json::json!({
                        "name": node.name,
                        "path": node.path,
                        "scan_id": scan_id,
                        "size": node.size,
                        "pending_hard_links": node.has_pending_hard_links(),
                        "unreadable": node.unreadable,
                        "files": node.file_count,
                        "children": children.iter().map(|child| serde_json::json!({
                            "name": child.name,
                            "path": child.path,
                            "size": child.size,
                            "is_dir": child.is_dir,
                            "file_count": child.file_count,
                            "is_aggregated": child.is_aggregated,
                            "unreadable": child.unreadable,
                            "children": [],
                        })).collect::<Vec<_>>()
                    }),
                );
            });
            drop(stop);
            result
        })
    })
    .await;
    result
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(ActiveScan::default())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            list_dir,
            cancel_scan,
            scan_streaming,
            get_disk_info,
            reveal_in_finder,
            open_disk_access,
            copy_path,
            can_trash_artifact,
            trash_artifact
        ])
        .run(tauri::generate_context!())
        .expect("error while running DiskInventoryY");
}
