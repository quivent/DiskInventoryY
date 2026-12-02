//! High-performance parallel disk scanner with topology building
//!
//! This module provides the core scanning algorithm that can be integrated
//! into any Rust application, including Tauri apps.

use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::fs::Metadata;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Instant;

/// Progress tracking for live updates (thread-safe)
#[derive(Default)]
pub struct ScanProgress {
    pub dirs_scanned: AtomicU64,
    pub files_found: AtomicU64,
    pub bytes_found: AtomicU64,
    pub errors: AtomicU64,
    pub running: AtomicBool,
    pub current_path: Mutex<String>,
}

impl ScanProgress {
    pub fn new() -> Self {
        Self {
            dirs_scanned: AtomicU64::new(0),
            files_found: AtomicU64::new(0),
            bytes_found: AtomicU64::new(0),
            errors: AtomicU64::new(0),
            running: AtomicBool::new(true),
            current_path: Mutex::new(String::new()),
        }
    }

    pub fn snapshot(&self) -> ProgressSnapshot {
        ProgressSnapshot {
            dirs_scanned: self.dirs_scanned.load(Ordering::Relaxed),
            files_found: self.files_found.load(Ordering::Relaxed),
            bytes_found: self.bytes_found.load(Ordering::Relaxed),
            errors: self.errors.load(Ordering::Relaxed),
            current_path: self
                .current_path
                .lock()
                .map(|path| path.clone())
                .unwrap_or_default(),
        }
    }
}

/// A snapshot of progress at a point in time (safe to send to frontend)
#[derive(Clone, Debug, serde::Serialize)]
pub struct ProgressSnapshot {
    pub dirs_scanned: u64,
    pub files_found: u64,
    pub bytes_found: u64,
    pub errors: u64,
    pub current_path: String,
}

/// A node in the disk topology tree
#[derive(Debug, Clone, serde::Serialize)]
pub struct TopologyNode {
    pub name: String,
    pub path: PathBuf,
    pub size: u64,
    pub size_human: String,
    pub is_dir: bool,
    pub children: Vec<TopologyNode>,
    pub file_count: u64,
    pub dir_count: u64,
    pub is_aggregated: bool,
    pub unreadable: bool,
    #[serde(skip_serializing_if = "is_zero")]
    pub aggregated_count: u64,
    #[serde(skip)]
    pending_hard_links: bool,
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

impl TopologyNode {
    pub fn has_pending_hard_links(&self) -> bool {
        self.pending_hard_links
    }

    pub fn new_file(name: String, path: PathBuf, size: u64) -> Self {
        Self {
            name,
            path,
            size,
            size_human: format_size(size),
            is_dir: false,
            children: Vec::new(),
            file_count: 1,
            dir_count: 0,
            is_aggregated: false,
            unreadable: false,
            aggregated_count: 0,
            pending_hard_links: false,
        }
    }

    pub fn new_dir(name: String, path: PathBuf) -> Self {
        Self {
            name,
            path,
            size: 0,
            size_human: String::new(),
            is_dir: true,
            children: Vec::new(),
            file_count: 0,
            dir_count: 1,
            is_aggregated: false,
            unreadable: false,
            aggregated_count: 0,
            pending_hard_links: false,
        }
    }

    pub fn new_aggregated(
        name: String,
        size: u64,
        count: u64,
        file_count: u64,
        dir_count: u64,
    ) -> Self {
        Self {
            name,
            path: PathBuf::new(),
            size,
            size_human: format_size(size),
            is_dir: false,
            children: Vec::new(),
            file_count,
            dir_count,
            is_aggregated: true,
            unreadable: false,
            aggregated_count: count,
            pending_hard_links: false,
        }
    }

    /// Recursively calculate total size
    pub fn calculate_size(&mut self) -> u64 {
        if self.is_dir && !self.is_aggregated {
            self.size = self.children.iter_mut().map(|c| c.calculate_size()).sum();
        }
        self.size_human = format_size(self.size);
        self.size
    }

    /// Recursively count files and dirs
    pub fn calculate_counts(&mut self) -> (u64, u64) {
        if self.is_dir && !self.is_aggregated {
            let mut total_files = 0u64;
            let mut total_dirs = 1u64;
            for child in &mut self.children {
                let (f, d) = child.calculate_counts();
                total_files += f;
                total_dirs += d;
            }
            self.file_count = total_files;
            self.dir_count = total_dirs;
        }
        (self.file_count, self.dir_count)
    }

