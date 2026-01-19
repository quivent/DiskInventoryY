# Methods

## Development Methodology

### Performance-Driven Development
Every feature decision weighs performance impact. New functionality must not degrade scan speed. Benchmarks run as part of the development cycle, not as an afterthought.

### Incremental Delivery
Build the fastest possible scanner first, then layer on UI and features. A command-line tool that delivers instant results validates the core thesis before investing in interface polish.

### User-Centered Iteration
Real users on real machines with real cluttered drives inform priorities. Synthetic benchmarks matter less than "does this feel fast on a developer's MacBook?"

## Implementation Approaches

### Phase 1: Core Scanner
Build the scanning engine as a standalone library with no UI dependencies. Validate performance characteristics independently.

1. Implement priority queue with configurable heuristics
2. Build streaming result publisher
3. Create size cache with timestamp invalidation
4. Benchmark against reference directories

### Phase 2: Command-Line Interface
Expose scanner functionality through CLI for power users and validation.

1. Basic scan with streaming output
2. JSON output for scripting
3. Cache inspection and clearing
4. Benchmark mode for performance regression testing

### Phase 3: Graphical Interface
Build native macOS interface consuming the scanner library.

1. Main window with result list
2. Live updates during scanning
3. Drill-down navigation
4. Context menu actions (Reveal, Trash)

### Phase 4: Polish and Optimization
Refine based on real-world usage patterns.

1. Keyboard navigation
2. Search and filtering
3. Custom scan exclusions
4. Size history and trend visualization

## Testing Strategy

### Unit Tests
- Priority queue ordering logic
- Cache hit/miss detection
- Size formatting and calculations

### Integration Tests
- Full scan of known directory structure
- Cache persistence across launches
- UI responsiveness during scan

### Performance Tests
- Time to first result
- Time to 80% coverage
- Memory usage bounds
- Rescan with warm cache

### User Acceptance Tests
- Real users performing common tasks
- Comparison against existing tools
- Satisfaction with perceived speed

## Quality Assurance

### Code Review Standards
- Performance implications documented for every change
- No blocking operations on main thread
- Memory allocations minimized in hot paths

### Continuous Integration
- Build on every commit
- Run performance benchmarks
- Fail on performance regression exceeding 10%

### Release Criteria
- All tests passing
- Performance benchmarks meeting targets
- No memory leaks detected in extended runs
- Accessibility audit passed
