import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { GpuTreemap, TreemapBlock, calculateTreemapLayout } from "./gpu-treemap";

// ============================================================================
// Types
// ============================================================================

interface Entry {
  path: string;
  name: string;
  size: number;
  is_directory: boolean;
  is_symlink: boolean;
  child_count?: number;
}

interface TopologyNode {
  name: string;
  size: number;
  is_dir: boolean;
  file_count: number;
  children: TopologyNode[];
}

interface ScanResult {
  root: TopologyNode;
  total_size: number;
  total_files: number;
  total_dirs: number;
  scan_time_secs: number;
  errors: number;
  throughput_gbps: number;
}

interface EntryState {
  entry: Entry;
  scanState: 'pending' | 'scanning' | 'complete';
  children?: EntryState[];  // Nested children for hierarchical view
  depth: number;
}

interface ProgressPayload {
  dirs: number;
  files: number;
  bytes: number;
  current?: string;
  throughput_gbps?: number;
}

// ============================================================================
// Configuration
// ============================================================================

const CONFIG = {
  // Scan settings
  MIN_COVERAGE_THRESHOLD: 0.85,  // 85% of disk must be scanned before "complete"
  MAX_NESTED_DEPTH: 4,           // N layers deep for visualization
  COVERAGE_PCT: 97.0,            // Target coverage for topology aggregation

  // Visual settings
  MAX_CHILDREN_PER_LEVEL: 20,    // Max items per hierarchy level
  MIN_BLOCK_SIZE_PX: 40,         // Minimum block size to show children

  // Performance settings
  PROGRESS_UPDATE_INTERVAL_MS: 50,
  ANIMATION_SPEED: 0.12,

  // Smoothing for stable metrics
  THROUGHPUT_SMOOTHING: 0.9,     // Exponential moving average factor
};

// ============================================================================
// State
// ============================================================================

let currentPath = "";
let isScanning = false;
let pathHistory: string[] = [];
let entryStates: EntryState[] = [];
let scanStartTime = 0;

// View stack for zoom navigation (no rescan needed)
interface ViewState {
  path: string;
  entries: EntryState[];
  parentEntry?: EntryState;  // The entry we zoomed into
}
let viewStack: ViewState[] = [];
let rootScanResult: EntryState[] = [];  // Original full scan result

// Disk info (total, used, free)
let diskInfo = {
  total: 0,
  used: 0,
  free: 0,
};

// Progress state (updated from events)
let progressState = {
  dirs: 0,
  files: 0,
  bytes: 0,
  currentPath: "",
};

// Smoothed metrics for stable display
let smoothedThroughput = 0;
let lastBytes = 0;
let lastTime = 0;

// GPU renderer
let gpu: GpuTreemap | null = null;
let gpuBlocks: TreemapBlock[] = [];
let entryMap: Map<number, EntryState> = new Map();

// Canvas 2D fallback
let canvas2d: CanvasRenderingContext2D | null = null;
let useCanvas2D = false;

// Nested block tracking for tooltips
interface NestedBlock {
  x: number;
  y: number;
  w: number;
  h: number;
  state: EntryState;
  parentName: string;
}
let nestedBlocks: NestedBlock[] = [];

// ============================================================================
// Formatting Utilities
// ============================================================================