    /// Apply threshold-based aggregation: collapse items below size threshold
    pub fn apply_threshold(&mut self, threshold: u64) {
        if !self.is_dir || self.is_aggregated {
            return;
        }

        for child in &mut self.children {
            child.apply_threshold(threshold);
        }

        let (large, small): (Vec<_>, Vec<_>) =
            self.children.drain(..).partition(|c| c.size >= threshold);

        if !small.is_empty() {
            let other_size: u64 = small.iter().map(|c| c.size).sum();
            let other_files: u64 = small.iter().map(|c| c.file_count).sum();
            let other_dirs: u64 = small.iter().map(|c| c.dir_count).sum();
            let other_count = small.len() as u64;

            let other = TopologyNode::new_aggregated(
                format!("[{} items below {}]", other_count, format_size(threshold)),
                other_size,
                other_count,
                other_files,
                other_dirs,
            );

            self.children = large;
            self.children.push(other);
        } else {
            self.children = large;
        }

        self.children.sort_by(|a, b| b.size.cmp(&a.size));
    }

    /// Apply coverage-based aggregation: keep items until coverage_pct is reached
    /// Smart pruning: only recurse into items > min_pct of root
    pub fn apply_coverage(&mut self, coverage_pct: f64) {
        self.apply_coverage_recursive(coverage_pct, 15, self.size, 1.0);
    }

    fn apply_coverage_recursive(
        &mut self,
        coverage_pct: f64,
        max_items: usize,
        root_size: u64,
        min_pct: f64,
    ) {
        if !self.is_dir || self.is_aggregated || self.size == 0 {
            return;
        }

        self.children.sort_by(|a, b| b.size.cmp(&a.size));

        let min_size = (root_size as f64 * min_pct / 100.0) as u64;
        for child in &mut self.children {
            if child.size >= min_size {
                child.apply_coverage_recursive(coverage_pct, max_items, root_size, min_pct);
            } else if child.is_dir && !child.children.is_empty() {
                let total_files: u64 = child.children.iter().map(|c| c.file_count).sum();
                let total_dirs: u64 = child.children.iter().map(|c| c.dir_count).sum();
                child.file_count = total_files;
                child.dir_count = total_dirs + 1;
                child.children.clear();
            }
        }

        let target = (self.size as f64 * coverage_pct / 100.0) as u64;
        let mut covered: u64 = 0;
        let mut keep_count = 0;

        for child in &self.children {
            if covered >= target || keep_count >= max_items {
                break;
            }
            covered += child.size;
            keep_count += 1;
        }

        keep_count = keep_count.max(1);

        if keep_count < self.children.len() {
            let (keep, aggregate): (Vec<_>, Vec<_>) = self
                .children
                .drain(..)
                .enumerate()
                .partition(|(i, _)| *i < keep_count);

            let keep: Vec<_> = keep.into_iter().map(|(_, c)| c).collect();
            let aggregate: Vec<_> = aggregate.into_iter().map(|(_, c)| c).collect();

            if !aggregate.is_empty() {
                let other_size: u64 = aggregate.iter().map(|c| c.size).sum();
                let other_files: u64 = aggregate.iter().map(|c| c.file_count).sum();
                let other_dirs: u64 = aggregate.iter().map(|c| c.dir_count).sum();
                let other_count = aggregate.len() as u64;

                let pct_remaining = if self.size > 0 {
                    (other_size as f64 / self.size as f64) * 100.0
                } else {
                    0.0
                };

                let other = TopologyNode::new_aggregated(
                    format!("[{} more, {:.1}%]", other_count, pct_remaining),
                    other_size,
                    other_count,
                    other_files,
                    other_dirs,
                );

                self.children = keep;
                self.children.push(other);
            } else {
                self.children = keep;
            }
        }
    }

    /// Limit depth of tree
    pub fn limit_depth(&mut self, max_depth: usize, current_depth: usize) {
        if !self.is_dir || self.is_aggregated {
            return;
        }

        if current_depth >= max_depth && !self.children.is_empty() {
            let total_size: u64 = self.children.iter().map(|c| c.size).sum();
            let total_files: u64 = self.children.iter().map(|c| c.file_count).sum();
            let total_dirs: u64 = self.children.iter().map(|c| c.dir_count).sum();
            let count = self.children.len() as u64;

            self.children = vec![TopologyNode::new_aggregated(
                format!("[{} items, depth limit]", count),
                total_size,
                count,
                total_files,
                total_dirs,
            )];
        } else {
            for child in &mut self.children {
                child.limit_depth(max_depth, current_depth + 1);
            }
        }
    }
}

/// Controls how files contribute to the result. Shared APFS extents may appear in
/// multiple allocated file sizes. Shared sizing counts those references, and
/// unshared sizing counts the blocks exclusive to each file.
#[derive(Clone, Copy, Debug, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SizeMetric {
    #[default]
    Allocated,
    Unshared,
    Shared,
}

