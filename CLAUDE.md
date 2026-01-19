# DiskInventoryY - AI Collaboration Guidelines

## Project Overview

DiskInventoryY is a high-performance disk space analyzer for macOS. The defining characteristic is speed achieved through intelligent prioritization rather than exhaustive scanning.

**Technology Stack:** Rust + Tauri 2.0 (chosen for maximum performance)

## Core Performance Technology

This project uses the custom `getattrlistbulk` Rust crate (at `~/crates/getattrlistbulk-rs`) which wraps the macOS `getattrlistbulk()` system call. This reduces syscalls from O(n) to O(n/batch_size):

```
Traditional: opendir() → readdir() × N → stat() × N → closedir()  (~20,000 syscalls for 10K files)
Our approach: open() → getattrlistbulk() × ceil(N/batch) → close()  (~12 syscalls for 10K files)
```

## Development Priorities

1. **Performance is non-negotiable** - Every code path must be evaluated for speed. If choosing between elegant and fast, choose fast.

2. **Show results immediately** - Users should see meaningful data within 2 seconds. Streaming results over batched results always.

3. **Native macOS** - This is a platform-specific tool. Use macOS APIs directly (getattrlistbulk) rather than cross-platform abstractions.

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
- Cache invalidation based on directory modification timestamps

## When Implementing Features

1. Ask: "Does this make scanning faster or results more useful?"
2. Benchmark before and after any change to hot paths
3. Test with large directories (100,000+ files)
4. Verify UI remains responsive during operations

## File Structure

```
DiskInventoryY/
├── src-tauri/
│   ├── Cargo.toml
│   └── src/
│       ├── main.rs           # Tauri application entry
│       ├── lib.rs            # Library exports
│       ├── scanner.rs        # Core scanning engine (uses getattrlistbulk)
│       ├── priority.rs       # Priority heuristics for smart scanning
│       ├── types.rs          # Core data structures
│       └── cache.rs          # Size caching system
├── src/
│   ├── index.html
│   ├── main.ts               # Frontend entry
│   └── styles.css
├── tests/
│   ├── integration_tests.rs
│   └── performance_tests.rs
└── Documentation/
    └── *.md
```

## Common Tasks

### Adding a new priority heuristic
Modify `src-tauri/src/priority.rs`. Add pattern matching rule and assign priority weight. Run benchmark suite to verify no regression.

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

- Use `DISK_INVENTORY_DEBUG=1` environment variable for verbose logging
- Cache stored in `~/Library/Caches/DiskInventoryY/`
- Use `cargo flamegraph` for CPU profiling

## Build Commands

```bash
# Development build
cd src-tauri && cargo build

# Release build
cd src-tauri && cargo build --release

# Run tests
cd src-tauri && cargo test

# Run the app in development
cargo tauri dev

# Build distributable
cargo tauri build
```

## Key Dependencies

- `getattrlistbulk` - Custom crate for bulk macOS metadata (path dependency)
- `tauri` - Native app framework
- `serde` - Serialization for Tauri IPC
- `tokio` - Async runtime for non-blocking scanning
