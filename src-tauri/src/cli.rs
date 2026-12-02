//! Disk Atlas CLI - High-performance disk space analyzer
//!
//! Usage: diy <command> [PATH] [OPTIONS]
//!
//! Commands:
//!   scan  - Scan directory and show results (default)
//!   tree  - Interactive treemap navigation
//!   top   - Show top N largest items
//!   watch - Watch directory for changes

use chrono::Local;
use clap::{Parser, Subcommand};
use colored::Colorize;
use crossterm::{
    cursor,
    event::{self, Event, KeyCode, KeyEventKind},
    execute,
    terminal::{self, ClearType},
};
use indicatif::ProgressBar;
use std::io::{self, stdout, IsTerminal, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

// Using disk_scanner for high-performance parallel scanning
use disk_scanner::{scan_root, DiskScanner, ScanConfig, SizeMetric, TopologyNode};

// ============================================================================
// CLI Argument Parsing
// ============================================================================

#[derive(Parser)]
#[command(name = "diy")]
#[command(author = "Quivent")]
#[command(version)]
#[command(about = "High-performance disk space analyzer for macOS", long_about = None)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,

    /// Directory to scan (defaults to current directory)
    #[arg(default_value = ".")]
    path: PathBuf,
}

#[derive(Subcommand)]
enum Commands {
    /// Scan directory and show results (default behavior)
    Scan {
        /// Directory to scan
        #[arg(default_value = ".")]
        path: PathBuf,

        /// Measure development artifact folders only
        #[arg(long)]
        artifacts: bool,

        /// Number of largest items to show
        #[arg(short = 'n', long, default_value = "20")]
        top: usize,

        /// Show all files (not just top N)
        #[arg(short, long)]
        all: bool,

        /// Minimum size to display (e.g., "1M", "100K", "1G")
        #[arg(short, long)]
        min_size: Option<String>,

        /// Maximum depth to display (0 = unlimited)
        #[arg(short, long, default_value = "1")]
        depth: usize,

        /// Show only directories
        #[arg(short = 'D', long)]
        dirs_only: bool,

        /// Suppress scan progress
        #[arg(short, long)]
        quiet: bool,

        /// Print results as JSON
        #[arg(long)]
        json: bool,

        /// Measure unshared APFS blocks
        #[arg(long)]
        unshared: bool,

        /// Measure shared APFS block references
        #[arg(long, conflicts_with = "unshared")]
        shared: bool,

        /// Traverse cloud-provider folders discovered in this scan
        #[arg(long)]
        include_cloud: bool,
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

        /// Measure development artifact folders only
        #[arg(long)]
        artifacts: bool,

        /// Number of items to show
        #[arg(short = 'n', long, default_value = "10")]
        count: usize,

        /// Maximum depth to display (0 = unlimited)
        #[arg(short, long, default_value = "50")]
        depth: usize,

        /// Print results as JSON
        #[arg(long)]
        json: bool,

        /// Measure unshared APFS blocks
        #[arg(long)]
        unshared: bool,

        /// Measure shared APFS block references
        #[arg(long, conflicts_with = "unshared")]
        shared: bool,

        /// Traverse cloud-provider folders discovered in this scan
        #[arg(long)]
        include_cloud: bool,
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

fn file_category(node: &TopologyNode) -> FileCategory {
    if node.is_dir {
        return FileCategory::Directory;
    }

    match node.path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) => match ext.to_lowercase().as_str() {
            // Code files
            "rs" | "py" | "js" | "ts" | "tsx" | "jsx" | "go" | "c" | "cpp" | "h" | "hpp"
            | "java" | "rb" | "php" | "swift" | "kt" | "scala" | "hs" | "ml" | "ex" | "exs"
            | "clj" | "cs" | "fs" | "lua" | "sh" | "bash" | "zsh" | "fish" | "pl" | "r" | "m"
            | "mm" => FileCategory::Code,

            // Media files
            "mp4" | "mov" | "avi" | "mkv" | "webm" | "mp3" | "wav" | "flac" | "aac" | "ogg"
            | "m4a" | "jpg" | "jpeg" | "png" | "gif" | "bmp" | "tiff" | "webp" | "svg" | "ico"
            | "heic" | "raw" | "cr2" | "nef" | "psd" | "ai" => FileCategory::Media,

            // Archives
            "zip" | "tar" | "gz" | "bz2" | "xz" | "7z" | "rar" | "dmg" | "iso" | "tgz" | "tbz2"
            | "txz" => FileCategory::Archive,

            // Documents
            "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "odt" | "ods" | "odp"
            | "rtf" | "txt" | "md" | "json" | "xml" | "yaml" | "yml" | "toml" | "csv" => {
                FileCategory::Document
            }

            _ => FileCategory::Other,
        },
        None => FileCategory::Other,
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
}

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

