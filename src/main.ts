import { getName } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { bindSpaceManagement } from "./space-management";
import { createTreemap } from "./treemap";

type Scope = "all" | "artifacts";
type Metric = "allocated" | "unshared" | "shared";
const metricLabels: Record<Metric, string> = {allocated: "allocated", unshared: "APFS unshared", shared: "APFS shared"};

interface Entry {
  path: string;
  name: string;
  size: number;
  is_directory: boolean;
  unreadable?: boolean;
}

interface TopologyNode {
  path: string;
  name: string;
  size: number;
  is_dir: boolean;
  is_aggregated: boolean;
  unreadable: boolean;
  children: TopologyNode[];
}

interface Item extends Entry {
  pending: boolean;
  children?: Item[];
}

interface ScanResult {
  root: TopologyNode;
  total_size: number;
  scan_time_secs: number;
  errors: number;
  skipped_mounts: number;
  skipped_cloud_folders: number;
  cancelled: boolean;
}

interface DirectoryEvent extends Omit<TopologyNode, "is_dir" | "is_aggregated"> {
  scan_id: number;
  pending_hard_links: boolean;
}

interface ProgressEvent {
  scan_id: number;
  progress: { dirs_scanned: number; bytes_found: number; current_path: string };
}

interface View {
  path: string;
  scope: Scope;
  items: Item[];
  status: string;
  query: string;
  page: number;
}

const PAGE_SIZE = 120;
const MAP_LIMIT = 96;
const number = new Intl.NumberFormat();
const diskRoot = "/System/Volumes/Data";

function element<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const ui = {
  output: element("output"),
  capacity: element("disk-free"),
  total: element("disk-total"),
  meter: element<HTMLMeterElement>("disk-meter"),
  path: element("current-path"),
  progress: element("progress"),
  progressDetail: element("progress-detail"),
  mapEmpty: element("map-empty"),
  mapLegend: element("map-legend"),
  mapTitle: element("map-title"),
  mapDescription: element("map-description"),
  scope: element<HTMLSelectElement>("scan-scope"),
  metric: element<HTMLSelectElement>("metric"),
  cloud: element<HTMLInputElement>("include-cloud"),
  choose: element<HTMLButtonElement>("choose-btn"),
  disk: element<HTMLButtonElement>("disk-btn"),
  stop: element<HTMLButtonElement>("cancel-btn"),
  rescan: element<HTMLButtonElement>("rescan-btn"),
  back: element<HTMLButtonElement>("back-btn"),
  filter: element<HTMLInputElement>("filter"),
  clear: element<HTMLButtonElement>("filter-clear"),
  range: element("result-range"),
  rows: element<HTMLUListElement>("inventory-rows"),
  pager: element("result-pager"),
  prev: element<HTMLButtonElement>("results-prev"),
  next: element<HTMLButtonElement>("results-next"),
  tooltip: element("tooltip"),
  tooltipName: element("tooltip-name"),
  tooltipSize: element("tooltip-size"),
  tooltipPath: element("tooltip-path"),
  itemDialog: element<HTMLDialogElement>("item-actions"),
  accessDialog: element<HTMLDialogElement>("scan-access"),
  itemTitle: element("item-title"),
  itemPath: element("item-path"),
  trash: element<HTMLButtonElement>("trash-btn"),
  delete: element<HTMLButtonElement>("delete-btn"),
};

function setting(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

function saveSetting(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* Preferences are optional. */ }
}

const scopePreference = "scan-scope";
const metricPreference = "size-metric";
const preferredScope = setting(scopePreference) === "artifacts" ? "artifacts" : "all";
ui.scope.value = preferredScope;
const savedMetric = setting(metricPreference);
ui.metric.value = savedMetric === "unshared" || savedMetric === "shared" ? savedMetric : "allocated";

