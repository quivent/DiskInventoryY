//! DiskInventoryY - High-performance disk space analyzer for macOS
//!
//! This is the Tauri backend library that provides the core functionality
//! for scanning and analyzing disk usage.
//!
//! # Modules
//!
//! - [`types`] - Core data structures for scan results and configuration
//! - [`gpu_treemap`] - GPU-accelerated treemap rendering with wgpu/Metal
//!
//! # Performance Goals
//!
//! - Time to first result: < 1 second
//! - Time to 80% coverage: < 5 seconds
//! - Full scan (typical home): < 30 seconds
//! - Memory usage: < 100MB
//! - Rendering: 60fps with Metal shaders

pub mod types;
pub mod gpu_treemap;

// Re-export commonly used types at crate root for convenience
pub use types::{
    CacheEntry, DirNode, PriorityRule, ScanEntry, ScanProgress, ScanState,
    default_priority_rules, format_size,
};

#[cfg(target_os = "macos")]
pub use types::scan_entry_from_bulk;

use tauri::{AppHandle, Emitter};
use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
use std::path::PathBuf;

/// Global cancellation flag for scan operations
static CANCEL_FLAG: std::sync::OnceLock<Arc<AtomicBool>> = std::sync::OnceLock::new();

fn get_cancel_flag() -> Arc<AtomicBool> {
    CANCEL_FLAG.get_or_init(|| Arc::new(AtomicBool::new(false))).clone()
}

/// Get home directory path
#[tauri::command]
fn get_home_dir() -> Result<String, String> {
    std::env::var("HOME").map_err(|e| e.to_string())
}

