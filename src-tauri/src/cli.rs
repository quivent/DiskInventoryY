//! DiskInventoryY CLI - High-performance disk space analyzer
//!
//! Usage: diy <command> [PATH] [OPTIONS]
//!
//! Commands:
//!   scan  - Scan directory and show results (default)
//!   tree  - Interactive treemap navigation
//!   top   - Show top N largest items
//!   watch - Watch directory for changes

use chrono::{DateTime, Local};
use clap::{Parser, Subcommand};
use colored::Colorize;
use crossterm::{
    cursor,
    event::{self, Event, KeyCode, KeyEventKind},
    execute,
    terminal::{self, ClearType},
};
use indicatif::{ProgressBar, ProgressStyle};
use num_format::{Locale, ToFormattedString};
use std::collections::HashMap;
use std::io::{stdout, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime};

#[cfg(target_os = "macos")]
use getattrlistbulk::{read_dir_with_buffer, ObjectType, RequestedAttributes};

// ============================================================================
// CLI Argument Parsing
// ============================================================================

#[derive(Parser)]
#[command(name = "diy")]
#[command(author = "Quivent")]
#[command(version = "0.2.0")]
#[command(about = "High-performance disk space analyzer for macOS", long_about = None)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,

    /// Directory to scan (defaults to current directory)
    #[arg(global = true, default_value = ".")]
    path: PathBuf,
}

#[derive(Subcommand)]
enum Commands {
    /// Scan directory and show results (default behavior)
    Scan {
        /// Directory to scan
        #[arg(default_value = ".")]
        path: PathBuf,

        /// Number of largest items to show
        #[arg(short = 'n', long, default_value = "20")]
        top: usize,

        /// Show all files (not just top N)
        #[arg(short, long)]
        all: bool,

        /// Minimum size to display (e.g., "1M", "100K", "1G")
        #[arg(short, long)]
        min_size: Option<String>,

        /// Maximum depth to scan
        #[arg(short, long, default_value = "50")]
        depth: u32,

        /// Show only directories
        #[arg(short = 'D', long)]
        dirs_only: bool,

        /// Quiet mode (no progress bar)
        #[arg(short, long)]
        quiet: bool,
    },
    /// Interactive treemap navigation mode
    Tree {
        /// Directory to start navigation
        #[arg(default_value = ".")]
        path: PathBuf,

        /// Maximum depth to scan initially
        #[arg(short, long, default_value = "50")]
        depth: u32,
    },
    /// Show top N largest items only
    Top {
        /// Directory to scan
        #[arg(default_value = ".")]
        path: PathBuf,

        /// Number of items to show
        #[arg(short = 'n', long, default_value = "10")]
        count: usize,

        /// Maximum depth to scan
        #[arg(short, long, default_value = "50")]
        depth: u32,
    },
    /// Watch directory for changes
    Watch {
        /// Directory to watch
        #[arg(default_value = ".")]
        path: PathBuf,

        /// Rescan interval in seconds
        #[arg(short, long, default_value = "5")]
        interval: u64,
    },
}

// ============================================================================
// Data Structures
// ============================================================================

#[derive(Clone)]
struct ScanResult {
    path: PathBuf,
    name: String,
    size: u64,
    is_directory: bool,
    modified_time: Option<SystemTime>,
    extension: Option<String>,
}

impl ScanResult {
    fn file_category(&self) -> FileCategory {
        if self.is_directory {
            return FileCategory::Directory;
        }

        match self.extension.as_deref() {
            Some(ext) => match ext.to_lowercase().as_str() {
                // Code files
                "rs" | "py" | "js" | "ts" | "tsx" | "jsx" | "go" | "c" | "cpp" | "h" | "hpp"
                | "java" | "rb" | "php" | "swift" | "kt" | "scala" | "hs" | "ml" | "ex"
                | "exs" | "clj" | "cs" | "fs" | "lua" | "sh" | "bash" | "zsh" | "fish" | "pl"
                | "r" | "m" | "mm" => FileCategory::Code,

                // Media files
                "mp4" | "mov" | "avi" | "mkv" | "webm" | "mp3" | "wav" | "flac" | "aac"
                | "ogg" | "m4a" | "jpg" | "jpeg" | "png" | "gif" | "bmp" | "tiff" | "webp"
                | "svg" | "ico" | "heic" | "raw" | "cr2" | "nef" | "psd" | "ai" => {
                    FileCategory::Media
                }

                // Archives
                "zip" | "tar" | "gz" | "bz2" | "xz" | "7z" | "rar" | "dmg" | "iso" | "tgz"
                | "tbz2" | "txz" => FileCategory::Archive,

                // Documents
                "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "odt" | "ods"
                | "odp" | "rtf" | "txt" | "md" | "json" | "xml" | "yaml" | "yml" | "toml"
                | "csv" => FileCategory::Document,

                _ => FileCategory::Other,
            },
            None => FileCategory::Other,
        }
    }