function fmt(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

function fmtNumber(n: number): string {
  return n.toLocaleString();
}

function calculateSmoothedThroughput(currentBytes: number, currentTime: number): number {
  if (lastTime === 0) {
    lastBytes = currentBytes;
    lastTime = currentTime;
    return 0;
  }

  const deltaBytes = currentBytes - lastBytes;
  const deltaTime = (currentTime - lastTime) / 1000; // seconds

  if (deltaTime > 0) {
    const instantThroughput = deltaBytes / deltaTime / 1e9; // GB/s
    smoothedThroughput = CONFIG.THROUGHPUT_SMOOTHING * smoothedThroughput +
                         (1 - CONFIG.THROUGHPUT_SMOOTHING) * instantThroughput;
  }

  lastBytes = currentBytes;
  lastTime = currentTime;

  return smoothedThroughput;
}

// ============================================================================
// UI Updates
// ============================================================================

function updateStatsDisplay() {
  const stats = document.getElementById("stats");
  if (!stats) return;

  // Current view size (what's visible now)
  const viewSize = entryStates.reduce((sum, e) => sum + e.entry.size, 0);
  const totalScannedSize = progressState.bytes || viewSize;
  const elapsed = scanStartTime > 0 ? (performance.now() - scanStartTime) / 1000 : 0;
  const throughput = calculateSmoothedThroughput(totalScannedSize, performance.now());

  // Disk info
  const diskTotal = diskInfo.total > 0 ? fmt(diskInfo.total) : '...';
  const diskUsed = diskInfo.used > 0 ? fmt(diskInfo.used) : '...';
  const usedPercent = diskInfo.total > 0 ? Math.round((diskInfo.used / diskInfo.total) * 100) : 0;

  // Coverage calculation
  const coverage = diskInfo.used > 0 ? (totalScannedSize / diskInfo.used) : 0;
  const coveragePercent = Math.min(100, Math.round(coverage * 100));
  const thresholdMet = coverage >= CONFIG.MIN_COVERAGE_THRESHOLD;

  // Check if we're zoomed in
  const isZoomed = viewStack.length > 0;
  const itemCount = entryStates.length;

  if (isScanning) {
    stats.innerHTML = `
      <span class="disk-info">💾 ${diskUsed} / ${diskTotal} (${usedPercent}%)</span>
      <span class="scan-progress">📊 ${fmt(totalScannedSize)} (${coveragePercent}%${thresholdMet ? ' ✓' : ''})</span>
      <span><strong>${fmtNumber(progressState.dirs)}</strong> dirs</span>
      <span><strong>${fmtNumber(progressState.files)}</strong> files</span>
      <span><strong>${elapsed.toFixed(1)}s</strong></span>
      <span class="throughput"><strong>${throughput.toFixed(1)} GB/s</strong></span>
    `;
  } else if (isZoomed) {
    // Zoomed view - show current folder context
    stats.innerHTML = `
      <span class="disk-info">📂 Viewing: <strong>${currentPath}</strong></span>
      <span class="size-stat">📁 <strong>${fmt(viewSize)}</strong></span>
      <span><strong>${fmtNumber(itemCount)}</strong> items</span>
      <span style="opacity:0.6">Depth: ${viewStack.length}</span>
    `;
  } else {
    stats.innerHTML = `
      <span class="disk-info">💾 ${diskUsed} / ${diskTotal} (${usedPercent}%)</span>
      <span class="size-stat">📁 <strong>${fmt(totalScannedSize)}</strong> (${coveragePercent}%)</span>
      <span><strong>${fmtNumber(progressState.dirs)}</strong> dirs</span>
      <span><strong>${fmtNumber(progressState.files)}</strong> files</span>
      <span><strong>${elapsed.toFixed(1)}s</strong></span>
    `;
  }
}

function showProgress() {
  const container = document.getElementById("progress-container");
  if (container) container.classList.remove("hidden");
}

function hideProgress() {
  const container = document.getElementById("progress-container");
  if (container) container.classList.add("hidden");
}

function updateProgressDisplay() {
  const bar = document.getElementById("progress-bar");
  const percentEl = document.getElementById("progress-percent");
  const labelEl = document.getElementById("progress-label");
  const detailEl = document.getElementById("progress-detail");

  const scannedSize = progressState.bytes || entryStates.reduce((sum, e) => sum + e.entry.size, 0);

  // Progress based on bytes scanned vs disk used (capped at 100%)
  const percent = diskInfo.used > 0
    ? Math.min(100, (scannedSize / diskInfo.used) * 100)
    : 0;

  // Check if threshold met
  const thresholdMet = (scannedSize / diskInfo.used) >= CONFIG.MIN_COVERAGE_THRESHOLD;

  if (bar) {
    bar.style.width = `${percent}%`;
    // Green gradient when threshold met, blue during scanning
    bar.style.background = thresholdMet
      ? 'linear-gradient(90deg, #22c55e 0%, #4ade80 50%, #86efac 100%)'
      : 'linear-gradient(90deg, #2563eb 0%, #4d94d9 50%, #60a5fa 100%)';
  }
  if (percentEl) percentEl.textContent = `${Math.round(percent)}%`;
  if (labelEl) labelEl.textContent = `${fmt(scannedSize)} scanned`;
  if (detailEl) {
    const path = progressState.currentPath;
    const maxLen = 50;
    const display = path.length > maxLen ? "..." + path.slice(-maxLen) : path;
    detailEl.textContent = display;
    detailEl.title = path;
  }
}

// ============================================================================
// Topology to EntryState Conversion
// ============================================================================

function topologyToEntryStates(node: TopologyNode, parentPath: string, depth: number): EntryState[] {
  if (depth > CONFIG.MAX_NESTED_DEPTH) return [];

  const states: EntryState[] = [];

  // Sort children by size descending, take top N
  const sortedChildren = [...node.children]
    .sort((a, b) => b.size - a.size)
    .slice(0, CONFIG.MAX_CHILDREN_PER_LEVEL);

  for (const child of sortedChildren) {
    const childPath = parentPath === "/" ? `/${child.name}` : `${parentPath}/${child.name}`;

    const state: EntryState = {
      entry: {
        path: childPath,
        name: child.name,
        size: child.size,
        is_directory: child.is_dir,
        is_symlink: false,
        child_count: child.is_dir ? child.file_count : undefined,
      },
      scanState: 'complete',
      depth,
    };

    // Recursively add children for directories
    if (child.is_dir && child.children.length > 0) {
      state.children = topologyToEntryStates(child, childPath, depth + 1);
    }

    states.push(state);
  }

  return states;
}

// ============================================================================
// Treemap Rendering
// ============================================================================

function getScanStateColor(state: EntryState): [number, number, number, number] {
  const baseColor = sizeToColor(state.entry.size, state.depth);

  switch (state.scanState) {
    case 'pending':
      return [0.15, 0.25, 0.40, 0.7];
    case 'scanning':
      return [0.20, 0.45, 0.75, 1.0];
    case 'complete':
      return baseColor;
  }
}

function sizeToColor(size: number, depth: number = 0): [number, number, number, number] {
  const GB = 1024 * 1024 * 1024;
  const MB = 1024 * 1024;

  // Different color palettes per depth for visual distinction
  if (depth === 0) {
    // Root level - blues
    if (size >= 10 * GB) return [0.08, 0.20, 0.50, 1.0];
    if (size >= GB) return [0.12, 0.32, 0.58, 1.0];
    if (size >= 100 * MB) return [0.18, 0.40, 0.65, 1.0];
    if (size >= MB) return [0.25, 0.48, 0.70, 1.0];
    return [0.35, 0.55, 0.75, 1.0];
  } else if (depth === 1) {
    // First nesting - teals
    if (size >= GB) return [0.10, 0.45, 0.50, 1.0];
    if (size >= 100 * MB) return [0.15, 0.52, 0.58, 1.0];
    if (size >= MB) return [0.22, 0.58, 0.62, 1.0];
    return [0.30, 0.62, 0.68, 1.0];
  } else if (depth === 2) {
    // Second nesting - greens
    if (size >= GB) return [0.15, 0.50, 0.30, 1.0];
    if (size >= 100 * MB) return [0.20, 0.55, 0.35, 1.0];
    if (size >= MB) return [0.28, 0.60, 0.42, 1.0];
    return [0.35, 0.65, 0.50, 1.0];
  } else {
    // Deeper nesting - amber/orange
    if (size >= GB) return [0.55, 0.40, 0.15, 1.0];
    if (size >= 100 * MB) return [0.60, 0.48, 0.20, 1.0];
    if (size >= MB) return [0.65, 0.55, 0.28, 1.0];
    return [0.70, 0.60, 0.35, 1.0];
  }
}

function updateGpuBlocks() {
  if (!gpu && !useCanvas2D) return;

  entryMap.clear();

  // Sort by size descending
  const sorted = [...entryStates].sort((a, b) => b.entry.size - a.entry.size);

  const items = sorted.map((e, i) => {
    entryMap.set(i, e);
    return { size: Math.max(1, e.entry.size), id: i };
  });

  const total = items.reduce((sum, i) => sum + i.size, 0);

  const baseBlocks = calculateTreemapLayout(items, 0, 0, 1, 1, total, 0);

  gpuBlocks = baseBlocks.map(block => {
    const state = entryMap.get(block.id);
    if (state) {
      return { ...block, color: getScanStateColor(state) };
    }
    return block;
  });

  if (gpu) {
    gpu.updateBlocks(gpuBlocks);
  } else if (useCanvas2D) {
    updateAnimatedBlocks();
    renderCanvas2D();
  }
}

// Animation state for smooth transitions
interface AnimatedBlock {
  targetX: number;
  targetY: number;
  targetW: number;
  targetH: number;
  currentX: number;
  currentY: number;
  currentW: number;
  currentH: number;
  color: [number, number, number, number];
  id: number;
  path: string;
}

let animatedBlocks: AnimatedBlock[] = [];
let lastRenderTime = 0;

function lerp(current: number, target: number, factor: number): number {
  return current + (target - current) * factor;
}

function updateAnimatedBlocks() {
  const canvas = canvas2d?.canvas;
  if (!canvas) return;

  const newAnimated: AnimatedBlock[] = [];
  const centerX = canvas.width / 2;
  const centerY = canvas.height / 2;

  for (const block of gpuBlocks) {
    const state = entryMap.get(block.id);
    const path = state?.entry.path || `block-${block.id}`;

    const existing = animatedBlocks.find(ab => ab.path === path);
    const targetX = block.x * canvas.width;
    const targetY = block.y * canvas.height;
    const targetW = block.width * canvas.width;
    const targetH = block.height * canvas.height;

    if (existing) {
      existing.id = block.id;
      existing.targetX = targetX;
      existing.targetY = targetY;
      existing.targetW = targetW;
      existing.targetH = targetH;
      existing.color = block.color;
      newAnimated.push(existing);
    } else {
      newAnimated.push({
        targetX, targetY, targetW, targetH,
        currentX: centerX - 2,
        currentY: centerY - 2,
        currentW: 4, currentH: 4,
        color: block.color,
        id: block.id,
        path,
      });
    }
  }

  animatedBlocks = newAnimated;
}

// Draw nested children recursively
function drawNestedChildren(
  ctx: CanvasRenderingContext2D,
  children: EntryState[],
  x: number, y: number, w: number, h: number,
  depth: number,
  parentName: string,
  pulsePhase: number
) {
  if (depth > CONFIG.MAX_NESTED_DEPTH || children.length === 0) return;
  if (w < CONFIG.MIN_BLOCK_SIZE_PX || h < CONFIG.MIN_BLOCK_SIZE_PX) return;

  const padding = 3;
  const headerHeight = (w > 50 && h > 40) ? 22 : 0;

  const childArea = {
    x: x + padding,
    y: y + headerHeight + padding,
    w: w - padding * 2,
    h: h - headerHeight - padding * 2
  };

  if (childArea.w < 30 || childArea.h < 30) return;

  // Inset background
  ctx.fillStyle = 'rgba(0, 0, 0, 0.15)';
  ctx.fillRect(childArea.x, childArea.y, childArea.w, childArea.h);

  // Calculate treemap layout for children
  const visibleChildren = children.slice(0, CONFIG.MAX_CHILDREN_PER_LEVEL);
  const totalSize = visibleChildren.reduce((sum, c) => sum + Math.max(1, c.entry.size), 0);

  const childItems = visibleChildren.map((c, i) => ({
    size: Math.max(1, c.entry.size),
    id: i
  }));

  const childBlocks = calculateTreemapLayout(
    childItems,
    0, 0, 1, 1,
    totalSize,
    depth
  );

  for (let i = 0; i < childBlocks.length; i++) {
    const block = childBlocks[i];
    const childState = visibleChildren[block.id];

    const cx = childArea.x + block.x * childArea.w;
    const cy = childArea.y + block.y * childArea.h;
    const cw = block.width * childArea.w - 2;
    const ch = block.height * childArea.h - 2;

    if (cw < 4 || ch < 4) continue;

    // Track for tooltip
    nestedBlocks.push({
      x: cx + 1, y: cy + 1, w: cw, h: ch,
      state: childState,
      parentName
    });

    // Draw child block
    const [r, g, b, a] = sizeToColor(childState.entry.size, depth);

    const gradient = ctx.createLinearGradient(cx, cy, cx, cy + ch);
    gradient.addColorStop(0, `rgba(${Math.round(r*255)}, ${Math.round(g*255)}, ${Math.round(b*255)}, ${a})`);
    gradient.addColorStop(1, `rgba(${Math.round(r*200)}, ${Math.round(g*200)}, ${Math.round(b*200)}, ${a * 0.9})`);
    ctx.fillStyle = gradient;
    ctx.fillRect(cx + 1, cy + 1, cw, ch);

    // Border
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.4)';
    ctx.lineWidth = 1;
    ctx.strokeRect(cx + 1, cy + 1, cw, ch);

    // Label if big enough - improved readability
    if (cw > 40 && ch > 25) {
      const fontSize = Math.min(14, Math.max(10, Math.floor(Math.min(cw, ch) / 5)));
      ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;

      const icon = childState.entry.is_directory ? '📁' : '📄';
      let name = childState.entry.name;
      const maxChars = Math.floor((cw - 10) / (fontSize * 0.55));
      if (name.length > maxChars) name = name.substring(0, maxChars - 1) + '…';

      // Multi-layer shadow for better readability
      ctx.fillStyle = 'rgba(0, 0, 0, 0.8)';
      ctx.fillText(`${icon} ${name}`, cx + 5, cy + fontSize + 3);
      ctx.fillStyle = 'rgba(0, 0, 0, 0.5)';
      ctx.fillText(`${icon} ${name}`, cx + 4, cy + fontSize + 2);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(`${icon} ${name}`, cx + 3, cy + fontSize + 1);

      // Size with better contrast
      if (ch > 45 && childState.entry.size > 0) {
        ctx.font = `500 ${fontSize}px system-ui`;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
        ctx.fillText(fmt(childState.entry.size), cx + 4, cy + fontSize * 2 + 6);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
        ctx.fillText(fmt(childState.entry.size), cx + 3, cy + fontSize * 2 + 5);
      }
    }

    // Recursively draw nested children
    if (childState.children && childState.children.length > 0 && cw > 60 && ch > 60) {
      drawNestedChildren(
        ctx, childState.children,
        cx + 1, cy + 1, cw, ch,
        depth + 1,
        childState.entry.name,
        pulsePhase
      );
    }
  }
}

