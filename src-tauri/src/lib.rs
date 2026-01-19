//! DiskInventoryY - High-performance disk space analyzer for macOS
//!
//! This is the Tauri backend library that provides the core functionality
//! for scanning and analyzing disk usage.
//!
//! # Performance
//!
//! Uses disk_scanner with Rayon work-stealing parallelism for maximum throughput.
//! Benchmarks show ~4.5s for 44GB/600K files on NVMe.

pub mod types;
pub mod gpu_treemap;

// Re-export commonly used types at crate root for convenience
pub use types::{
    CacheEntry, DirNode, PriorityRule, ScanEntry, ScanProgress, ScanState,
    default_priority_rules, format_size,
};

use tauri::{AppHandle, Emitter};
use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
use std::path::PathBuf;

// Re-export disk_scanner types for external use
pub use disk_scanner::{
    DiskScanner, ScanConfig, ScanResult, TopologyNode,
    ProgressSnapshot, format_size as scanner_format_size,
};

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
/// Uses standard fs for quick listing without full scan overhead
#[tauri::command]
fn list_dir(path: String) -> Result<Vec<ScanEntry>, String> {
    let dir_path = PathBuf::from(&path);
    let mut entries = Vec::new();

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

    // Sort by name
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(entries)
}

/// Calculate size of a directory using disk_scanner (FAST - parallel Rayon)
/// Emits incremental progress events for large directories
#[tauri::command]
async fn calc_dir_size(app: AppHandle, path: String) -> Result<u64, String> {
    let path_buf = PathBuf::from(&path);
    let cancel = get_cancel_flag();
    cancel.store(false, Ordering::SeqCst);

    let path_name = path_buf.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| path.clone());

    // Use disk_scanner with progress monitoring
    let size = tauri::async_runtime::spawn_blocking(move || {
        let config = ScanConfig {
            num_workers: num_cpus::get().min(16),
            coverage_pct: None,  // No aggregation, we want full size
            threshold: None,
            max_depth: 0,  // Unlimited
        };

        let scanner = DiskScanner::new(config);
        let progress = scanner.progress();

        // Spawn progress reporting thread
        let app_clone = app.clone();
        let path_name_clone = path_name.clone();
        let progress_handle = std::thread::spawn(move || {
            while progress.running.load(Ordering::Relaxed) {
                let snap = progress.snapshot();
                let _ = app_clone.emit("size-progress", serde_json::json!({
                    "name": path_name_clone,
                    "size": snap.bytes_found,
                    "dirs": snap.dirs_scanned,
                    "files": snap.files_found
                }));
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        });

        let result = scanner.scan(path_buf);
        let _ = progress_handle.join();

        result.total_size
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?;

    Ok(size)
}

/// Cancel the current scan
#[tauri::command]
fn cancel_scan() {
    get_cancel_flag().store(true, Ordering::SeqCst);
}

/// Get quick disk info using statvfs (instant)
#[tauri::command]
fn get_disk_info() -> Result<(u64, u64, u64), String> {
    let home = std::env::var("HOME").unwrap_or_default();
    let path = PathBuf::from(&home);

    if let Some(info) = disk_scanner::get_disk_info(&path) {
        Ok((info.total_capacity, info.used, info.available))
    } else {
        // Fallback to df command
        use std::process::Command;
        let output = Command::new("df")
            .args(["-k", &home])
            .output()
            .map_err(|e| format!("Failed to run df: {}", e))?;

        let stdout = String::from_utf8_lossy(&output.stdout);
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
}

/// Scan a directory and return all children with their recursive sizes
/// Uses disk_scanner's parallel Rayon scanning for maximum performance
#[tauri::command]
async fn scan_dir_with_sizes(app: AppHandle, path: String) -> Result<(Vec<ScanEntry>, u64), String> {
    let cancel = get_cancel_flag();
    cancel.store(false, Ordering::SeqCst);

    let scan_path = PathBuf::from(&path);
    let app_clone = app.clone();

    // Run the parallel scan
    let result = tauri::async_runtime::spawn_blocking(move || {
        let config = ScanConfig {
            num_workers: num_cpus::get().min(16),
            coverage_pct: None,  // No aggregation for raw results
            threshold: None,
            max_depth: 0,  // Unlimited depth for full scan
        };

        let scanner = DiskScanner::new(config);
        let progress = scanner.progress();

        // Spawn progress reporting thread
        let progress_handle = std::thread::spawn(move || {
            let mut last_dirs = 0u64;
            while progress.running.load(Ordering::Relaxed) {
                let snap = progress.snapshot();
                if snap.dirs_scanned != last_dirs {
                    let _ = app_clone.emit("scan-progress", serde_json::json!({
                        "dirs": snap.dirs_scanned,
                        "files": snap.files_found,
                        "bytes": snap.bytes_found,
                        "current": snap.current_path
                    }));
                    last_dirs = snap.dirs_scanned;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        });

        let scan_result = scanner.scan(scan_path.clone());
        let _ = progress_handle.join();

        // Convert TopologyNode children to ScanEntry format
        let mut entries: Vec<ScanEntry> = scan_result.root.children.iter().map(|node| {
            ScanEntry {
                path: scan_path.join(&node.name),
                name: node.name.clone(),
                size: node.size,
                is_directory: node.is_dir,
                is_symlink: false,
                modified_time: None,
                child_count: if node.is_dir { Some(node.file_count) } else { None },
            }
        }).collect();

        // Sort by size descending
        entries.sort_by(|a, b| b.size.cmp(&a.size));

        (entries, scan_result.total_size)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?;

    Ok(result)
}

/// Full scan returning topology tree (for treemap visualization)
#[tauri::command]
async fn scan_topology(app: AppHandle, path: String, coverage_pct: Option<f64>) -> Result<ScanResult, String> {
    let cancel = get_cancel_flag();
    cancel.store(false, Ordering::SeqCst);

    let scan_path = PathBuf::from(&path);
    let app_clone = app.clone();

    let result = tauri::async_runtime::spawn_blocking(move || {
        let config = ScanConfig {
            num_workers: num_cpus::get().min(16),
            coverage_pct: coverage_pct.or(Some(97.0)),
            threshold: None,
            max_depth: 0,
        };

        let scanner = DiskScanner::new(config);
        let progress = scanner.progress();

        // Progress thread - emits both progress stats and interim topology
        let progress_handle = std::thread::spawn(move || {
            while progress.running.load(Ordering::Relaxed) {
                let snap = progress.snapshot();
                let _ = app_clone.emit("scan-progress", serde_json::json!({
                    "dirs": snap.dirs_scanned,
                    "files": snap.files_found,
                    "bytes": snap.bytes_found,
                    "current": snap.current_path,
                    "throughput_gbps": snap.bytes_found as f64 / 1e9
                }));
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        });

        let result = scanner.scan(scan_path);
        let _ = progress_handle.join();

        result
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?;

    Ok(result)
}

/// Directories to skip during scanning (system dirs that block or are not useful)
const SKIP_DIRS: &[&str] = &[
    "System", "private", "cores", "dev", "etc", "tmp", "var",
    "sbin", "bin", "usr", "opt", "nix", "Volumes",
    ".Spotlight-V100", ".fseventsd", ".Trashes", ".vol",
    ".DocumentRevisions-V100", ".TemporaryItems",
];

/// Streaming scan - scans level 1 directories sequentially and emits each result as it completes
#[tauri::command]
async fn scan_streaming(app: AppHandle, path: String) -> Result<ScanResult, String> {
    let cancel = get_cancel_flag();
    cancel.store(false, Ordering::SeqCst);

    let scan_path = PathBuf::from(&path);
    let app_clone = app.clone();

    let result = tauri::async_runtime::spawn_blocking(move || {
        // First, get the immediate children
        let entries: Vec<_> = std::fs::read_dir(&scan_path)
            .map_err(|e| e.to_string())?
            .filter_map(|e| e.ok())
            .filter(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                // Skip hidden dirs and system directories
                !name.starts_with('.') && !SKIP_DIRS.contains(&name.as_str())
            })
            .collect();

        let total_entries = entries.len();
        let mut completed = 0usize;
        let mut total_bytes = 0u64;
        let mut total_files = 0u64;
        let mut total_dirs = 0u64;
        let start_time = std::time::Instant::now();

        // Results collection
        let mut all_children: Vec<TopologyNode> = Vec::new();

        // Scan each top-level entry (sequentially to ensure streaming events)
        for entry in entries.iter() {
            let entry_path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let is_dir = entry.metadata().map(|m| m.is_dir()).unwrap_or(false);

            if is_dir {
                // Check if we can actually read this directory
                if std::fs::read_dir(&entry_path).is_err() {
                    eprintln!("Skipping unreadable directory: {}", name);
                    completed += 1;
                    continue;
                }

                // Scan this directory using full scanner
                let config = ScanConfig {
                    num_workers: num_cpus::get().min(16),
                    coverage_pct: Some(95.0),
                    threshold: None,
                    max_depth: 0,
                };

                let scanner = DiskScanner::new(config);
                let scan_result = scanner.scan(entry_path.clone());

                // Update totals
                total_bytes += scan_result.total_size;
                total_files += scan_result.total_files;
                total_dirs += scan_result.total_dirs;

                let node = TopologyNode {
                    name: name.clone(),
                    path: entry_path,
                    size: scan_result.total_size,
                    size_human: format_size(scan_result.total_size),
                    is_dir: true,
                    children: scan_result.root.children.clone(),
                    file_count: scan_result.total_files,
                    dir_count: scan_result.total_dirs,
                    is_aggregated: false,
                    aggregated_count: 0,
                };

                // Store result
                all_children.push(node.clone());

                // Emit this directory's result immediately
                completed += 1;
                let elapsed = start_time.elapsed().as_secs_f64();

                let _ = app_clone.emit("dir-scanned", serde_json::json!({
                    "name": name,
                    "size": scan_result.total_size,
                    "files": scan_result.total_files,
                    "dirs": scan_result.total_dirs,
                    "children": node.children.iter().take(20).map(|c| serde_json::json!({
                        "name": c.name,
                        "size": c.size,
                        "is_dir": c.is_dir,
                        "file_count": c.file_count
                    })).collect::<Vec<_>>(),
                    "progress": completed as f64 / total_entries as f64,
                    "total_bytes": total_bytes,
                    "throughput_gbps": if elapsed > 0.0 { total_bytes as f64 / elapsed / 1e9 } else { 0.0 }
                }));
            } else {
                // Just a file at root level
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                total_bytes += size;
                total_files += 1;

                let node = TopologyNode {
                    name,
                    path: entry_path,
                    size,
                    size_human: format_size(size),
                    is_dir: false,
                    children: vec![],
                    file_count: 1,
                    dir_count: 0,
                    is_aggregated: false,
                    aggregated_count: 0,
                };

                all_children.push(node);
                completed += 1;
            }
        }

        let elapsed_secs = start_time.elapsed().as_secs_f64();

        Ok::<ScanResult, String>(ScanResult {
            root: TopologyNode {
                name: scan_path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "/".to_string()),
                path: scan_path,
                size: total_bytes,
                size_human: format_size(total_bytes),
                is_dir: true,
                children: all_children,
                file_count: total_files,
                dir_count: total_dirs,
                is_aggregated: false,
                aggregated_count: 0,
            },
            total_size: total_bytes,
            total_files,
            total_dirs,
            scan_time_secs: elapsed_secs,
            errors: 0,
            throughput_gbps: if elapsed_secs > 0.0 { total_bytes as f64 / elapsed_secs / 1e9 } else { 0.0 },
        })
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))??;

    Ok(result)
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
        .invoke_handler(tauri::generate_handler![
            get_home_dir,
            list_dir,
            calc_dir_size,
            cancel_scan,
            scan_dir_with_sizes,
            scan_topology,
            scan_streaming,
            get_disk_info,
            test_gpu
        ])
        .setup(|_app| {
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
