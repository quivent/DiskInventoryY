// File.size is the browser's logical byte length. Only names and metadata enter the map.
const childLimit = 256;
const nodeLimit = 2048;
const depthLimit = 64;
const rank = (a, b) => b.size - a.size || a.name.localeCompare(b.name);

function folder(name, parent) {
  return { name, parent, kind: 'directory', size: 0, folders: new Map(), files: [], count: 0 };
}

function item(node) {
  const result = { name: node.name, size: node.size, kind: node.kind };
  if (node.unreadable) result.unreadable = true;
  if (node.kind === 'directory') result.children = [];
  return result;
}

// Give shallow folders first claim on the map's rendering budget. Every collapsed
// folder still has a child accounting for its contents, including zero-byte items.
function makeMap(root) {
  const output = item(root);
  const queue = [[root, output, 0]];
  let used = 1;
  function reserve(source, target) {
    if (source.count) {
      target.children.push({ name: 'Unlisted contents', kind: 'unlisted', size: source.size });
      used++;
    }
  }
  reserve(root, output);
  for (let index = 0; index < queue.length; index++) {
    const [source, target, depth] = queue[index];
    if (!source.count || depth >= depthLimit - 1) continue;
    const candidates = [...source.folders.values(), ...source.files].sort(rank);
    const remainder = target.children.pop();
    used--;
    let shown = 0;
    for (const child of candidates) {
      const more = shown + 1 < source.count;
      const cost = 1 + (child.count ? 1 : 0);
      if (shown + 1 + Number(more) > childLimit || used + cost + Number(more) > nodeLimit) break;
      const next = item(child);
      target.children.push(next);
      used++;
      if (child.kind === 'directory') {
        reserve(child, next);
        if (child.count) queue.push([child, next, depth + 1]);
      }
      remainder.size -= child.size;
      shown++;
    }
    if (shown < source.count) {
      target.children.push(remainder);
      used++;
    }
    target.children.sort(rank);
  }
  return output;
}

export async function scanFolder(source, { signal, onProgress } = {}) {
  const handle = source?.kind === 'directory';
  if (!handle && (!source || !Number.isSafeInteger(source.length) || source.length < 0))
    throw new TypeError('Choose a folder to scan.');
  const rootName = handle ? source.name : source[0]?.webkitRelativePath?.split('/')[0];
  const root = folder(rootName || 'Selected folder', null);
  const stats = { files: 0, directories: 1, errors: 0, cancelled: false };
  const leaders = [];
  let lastProgress = performance.now();
  let lastYield = lastProgress;

  function progress() {
    onProgress?.({ ...stats, cancelled: Boolean(signal?.aborted), name: root.name, bytes: root.size,
      top: leaders.map(({ name, size, kind }) => ({ name, size, kind })) });
  }
  function updateTop(node) {
    if (!onProgress || (leaders.length === 8 && rank(node, leaders[7]) > 0 && !leaders.includes(node))) return;
    if (!leaders.includes(node)) leaders.push(node);
    leaders.sort(rank);
    leaders.length = Math.min(8, leaders.length);
  }
  function directory(parent, name) {
    let node = parent.folders.get(name);
    if (!node) {
      node = folder(name, parent);
      parent.folders.set(name, node);
      parent.count++;
      stats.directories++;
      if (parent === root) updateTop(node);
    }
    return node;
  }
  function file(parent, name, size, unreadable) {
    if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(root.size + size))
      throw new RangeError('The file sizes exceed the exact byte range supported by this browser map.');
    const node = { kind: 'file', name, size, unreadable };
    parent.files.push(node);
    if (parent.files.length >= childLimit * 2) {
      parent.files.sort(rank);
      parent.files.length = childLimit;
    }
    parent.count++;
    stats.files++;
    if (parent === root) updateTop(node);
    for (let current = parent; current; current = current.parent) {
      current.size += size;
      if (current.parent === root) updateTop(current);
    }
  }
  async function checkpoint() {
    const now = performance.now();
    if (now - lastProgress >= 120) {
      progress();
      lastProgress = now;
    }
    if (now - lastYield >= 12) {
      await new Promise(resolve => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }

  const stopped = Symbol('scan cancelled');
  let stopPending;
  const stop = () => stopPending?.(stopped);
  function read(operation) {
    if (signal?.aborted) return Promise.reject(stopped);
    return new Promise((resolve, reject) => {
      stopPending = reject;
      Promise.resolve(operation()).then(resolve, reject);
    });
  }

  async function scanHandle() {
    const stack = [{ handle: source, parent: root }];
    while (stack.length && !signal?.aborted) {
      await checkpoint();
      const frame = stack[stack.length - 1];
      let entry;
      try {
        frame.iterator ??= frame.handle.values();
        entry = await read(() => frame.iterator.next());
      } catch (error) {
        if (error === stopped) break;
        frame.parent.unreadable = true;
        stats.errors++;
        stack.pop();
        continue;
      }
      if (entry.done) {
        stack.pop();
        continue;
      }
      const child = entry.value;
      if (child.kind === 'directory') {
        stack.push({ handle: child, parent: directory(frame.parent, child.name) });
      } else if (child.kind === 'file') {
        let metadata;
        try {
          metadata = await read(() => child.getFile());
        } catch (error) {
          if (error === stopped) break;
          stats.errors++;
        }
        file(frame.parent, child.name, metadata?.size ?? 0, !metadata);
      }
    }
  }

  async function scanList() {
    for (let index = 0; index < source.length && !signal?.aborted; index++) {
      await checkpoint();
      if (signal?.aborted) break;
      const selected = source[index];
      const parts = selected.webkitRelativePath ? selected.webkitRelativePath.split('/') : [selected.name];
      if (parts.length > 1) parts.shift(); // The picker supplies one common selected root.
      let parent = root;
      for (let i = 0; i < parts.length - 1; i++) parent = directory(parent, parts[i]);
      file(parent, parts[parts.length - 1], selected.size, false);
    }
  }
  signal?.addEventListener('abort', stop);
  try {
    progress();
    if (handle) await scanHandle();
    else await scanList();
    stats.cancelled = Boolean(signal?.aborted);
    progress();
    return Object.assign(makeMap(root), { metric: 'logical', scan: stats });
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}
