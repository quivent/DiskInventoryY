import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../src/treemap-layout.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2021 },
});
const { squarify } = await import("data:text/javascript," + encodeURIComponent(outputText));

test("treemap preserves each weight and fills the viewport across aspect ratios", () => {
  const weights = [97, 71, 53, 37, 31, 29, 13, 11, 2, 1];
  const sum = weights.reduce((total, value) => total + value, 0);
  for (const [width, height] of [[920, 280], [280, 920], [480, 480]]) {
    const bounds = { x: 12, y: 7, width, height };
    const area = width * height;
    const tiles = squarify(weights, value => value, bounds);
    const epsilon = 1e-7;
    assert.equal(tiles.length, weights.length);
    let total = 0;
    for (const [index, tile] of tiles.entries()) {
      const tileArea = tile.width * tile.height;
      total += tileArea;
      assert.ok(Math.abs(tileArea - area * tile.item / sum) < epsilon);
      assert.ok(tile.x >= bounds.x && tile.y >= bounds.y);
      assert.ok(tile.x + tile.width <= bounds.x + width + epsilon);
      assert.ok(tile.y + tile.height <= bounds.y + height + epsilon);
      for (const other of tiles.slice(0, index)) {
        const overlapX = Math.min(tile.x + tile.width, other.x + other.width) - Math.max(tile.x, other.x);
        const overlapY = Math.min(tile.y + tile.height, other.y + other.height) - Math.max(tile.y, other.y);
        assert.ok(overlapX < epsilon || overlapY < epsilon);
      }
    }
    assert.ok(Math.abs(total - area) < epsilon);
  }
});

test("treemap skips empty or invalid weights and empty viewports", () => {
  const bounds = { x: 10, y: 5, width: 900, height: 400 };
  assert.deepEqual(squarify([0, 7, -1, NaN], value => value, bounds), [{ ...bounds, item: 7 }]);
  assert.deepEqual(squarify([1], value => value, { ...bounds, width: 0 }), []);
});
