import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { GpuTreemap, TreemapBlock, calculateTreemapLayout } from "./gpu-treemap";

interface Entry {
  path: string;
  name: string;
  size: number;
  is_directory: boolean;
  is_symlink: boolean;
}

// DiskInfo is returned as tuple [total, used, available] from Rust

// State
let currentPath: string = "";
let isScanning = false;
let pathHistory: string[] = [];
let entries: Entry[] = [];
let _totalSize = 0; // Reserved for future use
let diskUsedTotal = 0;

// GPU renderer
let gpu: GpuTreemap | null = null;
let gpuBlocks: TreemapBlock[] = [];
let entryMap: Map<number, Entry> = new Map();

// Progress bar functions
function showProgress() {
  const container = document.getElementById("progress-container");
  if (container) container.classList.remove("hidden");
}

function hideProgress() {
  const container = document.getElementById("progress-container");
  if (container) container.classList.add("hidden");
}

function updateProgress(percent: number, label: string, detail: string) {
  const bar = document.getElementById("progress-bar");
  const percentEl = document.getElementById("progress-percent");
  const labelEl = document.getElementById("progress-label");
  const detailEl = document.getElementById("progress-detail");

  if (bar) bar.style.width = `${Math.min(100, Math.max(0, percent))}%`;
  if (percentEl) percentEl.textContent = `${Math.round(percent)}%`;
  if (labelEl) labelEl.textContent = label;
  if (detailEl) {
    detailEl.textContent = detail;
    detailEl.title = detail;
  }
}

