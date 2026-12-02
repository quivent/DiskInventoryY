use disk_scanner::is_artifact_dir;
use std::fs::{self, Metadata};
use std::io::Write;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub(crate) fn reveal_in_finder(path: &Path) -> Result<(), String> {
    if !path.is_absolute() || !path.exists() {
        return Err("The selected item is unavailable".into());
    }
    let status = Command::new("/usr/bin/open")
        .arg("-R")
        .arg(path)
        .status()
        .map_err(|error| error.to_string())?;
    status
        .success()
        .then_some(())
        .ok_or_else(|| "Finder could not reveal the selected item".into())
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CleanupAction {
    TrashArtifact,
    DeleteChromeClones,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CleanupPrompt {
    pub title: String,
    pub message: String,
    pub confirm_label: &'static str,
}

pub(crate) struct PreparedCleanup {
    action: CleanupAction,
    path: PathBuf,
    device: u64,
    inode: u64,
}

impl CleanupAction {
    pub(crate) fn validate(self, path: &Path, home: &Path) -> Result<(PathBuf, Metadata), String> {
        match self {
            Self::TrashArtifact => user_artifact(path, home),
            Self::DeleteChromeClones => chrome_clone_folder(path),
        }
    }

    pub(crate) fn prepare(self, path: &Path, home: &Path) -> Result<PreparedCleanup, String> {
        let (path, before) = self.validate(path, home)?;
        if matches!(self, Self::DeleteChromeClones) {
            require_chrome_closed()?;
        }
        Ok(PreparedCleanup {
            action: self,
            path,
            device: before.dev(),
            inode: before.ino(),
        })
    }
}

impl PreparedCleanup {
    pub(crate) fn prompt(&self) -> CleanupPrompt {
        match self.action {
            CleanupAction::TrashArtifact => {
                let name = self.path.file_name().unwrap_or(self.path.as_os_str()).to_string_lossy();
                CleanupPrompt {
                    title: format!("Move “{name}” to Trash?"),
                    message: format!("{}\n\nYou can restore this folder from the Trash.", self.path.display()),
                    confirm_label: "Move to Trash",
                }
            }
            CleanupAction::DeleteChromeClones => CleanupPrompt {
                title: "Permanently delete Chrome clones?".into(),
                message: format!("{}\n\nThis permanently deletes the temporary Chrome app copies and skips the Trash.", self.path.display()),
                confirm_label: "Delete Permanently",
            },
        }
    }

    pub(crate) fn finish(
        self,
        active: &crate::inventory::ActiveScan,
        home: &Path,
    ) -> Result<bool, String> {
        let (busy, changed) = match self.action {
            CleanupAction::TrashArtifact => (
                "Stop the current scan before moving artifacts to Trash",
                "The folder changed. Rescan before moving it to Trash.",
            ),
            CleanupAction::DeleteChromeClones => (
                "Stop the current scan before deleting Chrome clones",
                "The folder changed. Rescan before deleting it.",
            ),
        };
        active.when_idle(busy, || {
            let (path, after) = self.action.validate(&self.path, home)?;
            if (self.device, self.inode) != (after.dev(), after.ino()) {
                return Err(changed.into());
            }
            match self.action {
                CleanupAction::TrashArtifact => move_to_trash(&path)?,
                CleanupAction::DeleteChromeClones => {
                    require_chrome_closed()?;
                    fs::remove_dir_all(path).map_err(|error| error.to_string())?;
                }
            }
            Ok(true)
        })
    }
}

pub(crate) fn open_disk_access() -> Result<(), String> {
    Command::new("/usr/bin/open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")
        .status()
        .map_err(|error| error.to_string())?
        .success()
        .then_some(())
        .ok_or_else(|| "Could not open Full Disk Access in System Settings".into())
}

pub(crate) fn copy_path(path: &str) -> Result<(), String> {
    let mut process = Command::new("/usr/bin/pbcopy")
        .env("LC_CTYPE", "UTF-8")
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|error| error.to_string())?;
    let write = process
        .stdin
        .take()
        .expect("piped stdin")
        .write_all(path.as_bytes());
    let status = process.wait().map_err(|error| error.to_string())?;
    write.map_err(|error| error.to_string())?;
    status
        .success()
        .then_some(())
        .ok_or_else(|| "Could not copy the path".into())
}

pub(crate) fn user_artifact(path: &Path, home: &Path) -> Result<(PathBuf, Metadata), String> {
    let path = match path.strip_prefix("/System/Volumes/Data") {
        Ok(relative) => Path::new("/").join(relative),
        Err(_) => path.to_path_buf(),
    };
    let home = home.canonicalize().map_err(|error| error.to_string())?;
    let allowed = path
        .strip_prefix(&home)
        .ok()
        .filter(|relative| !relative.as_os_str().is_empty())
        .is_some_and(|relative| {
            let relative = relative.to_string_lossy().to_ascii_lowercase();
            let relative = Path::new(&relative);
            !relative.starts_with(".trash")
                && !relative.starts_with("library/cloudstorage")
                && !relative.starts_with("library/mobile documents")
                && !relative.starts_with(".cargo/managed-build-cache")
                && !relative.starts_with(".cargo/tauri-build-cache")
                && relative.components().all(|component| {
                    let part = component.as_os_str().to_string_lossy();
                    part != ".git" && !part.ends_with(".app")
                })
        });
    if !allowed || !is_artifact_dir(&path) {
        return Err(
            "Only recognized local artifact folders in your home folder can be moved to Trash here"
                .into(),
        );
    }
    let canonical = path.canonicalize().map_err(|error| error.to_string())?;
    if canonical != path {
        return Err("The artifact path contains a symbolic link or alias".into());
    }
    let metadata = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
    let home_metadata = fs::metadata(home).map_err(|error| error.to_string())?;
    if !metadata.is_dir()
        || metadata.dev() != home_metadata.dev()
        || metadata.uid() != home_metadata.uid()
    {
        return Err("The folder must be owned by you and on your home volume".into());
    }
    Ok((path, metadata))
}

#[cfg(target_os = "macos")]
pub(crate) fn chrome_clone_folder(path: &Path) -> Result<(PathBuf, Metadata), String> {
    if path.file_name().and_then(|name| name.to_str()) != Some("com.google.Chrome.code_sign_clone")
    {
        return Err("Only your Chrome code-signing clone folder can be deleted here".into());
    }
    let output = Command::new("/usr/bin/getconf")
        .arg("DARWIN_USER_DIR")
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err("Could not locate the macOS user directory".into());
    }
    let user_dir = std::str::from_utf8(&output.stdout).map_err(|error| error.to_string())?;
    let user_dir = Path::new(user_dir.trim())
        .canonicalize()
        .map_err(|error| error.to_string())?;
    validate_chrome_clone_folder(path, &user_dir)
}

