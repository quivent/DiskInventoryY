//! Core data types for the DiskInventoryY disk space analyzer.
//!
//! This module defines the primary data structures used throughout the application,
//! including scan results, progress tracking, and priority heuristics. All types
//! are designed with serialization support for Tauri IPC communication.
//!
//! # Architecture
//!
//! The type system is designed around streaming scan results:
//! - [`ScanEntry`] represents individual files and directories
//! - [`DirNode`] builds a tree structure from scan entries
//! - [`ScanProgress`] provides real-time feedback to the UI
//! - [`PriorityRule`] configures intelligent scan ordering
//!
//! # Performance Considerations
//!
//! Types are optimized for the following access patterns:
//! - Frequent serialization to JSON for Tauri events
//! - Building and traversing large directory trees (100k+ entries)
//! - Sorting by size in descending order
//! - Memory-efficient storage of path information

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

// Conditional re-export of getattrlistbulk types (macOS only)
#[cfg(target_os = "macos")]
pub use getattrlistbulk::{DirEntry as BulkDirEntry, ObjectType};

/// Scan state for a directory entry during progressive scanning.
///
/// Entries transition through states as the scanner processes them:
/// `Pending` -> `Scanning` -> `Complete`
///
/// The UI uses this state to render appropriate visual feedback
/// (e.g., spinner for scanning, checkmark for complete).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ScanState {
    /// Entry is queued but not yet scanned.
    /// Size may be estimated or zero.
    #[default]
    Pending,

    /// Entry is currently being scanned.
    /// Size is accumulating as children are processed.
    Scanning,

    /// Entry scanning is complete.
    /// Size is final and accurate.
    Complete,
}

impl ScanState {
    /// Returns true if the scan is in a terminal state.
    #[inline]
    pub fn is_complete(&self) -> bool {
        matches!(self, ScanState::Complete)
    }

    /// Returns true if the entry is currently being processed.
    #[inline]
    pub fn is_scanning(&self) -> bool {
        matches!(self, ScanState::Scanning)
    }
}

/// Core scan result representing a file or directory.
///
/// This is the primary data structure sent to the frontend during scanning.
/// It contains all metadata needed for display and user interaction.
///
/// # Serialization
///
/// When serialized to JSON for Tauri IPC:
/// - `path` is converted to a string
/// - `modified_time` is converted to milliseconds since Unix epoch (if present)
///
/// # Example
///
/// ```rust,ignore
/// use crate::types::ScanEntry;
/// use std::path::PathBuf;
/// use std::time::SystemTime;
///
/// let entry = ScanEntry {
///     path: PathBuf::from("/Users/dev/Downloads"),
///     name: "Downloads".to_string(),
///     size: 1024 * 1024 * 500, // 500 MB
///     is_directory: true,
///     is_symlink: false,
///     modified_time: Some(SystemTime::now()),
///     child_count: Some(1250),
/// };
/// ```
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanEntry {
    /// Full path to the file or directory.
    pub path: PathBuf,

    /// Display name (final path component).
    pub name: String,

    /// Total size in bytes.
    /// For directories, this is initially 0 and accumulated as children are scanned.
    /// For files, this is the file size.
    pub size: u64,

    /// Whether this entry is a directory.
    pub is_directory: bool,

    /// Whether this entry is a symbolic link.
    /// Symlinks are emitted but not followed to prevent infinite loops.
    pub is_symlink: bool,

    /// Last modification time.
    /// For directories, this is the directory's own mtime, not the most recent child.
    /// `None` if the modification time could not be retrieved.
    #[serde(
        serialize_with = "serialize_option_system_time",
        deserialize_with = "deserialize_option_system_time"
    )]
    pub modified_time: Option<SystemTime>,

    /// Number of direct children (directories only).
    /// `None` for files or if the count could not be retrieved.
    /// Note: This is not the recursive count; use tree aggregation for that.
    pub child_count: Option<u64>,
}

impl ScanEntry {
    /// Create a new ScanEntry from a path.
    ///
    /// This is useful when creating placeholder entries before scanning.
    pub fn new(path: PathBuf, is_directory: bool) -> Self {
        let name = path
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string_lossy().into_owned());