function fmt(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

function updateStatsDisplay() {
  const stats = document.getElementById("stats");
  if (!stats) return;

  const scannedSize = entries.reduce((sum, e) => sum + e.size, 0);
  const otherSize = Math.max(0, diskUsedTotal - scannedSize);

  stats.innerHTML = `
    <span>Scanned: <strong>${fmt(scannedSize)}</strong></span>
    <span>Other/System: <strong>${fmt(otherSize)}</strong></span>
    <span>Disk Used: <strong>${fmt(diskUsedTotal)}</strong></span>
    <span>Items: <strong>${entries.length}</strong></span>
  `;
}

// Fallback: Canvas 2D rendering when WebGPU unavailable
let canvas2d: CanvasRenderingContext2D | null = null;
let useCanvas2D = false;

function renderCanvas2D() {
  console.log(`renderCanvas2D: canvas2d=${!!canvas2d}, blocks=${gpuBlocks.length}`);
  if (!canvas2d) {
    console.warn("No canvas2d context!");
    return;
  }
  if (gpuBlocks.length === 0) {
    console.warn("No blocks to render!");
    return;
  }

  const canvas = canvas2d.canvas;
  console.log(`Canvas size: ${canvas.width}x${canvas.height}`);

  canvas2d.clearRect(0, 0, canvas.width, canvas.height);

  // Dark background
  canvas2d.fillStyle = "#14141e";
  canvas2d.fillRect(0, 0, canvas.width, canvas.height);

  for (const block of gpuBlocks) {
    const x = block.x * canvas.width;
    const y = block.y * canvas.height;
    const w = block.width * canvas.width;
    const h = block.height * canvas.height;

    // Fill
    const [r, g, b, a] = block.color;
    canvas2d.fillStyle = `rgba(${Math.round(r*255)}, ${Math.round(g*255)}, ${Math.round(b*255)}, ${a})`;
    canvas2d.fillRect(x + 1, y + 1, w - 2, h - 2);

    // Border
    canvas2d.strokeStyle = "rgba(0,0,0,0.5)";
    canvas2d.lineWidth = 1;
    canvas2d.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  }
  console.log(`Rendered ${gpuBlocks.length} blocks`);
}

// Calculate GPU blocks from entries
function updateGpuBlocks() {
  console.log(`updateGpuBlocks called: gpu=${!!gpu}, useCanvas2D=${useCanvas2D}, entries=${entries.length}`);
  if (!gpu && !useCanvas2D) {
    console.warn("No renderer initialized yet!");
    return;
  }

  // Clear entry map
  entryMap.clear();

  // Create items for layout
  const items = entries.map((e, i) => {
    entryMap.set(i, e);
    return { size: e.size, id: i };
  });
  console.log(`Created ${items.length} items from entries`);

  // Add "other/system" block if needed
  const scannedSize = entries.reduce((sum, e) => sum + e.size, 0);
  const otherSize = Math.max(0, diskUsedTotal - scannedSize);
  if (otherSize > 0) {
    const otherId = entries.length;
    items.push({ size: otherSize, id: otherId });
    entryMap.set(otherId, {
      path: "",
      name: "Other / System",
      size: otherSize,
      is_directory: false,
      is_symlink: false,
    });
  }

  // Calculate layout (normalized 0-1 coordinates)
  const total = items.reduce((sum, i) => sum + i.size, 0);
  console.log(`Calculating layout for ${items.length} items, total size: ${total}`);
  gpuBlocks = calculateTreemapLayout(items, 0, 0, 1, 1, total, 0);
  console.log(`Layout generated ${gpuBlocks.length} blocks`);

  // Update GPU buffer or render 2D
  console.log(`updateGpuBlocks: ${gpuBlocks.length} blocks, gpu=${!!gpu}, canvas2d=${useCanvas2D}`);
  if (gpu) {
    gpu.updateBlocks(gpuBlocks);
  } else if (useCanvas2D) {
    renderCanvas2D();
  } else {
    console.warn("No renderer available!");
  }
}

// Render loop for smooth 60fps
let animationFrameId: number | null = null;

let renderCount = 0;
function startRenderLoop() {
  if (animationFrameId !== null) return;

  function render() {
    if (gpu) {
      gpu.render();
      renderCount++;
      if (renderCount % 60 === 0) {
        console.log(`GPU render loop: ${renderCount} frames`);
      }
    }
    // Canvas 2D doesn't need a render loop - it's drawn on update
    animationFrameId = requestAnimationFrame(render);
  }
  animationFrameId = requestAnimationFrame(render);
  console.log("Render loop started");
}

function _stopRenderLoop() {
  if (animationFrameId !== null) {
    cancelAnimationFrame(animationFrameId);
    animationFrameId = null;
  }
}

// Tooltip handling
function showTooltip(entry: Entry, x: number, y: number) {
  const tooltip = document.getElementById("tooltip");
  if (!tooltip) return;

  tooltip.innerHTML = `
    <div class="tooltip-name">${entry.is_directory ? "📁" : "📄"} ${entry.name}</div>
    <div class="tooltip-size">${fmt(entry.size)}</div>
    ${entry.path ? `<div class="tooltip-path">${entry.path}</div>` : ""}
  `;

  // Position tooltip
  const padding = 15;
  let left = x + padding;
  let top = y + padding;

  // Keep on screen
  if (left + 300 > window.innerWidth) {
    left = x - 300 - padding;
  }
  if (top + 100 > window.innerHeight) {
    top = y - 100 - padding;
  }

  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
  tooltip.classList.add("visible");
}

function hideTooltip() {
  const tooltip = document.getElementById("tooltip");
  if (tooltip) tooltip.classList.remove("visible");
}

// Find block at canvas position (works for both GPU and Canvas 2D)
function getBlockAtCanvasPosition(canvasX: number, canvasY: number, canvas: HTMLCanvasElement): TreemapBlock | null {
  // Normalize to 0-1 coordinates
  const nx = canvasX / canvas.width;
  const ny = canvasY / canvas.height;

  // Find block containing this point (last match = topmost due to draw order)
  for (let i = gpuBlocks.length - 1; i >= 0; i--) {
    const b = gpuBlocks[i];
    if (nx >= b.x && nx <= b.x + b.width && ny >= b.y && ny <= b.y + b.height) {
      return b;
    }
  }
  return null;
}

// Handle canvas mouse events
function setupCanvasEvents(canvas: HTMLCanvasElement) {
  let hoveredEntry: Entry | null = null;

  canvas.addEventListener("mousemove", (e) => {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const x = (e.clientX - rect.left) * scaleX;
    const y = (e.clientY - rect.top) * scaleY;

    // Find block at position
    const block = getBlockAtCanvasPosition(x, y, canvas);
    if (block) {
      const entry = entryMap.get(block.id);
      if (entry && entry !== hoveredEntry) {
        hoveredEntry = entry;
        showTooltip(entry, e.clientX, e.clientY);
      } else if (entry) {
        // Update tooltip position
        const tooltip = document.getElementById("tooltip");
        if (tooltip) {
          tooltip.style.left = `${e.clientX + 15}px`;
          tooltip.style.top = `${e.clientY + 15}px`;
        }
      }
    } else {
      hoveredEntry = null;
      hideTooltip();
    }
  });

  canvas.addEventListener("mouseleave", () => {
    hoveredEntry = null;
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
      const entry = entryMap.get(block.id);
      if (entry && entry.is_directory && entry.path) {
        navigateTo(entry.path);
      }
    }
  });
}

// Navigate to a directory
async function navigateTo(path: string) {
  pathHistory.push(currentPath);
  await scanDirectory(path);
}