/// List immediate children of a directory (non-recursive, fast)
#[tauri::command]
fn list_dir(path: String) -> Result<Vec<ScanEntry>, String> {
    let dir_path = PathBuf::from(&path);
    let mut entries = Vec::new();

    #[cfg(target_os = "macos")]
    {
        use getattrlistbulk::{read_dir_with_buffer, RequestedAttributes, ObjectType};

        let attrs = RequestedAttributes {
            name: true,
            size: true,
            object_type: true,
            ..Default::default()
        };

        match read_dir_with_buffer(&dir_path, attrs, 64 * 1024) {
            Ok(dir_entries) => {
                for result in dir_entries {
                    if let Ok(entry) = result {
                        // Skip entries with empty names (safety check)
                        if entry.name.is_empty() {
                            continue;
                        }

                        let entry_path = dir_path.join(&entry.name);
                        let is_dir = entry.object_type == Some(ObjectType::Directory);

                        entries.push(ScanEntry {
                            path: entry_path,
                            name: entry.name,
                            size: entry.size.unwrap_or(0),
                            is_directory: is_dir,
                            is_symlink: entry.object_type == Some(ObjectType::Symlink),
                            modified_time: None,
                            child_count: None,
                        });
                    }
                }
            }
            Err(e) => return Err(e.to_string()),
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        match std::fs::read_dir(&dir_path) {
            Ok(dir_entries) => {
                for entry in dir_entries.flatten() {
                    let entry_path = entry.path();
                    let metadata = entry.metadata().ok();
                    let is_dir = metadata.as_ref().map(|m| m.is_dir()).unwrap_or(false);

                    entries.push(ScanEntry {
                        path: entry_path,
                        name: entry.file_name().to_string_lossy().to_string(),
                        size: metadata.as_ref().map(|m| m.len()).unwrap_or(0),
                        is_directory: is_dir,
                        is_symlink: metadata.as_ref().map(|m| m.file_type().is_symlink()).unwrap_or(false),
                        modified_time: None,
                        child_count: None,
                    });
                }
            }
            Err(e) => return Err(e.to_string()),
        }
    }

    // Sort by name
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(entries)
}

/// Calculate size of a directory using native getattrlistbulk (FAST)
/// Emits incremental progress events for large directories
#[tauri::command]
async fn calc_dir_size(app: AppHandle, path: String) -> Result<u64, String> {
    let path_buf = PathBuf::from(&path);
    let cancel = get_cancel_flag();
    let path_name = path_buf.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| path.clone());

    // Use native recursive scanner with progress updates
    let size = tauri::async_runtime::spawn_blocking(move || {
        calc_size_recursive_with_progress(&path_buf, &cancel, &app, &path_name)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?;

    Ok(size)
}

fn calc_size_recursive_with_progress(
    path: &PathBuf,
    cancel: &Arc<AtomicBool>,
    app: &AppHandle,
    root_name: &str,
) -> u64 {
    use std::sync::atomic::AtomicU64;
    use std::time::Instant;
    use std::thread;

    let total = Arc::new(AtomicU64::new(0));
    let last_emit = Arc::new(std::sync::Mutex::new(Instant::now()));

    // Parallel recursive scan - spawns threads for subdirectories
    fn recurse_parallel(
        path: &PathBuf,
        cancel: &Arc<AtomicBool>,
        app: &AppHandle,
        root_name: &str,
        total: &Arc<AtomicU64>,
        last_emit: &Arc<std::sync::Mutex<Instant>>,
        depth: usize,
    ) {
        if cancel.load(Ordering::Relaxed) {
            return;
        }

        #[cfg(target_os = "macos")]
        {
            use getattrlistbulk::{read_dir_with_buffer, RequestedAttributes, ObjectType};

            let attrs = RequestedAttributes {
                name: true,
                size: true,
                object_type: true,
                ..Default::default()
            };

            if let Ok(entries) = read_dir_with_buffer(path, attrs, 256 * 1024) {
                let mut subdirs: Vec<PathBuf> = Vec::new();

                for result in entries {
                    if cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    if let Ok(entry) = result {
                        if entry.name.is_empty() {
                            continue;
                        }

                        let size = entry.size.unwrap_or(0);
                        let new_total = total.fetch_add(size, Ordering::Relaxed) + size;

                        // Emit progress every 50ms for smooth updates
                        {
                            let mut last = last_emit.lock().unwrap();
                            if last.elapsed().as_millis() > 50 {
                                let _ = app.emit("size-progress", serde_json::json!({
                                    "name": root_name,
                                    "size": new_total
                                }));
                                *last = Instant::now();
                            }
                        }

                        if entry.object_type == Some(ObjectType::Directory) {
                            subdirs.push(path.join(&entry.name));
                        }
                    }
                }

                // At depth 0-1, parallelize subdirectory scanning (spawn threads)
                if depth < 2 && subdirs.len() > 1 {
                    let handles: Vec<_> = subdirs.into_iter().map(|child_path| {
                        let cancel = Arc::clone(cancel);
                        let app = app.clone();
                        let root_name = root_name.to_string();
                        let total = Arc::clone(total);
                        let last_emit = Arc::clone(last_emit);

                        thread::spawn(move || {
                            recurse_parallel(&child_path, &cancel, &app, &root_name, &total, &last_emit, depth + 1);
                        })
                    }).collect();

                    for handle in handles {
                        let _ = handle.join();
                    }
                } else {
                    // Deeper levels: sequential to avoid thread explosion
                    for child_path in subdirs {
                        recurse_parallel(&child_path, cancel, app, root_name, total, last_emit, depth + 1);
                    }
                }
            }
        }

        #[cfg(not(target_os = "macos"))]
        {
            if let Ok(entries) = std::fs::read_dir(path) {
                for entry in entries.flatten() {
                    if cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    if let Ok(metadata) = entry.metadata() {
                        let size = metadata.len();
                        total.fetch_add(size, Ordering::Relaxed);
                        if metadata.is_dir() {
                            recurse_parallel(&entry.path(), cancel, app, root_name, total, last_emit, depth + 1);
                        }
                    }
                }
            }
        }
    }

    recurse_parallel(path, cancel, app, root_name, &total, &last_emit, 0);
    total.load(Ordering::Relaxed)
}

fn calc_size_recursive(path: &PathBuf, cancel: &Arc<AtomicBool>) -> u64 {
    if cancel.load(Ordering::Relaxed) {
        return 0;
    }

    let mut total: u64 = 0;

    #[cfg(target_os = "macos")]
    {
        use getattrlistbulk::{read_dir_with_buffer, RequestedAttributes, ObjectType};

        let attrs = RequestedAttributes {
            name: true,
            size: true,
            object_type: true,
            ..Default::default()
        };

        if let Ok(entries) = read_dir_with_buffer(path, attrs, 256 * 1024) {
            for result in entries {
                if cancel.load(Ordering::Relaxed) {
                    break;
                }
                if let Ok(entry) = result {
                    // Skip entries with empty names (safety check)
                    if entry.name.is_empty() {
                        continue;
                    }

                    let size = entry.size.unwrap_or(0);
                    total += size;

                    // Only recurse into directories (not symlinks)
                    if entry.object_type == Some(ObjectType::Directory) {
                        let child_path = path.join(&entry.name);
                        total += calc_size_recursive(&child_path, cancel);
                    }
                }
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        if let Ok(entries) = std::fs::read_dir(path) {
            for entry in entries.flatten() {
                if cancel.load(Ordering::Relaxed) {
                    break;
                }
                if let Ok(metadata) = entry.metadata() {
                    total += metadata.len();
                    if metadata.is_dir() {
                        total += calc_size_recursive(&entry.path(), cancel);
                    }
                }
            }
        }
    }

    total
}


/// Cancel the current scan
#[tauri::command]
fn cancel_scan() {
    get_cancel_flag().store(true, Ordering::SeqCst);
}

/// Get quick disk info using df (instant)
#[tauri::command]
fn get_disk_info() -> Result<(u64, u64, u64), String> {
    use std::process::Command;

    let output = Command::new("df")
        .args(["-k", std::env::var("HOME").unwrap_or_default().as_str()])
        .output()
        .map_err(|e| format!("Failed to run df: {}", e))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    // Parse: Filesystem 1K-blocks Used Available ...
    for line in stdout.lines().skip(1) {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() >= 4 {
            let total_kb: u64 = parts[1].parse().unwrap_or(0);
            let used_kb: u64 = parts[2].parse().unwrap_or(0);
            let avail_kb: u64 = parts[3].parse().unwrap_or(0);
            return Ok((total_kb * 1024, used_kb * 1024, avail_kb * 1024));
        }
    }
    Err("Failed to parse df output".to_string())
}

/// Get disk stats using du - returns (total_size, vec of (name, size))
#[tauri::command]
async fn get_disk_stats(path: String) -> Result<(u64, Vec<(String, u64)>), String> {
    let path_clone = path.clone();

    tauri::async_runtime::spawn_blocking(move || {
        use std::process::Command;

        // Get sizes of all immediate children using du -sk *
        // This also gives us the total implicitly
        let children_output = Command::new("sh")
            .args(["-c", &format!("cd {:?} && du -sk * .* 2>/dev/null | sort -rn", path_clone)])
            .output()
            .map_err(|e| format!("Failed to run du for children: {}", e))?;

        let children_stdout = String::from_utf8_lossy(&children_output.stdout);
        let mut children: Vec<(String, u64)> = Vec::new();
        let mut total_bytes: u64 = 0;

        for line in children_stdout.lines() {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() >= 2 {
                if let Ok(size_kb) = parts[0].parse::<u64>() {
                    let name = parts[1..].join(" ");
                    // Skip . and ..
                    if name != "." && name != ".." {
                        let size_bytes = size_kb * 1024;
                        total_bytes += size_bytes;
                        children.push((name, size_bytes));
                    }
                }
            }
        }

        Ok((total_bytes, children))
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

/// Scan a directory and return all children with their recursive sizes in ONE pass
/// This is the efficient single-operation scan
#[tauri::command]
async fn scan_dir_with_sizes(app: AppHandle, path: String) -> Result<(Vec<ScanEntry>, u64), String> {
    let cancel = get_cancel_flag();
    cancel.store(false, Ordering::SeqCst);

    let scan_path = PathBuf::from(&path);
    let app_clone = app.clone();

    // Run the blocking scan on a separate thread
    let result = tauri::async_runtime::spawn_blocking(move || {
        scan_with_sizes_internal(&scan_path, &cancel, &app_clone)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?;

    result
}

fn scan_with_sizes_internal(
    path: &PathBuf,
    cancel: &Arc<AtomicBool>,
    app: &AppHandle,
) -> Result<(Vec<ScanEntry>, u64), String> {
    let mut entries = Vec::new();
    let mut total_size: u64 = 0;

    #[cfg(target_os = "macos")]
    {
        use getattrlistbulk::{read_dir_with_buffer, RequestedAttributes, ObjectType};

        let attrs = RequestedAttributes {
            name: true,
            size: true,
            object_type: true,
            ..Default::default()
        };

        match read_dir_with_buffer(path, attrs, 256 * 1024) {
            Ok(dir_entries) => {
                let items: Vec<_> = dir_entries.filter_map(|r| r.ok()).collect();
                let total_items = items.len();

                for (idx, entry) in items.into_iter().enumerate() {
                    if cancel.load(Ordering::Relaxed) {
                        return Err("Scan cancelled".to_string());
                    }

                    // Skip entries with empty names
                    if entry.name.is_empty() {
                        continue;
                    }

                    let entry_path = path.join(&entry.name);
                    let is_dir = entry.object_type == Some(ObjectType::Directory);
                    let is_symlink = entry.object_type == Some(ObjectType::Symlink);

                    // For files, use the direct size. For directories, calculate recursively.
                    let size = if is_dir && !is_symlink {
                        // Emit progress
                        let _ = app.emit("scan-progress", serde_json::json!({
                            "current": idx + 1,
                            "total": total_items,
                            "name": entry.name
                        }));

                        calc_size_recursive(&entry_path, cancel)
                    } else {
                        entry.size.unwrap_or(0)
                    };

                    total_size += size;

                    entries.push(ScanEntry {
                        path: entry_path,
                        name: entry.name,
                        size,
                        is_directory: is_dir,
                        is_symlink,
                        modified_time: None,
                        child_count: None,
                    });
                }
            }
            Err(e) => return Err(e.to_string()),
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        match std::fs::read_dir(path) {
            Ok(dir_entries) => {
                let items: Vec<_> = dir_entries.filter_map(|r| r.ok()).collect();
                let total_items = items.len();

                for (idx, entry) in items.into_iter().enumerate() {
                    if cancel.load(Ordering::Relaxed) {
                        return Err("Scan cancelled".to_string());
                    }

                    let entry_path = entry.path();
                    let metadata = entry.metadata().ok();
                    let is_dir = metadata.as_ref().map(|m| m.is_dir()).unwrap_or(false);
                    let is_symlink = metadata.as_ref().map(|m| m.file_type().is_symlink()).unwrap_or(false);

                    let size = if is_dir && !is_symlink {
                        let _ = app.emit("scan-progress", serde_json::json!({
                            "current": idx + 1,
                            "total": total_items,
                            "name": entry.file_name().to_string_lossy()
                        }));

                        calc_size_recursive(&entry_path, cancel)
                    } else {
                        metadata.as_ref().map(|m| m.len()).unwrap_or(0)
                    };

                    total_size += size;

                    entries.push(ScanEntry {
                        path: entry_path,
                        name: entry.file_name().to_string_lossy().to_string(),
                        size,
                        is_directory: is_dir,
                        is_symlink,
                        modified_time: None,
                        child_count: None,
                    });
                }
            }
            Err(e) => return Err(e.to_string()),
        }
    }

    // Sort by size descending (largest first)
    entries.sort_by(|a, b| b.size.cmp(&a.size));

    Ok((entries, total_size))
}

/// Test GPU treemap rendering
#[tauri::command]
fn test_gpu() -> Result<String, String> {
    let (width, height, rgba_data) = gpu_treemap::test_gpu_render()?;
    Ok(format!("GPU render successful: {}x{} ({} bytes)", width, height, rgba_data.len()))
}

/// Application entry point
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![get_home_dir, list_dir, calc_dir_size, cancel_scan, scan_dir_with_sizes, get_disk_stats, get_disk_info, test_gpu])
        .setup(|_app| {
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
