use disk_scanner::is_artifact_dir;
use std::fs::{self, Metadata};
use std::io::Write;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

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
    use std::os::unix::fs::symlink;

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
        symlink(home.join("work"), home.join("alias")).unwrap();

        assert_eq!(user_artifact(&real, &home).unwrap().0, real);
        for relative in [
            "ordinary/src",
            ".Trash/target",
            "Library/CloudStorage/provider/target",
            "Test.app/target",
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