function drawBlock(
  ctx: CanvasRenderingContext2D,
  x: number, y: number, w: number, h: number,
  state: EntryState | undefined,
  pulsePhase: number,
  depth: number = 0
) {
  if (w < 2 || h < 2) return;

  let [r, g, b, a] = state ? getScanStateColor(state) : [0.3, 0.5, 0.8, 1.0];

  if (state?.scanState === 'scanning') {
    a = a * pulsePhase;
  }

  // Block fill
  const gradient = ctx.createLinearGradient(x, y, x, y + h);
  gradient.addColorStop(0, `rgba(${Math.round(r*255)}, ${Math.round(g*255)}, ${Math.round(b*255)}, ${a})`);
  gradient.addColorStop(1, `rgba(${Math.round(r*180)}, ${Math.round(g*180)}, ${Math.round(b*180)}, ${a * 0.9})`);
  ctx.fillStyle = gradient;
  ctx.fillRect(x + 1, y + 1, w - 2, h - 2);

  // Draw nested children
  if (state?.children && state.children.length > 0 && w > 60 && h > 60) {
    const headerHeight = (w > 60 && h > 50) ? 28 : 0;
    const padding = 4;

    drawNestedChildren(
      ctx, state.children,
      x + padding, y + headerHeight + padding,
      w - padding * 2, h - headerHeight - padding * 2,
      1,
      state.entry.name,
      pulsePhase
    );
  }

  // Border
  ctx.strokeStyle = "rgba(0, 0, 0, 0.8)";
  ctx.lineWidth = 1.5;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

  // Label - improved readability with multi-layer shadow
  if (state && w > 60 && h > 40) {
    const entry = state.entry;
    const padding = 8;
    const nameFontSize = Math.min(20, Math.max(13, Math.floor(Math.min(w, h) / 5)));

    ctx.textBaseline = 'top';
    ctx.font = `700 ${nameFontSize}px system-ui, -apple-system, sans-serif`;

    const typeIcon = entry.is_directory ? '📁' : '📄';
    let displayName = entry.name;
    const maxTextWidth = w - padding * 2 - 10;

    let nameWidth = ctx.measureText(typeIcon + ' ' + displayName).width;
    while (nameWidth > maxTextWidth && displayName.length > 3) {
      displayName = displayName.slice(0, -4) + '…';
      nameWidth = ctx.measureText(typeIcon + ' ' + displayName).width;
    }

    // Multi-layer shadow for crisp text on any background
    ctx.fillStyle = 'rgba(0, 0, 0, 0.9)';
    ctx.fillText(`${typeIcon} ${displayName}`, x + padding + 2, y + padding + 2);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
    ctx.fillText(`${typeIcon} ${displayName}`, x + padding + 1, y + padding + 1);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(`${typeIcon} ${displayName}`, x + padding, y + padding);

    // Size text with shadow
    if (w > 80) {
      const sizeText = fmt(entry.size);
      const sizeFontSize = Math.max(12, nameFontSize - 2);
      ctx.font = `600 ${sizeFontSize}px system-ui`;
      ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
      ctx.fillText(sizeText, x + padding + 1, y + padding + nameFontSize + 5);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
      ctx.fillText(sizeText, x + padding, y + padding + nameFontSize + 4);
    }
  }
}