        Self {
            path,
            name,
            size: 0,
            is_directory,
            is_symlink: false,
            modified_time: None,
            child_count: if is_directory { Some(0) } else { None },
        }
    }

    /// Create a ScanEntry for a file with known size.
    pub fn file(path: PathBuf, size: u64, modified_time: Option<SystemTime>) -> Self {
        let name = path
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string_lossy().into_owned());

        Self {
            path,
            name,
            size,
            is_directory: false,
            is_symlink: false,
            modified_time,
            child_count: None,
        }
    }

    /// Create a ScanEntry for a directory.
    pub fn directory(path: PathBuf, child_count: Option<u64>, modified_time: Option<SystemTime>) -> Self {
        let name = path
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string_lossy().into_owned());

        Self {
            path,
            name,
            size: 0,
            is_directory: true,
            is_symlink: false,
            modified_time,
            child_count,
        }
    }

    /// Returns human-readable size string (e.g., "1.5 GB").
    pub fn formatted_size(&self) -> String {
        format_size(self.size)
    }

    /// Check if this entry is a regular file (not directory, not symlink).
    #[inline]
    pub fn is_file(&self) -> bool {
        !self.is_directory && !self.is_symlink
    }
}

impl Ord for ScanEntry {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        // Sort by size descending (largest first), then by name ascending
        other
            .size
            .cmp(&self.size)
            .then_with(|| self.name.cmp(&other.name))
    }
}

impl PartialOrd for ScanEntry {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// Conversion from getattrlistbulk DirEntry to ScanEntry.
///
/// This bridges the low-level bulk directory reading API with our
/// application-level data structures.
///
/// # Arguments
///
/// * `entry` - The raw directory entry from getattrlistbulk
/// * `parent_path` - The path of the directory containing this entry
///
/// # Notes
///
/// - If size is not available (e.g., for directories before recursive scan),
///   it defaults to 0
/// - Modified time is passed through as-is (Option)
/// - Child count is passed through as-is for directories
#[cfg(target_os = "macos")]
pub fn scan_entry_from_bulk(entry: &BulkDirEntry, parent_path: &std::path::Path) -> ScanEntry {
    let path = parent_path.join(&entry.name);
    let is_directory = entry.is_dir();
    let is_symlink = entry.is_symlink();

    ScanEntry {
        path,
        name: entry.name.clone(),
        size: entry.size.unwrap_or(0),
        is_directory,
        is_symlink,
        modified_time: entry.modified_time,
        child_count: if is_directory {
            entry.entry_count.map(|c| c as u64)
        } else {
            None
        },
    }
}

/// Priority rule for heuristic-based scan ordering.
///
/// Higher priority directories are scanned first, allowing the application
/// to surface large directories quickly even on slow storage.
///
/// # Default Heuristics
///
/// The application includes built-in heuristics for common disk space hogs:
/// - `~/Library/Caches/*` (Priority 100) - Caches
/// - `**/node_modules` (Priority 90) - Dependencies
/// - `**/.git` (Priority 90) - Version Control
/// - `~/Downloads/*` (Priority 80) - Downloads
///
/// # Example
///
/// ```rust,ignore
/// use crate::types::PriorityRule;
///
/// let rule = PriorityRule {
///     pattern: "**/node_modules".to_string(),
///     priority: 90,
///     category: "Dependencies".to_string(),
/// };
/// ```
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PriorityRule {
    /// Glob pattern to match against paths.
    /// Supports standard glob syntax: `*`, `**`, `?`, `[...]`
    pub pattern: String,

    /// Priority weight. Higher values are scanned first.
    /// Recommended range: 0-100, with 10 as the default.
    pub priority: i32,

    /// Category name for UI grouping (e.g., "Caches", "Developer", "Downloads").
    pub category: String,
}

impl PriorityRule {
    /// Create a new priority rule.
    pub fn new(pattern: impl Into<String>, priority: i32, category: impl Into<String>) -> Self {
        Self {
            pattern: pattern.into(),
            priority,
            category: category.into(),
        }
    }
}

impl Ord for PriorityRule {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        // Sort by priority descending (highest first)
        other.priority.cmp(&self.priority)
    }
}

