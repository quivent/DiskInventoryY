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

interface EntryState {
  entry: Entry;
  scanState: 'pending' | 'scanning' | 'complete';
  children?: EntryState[];  // Nested children for hierarchical view
}

interface ProgressPayload {
  dirs: number;
  files: number;
  bytes: number;
  current: string;
}

// ============================================================================
// State
// ============================================================================

let currentPath = "";
let isScanning = false;
let pathHistory: string[] = [];
let entryStates: EntryState[] = [];
let scanStartTime = 0;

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

// Debug logging (enable via console: window.__DEBUG = true)
function debugLog(msg: string) {
  if ((window as any).__DEBUG) {
    console.log(`[DiskInventoryY] ${msg}`);
  }
}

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

function calculateThroughput(bytes: number, startTime: number): number {
  const elapsedSec = (performance.now() - startTime) / 1000;
  return elapsedSec > 0 ? bytes / elapsedSec / 1e9 : 0;
}

// ============================================================================
// UI Updates
// ============================================================================

function updateStatsDisplay() {
  const stats = document.getElementById("stats");
  if (!stats) return;

  const scannedSize = entryStates.reduce((sum, e) => sum + e.entry.size, 0);
  const elapsed = scanStartTime > 0 ? (performance.now() - scanStartTime) / 1000 : 0;
  const throughput = calculateThroughput(progressState.bytes || scannedSize, scanStartTime);

  // Disk info - always show
  const diskTotal = diskInfo.total > 0 ? fmt(diskInfo.total) : '...';
  const diskUsed = diskInfo.used > 0 ? fmt(diskInfo.used) : '...';
  const diskFree = diskInfo.free > 0 ? fmt(diskInfo.free) : '...';
  const usedPercent = diskInfo.total > 0 ? Math.round((diskInfo.used / diskInfo.total) * 100) : 0;

  if (isScanning) {
    // During scan: show disk info + scan progress
    const scannedPercent = diskInfo.used > 0 ? Math.round((scannedSize / diskInfo.used) * 100) : 0;
    stats.innerHTML = `
      <span class="disk-info">💾 ${diskUsed} / ${diskTotal} (${usedPercent}%)</span>
      <span class="scan-progress">📊 ${fmt(scannedSize)} scanned (${scannedPercent}%)</span>
      <span><strong>${fmtNumber(progressState.dirs)}</strong> dirs</span>
      <span><strong>${elapsed.toFixed(1)}s</strong></span>
      <span class="throughput"><strong>${throughput.toFixed(1)} GB/s</strong></span>
    `;
  } else {
    // After scan: show disk info + scanned total
    const scannedPercent = diskInfo.used > 0 ? Math.round((scannedSize / diskInfo.used) * 100) : 0;
    stats.innerHTML = `
      <span class="disk-info">💾 ${diskUsed} / ${diskTotal} (${usedPercent}%)</span>
      <span class="size-stat">📁 <strong>${fmt(scannedSize)}</strong> (${scannedPercent}% of used)</span>
      <span><strong>${fmtNumber(entryStates.length)}</strong> items</span>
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

  // Use bytes scanned vs disk used for progress
  const scannedSize = entryStates.reduce((sum, e) => sum + e.entry.size, 0);
  const percent = diskInfo.used > 0 ? Math.min(100, (scannedSize / diskInfo.used) * 100) : 0;

  if (bar) bar.style.width = `${percent}%`;
  if (percentEl) percentEl.textContent = `${Math.round(percent)}%`;
  if (labelEl) labelEl.textContent = `${fmt(scannedSize)} of ${fmt(diskInfo.used)}`;
  if (detailEl) {
    // Truncate path for display
    const path = progressState.currentPath;
    const maxLen = 50;
    const display = path.length > maxLen ? "..." + path.slice(-maxLen) : path;
    detailEl.textContent = display;
    detailEl.title = path;
  }
}

// ============================================================================
// Treemap Rendering
// ============================================================================

function getScanStateColor(state: EntryState): [number, number, number, number] {
  const baseColor = sizeToColor(state.entry.size);

  switch (state.scanState) {
    case 'pending':
      // Dimmed blue (consistent with palette)
      return [0.15, 0.25, 0.40, 0.7];
    case 'scanning':
      // Brighter blue pulse
      return [0.20, 0.45, 0.75, 1.0];
    case 'complete':
      return baseColor;
  }
}

function sizeToColor(size: number): [number, number, number, number] {
  const GB = 1024 * 1024 * 1024;
  const MB = 1024 * 1024;

  // Shades of blue - darker/more saturated for larger sizes (toned down)
  if (size >= 10 * GB) return [0.08, 0.20, 0.50, 1.0];      // Deep navy - 10GB+
  if (size >= GB) return [0.12, 0.32, 0.58, 1.0];           // Dark blue - 1GB+
  if (size >= 100 * MB) return [0.18, 0.40, 0.65, 1.0];     // Medium blue - 100MB+
  if (size >= MB) return [0.25, 0.48, 0.70, 1.0];           // Sky blue - 1MB+
  return [0.35, 0.55, 0.75, 1.0];                           // Muted blue - <1MB
}

function updateGpuBlocks() {
  if (!gpu && !useCanvas2D) return;

  entryMap.clear();

  // Sort: completed items first (by size), then scanning, then pending
  const sorted = [...entryStates].sort((a, b) => {
    if (a.scanState === 'complete' && b.scanState !== 'complete') return -1;
    if (a.scanState !== 'complete' && b.scanState === 'complete') return 1;
    return b.entry.size - a.entry.size;
  });

  // Debug: check .cache in sorted array
  const cacheState = sorted.find(s => s.entry.name === '.cache');
  if (cacheState) {
    console.log(`UPDATE: .cache in sorted, children=${cacheState.children?.length}`);
  }

  const items = sorted.map((e, i) => {
    entryMap.set(i, e);
    // Use minimum size of 1 for pending items so they still appear
    return { size: Math.max(1, e.entry.size), id: i };
  });

  const total = items.reduce((sum, i) => sum + i.size, 0);

  // Calculate layout with custom colors based on scan state
  const baseBlocks = calculateTreemapLayout(items, 0, 0, 1, 1, total, 0);

  // Override colors based on scan state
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
  path: string; // Track by path for stable identity across re-sorts
}

let animatedBlocks: AnimatedBlock[] = [];
let lastRenderTime = 0;
const ANIMATION_SPEED = 0.15; // Lerp factor

function lerp(current: number, target: number, factor: number): number {
  return current + (target - current) * factor;
}

function updateAnimatedBlocks() {
  const canvas = canvas2d?.canvas;
  if (!canvas) return;

  // Create or update animated blocks - track by PATH for stable identity
  const newAnimated: AnimatedBlock[] = [];

  for (const block of gpuBlocks) {
    const state = entryMap.get(block.id);
    const path = state?.entry.path || `block-${block.id}`;

    // Find existing block by PATH (not id) - this prevents horizontal sliding on re-sort
    const existing = animatedBlocks.find(ab => ab.path === path);
    const targetX = block.x * canvas.width;
    const targetY = block.y * canvas.height;
    const targetW = block.width * canvas.width;
    const targetH = block.height * canvas.height;

    if (existing) {
      // Update existing block with new targets - only size changes, position is stable
      existing.id = block.id; // Update id for rendering
      existing.targetX = targetX;
      existing.targetY = targetY;
      existing.targetW = targetW;
      existing.targetH = targetH;
      existing.color = block.color;
      newAnimated.push(existing);
    } else {
      // New block - start at target position with small size (grow in place)
      newAnimated.push({
        targetX, targetY, targetW, targetH,
        currentX: targetX, currentY: targetY, // Start at correct position
        currentW: 4, currentH: 4, // Just grow from small
        color: block.color,
        id: block.id,
        path,
      });
    }
  }

  animatedBlocks = newAnimated;
}

// Draw a single block with optional nested children
function drawBlock(
  ctx: CanvasRenderingContext2D,
  x: number, y: number, w: number, h: number,
  state: EntryState | undefined,
  pulsePhase: number,
  depth: number = 0
) {
  if (w < 2 || h < 2) return;

  let [r, g, b, a] = state ? getScanStateColor(state) : [0.3, 0.5, 0.8, 1.0];

  // Apply pulse effect for scanning blocks
  if (state?.scanState === 'scanning') {
    a = a * pulsePhase;
  }

  // Make nested blocks lighter for contrast against parent
  if (depth > 0) {
    r = Math.min(1, r * 1.3);
    g = Math.min(1, g * 1.3);
    b = Math.min(1, b * 1.2);
  }

  // Block fill with gradient effect
  const gradient = ctx.createLinearGradient(x, y, x, y + h);
  gradient.addColorStop(0, `rgba(${Math.round(r*255)}, ${Math.round(g*255)}, ${Math.round(b*255)}, ${a})`);
  gradient.addColorStop(1, `rgba(${Math.round(r*180)}, ${Math.round(g*180)}, ${Math.round(b*180)}, ${a * 0.9})`);
  ctx.fillStyle = gradient;
  ctx.fillRect(x + 1, y + 1, w - 2, h - 2);

  // Check if this block has nested children
  const hasChildren = state?.children && state.children.length > 0;
  const headerHeight = (w > 60 && h > 50) ? 28 : 0; // Space for label

  // Draw nested children if this is a directory with children and block is large enough
  // We need sufficient space for the header (28px if block is big enough) plus child content
  const minSizeForChildren = 80; // Minimum block size to attempt drawing children

  if (hasChildren && w > minSizeForChildren && h > minSizeForChildren && depth < 3) {
    const children = state!.children!;
    const padding = 4;
    const childArea = {
      x: x + padding,
      y: y + headerHeight + padding,
      w: w - padding * 2,
      h: h - headerHeight - padding * 2
    };

    // Only draw children if we have meaningful space
    if (childArea.w > 40 && childArea.h > 40) {
      // Draw a subtle inset background for the child area
      ctx.fillStyle = 'rgba(0, 0, 0, 0.15)';
      ctx.fillRect(childArea.x, childArea.y, childArea.w, childArea.h);

      // Use squarified treemap layout for children - sized by actual disk usage
      const childCount = Math.min(children.length, 25); // Limit for performance
      const visibleChildren = children.slice(0, childCount);

      // Calculate total size for treemap proportions
      const totalChildSize = visibleChildren.reduce((sum, c) => sum + Math.max(1, c.entry.size), 0);

      // Create items for treemap calculation (normalized coordinates 0-1)
      const childItems = visibleChildren.map((c, i) => ({
        size: Math.max(1, c.entry.size), // Minimum size of 1 for visibility
        id: i
      }));

      // Calculate treemap layout in normalized coordinates (0-1)
      const childBlocks = calculateTreemapLayout(
        childItems,
        0, 0, 1, 1, // Normalized coordinates
        totalChildSize,
        depth + 1
      );

      // Depth-based color palettes for better visual distinction
      const depthColors: [number, number, number][] = depth === 0
        ? [ // First level children - lighter blues/teals
            [0.35, 0.60, 0.85], [0.30, 0.55, 0.80], [0.40, 0.65, 0.88],
            [0.28, 0.52, 0.78], [0.38, 0.62, 0.82], [0.33, 0.58, 0.84]
          ]
        : [ // Second level children - greens/yellows for contrast
            [0.40, 0.70, 0.50], [0.45, 0.72, 0.45], [0.50, 0.75, 0.52],
            [0.42, 0.68, 0.48], [0.48, 0.73, 0.50], [0.44, 0.70, 0.46]
          ];

      for (let i = 0; i < childBlocks.length; i++) {
        const block = childBlocks[i];
        const childState = visibleChildren[block.id];

        // Convert normalized coordinates to pixel coordinates within child area
        const cx = childArea.x + block.x * childArea.w;
        const cy = childArea.y + block.y * childArea.h;
        const cw = block.width * childArea.w - 2; // 2px gap between blocks
        const ch = block.height * childArea.h - 2;

        if (cw < 4 || ch < 4) continue; // Skip if too small

        // Track nested block for tooltip
        nestedBlocks.push({
          x: cx + 1,
          y: cy + 1,
          w: cw,
          h: ch,
          state: childState,
          parentName: state?.entry.name || ''
        });

        // Color based on size within this level (larger = darker/more saturated)
        const sizeRatio = childState.entry.size / totalChildSize;
        const colorIdx = Math.min(depthColors.length - 1, Math.floor(sizeRatio * 10));
        const baseColor = depthColors[colorIdx % depthColors.length];

        // Adjust brightness based on relative size (larger items slightly darker)
        const brightness = 1.0 - (sizeRatio * 0.3);
        const [cr, cg, cb] = baseColor.map(c => Math.min(1, c * brightness));

        // Draw child block with gradient
        const childGradient = ctx.createLinearGradient(cx, cy, cx, cy + ch);
        childGradient.addColorStop(0, `rgba(${Math.round(cr*255)}, ${Math.round(cg*255)}, ${Math.round(cb*255)}, 1.0)`);
        childGradient.addColorStop(1, `rgba(${Math.round(cr*200)}, ${Math.round(cg*200)}, ${Math.round(cb*200)}, 0.95)`);
        ctx.fillStyle = childGradient;
        ctx.fillRect(cx + 1, cy + 1, cw, ch);

        // Draw child border
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)';
        ctx.lineWidth = 1;
        ctx.strokeRect(cx + 1, cy + 1, cw, ch);

        // Draw child label - name + size
        if (childState && cw > 50 && ch > 30) {
          const entry = childState.entry;

          // Calculate font size based on cell size
          const fontSize = Math.min(14, Math.max(10, Math.floor(Math.min(cw, ch) / 7)));

          // Name with icon
          ctx.font = `bold ${fontSize}px system-ui`;
          const icon = entry.is_directory ? '📁' : '📄';
          let name = entry.name;
          const maxChars = Math.floor((cw - 10) / (fontSize * 0.55));
          if (name.length > maxChars) {
            name = name.substring(0, maxChars - 1) + '…';
          }

          // Draw text with shadow for readability
          ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
          ctx.fillText(`${icon} ${name}`, cx + 5, cy + fontSize + 4);
          ctx.fillStyle = '#fff';
          ctx.fillText(`${icon} ${name}`, cx + 4, cy + fontSize + 3);

          // Show size if there's room
          if (ch > 50 && entry.size > 0) {
            ctx.font = `${fontSize - 1}px system-ui`;
            ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
            ctx.fillText(fmt(entry.size), cx + 4, cy + fontSize * 2 + 6);
          }
        } else if (childState && cw > 25 && ch > 18) {
          // Minimal label for small cells - just truncated name
          const fontSize = Math.max(8, Math.floor(Math.min(cw, ch) / 4));
          ctx.font = `bold ${fontSize}px system-ui`;
          ctx.fillStyle = 'rgba(0, 0, 0, 0.5)';
          const name = childState.entry.name.substring(0, Math.floor(cw / 6));
          ctx.fillText(name, cx + 3, cy + fontSize + 2);
          ctx.fillStyle = '#fff';
          ctx.fillText(name, cx + 2, cy + fontSize + 1);
        }
      }
    }
  }

  // Border
  ctx.strokeStyle = depth === 0 ? "rgba(0, 0, 0, 0.8)" : "rgba(0, 0, 0, 0.5)";
  ctx.lineWidth = depth === 0 ? 1.5 : 1;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

  // Draw label for top-level blocks
  if (depth === 0 && state && w > 60 && h > 40) {
    const entry = state.entry;
    const padding = 6;
    const nameFontSize = Math.min(18, Math.max(12, Math.floor(Math.min(w, h) / 6)));

    ctx.textBaseline = 'top';
    ctx.font = `600 ${nameFontSize}px system-ui, -apple-system, sans-serif`;

    const typeIcon = entry.is_directory ? '📁' : '📄';
    let displayName = entry.name;
    const maxTextWidth = w - padding * 2;

    // Truncate name to fit
    let nameWidth = ctx.measureText(typeIcon + ' ' + displayName).width;
    while (nameWidth > maxTextWidth && displayName.length > 3) {
      displayName = displayName.slice(0, -4) + '…';
      nameWidth = ctx.measureText(typeIcon + ' ' + displayName).width;
    }

    // Draw with shadow
    ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
    ctx.fillText(`${typeIcon} ${displayName}`, x + padding + 1, y + padding + 1);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.fillText(`${typeIcon} ${displayName}`, x + padding, y + padding);

    // Size text
    if (w > 80) {
      const sizeText = fmt(entry.size);
      ctx.font = `500 ${Math.max(10, nameFontSize - 3)}px system-ui`;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.7)';
      ctx.fillText(sizeText, x + padding, y + padding + nameFontSize + 2);
    }
  } else if (depth > 0 && state && w > 35 && h > 25) {
    // Smaller label for nested blocks
    const entry = state.entry;
    const fontSize = Math.min(11, Math.max(8, Math.floor(Math.min(w, h) / 5)));
    ctx.font = `500 ${fontSize}px system-ui`;
    ctx.textBaseline = 'top';

    let displayName = entry.name;
    const maxWidth = w - 6;
    while (ctx.measureText(displayName).width > maxWidth && displayName.length > 2) {
      displayName = displayName.slice(0, -2) + '…';
    }

    ctx.fillStyle = 'rgba(0, 0, 0, 0.5)';
    ctx.fillText(displayName, x + 4, y + 3);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.fillText(displayName, x + 3, y + 2);
  }
}

function renderCanvas2D() {
  if (!canvas2d) return;

  const canvas = canvas2d.canvas;
  const ctx = canvas2d;
  const now = performance.now();
  const dt = Math.min((now - lastRenderTime) / 16.67, 2); // Normalize to 60fps
  lastRenderTime = now;

  // Clear nested blocks for this frame
  nestedBlocks = [];

  // Clear
  ctx.fillStyle = "#0d0d14";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  if (animatedBlocks.length === 0) return;

  const pulsePhase = Math.sin(now / 400) * 0.3 + 0.7;

  // Update and render each block
  for (const block of animatedBlocks) {
    // Animate towards target
    block.currentX = lerp(block.currentX, block.targetX, ANIMATION_SPEED * dt);
    block.currentY = lerp(block.currentY, block.targetY, ANIMATION_SPEED * dt);
    block.currentW = lerp(block.currentW, block.targetW, ANIMATION_SPEED * dt);
    block.currentH = lerp(block.currentH, block.targetH, ANIMATION_SPEED * dt);

    const x = block.currentX;
    const y = block.currentY;
    const w = block.currentW;
    const h = block.currentH;

    const state = entryMap.get(block.id);

    // Draw block with nested children (labels are drawn inside drawBlock)
    drawBlock(ctx, x, y, w, h, state, pulsePhase, 0);
  }

  // Request next frame if animating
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
    if (gpu) {
      gpu.render();
    }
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

  // IMPORTANT: WebGPU doesn't support nested children rendering yet
  // Force Canvas2D for now to get nested subdirectory visualization working
  const forceCanvas2D = true;

  // Try WebGPU first (disabled for nested rendering support)
  if (!forceCanvas2D) {
    try {
      if (navigator.gpu) {
        gpu = await GpuTreemap.create(canvas);
        console.log("Using WebGPU rendering (nested children NOT supported)");
        setupCanvasEvents(canvas);
        startRenderLoop();
        return true;
      }
    } catch (e) {
      console.warn("WebGPU failed:", e);
    }
  }

  // Fallback to Canvas 2D (supports nested children!)
  const ctx = canvas.getContext("2d");
  if (ctx) {
    canvas2d = ctx;
    useCanvas2D = true;
    console.log("Using Canvas2D rendering (nested children SUPPORTED)");
    setupCanvasEvents(canvas);
    // Initial clear to show the canvas is ready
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
    if (gpu) {
      gpu.resize(width, height);
    }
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
  const stateLabel = state.scanState === 'complete' ? '' :
                     state.scanState === 'scanning' ? ' (scanning...)' : ' (pending)';

  tooltip.innerHTML = `
    <div class="tooltip-name">${entry.is_directory ? "📁" : "📄"} ${entry.name} <span class="tooltip-state">${stateIcon}</span></div>
    <div class="tooltip-size">${fmt(entry.size)}${stateLabel}</div>
    ${entry.path ? `<div class="tooltip-path">${entry.path}</div>` : ""}
    ${entry.child_count ? `<div class="tooltip-children">${fmtNumber(entry.child_count)} items</div>` : ""}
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
  const stateLabel = state.scanState === 'complete' ? '' :
                     state.scanState === 'scanning' ? ' (scanning...)' : ' (pending)';

  tooltip.innerHTML = `
    <div class="tooltip-name">${entry.is_directory ? "📁" : "📄"} ${entry.name} <span class="tooltip-state">${stateIcon}</span></div>
    <div class="tooltip-size">${fmt(entry.size)}${stateLabel}</div>
    <div class="tooltip-path" style="opacity:0.6;font-size:10px">in ${nestedBlock.parentName}/</div>
    ${entry.path ? `<div class="tooltip-path">${entry.path}</div>` : ""}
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
  // Check nested blocks (in reverse order for depth priority)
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

    // Check nested blocks first (they're on top)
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

    // Check top-level blocks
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

    const block = getBlockAtCanvasPosition(x, y, canvas);
    if (block) {
      const state = entryMap.get(block.id);
      console.log("Clicked block:", state?.entry.name, "path:", state?.entry.path, "isDir:", state?.entry.is_directory);
      if (state && state.entry.is_directory && state.entry.path) {
        console.log("Navigating to:", state.entry.path);
        navigateTo(state.entry.path);
      }
    }
  });
}

// ============================================================================
// Navigation
// ============================================================================

async function navigateTo(path: string) {
  pathHistory.push(currentPath);
  await scanDirectory(path);
  updateBackButton();
}

function updateBackButton() {
  const pathDisplay = document.getElementById("current-path");
  if (pathDisplay && pathHistory.length > 0) {
    pathDisplay.innerHTML = `<span style="cursor:pointer;opacity:0.7;margin-right:8px" onclick="window.goBack()">← Back</span> ${currentPath}`;
  } else if (pathDisplay) {
    pathDisplay.textContent = currentPath;
  }
}

// Expose goBack to window for onclick
(window as unknown as { goBack: typeof goBack }).goBack = goBack;

async function goBack() {
  if (pathHistory.length > 0) {
    const prevPath = pathHistory.pop()!;
    await scanDirectory(prevPath);
    updateBackButton();
  }
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" || e.key === "Backspace") {
    e.preventDefault();
    goBack();
  }
});

// ============================================================================
// Scanning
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
  await scanDirectory("/");
}

// Fill in sizes for nested child directories (they're already listed, just need sizes)
async function loadChildSizesInBackground(directories: EntryState[]) {
  // Sort by size descending - load biggest first since they're most visible
  const sorted = [...directories].sort((a, b) => b.entry.size - a.entry.size);

  for (const state of sorted) {
    if (!state.children || state.children.length === 0) continue;

    // Get sizes for child directories that are still pending
    const pendingDirs = state.children.filter(c => c.entry.is_directory && c.scanState === 'pending');

    if (pendingDirs.length === 0) continue;

    // Scan child directories in parallel
    await Promise.all(
      pendingDirs.map(async (child) => {
        if (child.entry.path) {
          try {
            const size = await invoke<number>("calc_dir_size", { path: child.entry.path });
            child.entry.size = size;
            child.scanState = 'complete';
          } catch {
            child.scanState = 'complete'; // Mark complete even on error
          }
        }
      })
    );

    // Re-sort children by size and update display
    state.children.sort((a, b) => b.entry.size - a.entry.size);
    updateGpuBlocks();
  }
}

// Main scan function - scans each directory individually for progressive updates
async function scanDirectory(path: string) {
  currentPath = path;
  isScanning = true;
  scanStartTime = performance.now();

  const output = document.getElementById("output");
  const pathDisplay = document.getElementById("current-path");
  const scanBtn = document.getElementById("scan-btn") as HTMLButtonElement;
  const cancelBtn = document.getElementById("cancel-btn") as HTMLButtonElement;

  if (scanBtn) scanBtn.disabled = true;
  if (cancelBtn) cancelBtn.disabled = false;
  if (pathDisplay) pathDisplay.textContent = path;
  if (output) output.textContent = "Starting scan...";

  // Reset state
  entryStates = [];
  entryMap.clear();
  gpuBlocks = [];
  animatedBlocks = [];
  progressState = { dirs: 0, files: 0, bytes: 0, currentPath: "" };

  try {
    // Phase 1: Quick listing for immediate placeholder display
    console.log("Listing directory:", path);
    const children = await invoke<Entry[]>("list_dir", { path });
    console.log("Found", children.length, "children:", children.map(c => c.name));

    // Initialize all entries - files are complete, directories are pending
    entryStates = children.map(entry => ({
      entry,
      scanState: entry.is_directory ? 'pending' as const : 'complete' as const,
    }));

    // Show placeholders immediately
    updateGpuBlocks();
    updateStatsDisplay();
    if (output) output.textContent = `${children.length} items - scanning...`;
    showProgress();

    // Phase 2: Scan each directory individually for progressive updates
    const directories = entryStates.filter(s => s.entry.is_directory);
    let completedCount = 0;
    let totalBytes = entryStates.reduce((sum, s) => sum + s.entry.size, 0);

    // Scan directories in parallel batches of 4 for good throughput + visual feedback
    const BATCH_SIZE = 4;
    for (let i = 0; i < directories.length; i += BATCH_SIZE) {
      const batch = directories.slice(i, i + BATCH_SIZE);

      // Mark batch as scanning
      batch.forEach(state => {
        state.scanState = 'scanning';
      });
      updateGpuBlocks();

      // Scan batch in parallel - get size AND list children immediately
      const results = await Promise.all(
        batch.map(async (state) => {
          try {
            // Start both in parallel - size calc AND child listing
            const [size, childEntries] = await Promise.all([
              invoke<number>("calc_dir_size", { path: state.entry.path }),
              invoke<Entry[]>("list_dir", { path: state.entry.path }).catch(() => [] as Entry[])
            ]);

            // Create children immediately (files have sizes, dirs show as pending)
            const children: EntryState[] = childEntries.slice(0, 15).map(child => ({
              entry: child,
              scanState: child.is_directory ? 'pending' as const : 'complete' as const,
            }));
            // Sort by size (files will be sorted, dirs will be at end with size 0)
            children.sort((a, b) => b.entry.size - a.entry.size);

            return { state, size, children, success: true };
          } catch (e) {
            console.warn(`Failed to scan ${state.entry.path}:`, e);
            return { state, size: 0, children: [], success: false };
          }
        })
      );

      // Update completed entries with children visible immediately
      for (const result of results) {
        result.state.entry.size = result.size;
        result.state.scanState = 'complete';
        result.state.children = result.children;
        // Debug: log .cache children
        if (result.state.entry.name === '.cache') {
          console.log(`SCAN: .cache completed, children=${result.children.length}`, result.children.map(c => c.entry.name));
        }
        totalBytes += result.size;
        completedCount++;
      }

      // Re-sort by size and update display
      entryStates.sort((a, b) => b.entry.size - a.entry.size);
      updateGpuBlocks();
      updateStatsDisplay();

      if (output) {
        output.textContent = `${completedCount}/${directories.length} dirs │ ${fmt(totalBytes)}`;
      }
    }

    // Final update
    const elapsed = (performance.now() - scanStartTime) / 1000;
    const throughput = totalBytes / elapsed / 1e9;
    if (output) {
      output.textContent = `${entryStates.length} items │ ${fmt(totalBytes)} │ ${elapsed.toFixed(1)}s │ ${throughput.toFixed(1)} GB/s`;
    }

    // Phase 3: Fill in sizes for nested child directories (background)
    loadChildSizesInBackground(entryStates.filter(s => s.entry.is_directory));

  } catch (e) {
    console.error("Scan error:", e);
    if (output) output.textContent = "Error: " + String(e);
  } finally {
    isScanning = false;
    hideProgress();
    if (scanBtn) scanBtn.disabled = false;
    if (cancelBtn) cancelBtn.disabled = true;
  }
}

// ============================================================================
// Event Listeners
// ============================================================================

let lastProgressUpdate = 0;
const PROGRESS_THROTTLE_MS = 16; // ~60fps

async function setupProgressListener() {
  await listen<ProgressPayload>("scan-progress", (event) => {
    const now = performance.now();
    if (now - lastProgressUpdate < PROGRESS_THROTTLE_MS) return;
    lastProgressUpdate = now;

    progressState = {
      dirs: event.payload.dirs,
      files: event.payload.files,
      bytes: event.payload.bytes,
      currentPath: event.payload.current,
    };

    requestAnimationFrame(() => {
      updateProgressDisplay();
      updateStatsDisplay();
    });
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

  // Wire up buttons
  if (scanBtn) scanBtn.addEventListener("click", rescanDisk);
  if (cancelBtn) {
    cancelBtn.addEventListener("click", cancelScan);
    (cancelBtn as HTMLButtonElement).disabled = true;
  }

  window.addEventListener("resize", handleResize);

  output.textContent = "🚀 Initializing...";
  stats.textContent = "Getting disk info...";

  // Get disk info first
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
    output.textContent = "⚠️ Renderer not available";
    return;
  }

  await setupProgressListener();

  // Start with full disk scan automatically
  try {
    output.textContent = "Scanning entire disk...";
    console.log("Starting full disk scan from /");
    await scanDirectory("/");
  } catch (e) {
    console.error("Scan error:", e);
    output.textContent = "Error: " + String(e);
  }
});