impl SizeMetric {
    pub fn from_legacy_unshared(unshared: bool) -> Self {
        if unshared {
            Self::Unshared
        } else {
            Self::Allocated
        }
    }
}

/// Scan configuration
#[derive(Clone)]
pub struct ScanConfig {
    /// Number of worker threads (default: 12)
    pub num_workers: usize,
    /// Coverage percentage for aggregation (default: 97.0)
    pub coverage_pct: Option<f64>,
    /// Size threshold for aggregation (alternative to coverage)
    pub threshold: Option<u64>,
    /// Maximum depth (0 = unlimited)
    pub max_depth: usize,
    /// Maximum number of retained children per directory, plus an aggregate row.
    pub max_children: Option<usize>,
    /// Keep the selected folder's entire immediate listing for browsing.
    pub retain_all_root_entries: bool,
    /// Count files in totals while omitting file rows when only directories are requested.
    pub retain_file_entries: bool,
    /// Traverse filesystem-provider roots discovered beneath the chosen folder.
    pub include_cloud: bool,
    /// Report and measure only the outermost matching development artifact folders.
    pub artifacts_only: bool,
    pub metric: SizeMetric,
}

impl Default for ScanConfig {
    fn default() -> Self {
        Self {
            num_workers: 12,
            coverage_pct: Some(97.0),
            threshold: None,
            max_depth: 0,
            max_children: None,
            retain_all_root_entries: false,
            retain_file_entries: true,
            include_cloud: false,
            artifacts_only: false,
            metric: SizeMetric::Allocated,
        }
    }
}

impl ScanConfig {
    fn child_limit(&self, depth: usize) -> Option<usize> {
        if depth == 0 && self.retain_all_root_entries {
            None
        } else {
            self.max_children
        }
    }
}

/// Scan result
#[derive(Debug, serde::Serialize)]
pub struct ScanResult {
    pub root: TopologyNode,
    pub scan_time_secs: f64,
    pub total_size: u64,
    pub total_files: u64,
    pub total_dirs: u64,
    pub errors: u64,
    pub skipped_mounts: u64,
    pub skipped_cloud_folders: u64,
    pub cancelled: bool,
    pub metric: SizeMetric,
    pub throughput_gbps: f64,
}

/// Disk information from statvfs
#[derive(Debug, Clone, serde::Serialize)]
pub struct DiskInfo {
    pub total_capacity: u64,
    pub used: u64,
    pub available: u64,
    pub total_human: String,
    pub used_human: String,
    pub available_human: String,
    pub usage_pct: f64,
}

/// Get disk info for a path
#[cfg(unix)]
pub fn get_disk_info(path: &PathBuf) -> Option<DiskInfo> {
    use std::ffi::CString;
    use std::mem::MaybeUninit;

    let path_str = path.to_str()?;
    let c_path = CString::new(path_str).ok()?;

    unsafe {
        let mut stat: MaybeUninit<libc::statvfs> = MaybeUninit::uninit();
        if libc::statvfs(c_path.as_ptr(), stat.as_mut_ptr()) == 0 {
            let stat = stat.assume_init();
            let block_size = stat.f_frsize as u64;
            let total = stat.f_blocks as u64 * block_size;
            let available = stat.f_bavail as u64 * block_size;
            let free = stat.f_bfree as u64 * block_size;
            let used = total - free;
            let usage_pct = (used as f64 / total as f64) * 100.0;

            Some(DiskInfo {
                total_capacity: total,
                used,
                available,
                total_human: format_size(total),
                used_human: format_size(used),
                available_human: format_size(available),
                usage_pct,
            })
        } else {
            None
        }
    }
}

#[cfg(not(unix))]
pub fn get_disk_info(_path: &PathBuf) -> Option<DiskInfo> {
    None
}

/// The scanner shares hard-link accounting and cancellation across all workers.
pub struct DiskScanner {
    config: ScanConfig,
    progress: Arc<ScanProgress>,
}