impl PartialOrd for PriorityRule {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// Returns the default priority heuristics for common disk space consumers.
///
/// These rules are designed to surface the largest directories first,
/// based on common patterns observed on macOS developer machines.
pub fn default_priority_rules() -> Vec<PriorityRule> {
    vec![
        PriorityRule::new("~/Library/Caches/*", 100, "Caches"),
        PriorityRule::new("~/Library/Developer/*", 100, "Developer"),
        PriorityRule::new("**/node_modules", 90, "Dependencies"),
        PriorityRule::new("**/.git", 90, "Version Control"),
        PriorityRule::new("~/Downloads/*", 80, "Downloads"),
        PriorityRule::new("~/.Trash/*", 80, "Trash"),
        PriorityRule::new("**/*.app", 70, "Applications"),
        PriorityRule::new("**/build", 60, "Build Artifacts"),
        PriorityRule::new("**/target", 60, "Build Artifacts"),
        PriorityRule::new("~/Library/*", 50, "System"),
    ]
}

/// Directory node in the hierarchical size tree.
///
/// This structure represents the in-memory tree built during scanning.
/// It enables efficient drill-down navigation and size aggregation.
///
/// # Memory Considerations
///
/// For very large filesystems, consider using indices into a flat vector
/// rather than nested `Vec<DirNode>` to reduce memory overhead and
/// improve cache locality.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirNode {
    /// The scan entry for this node.
    pub entry: ScanEntry,

    /// Child nodes (files and subdirectories).
    /// Sorted by size descending by default.
    #[serde(default)]
    pub children: Vec<DirNode>,

    /// Path to the parent directory, if any.
    /// Root nodes have `None`.
    pub parent_path: Option<PathBuf>,
}

impl DirNode {
    /// Create a new directory node from a scan entry.
    pub fn new(entry: ScanEntry, parent_path: Option<PathBuf>) -> Self {
        Self {
            entry,
            children: Vec::new(),
            parent_path,
        }
    }

    /// Create a leaf node (file) from a scan entry.
    pub fn leaf(entry: ScanEntry, parent_path: PathBuf) -> Self {
        Self {
            entry,
            children: Vec::new(),
            parent_path: Some(parent_path),
        }
    }

    /// Add a child node and update parent size.
    ///
    /// Note: child_count on ScanEntry represents direct children from the filesystem,
    /// not the accumulated count. Use `node_count()` for recursive counting.
    pub fn add_child(&mut self, child: DirNode) {
        self.entry.size += child.entry.size;
        self.children.push(child);
    }

    /// Sort children by size descending.
    pub fn sort_children_by_size(&mut self) {
        self.children.sort_by(|a, b| b.entry.size.cmp(&a.entry.size));
    }

    /// Recursively sort all descendants by size.
    pub fn sort_all_by_size(&mut self) {
        self.sort_children_by_size();
        for child in &mut self.children {
            child.sort_all_by_size();
        }
    }

    /// Get the total number of nodes in this subtree.
    pub fn node_count(&self) -> usize {
        1 + self.children.iter().map(|c| c.node_count()).sum::<usize>()
    }

    /// Find a child node by name.
    pub fn find_child(&self, name: &str) -> Option<&DirNode> {
        self.children.iter().find(|c| c.entry.name == name)
    }

    /// Find a child node by name (mutable).
    pub fn find_child_mut(&mut self, name: &str) -> Option<&mut DirNode> {
        self.children.iter_mut().find(|c| c.entry.name == name)
    }
}

/// Scan progress information for UI updates.
///
/// This structure is emitted periodically during scanning to provide
/// real-time feedback to users. It enables responsive UI even during
/// long-running scans.
///
/// # Update Frequency
///
/// Progress updates should be throttled to avoid overwhelming the UI.
/// Recommended: emit at most every 100ms or every 1000 items, whichever
/// comes first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScanProgress {
    /// Number of items scanned so far.
    pub scanned_count: u64,

    /// Total size discovered so far in bytes.
    pub total_size: u64,

    /// Path currently being scanned (for status display).
    pub current_path: String,

    /// Elapsed time since scan started in milliseconds.
    pub elapsed_ms: u64,

    /// Scanning rate (items per second).
    /// Smoothed over recent window for stable display.
    pub items_per_second: f64,
}

impl ScanProgress {
    /// Create initial progress state.
    pub fn new() -> Self {
        Self {
            scanned_count: 0,
            total_size: 0,
            current_path: String::new(),
            elapsed_ms: 0,
            items_per_second: 0.0,
        }
    }

