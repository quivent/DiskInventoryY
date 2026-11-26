# DiskInventoryY - AI Collaboration Guidelines

## Project Overview

DiskInventoryY is a high-performance disk space analyzer for macOS. The defining characteristic is speed achieved through intelligent prioritization rather than exhaustive scanning.

**Technology Stack:** Rust + Tauri 2.0 (chosen for maximum performance)

## Core Performance Technology

The desktop and CLI share the Rust scanner under `src-tauri/scanner`. Rayon work stealing limits the worker count while scans process different branches of the directory tree. Allocated mode uses file block counts. The APFS unshared mode additionally reads the file’s private-size attribute using `getattrlist`.

## Development Priorities

1. **Performance is non-negotiable** - Every code path must be evaluated for speed. If choosing between elegant and fast, choose fast.

2. **Show results immediately** - Users should see meaningful data within 2 seconds. Streaming results over batched results always.

3. **Native macOS** - This is a platform-specific tool. Use macOS APIs directly when the measurement requires them.

4. **Minimal dependencies** - Fewer dependencies means faster builds and smaller binaries. Prefer standard library solutions.

## Code Style

- Rust for application code (src-tauri/)
- TypeScript for frontend (src/)
- Clear variable names over comments
- Small, focused functions
- Explicit error handling with Result types, no panics in library code
- Performance-critical sections documented with complexity analysis

## Architecture Constraints

- Scanner runs on background threads, UI updates via Tauri events
- No blocking file operations on main thread
- Memory usage must remain bounded regardless of filesystem size

## When Implementing Features

1. Ask: "Does this make scanning faster or results more useful?"
2. Benchmark before and after any change to hot paths
3. Test with large directories (100,000+ files)
4. Verify UI remains responsive during operations

## Repository layout

```
DiskInventoryY/
├── src-tauri/
│   ├── Cargo.toml
│   ├── scanner/src/scanner.rs # Shared traversal and filesystem accounting
│   ├── src/lib.rs             # Tauri commands and scan events
│   ├── src/cli.rs             # diy command line
│   └── tests/scanning.rs      # Filesystem and CLI regression tests
└── src/
    ├── index.html
    ├── main.ts               # Desktop view and canvas rendering
    └── styles.css
```

## Common Tasks

### Adding a new priority heuristic
Update directory ordering in `src-tauri/scanner/src/scanner.rs` and compare scan timings and results on the same directories.

### Optimizing scan speed
Profile with Instruments or `cargo flamegraph`, identify hotspots, focus on reducing syscall count and memory allocations in tight loops.

### Adding UI features
Ensure feature works with incomplete data (scan in progress). Handle Tauri events gracefully without UI flicker.

## Testing Requirements

- Unit tests for all business logic (`cargo test`)
- Performance tests for critical paths with defined thresholds
- Integration tests using real filesystem operations
- No mocking of filesystem for performance tests

## Debugging Tips

- Use `diy scan --json` to inspect scan totals and coverage counters.
- Use `cargo flamegraph` for CPU profiling

## Build Commands

```sh
npm ci
npm run build
cargo test --release --locked --manifest-path src-tauri/Cargo.toml
npm run tauri build -- --bundles app
```

## Key Dependencies

- `disk_scanner` - In-tree scanner shared by the desktop and CLI
- `tauri` - Native app framework
- `serde` - Serialization for Tauri IPC
- `tokio` - Async runtime for non-blocking scanning
