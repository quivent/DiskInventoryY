# Concepts

## Key Terminology

### Heuristic Scanning
Scanning strategy that uses rules of thumb rather than exhaustive enumeration. Instead of treating all directories equally, heuristic scanning prioritizes directories statistically likely to contain significant disk usage.

### Progressive Disclosure
User interface pattern where results appear incrementally as they become available, rather than waiting for complete data before showing anything. The interface updates continuously during scanning.

### Space Hogs
Colloquial term for files or directories consuming disproportionate disk space. The primary targets for identification and potential cleanup.

### Bloat Directories
Known locations where temporary, cached, or build-related files accumulate over time. Examples include `node_modules`, `DerivedData`, `Caches`, and `.git` directories.

### Scan Priority Queue
Data structure maintaining directories ordered by their estimated likelihood of containing significant disk usage. High-priority directories are scanned first.

### Size Convergence
The process by which displayed sizes become more accurate over time. Initial estimates may be rough but refine as scanning progresses and more data is gathered.

### Delta Scanning
Technique for rapid rescans by detecting which directories have changed since the last scan and only re-examining those portions of the filesystem.

## Core Principles

### Pareto Principle (80/20 Rule)
Approximately 80% of disk usage comes from 20% of files and directories. By identifying this 20% quickly, users can make informed decisions without waiting for complete enumeration.

### Perceived Performance
User perception of speed matters more than raw performance metrics. Showing partial results immediately creates a perception of speed even if total scan time is similar to competitors.

### Fail-Safe Defaults
Destructive actions require explicit confirmation. System directories are protected. Deletions go to Trash rather than permanent removal.

### Information Density
Every pixel should convey useful information. Avoid decorative elements that don't aid understanding. Size bars, percentages, and file counts all serve direct purposes.

## Architectural Concepts

### Scanner Thread
Background worker that traverses the filesystem, gathering size information and publishing results to the UI thread.

### Result Stream
Continuous flow of discovered items from the scanner to the interface, enabling real-time updates without blocking.

### Size Cache
Persistent storage of previously computed directory sizes, keyed by path and modification timestamp, enabling rapid rescans.

### Priority Heuristics
Configurable rules determining scan order. Default heuristics prioritize:
1. Known cache and temporary directories
2. Developer build directories
3. Application support folders
4. Large file extensions (.dmg, .zip, .iso)
5. Deep nested structures (potential node_modules)

### Bounded Memory Model
Scanning strategy that limits memory consumption regardless of filesystem size by processing results incrementally and discarding low-priority details.