    /// Update progress with new scan data.
    pub fn update(&mut self, count: u64, size: u64, path: &str, elapsed: Duration) {
        self.scanned_count = count;
        self.total_size = size;
        self.current_path = path.to_string();
        self.elapsed_ms = elapsed.as_millis() as u64;

        if self.elapsed_ms > 0 {
            self.items_per_second = (count as f64) / (self.elapsed_ms as f64 / 1000.0);
        }
    }

    /// Returns human-readable total size.
    pub fn formatted_size(&self) -> String {
        format_size(self.total_size)
    }

    /// Returns formatted scan rate (e.g., "12,345 items/sec").
    pub fn formatted_rate(&self) -> String {
        if self.items_per_second >= 1000.0 {
            format!("{:.1}K items/sec", self.items_per_second / 1000.0)
        } else {
            format!("{:.0} items/sec", self.items_per_second)
        }
    }
}

impl Default for ScanProgress {
    fn default() -> Self {
        Self::new()
    }
}

/// Cache entry for persisted scan results.
///
/// Used by the SQLite cache to store and retrieve previous scan results,
/// enabling fast rescans when directory contents haven't changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CacheEntry {
    /// Path to the cached item.
    pub path: PathBuf,

    /// Cached size in bytes.
    pub size: u64,

    /// Cached child count (for directories).
    pub child_count: Option<u64>,

    /// Modification date at time of caching.
    #[serde(
        serialize_with = "serialize_option_system_time",
        deserialize_with = "deserialize_option_system_time"
    )]
    pub modification_date: Option<SystemTime>,

    /// When this cache entry was created.
    #[serde(serialize_with = "serialize_system_time")]
    #[serde(deserialize_with = "deserialize_system_time")]
    pub cached_at: SystemTime,
}

impl CacheEntry {
    /// Create a new cache entry from a scan entry.
    pub fn from_scan_entry(entry: &ScanEntry) -> Self {
        Self {
            path: entry.path.clone(),
            size: entry.size,
            child_count: entry.child_count,
            modification_date: entry.modified_time,
            cached_at: SystemTime::now(),
        }
    }

    /// Check if this cache entry is still valid based on modification time.
    ///
    /// Returns true if both times are None, or if both are Some and equal.
    pub fn is_valid(&self, current_mtime: Option<SystemTime>) -> bool {
        self.modification_date == current_mtime
    }
}

// ============================================================================
// Serialization Helpers
// ============================================================================

/// Serialize SystemTime as milliseconds since Unix epoch.
fn serialize_system_time<S>(time: &SystemTime, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    let millis = time
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_millis() as u64;
    serializer.serialize_u64(millis)
}

/// Deserialize SystemTime from milliseconds since Unix epoch.
fn deserialize_system_time<'de, D>(deserializer: D) -> Result<SystemTime, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let millis = u64::deserialize(deserializer)?;
    Ok(UNIX_EPOCH + Duration::from_millis(millis))
}

/// Serialize Option<SystemTime> as milliseconds since Unix epoch (null if None).
fn serialize_option_system_time<S>(time: &Option<SystemTime>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    match time {
        Some(t) => {
            let millis = t
                .duration_since(UNIX_EPOCH)
                .unwrap_or(Duration::ZERO)
                .as_millis() as u64;
            serializer.serialize_some(&millis)
        }
        None => serializer.serialize_none(),
    }
}

/// Deserialize Option<SystemTime> from milliseconds since Unix epoch.
fn deserialize_option_system_time<'de, D>(deserializer: D) -> Result<Option<SystemTime>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt_millis: Option<u64> = Option::deserialize(deserializer)?;
    Ok(opt_millis.map(|millis| UNIX_EPOCH + Duration::from_millis(millis)))
}

// ============================================================================
// Utility Functions
// ============================================================================

