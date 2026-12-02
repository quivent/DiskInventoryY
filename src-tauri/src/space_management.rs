//! Read the existing user LaunchAgent's receipts and ask launchd to run its normal policy.
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs::File;
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};
use std::path::Path;
use std::process::Command;
use std::time::{Duration, SystemTime};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Removal {
    path: String,
    allocated_estimate_bytes: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Receipt {
    at: String,
    free_before_bytes: Option<u64>,
    free_after_bytes: Option<u64>,
    low_threshold_bytes: Option<u64>,
    managed_cache_cap_bytes: Option<u64>,
    managed_cache_estimate_bytes: Option<u64>,
    #[serde(default)]
    removed: Vec<Removal>,
    #[serde(default)]
    retained_scopes: Vec<String>,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    interval_seconds: Option<u64>,
    latest: Option<Receipt>,
    last_cleanup: Option<Receipt>,
    preview_available: bool,
    samples: Vec<CapacitySample>,
    swap_file_bytes: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CapacitySample {
    at: String,
    free_bytes: u64,
}

fn label(home: &Path) -> Result<String, String> {
    let uid = home.metadata().map_err(|e| e.to_string())?.uid();
    Ok(format!("gui/{uid}/local.disk-watch"))
}

fn registered_interval(home: &Path) -> Result<Option<u64>, String> {
    let out = Command::new("/bin/launchctl")
        .args(["print", &label(home)?])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Ok(None);
    }
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|line| {
            line.trim()
                .strip_prefix("run interval = ")?
                .split_whitespace()
                .next()?
                .parse()
                .ok()
        }))
}

fn recent(path: &Path) -> Result<Vec<Receipt>, String> {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.to_string()),
    };
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    let offset = len.saturating_sub(512 * 1024);
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.take(512 * 1024)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    let mut lines = bytes.split_inclusive(|&b| b == b'\n');
    if offset != 0 {
        lines.next();
    }
    Ok(lines
        .filter(|line| line.ends_with(b"\n"))
        .rev()
        .filter_map(|line| serde_json::from_slice(line).ok())
        .collect())
}

const WATCHER: &str = ".local/share/disk-watch/reclaim-build-space.py";
const PYTHON: &str = "/opt/homebrew/bin/python3";
const HISTORY_LIMIT: usize = 149; // One day plus time for delayed checks at ten-minute intervals.

fn swap_file_bytes() -> Option<u64> {
    let mut bytes = 0u64;
    for entry in std::fs::read_dir("/System/Volumes/VM").ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name();
        let is_swap = name
            .to_str()
            .and_then(|name| name.strip_prefix("swapfile"))
            .is_some_and(|suffix| !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()));
        if is_swap && entry.file_type().ok()?.is_file() {
            bytes = bytes.saturating_add(entry.metadata().ok()?.blocks().saturating_mul(512));
        }
    }
    Some(bytes)
}

