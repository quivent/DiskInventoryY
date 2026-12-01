import test from 'node:test';
import assert from 'node:assert/strict';
import { scanFolder } from '../world/folder-scan.js';

function dir(name, children) {
  return { name, kind: 'directory', async *values() { yield* children; } };
}
function file(name, size) {
  return { name, kind: 'file', getFile: async () => ({ size }) };
}

test('reads logical file sizes, keeps empty folders, and records access errors', async () => {
  const progress = [];
  const root = await scanFolder(dir('Photos', [
    dir('Empty', []), dir('2026', [file('a.raw', 900)]), file('catalog', 12),
    { kind: 'file', name: 'denied', getFile() { throw Error('denied'); } },
    { kind: 'directory', name: 'private', values() { throw Error('denied'); } },
  ]), { onProgress: snapshot => progress.push(snapshot) });
  assert.equal(root.name, 'Photos');
  assert.equal(root.metric, 'logical');
  assert.deepEqual(root.scan, { files: 3, directories: 4, errors: 2, cancelled: false });
  assert.deepEqual(root.children[0].children, [{ name: 'a.raw', kind: 'file', size: 900 }]);
  assert.deepEqual(root.children.find(n => n.name === 'Empty').children, []);
  assert.ok(root.children.find(n => n.name === 'private').unreadable);
  assert.ok(root.children.find(n => n.name === 'denied').unreadable);
  assert.equal(progress.at(-1).bytes, 912);
  assert.deepEqual(progress.at(-1).top.slice(0, 2).map(n => n.name), ['2026', 'catalog']);
});

test('cancels a pending metadata read while preserving already counted bytes', async () => {
  const controller = new AbortController();
  const pending = { name: 'pending', kind: 'file', getFile() {
    controller.abort();
    return new Promise(() => {});
  } };
  const root = await scanFolder(dir('root', [file('complete', 17), pending]), { signal: controller.signal });
  assert.equal(root.scan.cancelled, true);
  assert.equal(root.size, 17);
  assert.equal(root.scan.errors, 0);
  assert.equal(root.children.length, 1);
});

test('file-list fallback bounds wide and deep maps while preserving item sums', async () => {
  const files = Array.from({ length: 7000 }, (_, i) => ({
    webkitRelativePath: 'root/d' + (i % 10) + '/f' + i, size: i,
  }));
  files.push({ webkitRelativePath: 'root/' + 'deep/'.repeat(250) + 'last', size: 13 });
  const root = await scanFolder(files);
  let nodes = 0;
  function check(node, depth) {
    nodes++;
    assert.ok(depth <= 64);
    if (node.children) {
      assert.ok(node.children.length <= 256);
      assert.equal(node.children.reduce((total, child) => total + child.size, 0), node.size);
      for (const child of node.children) check(child, depth + 1);
    }
  }
  check(root, 0);
  assert.ok(nodes <= 2048);
  assert.equal(root.name, 'root');
  assert.equal(root.scan.files, files.length);
  assert.equal(root.size, files.reduce((sum, f) => sum + f.size, 0));
  assert.ok(root.children[0].children.some(n => n.name === 'f6999'));
});

test('empty fallback produces a named empty tree', async () => {
  const root = await scanFolder([]);
  assert.equal(root.name, 'Selected folder');
  assert.equal(root.size, 0);
  assert.deepEqual(root.children, []);
});