/// Format a byte count as a human-readable string.
///
/// Uses binary units (KiB, MiB, GiB) for accuracy, displayed as KB, MB, GB
/// for user familiarity.
///
/// # Examples
///
/// ```rust,ignore
/// use crate::types::format_size;
///
/// assert_eq!(format_size(0), "0 bytes");
/// assert_eq!(format_size(1023), "1023 bytes");
/// assert_eq!(format_size(1024), "1.0 KB");
/// assert_eq!(format_size(1536), "1.5 KB");
/// assert_eq!(format_size(1024 * 1024), "1.0 MB");
/// assert_eq!(format_size(1024 * 1024 * 1024), "1.0 GB");
/// ```
pub fn format_size(bytes: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = KB * 1024;
    const GB: u64 = MB * 1024;
    const TB: u64 = GB * 1024;

    if bytes >= TB {
        format!("{:.1} TB", bytes as f64 / TB as f64)
    } else if bytes >= GB {
        format!("{:.1} GB", bytes as f64 / GB as f64)
    } else if bytes >= MB {
        format!("{:.1} MB", bytes as f64 / MB as f64)
    } else if bytes >= KB {
        format!("{:.1} KB", bytes as f64 / KB as f64)
    } else if bytes == 1 {
        "1 byte".to_string()
    } else {
        format!("{} bytes", bytes)
    }
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_scan_state_methods() {
        assert!(!ScanState::Pending.is_complete());
        assert!(!ScanState::Pending.is_scanning());

        assert!(!ScanState::Scanning.is_complete());
        assert!(ScanState::Scanning.is_scanning());

        assert!(ScanState::Complete.is_complete());
        assert!(!ScanState::Complete.is_scanning());
    }

    #[test]
    fn test_scan_entry_creation() {
        let entry = ScanEntry::new(PathBuf::from("/test/dir"), true);
        assert_eq!(entry.name, "dir");
        assert_eq!(entry.size, 0);
        assert!(entry.is_directory);
        assert!(!entry.is_symlink);
        assert_eq!(entry.child_count, Some(0));

        let file_entry = ScanEntry::file(
            PathBuf::from("/test/file.txt"),
            1024,
            Some(SystemTime::now()),
        );
        assert_eq!(file_entry.name, "file.txt");
        assert_eq!(file_entry.size, 1024);
        assert!(!file_entry.is_directory);
        assert!(file_entry.child_count.is_none());
    }

    #[test]
    fn test_scan_entry_ordering() {
        let mut large = ScanEntry::new(PathBuf::from("/large"), false);
        large.size = 1000;

        let mut small = ScanEntry::new(PathBuf::from("/small"), false);
        small.size = 100;

        // Larger should come first (smaller in Ord)
        assert!(large < small);

        let mut entries = vec![small.clone(), large.clone()];
        entries.sort();
        assert_eq!(entries[0].size, 1000);
        assert_eq!(entries[1].size, 100);
    }

    #[test]
    fn test_scan_entry_is_file() {
        let file = ScanEntry::file(PathBuf::from("/test.txt"), 100, None);
        assert!(file.is_file());

        let dir = ScanEntry::directory(PathBuf::from("/test"), None, None);
        assert!(!dir.is_file());

        let mut symlink = ScanEntry::new(PathBuf::from("/link"), false);
        symlink.is_symlink = true;
        assert!(!symlink.is_file());
    }

    #[test]
    fn test_format_size() {
        assert_eq!(format_size(0), "0 bytes");
        assert_eq!(format_size(1), "1 byte");
        assert_eq!(format_size(512), "512 bytes");
        assert_eq!(format_size(1024), "1.0 KB");
        assert_eq!(format_size(1536), "1.5 KB");
        assert_eq!(format_size(1024 * 1024), "1.0 MB");
        assert_eq!(format_size(1024 * 1024 * 1024), "1.0 GB");
        assert_eq!(format_size(1024u64 * 1024 * 1024 * 1024), "1.0 TB");
    }

    #[test]
    fn test_priority_rule_ordering() {
        let high = PriorityRule::new("**/node_modules", 90, "Dependencies");
        let low = PriorityRule::new("**/build", 60, "Build");

        // Higher priority should come first
        assert!(high < low);

        let mut rules = vec![low.clone(), high.clone()];
        rules.sort();
        assert_eq!(rules[0].priority, 90);
        assert_eq!(rules[1].priority, 60);
    }

    #[test]
    fn test_dir_node_aggregation() {
        let parent_entry = ScanEntry::directory(PathBuf::from("/parent"), Some(0), None);
        let mut parent = DirNode::new(parent_entry, None);

        let child1_entry = ScanEntry::file(PathBuf::from("/parent/file1"), 100, None);
        let child1 = DirNode::leaf(child1_entry, PathBuf::from("/parent"));

        let child2_entry = ScanEntry::file(PathBuf::from("/parent/file2"), 200, None);
        let child2 = DirNode::leaf(child2_entry, PathBuf::from("/parent"));

        parent.add_child(child1);
        parent.add_child(child2);

        assert_eq!(parent.entry.size, 300);
        assert_eq!(parent.children.len(), 2);
        assert_eq!(parent.node_count(), 3); // parent + 2 children

        parent.sort_children_by_size();
        assert_eq!(parent.children[0].entry.size, 200);
        assert_eq!(parent.children[1].entry.size, 100);
    }

    #[test]
    fn test_dir_node_find_child() {
        let parent_entry = ScanEntry::directory(PathBuf::from("/parent"), None, None);
        let mut parent = DirNode::new(parent_entry, None);

        let child_entry = ScanEntry::file(PathBuf::from("/parent/test.txt"), 100, None);
        parent.add_child(DirNode::leaf(child_entry, PathBuf::from("/parent")));

        assert!(parent.find_child("test.txt").is_some());
        assert!(parent.find_child("nonexistent").is_none());
    }

    #[test]
    fn test_default_priority_rules() {
        let rules = default_priority_rules();
        assert!(!rules.is_empty());

        // Caches should have highest priority
        let caches_rule = rules.iter().find(|r| r.category == "Caches");
        assert!(caches_rule.is_some());
        assert_eq!(caches_rule.unwrap().priority, 100);
    }

    #[test]
    fn test_scan_progress_update() {
        let mut progress = ScanProgress::new();
        progress.update(1000, 1024 * 1024, "/test/path", Duration::from_secs(2));

        assert_eq!(progress.scanned_count, 1000);
        assert_eq!(progress.total_size, 1024 * 1024);
        assert_eq!(progress.current_path, "/test/path");
        assert_eq!(progress.elapsed_ms, 2000);
        assert!((progress.items_per_second - 500.0).abs() < 0.1);
    }

    #[test]
    fn test_scan_progress_formatting() {
        let mut progress = ScanProgress::new();
        progress.total_size = 1024 * 1024 * 512; // 512 MB
        progress.items_per_second = 1500.0;

        assert_eq!(progress.formatted_size(), "512.0 MB");
        assert_eq!(progress.formatted_rate(), "1.5K items/sec");
    }

    #[test]
    fn test_cache_entry_validity() {
        let mtime = Some(SystemTime::now());
        let entry = ScanEntry {
            path: PathBuf::from("/test"),
            name: "test".to_string(),
            size: 1024,
            is_directory: false,
            is_symlink: false,
            modified_time: mtime,
            child_count: None,
        };

        let cache = CacheEntry::from_scan_entry(&entry);
        assert!(cache.is_valid(mtime));

        let different_time = Some(SystemTime::now() + Duration::from_secs(1));
        assert!(!cache.is_valid(different_time));

        // Test None case
        assert!(!cache.is_valid(None));
    }

    #[test]
    fn test_serialization_roundtrip() {
        let entry = ScanEntry {
            path: PathBuf::from("/Users/test/Downloads"),
            name: "Downloads".to_string(),
            size: 1024 * 1024 * 500,
            is_directory: true,
            is_symlink: false,
            modified_time: Some(SystemTime::UNIX_EPOCH + Duration::from_secs(1700000000)),
            child_count: Some(1250),
        };

        let json = serde_json::to_string(&entry).unwrap();
        let deserialized: ScanEntry = serde_json::from_str(&json).unwrap();

        assert_eq!(entry.path, deserialized.path);
        assert_eq!(entry.name, deserialized.name);
        assert_eq!(entry.size, deserialized.size);
        assert_eq!(entry.is_directory, deserialized.is_directory);
        assert_eq!(entry.is_symlink, deserialized.is_symlink);
        assert_eq!(entry.child_count, deserialized.child_count);
    }

    #[test]
    fn test_serialization_with_none_values() {
        let entry = ScanEntry {
            path: PathBuf::from("/test"),
            name: "test".to_string(),
            size: 0,
            is_directory: false,
            is_symlink: false,
            modified_time: None,
            child_count: None,
        };

        let json = serde_json::to_string(&entry).unwrap();
        let deserialized: ScanEntry = serde_json::from_str(&json).unwrap();

        assert_eq!(entry.modified_time, deserialized.modified_time);
        assert_eq!(entry.child_count, deserialized.child_count);
    }
}
