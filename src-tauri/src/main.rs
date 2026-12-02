// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() -> std::process::ExitCode {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() == Some(std::ffi::OsStr::new("--fmvision-bridge")) {
        if args.next().is_some() {
            return std::process::ExitCode::FAILURE;
        }
        return disk_inventory_y_lib::run_fmvision_bridge();
    }
    disk_inventory_y_lib::run();
    std::process::ExitCode::SUCCESS
}