    fn size_category(&self) -> SizeCategory {
        const GB: u64 = 1024 * 1024 * 1024;
        const MB_100: u64 = 100 * 1024 * 1024;
        const MB_10: u64 = 10 * 1024 * 1024;
        const MB_1: u64 = 1024 * 1024;

        if self.size >= GB {
            SizeCategory::Large
        } else if self.size >= MB_100 {
            SizeCategory::Medium
        } else if self.size >= MB_10 {
            SizeCategory::Small
        } else if self.size >= MB_1 {
            SizeCategory::Tiny
        } else {
            SizeCategory::Micro
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum FileCategory {
    Directory,
    Code,
    Media,
    Archive,
    Document,
    Other,
}

impl FileCategory {
    fn color_name(&self, name: &str) -> colored::ColoredString {
        match self {
            FileCategory::Directory => name.blue(),
            FileCategory::Code => name.green(),
            FileCategory::Media => name.magenta(),
            FileCategory::Archive => name.cyan(),
            FileCategory::Document => name.white(),
            FileCategory::Other => name.normal(),
        }
    }

    fn label(&self) -> &'static str {
        match self {
            FileCategory::Directory => "Directories",
            FileCategory::Code => "Code",
            FileCategory::Media => "Media",
            FileCategory::Archive => "Archives",
            FileCategory::Document => "Documents",
            FileCategory::Other => "Other",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum SizeCategory {
    Large,  // >= 1GB
    Medium, // 100MB - 1GB
    Small,  // 10MB - 100MB
    Tiny,   // 1MB - 10MB
    Micro,  // < 1MB
}

impl SizeCategory {
    fn label(&self) -> &'static str {
        match self {
            SizeCategory::Large => ">= 1 GB",
            SizeCategory::Medium => "100 MB - 1 GB",
            SizeCategory::Small => "10 MB - 100 MB",
            SizeCategory::Tiny => "1 MB - 10 MB",
            SizeCategory::Micro => "< 1 MB",
        }
    }
}

/// Directory tree node for interactive navigation
struct DirNode {
    result: ScanResult,
    children: Vec<DirNode>,
    total_size: u64,
}

impl DirNode {
    fn new(result: ScanResult) -> Self {
        let size = result.size;
        Self {
            result,
            children: Vec::new(),
            total_size: size,
        }
    }

    fn add_child(&mut self, child: DirNode) {
        self.total_size += child.total_size;
        self.children.push(child);
    }

    fn sort_children(&mut self) {
        self.children.sort_by(|a, b| b.total_size.cmp(&a.total_size));
        for child in &mut self.children {
            child.sort_children();
        }
    }
}

// ============================================================================
// Utility Functions
// ============================================================================

fn format_size(bytes: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = KB * 1024;
    const GB: u64 = MB * 1024;
    const TB: u64 = GB * 1024;

    if bytes >= TB {
        format!("{:.2} TB", bytes as f64 / TB as f64)
    } else if bytes >= GB {
        format!("{:.2} GB", bytes as f64 / GB as f64)
    } else if bytes >= MB {
        format!("{:.2} MB", bytes as f64 / MB as f64)
    } else if bytes >= KB {
        format!("{:.2} KB", bytes as f64 / KB as f64)
    } else {
        format!("{} B", bytes)
    }
}

fn parse_size(s: &str) -> Option<u64> {
    let s = s.trim().to_uppercase();
    let (num_str, multiplier) = if s.ends_with("TB") || s.ends_with("T") {
        (s.trim_end_matches(['T', 'B']), 1024u64 * 1024 * 1024 * 1024)
    } else if s.ends_with("GB") || s.ends_with("G") {
        (s.trim_end_matches(['G', 'B']), 1024u64 * 1024 * 1024)
    } else if s.ends_with("MB") || s.ends_with("M") {
        (s.trim_end_matches(['M', 'B']), 1024u64 * 1024)
    } else if s.ends_with("KB") || s.ends_with("K") {
        (s.trim_end_matches(['K', 'B']), 1024u64)
    } else {
        (s.as_str(), 1u64)
    };

    num_str.trim().parse::<u64>().ok().map(|n| n * multiplier)
}

fn size_bar(size: u64, max_size: u64, width: usize) -> String {
    if max_size == 0 {
        return " ".repeat(width);
    }
    let ratio = (size as f64 / max_size as f64).min(1.0);
    let filled = (ratio * width as f64) as usize;
    let bar: String = "\u{2588}".repeat(filled) + &"\u{2591}".repeat(width - filled);
    bar
}

fn color_size(size: u64, size_str: String) -> colored::ColoredString {
    const GB: u64 = 1024 * 1024 * 1024;
    const MB_100: u64 = 100 * 1024 * 1024;

    if size >= GB {
        size_str.red().bold()
    } else if size >= MB_100 {
        size_str.yellow()
    } else {
        size_str.normal()
    }
}

fn format_time(time: Option<SystemTime>) -> String {
    match time {
        Some(t) => {
            let datetime: DateTime<Local> = t.into();
            datetime.format("%Y-%m-%d %H:%M").to_string()
        }
        None => "Unknown".to_string(),
    }
}

fn get_extension(path: &PathBuf) -> Option<String> {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
}

// ============================================================================
// Scanning Functions
// ============================================================================

#[cfg(target_os = "macos")]
fn scan_directory(
    path: &PathBuf,
    depth: u32,
    max_depth: u32,
    file_count: &AtomicU64,
    dir_count: &AtomicU64,
    total_size: &AtomicU64,
    cancelled: &AtomicBool,
    current_path: &Mutex<String>,
) -> Vec<ScanResult> {
    if cancelled.load(Ordering::Relaxed) || depth > max_depth {
        return vec![];
    }

    // Update current path for progress display
    if let Ok(mut cp) = current_path.lock() {
        *cp = path.display().to_string();
    }

    let attrs = RequestedAttributes {
        name: true,
        size: true,
        object_type: true,
        modified_time: true,
        ..Default::default()
    };

    let mut results = Vec::new();

    match read_dir_with_buffer(path, attrs, 256 * 1024) {
        Ok(entries) => {
            for entry in entries.flatten() {
                if cancelled.load(Ordering::Relaxed) {
                    break;
                }

                let entry_path = path.join(&entry.name);
                let is_dir = entry.object_type == Some(ObjectType::Directory);
                let is_symlink = entry.object_type == Some(ObjectType::Symlink);
                let size = entry.size.unwrap_or(0);

                if is_dir {
                    dir_count.fetch_add(1, Ordering::Relaxed);
                } else {
                    file_count.fetch_add(1, Ordering::Relaxed);
                }
                total_size.fetch_add(size, Ordering::Relaxed);

                results.push(ScanResult {
                    path: entry_path.clone(),
                    name: entry.name.clone(),
                    size,
                    is_directory: is_dir,
                    modified_time: entry.modified_time,
                    extension: get_extension(&entry_path),
                });

                // Recurse into directories (skip symlinks)
                if is_dir && !is_symlink {
                    let sub_results = scan_directory(
                        &entry_path,
                        depth + 1,
                        max_depth,
                        file_count,
                        dir_count,
                        total_size,
                        cancelled,
                        current_path,
                    );
                    results.extend(sub_results);
                }
            }
        }
        Err(_) => {}
    }

    results
}

#[cfg(not(target_os = "macos"))]
fn scan_directory(
    path: &PathBuf,
    depth: u32,
    max_depth: u32,
    file_count: &AtomicU64,
    dir_count: &AtomicU64,
    total_size: &AtomicU64,
    cancelled: &AtomicBool,
    current_path: &Mutex<String>,
) -> Vec<ScanResult> {
    if cancelled.load(Ordering::Relaxed) || depth > max_depth {
        return vec![];
    }

    // Update current path for progress display
    if let Ok(mut cp) = current_path.lock() {
        *cp = path.display().to_string();
    }

    let mut results = Vec::new();

    if let Ok(entries) = std::fs::read_dir(path) {
        for entry in entries.flatten() {
            if cancelled.load(Ordering::Relaxed) {
                break;
            }

            let entry_path = entry.path();
            let metadata = entry.metadata().ok();
            let is_dir = metadata.as_ref().map(|m| m.is_dir()).unwrap_or(false);
            let is_symlink = metadata
                .as_ref()
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false);
            let size = metadata.as_ref().map(|m| m.len()).unwrap_or(0);

            if is_dir {
                dir_count.fetch_add(1, Ordering::Relaxed);
            } else {
                file_count.fetch_add(1, Ordering::Relaxed);
            }
            total_size.fetch_add(size, Ordering::Relaxed);

            results.push(ScanResult {
                path: entry_path.clone(),
                name: entry.file_name().to_string_lossy().to_string(),
                size,
                is_directory: is_dir,
                modified_time: metadata.and_then(|m| m.modified().ok()),
                extension: get_extension(&entry_path),
            });

            // Recurse into directories (skip symlinks)
            if is_dir && !is_symlink {
                let sub_results = scan_directory(
                    &entry_path,
                    depth + 1,
                    max_depth,
                    file_count,
                    dir_count,
                    total_size,
                    cancelled,
                    current_path,
                );
                results.extend(sub_results);
            }
        }
    }

    results
}

// ============================================================================
// Progress Display
// ============================================================================

fn run_progress_thread(
    file_count: Arc<AtomicU64>,
    dir_count: Arc<AtomicU64>,
    total_size: Arc<AtomicU64>,
    current_path: Arc<Mutex<String>>,
    cancelled: Arc<AtomicBool>,
    start: Instant,
) {
    std::thread::spawn(move || {
        let pb = ProgressBar::new_spinner();
        pb.set_style(
            ProgressStyle::default_spinner()
                .template("{spinner:.cyan} {msg}")
                .unwrap(),
        );
        pb.enable_steady_tick(std::time::Duration::from_millis(100));

        while !cancelled.load(Ordering::Relaxed) {
            let files = file_count.load(Ordering::Relaxed);
            let dirs = dir_count.load(Ordering::Relaxed);
            let size = total_size.load(Ordering::Relaxed);
            let elapsed = start.elapsed();
            let current = current_path.lock().map(|c| c.clone()).unwrap_or_default();

            // Truncate current path for display
            let display_path = if current.len() > 50 {
                format!("...{}", &current[current.len() - 47..])
            } else {
                current
            };

            pb.set_message(format!(
                "Files: {} | Dirs: {} | Size: {} | Time: {:.1}s | {}",
                files.to_formatted_string(&Locale::en),
                dirs.to_formatted_string(&Locale::en),
                format_size(size),
                elapsed.as_secs_f64(),
                display_path.dimmed()
            ));

            std::thread::sleep(std::time::Duration::from_millis(100));
        }

        pb.finish_and_clear();
    });
}

// ============================================================================
// Summary Statistics
// ============================================================================

fn print_summary_statistics(results: &[ScanResult]) {
    // File type breakdown
    let mut type_stats: HashMap<FileCategory, (u64, u64)> = HashMap::new();
    // Size category breakdown
    let mut size_stats: HashMap<SizeCategory, (u64, u64)> = HashMap::new();
    // Track oldest and newest files
    let mut oldest: Option<&ScanResult> = None;
    let mut newest: Option<&ScanResult> = None;

    for result in results {
        if result.is_directory {
            continue;
        }

        let cat = result.file_category();
        let entry = type_stats.entry(cat).or_insert((0, 0));
        entry.0 += 1;
        entry.1 += result.size;

        let size_cat = result.size_category();
        let entry = size_stats.entry(size_cat).or_insert((0, 0));
        entry.0 += 1;
        entry.1 += result.size;

        if let Some(mtime) = result.modified_time {
            match oldest {
                None => oldest = Some(result),
                Some(o) => {
                    if let Some(o_time) = o.modified_time {
                        if mtime < o_time {
                            oldest = Some(result);
                        }
                    }
                }
            }
            match newest {
                None => newest = Some(result),
                Some(n) => {
                    if let Some(n_time) = n.modified_time {
                        if mtime > n_time {
                            newest = Some(result);
                        }
                    }
                }
            }
        }
    }

    println!();
    println!(
        "{}",
        "=== Summary Statistics ===".white().bold().underline()
    );
    println!();

    // File type breakdown
    println!("  {} {}", "File Type Breakdown".white().bold(), "");
    println!("  {}", "-".repeat(50).dimmed());

    let mut type_vec: Vec<_> = type_stats.iter().collect();
    type_vec.sort_by(|a, b| b.1 .1.cmp(&a.1 .1));

    for (cat, (count, size)) in type_vec {
        let label = cat.label();
        let colored_label = cat.color_name(label);
        println!(
            "    {:15} {:>8} files  {:>12}",
            colored_label,
            count.to_formatted_string(&Locale::en),
            format_size(*size)
        );
    }
    println!();

    // Size category breakdown
    println!("  {} {}", "Size Category Breakdown".white().bold(), "");
    println!("  {}", "-".repeat(50).dimmed());

    let size_order = [
        SizeCategory::Large,
        SizeCategory::Medium,
        SizeCategory::Small,
        SizeCategory::Tiny,
        SizeCategory::Micro,
    ];

    for cat in size_order {
        if let Some((count, size)) = size_stats.get(&cat) {
            let label = cat.label();
            let colored_label = match cat {
                SizeCategory::Large => label.red().bold(),
                SizeCategory::Medium => label.yellow(),
                _ => label.normal(),
            };
            println!(
                "    {:15} {:>8} files  {:>12}",
                colored_label,
                count.to_formatted_string(&Locale::en),
                format_size(*size)
            );
        }
    }
    println!();

    // Oldest/Newest files
    println!(
        "  {} {}",
        "File Age Information".white().bold(),
        ""
    );
    println!("  {}", "-".repeat(50).dimmed());

    if let Some(o) = oldest {
        println!(
            "    {} {} ({})",
            "Oldest:".dimmed(),
            o.name.cyan(),
            format_time(o.modified_time)
        );
    }
    if let Some(n) = newest {
        println!(
            "    {} {} ({})",
            "Newest:".dimmed(),
            n.name.green(),
            format_time(n.modified_time)
        );
    }
    println!();
}

// ============================================================================
// Treemap Visualization
// ============================================================================

fn draw_treemap(items: &[ScanResult], total_size: u64, width: usize, height: usize) {
    if items.is_empty() {
        return;
    }

    println!();
    println!(
        "{}",
        format!(
            "\u{250c}{}\u{2510}",
            "\u{2500}".repeat(width - 2)
        )
        .cyan()
    );

    // Calculate how many items to show based on height
    let display_items = items.iter().take(height - 2).collect::<Vec<_>>();
    let max_size = items.first().map(|r| r.size).unwrap_or(1);

    for result in display_items {
        let ratio = if total_size > 0 {
            (result.size as f64 / total_size as f64 * 100.0).min(100.0)
        } else {
            0.0
        };

        let bar_width = ((result.size as f64 / max_size as f64) * (width - 30) as f64) as usize;
        let bar = "\u{2588}".repeat(bar_width.max(1));

        let name = if result.name.len() > 20 {
            format!("{}...", &result.name[..17])
        } else {
            result.name.clone()
        };

        let cat = result.file_category();
        let colored_bar = match cat {
            FileCategory::Directory => bar.blue(),
            FileCategory::Code => bar.green(),
            FileCategory::Media => bar.magenta(),
            FileCategory::Archive => bar.cyan(),
            _ => bar.normal(),
        };

        let colored_name = cat.color_name(&name);
        let size_str = format_size(result.size);
        let colored_size = color_size(result.size, size_str);

        println!(
            "{} {:20} {} {:>10} {:>5.1}%",
            "\u{2502}".cyan(),
            colored_name,
            colored_bar,
            colored_size,
            ratio
        );
    }

    println!(
        "{}",
        format!(
            "\u{2514}{}\u{2518}",
            "\u{2500}".repeat(width - 2)
        )
        .cyan()
    );
}

// ============================================================================
// Interactive Tree Mode
// ============================================================================

fn build_dir_tree(results: &[ScanResult], root_path: &PathBuf) -> Option<DirNode> {
    // Find the root directory
    let root_result = ScanResult {
        path: root_path.clone(),
        name: root_path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| root_path.display().to_string()),
        size: 0,
        is_directory: true,
        modified_time: None,
        extension: None,
    };

    let mut root = DirNode::new(root_result);

    // Build a map from path to children
    let mut children_map: HashMap<PathBuf, Vec<&ScanResult>> = HashMap::new();

    for result in results {
        if let Some(parent) = result.path.parent() {
            children_map
                .entry(parent.to_path_buf())
                .or_default()
                .push(result);
        }
    }

    // Recursively build tree
    fn build_subtree(
        node: &mut DirNode,
        children_map: &HashMap<PathBuf, Vec<&ScanResult>>,
    ) {
        if let Some(children) = children_map.get(&node.result.path) {
            for child_result in children {
                let mut child_node = DirNode::new((*child_result).clone());
                if child_result.is_directory {
                    build_subtree(&mut child_node, children_map);
                }
                node.add_child(child_node);
            }
        }
        node.sort_children();
    }

    build_subtree(&mut root, &children_map);
    root.sort_children();

    // Calculate total size
    root.total_size = root.children.iter().map(|c| c.total_size).sum();

    Some(root)
}

fn run_interactive_tree(path: PathBuf, max_depth: u32) -> std::io::Result<()> {
    // Scan first
    let file_count = Arc::new(AtomicU64::new(0));
    let dir_count = Arc::new(AtomicU64::new(0));
    let total_size = Arc::new(AtomicU64::new(0));
    let cancelled = Arc::new(AtomicBool::new(false));
    let current_path = Arc::new(Mutex::new(String::new()));

    println!();
    println!(
        "{}",
        "Scanning for interactive tree mode...".cyan()
    );

    let start = Instant::now();

    // Run progress thread
    run_progress_thread(
        file_count.clone(),
        dir_count.clone(),
        total_size.clone(),
        current_path.clone(),
        cancelled.clone(),
        start,
    );

    let results = scan_directory(
        &path,
        0,
        max_depth,
        &file_count,
        &dir_count,
        &total_size,
        &cancelled,
        &current_path,
    );

    cancelled.store(true, Ordering::SeqCst);
    std::thread::sleep(std::time::Duration::from_millis(150));

    // Build tree
    let tree = match build_dir_tree(&results, &path) {
        Some(t) => t,
        None => {
            eprintln!("{}", "Failed to build directory tree".red());
            return Ok(());
        }
    };

    // Enter raw mode for interactive navigation
    terminal::enable_raw_mode()?;
    let mut stdout = stdout();

    let mut current_node = &tree;
    let mut selected_index: usize = 0;
    let mut navigation_stack: Vec<(&DirNode, usize)> = vec![];

    loop {
        // Clear screen and draw
        execute!(
            stdout,
            terminal::Clear(ClearType::All),
            cursor::MoveTo(0, 0)
        )?;

        // Header
        println!(
            "{}",
            "DiskInventoryY - Interactive Tree Navigation"
                .cyan()
                .bold()
        );
        println!(
            "{}",
            "Arrow keys: navigate | Enter: drill down | u/Backspace: go up | q: quit"
                .dimmed()
        );
        println!();

        // Current path
        println!(
            "  {} {}",
            "Current:".white().bold(),
            current_node.result.path.display().to_string().yellow()
        );
        println!(
            "  {} {}",
            "Size:".white().bold(),
            format_size(current_node.total_size).green()
        );
        println!();

        // Children list
        let term_height = terminal::size().map(|(_, h)| h as usize).unwrap_or(24);
        let max_display = (term_height - 10).max(5);

        if current_node.children.is_empty() {
            println!("  {}", "(empty directory)".dimmed());
        } else {
            // Calculate scroll offset
            let scroll_offset = if selected_index >= max_display {
                selected_index - max_display + 1
            } else {
                0
            };

            for (i, child) in current_node
                .children
                .iter()
                .enumerate()
                .skip(scroll_offset)
                .take(max_display)
            {
                let is_selected = i == selected_index;
                let prefix = if is_selected { "> " } else { "  " };

                let cat = child.result.file_category();
                let name = &child.result.name;
                let colored_name = if is_selected {
                    name.white().bold()
                } else {
                    cat.color_name(name)
                };

                let size_str = format_size(child.total_size);
                let colored_size = color_size(child.total_size, size_str);

                let icon = if child.result.is_directory {
                    "\u{1f4c1}"
                } else {
                    "\u{1f4c4}"
                };

                let percent = if current_node.total_size > 0 {
                    (child.total_size as f64 / current_node.total_size as f64) * 100.0
                } else {
                    0.0
                };

                let bar_width = 20;
                let bar = size_bar(child.total_size, current_node.total_size, bar_width);
                let colored_bar = match cat {
                    FileCategory::Directory => bar.blue(),
                    FileCategory::Code => bar.green(),
                    FileCategory::Media => bar.magenta(),
                    FileCategory::Archive => bar.cyan(),
                    _ => bar.normal(),
                };

                if is_selected {
                    println!(
                        "{}{} {} {:>10} {:>5.1}% {}",
                        prefix.white().bold(),
                        icon,
                        colored_name,
                        colored_size,
                        percent,
                        colored_bar
                    );
                } else {
                    println!(
                        "{}{} {} {:>10} {:>5.1}% {}",
                        prefix, icon, colored_name, colored_size, percent, colored_bar
                    );
                }
            }

            // Scroll indicator
            if current_node.children.len() > max_display {
                println!();
                println!(
                    "  {} ({}/{})",
                    "Scroll with arrow keys".dimmed(),
                    selected_index + 1,
                    current_node.children.len()
                );
            }
        }

        stdout.flush()?;

        // Handle input
        if event::poll(std::time::Duration::from_millis(100))? {
            if let Event::Key(key_event) = event::read()? {
                if key_event.kind == KeyEventKind::Press {
                    match key_event.code {
                        KeyCode::Char('q') | KeyCode::Esc => break,
                        KeyCode::Up => {
                            if selected_index > 0 {
                                selected_index -= 1;
                            }
                        }
                        KeyCode::Down => {
                            if selected_index + 1 < current_node.children.len() {
                                selected_index += 1;
                            }
                        }
                        KeyCode::Enter | KeyCode::Right => {
                            if !current_node.children.is_empty() {
                                let selected_child = &current_node.children[selected_index];
                                if selected_child.result.is_directory
                                    && !selected_child.children.is_empty()
                                {
                                    navigation_stack.push((current_node, selected_index));
                                    // Safety: We need to reborrow from the tree
                                    // This is safe because we're navigating down the tree
                                    current_node = unsafe {
                                        &*(&current_node.children[selected_index] as *const DirNode)
                                    };
                                    selected_index = 0;
                                }
                            }
                        }
                        KeyCode::Char('u') | KeyCode::Backspace | KeyCode::Left => {
                            if let Some((parent, idx)) = navigation_stack.pop() {
                                current_node = parent;
                                selected_index = idx;
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    // Restore terminal
    terminal::disable_raw_mode()?;
    execute!(stdout, terminal::Clear(ClearType::All), cursor::MoveTo(0, 0))?;

    println!("{}", "Exited interactive mode.".green());

    Ok(())
}

// ============================================================================
// Watch Mode
// ============================================================================

fn run_watch_mode(path: PathBuf, interval: u64) {
    use notify::{RecursiveMode, Watcher, event::EventKind};

    println!();
    println!(
        "{}",
        "=== DiskInventoryY Watch Mode ===".cyan().bold()
    );
    println!(
        "  {} {}",
        "Watching:".white().bold(),
        path.display().to_string().yellow()
    );
    println!(
        "  {} {} seconds",
        "Interval:".white().bold(),
        interval
    );
    println!("  {} Ctrl+C", "Stop:".white().bold());
    println!();

    let cancelled = Arc::new(AtomicBool::new(false));
    let cancelled_clone = cancelled.clone();

    ctrlc::set_handler(move || {
        cancelled_clone.store(true, Ordering::SeqCst);
    })
    .ok();

    // Initial scan
    let mut last_size = do_quick_scan(&path, &cancelled);

    // Watch for changes
    let (tx, rx) = std::sync::mpsc::channel();

    let mut watcher = match notify::recommended_watcher(move |res| {
        if let Ok(event) = res {
            let _ = tx.send(event);
        }
    }) {
        Ok(w) => w,
        Err(e) => {
            eprintln!("{} {}", "Failed to create watcher:".red(), e);
            return;
        }
    };

    if let Err(e) = watcher.watch(&path, RecursiveMode::Recursive) {
        eprintln!("{} {}", "Failed to watch directory:".red(), e);
        return;
    }

    let mut last_scan = Instant::now();
    let mut changes_detected = false;

    while !cancelled.load(Ordering::Relaxed) {
        // Check for file system events
        while let Ok(event) = rx.try_recv() {
            match event.kind {
                EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(_) => {
                    changes_detected = true;
                }
                _ => {}
            }
        }

        // Rescan if changes detected and interval passed
        if changes_detected && last_scan.elapsed().as_secs() >= interval {
            println!(
                "  {} {}",
                "[".dimmed(),
                Local::now().format("%H:%M:%S").to_string().dimmed()
            );
            println!("  {} Changes detected, rescanning...", "*".yellow());

            let new_size = do_quick_scan(&path, &cancelled);

            let diff = new_size as i64 - last_size as i64;
            if diff > 0 {
                println!(
                    "    {} {} (+{})",
                    "Size:".white(),
                    format_size(new_size).yellow(),
                    format_size(diff as u64).red()
                );
            } else if diff < 0 {
                println!(
                    "    {} {} (-{})",
                    "Size:".white(),
                    format_size(new_size).yellow(),
                    format_size((-diff) as u64).green()
                );
            } else {
                println!(
                    "    {} {} (unchanged)",
                    "Size:".white(),
                    format_size(new_size).yellow()
                );
            }

            last_size = new_size;
            changes_detected = false;
            last_scan = Instant::now();
            println!();
        }

        std::thread::sleep(std::time::Duration::from_millis(500));
    }

    println!();
    println!("{}", "Watch mode stopped.".yellow());
}

fn do_quick_scan(path: &PathBuf, cancelled: &AtomicBool) -> u64 {
    let file_count = AtomicU64::new(0);
    let dir_count = AtomicU64::new(0);
    let total_size = AtomicU64::new(0);
    let current_path = Mutex::new(String::new());

    scan_directory(
        path,
        0,
        50,
        &file_count,
        &dir_count,
        &total_size,
        cancelled,
        &current_path,
    );

    total_size.load(Ordering::Relaxed)
}

// ============================================================================
// Command Handlers
// ============================================================================

fn run_scan(
    path: PathBuf,
    top: usize,
    all: bool,
    min_size: Option<String>,
    depth: u32,
    dirs_only: bool,
    quiet: bool,
) {
    // Resolve path
    let path = if path.is_absolute() {
        path
    } else {
        std::env::current_dir().unwrap().join(&path)
    };

    if !path.exists() {
        eprintln!(
            "{} Path does not exist: {}",
            "Error:".red().bold(),
            path.display()
        );
        std::process::exit(1);
    }

    // Print header
    println!();
    println!(
        "{}",
        "\u{2554}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2557}".cyan()
    );
    println!(
        "{}",
        "\u{2551}           DiskInventoryY - Disk Space Analyzer               \u{2551}".cyan()
    );
    println!(
        "{}",
        "\u{255a}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{2550}\u{255d}".cyan()
    );
    println!();
    println!(
        "  {} {}",
        "Scanning:".white().bold(),
        path.display().to_string().yellow()
    );
    println!();

    // Counters
    let file_count = Arc::new(AtomicU64::new(0));
    let dir_count = Arc::new(AtomicU64::new(0));
    let total_size = Arc::new(AtomicU64::new(0));
    let cancelled = Arc::new(AtomicBool::new(false));
    let current_path = Arc::new(Mutex::new(String::new()));

    // Setup ctrl-c handler
    let cancelled_clone = cancelled.clone();
    ctrlc::set_handler(move || {
        cancelled_clone.store(true, Ordering::SeqCst);
    })
    .ok();

    // Scan
    let start = Instant::now();

    // Start progress thread if not quiet
    if !quiet {
        run_progress_thread(
            file_count.clone(),
            dir_count.clone(),
            total_size.clone(),
            current_path.clone(),
            cancelled.clone(),
            start,
        );
    }

    let results = scan_directory(
        &path,
        0,
        depth,
        &file_count,
        &dir_count,
        &total_size,
        &cancelled,
        &current_path,
    );

    let elapsed = start.elapsed();

    // Signal progress thread to stop
    cancelled.store(true, Ordering::SeqCst);
    std::thread::sleep(std::time::Duration::from_millis(150));

    // Filter and sort results
    let min_size_bytes = min_size.as_ref().and_then(|s| parse_size(s)).unwrap_or(0);

    let mut filtered: Vec<_> = results
        .iter()
        .filter(|r| r.size >= min_size_bytes)
        .filter(|r| !dirs_only || r.is_directory)
        .cloned()
        .collect();

    filtered.sort_by(|a, b| b.size.cmp(&a.size));

    let display_count = if all {
        filtered.len()
    } else {
        top.min(filtered.len())
    };
    let max_size = filtered.first().map(|r| r.size).unwrap_or(1);

    // Print summary
    println!("{}", "\u{2500}".repeat(66).dimmed());
    println!(
        "  {} {} files, {} directories",
        "Found:".white().bold(),
        file_count
            .load(Ordering::Relaxed)
            .to_formatted_string(&Locale::en)
            .green(),
        dir_count
            .load(Ordering::Relaxed)
            .to_formatted_string(&Locale::en)
            .blue()
    );
    println!(
        "  {} {}",
        "Total:".white().bold(),
        format_size(total_size.load(Ordering::Relaxed))
            .yellow()
            .bold()
    );
    println!("  {} {:.2?}", "Time:".white().bold(), elapsed);
    println!("{}", "\u{2500}".repeat(66).dimmed());
    println!();

    // Draw treemap visualization
    draw_treemap(&filtered, total_size.load(Ordering::Relaxed), 80, 15);

    // Print results table
    if display_count > 0 {
        println!();
        println!(
            "  {} {} (showing top {})",
            "Largest Items".white().bold(),
            "".dimmed(),
            display_count
        );
        println!();
        println!(
            "  {:>12}  {:20}  {}",
            "SIZE".dimmed(),
            "BAR".dimmed(),
            "NAME".dimmed()
        );
        println!("  {}", "\u{2500}".repeat(62).dimmed());

        for result in filtered.iter().take(display_count) {
            let size_str = format_size(result.size);
            let bar = size_bar(result.size, max_size, 20);

            let icon = if result.is_directory {
                "\u{1f4c1}"
            } else {
                "\u{1f4c4}"
            };

            let colored_size = color_size(result.size, size_str);
            let cat = result.file_category();
            let colored_name = cat.color_name(&result.name);
            let colored_bar = match cat {
                FileCategory::Directory => bar.blue(),
                FileCategory::Code => bar.green(),
                FileCategory::Media => bar.magenta(),
                FileCategory::Archive => bar.cyan(),
                _ => bar.normal(),
            };

            println!(
                "  {:>12}  {}  {} {}",
                colored_size, colored_bar, icon, colored_name
            );
        }

        println!();
    }

    // Print summary statistics
    print_summary_statistics(&results);

    if cancelled.load(Ordering::Relaxed) {
        println!("{}", "  Scan may be incomplete (cancelled)".yellow());
        println!();
    }
}

fn run_top(path: PathBuf, count: usize, depth: u32) {
    // Resolve path
    let path = if path.is_absolute() {
        path
    } else {
        std::env::current_dir().unwrap().join(&path)
    };

    if !path.exists() {
        eprintln!(
            "{} Path does not exist: {}",
            "Error:".red().bold(),
            path.display()
        );
        std::process::exit(1);
    }

    println!();
    println!(
        "{}",
        format!("Top {} Largest Items in {}", count, path.display())
            .cyan()
            .bold()
    );
    println!();

    let file_count = Arc::new(AtomicU64::new(0));
    let dir_count = Arc::new(AtomicU64::new(0));
    let total_size = Arc::new(AtomicU64::new(0));
    let cancelled = Arc::new(AtomicBool::new(false));
    let current_path = Arc::new(Mutex::new(String::new()));

    let cancelled_clone = cancelled.clone();
    ctrlc::set_handler(move || {
        cancelled_clone.store(true, Ordering::SeqCst);
    })
    .ok();

    let start = Instant::now();

    run_progress_thread(
        file_count.clone(),
        dir_count.clone(),
        total_size.clone(),
        current_path.clone(),
        cancelled.clone(),
        start,
    );

    let results = scan_directory(
        &path,
        0,
        depth,
        &file_count,
        &dir_count,
        &total_size,
        &cancelled,
        &current_path,
    );

    cancelled.store(true, Ordering::SeqCst);
    std::thread::sleep(std::time::Duration::from_millis(150));

    let mut sorted = results;
    sorted.sort_by(|a, b| b.size.cmp(&a.size));

    let max_size = sorted.first().map(|r| r.size).unwrap_or(1);

    println!();
    for (i, result) in sorted.iter().take(count).enumerate() {
        let size_str = format_size(result.size);
        let bar = size_bar(result.size, max_size, 30);

        let cat = result.file_category();
        let colored_size = color_size(result.size, size_str);
        let colored_bar = match cat {
            FileCategory::Directory => bar.blue(),
            FileCategory::Code => bar.green(),
            FileCategory::Media => bar.magenta(),
            FileCategory::Archive => bar.cyan(),
            _ => bar.normal(),
        };
        let colored_name = cat.color_name(&result.name);

        let icon = if result.is_directory {
            "\u{1f4c1}"
        } else {
            "\u{1f4c4}"
        };

        println!(
            "  {:>2}. {:>12} {} {} {}",
            i + 1,
            colored_size,
            colored_bar,
            icon,
            colored_name
        );
    }
    println!();
}

// ============================================================================
// Main Entry Point
// ============================================================================

fn main() {
    let cli = Cli::parse();

    match cli.command {
        Some(Commands::Scan {
            path,
            top,
            all,
            min_size,
            depth,
            dirs_only,
            quiet,
        }) => {
            run_scan(path, top, all, min_size, depth, dirs_only, quiet);
        }
        Some(Commands::Tree { path, depth }) => {
            let path = if path.is_absolute() {
                path
            } else {
                std::env::current_dir().unwrap().join(&path)
            };

            if !path.exists() {
                eprintln!(
                    "{} Path does not exist: {}",
                    "Error:".red().bold(),
                    path.display()
                );
                std::process::exit(1);
            }

            if let Err(e) = run_interactive_tree(path, depth) {
                eprintln!("{} {}", "Error:".red().bold(), e);
                std::process::exit(1);
            }
        }
        Some(Commands::Top { path, count, depth }) => {
            run_top(path, count, depth);
        }
        Some(Commands::Watch { path, interval }) => {
            let path = if path.is_absolute() {
                path
            } else {
                std::env::current_dir().unwrap().join(&path)
            };

            if !path.exists() {
                eprintln!(
                    "{} Path does not exist: {}",
                    "Error:".red().bold(),
                    path.display()
                );
                std::process::exit(1);
            }

            run_watch_mode(path, interval);
        }
        None => {
            // Default to scan with the path argument
            run_scan(cli.path, 20, false, None, 50, false, false);
        }
    }
}