impl DiskScanner {
    pub fn new(config: ScanConfig) -> Self {
        Self {
            config,
            progress: Arc::new(ScanProgress::new()),
        }
    }

    pub fn progress(&self) -> Arc<ScanProgress> {
        Arc::clone(&self.progress)
    }

    pub fn scan(&self, root: PathBuf) -> io::Result<ScanResult> {
        self.scan_with(root, &AtomicBool::new(false), |_, _| {})
    }

    /// Streams each completed top-level directory or artifact. The returned tree
    /// includes partial results discovered before cancellation.
    pub fn scan_with(
        &self,
        root: PathBuf,
        cancel: &AtomicBool,
        on_directory: impl Fn(&TopologyNode, ProgressSnapshot) + Sync,
    ) -> io::Result<ScanResult> {
        let start = Instant::now();
        let root = scan_root(&root)?;
        if matches!(
            self.config.metric,
            SizeMetric::Unshared | SizeMetric::Shared
        ) && !is_apfs(&root)?
        {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "Shared and unshared sizing require APFS",
            ));
        }
        fs::read_dir(&root)?;
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(self.config.num_workers)
            .build()
            .map_err(io::Error::other)?;
        let state = ScanState {
            config: &self.config,
            progress: &self.progress,
            cancel,
            device: fs::metadata(&root)?.dev(),
            hard_links: Mutex::new(HashMap::new()),
            skipped_mounts: AtomicU64::new(0),
            skipped_cloud_folders: AtomicU64::new(0),
        };
        self.progress.dirs_scanned.store(0, Ordering::Relaxed);
        self.progress.files_found.store(0, Ordering::Relaxed);
        self.progress.bytes_found.store(0, Ordering::Relaxed);
        self.progress.errors.store(0, Ordering::Relaxed);
        self.progress.running.store(true, Ordering::Relaxed);
        let mut tree = pool.install(|| {
            if self.config.artifacts_only {
                scan_artifacts(root, &state, &on_directory)
            } else {
                scan_directory(root, 0, &state, &on_directory)
            }
        });
        account_for_hard_links(&mut tree, &state);
        self.progress.running.store(false, Ordering::Relaxed);

        if self.config.artifacts_only {
            tree.children.sort_unstable_by(child_rank);
        } else if let Some(pct) = self.config.coverage_pct {
            tree.apply_coverage(pct);
        } else if let Some(threshold) = self.config.threshold {
            tree.apply_threshold(threshold);
        }
        let elapsed = start.elapsed().as_secs_f64();
        Ok(ScanResult {
            total_size: tree.size,
            total_files: tree.file_count,
            total_dirs: tree.dir_count,
            root: tree,
            scan_time_secs: elapsed,
            errors: self.progress.errors.load(Ordering::Relaxed),
            skipped_mounts: state.skipped_mounts.load(Ordering::Relaxed),
            skipped_cloud_folders: state.skipped_cloud_folders.load(Ordering::Relaxed),
            cancelled: cancel.load(Ordering::Relaxed),
            metric: self.config.metric,
            throughput_gbps: self.progress.bytes_found.load(Ordering::Relaxed) as f64
                / 1e9
                / elapsed,
        })
    }
}

/// The read-only macOS system root exposes a separate writable Data volume.
pub fn scan_root(path: &Path) -> io::Result<PathBuf> {
    let path = fs::canonicalize(path)?;
    let data = Path::new("/System/Volumes/Data");
    if cfg!(target_os = "macos") && path == Path::new("/") && data.is_dir() {
        Ok(data.to_path_buf())
    } else {
        Ok(path)
    }
}

/// macOS provider roots can enumerate remote placeholders during read_dir.
/// Match actual user Library locations, including their writable-volume aliases.
pub fn is_cloud_provider_root(path: &Path) -> bool {
    if !cfg!(target_os = "macos")
        || !matches!(
            path.file_name().and_then(|name| name.to_str()),
            Some("Mobile Documents" | "CloudStorage")
        )
    {
        return false;
    }
    let relative = path
        .strip_prefix("/System/Volumes/Data/Users")
        .or_else(|_| path.strip_prefix("/Users"));
    let Ok(relative) = relative else {
        return false;
    };
    let mut parts = relative.iter();
    matches!((parts.next(), parts.next(), parts.next(), parts.next()), (Some(_), Some(library), Some(_), None) if library == "Library")
}

