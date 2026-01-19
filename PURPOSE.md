# Purpose

## Mission

Reclaim disk space without waiting. DiskInventoryY exists to give users immediate, actionable insight into what's consuming their storage.

## Problem Statement

Disk space analyzers traditionally scan exhaustively before displaying results. On modern drives with millions of files, this means waiting several minutes before seeing anything useful. Users often know roughly where the bloat is but need confirmation and easy cleanup tools.

## Solution Approach

Flip the scanning model from exhaustive-then-display to progressive-and-smart:

1. **Prioritized Scanning**: Hit the likely culprits first - caches, downloads, build directories, application support folders
2. **Streaming Results**: Display findings as they're discovered, not after completion
3. **Good Enough, Fast**: 80% of disk usage comes from 20% of locations; find that 20% immediately
4. **Actionable Interface**: Every result is one click away from cleanup

## Value Propositions

### For Developers
- Instantly find bloated node_modules, build artifacts, and cached dependencies
- Quick identification of old project directories consuming space

### For General Users
- See where space is going without technical knowledge
- One-click cleanup of obvious waste (caches, downloads, duplicates)

### For Power Users
- Fast rescans with intelligent caching
- Command-line interface for scripting and automation

## Success Metrics

- **Time to First Result**: Under 2 seconds
- **Time to 80% Coverage**: Under 10 seconds for typical home directory
- **User Action Rate**: Users should act on findings, not just view them
- **Rescan Speed**: Cached rescans under 1 second for unchanged directories
