import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { TreemapBlock, calculateTreemapLayout } from "./gpu-treemap";

// ============================================================================
// Types
// ============================================================================

interface Entry {
  path: string;
  name: string;
  size: number;
  is_directory: boolean;
  is_symlink: boolean;
  unreadable?: boolean;
  child_count?: number;
}

interface TopologyNode {
  name: string;
  path: string;
  is_aggregated: boolean;
  unreadable: boolean;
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
  skipped_mounts: number;
  skipped_cloud_folders: number;
  cancelled: boolean;
}

interface EntryState {
  entry: Entry;
  scanState: 'pending' | 'scanning' | 'complete';
  children?: EntryState[];  // Nested children for hierarchical view
  depth: number;
}

interface ProgressPayload {
  dirs_scanned: number;
  files_found: number;
  bytes_found: number;
  current_path: string;
}

// ============================================================================
// Configuration
// ============================================================================

const CONFIG = {
  // Scan settings
  MAX_NESTED_DEPTH: 4,           // N layers deep for visualization

  // Visual settings
  MAX_CHILDREN_PER_LEVEL: 20,    // Max items per hierarchy level
  MIN_BLOCK_SIZE_PX: 40,         // Minimum block size to show children

  // Performance settings
  MAX_OVERVIEW_BLOCKS: 96,
  RESULTS_PER_PAGE: 120,
  ANIMATION_SPEED: 0.12,

  // Smoothing for stable metrics
  THROUGHPUT_SMOOTHING: 0.9,     // Exponential moving average factor
};

// ============================================================================
// State
// ============================================================================

let currentPath = "";
let isScanning = false;
let scanId = 0;
let resultPage = 0;
let unshared = false;
let scanStatus = "";
let entryStates: EntryState[] = [];

// View stack for zoom navigation (no rescan needed)
interface ViewState {
  path: string;
  entries: EntryState[];
  status: string;
  query: string;
  page: number;
}
let viewStack: ViewState[] = [];

// Disk info (total, used, free)
let diskInfo = {
  total: 0,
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

let gpuBlocks: TreemapBlock[] = [];
let entryMap: Map<number, EntryState> = new Map();

// Canvas 2D fallback
let canvas2d: CanvasRenderingContext2D | null = null;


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
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KiB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MiB";
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GiB";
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
  const viewSize = entryStates.reduce((sum, state) => sum + state.entry.size, 0);
  const measured = isScanning ? progressState.bytes : viewSize;
  const metric = unshared ? "unshared" : "allocated";
  const disk = diskInfo.total > 0 ? `${fmt(diskInfo.free)} free of ${fmt(diskInfo.total)}` : "";
  const detail = isScanning
    ? `${fmtNumber(progressState.dirs)} folders · ${fmtNumber(progressState.files)} files · ${calculateSmoothedThroughput(measured, performance.now()).toFixed(1)} GB/s`
    : `${fmtNumber(entryStates.length)} items shown`;
  stats.textContent = [disk, `${fmt(measured)} ${metric}`, detail].filter(Boolean).join("  ·  ");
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
  const label = document.getElementById("progress-label");
  const detail = document.getElementById("progress-detail");
  if (label) label.textContent = `${fmt(progressState.bytes)} scanned`;
  if (detail) {
    const path = progressState.currentPath;
    detail.textContent = path.length > 60 ? "…" + path.slice(-60) : path;
    detail.title = path;
  }
}

// ============================================================================
// Topology to EntryState Conversion
// ============================================================================