struct ScanState<'a> {
    config: &'a ScanConfig,
    progress: &'a ScanProgress,
    cancel: &'a AtomicBool,
    device: u64,
    hard_links: Mutex<HashMap<u64, HardLink>>,
    skipped_mounts: AtomicU64,
    skipped_cloud_folders: AtomicU64,
}

struct HardLink {
    path: PathBuf,
    allocated: u64,
}

impl ScanState<'_> {
    fn measure_size(&self, path: &Path, allocated: u64) -> u64 {
        match self.config.metric {
            SizeMetric::Allocated => allocated,
            SizeMetric::Unshared | SizeMetric::Shared => match unshared_size(path, allocated) {
                Some(unshared) if matches!(self.config.metric, SizeMetric::Shared) => {
                    allocated.saturating_sub(unshared)
                }
                Some(unshared) => unshared,
                None => {
                    self.progress.errors.fetch_add(1, Ordering::Relaxed);
                    0
                }
            },
        }
    }

    fn record_hard_link(&self, inode: u64, path: PathBuf, allocated: u64) {
        let mut owners = self
            .hard_links
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        match owners.entry(inode) {
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(HardLink { path, allocated });
            }
            std::collections::hash_map::Entry::Occupied(mut entry) if path < entry.get().path => {
                entry.insert(HardLink { path, allocated });
            }
            _ => (),
        }
    }
}

/// Pick one owner per inode after traversal, when all of its discovered paths
/// are known. Attribute it to the first path in path order across every worker.
fn account_for_hard_links(tree: &mut TopologyNode, state: &ScanState<'_>) {
    if !tree.pending_hard_links {
        return;
    }
    let mut owners = state
        .hard_links
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let mut links_by_directory: HashMap<PathBuf, Vec<HardLink>> = HashMap::new();
    let artifact_roots = state.config.artifacts_only.then(|| {
        tree.children
            .iter()
            .map(|child| child.path.as_path())
            .collect::<HashSet<_>>()
    });
    for owner in owners.drain().map(|(_, owner)| owner) {
        let parent = owner.path.parent().unwrap_or(&tree.path);
        let directory = if let Some(roots) = &artifact_roots {
            // Artifact results are flat, so attribute each inode to the
            // displayed artifact containing its winning path.
            let Some(root) = parent.ancestors().find(|ancestor| roots.contains(ancestor)) else {
                continue;
            };
            root
        } else {
            let depth = parent.components().count() - tree.path.components().count();
            let limit = state.config.max_depth;
            if limit > 0 && depth > limit {
                parent.ancestors().nth(depth - limit).unwrap_or(&tree.path)
            } else {
                parent
            }
        };
        links_by_directory
            .entry(directory.to_path_buf())
            .or_default()
            .push(owner);
    }
    drop(owners);
    let (size, count) = settle_directory_links(tree, 0, state, &mut links_by_directory);
    state
        .progress
        .files_found
        .fetch_add(count, Ordering::Relaxed);
    state
        .progress
        .bytes_found
        .fetch_add(size, Ordering::Relaxed);
}

fn settle_directory_links(
    node: &mut TopologyNode,
    depth: usize,
    state: &ScanState<'_>,
    links_by_directory: &mut HashMap<PathBuf, Vec<HardLink>>,
) -> (u64, u64) {
    if !node.pending_hard_links {
        return (0, 0);
    }
    let mut size = 0;
    let mut count = 0;
    for child in &mut node.children {
        let (child_size, child_count) =
            settle_directory_links(child, depth + 1, state, links_by_directory);
        size += child_size;
        count += child_count;
    }
    let limit = state.config.child_limit(depth);
    let display_files = !state.config.artifacts_only
        && state.config.retain_file_entries
        && limit != Some(0)
        && (state.config.max_depth == 0 || depth < state.config.max_depth);
    for owner in links_by_directory.remove(&node.path).into_iter().flatten() {
        let bytes = state.measure_size(&owner.path, owner.allocated);
        size += bytes;
        count += 1;
        if display_files {
            let name = owner
                .path
                .file_name()
                .unwrap_or(owner.path.as_os_str())
                .to_string_lossy()
                .into_owned();
            node.children
                .push(TopologyNode::new_file(name, owner.path, bytes));
        }
    }
    node.size += size;
    node.file_count += count;
    node.size_human = format_size(node.size);
    node.pending_hard_links = false;
    if !state.config.artifacts_only {
        trim_children(node, limit);
    }
    (size, count)
}

