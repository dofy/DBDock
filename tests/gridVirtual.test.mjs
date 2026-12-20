import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/gridVirtual.ts", import.meta.url), "utf8");
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
const {
  GRID_VIRTUAL_THRESHOLD,
  GRID_ROW_HEIGHT,
  shouldWindowRows,
  computeGridWindow,
  clampGridWindow,
  createRafThrottle,
} = await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);

test("virtual scrolling threshold activates strictly above 250 rows and uses 28px row height", () => {
  assert.equal(GRID_VIRTUAL_THRESHOLD, 250);
  assert.equal(GRID_ROW_HEIGHT, 28);
  assert.equal(shouldWindowRows(0), false);
  assert.equal(shouldWindowRows(250), false);
  assert.equal(shouldWindowRows(251), true);
  assert.equal(shouldWindowRows(1000), true);
});

test("computeGridWindow and clampGridWindow align to 28px rows and clamp bounds", () => {
  assert.deepEqual(computeGridWindow(0, 280), { start: 0, count: 36 });
  assert.deepEqual(computeGridWindow(28 * 100, 280), { start: 88, count: 36 });
  assert.deepEqual(computeGridWindow(-50, -10), { start: 0, count: 26 });
  assert.deepEqual(computeGridWindow(Number.NaN, Number.NaN), { start: 0, count: 26 });

  assert.deepEqual(clampGridWindow({ start: 88, count: 36 }, 600), { firstRow: 88, endRow: 124 });
  assert.deepEqual(clampGridWindow({ start: 580, count: 36 }, 600), { firstRow: 580, endRow: 600 });
  assert.deepEqual(clampGridWindow({ start: 700, count: 36 }, 600), { firstRow: 600, endRow: 600 });
  assert.deepEqual(clampGridWindow({ start: 0, count: 36 }, 0), { firstRow: 0, endRow: 0 });
});

test("createRafThrottle coalesces rapid triggers into one frame and cancels on cleanup", () => {
  let nextId = 1;
  const scheduled = new Map();
  const cancelled = [];
  let calls = 0;

  const throttle = createRafThrottle(
    () => { calls += 1; },
    (cb) => {
      const id = nextId++;
      scheduled.set(id, cb);
      return id;
    },
    (id) => {
      cancelled.push(id);
      scheduled.delete(id);
    },
  );

  throttle.trigger();
  throttle.trigger();
  throttle.trigger();
  assert.equal(scheduled.size, 1);
  assert.equal(throttle.isPending(), true);
  assert.equal(calls, 0);

  const [firstId, firstCb] = [...scheduled.entries()][0];
  scheduled.delete(firstId);
  firstCb(16);
  assert.equal(calls, 1);
  assert.equal(throttle.isPending(), false);

  throttle.trigger();
  assert.equal(scheduled.size, 1);
  const [secondId] = [...scheduled.keys()];
  throttle.cancel();
  assert.deepEqual(cancelled, [secondId]);
  assert.equal(scheduled.size, 0);
  assert.equal(throttle.isPending(), false);
  assert.equal(calls, 1);
});

test("styles.css unifies DataGrid windowed and non-windowed row heights at 28px", async () => {
  const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /--grid-row-height:\s*28px\s*;/);
  assert.doesNotMatch(css, /\.grid-windowed\s+td[^{]*\{[^}]*height:\s*24px/);
  assert.match(css, /\.grid\.data-grid\s+:is\(th,\s*td\):not\(\.grid-spacer-cell\)[\s\S]*?height:\s*(?:28px|var\(--grid-row-height,\s*28px\))/);
});
