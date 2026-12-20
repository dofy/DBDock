import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";
import { EditorQueue, QueueCancelled } from "../src/editorQueue.ts";

const store = new Map();
globalThis.localStorage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
globalThis.window = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { languages: ["en-US"] } });

const vite = await createServer({
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom",
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());

const { updateSettings } = await vite.ssrLoadModule("/src/settings.ts");
const { t, tf } = await vite.ssrLoadModule("/src/i18n.ts");

test("EditorQueue reports live queue positions and re-indexes on cancellation", async () => {
  const queue = new EditorQueue();
  const blocker = Promise.withResolvers();
  const positionsA = [];
  const positionsB = [];
  const positionsC = [];

  const a = queue.submit(() => blocker.promise, () => Promise.resolve(), () => {}, p => positionsA.push(p));
  const b = queue.submit(async () => "b", () => Promise.resolve(), () => {}, p => positionsB.push(p));
  const c = queue.submit(async () => "c", () => Promise.resolve(), () => {}, p => positionsC.push(p));

  assert.deepEqual(positionsA, [0]);
  assert.deepEqual(positionsB, [1]);
  assert.deepEqual(positionsC, [2]);

  await b.cancel();
  await assert.rejects(b.promise, QueueCancelled);
  assert.deepEqual(positionsB, [1, 0]);
  assert.deepEqual(positionsC, [2, 1]);

  blocker.resolve("a");
  assert.equal(await a.promise, "a");
  assert.equal(await c.promise, "c");
  assert.deepEqual(positionsC, [2, 1, 0]);
});

test("PR-B3 UI strings are localized across en, zh-CN, zh-TW, and ja without missing placeholders", () => {
  const plainKeys = [
    "SQL filter",
    "Code editor",
    "JSON editor",
    "Unsaved changes",
    "All open tabs",
    "Tab actions",
    "Rename tab",
    "Close tab",
    "Close other tabs",
    "Close tabs to the right",
    "Close tabs",
    "Cancel or finish active work before closing these tabs.",
    "Run again",
    "Running previous SQL snapshot",
  ];
  const templateKeys = [
    ["Query {n}", { n: 3 }, "3"],
    ["Queued (#{position})", { position: 2 }, "2"],
    [" · truncated to {count} rows", { count: 250 }, "250"],
    ["Jump to line {line}", { line: 7 }, "7"],
    ["Jump to line {line}, column {column}", { line: 7, column: 12 }, "12"],
    ["Result {number} ({count})", { number: 2, count: 42 }, "42"],
    ['Discard uncommitted changes in "{name}"?', { name: "public.users" }, "public.users"],
    ["Discard uncommitted changes in {names}?", { names: "public.users" }, "public.users"],
    ["{count} SQL draft(s) exceed the 10-item reopen limit and will be permanently lost.", { count: 2 }, "2"],
    ["{count} running or committing tab(s) will stay open.", { count: 1 }, "1"],
  ];

  for (const language of ["en", "zh-CN", "zh-TW", "ja"]) {
    updateSettings({ language });
    for (const key of plainKeys) {
      const value = t(key);
      assert.ok(value.length > 0, `Empty translation for ${key} in ${language}`);
      if (language !== "en") assert.notEqual(value, key, `Missing ${language} translation for ${key}`);
    }
    for (const [key, params, expectedToken] of templateKeys) {
      const value = tf(key, params);
      assert.ok(value.includes(expectedToken), `Missing interpolated value for ${key} in ${language}: ${value}`);
      assert.ok(!/\{\w+\}/.test(value), `Unreplaced placeholder in ${key} (${language}): ${value}`);
      if (language !== "en") {
        assert.notEqual(value, key.replace(/\{(\w+)\}/g, (_, k) => String(params[k])), `Missing ${language} translation for ${key}`);
      }
    }
  }
});