function renderCanvas2D() {
  if (!canvas2d) return;

  const canvas = canvas2d.canvas;
  const ctx = canvas2d;
  const now = performance.now();
  const dt = Math.min((now - lastRenderTime) / 16.67, 2);
  lastRenderTime = now;

  nestedBlocks = [];

  ctx.fillStyle = "#0d0d14";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  if (animatedBlocks.length === 0) return;

  const pulsePhase = Math.sin(now / 400) * 0.3 + 0.7;

  for (const block of animatedBlocks) {
    block.currentX = lerp(block.currentX, block.targetX, CONFIG.ANIMATION_SPEED * dt);
    block.currentY = lerp(block.currentY, block.targetY, CONFIG.ANIMATION_SPEED * dt);
    block.currentW = lerp(block.currentW, block.targetW, CONFIG.ANIMATION_SPEED * dt);
    block.currentH = lerp(block.currentH, block.targetH, CONFIG.ANIMATION_SPEED * dt);

    const state = entryMap.get(block.id);
    drawBlock(ctx, block.currentX, block.currentY, block.currentW, block.currentH, state, pulsePhase, 0);
  }

  // Continue animation if needed
  if (isScanning || animatedBlocks.some(b =>
    Math.abs(b.currentX - b.targetX) > 0.5 ||
    Math.abs(b.currentY - b.targetY) > 0.5 ||
    Math.abs(b.currentW - b.targetW) > 0.5 ||
    Math.abs(b.currentH - b.targetH) > 0.5
  )) {
    requestAnimationFrame(renderCanvas2D);
  }
}

