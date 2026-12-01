// The native CLI emits a flat, size-ranked subset of the measured directory tree.
const nodeLimit = 2048;
const childLimit = 256;
const depthLimit = 64;
const byteLimit = 5 * 1024 * 1024;

function invalid(message) {
  throw new Error(message);
}

function count(value, field) {
  if (!Number.isSafeInteger(value) || value < 0)
    invalid(`The report needs a nonnegative, whole-number ${field} within JavaScript’s exact integer range.`);
  return value;
}

function checkPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 4096 || path.includes('\0'))
    invalid('Expected an absolute macOS path of at most 4,096 characters.');
  if (path === '/') return path;
  const normalized = path.replace(/\/+$/, '');
  if (!normalized || normalized.split('/').slice(1).some(part => !part || part === '.' || part === '..'))
    invalid('The report contains an ambiguous directory path.');
  return normalized;
}

export function parseScan(report) {
  if (typeof report === 'string') {
    if (report.length > byteLimit || new TextEncoder().encode(report).length > byteLimit)
      invalid('Choose a scan JSON file of 5 MiB or smaller.');
    try { report = JSON.parse(report); }
    catch { invalid('This file does not contain valid JSON. Export a scan with diy scan --json.'); }
  }
  if (!report || !Array.isArray(report.entries))
    invalid('Expected a DiskInventoryY CLI JSON report containing an entries array.');
  if (!['allocated', 'shared', 'unshared'].includes(report.metric))
    invalid('Expected an allocated, shared, or unshared DiskInventoryY measurement.');
  function tooMany() {
    invalid('This map supports up to 2,048 nodes and 256 items per folder, including unlisted contents. Scan a smaller folder or export fewer rows with --top.');
  }
  if (report.entries.length >= nodeLimit) tooMany();
  const base = checkPath(report.path);
  const prefix = base === '/' ? base : base + '/';
  const root = {
    name: base.split('/').pop() || '/',
    path: base,
    kind: 'directory',
    size: count(report.total_size, 'total_size'),
    children: [],
    metric: report.metric,
    scan: {},
  };
  for (const [key, field] of Object.entries({
    files: 'total_files', directories: 'total_dirs', errors: 'errors',
    skippedMounts: 'skipped_mounts', skippedCloudFolders: 'skipped_cloud_folders',
  })) {
    if (report[field] !== undefined) root.scan[key] = count(report[field], field);
  }
  if (report.cancelled !== undefined && typeof report.cancelled !== 'boolean')
    invalid('Expected a true or false cancelled flag.');
  root.scan.cancelled = report.cancelled === true;

  const nodes = new Map([[base, root]]);
  let nodeCount = 1;
  function add(parent, child) {
    if (!parent.children) invalid('A reported file also appears as a parent folder.');
    if (++nodeCount > nodeLimit || parent.children.length >= childLimit) tooMany();
    parent.children.push(child);
  }

  for (const entry of report.entries) {
    if (!entry || typeof entry.is_directory !== 'boolean')
      invalid('Each entry must declare whether it is a directory.');
    const path = checkPath(entry.path);
    if (path === base) {
      // An artifact sweep of an artifact folder emits the folder itself as its only row.
      if (!entry.is_directory || report.entries.length !== 1)
        invalid('A row for the scanned folder must be the report’s only directory entry.');
      if (count(entry.size, 'entry size') !== root.size)
        invalid('The scanned folder entry size must match the report total.');
      if (entry.files !== undefined) {
        root.files = count(entry.files, 'file count');
        if (root.scan.files !== undefined && root.files !== root.scan.files)
          invalid('The scanned folder entry file count must match the report total.');
        root.scan.files ??= root.files;
      }
      root.unreadable = entry.unreadable === true;
      root.artifact = true;
      continue;
    }
    if (!path.startsWith(prefix))
      invalid('Every entry must be inside the scanned folder.');
    const components = path.slice(prefix.length).split('/');
    if (components.length > depthLimit) invalid('Choose a report with paths at most 64 levels deep.');
    let currentPath = base;
    let parent = root;
    for (const [index, name] of components.entries()) {
      currentPath = (currentPath === '/' ? '' : currentPath) + '/' + name;
      let node = nodes.get(currentPath);
      if (!node) {
        node = { name, kind: 'directory', inferred: true, children: [] };
        add(parent, node);
        nodes.set(currentPath, node);
      }
      if (index === components.length - 1) {
        if (!node.inferred) invalid('The report contains duplicate entry paths.');
        if (!entry.is_directory) {
          if (node.children.length) invalid('A reported file also appears as a parent folder.');
          node.kind = 'file';
          delete node.children;
        }
        delete node.inferred;
        node.size = count(entry.size, 'entry size');
        node.unreadable = entry.unreadable === true;
        if (entry.files !== undefined) node.files = count(entry.files, 'file count');
      }
      parent = node;
    }
  }

  function finish(node) {
    if (!node.children) return node.size;
    const known = node.children.reduce((sum, child) => sum + finish(child), 0);
    if (!Number.isSafeInteger(known)) invalid('The combined file sizes exceed JavaScript’s exact integer range.');
    if (node.inferred) node.size = known;
    if (known > node.size) invalid('The listed children exceed their measured folder size.');
    const unlistedArtifact = node.artifact && (node.scan.files > 0 || node.scan.directories > 1);
    if (known < node.size || unlistedArtifact) {
      add(node, { name: 'Unlisted contents', size: node.size - known, kind: 'unlisted' });
    }
    node.children.sort((a, b) => b.size - a.size || a.name.localeCompare(b.name));
    return node.size;
  }
  finish(root);
  return root;
}