#[cfg(target_os = "macos")]
fn validate_chrome_clone_folder(
    path: &Path,
    user_dir: &Path,
) -> Result<(PathBuf, Metadata), String> {
    let bucket = user_dir
        .parent()
        .ok_or("Could not locate the macOS user directory")?;
    let expected = bucket.join("X/com.google.Chrome.code_sign_clone");
    let path = path
        .strip_prefix("/System/Volumes/Data")
        .map(|relative| Path::new("/").join(relative))
        .unwrap_or_else(|_| path.to_path_buf());
    let path = match path.strip_prefix("/var") {
        Ok(relative) => Path::new("/private/var").join(relative),
        Err(_) => path,
    };
    if path != expected || path.canonicalize().map_err(|error| error.to_string())? != expected {
        return Err("Only your Chrome code-signing clone folder can be deleted here".into());
    }
    let metadata = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
    let user_metadata = fs::metadata(user_dir).map_err(|error| error.to_string())?;
    if !metadata.is_dir()
        || metadata.uid() != user_metadata.uid()
        || metadata.dev() != user_metadata.dev()
    {
        return Err("The Chrome clone folder must be owned by you and on your local volume".into());
    }
    Ok((path, metadata))
}

#[cfg(target_os = "macos")]
pub(crate) fn require_chrome_closed() -> Result<(), String> {
    let status = Command::new("/usr/bin/pgrep")
        .args(["-f", r"/Google Chrome\.app(\.bundle)?/Contents/"])
        .stdout(Stdio::null())
        .status()
        .map_err(|error| error.to_string())?;
    match status.code() {
        Some(0) => Err("Quit all Google Chrome instances before deleting the clones.".into()),
        Some(1) => Ok(()),
        _ => Err("Could not verify that Google Chrome has quit.".into()),
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn chrome_clone_folder(_path: &Path) -> Result<(PathBuf, Metadata), String> {
    Err("Chrome clone cleanup is available on macOS".into())
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn require_chrome_closed() -> Result<(), String> {
    Err("Chrome clone cleanup is available on macOS".into())
}

#[cfg(target_os = "macos")]
pub(crate) fn move_to_trash(path: &Path) -> Result<(), String> {
    use objc2::rc::autoreleasepool;
    use objc2_foundation::{NSFileManager, NSString, NSURL};

    let path = path
        .to_str()
        .ok_or("The path cannot be represented as text")?;
    autoreleasepool(|_| {
        let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(path), true);
        NSFileManager::defaultManager()
            .trashItemAtURL_resultingItemURL_error(&url, None)
            .map_err(|error| error.localizedDescription().to_string())
    })
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn move_to_trash(_path: &Path) -> Result<(), String> {
    Err("Moving items to Trash is available on macOS".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chrome_cleanup_prompt_keeps_its_permanent_delete_copy() {
        let path =
            PathBuf::from("/private/var/folders/fixture/X/com.google.Chrome.code_sign_clone");
        let prompt = PreparedCleanup {
            action: CleanupAction::DeleteChromeClones,
            path: path.clone(),
            device: 0,
            inode: 0,
        }
        .prompt();
        assert_eq!(prompt.title, "Permanently delete Chrome clones?");
        assert_eq!(prompt.confirm_label, "Delete Permanently");
        assert_eq!(prompt.message, format!("{}\n\nThis permanently deletes the temporary Chrome app copies and skips the Trash.", path.display()));
    }
    use std::os::unix::fs::symlink;

    #[cfg(target_os = "macos")]
    #[test]
    fn hard_delete_selects_only_this_users_real_chrome_clone_folder() {
        let bucket = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("diy-chrome-clone-{}", std::process::id()));
        let user_dir = bucket.join("0");
        let clone = bucket.join("X/com.google.Chrome.code_sign_clone");
        let child = clone.join("code_sign_clone.ABC123");
        fs::create_dir_all(&user_dir).unwrap();
        fs::create_dir_all(&child).unwrap();
        assert_eq!(
            validate_chrome_clone_folder(&clone, &user_dir).unwrap().0,
            clone
        );
        for denied in [&bucket, &user_dir, &child] {
            assert!(validate_chrome_clone_folder(denied, &user_dir).is_err());
        }
        fs::remove_dir_all(&clone).unwrap();
        symlink(&user_dir, &clone).unwrap();
        assert!(validate_chrome_clone_folder(&clone, &user_dir).is_err());
        fs::remove_dir_all(bucket).unwrap();
    }

    #[test]
    fn trash_validation_accepts_only_local_artifacts_and_rejects_symlinks() {
        let home = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("diy-trash-validation-{}", std::process::id()));
        fs::create_dir(&home).unwrap();
        let real = home.join("work/node_modules");
        fs::create_dir_all(&real).unwrap();
        fs::create_dir_all(home.join("ordinary/src")).unwrap();
        fs::create_dir_all(home.join(".Trash/target")).unwrap();
        fs::create_dir_all(home.join("Library/CloudStorage/provider/target")).unwrap();
        fs::create_dir_all(home.join("Test.app/target")).unwrap();
        fs::create_dir_all(home.join(".cargo/managed-build-cache/work/target")).unwrap();
        fs::create_dir_all(home.join(".cargo/tauri-build-cache")).unwrap();
        symlink(home.join("work"), home.join("alias")).unwrap();

        assert_eq!(user_artifact(&real, &home).unwrap().0, real);
        for relative in [
            "ordinary/src",
            ".Trash/target",
            "Library/CloudStorage/provider/target",
            "Test.app/target",
            ".cargo/managed-build-cache",
            ".cargo/managed-build-cache/work/target",
            ".cargo/tauri-build-cache",
            "alias/node_modules",
            "work/../work/node_modules",
            "../target",
        ] {
            assert!(
                user_artifact(&home.join(relative), &home).is_err(),
                "{relative}"
            );
        }
        fs::remove_dir_all(home).unwrap();
    }
}