// ============================================================================
// GPU/Canvas Setup
// ============================================================================

let animationFrameId: number | null = null;

function startRenderLoop() {
  if (animationFrameId !== null) return;

  function render() {
    if (gpu) gpu.render();
    animationFrameId = requestAnimationFrame(render);
  }
  animationFrameId = requestAnimationFrame(render);
}

async function initGpu(): Promise<boolean> {
  const canvas = document.getElementById("treemap-canvas") as HTMLCanvasElement;
  if (!canvas) return false;

  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(100, Math.floor(rect.width * dpr));
  canvas.height = Math.max(100, Math.floor(rect.height * dpr));

  // Force Canvas2D for nested rendering support
  const ctx = canvas.getContext("2d");
  if (ctx) {
    canvas2d = ctx;
    useCanvas2D = true;
    console.log("Using Canvas2D rendering with N-level nesting support");
    setupCanvasEvents(canvas);
    ctx.fillStyle = "#0d0d14";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    lastRenderTime = performance.now();
    return true;
  }

  return false;
}

function handleResize() {
  const canvas = document.getElementById("treemap-canvas") as HTMLCanvasElement;
  if (!canvas) return;

  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const width = Math.floor(rect.width * dpr);
  const height = Math.floor(rect.height * dpr);

  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
    if (gpu) gpu.resize(width, height);
    updateGpuBlocks();
  }
}

// ============================================================================
// Tooltip
// ============================================================================

function showTooltip(state: EntryState, x: number, y: number) {
  const tooltip = document.getElementById("tooltip");
  if (!tooltip) return;

  const entry = state.entry;
  const stateIcon = state.scanState === 'complete' ? '✓' :
                    state.scanState === 'scanning' ? '⏳' : '⋯';
  const hasChildren = state.children && state.children.length > 0;
  const clickHint = hasChildren ? '<div style="color:#4ade80;font-size:11px;margin-top:4px">Click to zoom in →</div>' : '';

  tooltip.innerHTML = `
    <div class="tooltip-name">${entry.is_directory ? "📁" : "📄"} ${entry.name} <span class="tooltip-state">${stateIcon}</span></div>
    <div class="tooltip-size">${fmt(entry.size)}</div>
    ${entry.path ? `<div class="tooltip-path">${entry.path}</div>` : ""}
    ${entry.child_count ? `<div class="tooltip-children">${fmtNumber(entry.child_count)} items</div>` : ""}
    ${clickHint}
  `;

  const padding = 15;
  let left = x + padding;
  let top = y + padding;

  if (left + 300 > window.innerWidth) left = x - 300 - padding;
  if (top + 100 > window.innerHeight) top = y - 100 - padding;

  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
  tooltip.classList.add("visible");
}

