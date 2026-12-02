#[path = "../../src/capacity.rs"]
mod capacity;
#[path = "../../src/fmvision_bridge.rs"]
mod fmvision_bridge;
#[path = "../../src/inventory.rs"]
mod inventory;
#[path = "../../src/item_actions.rs"]
mod item_actions;
#[path = "../../src/types.rs"]
pub mod types;

fn main() -> std::process::ExitCode {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--fmvision-bridge"))
        || args.next().is_some()
    {
        return std::process::ExitCode::FAILURE;
    }
    fmvision_bridge::run()
}