    num_str
        .trim()
        .parse::<u64>()
        .ok()
        .and_then(|n| n.checked_mul(multiplier))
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

#[allow(dead_code)]
fn run_interactive_tree(path: PathBuf, max_depth: u32) -> io::Result<()> {
    if !io::stdout().is_terminal() {
        return Err(io::Error::other("tree requires an interactive terminal"));
    }
    let cancel = interrupt_flag()?;
    let scanner = DiskScanner::new(ScanConfig {
        num_workers: num_cpus::get().min(12),
        coverage_pct: None,
        max_depth: max_depth as usize,
        ..Default::default()
    });
    let progress = ProgressBar::new_spinner();
    let result = scanner.scan_with(path, &cancel, |node, snapshot| {
        progress.set_message(format!(
            "{} scanned · {}",
            format_size(snapshot.bytes_found),
            node.name
        ));
        progress.tick();
    });
    progress.finish_and_clear();
    let result = result?;
    if result.cancelled {
        return Ok(());
    }
    let tree = result.root;

    // Enter raw mode for interactive navigation
    terminal::enable_raw_mode()?;
    struct RestoreTerminal;
    impl Drop for RestoreTerminal {
        fn drop(&mut self) {
            let _ = terminal::disable_raw_mode();
        }
    }
    let restore_terminal = RestoreTerminal;
    let mut stdout = stdout();

    let mut current_node = &tree;
    let mut selected_index: usize = 0;
    let mut navigation_stack: Vec<(&TopologyNode, usize)> = vec![];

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
            "Disk Atlas - Interactive Tree Navigation".cyan().bold()
        );
        println!(
            "{}",
            "Arrow keys: navigate | Enter: drill down | u/Backspace: go up | q: quit".dimmed()
        );
        println!();

        // Current path
        println!(
            "  {} {}",
            "Current:".white().bold(),
            current_node.path.display().to_string().yellow()
        );
        println!(
            "  {} {}",
            "Size:".white().bold(),
            format_size(current_node.size).green()
        );
        println!();

        // Children list
        let term_height = terminal::size().map(|(_, h)| h as usize).unwrap_or(24);
        let max_display = term_height.saturating_sub(10).max(1);

        if current_node.children.is_empty() {
            println!("  {}", "(no entries shown)".dimmed());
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

                let cat = file_category(child);
                let name = &child.name;
                let colored_name = if is_selected {
                    name.white().bold()
                } else {
                    cat.color_name(name)
                };

                let size_str = format_size(child.size);
                let colored_size = color_size(child.size, size_str);

                let icon = if child.is_dir {
                    "\u{1f4c1}"
                } else {
                    "\u{1f4c4}"
                };

                let percent = if current_node.size > 0 {
                    (child.size as f64 / current_node.size as f64) * 100.0
                } else {
                    0.0
                };

                let bar_width = 20;
                let bar = size_bar(child.size, current_node.size, bar_width);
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
                        KeyCode::Char('c')
                            if key_event.modifiers.contains(event::KeyModifiers::CONTROL) =>
                        {
                            break
                        }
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
                                if selected_child.is_dir && !selected_child.children.is_empty() {
                                    navigation_stack.push((current_node, selected_index));
                                    current_node = selected_child;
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
    drop(restore_terminal);
    execute!(
        stdout,
        terminal::Clear(ClearType::All),
        cursor::MoveTo(0, 0)
    )?;

    println!("{}", "Exited interactive mode.".green());

    Ok(())
}

// ============================================================================
// Watch Mode
// ============================================================================

fn run_watch_mode(path: PathBuf, interval: u64) -> io::Result<()> {
    use notify::{event::EventKind, RecursiveMode, Watcher};

    let path = scan_root(&path)?;
    println!();
    println!("{}", "=== Disk Atlas Watch Mode ===".cyan().bold());
    println!(
        "  {} {}",
        "Watching:".white().bold(),
        path.display().to_string().yellow()
    );
    println!("  {} {} seconds", "Interval:".white().bold(), interval);
    println!("  {} Ctrl+C", "Stop:".white().bold());
    println!();

    let cancelled = interrupt_flag()?;
    let dirty = Arc::new(AtomicBool::new(false));
    let watch_dirty = Arc::clone(&dirty);
    // Subscribe before the baseline. There is one pending bit, even when a scan
    // takes longer than the publisher's burst of filesystem changes.
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        if !matches!(result, Ok(event) if matches!(event.kind, EventKind::Access(_))) {
            watch_dirty.store(true, Ordering::Release);
        }
    })
    .map_err(io::Error::other)?;
    watcher
        .watch(&path, RecursiveMode::Recursive)
        .map_err(io::Error::other)?;
    let scanner = DiskScanner::new(ScanConfig {
        num_workers: num_cpus::get().min(12),
        coverage_pct: None,
        max_depth: 1,
        max_children: Some(0),
        retain_file_entries: false,
        ..Default::default()
    });
    let measure = || scanner.scan_with(path.clone(), &cancelled, |_, _| {});
    let baseline = measure()?;
    if baseline.cancelled {
        return Ok(());
    }
    let mut last_size = baseline.total_size;
    println!("  Baseline: {}", format_size(last_size));
    let mut last_scan = Instant::now();