function hideTooltip() {
  const tooltip = document.getElementById("tooltip");
  if (tooltip) tooltip.classList.remove("visible");
}

function showTooltipForNested(nestedBlock: NestedBlock, x: number, y: number) {
  const tooltip = document.getElementById("tooltip");
  if (!tooltip) return;

  const entry = nestedBlock.state.entry;
  const state = nestedBlock.state;
  const stateIcon = state.scanState === 'complete' ? '✓' :
                    state.scanState === 'scanning' ? '⏳' : '⋯';
  const hasChildren = state.children && state.children.length > 0;
  const clickHint = hasChildren ? '<div style="color:#4ade80;font-size:11px;margin-top:4px">Click to zoom in →</div>' : '';

  tooltip.innerHTML = `
    <div class="tooltip-name">${entry.is_directory ? "📁" : "📄"} ${entry.name} <span class="tooltip-state">${stateIcon}</span></div>
    <div class="tooltip-size">${fmt(entry.size)}</div>
    <div class="tooltip-path" style="opacity:0.6;font-size:10px">in ${nestedBlock.parentName}/</div>
    ${entry.path ? `<div class="tooltip-path">${entry.path}</div>` : ""}
    ${clickHint}
  `;

  const padding = 15;
  let left = x + padding;
  let top = y + padding;

  if (left + 300 > window.innerWidth) left = x - 300 - padding;
  if (top + 100 > window.innerHeight) top = y - 100 - padding;

  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
  tooltip.classList.add("visible");
}

// ============================================================================
// Canvas Events
// ============================================================================

function getBlockAtCanvasPosition(canvasX: number, canvasY: number, canvas: HTMLCanvasElement): TreemapBlock | null {
  const nx = canvasX / canvas.width;
  const ny = canvasY / canvas.height;

  for (let i = gpuBlocks.length - 1; i >= 0; i--) {
    const b = gpuBlocks[i];
    if (nx >= b.x && nx <= b.x + b.width && ny >= b.y && ny <= b.y + b.height) {
      return b;
    }
  }
  return null;
}

function getNestedBlockAtPosition(canvasX: number, canvasY: number): NestedBlock | null {
  for (let i = nestedBlocks.length - 1; i >= 0; i--) {
    const nb = nestedBlocks[i];
    if (canvasX >= nb.x && canvasX <= nb.x + nb.w &&
        canvasY >= nb.y && canvasY <= nb.y + nb.h) {
      return nb;
    }
  }
  return null;
}

function setupCanvasEvents(canvas: HTMLCanvasElement) {
  let hoveredState: EntryState | null = null;

  canvas.addEventListener("mousemove", (e) => {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const x = (e.clientX - rect.left) * scaleX;
    const y = (e.clientY - rect.top) * scaleY;

    const nestedBlock = getNestedBlockAtPosition(x, y);
    if (nestedBlock) {
      if (nestedBlock.state !== hoveredState) {
        hoveredState = nestedBlock.state;
        showTooltipForNested(nestedBlock, e.clientX, e.clientY);
      } else {
        const tooltip = document.getElementById("tooltip");
        if (tooltip) {
          tooltip.style.left = `${e.clientX + 15}px`;
          tooltip.style.top = `${e.clientY + 15}px`;
        }
      }
      return;
    }

    const block = getBlockAtCanvasPosition(x, y, canvas);
    if (block) {
      const state = entryMap.get(block.id);
      if (state && state !== hoveredState) {
        hoveredState = state;
        showTooltip(state, e.clientX, e.clientY);
      } else if (state) {
        const tooltip = document.getElementById("tooltip");
        if (tooltip) {
          tooltip.style.left = `${e.clientX + 15}px`;
          tooltip.style.top = `${e.clientY + 15}px`;
        }
      }
    } else {
      hoveredState = null;
      hideTooltip();
    }
  });

  canvas.addEventListener("mouseleave", () => {
    hoveredState = null;
    hideTooltip();
  });

  canvas.addEventListener("click", (e) => {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const x = (e.clientX - rect.left) * scaleX;
    const y = (e.clientY - rect.top) * scaleY;

    // Check nested blocks first
    const nestedBlock = getNestedBlockAtPosition(x, y);
    if (nestedBlock && nestedBlock.state.entry.is_directory && nestedBlock.state.children && nestedBlock.state.children.length > 0) {
      zoomInto(nestedBlock.state);
      return;
    }

    const block = getBlockAtCanvasPosition(x, y, canvas);
    if (block) {
      const state = entryMap.get(block.id);
      if (state && state.entry.is_directory && state.children && state.children.length > 0) {
        zoomInto(state);
      }
    }
  });
}

// ============================================================================
// Navigation - Zoom into existing data (no rescan)
// ============================================================================

// Zoom into an entry's children without rescanning
function zoomInto(state: EntryState) {
  if (!state.children || state.children.length === 0) return;

  // Save current view to stack
  viewStack.push({
    path: currentPath,
    entries: entryStates,
    parentEntry: state
  });

  // Update current view to show children
  currentPath = state.entry.path;
  entryStates = state.children;

  updateBackButton();
  updateGpuBlocks();
  updateStatsDisplay();

  // Trigger animation
  if (useCanvas2D) {
    requestAnimationFrame(renderCanvas2D);
  }
}