// Go back to previous directory (triggered by Escape key)
async function goBack() {
  if (pathHistory.length > 0) {
    const prevPath = pathHistory.pop()!;
    await scanDirectory(prevPath);
  }
}

// Wire up keyboard navigation
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" || e.key === "Backspace") {
    e.preventDefault();
    goBack();
  }
});

// Cancel current scan
async function cancelScan() {
  if (!isScanning) return;
  try {
    await invoke("cancel_scan");
  } catch (e) {
    console.error("Error cancelling scan:", e);
  }
}

// Select folder dialog
async function selectFolder() {
  const result = await open({
    directory: true,
    multiple: false,
    title: "Select Folder to Analyze",
  });

  if (result) {
    pathHistory = [];
    await scanDirectory(result as string);
  }
}

// Main scan function - PROGRESSIVE: show blocks immediately, then update sizes
async function scanDirectory(path: string) {
  console.log("scanDirectory called:", path);
  currentPath = path;
  isScanning = true;

  const output = document.getElementById("output");
  const pathDisplay = document.getElementById("current-path");
  const scanBtn = document.getElementById("scan-btn") as HTMLButtonElement;
  const cancelBtn = document.getElementById("cancel-btn") as HTMLButtonElement;

  if (scanBtn) scanBtn.disabled = true;
  if (cancelBtn) cancelBtn.disabled = false;
  if (pathDisplay) pathDisplay.textContent = path;
  if (output) output.textContent = "Loading...";

  // Clear state
  entries = [];
  entryMap.clear();
  gpuBlocks = [];

  try {
    // Get disk stats first (returns [total, used, available])
    const diskInfo = await invoke<[number, number, number]>("get_disk_info");
    diskUsedTotal = diskInfo[1];

    // Step 1: Get immediate children FAST (no recursion)
    const children = await invoke<Entry[]>("list_dir", { path });
    console.log(`Got ${children.length} immediate children`);

    // Show blocks immediately with current sizes (files have size, dirs show 0)
    entries = children.sort((a, b) => {
      // Directories first, then by size
      if (a.is_directory && !b.is_directory) return -1;
      if (!a.is_directory && b.is_directory) return 1;
      return b.size - a.size;
    });

    updateGpuBlocks();
    updateStatsDisplay();
    if (output) output.textContent = `${entries.length} items - calculating sizes...`;

    // Step 2: Calculate directory sizes progressively
    showProgress();
    let completed = 0;
    const dirs = entries.filter(e => e.is_directory && !e.is_symlink);

    for (const dir of dirs) {
      if (!isScanning) break; // Check for cancel

      updateProgress((completed / dirs.length) * 100, "Calculating sizes...", dir.name);

      try {
        const size = await invoke<number>("calc_dir_size", { path: dir.path });
        dir.size = size;

        // Re-sort and update display
        entries.sort((a, b) => b.size - a.size);
        updateGpuBlocks();
        updateStatsDisplay();
      } catch (e) {
        console.warn(`Failed to get size for ${dir.path}:`, e);
      }

      completed++;
    }

    hideProgress();
    if (output) output.textContent = `${entries.length} items`;

  } catch (e) {
    console.error("Scan error:", e);
    if (output) output.textContent = "Error: " + String(e);
    hideProgress();
  } finally {
    isScanning = false;
    if (scanBtn) scanBtn.disabled = false;
    if (cancelBtn) cancelBtn.disabled = true;
  }
}

// Handle progress events
async function setupProgressListener() {
  // Listen for scan-progress from Rust (note the hyphen)
  await listen<{ current: number; total: number; name: string }>("scan-progress", (event) => {
    const { current, total, name } = event.payload;
    const pct = total > 0 ? (current / total) * 100 : 0;
    updateProgress(pct, `Scanning ${current}/${total}...`, name);
  });
}

// Handle size update events
async function setupSizeListener() {
  // Listen for size-progress from Rust (note the hyphen)
  await listen<{ name: string; size: number }>("size-progress", (event) => {
    const { name, size } = event.payload;

    // Find and update entry by name
    const entry = entries.find(e => e.name === name);
    if (entry) {
      entry.size = size;
    }

    // Debounced GPU update
    requestAnimationFrame(() => {
      updateGpuBlocks();
      updateStatsDisplay();
    });
  });
}

// Handle window resize
function handleResize() {
  const canvas = document.getElementById("treemap-canvas") as HTMLCanvasElement;
  if (!canvas || !gpu) return;

  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const width = Math.floor(rect.width * dpr);
  const height = Math.floor(rect.height * dpr);

  if (canvas.width !== width || canvas.height !== height) {
    gpu.resize(width, height);
    canvas.style.width = `${rect.width}px`;
    canvas.style.height = `${rect.height}px`;
  }
}