    while !cancelled.load(Ordering::Relaxed) {
        if last_scan.elapsed().as_secs() >= interval && dirty.swap(false, Ordering::AcqRel) {
            println!(
                "  {} {}",
                "[".dimmed(),
                Local::now().format("%H:%M:%S").to_string().dimmed()
            );
            println!("  {} Changes detected, rescanning...", "*".yellow());

            let result = measure()?;
            if result.cancelled {
                break;
            }
            let new_size = result.total_size;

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
            last_scan = Instant::now();
            println!();
        }

        std::thread::sleep(std::time::Duration::from_millis(500));
    }

    println!();
    println!("{}", "Watch mode stopped.".yellow());
    Ok(())
}

fn interrupt_flag() -> io::Result<Arc<AtomicBool>> {
    let cancel = Arc::new(AtomicBool::new(false));
    let interrupt = Arc::clone(&cancel);
    ctrlc::set_handler(move || interrupt.store(true, Ordering::Relaxed))
        .map_err(io::Error::other)?;
    Ok(cancel)
}

struct ScanOptions {
    artifacts: bool,
    count: Option<usize>,
    min_size: u64,
    depth: usize,
    dirs_only: bool,
    quiet: bool,
    json: bool,
    metric: SizeMetric,
    include_cloud: bool,
}

fn collect_entries<'a>(
    node: &'a TopologyNode,
    options: &ScanOptions,
    rows: &mut Vec<&'a TopologyNode>,
) {
    for child in &node.children {
        if child.is_aggregated {
            continue;
        }
        if child.size >= options.min_size && (!options.dirs_only || child.is_dir) {
            rows.push(child);
        }
        collect_entries(child, options, rows);
    }
}