// Go back to previous view level
function goBack() {
  if (viewStack.length > 0) {
    const prevView = viewStack.pop()!;
    currentPath = prevView.path;
    entryStates = prevView.entries;

    updateBackButton();
    updateGpuBlocks();
    updateStatsDisplay();

    if (useCanvas2D) {
      requestAnimationFrame(renderCanvas2D);
    }
  }
}

function updateBackButton() {
  const pathDisplay = document.getElementById("current-path");
  if (pathDisplay && viewStack.length > 0) {
    pathDisplay.innerHTML = `<span style="cursor:pointer;opacity:0.7;margin-right:8px" onclick="window.goBack()">← Back</span> ${currentPath}`;
  } else if (pathDisplay) {
    pathDisplay.textContent = currentPath;
  }
}

(window as unknown as { goBack: typeof goBack }).goBack = goBack;

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" || e.key === "Backspace") {
    e.preventDefault();
    goBack();
  }
});

// ============================================================================
// Scanning - Streaming Progressive Display
// ============================================================================

async function cancelScan() {
  if (!isScanning) return;
  try {
    await invoke("cancel_scan");
  } catch (e) {
    console.error("Error cancelling scan:", e);
  }
}

async function rescanDisk() {
  pathHistory = [];
  viewStack = [];  // Reset zoom navigation
  rootScanResult = [];
  await scanDirectory("/");
}

// Directories to skip
const SKIP_DIRS = new Set(['.Spotlight-V100', '.fseventsd', '.Trashes', '.vol', '.DocumentRevisions-V100']);

// Map to track streaming entry states by name
let streamingEntryMap: Map<string, EntryState> = new Map();

// Streaming dir-scanned event payload type
interface DirScannedPayload {
  name: string;
  size: number;
  files: number;
  dirs: number;
  children: Array<{
    name: string;
    size: number;
    is_dir: boolean;
    file_count: number;
  }>;
  progress: number;
  total_bytes: number;
  throughput_gbps: number;
}

// Main scan function - streams blocks during scan with progressive size updates
async function scanDirectory(path: string) {
  currentPath = path;
  isScanning = true;
  scanStartTime = performance.now();

  // Reset smoothing state
  smoothedThroughput = 0;
  lastBytes = 0;
  lastTime = 0;

  const output = document.getElementById("output");
  const pathDisplay = document.getElementById("current-path");
  const scanBtn = document.getElementById("scan-btn") as HTMLButtonElement;
  const cancelBtn = document.getElementById("cancel-btn") as HTMLButtonElement;

  if (scanBtn) scanBtn.disabled = true;
  if (cancelBtn) cancelBtn.disabled = false;
  if (pathDisplay) pathDisplay.textContent = path;
  if (output) output.textContent = "Scanning disk...";

  // Reset state
  entryStates = [];
  entryMap.clear();
  gpuBlocks = [];
  animatedBlocks = [];
  streamingEntryMap.clear();
  progressState = { dirs: 0, files: 0, bytes: 0, currentPath: "" };

  showProgress();

  // Start animation loop
  if (useCanvas2D) {
    requestAnimationFrame(renderCanvas2D);
  }

  try {
    console.log(`Starting streaming scan of ${path}`);

    // PHASE 1: Get immediate directory listing to show placeholders
    const immediateEntries = await invoke<ScanEntry[]>("list_dir", { path });
    console.log(`Got ${immediateEntries.length} immediate entries`);

    // Filter and create initial entry states with 'pending' status
    const filtered = immediateEntries.filter(e => !SKIP_DIRS.has(e.name));

    entryStates = filtered.map(entry => {
      const state: EntryState = {
        entry: {
          path: entry.path,
          name: entry.name,
          size: entry.is_directory ? 1 : entry.size,  // Placeholder size for dirs
          is_directory: entry.is_directory,
          is_symlink: entry.is_symlink,
          child_count: entry.child_count,
        },
        scanState: entry.is_directory ? 'pending' as const : 'complete' as const,
        depth: 0,
      };
      // Track by name for streaming updates
      streamingEntryMap.set(entry.name, state);
      return state;
    });

    // Show initial blocks immediately
    updateGpuBlocks();
    updateStatsDisplay();

    // PHASE 2: Use streaming scan - blocks update as each directory completes
    console.log(`Starting streaming parallel scan`);

    const result = await invoke<ScanResult>("scan_streaming", { path });

    console.log(`Scan complete: ${result.total_size} bytes, ${result.total_dirs} dirs, ${result.total_files} files, ${result.scan_time_secs.toFixed(2)}s`);

    // Convert final topology tree to EntryStates with N levels of nesting
    entryStates = topologyToEntryStates(result.root, path, 0);

    // Filter out system directories at root level
    entryStates = entryStates.filter(s => !SKIP_DIRS.has(s.entry.name));

    // Save root result for navigation
    rootScanResult = entryStates;

    // Update final progress state
    progressState = {
      dirs: result.total_dirs,
      files: result.total_files,
      bytes: result.total_size,
      currentPath: path
    };

    // Final display update with animation
    updateGpuBlocks();
    updateStatsDisplay();
    updateProgressDisplay();

    // Check threshold
    const coverage = diskInfo.used > 0 ? (result.total_size / diskInfo.used) : 0;
    const thresholdMet = coverage >= CONFIG.MIN_COVERAGE_THRESHOLD;

    const elapsed = result.scan_time_secs;
    const throughput = result.throughput_gbps;

    if (output) {
      output.textContent = `${fmtNumber(entryStates.length)} items │ ${fmt(result.total_size)} │ ${elapsed.toFixed(1)}s │ ${throughput.toFixed(1)} GB/s${thresholdMet ? ' │ ✓ threshold met' : ''}`;
    }

    console.log(`Coverage: ${(coverage * 100).toFixed(1)}%, Threshold (${CONFIG.MIN_COVERAGE_THRESHOLD * 100}%): ${thresholdMet ? 'MET' : 'NOT MET'}`);

  } catch (e) {
    console.error("Scan error:", e);
    if (output) output.textContent = "Error: " + String(e);
  } finally {
    isScanning = false;
    hideProgress();
    if (scanBtn) scanBtn.disabled = false;
    if (cancelBtn) cancelBtn.disabled = true;

    // Keep rendering for smooth animation completion
    if (useCanvas2D) {
      requestAnimationFrame(renderCanvas2D);
    }
  }
}

