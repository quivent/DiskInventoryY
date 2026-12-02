import assert from 'node:assert/strict';
import test from 'node:test';
import {analyzeFolder} from '../world/analysis.js';
import {scanFolder} from '../world/folder-scan.js';
import {parseScan} from '../world/import.js';

function report(path, totalSize, entries) {
  return parseScan({
    path,
    metric: 'allocated',
    total_size: totalSize,
    entries: entries.map(([suffix, size, directory = false]) => ({
      path: `${path}/${suffix}`,
      size,
      is_directory: directory,
    })),
  });
}

test('scope search ranks full paths and counts each matched branch once', () => {
  const root = report('/Users/jay/Work', 140, [
    ['Atlas', 100, true],
    ['Atlas/Résumé', 60, true],
    ['Atlas/Résumé/draft.txt', 20],
    ['Résumé.pdf', 10],
  ]);
  const atlas = root.children[0];
  const chain = [root, atlas];
  const {entries, size, share, folderPath} = analyzeFolder(chain, {query: ' RE\u0301SUME\u0301 '});

  assert.deepEqual(entries.map(entry => [entry.path, entry.size, entry.share]), [
    ['/Users/jay/Work/Atlas/Résumé', 60, 0.6],
    ['/Users/jay/Work/Atlas/Résumé/draft.txt', 20, 0.2],
  ]);
  assert.deepEqual(entries[1].chain, [...chain, atlas.children[0], entries[1].node]);
  assert.equal(entries[1].node, atlas.children[0].children.find(node => node.name === 'draft.txt'));
  assert.equal(size, 60);
  assert.equal(share, 0.6);
  assert.equal(folderPath, '/Users/jay/Work/Atlas');
  assert.equal(analyzeFolder(chain, {query: '/Work/Atlas/Résumé/draft.txt'}).size, 20);
});

test('artifact search uses native names, context, marker files and outermost matches', () => {
  const root = report('/Users/jay/.cargo', 160, [
    ['registry', 40, true],
    ['registry/node_modules', 35, true],
    ['Project/vendor', 30, true],
    ['Project/go.work', 1],
    ['Python/venv', 25, true],
    ['Python/venv/pyvenv.cfg', 1],
    ['Python/other/venv', 16, true],
    ['Python/elsewhere/venv/pyvenv.cfg', 1, true],
    ['Assets/vendor', 15, true],
    ['Assets/target', 9],
    ['Assets/cmake-build-release', 5, true],
    ['managed-build-cache', 4, true],
    ['tauri-build-cache', 3, true],
    ['Assets/managed-build-cache', 2, true],
  ]);
  const {entries, size, share} = analyzeFolder([root], {artifactsOnly: true});
  assert.deepEqual(entries.map(entry => entry.path), [
    '/Users/jay/.cargo/registry',
    '/Users/jay/.cargo/Project/vendor',
    '/Users/jay/.cargo/Python/venv',
    '/Users/jay/.cargo/Assets/cmake-build-release',
    '/Users/jay/.cargo/managed-build-cache',
    '/Users/jay/.cargo/tauri-build-cache',
  ]);
  assert.equal(size, 107);
  assert.equal(share, 107 / 160);
  assert.equal(analyzeFolder([root], {artifactsOnly: true, query: 'node_modules'}).size, 0);
  assert.equal(analyzeFolder([root], {artifactsOnly: true, query: 'project'}).size, 30);
  const scoped = analyzeFolder(entries[0].chain, {artifactsOnly: true});
  assert.deepEqual(scoped.entries.map(entry => entry.path), ['/Users/jay/.cargo/registry']);
  assert.equal(scoped.share, 1);
});

test('unlisted bytes remain in ordinary folders and lack individual paths', () => {
  const root = report('/Volumes/Media', 50, [['actual.file', 20]]);
  const ordinary = analyzeFolder([root]);
  assert.deepEqual(ordinary.entries.map(entry => entry.path), [null, '/Volumes/Media/actual.file']);
  assert.equal(ordinary.size, 50);
  assert.equal(ordinary.share, 1);
  assert.equal(analyzeFolder([root], {query: 'unlisted'}).size, 0);
  assert.equal(analyzeFolder([root], {query: '.file'}).share, 0.4);
  assert.equal(analyzeFolder([root], {artifactsOnly: true}).size, 0);
  assert.equal(analyzeFolder([report('/Empty', 0, [])]).share, 0);
});

test('artifact paths can begin at the browser-selected directory', async () => {
  const root = await scanFolder([{webkitRelativePath: '.cargo/registry/download.crate', size: 12}]);
  const result = analyzeFolder([root], {artifactsOnly: true});
  assert.deepEqual(result.entries.map(entry => entry.path), ['.cargo/registry']);
  assert.equal(result.size, 12);
});

test('native reports of a selected artifact represent its root and omitted contents once', () => {
  const scan = {
    path: '/Users/jay/Project/vendor', metric: 'allocated', total_size: 4096, total_files: 1,
    entries: [{path: '/Users/jay/Project/vendor', size: 4096, is_directory: true, files: 1}],
  };
  const root = parseScan(scan);
  assert.equal(root.size, 4096);
  assert.deepEqual(root.children, [{name: 'Unlisted contents', size: 4096, kind: 'unlisted'}]);
  const result = analyzeFolder([root], {artifactsOnly: true});
  assert.deepEqual(result.entries.map(entry => [entry.path, entry.size]), [[scan.path, 4096]]);
  assert.equal(result.share, 1);
  assert.equal(analyzeFolder([root], {query: 'payload'}).size, 0);

  const entry = scan.entries[0];
  const zero = parseScan({...scan, total_size: 0, entries: [{...entry, size: 0}]});
  assert.deepEqual(zero.children, [{name: 'Unlisted contents', size: 0, kind: 'unlisted'}]);
  assert.throws(() => parseScan({...scan, entries: [{...entry, size: 8192}]}), /size must match/);
  assert.throws(() => parseScan({...scan, entries: [{...entry, files: 2}]}), /file count must match/);
  assert.throws(() => parseScan({...scan, entries: [{...entry, is_directory: false}]}), /only directory entry/);
  assert.throws(() => parseScan({...scan, entries: [entry, entry]}), /only directory entry/);
});
