# Specification

## System Requirements

- macOS 14.0 (Sonoma) or later
- Apple Silicon or Intel processor
- 50MB disk space for application
- Full Disk Access permission for complete scanning

## Performance Requirements

| Metric | Target | Maximum |
|--------|--------|---------|
| Time to first result | < 1 second | 2 seconds |
| Time to 80% coverage | < 5 seconds | 10 seconds |
| Full scan (typical home) | < 30 seconds | 60 seconds |
| Cached rescan | < 500ms | 1 second |
| Memory usage | < 100MB | 200MB |
| Binary size | < 10MB | 20MB |

## Functional Requirements

### Scanning

- **FR-1**: Scan any user-accessible directory on the filesystem
- **FR-2**: Display results progressively during active scanning
- **FR-3**: Prioritize directories likely to contain significant disk usage
- **FR-4**: Calculate accurate sizes for files and directories
- **FR-5**: Handle symbolic links without infinite loops
- **FR-6**: Skip directories the user lacks permission to read
- **FR-7**: Cache scan results for rapid subsequent access

### User Interface

- **FR-10**: Display sorted list of items by size (largest first)
- **FR-11**: Show size in human-readable format (KB, MB, GB)
- **FR-12**: Indicate file type (file, folder, application, etc.)
- **FR-13**: Allow drill-down into any directory
- **FR-14**: Show scan progress and current status
- **FR-15**: Provide search/filter functionality
- **FR-16**: Support keyboard navigation

### Actions

- **FR-20**: Reveal selected item in Finder
- **FR-21**: Move selected item to Trash
- **FR-22**: Copy path to clipboard
- **FR-23**: Open containing folder
- **FR-24**: Rescan selected directory

### Command Line

- **FR-30**: Scan directory with streaming text output
- **FR-31**: Output results as JSON for scripting
- **FR-32**: Display top N items by size
- **FR-33**: Clear cached scan data
- **FR-34**: Quiet mode for scripted usage

## Non-Functional Requirements

### Performance
- **NFR-1**: UI must remain responsive during background scanning
- **NFR-2**: Scrolling must maintain 60fps with 10,000+ visible items
- **NFR-3**: Memory usage must not grow unbounded with filesystem size

### Reliability
- **NFR-10**: Application must not crash on permission errors
- **NFR-11**: Cached data must survive application restart
- **NFR-12**: Interrupted scans must be resumable

### Usability
- **NFR-20**: Core functionality accessible within two clicks
- **NFR-21**: No required configuration for basic usage
- **NFR-22**: Accessible to users with screen readers

### Security
- **NFR-30**: No network access required or performed
- **NFR-31**: Deletions always go to Trash (recoverable)
- **NFR-32**: System directories protected from deletion

## Data Structures

### ScanResult
```
struct ScanResult {
    path: String
    name: String
    size: UInt64
    itemCount: UInt32
    isDirectory: Bool
    modificationDate: Date
    scanState: ScanState  // .pending | .scanning | .complete
}
```

### CacheEntry
```
struct CacheEntry {
    path: String
    size: UInt64
    itemCount: UInt32
    modificationDate: Date
    cachedAt: Date
}
```

### PriorityRule
```
struct PriorityRule {
    pattern: String       // Glob pattern
    priority: Int         // Higher = scan first
    category: String      // For grouping in UI
}
```

## Default Priority Heuristics

| Priority | Pattern | Category |
|----------|---------|----------|
| 100 | `~/Library/Caches/*` | Caches |
| 100 | `~/Library/Developer/*` | Developer |
| 90 | `**/node_modules` | Dependencies |
| 90 | `**/.git` | Version Control |
| 80 | `~/Downloads/*` | Downloads |
| 80 | `~/.Trash/*` | Trash |
| 70 | `**/*.app` | Applications |
| 60 | `**/build` | Build Artifacts |
| 60 | `**/target` | Build Artifacts |
| 50 | `~/Library/*` | System |
| 10 | Default | Other |

## API Specification

### Scanner API
```swift
protocol Scanner {
    func scan(path: URL) -> AsyncStream<ScanResult>
    func cancel()
    var isScanning: Bool { get }
    var progress: ScanProgress { get }
}
```

### Cache API
```swift
protocol SizeCache {
    func get(path: URL) -> CacheEntry?
    func set(path: URL, entry: CacheEntry)
    func invalidate(path: URL)
    func clear()
}
```

## File Formats

### Cache File
SQLite database at `~/Library/Caches/DiskInventoryY/sizes.db`

Tables:
- `entries(path TEXT PRIMARY KEY, size INTEGER, item_count INTEGER, mod_date INTEGER, cached_at INTEGER)`
- `metadata(key TEXT PRIMARY KEY, value TEXT)`

### Configuration File
JSON at `~/Library/Application Support/DiskInventoryY/config.json`

```json
{
  "version": 1,
  "excludePaths": [],
  "customPriorities": [],
  "showHiddenFiles": false
}
```
