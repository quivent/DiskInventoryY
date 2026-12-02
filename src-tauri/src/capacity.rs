use std::path::Path;

pub(crate) fn get_disk_info(path: &str) -> Result<(u64, u64, u64), String> {
    let path = disk_scanner::scan_root(Path::new(path)).map_err(|error| error.to_string())?;
    let info = disk_scanner::get_disk_info(&path).ok_or("Could not read volume capacity")?;
    Ok((info.total_capacity, info.used, info.available))
}