// Initialize GPU renderer with Canvas 2D fallback
async function initGpu(): Promise<boolean> {
  const canvas = document.getElementById("treemap-canvas") as HTMLCanvasElement;
  if (!canvas) {
    console.error("Canvas not found");
    return false;
  }

  // Set initial size
  const rect = canvas.getBoundingClientRect();
  console.log("Canvas bounding rect:", rect.width, "x", rect.height);

  const dpr = window.devicePixelRatio || 1;
  // Ensure minimum size
  canvas.width = Math.max(100, Math.floor(rect.width * dpr));
  canvas.height = Math.max(100, Math.floor(rect.height * dpr));
  console.log("Canvas pixel size:", canvas.width, "x", canvas.height);

  // Try WebGPU first
  try {
    if (!navigator.gpu) {
      throw new Error("WebGPU not available in this browser");
    }
    gpu = await GpuTreemap.create(canvas);
    setupCanvasEvents(canvas);
    startRenderLoop();
    console.log("WebGPU initialized successfully");
    return true;
  } catch (e) {
    console.warn("WebGPU failed, falling back to Canvas 2D:", e);
  }

  // Fallback to Canvas 2D
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Canvas 2D not available");
    }
    canvas2d = ctx;
    useCanvas2D = true;
    setupCanvasEvents(canvas);
    console.log("Canvas 2D fallback initialized, canvas size:", canvas.width, "x", canvas.height);

    console.log("Canvas 2D ready for rendering");

    return true;
  } catch (e) {
    console.error("Canvas 2D fallback also failed:", e);
    return false;
  }
}

// Wait for DOM to be ready
document.addEventListener("DOMContentLoaded", async () => {
  console.log("DiskInventoryY: DOM ready");

  const output = document.getElementById("output");
  const stats = document.getElementById("stats");
  const scanBtn = document.getElementById("scan-btn");
  const cancelBtn = document.getElementById("cancel-btn");

  if (!output || !stats) {
    console.error("DOM elements not found!");
    document.body.innerHTML = "<h1 style='color:red;padding:20px'>ERROR: DOM elements not found</h1>";
    return;
  }

  // Wire up buttons
  if (scanBtn) {
    scanBtn.addEventListener("click", selectFolder);
  }
  if (cancelBtn) {
    cancelBtn.addEventListener("click", cancelScan);
    (cancelBtn as HTMLButtonElement).disabled = true;
  }

  // GPU test button
  const gpuBtn = document.getElementById("gpu-btn");
  if (gpuBtn) {
    gpuBtn.addEventListener("click", async () => {
      const btn = gpuBtn as HTMLButtonElement;
      btn.disabled = true;
      btn.textContent = "⏳ Testing...";
      try {
        const result: string = await invoke("test_gpu");
        alert("✅ Rust GPU Test Result:\n\n" + result + "\n\nWebGPU: " + (gpu ? "Active" : "Not initialized"));
        btn.textContent = "✅ GPU OK";
        btn.style.background = "#16a34a";
      } catch (e) {
        alert("❌ GPU Error:\n\n" + String(e));
        btn.textContent = "❌ GPU Error";
        btn.style.background = "#dc2626";
      }
      setTimeout(() => {
        btn.disabled = false;
        btn.textContent = "🎮 GPU Test";
        btn.style.background = "#6b21a8";
      }, 3000);
    });
  }

  // Handle window resize
  window.addEventListener("resize", handleResize);

  // Initial state
  output.textContent = "🚀 Initializing GPU...";
  stats.textContent = "Starting up...";
  console.log("DiskInventoryY: Initializing...");

  // Initialize WebGPU
  let gpuOk = false;
  try {
    gpuOk = await initGpu();
    console.log("WebGPU init result:", gpuOk);
  } catch (e) {
    console.error("WebGPU init error:", e);
    output.textContent = "⚠️ WebGPU error: " + String(e);
  }

  if (!gpuOk) {
    output.textContent = "⚠️ WebGPU not available - check console";
  }

  // Set up event listeners
  await setupProgressListener();
  await setupSizeListener();
  console.log("Event listeners set up");

  try {
    // Start with home directory
    console.log("Getting home dir...");
    const home: string = await invoke("get_home_dir");
    console.log("Home dir:", home);
    output.textContent = "Scanning " + home + "...";
    await scanDirectory(home);
  } catch (e) {
    console.error("Scan error:", e);
    output.textContent = "Error: " + String(e);
  }
});