pub fn is_artifact_dir(path: &Path) -> bool {
    match path.file_name().and_then(|name| name.to_str()) {
        Some(
            "node_modules"
            | "__pycache__"
            | ".pytest_cache"
            | ".mypy_cache"
            | ".ruff_cache"
            | ".pytype"
            | ".tox"
            | ".nox"
            | ".venv"
            | "target"
            | "targets"
            | "go-build"
            | "DerivedData"
            | "ModuleCache.noindex"
            | "SDKStatCaches.noindex"
            | ".next"
            | ".nuxt"
            | ".turbo"
            | ".parcel-cache"
            | ".vite"
            | ".svelte-kit"
            | ".gradle"
            | ".build",
        ) => true,
        Some("venv") => path.join("pyvenv.cfg").is_file(),
        Some("vendor") => path.parent().is_some_and(|parent| {
            parent.join("go.mod").is_file() || parent.join("go.work").is_file()
        }),
        Some("mod") => path.ends_with("go/pkg/mod"),
        Some("registry" | "git") => {
            path.ends_with(".cargo/registry") || path.ends_with(".cargo/git")
        }
        Some("managed-build-cache" | "tauri-build-cache") => {
            path.ends_with(".cargo/managed-build-cache") || path.ends_with(".cargo/tauri-build-cache")
        }
        Some("cache") => path.ends_with(".yarn/cache") || path.ends_with(".angular/cache"),
        Some("_cacache") => path.ends_with(".npm/_cacache"),
        Some("pip" | "uv") => {
            path.ends_with("Library/Caches/pip")
                || path.ends_with("Library/Caches/uv")
                || path.ends_with(".cache/pip")
                || path.ends_with(".cache/uv")
        }
        Some("store") => {
            path.ends_with("Library/pnpm/store") || path.ends_with(".local/share/pnpm/store")
        }
        Some("com.apple.dt.Xcode") => path.ends_with("Library/Caches/com.apple.dt.Xcode"),
        Some(name) => name.starts_with("cmake-build-"),
        None => false,
    }
}

fn scan_artifacts(
    path: PathBuf,
    state: &ScanState<'_>,
    on_directory: &(impl Fn(&TopologyNode, ProgressSnapshot) + Sync),
) -> TopologyNode {
    let name = path
        .file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy()
        .into_owned();
    let mut root = TopologyNode::new_dir(name, path);
    root.dir_count = 0;
    root.children = discover_artifacts(&root.path, state, on_directory);
    for child in &root.children {
        root.size += child.size;
        root.file_count += child.file_count;
        root.dir_count += child.dir_count;
        root.pending_hard_links |= child.pending_hard_links;
    }
    root.size_human = format_size(root.size);
    root
}

