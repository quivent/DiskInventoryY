use crate::types::ScanEntry;
use disk_scanner::{
    allocated_size, is_cloud_provider_root, scan_root, DiskScanner, ScanConfig, ScanResult,
    SizeMetric,
};
use serde_json::Value;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

#[derive(Clone, Default)]
pub(crate) struct ActiveScan(Arc<Mutex<Option<(u32, Arc<AtomicBool>)>>>);

impl ActiveScan {
    pub(crate) fn begin(&self, id: u32) -> Result<ScanGuard, String> {
        let mut active = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if active.is_some() {
            return Err("A scan is already running".into());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        *active = Some((id, Arc::clone(&cancel)));
        Ok(ScanGuard {
            active: self.clone(),
            id,
            cancel,
        })
    }

    pub(crate) fn cancel(&self, id: u32) -> bool {
        self.cancel_matching(Some(id))
    }

    pub(crate) fn cancel_current(&self) {
        self.cancel_matching(None);
    }

    fn cancel_matching(&self, id: Option<u32>) -> bool {
        let active = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if let Some((_, cancel)) = active
            .as_ref()
            .filter(|(current, _)| id.is_none_or(|id| *current == id))
        {
            cancel.store(true, Ordering::Relaxed);
            return true;
        }
        false
    }

    pub(crate) fn when_idle<T>(
        &self,
        busy: &str,
        action: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let active = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if active.is_some() {
            return Err(busy.into());
        }
        action()
    }
}

pub(crate) struct ScanGuard {
    active: ActiveScan,
    id: u32,
    cancel: Arc<AtomicBool>,
}

impl Drop for ScanGuard {
    fn drop(&mut self) {
        *self
            .active
            .0
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = None;
    }
}

#[derive(Clone, Copy)]
pub(crate) struct ScanOptions {
    pub metric: SizeMetric,
    pub include_cloud: bool,
    pub artifacts_only: bool,
}

pub(crate) fn list_dir(path: &Path, include_cloud: bool) -> Result<Vec<ScanEntry>, String> {
    let root = scan_root(path).map_err(|error| error.to_string())?;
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
}

pub(crate) fn scan_streaming(
    path: PathBuf,
    options: ScanOptions,
    scan: ScanGuard,
    emit: impl Fn(&str, Value) + Sync,
) -> Result<ScanResult, String> {
    let scan_id = scan.id;
    let scanner = DiskScanner::new(ScanConfig {
        num_workers: num_cpus::get().min(12),
        coverage_pct: None,
        max_depth: 4,
        max_children: Some(40),
        retain_all_root_entries: true,
        include_cloud: options.include_cloud,
        artifacts_only: options.artifacts_only,
        metric: options.metric,
        ..Default::default()
    });
    let progress = scanner.progress();
    let result = std::thread::scope(|scope| {
        let (stop, stopped) = mpsc::channel::<()>();
        let emit = &emit;
        let progress = &progress;
        scope.spawn(move || {
            while stopped.recv_timeout(Duration::from_millis(125))
                == Err(mpsc::RecvTimeoutError::Timeout)
            {
                emit(
                    "scan-progress",
                    serde_json::json!({
                        "scan_id": scan_id,
                        "progress": progress.snapshot(),
                    }),
                );
            }
        });
        let result = scanner.scan_with(path, &scan.cancel, |node, _| {
            let children = &node.children[..node.children.len().min(20)];
            emit(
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
    });
    if result.is_ok() {
        emit(
            "scan-progress",
            serde_json::json!({ "scan_id": scan_id, "progress": progress.snapshot() }),
        );
    }
    result.map_err(|error| error.to_string())
}
