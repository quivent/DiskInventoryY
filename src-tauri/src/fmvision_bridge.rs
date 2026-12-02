//! Private FMVision relay for the original macOS inventory workflow.

use super::inventory::{self, ActiveScan, ScanOptions};
use super::item_actions::{self, CleanupAction, PreparedCleanup};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::process::ExitCode;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const PROTOCOL: &str = "diskinventoryy.fmv/1";
const MAX_REQUEST_BYTES: usize = 8192;
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_EVENT_BYTES: usize = 48 * 1024;
const DATA_ROOT: &str = "/System/Volumes/Data";
const CLEANUP_CONFIRMATION_LIFETIME: Duration = Duration::from_secs(120);

#[derive(Deserialize)]
#[serde(untagged)]
enum Request {
    Command(Command),
    Grant(Grant),
    GrantVolume(GrantVolume),
    PrepareAction(PrepareAction),
    ConfirmAction(ConfirmAction),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Command {
    id: u64,
    command: String,
    #[serde(default)]
    args: Value,
}

// Only the native host may create this top-level frame after its folder picker.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Grant {
    id: u64,
    grant: PathArgs,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GrantVolume {
    id: u64,
    grant_volume: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CleanupArgs {
    action: CleanupAction,
    path: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PrepareAction {
    id: u64,
    prepare_action: CleanupArgs,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CleanupConfirmation {
    challenge_id: u64,
    confirmed: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ConfirmAction {
    id: u64,
    confirm_action: CleanupConfirmation,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PathArgs {
    path: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ListArgs {
    path: String,
    include_cloud: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ScanArgs {
    path: String,
    unshared: bool,
    metric: Option<disk_scanner::SizeMetric>,
    include_cloud: bool,
    artifacts_only: bool,
    scan_id: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CancelArgs {
    scan_id: u32,
}

struct SelectedFolder {
    path: PathBuf,
    device: u64,
    inode: u64,
    startup_disk: bool,
}

impl SelectedFolder {
    fn new(selected: &str) -> Result<Self, String> {
        let path = absolute_path(selected)?;
        let path = path
            .canonicalize()
            .map_err(|_| "The selected directory is unavailable.")?;
        if path == Path::new("/") || path == Path::new(DATA_ROOT) {
            return Err("Choose a single folder for this FMVision inventory.".into());
        }
        Self::from_path(path, false)
    }

    fn startup_disk() -> Result<Self, String> {
        let path = disk_scanner::scan_root(Path::new("/"))
            .map_err(|_| "The startup disk is unavailable.")?;
        if !cfg!(target_os = "macos") || path != Path::new(DATA_ROOT) {
            return Err("The macOS Data volume is unavailable.".into());
        }
        Self::from_path(path, true)
    }

    fn from_path(path: PathBuf, startup_disk: bool) -> Result<Self, String> {
        let metadata = path
            .metadata()
            .map_err(|_| "The selected directory is unavailable.")?;
        if !metadata.is_dir() || path.to_str().is_none() {
            return Err("The selected directory is unavailable.".into());
        }
        Ok(Self {
            path,
            device: metadata.dev(),
            inode: metadata.ino(),
            startup_disk,
        })
    }

    fn resolve(&self, requested: &str, directories_only: bool) -> Result<PathBuf, String> {
        let path: &Path = if self.startup_disk && requested == "/" {
            &self.path
        } else {
            absolute_path(requested)?
        };
        if !path.starts_with(&self.path) {
            return Err("Choose this folder in the native picker first.".into());
        }
        let selected = self
            .path
            .symlink_metadata()
            .map_err(|_| "Choose the directory again.")?;
        if !selected.is_dir() || (selected.dev(), selected.ino()) != (self.device, self.inode) {
            return Err("The selected directory changed. Choose it again.".into());
        }
        let canonical = path
            .canonicalize()
            .map_err(|_| "The directory is unavailable.")?;
        if canonical != path {
            return Err("Choose this directory directly in the native picker.".into());
        }
        let metadata = canonical
            .metadata()
            .map_err(|_| "The directory is unavailable.")?;
        if !(metadata.is_dir() || !directories_only && metadata.is_file())
            || metadata.dev() != self.device
        {
            return Err("The directory is outside the selected volume.".into());
        }
        Ok(canonical)
    }
}

fn absolute_path(path: &str) -> Result<&Path, String> {
    let path = Path::new(path);
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return Err("An absolute directory path is required.".into());
    }
    Ok(path)
}

fn allowed_path(
    folder: Option<&SelectedFolder>,
    requested: &str,
    directories_only: bool,
) -> Result<PathBuf, String> {
    folder
        .ok_or("Choose a folder in the native picker first.")?
        .resolve(requested, directories_only)
}

fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| "The home folder is unavailable.".into())
}

struct Challenge {
    id: u64,
    expires_at: Instant,
    path: String,
    prepared: PreparedCleanup,
}

#[derive(Default)]
struct Selection {
    folder: Option<SelectedFolder>,
    challenge: Option<Challenge>,
}

impl Selection {
    fn grant(&mut self, selected: SelectedFolder, display_path: &Path) -> Result<Value, String> {
        let result = pack(display_path)?;
        self.folder = Some(selected);
        self.challenge = None;
        Ok(result)
    }

    fn prepare(
        &mut self,
        id: u64,
        args: CleanupArgs,
        active: &ActiveScan,
        home: &Path,
    ) -> Result<Value, String> {
        self.challenge = None;
        active.when_idle("Stop the current scan before opening a cleanup confirmation.", || {
            let path = allowed_path(self.folder.as_ref(), &args.path, true)?;
                let prepared = args.action.prepare(&path, home)?;
            let prompt = prepared.prompt();
            let result = json!({ "challengeId": id, "title": prompt.title, "message": prompt.message, "confirmLabel": prompt.confirm_label });
            self.challenge = Some(Challenge { id, expires_at: Instant::now() + CLEANUP_CONFIRMATION_LIFETIME, path: args.path, prepared });
            Ok(result)
        })
    }

    fn confirm(
        &mut self,
        confirmation: CleanupConfirmation,
        active: &ActiveScan,
        home: &Path,
    ) -> Result<Value, String> {
        let Some(challenge) = self
            .challenge
            .as_ref()
            .filter(|challenge| challenge.id == confirmation.challenge_id)
        else {
            return Err("This cleanup confirmation is no longer available.".into());
        };
        let expired = Instant::now() >= challenge.expires_at;
        let challenge = self
            .challenge
            .take()
            .ok_or("This cleanup confirmation is no longer available.")?;
        if expired {
            return Err("This cleanup confirmation has expired.".into());
        }
        if !confirmation.confirmed {
            return Ok(Value::Bool(false));
        }
        allowed_path(self.folder.as_ref(), &challenge.path, true)?;
        pack(challenge.prepared.finish(active, home)?)
    }
}

fn parse<T: DeserializeOwned>(args: Value) -> Result<T, String> {
    serde_json::from_value(args).map_err(|_| "Invalid DiskInventoryY arguments.".into())
}

fn pack(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|_| "Could not encode inventory data.".into())
}

fn dispatch(
    command: &str,
    args: Value,
    folder: Option<&SelectedFolder>,
    active: &ActiveScan,
) -> Result<Value, String> {
    match command {
        "get_disk_info" => {
            let args: PathArgs = parse(args)?;
            if args.path != "/" {
                allowed_path(folder, &args.path, true)?;
            }
            pack(
                super::capacity::get_disk_info(&args.path)
                    .map_err(|_| "Could not read volume capacity.")?,
            )
        }
        "list_dir" => {
            let args: ListArgs = parse(args)?;
            let path = allowed_path(folder, &args.path, true)?;
            pack(
                inventory::list_dir(&path, args.include_cloud)
                    .map_err(|_| "Could not list the selected directory.")?,
            )
        }
        "cancel_scan" => {
            let args: CancelArgs = parse(args)?;
            pack(active.cancel(args.scan_id))
        }
        "reveal_in_finder" | "copy_path" => {
            let args: PathArgs = parse(args)?;
            let selection = allowed_path(folder, &args.path, false)?;
            if command == "reveal_in_finder" {
                item_actions::reveal_in_finder(&selection)?;
            } else {
                item_actions::copy_path(&args.path)?;
            }
            Ok(Value::Null)
        }
        "open_disk_access" if args.as_object().is_some_and(serde_json::Map::is_empty) => {
            item_actions::open_disk_access()?;
            Ok(Value::Null)
        }
        "can_trash_artifact" | "can_delete_chrome_clones" => {
            let args: PathArgs = parse(args)?;
            let action = if command == "can_trash_artifact" {
                CleanupAction::TrashArtifact
            } else {
                CleanupAction::DeleteChromeClones
            };
            let eligible = allowed_path(folder, &args.path, true)
                .and_then(|path| action.validate(&path, &home()?))
                .is_ok();
            Ok(Value::Bool(eligible))
        }
        _ => Err("This DiskInventoryY command is unavailable in the FMVision tab.".into()),
    }
}

fn write_frame(output: &Mutex<impl Write>, bytes: &[u8]) -> io::Result<()> {
    let mut output = output.lock().unwrap_or_else(|error| error.into_inner());
    output.write_all(bytes)?;
    output.write_all(b"\n")?;
    output.flush()
}

fn reply(output: &Mutex<impl Write>, id: u64, result: Result<Value, String>) -> io::Result<()> {
    let body = match result {
        Ok(result) => json!({ "id": id, "result": result }),
        Err(error) => json!({ "id": id, "error": error }),
    };
    let mut bytes = serde_json::to_vec(&body)?;
    if bytes.len() >= MAX_RESPONSE_BYTES {
        bytes = serde_json::to_vec(
            &json!({ "id": id, "error": "Use a smaller directory for this inventory." }),
        )?;
    }
    write_frame(output, &bytes)
}

fn event(output: &Mutex<impl Write>, name: &str, payload: Value) -> io::Result<()> {
    let bytes = serde_json::to_vec(&json!({ "event": name, "payload": payload }))?;
    if bytes.len() < MAX_EVENT_BYTES {
        write_frame(output, &bytes)?;
    }
    Ok(())
}

fn read_frame(input: &mut impl BufRead, buffer: &mut Vec<u8>) -> io::Result<Option<Request>> {
    buffer.clear();
    let size = input
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_until(b'\n', buffer)?;
    if size == 0 {
        return Ok(None);
    }
    if size > MAX_REQUEST_BYTES || buffer.last() != Some(&b'\n') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid FMVision frame size.",
        ));
    }
    serde_json::from_slice(buffer)
        .map(Some)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Invalid FMVision request."))
}

fn serve(mut input: impl BufRead, output: impl Write + Send) -> io::Result<()> {
    let output = Mutex::new(output);
    let active = ActiveScan::default();
    write_frame(
        &output,
        &serde_json::to_vec(&json!({ "ready": true, "protocol": PROTOCOL }))?,
    )?;
    std::thread::scope(|worker| {
        let result = (|| {
            let mut selection = Selection::default();
            let mut buffer = Vec::new();
            while let Some(request) = read_frame(&mut input, &mut buffer)? {
                match request {
                    Request::Grant(Grant { id, grant }) => {
                        let result = active.when_idle(
                            "Stop the current scan before choosing another folder.",
                            || {
                                let selected = SelectedFolder::new(&grant.path)?;
                                let path = selected.path.clone();
                                selection.grant(selected, &path)
                            },
                        );
                        reply(&output, id, result)?;
                    }
                    Request::GrantVolume(GrantVolume { id, grant_volume }) => {
                        let result = if grant_volume {
                            active.when_idle(
                                "Stop the current scan before browsing the startup disk.",
                                || selection.grant(SelectedFolder::startup_disk()?, Path::new("/")),
                            )
                        } else {
                            Ok(Value::Null)
                        };
                        reply(&output, id, result)?;
                    }
                    Request::PrepareAction(PrepareAction { id, prepare_action }) => {
                        reply(
                            &output,
                            id,
                            home().and_then(|home| {
                                selection.prepare(id, prepare_action, &active, &home)
                            }),
                        )?;
                    }
                    Request::ConfirmAction(ConfirmAction { id, confirm_action }) => {
                        reply(
                            &output,
                            id,
                            home()
                                .and_then(|home| selection.confirm(confirm_action, &active, &home)),
                        )?;
                    }
                    Request::Command(Command { id, command, args })
                        if command == "scan_streaming" =>
                    {
                        let prepare = (|| {
                            let args: ScanArgs = parse(args)?;
                            let path = allowed_path(selection.folder.as_ref(), &args.path, true)?;
                            let scan = active.begin(args.scan_id)?;
                            Ok::<_, String>((args, path, scan))
                        })();
                        match prepare {
                            Ok((args, path, scan)) => {
                                let output = &output;
                                let active = &active;
                                worker.spawn(move || {
                                    let options = ScanOptions {
                                        metric: args.metric.unwrap_or_else(|| {
                                            disk_scanner::SizeMetric::from_legacy_unshared(
                                                args.unshared,
                                            )
                                        }),
                                        include_cloud: args.include_cloud,
                                        artifacts_only: args.artifacts_only,
                                    };
                                    let result = inventory::scan_streaming(
                                        path,
                                        options,
                                        scan,
                                        |name, payload| {
                                            if event(output, name, payload).is_err() {
                                                active.cancel(args.scan_id);
                                            }
                                        },
                                    )
                                    .map_err(|_| {
                                        "The selected directory could not be scanned.".to_string()
                                    })
                                    .and_then(pack);
                                    let _ = reply(output, id, result);
                                });
                            }
                            Err(error) => reply(&output, id, Err(error))?,
                        }
                    }
                    Request::Command(Command { id, command, args }) => {
                        reply(
                            &output,
                            id,
                            dispatch(&command, args, selection.folder.as_ref(), &active),
                        )?;
                    }
                }
            }
            Ok(())
        })();
        active.cancel_current();
        result
    })
}

pub fn run() -> ExitCode {
    if let Err(error) = serve(io::stdin().lock(), io::stdout()) {
        eprintln!("[DiskInventoryY] FMVision bridge stopped: {error}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unselected_paths_and_mutation_commands() {
        let active = ActiveScan::default();
        assert!(dispatch("get_disk_info", json!({ "path": "/Users" }), None, &active).is_err());
        assert!(dispatch(
            "get_disk_info",
            json!({ "path": "/", "other": true }),
            None,
            &active
        )
        .is_err());
        assert!(dispatch(
            "list_dir",
            json!({ "path": "/Users", "includeCloud": false }),
            None,
            &active
        )
        .is_err());
        for command in ["grant", "open_disk_access", "trash_artifact"] {
            assert!(dispatch(command, json!({ "path": "/" }), None, &active).is_err());
        }
        assert!(SelectedFolder::new("/").is_err());
    }

    #[test]
    fn emits_identified_error_and_checks_frame_boundaries() {
        let frames = b"{\"id\":1,\"command\":\"list_dir\",\"args\":{\"path\":\"/\",\"includeCloud\":false}}\n";
        let mut output = Vec::new();
        serve(&frames[..], &mut output).unwrap();
        let output: Vec<Value> = output
            .lines()
            .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
            .collect();
        assert_eq!(output[0], json!({ "ready": true, "protocol": PROTOCOL }));
        assert_eq!(output[1]["id"], 1);
        assert!(output[1]["error"].is_string());
        assert!(serve(&b"{}"[..], Vec::new()).is_err());
        assert!(serve(&vec![b' '; MAX_REQUEST_BYTES + 1][..], Vec::new()).is_err());
        let mixed = b"{\"id\":1,\"command\":\"list_dir\",\"grant\":{\"path\":\"/tmp\"}}\n";
        assert!(serve(&mixed[..], Vec::new()).is_err());
    }

    #[test]
    fn a_cleanup_confirmation_is_timed_scoped_and_consumed() {
        let fixture = std::env::temp_dir().canonicalize().unwrap().join(format!(
            "diy-cleanup-challenge-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::create_dir(&fixture).unwrap();
        let item = fixture.join("node_modules");
        std::fs::create_dir(&item).unwrap();
        let selected = SelectedFolder::new(fixture.to_str().unwrap()).unwrap();
        let active = ActiveScan::default();
        let action = || CleanupArgs {
            action: CleanupAction::TrashArtifact,
            path: item.to_str().unwrap().to_owned(),
        };
        let confirmation = |challenge_id, confirmed| CleanupConfirmation {
            challenge_id,
            confirmed,
        };
        let mut selection = Selection::default();
        assert!(selection.prepare(7, action(), &active, &fixture).is_err());
        selection.grant(selected, &fixture).unwrap();
        let prompt = selection.prepare(7, action(), &active, &fixture).unwrap();
        assert_eq!(
            prompt,
            json!({
                "challengeId": 7,
                "title": "Move “node_modules” to Trash?",
                "message": format!("{}\n\nYou can restore this folder from the Trash.", item.display()),
                "confirmLabel": "Move to Trash",
            })
        );
        assert!(selection
            .confirm(confirmation(8, true), &active, &fixture)
            .is_err());
        assert_eq!(
            selection
                .confirm(confirmation(7, false), &active, &fixture)
                .unwrap(),
            Value::Bool(false)
        );
        assert!(selection
            .confirm(confirmation(7, true), &active, &fixture)
            .is_err());
        selection.prepare(9, action(), &active, &fixture).unwrap();
        selection.challenge.as_mut().unwrap().expires_at = Instant::now();
        assert!(selection
            .confirm(confirmation(9, true), &active, &fixture)
            .is_err());
        selection.prepare(10, action(), &active, &fixture).unwrap();
        let selected = SelectedFolder::new(fixture.to_str().unwrap()).unwrap();
        selection.grant(selected, &fixture).unwrap();
        assert!(selection
            .confirm(confirmation(10, true), &active, &fixture)
            .is_err());
        assert!(item.is_dir());
        std::fs::remove_dir(&item).unwrap();
        std::fs::remove_dir(&fixture).unwrap();
    }
}