function topologyToEntryStates(node: TopologyNode, depth: number): EntryState[] {
  if (depth > CONFIG.MAX_NESTED_DEPTH) return [];

  const states: EntryState[] = [];

  const sortedChildren = [...node.children].sort((a, b) => b.size - a.size);

  for (const child of sortedChildren) {
    const childPath = child.is_aggregated ? "" : child.path;

    const state: EntryState = {
      entry: {
        path: childPath,
        name: child.name,
        size: child.size,
        is_directory: child.is_dir,
        is_symlink: false,
        unreadable: child.unreadable,
        child_count: child.is_dir ? child.file_count : undefined,
      },
      scanState: 'complete',
      depth,
    };

    // Recursively add children for directories
    if (child.is_dir && child.children.length > 0) {
      state.children = topologyToEntryStates(child, depth + 1);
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

function updateTreemap() {
  if (!canvas2d) return;
  entryMap.clear();
  const sorted = [...entryStates].sort((a, b) => b.entry.size - a.entry.size);
  const shown = sorted.slice(0, CONFIG.MAX_OVERVIEW_BLOCKS);
  const rest = sorted.slice(CONFIG.MAX_OVERVIEW_BLOCKS);
  const remainingBytes = rest.reduce((sum, state) => sum + state.entry.size, 0);
  if (rest.length && (remainingBytes > 0 || !shown.some(state => state.entry.size > 0))) {
    shown.push({
      entry: { name: `${fmtNumber(rest.length)} more items`, path: "", size: remainingBytes, is_directory: false, is_symlink: false },
      scanState: "complete",
      depth: 0,
    });
  }
  const hasBytes = shown.some(({entry}) => entry.size > 0);
  const items = shown.flatMap((state, id) => {
    if (hasBytes && state.entry.size === 0) return [];
    entryMap.set(id, state);
    return [{ size: hasBytes ? state.entry.size : 1, id }];
  });
  const total = items.reduce((sum, item) => sum + item.size, 0);
  gpuBlocks = calculateTreemapLayout(items, 0, 0, 1, 1, total, 0).map(block => ({
    ...block,
    color: getScanStateColor(entryMap.get(block.id)!),
  }));
  updateAnimatedBlocks();
  requestCanvasFrame();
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
    requestCanvasFrame();
  }
}

// ============================================================================
// Canvas setup
// ============================================================================

let animationFrameId: number | null = null;

function requestCanvasFrame() {
  if (animationFrameId !== null) return;
  animationFrameId = requestAnimationFrame(() => {
    animationFrameId = null;
    renderCanvas2D();
  });
}

function initCanvas(): boolean {
  const canvas = document.querySelector<HTMLCanvasElement>("#treemap-canvas");
  if (!canvas) return false;
  canvas2d = canvas.getContext("2d");
  if (!canvas2d) return false;
  setupCanvasEvents(canvas);
  new ResizeObserver(handleResize).observe(canvas);
  window.addEventListener("resize", handleResize);
  lastRenderTime = performance.now();
  handleResize();
  return true;
}

function handleResize() {
  const canvas = canvas2d?.canvas;
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const width = Math.max(1, Math.round(rect.width * dpr));
  const height = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width === width && canvas.height === height) return;
  canvas.width = width;
  canvas.height = height;
  updateTreemap();
}

// ============================================================================
// Tooltip
// ============================================================================

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function showTooltip(state: EntryState, x: number, y: number) {
  const tooltip = document.getElementById("tooltip");
  if (!tooltip) return;

  const entry = state.entry;
  const stateIcon = state.scanState === 'complete' ? '✓' :
                    state.scanState === 'scanning' ? '⏳' : '⋯';
  const hasChildren = state.children && state.children.length > 0;
  const clickHint = hasChildren ? '<div style="color:#4ade80;font-size:11px;margin-top:4px">Click to zoom in →</div>' : '';

  tooltip.innerHTML = `
    <div class="tooltip-name">${entry.is_directory ? "📁" : "📄"} ${escapeHtml(entry.name)} <span class="tooltip-state">${stateIcon}</span></div>
    <div class="tooltip-size">${fmt(entry.size)}</div>
    ${entry.path ? `<div class="tooltip-path">${escapeHtml(entry.path)}</div>` : ""}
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
    <div class="tooltip-name">${entry.is_directory ? "📁" : "📄"} ${escapeHtml(entry.name)} <span class="tooltip-state">${stateIcon}</span></div>
    <div class="tooltip-size">${fmt(entry.size)}</div>
    <div class="tooltip-path" style="opacity:0.6;font-size:10px">in ${escapeHtml(nestedBlock.parentName)}/</div>
    ${entry.path ? `<div class="tooltip-path">${escapeHtml(entry.path)}</div>` : ""}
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

function getBlockAtCanvasPosition(x: number, y: number): AnimatedBlock | undefined {
  for (let index = animatedBlocks.length - 1; index >= 0; index--) {
    const block = animatedBlocks[index];
    if (x >= block.currentX && x <= block.currentX + block.currentW &&
        y >= block.currentY && y <= block.currentY + block.currentH) return block;
  }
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

    const block = getBlockAtCanvasPosition(x, y);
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
    if (nestedBlock && nestedBlock.state.entry.is_directory) {
      zoomInto(nestedBlock.state);
      return;
    }

    const block = getBlockAtCanvasPosition(x, y);
    if (block) {
      const state = entryMap.get(block.id);
      if (state && state.entry.is_directory) {
        zoomInto(state);
      }
    }
  });
}

// ============================================================================
// Navigation and scanning
// ============================================================================

function showCurrentView() {
  const path = document.getElementById("current-path");
  if (path) path.textContent = currentPath;
  const back = document.getElementById("back-btn") as HTMLButtonElement;
  back.disabled = isScanning || viewStack.length === 0;
  const output = document.getElementById("output");
  if (output) output.textContent = scanStatus;
  updateTreemap();
  updateInventoryList();
  updateStatsDisplay();
}

async function zoomInto(state: EntryState) {
  if (isScanning || !state.entry.is_directory || !state.entry.path) return;
  const filter = document.querySelector<HTMLInputElement>("#filter")!;
  viewStack.push({ path: currentPath, entries: entryStates, status: scanStatus, query: filter.value, page: resultPage });
  filter.value = "";
  resultPage = 0;
  if (state.children?.length && state.children.every(child => child.entry.path)) {
    currentPath = state.entry.path;
    entryStates = state.children;
    scanStatus = "";
    showCurrentView();
  } else {
    await scanDirectory(state.entry.path);
  }
}

function goBack() {
  if (isScanning) return;
  const previous = viewStack.pop();
  if (!previous) return;
  currentPath = previous.path;
  entryStates = previous.entries;
  scanStatus = previous.status;
  document.querySelector<HTMLInputElement>("#filter")!.value = previous.query;
  resultPage = previous.page;
  showCurrentView();
}

function updateInventoryList() {
  const rows = document.getElementById("inventory-rows");
  const filter = document.getElementById("filter") as HTMLInputElement;
  if (!rows || !filter) return;
  const query = filter.value.trim().toLocaleLowerCase();
  const states = entryStates.filter(({ entry }) => entry.name.toLocaleLowerCase().includes(query));
  states.sort((a, b) => b.entry.size - a.entry.size);
  const fragment = document.createDocumentFragment();
  const perPage = CONFIG.RESULTS_PER_PAGE;
  const pages = Math.max(1, Math.ceil(states.length / perPage));
  resultPage = Math.min(resultPage, pages - 1);
  const start = resultPage * perPage;
  const pager = document.querySelector<HTMLElement>("#result-pager")!;
  pager.hidden = pages <= 1;
  document.querySelector<HTMLButtonElement>("#results-prev")!.disabled = resultPage === 0;
  document.querySelector<HTMLButtonElement>("#results-next")!.disabled = resultPage >= pages - 1;
  document.querySelector("#result-range")!.textContent = `${fmtNumber(start + 1)}–${fmtNumber(Math.min(start + perPage, states.length))} of ${fmtNumber(states.length)}`;
  for (const state of states.slice(start, start + perPage)) {
    const { entry } = state;
    const row = document.createElement("li");
    const name = document.createElement(entry.is_directory ? "button" : "span");
    name.textContent = entry.name;
    name.title = entry.path;
    name.className = "inventory-name";
    if (name instanceof HTMLButtonElement) {
      name.disabled = isScanning;
      name.addEventListener("click", () => void zoomInto(state));
    }
    const size = document.createElement("span");
    size.className = "inventory-size";
    size.textContent = entry.unreadable ? "Unavailable" : state.scanState === "pending" ? "—" : fmt(entry.size);
    row.append(name, size);
    if (entry.path) {
      const reveal = document.createElement("button");
      reveal.className = "reveal-btn";
      reveal.textContent = "Reveal";
      reveal.setAttribute("aria-label", `Reveal ${entry.name} in Finder`);
      reveal.addEventListener("click", async () => {
        try {
          await invoke("reveal_in_finder", { path: entry.path });
        } catch (error) {
          const output = document.getElementById("output");
          if (output) output.textContent = String(error);
        }
      });
      row.append(reveal);
    }
    fragment.append(row);
  }
  rows.replaceChildren(fragment);
  rows.hidden = states.length === 0;
}

interface DirScannedPayload {
  scan_id: number;
  path: string;
  name: string;
  size: number;
  files: number;
  pending_hard_links: boolean;
  unreadable: boolean;
  children: TopologyNode[];
}

let streamingEntryMap = new Map<string, EntryState>();

async function scanDirectory(path: string) {
  if (isScanning) return;
  const id = ++scanId;
  currentPath = path;
  isScanning = true;
  resultPage = 0;
  scanStatus = "Scanning…";
  smoothedThroughput = lastBytes = lastTime = 0;
  progressState = { dirs: 0, files: 0, bytes: 0, currentPath: path };
  entryStates = [];
  streamingEntryMap.clear();
  animatedBlocks = [];
  const scan = document.getElementById("scan-btn") as HTMLButtonElement;
  const disk = document.getElementById("disk-btn") as HTMLButtonElement;
  const choose = document.getElementById("choose-btn") as HTMLButtonElement;
  const mode = document.getElementById("metric") as HTMLSelectElement;
  const cloud = document.querySelector<HTMLInputElement>("#include-cloud")!;
  const cancel = document.getElementById("cancel-btn") as HTMLButtonElement;
  scan.disabled = disk.disabled = choose.disabled = mode.disabled = cloud.disabled = true;
  const includeCloud = cloud.checked;
  showProgress();
  updateProgressDisplay();
  showCurrentView();
  try {
    const [listing, capacity] = await Promise.all([
      invoke<Entry[]>("list_dir", { path, includeCloud }),
      invoke<[number, number, number]>("get_disk_info", { path }).catch(() => null),
    ]);
    diskInfo = capacity ? { total: capacity[0], free: capacity[2] } : { total: 0, free: 0 };
    entryStates = listing.map((entry) => ({
      entry: unshared && !entry.is_directory ? { ...entry, size: 0 } : entry,
      scanState: entry.is_directory || unshared ? "pending" : "complete",
      depth: 0,
    }));
    streamingEntryMap = new Map(entryStates.map((state) => [state.entry.path, state]));
    showCurrentView();
    const request = invoke<ScanResult>("scan_streaming", { path, unshared, includeCloud, scanId: id });
    cancel.disabled = false;
    const result = await request;
    currentPath = result.root.path;
    entryStates = topologyToEntryStates(result.root, 0);
    const details = [
      result.cancelled ? "Cancelled · partial results" : "Scan complete",
      `${fmt(result.total_size)} ${unshared ? "unshared" : "allocated"}`,
      `${result.scan_time_secs.toFixed(1)}s`,
    ];
    if (result.errors) details.push(`${fmtNumber(result.errors)} read or measurement errors`);
    if (result.skipped_mounts) details.push(`${fmtNumber(result.skipped_mounts)} mount entries skipped`);
    if (result.skipped_cloud_folders) details.push(`${fmtNumber(result.skipped_cloud_folders)} cloud folders skipped`);
    scanStatus = details.join(" · ");
  } catch (error) {
    scanStatus = `Scan failed · ${String(error)}`;
  } finally {
    isScanning = false;
    scan.disabled = disk.disabled = choose.disabled = mode.disabled = cloud.disabled = false;
    cancel.disabled = true;
    hideProgress();
    showCurrentView();
  }
}

async function setupProgressListener() {
  await listen<{scan_id: number; progress: ProgressPayload}>("scan-progress", ({ payload }) => {
    if (!isScanning || payload.scan_id !== scanId) return;
    const {progress} = payload;
    progressState = {
      dirs: progress.dirs_scanned,
      files: progress.files_found,
      bytes: progress.bytes_found,
      currentPath: progress.current_path,
    };
    updateProgressDisplay();
    updateStatsDisplay();
  });
  await listen<DirScannedPayload>("dir-scanned", ({ payload }) => {
    if (!isScanning || payload.scan_id !== scanId) return;
    let state = streamingEntryMap.get(payload.path);
    if (!state) {
      state = { entry: { path: payload.path, name: payload.name, size: 0, is_directory: true, is_symlink: false }, scanState: "pending", depth: 0 };
      streamingEntryMap.set(payload.path, state);
      entryStates.push(state);
    }
    state.entry.size = payload.size;
    state.entry.unreadable = payload.unreadable;
    state.entry.child_count = payload.files;
    state.scanState = payload.pending_hard_links ? "scanning" : "complete";
    state.children = topologyToEntryStates({ ...payload, path: state.entry.path, is_aggregated: false, is_dir: true, file_count: payload.files }, 1);
    if (!resultsFramePending) {
      resultsFramePending = true;
      requestAnimationFrame(() => {
        resultsFramePending = false;
        if (!isScanning || payload.scan_id !== scanId) return;
        updateTreemap();
        updateInventoryList();
      });
    }
  });
}

let resultsFramePending = false;

document.addEventListener("DOMContentLoaded", async () => {
  const output = document.getElementById("output")!;
  const mode = document.getElementById("metric") as HTMLSelectElement;
  const filter = document.querySelector<HTMLInputElement>("#filter")!;
  document.getElementById("scan-btn")?.addEventListener("click", () => void scanDirectory(currentPath));
  document.getElementById("disk-btn")?.addEventListener("click", () => {
    viewStack = [];
    filter.value = "";
    void scanDirectory("/");
  });
  document.getElementById("choose-btn")?.addEventListener("click", async () => {
    try {
      const path = await open({ directory: true, multiple: false });
      if (typeof path === "string" && !isScanning) {
        viewStack = [];
        filter.value = "";
        await scanDirectory(path);
      }
    } catch (error) {
      output.textContent = String(error);
    }
  });
  document.getElementById("cancel-btn")?.addEventListener("click", async (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    button.disabled = true;
    try {
      if (!(await invoke<boolean>("cancel_scan", { scanId })) && isScanning) button.disabled = false;
    } catch (error) {
      output.textContent = String(error);
    }
  });
  document.getElementById("back-btn")?.addEventListener("click", goBack);
  filter.addEventListener("input", () => {
    resultPage = 0;
    updateInventoryList();
  });
  for (const [id, step] of [["results-prev", -1], ["results-next", 1]] as const) {
    document.getElementById(id)?.addEventListener("click", () => {
      resultPage += step;
      updateInventoryList();
      document.getElementById("inventory-rows")!.scrollTop = 0;
    });
  }
  mode.addEventListener("change", () => {
    unshared = mode.value === "unshared";
    viewStack = [];
    void scanDirectory(currentPath);
  });
  document.getElementById("include-cloud")?.addEventListener("change", () => {
    viewStack = [];
    void scanDirectory(currentPath);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !isScanning) goBack();
  });
  try {
    if (!initCanvas()) output.textContent = "Treemap renderer unavailable";
    await setupProgressListener();
    await scanDirectory("/");
  } catch (error) {
    output.textContent = `Could not start DiskInventoryY · ${String(error)}`;
  }
});
