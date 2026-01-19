# Intent

## Primary User Goals

### "Where did my disk space go?"
The fundamental question every user asks when their drive fills up. DiskInventoryY answers this question in seconds rather than minutes.

### "What can I safely delete?"
Beyond identification, users need confidence that removing something won't break their system. Clear categorization helps users make informed decisions.

### "Just clean it up"
For obvious waste (old caches, temporary files, build artifacts), users want quick action without ceremony.

## Use Case Scenarios

### Scenario 1: Developer Disk Cleanup
A developer notices their 500GB drive is nearly full. They launch DiskInventoryY and within 3 seconds see that `~/Library/Developer/Xcode/DerivedData` contains 45GB. One click to reveal, another to select old projects, drag to trash.

### Scenario 2: Quick Space Check
Before downloading a large file, a user wants to know if they have space. Quick scan shows available space and largest consumers in under 5 seconds.

### Scenario 3: Finding Forgotten Downloads
User suspects old downloads are piling up. DiskInventoryY prioritizes ~/Downloads early in the scan, immediately showing the 12GB of forgotten installers.

### Scenario 4: Project Archaeology
Developer returning to an old project wants to understand its disk footprint before deciding to archive or delete. Drill-down navigation reveals nested node_modules and build directories.

## User Experience Objectives

### Immediacy
- First meaningful results appear within 2 seconds
- No loading spinners blocking useful information
- Interface is responsive even during active scanning

### Clarity
- Sizes are human-readable (GB, MB, not bytes)
- Folder hierarchy is visually obvious
- Current scan status is always visible but unobtrusive

### Safety
- No accidental deletions - confirmation for destructive actions
- Easy undo for recent deletions (via Trash)
- System directories clearly marked as protected

### Efficiency
- Most common action (identify largest item) requires zero clicks after launch
- Second most common (delete something) requires exactly two clicks
- Keyboard navigation for power users

## Quality Standards

- Scan speed must exceed user expectations
- Memory usage must remain bounded regardless of file count
- Interface must remain responsive during background scanning
- Accuracy can be approximate initially but must converge to exact values