pub(crate) fn status(home: &Path) -> Result<Status, String> {
    let log = home.join("Library/Logs/disk-watch/reclaim.jsonl");
    let mut entries = recent(&log)?;
    if entries.len() < HISTORY_LIMIT || !entries.iter().any(|entry| !entry.removed.is_empty()) {
        entries.extend(recent(&log.with_extension("jsonl.1"))?);
    }
    let samples = entries
        .iter()
        .filter_map(|entry| {
            Some(CapacitySample {
                at: entry.at.clone(),
                free_bytes: entry.free_after_bytes?,
            })
        })
        .take(HISTORY_LIMIT)
        .collect();
    let mut history = entries.into_iter();
    let latest = history.next();
    let last_cleanup = if latest.as_ref().is_some_and(|r| !r.removed.is_empty()) {
        None
    } else {
        history.find(|r| !r.removed.is_empty())
    };
    Ok(Status {
        interval_seconds: registered_interval(home)?,
        latest,
        last_cleanup,
        preview_available: home.join(WATCHER).is_file() && Path::new(PYTHON).is_file(),
        samples,
        swap_file_bytes: swap_file_bytes(),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preview {
    candidates: Vec<Removal>,
    retained_scopes: Vec<String>,
}

pub(crate) fn preview(home: &Path) -> Result<Preview, String> {
    let out = Command::new(PYTHON)
        .arg(home.join(WATCHER))
        .arg("--dry-run")
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err("The cleanup preview could not finish.".into());
    }
    if out.stdout.is_empty() {
        return Err("Another disk check is running. Try again when it finishes.".into());
    }
    let report: Receipt = serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;
    Ok(Preview {
        candidates: report.removed,
        retained_scopes: report.retained_scopes,
    })
}

pub(crate) fn start(home: &Path) -> Result<(), String> {
    let status = Command::new("/bin/launchctl")
        .args(["kickstart", &label(home)?])
        .status()
        .map_err(|e| e.to_string())?;
    status
        .success()
        .then_some(())
        .ok_or_else(|| "The registered disk watcher could not start.".into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecentWriter {
    path: String,
    process: String,
    allocated_bytes: u64,
    modified_seconds_ago: u64,
}

pub(crate) fn recent_writers(home: &Path) -> Result<Vec<RecentWriter>, String> {
    let uid = home.metadata().map_err(|error| error.to_string())?.uid();
    let out = Command::new("/usr/sbin/lsof")
        .args(["-nP", "-S", "3", "-F0pcfatn", "-u", &uid.to_string()])
        .output()
        .map_err(|error| error.to_string())?;
    if !out.status.success() && out.stdout.is_empty() {
        return Err("Could not inspect files open for writing.".into());
    }
    let now = SystemTime::now();
    let mut seen = HashSet::new();
    let mut process = String::new();
    let mut writable = false;
    let mut regular = false;
    let mut rows = Vec::new();
    for record in out.stdout.split(|byte| *byte == 0) {
        let Some((&field, value)) = record.strip_prefix(b"\n").unwrap_or(record).split_first()
        else {
            continue;
        };
        match field {
            b'p' => process.clear(),
            b'c' => process = String::from_utf8_lossy(value).into_owned(),
            b'f' => {
                writable = false;
                regular = false;
            }
            b'a' => writable = matches!(value, b"w" | b"u"),
            b't' => regular = value == b"REG",
            b'n' if writable && regular && value.starts_with(b"/") => {
                let path = Path::new(OsStr::from_bytes(value));
                let Some(path_text) = path.to_str() else {
                    continue;
                };
                if !seen.insert(path_text) {
                    continue;
                }
                let Ok(metadata) = path.metadata() else {
                    continue;
                };
                let bytes = metadata.blocks().saturating_mul(512);
                let Ok(modified) = metadata.modified() else {
                    continue;
                };
                let age = now.duration_since(modified).unwrap_or(Duration::ZERO);
                if bytes >= 16 * 1024 * 1024 && age <= Duration::from_secs(300) {
                    rows.push(RecentWriter {
                        path: path_text.into(),
                        process: process.clone(),
                        allocated_bytes: bytes,
                        modified_seconds_ago: age.as_secs(),
                    });
                }
            }
            _ => {}
        }
    }
    rows.sort_unstable_by(|a, b| {
        b.allocated_bytes
            .cmp(&a.allocated_bytes)
            .then_with(|| a.path.cmp(&b.path))
    });
    rows.truncate(20);
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newest_complete_receipts_survive_partial_write() {
        let path =
            std::env::temp_dir().join(format!("disk-atlas-management-{}", std::process::id()));
        std::fs::write(&path, b"{\"at\":\"older\",\"freeBeforeBytes\":70,\"freeAfterBytes\":90}\n{\"at\":\"new\",\"error\":\"OSError\"}\n{\"at\":\"pending").unwrap();
        let entries = recent(&path).unwrap();
        std::fs::remove_file(path).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].at, "new");
        assert_eq!(entries[1].free_after_bytes, Some(90));
    }
}
