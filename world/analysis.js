// Keep the names and path rules aligned with is_artifact_dir in scanner.rs.
const artifactNames = new Set([
  'node_modules', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  '.pytype', '.tox', '.nox', '.venv', 'target', 'targets', 'go-build',
  'DerivedData', 'ModuleCache.noindex', 'SDKStatCaches.noindex', '.next', '.nuxt',
  '.turbo', '.parcel-cache', '.vite', '.svelte-kit', '.gradle', '.build',
]);

const artifactSuffixes = [
  '/go/pkg/mod', '/.cargo/registry', '/.cargo/git', '/.cargo/managed-build-cache',
  '/.cargo/tauri-build-cache', '/.yarn/cache', '/.angular/cache',
  '/.npm/_cacache', '/Library/Caches/pip', '/Library/Caches/uv', '/.cache/pip',
  '/.cache/uv', '/Library/pnpm/store', '/.local/share/pnpm/store',
  '/Library/Caches/com.apple.dt.Xcode',
];

function appendPath(parentPath, name) {
  return (parentPath === '/' ? '' : parentPath) + '/' + name;
}

export function inventoryPath(chain) {
  if (chain.at(-1).kind === 'unlisted') return null;
  const [root, ...children] = chain;
  return children.reduce((path, node) => appendPath(path, node.name), root.path ?? root.name);
}

function hasFile(folder, names) {
  return folder?.children?.some(node => !node.children && node.kind !== 'unlisted' && names.includes(node.name));
}

function isArtifact(node, parent, path) {
  if (!node.children) return false;
  if (node.artifact) return true;
  if (node.name === 'venv') return hasFile(node, ['pyvenv.cfg']);
  if (node.name === 'vendor') return hasFile(parent, ['go.mod', 'go.work']);
  const rootedPath = path.startsWith('/') ? path : '/' + path;
  return artifactNames.has(node.name) || node.name.startsWith('cmake-build-') ||
    artifactSuffixes.some(suffix => rootedPath.endsWith(suffix));
}

const searchText = value => value.normalize('NFC').toLowerCase();

export function analyzeFolder(chain, {query = '', artifactsOnly = false} = {}) {
  const folder = chain.at(-1);
  const folderPath = inventoryPath(chain);
  const folderSize = folder.size;
  const term = searchText(query.trim());
  const shareOfFolder = size => folderSize === 0 ? 0 : size / folderSize;
  const entries = [];
  let size = 0;

  function visit(node, ancestors, path, covered, isScope = false) {
    const artifact = artifactsOnly && isArtifact(node, ancestors.at(-1), path);
    const unlisted = node.kind === 'unlisted';
    const matchesTerm = !term || (!unlisted && searchText(path).includes(term));
    const matches = (artifactsOnly ? artifact : !isScope) && matchesTerm;
    const nodeChain = [...ancestors, node];

    if (matches) {
      entries.push({node, chain: nodeChain, path: unlisted ? null : path, size: node.size, share: shareOfFolder(node.size)});
      if (!covered) size += node.size; // Ancestor sizes already include their descendants.
    }

    if (artifact || (!isScope && !term && !artifactsOnly)) return;
    for (const child of node.children ?? []) {
      visit(child, nodeChain, appendPath(path, child.name), covered || matches);
    }
  }

  visit(folder, chain.slice(0, -1), folderPath, false, true);
  entries.sort((a, b) => b.size - a.size || (a.path ?? a.node.name).localeCompare(b.path ?? b.node.name));
  return {entries, size, share: shareOfFolder(size), folderSize, folderPath};
}