fn discover_artifacts(
    path: &Path,
    state: &ScanState<'_>,
    on_directory: &(impl Fn(&TopologyNode, ProgressSnapshot) + Sync),
) -> Vec<TopologyNode> {
    if state.cancel.load(Ordering::Relaxed) {
        return Vec::new();
    }
    if is_artifact_dir(path) {
        let artifact = scan_directory(path.to_path_buf(), 1, state, on_directory);
        if artifact.dir_count > 0 {
            on_directory(&artifact, state.progress.snapshot());
            return vec![artifact];
        }
        return Vec::new();
    }
    let entries = match fs::read_dir(path) {
        Ok(entries) => entries,
        Err(_) => {
            state.progress.errors.fetch_add(1, Ordering::Relaxed);
            return Vec::new();
        }
    };
    let visited = state.progress.dirs_scanned.fetch_add(1, Ordering::Relaxed);
    if visited % 128 == 0 {
        if let Ok(mut current) = state.progress.current_path.lock() {
            *current = path.to_string_lossy().into_owned();
        }
    }
    let mut directories = Vec::new();
    for entry in entries {
        if state.cancel.load(Ordering::Relaxed) {
            break;
        }
        let directory = entry.and_then(|entry| {
            if entry.file_type()?.is_dir() {
                Ok(Some((entry.path(), entry.metadata()?.dev())))
            } else {
                Ok(None)
            }
        });
        match directory {
            Ok(Some((_, device))) if device != state.device => {
                state.skipped_mounts.fetch_add(1, Ordering::Relaxed);
            }
            Ok(Some((path, _))) if !state.config.include_cloud && is_cloud_provider_root(&path) => {
                state.skipped_cloud_folders.fetch_add(1, Ordering::Relaxed);
            }
            Ok(Some((path, _))) => directories.push(path),
            Ok(None) => (),
            Err(_) => {
                state.progress.errors.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
    directories
        .into_par_iter()
        .flat_map_iter(|path| discover_artifacts(&path, state, on_directory))
        .collect()
}

fn scan_directory(
    path: PathBuf,
    depth: usize,
    state: &ScanState<'_>,
    on_directory: &(impl Fn(&TopologyNode, ProgressSnapshot) + Sync),
) -> TopologyNode {
    let name = path
        .file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy()
        .into_owned();
    let mut node = TopologyNode::new_dir(name, path);
    if state.cancel.load(Ordering::Relaxed) {
        node.dir_count = 0;
        return node;
    }
    let retain_children = !state.config.artifacts_only
        && (state.config.max_depth == 0 || depth < state.config.max_depth);
    let limit = state.config.child_limit(depth);
    let retain_files = retain_children && state.config.retain_file_entries && limit != Some(0);
    let mut file_count = 0;
    let mut file_bytes = 0;
    let mut directories = Vec::new();
    let entries = match fs::read_dir(&node.path) {
        Ok(entries) => entries,
        Err(_) => {
            state.progress.errors.fetch_add(1, Ordering::Relaxed);
            node.unreadable = true;
            return node;
        }
    };
    if let Ok(mut current) = state.progress.current_path.lock() {
        *current = node.path.to_string_lossy().into_owned();
    }

    for entry in entries {
        if state.cancel.load(Ordering::Relaxed) {
            break;
        }
        let Ok((entry, metadata)) =
            entry.and_then(|entry| entry.metadata().map(|metadata| (entry, metadata)))
        else {
            state.progress.errors.fetch_add(1, Ordering::Relaxed);
            continue;
        };
        if metadata.dev() != state.device {
            state.skipped_mounts.fetch_add(1, Ordering::Relaxed);
        } else if metadata.is_dir() {
            let path = entry.path();
            if !state.config.include_cloud && is_cloud_provider_root(&path) {
                state.skipped_cloud_folders.fetch_add(1, Ordering::Relaxed);
            } else {
                directories.push(path);
            }
        } else if metadata.is_file() {
            let allocated = allocated_size(&metadata);
            if metadata.nlink() > 1 {
                state.record_hard_link(metadata.ino(), entry.path(), allocated);
                node.pending_hard_links = true;
                continue;
            }
            let size = if matches!(state.config.metric, SizeMetric::Allocated) {
                allocated
            } else {
                state.measure_size(&entry.path(), allocated)
            };
            file_count += 1;
            file_bytes += size;
            if retain_files {
                node.children.push(TopologyNode::new_file(
                    entry.file_name().to_string_lossy().into_owned(),
                    entry.path(),
                    size,
                ));
                // Compact immutable file rows in batches even when this folder has
                // deferred hard links. Their sizes can only promote other rows.
                if limit.is_some_and(|limit| {
                    node.children.len() > limit.saturating_mul(2).saturating_add(1)
                }) {
                    trim_children(&mut node, limit);
                }
            }
        }
    }
    state.progress.dirs_scanned.fetch_add(1, Ordering::Relaxed);
    state
        .progress
        .files_found
        .fetch_add(file_count, Ordering::Relaxed);
    state
        .progress
        .bytes_found
        .fetch_add(file_bytes, Ordering::Relaxed);
    node.size = file_bytes;
    node.file_count = file_count;

    directories.sort_by_key(|p| match p.file_name().and_then(|n| n.to_str()) {
        Some("Caches" | "Developer" | "Downloads" | "target" | "node_modules" | "tmp") => 0,
        Some("Users" | "Library" | "Applications" | "private") => 1,
        _ => 2,
    });
    // Rayon's work-stealing keeps concurrency bounded across the entire tree.
    let children = directories.into_par_iter().map(|directory| {
        let child = scan_directory(directory, depth + 1, state, on_directory);
        if depth == 0 && child.dir_count > 0 {
            on_directory(&child, state.progress.snapshot());
        }
        child
    });
    if retain_children {
        for child in children.collect::<Vec<_>>() {
            node.size += child.size;
            node.file_count += child.file_count;
            node.dir_count += child.dir_count;
            node.pending_hard_links |= child.pending_hard_links;
            if child.dir_count > 0 {
                node.children.push(child);
            }
        }
        // A pending link could make one of these children large enough to retain.
        if !node.pending_hard_links {
            trim_children(&mut node, limit);
        }
    } else {
        let (bytes, files, dirs, pending_links) = children
            .map(|c| (c.size, c.file_count, c.dir_count, c.pending_hard_links))
            .reduce(
                || (0, 0, 0, false),
                |a, b| (a.0 + b.0, a.1 + b.1, a.2 + b.2, a.3 || b.3),
            );
        node.size += bytes;
        node.file_count += files;
        node.dir_count += dirs;
        node.pending_hard_links |= pending_links;
    }
    node.size_human = format_size(node.size);
    node
}

fn child_rank(a: &TopologyNode, b: &TopologyNode) -> std::cmp::Ordering {
    b.size.cmp(&a.size).then_with(|| a.path.cmp(&b.path))
}

fn trim_children(node: &mut TopologyNode, limit: Option<usize>) {
    let mut omitted = (0, 0, 0, 0);
    if let Some(index) = node.children.iter().position(|child| child.is_aggregated) {
        let previous = node.children.swap_remove(index);
        omitted = (
            previous.size,
            previous.file_count,
            previous.dir_count,
            previous.aggregated_count,
        );
    }
    if let Some(limit) = limit.filter(|limit| *limit < node.children.len()) {
        node.children.select_nth_unstable_by(limit, child_rank);
        for child in node.children.drain(limit..) {
            omitted.0 += child.size;
            omitted.1 += child.file_count;
            omitted.2 += child.dir_count;
            omitted.3 += 1;
        }
    }
    node.children.sort_unstable_by(child_rank);
    let (size, files, dirs, count) = omitted;
    if count > 0 {
        node.children.push(TopologyNode::new_aggregated(
            format!("{count} more items"),
            size,
            count,
            files,
            dirs,
        ));
    }
}

pub fn allocated_size(metadata: &Metadata) -> u64 {
    metadata.blocks() * 512
}

#[cfg(target_os = "macos")]
fn is_apfs(path: &Path) -> io::Result<bool> {
    use std::ffi::{CStr, CString};
    use std::os::unix::ffi::OsStrExt;
    let name = CString::new(path.as_os_str().as_bytes())?;
    let mut info = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // statfs initializes the buffer on success and f_fstypename is NUL-terminated.
    unsafe {
        if libc::statfs(name.as_ptr(), info.as_mut_ptr()) != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(CStr::from_ptr(info.assume_init().f_fstypename.as_ptr()).to_bytes() == b"apfs")
    }
}

#[cfg(not(target_os = "macos"))]
fn is_apfs(_: &Path) -> io::Result<bool> {
    Ok(false)
}

#[cfg(target_os = "macos")]
fn unshared_size(path: &Path, allocated: u64) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    if allocated == 0 {
        return Some(0);
    }
    let name = CString::new(path.as_os_str().as_bytes()).ok()?;
    const RETURNED_ATTRS: u32 = 0x8000_0000;
    const PRIVATE_SIZE: u32 = 8;
    const NOFOLLOW_EXTENDED: u32 = 0x21;
    let mut attrs = libc::attrlist {
        bitmapcount: 5,
        reserved: 0,
        commonattr: RETURNED_ATTRS,
        volattr: 0,
        dirattr: 0,
        fileattr: 0,
        forkattr: PRIVATE_SIZE,
    };
    let mut result = [0u8; 32];
    // The buffer holds the length, five returned attribute masks, and the u64 size.
    let status = unsafe {
        libc::getattrlist(
            name.as_ptr(),
            (&mut attrs as *mut libc::attrlist).cast(),
            result.as_mut_ptr().cast(),
            result.len(),
            NOFOLLOW_EXTENDED as _,
        )
    };
    if status != 0 || u32::from_ne_bytes(result[20..24].try_into().ok()?) & PRIVATE_SIZE == 0 {
        return None;
    }
    Some(u64::from_ne_bytes(result[24..32].try_into().ok()?))
}

#[cfg(not(target_os = "macos"))]
fn unshared_size(_: &Path, _: u64) -> Option<u64> {
    None
}

pub fn format_size(bytes: u64) -> String {
    const UNITS: &[&str] = &["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
    let mut size = bytes as f64;
    let mut unit_idx = 0;

    while size >= 1024.0 && unit_idx < UNITS.len() - 1 {
        size /= 1024.0;
        unit_idx += 1;
    }

    if unit_idx == 0 {
        format!("{} {}", bytes, UNITS[unit_idx])
    } else {
        format!("{:.2} {}", size, UNITS[unit_idx])
    }
}