fn run_scan(path: PathBuf, options: ScanOptions) -> io::Result<bool> {
    let cancel = interrupt_flag()?;
    let max_children = options.count;
    let scanner = DiskScanner::new(ScanConfig {
        num_workers: num_cpus::get().min(12),
        coverage_pct: None,
        max_depth: options.depth,
        max_children,
        retain_file_entries: !options.dirs_only,
        include_cloud: options.include_cloud,
        artifacts_only: options.artifacts,
        metric: options.metric,
        ..Default::default()
    });
    let show_progress = !options.quiet && !options.json && io::stderr().is_terminal();
    let progress = ProgressBar::new_spinner();
    let result = scanner.scan_with(path, &cancel, |node, snapshot| {
        if show_progress {
            progress.set_message(format!(
                "{} scanned · {}",
                format_size(snapshot.bytes_found),
                node.name
            ));
            progress.tick();
        }
    });
    if show_progress {
        progress.finish_and_clear();
    }
    let result = result?;
    let mut rows = Vec::new();
    collect_entries(&result.root, &options, &mut rows);
    rows.sort_unstable_by(|a, b| b.size.cmp(&a.size).then_with(|| a.path.cmp(&b.path)));
    if let Some(count) = options.count {
        rows.truncate(count);
    }
    let mut output = io::BufWriter::new(io::stdout().lock());
    if options.json {
        #[derive(serde::Serialize)]
        struct Entry<'a> {
            path: std::borrow::Cow<'a, str>,
            size: u64,
            is_directory: bool,
            files: u64,
            unreadable: bool,
        }
        #[derive(serde::Serialize)]
        struct Report<'a> {
            path: std::borrow::Cow<'a, str>,
            metric: SizeMetric,
            total_size: u64,
            total_files: u64,
            total_dirs: u64,
            errors: u64,
            skipped_mounts: u64,
            skipped_cloud_folders: u64,
            cancelled: bool,
            scan_time_secs: f64,
            entries: Vec<Entry<'a>>,
        }
        let report = Report {
            path: result.root.path.to_string_lossy(),
            metric: result.metric,
            total_size: result.total_size,
            total_files: result.total_files,
            total_dirs: result.total_dirs,
            errors: result.errors,
            skipped_mounts: result.skipped_mounts,
            skipped_cloud_folders: result.skipped_cloud_folders,
            cancelled: result.cancelled,
            scan_time_secs: result.scan_time_secs,
            entries: rows
                .iter()
                .map(|node| Entry {
                    path: node.path.to_string_lossy(),
                    size: node.size,
                    is_directory: node.is_dir,
                    files: node.file_count,
                    unreadable: node.unreadable,
                })
                .collect(),
        };
        serde_json::to_writer(&mut output, &report).map_err(|error| {
            io::Error::new(error.io_error_kind().unwrap_or(io::ErrorKind::Other), error)
        })?;
        writeln!(output)?;
    } else {
        let metric = match result.metric {
            SizeMetric::Allocated => "allocated",
            SizeMetric::Unshared => "unshared",
            SizeMetric::Shared => "shared APFS",
        };
        writeln!(
            output,
            "{} · {} {} · {} files · {:.2}s{}",
            result.root.path.display(),
            format_size(result.total_size),
            metric,
            result.total_files,
            result.scan_time_secs,
            if result.cancelled {
                " · cancelled"
            } else {
                ""
            }
        )?;
        for node in rows {
            let size = if node.unreadable {
                "unavailable".into()
            } else {
                format_size(node.size)
            };
            writeln!(output, "{:>12}  {}", size, node.path.display())?;
        }
        if result.errors > 0 || result.skipped_mounts > 0 || result.skipped_cloud_folders > 0 {
            eprintln!(
                "{} read or measurement errors; {} mount entries and {} cloud folders skipped",
                result.errors, result.skipped_mounts, result.skipped_cloud_folders
            );
        }
    }
    output.flush()?;
    Ok(result.cancelled)
}

fn finish_scan(path: PathBuf, options: ScanOptions) {
    match run_scan(path, options) {
        Ok(true) => std::process::exit(130),
        Ok(false) => (),
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => (),
        Err(error) => {
            eprintln!("diy: {error}");
            std::process::exit(1);
        }
    }
}

fn metric(unshared: bool, shared: bool) -> SizeMetric {
    if shared {
        SizeMetric::Shared
    } else {
        SizeMetric::from_legacy_unshared(unshared)
    }
}

// ============================================================================
// Main Entry Point
// ============================================================================

fn main() {
    let cli = Cli::parse();

    match cli.command {
        Some(Commands::Scan {
            path,
            artifacts,
            top,
            all,
            min_size,
            depth,
            dirs_only,
            quiet,
            json,
            unshared,
            shared,
            include_cloud,
        }) => {
            let min_size = match min_size.as_deref() {
                None => 0,
                Some(value) => parse_size(value).unwrap_or_else(|| {
                    eprintln!("diy: invalid minimum size: {value}");
                    std::process::exit(2);
                }),
            };
            finish_scan(
                path,
                ScanOptions {
                    artifacts,
                    count: (!all).then_some(top),
                    min_size,
                    depth,
                    dirs_only,
                    quiet,
                    json,
                    metric: metric(unshared, shared),
                    include_cloud,
                },
            );
        }
        Some(Commands::Tree { path, depth }) => {
            if let Err(error) = run_interactive_tree(path, depth) {
                eprintln!("diy: {error}");
                std::process::exit(1);
            }
        }
        Some(Commands::Top {
            path,
            artifacts,
            count,
            depth,
            json,
            unshared,
            shared,
            include_cloud,
        }) => {
            finish_scan(
                path,
                ScanOptions {
                    artifacts,
                    count: Some(count),
                    min_size: 0,
                    depth,
                    dirs_only: false,
                    quiet: false,
                    json,
                    metric: metric(unshared, shared),
                    include_cloud,
                },
            );
        }
        Some(Commands::Watch { path, interval }) => {
            if let Err(error) = run_watch_mode(path, interval) {
                eprintln!("diy: {error}");
                std::process::exit(1);
            }
        }
        None => {
            // Default to scan with the path argument
            finish_scan(
                cli.path,
                ScanOptions {
                    artifacts: false,
                    count: Some(20),
                    min_size: 0,
                    depth: 1,
                    dirs_only: false,
                    quiet: false,
                    json: false,
                    metric: SizeMetric::Allocated,
                    include_cloud: false,
                },
            );
        }
    }
}
