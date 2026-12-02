<div align="center">

```
  ___  _    _  ___                 _                 _  _ 
 |   \(_)__| |/ (_)_ ___ _____ _ _| |_ ___ _ _ _  _ | || |
 | |) | (_-< ' <| | ' \ V / -_) '_|  _/ _ \ '_| || | \_, |
 |___/|_/__/_|\_\_|_||_\_/\___|_|  \__\___/_|  \_, | |__/ 
                                               |__/       
```

**Disk Atlas**

*A disk space analyzer for macOS with live results and APFS-aware measurements.*

[![macOS](https://img.shields.io/badge/macOS-000000?style=for-the-badge&logo=apple&logoColor=white)](#)
[![Rust](https://img.shields.io/badge/rust-%23000000.svg?style=for-the-badge&logo=rust&logoColor=white)](#)
[![TypeScript](https://img.shields.io/badge/typescript-%23007ACC.svg?style=for-the-badge&logo=typescript&logoColor=white)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](https://opensource.org/licenses/MIT)

</div>

---

## 📋 Table of Contents
- [🎯 Overview](#-overview)
- [📦 Build and run](#-build-and-run)
- [Verification and performance](#verification-and-performance)
- [🤝 Contributing](#-contributing)
- [📄 License](#-license)

---

## 🎯 Overview

Disk Atlas shows free space at launch. Choose **Scan Disk** or **Choose Folder…** to start. The treemap and results update as directories finish, and **Stop Scan** leaves the partial results available to inspect. Open a folder to see its contents, use **Back** to return, or use **⌘F** to filter the current results.

### Reading the measurements

| Measurement | What it counts |
|---|---|
| **Allocated** | File blocks reported by the filesystem. Sparse files contribute their allocated blocks. Each hard-linked file is counted once, under its first path in sorted order within the scan. APFS clones can contribute the same blocks to more than one entry. |
| **APFS unshared** | File blocks that APFS reports as exclusive to each file. Shared blocks are excluded. If you delete several files together, the last reference to a shared block can free additional space. |
| **APFS shared** | Each file’s allocated bytes minus its exclusive bytes. Clone references can count the same blocks multiple times. Use `--shared` with `diy scan` or `diy top`. |
| **Free** | Available capacity reported by the selected filesystem. |

On macOS, the disk scan starts at the writable Data volume. Folder scans stay on the selected filesystem. The app and CLI report inaccessible items, measurement errors, and mount boundaries. Ancestor scans skip iCloud Drive and other File Provider roots in user Libraries by default because enumerating remote entries can take much longer than reading local metadata. The results report the skipped folders. Select one directly or use **Include cloud folders** in the app or `--include-cloud` with `diy scan` and `diy top` to include them.

Choose **Artifacts only** to find and size development folders across the selected location. Matches include `node_modules`, Python caches and virtual environments, conventional Go dependency stores and build caches, Cargo caches, `target` and `targets`, and Xcode Derived Data. An outermost match covers its entire subtree. Results show paths so you can distinguish folders with the same name.

Use **Reveal** to locate a result in Finder or open its **⋯** actions to copy the path. In **Artifacts only**, eligible local folders in your home directory can be moved to the macOS Trash after confirmation. The view rescans after the move, and you can restore the folder from Finder’s Trash.

**Manage Space** shows measured free space on the Data volume, swap allocation in its shared APFS container, and one-hour and 24-hour changes when enough receipts exist. It shows the watcher’s threshold and retained build locations, and separates estimated cache allocation from the observed change in free space. **Preview cleanup** checks the existing watcher’s policy without removing anything. **Scan build artifacts** includes the managed Cargo and Tauri cache roots. Their cleanup stays with the watcher, which checks for active builds.

Use **Scan largest folders** to start at the largest folders on the Data volume and drill into them. **Find recent writers** lists up to 20 files of at least 16 MiB that are currently open for writing by your account and were modified in the last five minutes. It shows each path, process, and current allocation. Use **Reveal** to locate the file in Finder.

## 📦 Build and run

Use macOS 14 or newer, Xcode Command Line Tools, Node.js 20 or newer, and a current stable Rust toolchain. The scanner is included in this checkout.

Install dependencies and start the desktop app in development mode.

```sh
npm ci
npm run tauri dev
```

To package a local macOS app, run this from the checkout.

```sh
npm run tauri build -- --bundles app
```

The local app bundle is `src-tauri/target/release/bundle/macos/Disk Atlas.app`. For protected folders, use **Disk Access…** to open System Settings, enable Full Disk Access for Disk Atlas, then reopen the app. Terminal needs its own access for CLI scans.

### Command line

```sh
npm run build
cargo build --locked --release --manifest-path src-tauri/Cargo.toml --bin diy
diy=src-tauri/target/release/diy
"$diy" scan ~/Downloads --dirs-only
"$diy" scan ~/Library/Caches --unshared --json
"$diy" scan ~/Projects --artifacts --all
"$diy" top ~ --count 15 --depth 3
"$diy" watch ~/Downloads --interval 5
```

`scan` displays immediate children by default. `--depth` controls which levels appear in the output while folder totals include their descendants. `--all` removes the row limit. `tree` opens interactive navigation in a terminal, and `watch` rescans when the selected folder changes. Press Ctrl-C to interrupt a CLI scan.

## Verification and performance

```sh
npm run build
npm test
cargo test --release --locked --manifest-path src-tauri/Cargo.toml
```

Local verification on an Apple Silicon Mac running macOS 15.7.5 produced these results. Scan times vary with the filesystem, its cache, and the selected measurement.

| Check | Result |
|---|---|
| Desktop Data-volume scans from three fresh launches | Completed in 27.8, 28.9, and 38.9 seconds, with cloud-provider folders skipped and scan coverage reported in the window |
| Three CLI scans of a 550,644-file directory | Identical byte totals and directory breakdowns |
| Top 10 results in a 100,000-file fixture | Peak resident memory decreased from 41.8 MiB to 4.6 MiB, with identical rankings and totals |
| Automated tests | 21 passed, covering APFS clones, hard links, sparse files, filtering, cancellation, closed output pipes, and cloud-root detection |

The desktop uses Tauri and Canvas 2D. The [scanner](src-tauri/scanner) uses Rust and Rayon for bounded parallel traversal, plus macOS filesystem APIs for capacity and APFS unshared size.

## 🤝 Contributing

Contributions welcome! See [CLAUDE.md](CLAUDE.md) for development guidelines.

---

## 📄 License

MIT License. The bundled scanner includes its [upstream license notice](src-tauri/scanner/LICENSE).
