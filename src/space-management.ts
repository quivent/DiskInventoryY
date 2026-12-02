import { invoke } from "@tauri-apps/api/core";

type Removal = { path: string; allocatedEstimateBytes: number };
type Receipt = {
  at: string;
  freeBeforeBytes: number | null;
  freeAfterBytes: number | null;
  lowThresholdBytes: number | null;
  managedCacheCapBytes: number | null;
  managedCacheEstimateBytes?: number | null;
  removed: Removal[];
  retainedScopes?: string[];
  error: string | null;
};
type CapacitySample = { at: string; freeBytes: number };
type Writer = { path: string; process: string; allocatedBytes: number; modifiedSecondsAgo: number };
type WatchStatus = {
  intervalSeconds: number | null;
  previewAvailable: boolean;
  latest: Receipt | null;
  lastCleanup: Receipt | null;
  samples?: CapacitySample[];
  swapFileBytes?: number | null;
};

const dataVolume = "/System/Volumes/Data";

export function bindSpaceManagement(size: (n: number) => string, scan: (scope: "all" | "artifacts") => void, updateFree: () => void) {
  const dialog = document.querySelector<HTMLDialogElement>("#space-management")!;
  const preview = dialog.querySelector<HTMLButtonElement>("#management-preview")!;
  const run = dialog.querySelector<HTMLButtonElement>("#management-run")!;
  const message = dialog.querySelector<HTMLElement>("#management-message")!;
  const schedule = dialog.querySelector<HTMLElement>("#management-schedule")!;
  const result = dialog.querySelector<HTMLElement>("#management-preview-result")!;
  const writersButton = dialog.querySelector<HTMLButtonElement>("#management-writers")!;
  const writersResult = dialog.querySelector<HTMLElement>("#management-writer-results")!;
  const history = dialog.querySelector<HTMLElement>("#management-receipts")!;
  const capacity = dialog.querySelector<HTMLElement>("#management-capacity")!;
  const trend = dialog.querySelector<HTMLElement>("#management-trend")!;
  const swap = dialog.querySelector<HTMLElement>("#management-swap")!;
  let status: WatchStatus | undefined;
  let busy = false;
  let refreshing = false;
  let receiptKey: string | undefined;
  let started: { at: string | null; time: number } | null = null;
  let timer: number | undefined;

  function controls() {
    preview.disabled = busy || !!started || !status?.previewAvailable;
    run.disabled = busy || !!started || !status?.intervalSeconds;
    writersButton.disabled = busy;
  }

  function paths(rows: Removal[]) {
    const list = document.createElement("ul");
    for (const row of rows) {
      const item = document.createElement("li");
      item.textContent = `${size(row.allocatedEstimateBytes)} · ${row.path}`;
      list.append(item);
    }
    return list;
  }

  function retained(scopes: string[]) {
    const detail = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = scopes.length === 1 ? "1 build location retained" : `${scopes.length} build locations retained`;
    const list = document.createElement("ul");
    for (const path of scopes) {
      const item = document.createElement("li");
      item.textContent = path;
      list.append(item);
    }
    detail.append(summary, list);
    return detail;
  }

  const delta = (bytes: number) => `${bytes < 0 ? "−" : "+"}${size(Math.abs(bytes))}`;

  function showCapacity(free: number | undefined, snapshot?: WatchStatus) {
    const threshold = snapshot?.latest?.lowThresholdBytes;
    const under = free !== undefined && threshold != null && free < threshold;
    capacity.textContent = free === undefined ? "Current free space unavailable."
      : under ? `${size(free)} free on the Data volume. ${size(threshold - free)} below the watcher threshold.`
        : `${size(free)} free on the Data volume.`;
    capacity.classList.toggle("below-threshold", under);
    const now = Date.now();
    const tolerance = 2 * (snapshot?.intervalSeconds ?? 600) * 1000;
    const changes = ([1, 24] as const).flatMap(hours => {
      const target = now - hours * 60 * 60 * 1000;
      const sample = snapshot?.samples?.find(row => {
        const time = Date.parse(row.at);
        return time <= target && time >= target - tolerance;
      });
      return free !== undefined && sample ? [`${hours}h ${delta(free - sample.freeBytes)}`] : [];
    });
    trend.textContent = changes.length ? `Free space change · ${changes.join(" · ")}` : "";
    trend.hidden = changes.length === 0;
    const swapBytes = snapshot?.swapFileBytes;
    swap.textContent = swapBytes == null ? "" : `macOS swap files occupy ${size(swapBytes)} in the shared APFS container.`;
    swap.hidden = swapBytes == null;
  }

  function receipt(title: string, row: Receipt) {
    const card = document.createElement("section");
    const heading = document.createElement("h3");
    heading.textContent = title;
    const stamp = document.createElement("p");
    stamp.textContent = new Date(row.at).toLocaleString();
    card.append(heading, stamp);
    const measurement = document.createElement("p");
    if (row.error) measurement.textContent = `Watcher reported ${row.error}.`;
    else if (row.freeBeforeBytes !== null && row.freeAfterBytes !== null) {
      measurement.textContent = `Free before ${size(row.freeBeforeBytes)} · after ${size(row.freeAfterBytes)} · observed change ${delta(row.freeAfterBytes - row.freeBeforeBytes)}`;
    }
    card.append(measurement);
    const detail = document.createElement("p");
    const cache = row.managedCacheEstimateBytes == null ? "" : ` · ${size(row.managedCacheEstimateBytes)} managed cache allocation`;
    detail.textContent = `${row.removed.length} cache folders removed${cache}.`;
    if (!row.error) card.append(detail);
    if (row.removed.length) card.append(paths(row.removed));
    if (row.retainedScopes?.length) card.append(retained(row.retainedScopes));
    return card;
  }

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    const available = invoke<[number, number, number]>("get_disk_info", { path: dataVolume })
      .then(row => row[2]).catch(() => undefined);
    try {
      status = await invoke<WatchStatus>("space_management_status");
      showCapacity(await available, status);
      const latest = status.latest;
      const cadence = status.intervalSeconds ? `Automatic check every ${status.intervalSeconds / 60} minutes.` : "No scheduled disk watcher is registered.";
      schedule.textContent = latest?.lowThresholdBytes && latest.managedCacheCapBytes
        ? `${cadence} Low-space threshold: ${size(latest.lowThresholdBytes)}. Managed cache cap: ${size(latest.managedCacheCapBytes)}.`
        : cadence;
      const key = JSON.stringify([latest?.at, status.lastCleanup?.at]);
      if (key !== receiptKey) {
        receiptKey = key;
        history.replaceChildren();
        if (latest) history.append(receipt("Latest check", latest));
        if (status.lastCleanup) history.append(receipt("Last check that removed caches", status.lastCleanup));
      }
      if (started && latest && latest.at !== started.at) {
        message.textContent = latest.error ? "The latest check reported an error." : "A new cleanup receipt is available.";
        started = null;
        updateFree();
      } else if (started && Date.now() - started.time > 180_000) {
        message.textContent = "No new receipt yet. The watcher may still be running.";
        started = null;
      }
    } catch (error) {
      status = undefined;
      showCapacity(await available);
      schedule.textContent = "Watcher status unavailable on this Mac.";
      message.textContent = String(error);
    } finally {
      refreshing = false;
      controls();
    }
  }

  preview.onclick = async () => {
    busy = true;
    controls();
    result.replaceChildren();
    message.textContent = "Checking idle build caches…";
    try {
      const report = await invoke<{ candidates: Removal[]; retainedScopes: string[] | number }>("preview_space_cleanup");
      const bytes = report.candidates.reduce((sum, row) => sum + row.allocatedEstimateBytes, 0);
      const count = Array.isArray(report.retainedScopes) ? report.retainedScopes.length : report.retainedScopes;
      message.textContent = `${report.candidates.length} eligible folders · ${size(bytes)} estimated allocation. ${count} build locations retained.`;
      if (report.candidates.length) result.append(paths(report.candidates));
      if (Array.isArray(report.retainedScopes) && count) result.append(retained(report.retainedScopes));
    } catch (error) { message.textContent = String(error); }
    finally { busy = false; controls(); }
  };
  run.onclick = async () => {
    busy = true;
    controls();
    const previous = status?.latest?.at ?? null;
    try {
      if (await invoke<boolean>("run_space_cleanup")) {
        result.replaceChildren();
        started = { at: previous, time: Date.now() };
        message.textContent = "Cleanup requested. Waiting for the watcher’s measured result…";
        await refresh();
      }
    } catch (error) { message.textContent = String(error); }
    finally { busy = false; controls(); }
  };
  writersButton.onclick = async () => {
    busy = true;
    controls();
    writersResult.replaceChildren();
    message.textContent = "Checking files currently open for writing…";
    try {
      const rows = await invoke<Writer[]>("recent_disk_writers");
      message.textContent = rows.length
        ? "Open for writing and modified within five minutes. Sizes show total allocation."
        : "No open writer matched the five-minute window and 16 MiB minimum.";
      if (rows.length) {
        const list = document.createElement("ul");
        for (const row of rows) {
          const item = document.createElement("li");
          const hint = document.createElement("strong");
          hint.textContent = `${size(row.allocatedBytes)} · ${row.process} · ${row.modifiedSecondsAgo}s ago`;
          const path = document.createElement("div");
          path.textContent = row.path;
          const reveal = document.createElement("button");
          reveal.type = "button";
          reveal.textContent = "Reveal";
          reveal.onclick = () => {
            void invoke("reveal_in_finder", { path: row.path }).catch(error => { message.textContent = String(error); });
          };
          item.append(hint, path, reveal);
          list.append(item);
        }
        writersResult.append(list);
      }
    } catch (error) { message.textContent = String(error); }
    finally { busy = false; controls(); }
  };
  dialog.querySelector<HTMLButtonElement>("#management-scan-disk")!.onclick = () => { dialog.close(); scan("all"); };
  dialog.querySelector<HTMLButtonElement>("#management-scan")!.onclick = () => { dialog.close(); scan("artifacts"); };
  document.querySelector<HTMLButtonElement>("#manage-space")!.onclick = () => {
    dialog.showModal();
    controls();
    void refresh();
    timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
  };
  dialog.addEventListener("close", () => window.clearInterval(timer));
}