// ============================================================================
// Event Listeners
// ============================================================================

let lastProgressUpdate = 0;
const PROGRESS_THROTTLE_MS = CONFIG.PROGRESS_UPDATE_INTERVAL_MS;

async function setupProgressListener() {
  // Listen for scan-progress events (stats updates)
  await listen<ProgressPayload>("scan-progress", (event) => {
    const now = performance.now();
    if (now - lastProgressUpdate < PROGRESS_THROTTLE_MS) return;
    lastProgressUpdate = now;

    progressState = {
      dirs: event.payload.dirs,
      files: event.payload.files,
      bytes: event.payload.bytes,
      currentPath: event.payload.current || "",
    };

    requestAnimationFrame(() => {
      updateProgressDisplay();
      updateStatsDisplay();
      if (useCanvas2D) renderCanvas2D();
    });
  });

  // Listen for dir-scanned events (streaming block updates)
  await listen<DirScannedPayload>("dir-scanned", (event) => {
    const { name, size, files, dirs, children, progress, total_bytes, throughput_gbps } = event.payload;

    // Find and update the entry in our current states
    const existingState = streamingEntryMap.get(name);

    if (existingState) {
      // Update size with real scanned value
      existingState.entry.size = size;
      existingState.entry.child_count = files + dirs;
      existingState.scanState = 'complete';

      // Add children for nested display
      if (children && children.length > 0) {
        existingState.children = children.map(child => ({
          entry: {
            path: `${existingState.entry.path}/${child.name}`,
            name: child.name,
            size: child.size,
            is_directory: child.is_dir,
            is_symlink: false,
            child_count: child.is_dir ? child.file_count : undefined,
          },
          scanState: 'complete' as const,
          depth: 1,
        }));
      }

      // Update progress state
      progressState = {
        dirs: dirs,
        files: files,
        bytes: total_bytes,
        currentPath: name,
      };

      // Recalculate smoothed throughput
      smoothedThroughput = CONFIG.THROUGHPUT_SMOOTHING * smoothedThroughput +
                           (1 - CONFIG.THROUGHPUT_SMOOTHING) * throughput_gbps;

      // Trigger visual update - blocks will animate to new positions based on updated sizes
      requestAnimationFrame(() => {
        updateGpuBlocks();
        updateProgressDisplay();
        updateStatsDisplay();
        if (useCanvas2D) renderCanvas2D();
      });

      console.log(`Streamed: ${name} = ${fmt(size)} (${Math.round(progress * 100)}% complete)`);
    }
  });
}

// ============================================================================
// Initialization
// ============================================================================

document.addEventListener("DOMContentLoaded", async () => {
  const output = document.getElementById("output");
  const stats = document.getElementById("stats");
  const scanBtn = document.getElementById("scan-btn");
  const cancelBtn = document.getElementById("cancel-btn");

  if (!output || !stats) {
    document.body.innerHTML = "<h1 style='color:red;padding:20px'>ERROR: DOM elements not found</h1>";
    return;
  }

  if (scanBtn) scanBtn.addEventListener("click", rescanDisk);
  if (cancelBtn) {
    cancelBtn.addEventListener("click", cancelScan);
    (cancelBtn as HTMLButtonElement).disabled = true;
  }

  window.addEventListener("resize", handleResize);

  output.textContent = "Initializing...";
  stats.textContent = "Getting disk info...";

  // Get disk info
  try {
    const [total, used, free] = await invoke<[number, number, number]>("get_disk_info");
    diskInfo = { total, used, free };
    console.log("Disk info:", fmt(total), "total,", fmt(used), "used,", fmt(free), "free");
    stats.textContent = `💾 ${fmt(used)} / ${fmt(total)} (${Math.round(used/total*100)}% used)`;
  } catch (e) {
    console.warn("Failed to get disk info:", e);
  }

  const gpuOk = await initGpu();
  if (!gpuOk) {
    output.textContent = "Renderer not available";
    return;
  }

  await setupProgressListener();

  // Start full disk scan
  try {
    output.textContent = "Scanning entire disk (parallel hierarchical)...";
    console.log("Starting full disk scan from /");
    await scanDirectory("/");
  } catch (e) {
    console.error("Scan error:", e);
    output.textContent = "Error: " + String(e);
  }
});
