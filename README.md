# DiskInventoryY

A blazingly fast disk space analyzer for macOS that shows you what's eating your storage in seconds, not minutes.

## What It Does

DiskInventoryY scans your disk intelligently, surfacing the biggest space consumers almost immediately. Instead of methodically crawling every file before showing anything, it prioritizes likely bloat locations and streams results in real-time.

## Performance

### Why It's Fast

The secret is using macOS's `getattrlistbulk()` syscall instead of the traditional approach:

| Approach | Syscall Pattern | Complexity | 10K Files |
|----------|-----------------|------------|-----------|
| **Traditional POSIX** | `readdir()` + `stat()` per file | `O(n)` | ~20,000 syscalls |
| **Swift FileManager** | Uses POSIX internally | `O(n)` | ~10,000-20,000 syscalls |
| **DiskInventoryY** | `getattrlistbulk()` bulk metadata | `O(n/batch)` | **~12 syscalls** |

```
Traditional:  opendir() → [readdir() + stat()] × N → closedir()  = ~20,000 syscalls
Our approach: open() → getattrlistbulk() × ceil(N/800) → close() = ~12 syscalls
```

### Benchmarks (10,000 files)

Run the benchmark yourself:

```bash
cargo bench --bench compare  # in getattrlistbulk crate
```

Example output (Apple Silicon SSD):

| Method | Avg Time | Syscalls | Speedup |
|--------|----------|----------|---------|
| `std::fs` + `metadata()` | ~19ms | ~20,000 | baseline |
| **`getattrlistbulk`** | **~5ms** | **~12** | **~4x** |

**~1,600x fewer syscalls → ~4x faster** (on NVMe SSD)

On slower storage (HDD, network drives), expect 10-50x speedup as I/O latency dominates.

### It's Not About Rust vs Swift

The performance win comes from the **syscall choice**, not the language:

```swift
// Swift CAN use getattrlistbulk - Apple just doesn't in FileManager
import Darwin
let result = getattrlistbulk(fd, &attrList, buffer, bufferSize, options)
```

Apple provides `getattrlistbulk` as a C API but doesn't expose it through Swift's `FileManager`. We use the [`getattrlistbulk`](https://github.com/...) Rust crate to access this optimized path.

## Tech Stack

- **Backend**: Rust + Tauri 2.0
- **Frontend**: TypeScript + Vite
- **Key Dependency**: `getattrlistbulk` crate for bulk macOS metadata

## Quick Start

```bash
# Install dependencies
npm install

# Development mode
cargo tauri dev

# Production build
cargo tauri build
```

## Features

- **Instant Results**: See major space hogs within seconds of starting a scan
- **Smart Prioritization**: Scans high-impact directories first (caches, build artifacts, downloads)
- **Live Updates**: Results stream in as scanning progresses
- **Cancellable**: Stop scans at any time
- **Native macOS**: Uses platform-specific APIs for maximum performance

## Project Structure

```
DiskInventoryY/
├── src/                  # Frontend (TypeScript)
│   ├── main.ts          # Event handling, UI updates
│   ├── index.html       # App shell
│   └── styles.css       # Styling
├── src-tauri/           # Backend (Rust)
│   └── src/
│       ├── lib.rs       # Tauri commands (start_scan, cancel_scan)
│       └── types.rs     # Data structures, priority rules
└── package.json
```

## Requirements

- **macOS 10.15+** (Catalina or later)
- **Node.js 18+**
- **Rust 1.70+**

## Building from Source

```bash
git clone https://github.com/yourusername/DiskInventoryY.git
cd DiskInventoryY
npm install
cargo tauri build
```

The built app will be in `src-tauri/target/release/bundle/`.

## License

MIT License - See LICENSE file for details.

## Contributing

Contributions welcome! See [CLAUDE.md](CLAUDE.md) for development guidelines.
