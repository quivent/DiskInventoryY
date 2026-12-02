use disk_scanner::{allocated_size, DiskScanner, ScanConfig, SizeMetric};
use serde_json::Value;
use std::fs::{self, File};
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        static NEXT_FIXTURE: AtomicU64 = AtomicU64::new(0);
        let tag = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let id = NEXT_FIXTURE.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("diy-test-{}-{tag}-{id}", std::process::id()));
        fs::create_dir(&path).unwrap();
        Self(path.canonicalize().unwrap())
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn report(path: &Path, extra: &[&str]) -> Value {
    let output = Command::new(env!("CARGO_BIN_EXE_diy"))
        .args(["scan", "--json"])
        .args(extra)
        .arg(path)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn cli_filters_rows_and_counts_allocated_blocks_once_per_inode() {
    let fixture = Fixture::new();
    let root = &fixture.0;
    let folder = root.join("hidden-素材");
    fs::create_dir(&folder).unwrap();
    let payload = folder.join("payload");
    fs::write(&payload, vec![37; 128 * 1024]).unwrap();
    fs::hard_link(&payload, folder.join("second-link")).unwrap();
    let sparse = root.join(".sparse");
    File::create(&sparse)
        .unwrap()
        .set_len(64 * 1024 * 1024)
        .unwrap();
    symlink(root, folder.join("loop")).unwrap();

    let result = report(root, &["--dirs-only", "--min-size", "64K", "--all"]);
    let bytes = |path| allocated_size(&fs::metadata(path).unwrap());
    assert_eq!(result["total_files"], 2);
    assert_eq!(result["total_size"], bytes(&payload) + bytes(&sparse));
    let rows = result["entries"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["path"], folder.to_str().unwrap());
    assert_eq!(rows[0]["size"], bytes(&payload));

    let shallow = report(root, &["--all"]);
    assert!(shallow["entries"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["path"] != payload.to_str().unwrap()));
    let nested = report(root, &["--all", "--depth", "2"]);
    assert_eq!(nested["entries"].as_array().unwrap().len(), 3);
}

#[test]
fn cancellation_returns_a_marked_partial_result() {
    let fixture = Fixture::new();
    fs::write(fixture.0.join("payload"), b"data").unwrap();
    let scanner = DiskScanner::new(ScanConfig::default());
    let cancelled = AtomicBool::new(true);
    let result = scanner
        .scan_with(fixture.0.clone(), &cancelled, |_, _| unreachable!())
        .unwrap();
    assert!(result.cancelled);
    assert_eq!(result.total_files, 0);
}

#[test]
fn artifact_sweep_returns_outermost_matches_and_sizes_only_their_contents() {
    let fixture = Fixture::new();
    let root = &fixture.0;
    let artifacts = [
        "projects/client/node_modules",
        "projects/service/__pycache__",
        "projects/service/.ruff_cache",
        "projects/rust/deeper/target",
        "projects/other/targets",
        "go/pkg/mod",
        "projects/go-app/vendor",
        "Library/Developer/Xcode/DerivedData",
        "Library/Caches/go-build",
        ".cargo/managed-build-cache",
        ".cargo/tauri-build-cache",
    ];
    let mut expected_total = 0;
    for artifact in artifacts {
        let path = root.join(artifact);
        fs::create_dir_all(&path).unwrap();
        let payload = path.join("payload");
        fs::write(&payload, vec![17; 4096]).unwrap();
        expected_total += allocated_size(&fs::metadata(payload).unwrap());
    }
    fs::write(
        root.join("projects/go-app/go.mod"),
        "module example.com/test\n",
    )
    .unwrap();
    fs::create_dir_all(root.join("projects/unrelated/vendor")).unwrap();
    fs::create_dir_all(root.join("projects/unrelated/managed-build-cache")).unwrap();
    fs::write(
        root.join("projects/unrelated/managed-build-cache/payload"),
        vec![42; 8192],
    )
    .unwrap();
    fs::write(
        root.join("projects/unrelated/vendor/payload"),
        vec![42; 8192],
    )
    .unwrap();
    fs::write(root.join("projects/service/target"), vec![42; 8192]).unwrap();
    symlink(root, root.join("projects/service/loop")).unwrap();
    symlink(root.join("projects/unrelated"), root.join("node_modules")).unwrap();

    let nested = root.join("projects/client/node_modules/pkg/node_modules");
    fs::create_dir_all(&nested).unwrap();
    let original = nested.join("original");
    fs::write(&original, vec![13; 8192]).unwrap();
    fs::hard_link(&original, root.join("projects/rust/deeper/target/link")).unwrap();
    fs::hard_link(&original, root.join("outside-link")).unwrap();
    let shared_bytes = allocated_size(&fs::metadata(&original).unwrap());
    expected_total += shared_bytes;

    let result = report(root, &["--artifacts", "--all"]);
    assert_eq!(result["errors"], 0);
    assert_eq!(result["total_size"], expected_total);
    assert_eq!(result["total_files"], artifacts.len() + 1);
    let rows = result["entries"].as_array().unwrap();
    assert_eq!(rows.len(), artifacts.len());
    for artifact in artifacts {
        assert!(rows
            .iter()
            .any(|row| row["path"] == root.join(artifact).to_str().unwrap()));
    }
    assert_eq!(rows[0]["path"], root.join(artifacts[0]).to_str().unwrap());

    let selected = report(&root.join(artifacts[0]), &["--artifacts", "--all"]);
    assert_eq!(selected["entries"].as_array().unwrap().len(), 1);
    assert_eq!(selected["total_size"], rows[0]["size"]);
}

#[test]
fn hard_links_have_one_stable_owner_even_with_depth_and_row_limits() {
    let fixture = Fixture::new();
    let root = &fixture.0;
    let first = root.join("a/deep");
    let second = root.join("b");
    let ordinary = root.join("c");
    fs::create_dir(&second).unwrap();
    fs::create_dir_all(&first).unwrap();
    fs::create_dir(&ordinary).unwrap();

    let linked = second.join("linked");
    let ordinary = ordinary.join("payload");
    fs::write(&linked, vec![13; 128 * 1024]).unwrap();
    fs::hard_link(&linked, first.join("linked")).unwrap();
    fs::write(&ordinary, vec![7; 16 * 1024]).unwrap();
    let expected = |path| allocated_size(&fs::metadata(path).unwrap());

    for workers in [1, 4, 8] {
        let scanner = DiskScanner::new(ScanConfig {
            num_workers: workers,
            coverage_pct: None,
            max_depth: 1,
            max_children: Some(1),
            ..Default::default()
        });
        let result = scanner.scan(root.clone()).unwrap();
        assert_eq!(result.total_size, expected(&linked) + expected(&ordinary));
        assert_eq!(result.total_files, 2);
        let retained = &result.root.children[0];
        assert_eq!(retained.name, "a");
        assert_eq!(retained.size, expected(&linked));
        assert_eq!(retained.file_count, 1);
        assert!(retained.children.is_empty());
        let rest = &result.root.children[1];
        assert!(rest.is_aggregated);
        assert_eq!(rest.size, expected(&ordinary));
    }
    let full = report(root, &["--all", "--depth", "0"]);
    let linked_rows = full["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["path"].as_str().unwrap().ends_with("/linked"))
        .collect::<Vec<_>>();
    assert_eq!(linked_rows.len(), 1);
    assert_eq!(
        linked_rows[0]["path"],
        first.join("linked").to_str().unwrap()
    );
}

#[test]
fn complete_root_listing_and_bounded_nested_listing_preserve_totals() {
    let fixture = Fixture::new();
    let nested = fixture.0.join("nested");
    fs::create_dir(&nested).unwrap();
    for directory in [&fixture.0, &nested] {
        for index in 0..65 {
            fs::write(directory.join(format!("file-{index:02}")), vec![17; 4096]).unwrap();
        }
    }
    let source = fixture.0.join("large-link");
    fs::write(&source, vec![19; 64 * 1024]).unwrap();
    fs::hard_link(&source, nested.join("00-large-link")).unwrap();
    let scanner = DiskScanner::new(ScanConfig {
        coverage_pct: None,
        max_children: Some(3),
        retain_all_root_entries: true,
        ..Default::default()
    });
    let result = scanner.scan(fixture.0.clone()).unwrap();
    assert_eq!(result.root.children.len(), 67);
    assert_eq!(result.total_files, 131);
    let directory = &result.root.children[0];
    assert_eq!(directory.path, nested);
    assert_eq!(directory.children.len(), 4);
    assert_eq!(directory.children.last().unwrap().aggregated_count, 62);
    assert_eq!(
        directory
            .children
            .iter()
            .map(|child| child.size)
            .sum::<u64>(),
        directory.size
    );
    assert_eq!(
        result
            .root
            .children
            .iter()
            .map(|child| child.size)
            .sum::<u64>(),
        result.total_size
    );
}

#[test]
fn a_closed_stdout_pipe_exits_without_a_panic() {
    let fixture = Fixture::new();
    for index in 0..256 {
        File::create(fixture.0.join(format!("entry-{index:03}"))).unwrap();
    }
    for args in [&["scan", "--all"][..], &["scan", "--all", "--json"]] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_diy"))
            .args(args)
            .arg(&fixture.0)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        drop(child.stdout.take());
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[cfg(target_os = "macos")]
#[test]
fn matches_only_macos_user_library_cloud_provider_roots() {
    use disk_scanner::is_cloud_provider_root;
    for path in [
        "/Users/example/Library/Mobile Documents",
        "/Users/example/Library/CloudStorage",
        "/System/Volumes/Data/Users/example/Library/CloudStorage",
    ] {
        assert!(is_cloud_provider_root(Path::new(path)));
    }
    for path in [
        "/Users/example/Projects/Library/CloudStorage",
        "/Users/example/Library/CloudStorage/Acme",
        "/private/tmp/Library/Mobile Documents",
        "/System/Volumes/Data/Users/example/Library/Caches",
    ] {
        assert!(!is_cloud_provider_root(Path::new(path)));
    }
}

#[cfg(target_os = "macos")]
#[test]
fn apfs_metrics_separate_exclusive_blocks_and_clone_references() {
    let fixture = Fixture::new();
    let original = fixture.0.join("original");
    let clone = fixture.0.join("clone");
    let independent = fixture.0.join("independent");
    fs::write(&original, vec![17; 1024 * 1024]).unwrap();
    fs::write(&independent, vec![93; 256 * 1024]).unwrap();
    assert!(Command::new("/bin/cp")
        .arg("-c")
        .args([&original, &clone])
        .status()
        .unwrap()
        .success());
    let scanner = DiskScanner::new(ScanConfig {
        metric: SizeMetric::Unshared,
        ..Default::default()
    });
    let result = scanner.scan(fixture.0.clone());
    if matches!(&result, Err(error) if error.kind() == std::io::ErrorKind::Unsupported) {
        return;
    }
    let result = result.unwrap();
    assert_eq!(result.errors, 0);
    assert_eq!(
        result.total_size,
        allocated_size(&fs::metadata(&independent).unwrap())
    );
    let shared = report(&fixture.0, &["--shared"]);
    assert_eq!(shared["errors"], 0);
    assert_eq!(shared["metric"], "shared");
    let clone_blocks = allocated_size(&fs::metadata(original).unwrap())
        + allocated_size(&fs::metadata(clone).unwrap());
    assert!(clone_blocks > 0);
    assert_eq!(shared["total_size"], clone_blocks);
    assert_eq!(
        report(&fixture.0, &[])["total_size"],
        result.total_size + clone_blocks
    );
}