let view: View | undefined;
let history: View[] = [];
let scanId = 0;
let scanning = false;
let choosing = false;
let trashing = false;
let renderPending = false;
let capacityRequest = 0;
let itemInDialog: Item | undefined;
const streaming = new Map<string, Item>();

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const exponent = Math.min(4, Math.floor(Math.log2(bytes) / 10));
  const formatted = bytes / 1024 ** exponent;
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: exponent >= 3 ? 2 : 1 }).format(formatted)} ${["B", "KiB", "MiB", "GiB", "TiB"][exponent]}`;
}

function sizeLabel(item: Item): string {
  return item.unreadable ? "Unavailable" : item.pending ? "Measuring…" : formatSize(item.size);
}

function displayPath(path: string): string {
  if (path === "/" || path === diskRoot) return "Startup Disk";
  return path.startsWith(diskRoot + "/") ? path.slice(diskRoot.length) : path;
}

function showTooltip(item: Item | undefined, event: MouseEvent) {
  ui.tooltip.hidden = !item;
  if (!item) return;
  ui.tooltipName.textContent = item.name;
  ui.tooltipSize.textContent = sizeLabel(item);
  ui.tooltipPath.textContent = item.path ? displayPath(item.path) : "";
  ui.tooltipPath.hidden = !item.path;
  const width = ui.tooltip.offsetWidth;
  const height = ui.tooltip.offsetHeight;
  ui.tooltip.style.left = `${Math.max(8, Math.min(event.clientX + 12, window.innerWidth - width - 8))}px`;
  ui.tooltip.style.top = `${Math.max(8, event.clientY + height + 12 > window.innerHeight ? event.clientY - height - 8 : event.clientY + 12)}px`;
}

const drawMap = createTreemap(
  element<HTMLCanvasElement>("treemap-canvas"),
  (item: Item) => item,
  item => item.children,
  showTooltip,
  item => void browse(item),
  item => void showItemActions(item),
  formatSize,
);

function topologyItem(node: TopologyNode): Item {
  return {
    path: node.is_aggregated ? "" : node.path,
    name: node.name,
    size: node.size,
    is_directory: node.is_dir,
    unreadable: node.unreadable,
    pending: false,
    children: node.children.length ? node.children.map(topologyItem) : undefined,
  };
}

function bySize(a: Item, b: Item): number {
  return b.size - a.size || a.name.localeCompare(b.name);
}

async function updateCapacity(path: string) {
  const request = ++capacityRequest;
  const capacity = await invoke<[number, number, number]>("get_disk_info", { path }).catch(() => null);
  if (request !== capacityRequest) return;
  if (!capacity || capacity[0] === 0) {
    ui.capacity.textContent = "Capacity unavailable";
    ui.total.textContent = "";
    ui.meter.hidden = true;
    return;
  }
  const [total, used, free] = capacity;
  ui.capacity.textContent = `${formatSize(free)} free`;
  ui.total.textContent = `of ${formatSize(total)}`;
  ui.meter.value = Math.min(1, Math.max(0, used / total));
  ui.meter.title = `${formatSize(used)} used`;
  ui.meter.classList.toggle("low", free / total < 0.1);
  ui.meter.hidden = false;
}

function renderControls() {
  const busy = scanning || choosing || trashing;
  for (const control of [ui.scope, ui.choose, ui.disk, ui.metric, ui.cloud, element<HTMLButtonElement>("manage-space")]) control.disabled = busy;
  ui.rescan.disabled = busy || !view;
  ui.back.disabled = busy || history.length === 0;
  ui.disk.hidden = scanning;
  ui.stop.hidden = !scanning;
  ui.path.textContent = displayPath(view?.path ?? "/");
  ui.path.title = view?.path ?? "";
  ui.progress.hidden = !scanning;
  if (view) ui.scope.value = view.scope;
}

function renderView({ resetScroll = false } = {}) {
  renderControls();
  ui.output.textContent = view?.status ?? "";
  ui.tooltip.hidden = true;
  renderResults();
  if (resetScroll) ui.rows.scrollTop = 0;
}

function renderResults() {
  const items = view?.items ?? [];
  const shown = items.slice(0, MAP_LIMIT);
  if (items.length > MAP_LIMIT) {
    shown.push({
      name: `${number.format(items.length - MAP_LIMIT)} more items`,
      path: "",
      is_directory: false,
      pending: false,
      size: items.slice(MAP_LIMIT).reduce((total, item) => total + item.size, 0),
    });
  }
  drawMap(shown);
  ui.mapEmpty.hidden = items.length > 0;
  ui.mapLegend.hidden = items.length === 0;
  if (!items.length) {
    ui.mapTitle.textContent = scanning ? "Scanning…" : !view ? "See what’s taking up space"
      : view.scope === "artifacts" ? "No artifact folders found" : "No results";
    ui.mapDescription.textContent = scanning || view ? "" : "Scan the disk or choose a folder.";
    ui.mapDescription.hidden = !ui.mapDescription.textContent;
  }
  renderRows();
}

function resultName(item: Item): string {
  if (view?.scope !== "artifacts") return item.name;
  const path = displayPath(item.path);
  const base = view.path === "/" || view.path === diskRoot ? "/" : displayPath(view.path) + "/";
  return path.startsWith(base) ? path.slice(base.length) : item.name;
}

function resultRow(item: Item): HTMLLIElement {
  const row = document.createElement("li");
  row.dataset.path = item.path;
  const name = document.createElement(item.is_directory && item.path ? "button" : "span");
  name.className = "inventory-name";
  name.title = item.path;
  const icon = document.createElement("span");
  icon.className = item.is_directory ? "entry-icon folder" : "entry-icon";
  icon.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.textContent = resultName(item);
  name.append(icon, label);
  if (name instanceof HTMLButtonElement) {
    name.type = "button";
    name.dataset.action = "browse";
    name.disabled = scanning || trashing;
    name.onclick = () => void browse(item);
  }
  const size = document.createElement("span");
  size.className = "inventory-size";
  size.textContent = sizeLabel(item);
  row.append(name, size);

  if (item.path) {
    const reveal = document.createElement("button");
    reveal.type = "button";
    reveal.dataset.action = "reveal";
    reveal.textContent = "Reveal";
    reveal.setAttribute("aria-label", `Reveal ${resultName(item)} in Finder`);
    reveal.onclick = () => void revealItem(item);
    const more = document.createElement("button");
    more.className = "icon-button";
    more.type = "button";
    more.dataset.action = "more";
    more.textContent = "⋯";
    more.setAttribute("aria-label", `Actions for ${resultName(item)}`);
    more.title = "Item actions";
    more.onclick = () => void showItemActions(item);
    row.oncontextmenu = event => {
      event.preventDefault();
      void showItemActions(item);
    };
    row.append(reveal, more);
  }
  return row;
}

function renderRows() {
  const rawQuery = ui.filter.value;
  const query = rawQuery.trim().toLocaleLowerCase();
  ui.clear.hidden = !rawQuery;
  if (view) view.query = rawQuery;
  const items = view?.items ?? [];
  const matched = query
    ? items.filter(item => (view?.scope === "artifacts" ? displayPath(item.path) : item.name).toLocaleLowerCase().includes(query))
    : items;
  const pages = Math.max(1, Math.ceil(matched.length / PAGE_SIZE));
  const page = Math.min(view?.page ?? 0, pages - 1);
  if (view) view.page = page;
  const start = page * PAGE_SIZE;
  ui.pager.hidden = pages <= 1;
  ui.prev.disabled = page === 0;
  ui.next.disabled = page >= pages - 1;
  const summary = pages > 1
    ? `${number.format(start + 1)}–${number.format(Math.min(start + PAGE_SIZE, matched.length))} of ${number.format(matched.length)}`
    : matched.length ? `${number.format(matched.length)} ${matched.length === 1 ? "result" : "results"}`
    : query ? "No matches" : "";
  if (ui.range.textContent !== summary) ui.range.textContent = summary;

  const focused = document.activeElement as HTMLElement | null;
  const focusedRow = focused?.closest("li");
  const focusedPath = focusedRow?.parentElement === ui.rows ? focusedRow.dataset.path : undefined;
  const fragment = document.createDocumentFragment();
  let restore: HTMLButtonElement | null = null;
  for (const item of matched.slice(start, start + PAGE_SIZE)) {
    const row = resultRow(item);
    fragment.append(row);
    if (focusedPath && item.path === focusedPath && focused?.dataset.action) {
      restore = row.querySelector(`[data-action="${focused.dataset.action}"]:not(:disabled)`);
    }
  }
  ui.rows.replaceChildren(fragment);
  ui.rows.hidden = matched.length === 0;
  if (focusedPath) (restore ?? ui.filter).focus({ preventScroll: true });
}

async function revealItem(item: Item) {
  try { await invoke("reveal_in_finder", { path: item.path }); }
  catch (error) { ui.output.textContent = String(error); }
}

async function showItemActions(item: Item) {
  if (!item.path || ui.itemDialog.open || trashing) return;
  itemInDialog = item;
  ui.itemTitle.textContent = item.name;
  ui.itemPath.textContent = displayPath(item.path);
  ui.trash.hidden = true;
  ui.delete.hidden = true;
  ui.itemDialog.returnValue = "";
  ui.itemDialog.showModal();
  if (scanning) return;
  const action = view?.scope === "artifacts" ? "can_trash_artifact" : "can_delete_chrome_clones";
  const button = action === "can_trash_artifact" ? ui.trash : ui.delete;
  const eligible = await invoke<boolean>(action, { path: item.path }).catch(() => false);
  if (ui.itemDialog.open && itemInDialog === item) button.hidden = !eligible;
}

async function handleItemAction() {
  const item = itemInDialog;
  itemInDialog = undefined;
  if (!item) return;
  if (ui.itemDialog.returnValue === "copy") {
    try {
      await invoke("copy_path", { path: item.path });
      ui.output.textContent = "Path copied";
    } catch (error) {
      ui.output.textContent = String(error);
    }
  } else if (ui.itemDialog.returnValue === "reveal") {
    await revealItem(item);
  } else if (!scanning && view) {
    const trash = ui.itemDialog.returnValue === "trash" && view.scope === "artifacts";
    const permanent = ui.itemDialog.returnValue === "delete" && view.scope === "all";
    if (!trash && !permanent) return;
    trashing = true;
    renderControls();
    try {
      const command = permanent ? "delete_chrome_clones" : "trash_artifact";
      const measure = () => invoke<[number, number, number]>("get_disk_info", { path: view?.path ?? diskRoot }).catch(() => null);
      const before = await measure();
      if (await invoke<boolean>(command, { path: item.path })) {
        const after = await measure();
        // The rescan refreshes coverage and hard-link ownership.
        trashing = false;
        history = [];
        await scanDirectory(view.path, view.scope);
        const result = permanent ? `Deleted ${item.name}` : `Moved ${item.name} to Trash`;
        const change = before && after ? after[2] - before[2] : null;
        const observed = change === null ? "" : ` · Volume free space ${change < 0 ? "−" : "+"}${formatSize(Math.abs(change))}`;
        ui.output.textContent = `${result}${observed} · ${view.status}`;
      }
    } catch (error) {
      ui.output.textContent = String(error);
    } finally {
      trashing = false;
      renderControls();
    }
  }
}

async function browse(item: Item) {
  if (!view || scanning || choosing || trashing) return;
  if (!item.is_directory || !item.path) {
    if (item.path) await showItemActions(item);
    return;
  }
  history.push(view);
  ui.filter.value = "";
  if (view.scope === "all" && !view.status.startsWith("Cancelled") && item.children?.length
      && item.children.every(child => child.path)) {
    view = { path: item.path, items: [...item.children].sort(bySize), scope: "all", status: "", query: "", page: 0 };
    renderView({ resetScroll: true });
  } else {
    await scanDirectory(item.path, "all");
  }
}

function goBack() {
  if (scanning || choosing || trashing) return;
  const previous = history.pop();
  if (!previous) return;
  view = previous;
  ui.filter.value = view.query;
  renderView({ resetScroll: true });
}

function selectedScope(): Scope {
  return ui.scope.value === "artifacts" ? "artifacts" : "all";
}

async function scanDirectory(path: string, scope = selectedScope()) {
  if (scanning || trashing) return;
  const id = ++scanId;
  scanning = true;
  streaming.clear();
  view = {
    path, scope, items: [], status: scope === "artifacts" ? "Looking for artifact folders…" : "Scanning…",
    query: ui.filter.value, page: 0,
  };
  ui.stop.disabled = true;
  ui.progressDetail.textContent = displayPath(path);
  renderView({ resetScroll: true });
  const metric = ui.metric.value as Metric;
  const includeCloud = ui.cloud.checked;
  void updateCapacity(path);
  try {
    await listeners;
    if (scope === "all") {
      const listing = await invoke<Entry[]>("list_dir", { path, includeCloud });
      view.items = listing.map(item => ({
        ...item, size: metric !== "allocated" && !item.is_directory ? 0 : item.size,
        pending: item.is_directory || metric !== "allocated",
      })).sort(bySize);
      for (const item of view.items) streaming.set(item.path, item);
      renderResults();
    }

    const request = invoke<ScanResult>("scan_streaming", {
      path, unshared: metric === "unshared", ...(metric === "shared" ? {metric} : {}),
      includeCloud, artifactsOnly: scope === "artifacts", scanId: id,
    });
    ui.stop.disabled = false;
    const result = await request;
    view.path = result.root.path;
    view.items = result.root.children.map(topologyItem).sort(bySize);
    const status = [
      result.cancelled ? "Stopped · partial results" : scope === "artifacts" ? "Artifact scan complete" : "Scan complete",
      `${formatSize(result.total_size)} ${metricLabels[metric]}`,
      `${result.scan_time_secs.toFixed(1)}s`,
    ];
    if (result.errors) status.push(`${number.format(result.errors)} read or measurement errors`);
    if (result.skipped_mounts) status.push(`${number.format(result.skipped_mounts)} mount entries skipped`);
    if (result.skipped_cloud_folders) status.push(`${number.format(result.skipped_cloud_folders)} cloud folders skipped`);
    view.status = status.join(" · ");
  } catch (error) {
    view.status = `Scan failed · ${String(error)}`;
  } finally {
    streaming.clear();
    scanning = false;
    ui.stop.disabled = true;
    renderView();
  }
}

const listeners = Promise.all([
  listen<ProgressEvent>("scan-progress", ({ payload }) => {
    if (!scanning || payload.scan_id !== scanId) return;
    const { dirs_scanned, bytes_found, current_path } = payload.progress;
    const message = `${formatSize(bytes_found)} measured · ${number.format(dirs_scanned)} folders · ${displayPath(current_path)}`;
    ui.progressDetail.textContent = message;
    ui.progressDetail.title = message;
  }),
  listen<DirectoryEvent>("dir-scanned", ({ payload }) => {
    if (!scanning || payload.scan_id !== scanId || !view) return;
    const item: Item = {
      name: payload.name, path: payload.path, size: payload.size, is_directory: true,
      unreadable: payload.unreadable, pending: payload.pending_hard_links,
      children: payload.children.map(topologyItem),
    };
    streaming.set(item.path, item);
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(() => {
      renderPending = false;
      if (!scanning || payload.scan_id !== scanId || !view) return;
      view.items = [...streaming.values()].sort(bySize);
      renderResults();
    });
  }),
]);
// Surface registration errors on the next scan without an unhandled rejection at startup.
void listeners.catch(() => { ui.output.textContent = "Scan updates unavailable"; });

function resetViewAndScan(path: string) {
  history = [];
  ui.filter.value = "";
  void scanDirectory(path);
}

ui.disk.onclick = () => resetViewAndScan("/");
ui.choose.onclick = async () => {
  choosing = true;
  renderControls();
  let chosen: string | null = null;
  try {
    chosen = await open({ directory: true, multiple: false });
  } catch (error) {
    ui.output.textContent = String(error);
  } finally {
    choosing = false;
    renderControls();
  }
  if (chosen) resetViewAndScan(chosen);
};
ui.stop.onclick = async () => {
  ui.stop.disabled = true;
  try {
    const stopped = await invoke<boolean>("cancel_scan", { scanId });
    if (!stopped && scanning) ui.stop.disabled = false;
  } catch (error) {
    ui.output.textContent = String(error);
    if (scanning) ui.stop.disabled = false;
  }
};
ui.rescan.onclick = () => {
  if (view) void scanDirectory(view.path, view.scope);
};
ui.back.onclick = goBack;
ui.scope.onchange = () => {
  saveSetting(scopePreference, selectedScope());
  if (view) resetViewAndScan(view.path);
};
ui.metric.onchange = () => {
  saveSetting(metricPreference, ui.metric.value);
  if (view) resetViewAndScan(view.path);
};
ui.cloud.onchange = () => {
  if (view) resetViewAndScan(view.path);
};

function filterResults() {
  if (view) view.page = 0;
  renderRows();
  ui.rows.scrollTop = 0;
}

function clearFilter() {
  ui.filter.value = "";
  ui.filter.focus();
  filterResults();
}

ui.filter.oninput = filterResults;
ui.clear.onclick = clearFilter;
ui.prev.onclick = () => changePage(-1);
ui.next.onclick = () => changePage(1);
function changePage(direction: number) {
  if (!view) return;
  view.page += direction;
  renderRows();
  ui.rows.scrollTop = 0;
  if ((direction < 0 ? ui.prev : ui.next).disabled) (direction < 0 ? ui.next : ui.prev).focus();
}

ui.itemDialog.addEventListener("close", () => void handleItemAction());
element("access-btn").onclick = () => {
  ui.accessDialog.returnValue = "";
  ui.accessDialog.showModal();
  void getName().then(name => { element("disk-access-app").textContent = name; }).catch(() => {});
};
ui.accessDialog.addEventListener("close", async () => {
  if (ui.accessDialog.returnValue !== "settings") return;
  try { await invoke("open_disk_access"); }
  catch (error) { ui.output.textContent = String(error); }
});

document.addEventListener("keydown", event => {
  if (document.querySelector("dialog[open]")) return;
  if (event.metaKey && event.key.toLowerCase() === "f") {
    event.preventDefault();
    ui.filter.focus();
    ui.filter.select();
  } else if (event.key === "Escape" && document.activeElement === ui.filter && ui.filter.value) {
    event.preventDefault();
    clearFilter();
  } else if ((event.metaKey && event.key === "ArrowLeft") || (event.key === "Escape" && document.activeElement !== ui.filter)) {
    if (history.length) {
      event.preventDefault();
      goBack();
    }
  }
});

bindSpaceManagement(formatSize, scope => {
  ui.scope.value = scope;
  saveSetting(scopePreference, scope);
  resetViewAndScan("/");
}, () => void updateCapacity(view?.path ?? "/"));
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void updateCapacity(view?.path ?? "/");
});
window.setInterval(() => {
  if (!document.hidden) void updateCapacity(view?.path ?? "/");
}, 30_000);
renderView();
void updateCapacity("/");
