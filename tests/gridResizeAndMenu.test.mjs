import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "vite";

const store = new Map();
let throwOnGet = false;
let throwOnSet = false;
globalThis.localStorage = {
  getItem: (key) => {
    if (throwOnGet) throw new Error("Storage read denied");
    return store.get(key) ?? null;
  },
  setItem: (key, value) => {
    if (throwOnSet) throw new Error("Storage quota exceeded");
    store.set(key, String(value));
  },
  removeItem: (key) => store.delete(key),
};
globalThis.window = Object.assign(new EventTarget(), {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { languages: ["en-US"] } });

const vite = await createServer({
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom",
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());

const colWidths = await vite.ssrLoadModule("/src/gridColumnWidths.ts");
const sel = await vite.ssrLoadModule("/src/gridSelection.ts");
const tv = await vite.ssrLoadModule("/src/tableViewHelpers.ts");
const { clampMenuPosition } = await vite.ssrLoadModule("/src/components/GridContextMenu.tsx");

test("clampColumnWidth clamps to [56, 960], rounds, and rejects invalid inputs", () => {
  assert.equal(colWidths.GRID_COL_MIN_WIDTH, 56);
  assert.equal(colWidths.GRID_COL_MAX_WIDTH, 960);
  assert.equal(colWidths.clampColumnWidth(12), 56);
  assert.equal(colWidths.clampColumnWidth(55.4), 56);
  assert.equal(colWidths.clampColumnWidth(240.6), 241);
  assert.equal(colWidths.clampColumnWidth(1500), 960);
  assert.equal(colWidths.clampColumnWidth("320"), 320);
  assert.equal(colWidths.clampColumnWidth(0), null);
  assert.equal(colWidths.clampColumnWidth(-100), null);
  assert.equal(colWidths.clampColumnWidth(NaN), null);
  assert.equal(colWidths.clampColumnWidth(Infinity), null);
  assert.equal(colWidths.clampColumnWidth(""), null);
  assert.equal(colWidths.clampColumnWidth(null), null);
  assert.equal(colWidths.clampColumnWidth(undefined), null);
});

function nullProtoObj(entries) {
  return Object.assign(Object.create(null), entries);
}

test("column width persistence isolates tables, clamps on read, ignores removed columns and defaults added columns", () => {
  store.clear();
  const scopeA = colWidths.buildTableColumnWidthScope("conn-1", "app", "public", "users");
  const scopeB = colWidths.buildTableColumnWidthScope("conn-1", "app", "public", "orders");
  const scopeDots = colWidths.buildTableColumnWidthScope("conn.1", "a.b", "c", "d");
  const scopeDots2 = colWidths.buildTableColumnWidthScope("conn", "1.a", "b.c", "d");
  assert.notEqual(scopeDots, scopeDots2);

  colWidths.writeTableColumnWidths(scopeA, { id: 80, name: 280, old_col: 190 });
  colWidths.writeTableColumnWidths(scopeB, { id: 120, total: 420 });

  // Isolation across tables
  assert.deepEqual(colWidths.readTableColumnWidths(scopeA), nullProtoObj({ id: 80, name: 280, old_col: 190 }));
  assert.deepEqual(colWidths.readTableColumnWidths(scopeB), nullProtoObj({ id: 120, total: 420 }));

  // Filtering against current schema drops removed columns and omits newly added columns (auto width)
  assert.deepEqual(
    colWidths.readTableColumnWidths(scopeA, ["id", "name", "new_col"]),
    nullProtoObj({ id: 80, name: 280 }),
  );

  // Clamping out-of-bounds persisted values on read
  store.set(
    colWidths.GRID_COL_STORAGE_KEY,
    JSON.stringify({
      v: 1,
      order: [scopeA],
      tables: {
        [scopeA]: { id: 12, name: 5000, bad: -5, nan: "abc" },
      },
    }),
  );
  assert.deepEqual(colWidths.readTableColumnWidths(scopeA), nullProtoObj({ id: 56, name: 960 }));

  // Clearing all widths for a table removes its entry
  colWidths.writeTableColumnWidths(scopeA, {});
  assert.deepEqual(colWidths.readTableColumnWidths(scopeA), nullProtoObj({}));
});

test("column width persistence enforces LRU cap of 100 tables and survives corrupt JSON / oversized / storage errors", () => {
  store.clear();
  for (let i = 0; i < 100; i++) {
    const scope = colWidths.buildTableColumnWidthScope("c", "db", "s", `t_${i}`);
    colWidths.writeTableColumnWidths(scope, { id: 60 + i });
  }
  const oldestScope = colWidths.buildTableColumnWidthScope("c", "db", "s", "t_0");
  const secondScope = colWidths.buildTableColumnWidthScope("c", "db", "s", "t_1");
  const extraScope = colWidths.buildTableColumnWidthScope("c", "db", "s", "t_100");

  // Re-writing t_0 promotes it to MRU so adding t_100 evicts t_1 instead of t_0
  colWidths.writeTableColumnWidths(oldestScope, { id: 222 });
  colWidths.writeTableColumnWidths(extraScope, { id: 333 });

  assert.deepEqual(colWidths.readTableColumnWidths(oldestScope), nullProtoObj({ id: 222 }));
  assert.deepEqual(colWidths.readTableColumnWidths(secondScope), nullProtoObj({}));
  assert.deepEqual(colWidths.readTableColumnWidths(extraScope), nullProtoObj({ id: 333 }));

  const parsed = JSON.parse(store.get(colWidths.GRID_COL_STORAGE_KEY));
  assert.equal(parsed.order.length, 100);
  assert.equal(Object.keys(parsed.tables).length, 100);

  // Corrupt JSON, oversized raw payload, and hostile shapes never throw
  const oversized = "x".repeat(colWidths.GRID_COL_MAX_STORAGE_CHARS + 1);
  for (const raw of ["{bad json", "null", "[]", '{"v":2,"tables":{}}', '{"v":1,"tables":"oops"}', oversized]) {
    store.set(colWidths.GRID_COL_STORAGE_KEY, raw);
    assert.deepEqual(colWidths.readTableColumnWidths(oldestScope), nullProtoObj({}));
  }
  // Writing after corrupt JSON cleanly recovers
  colWidths.writeTableColumnWidths(oldestScope, { id: 140 });
  assert.deepEqual(colWidths.readTableColumnWidths(oldestScope), nullProtoObj({ id: 140 }));

  // Restricted localStorage exceptions are swallowed safely
  throwOnGet = true;
  assert.deepEqual(colWidths.readTableColumnWidths(oldestScope), nullProtoObj({}));
  throwOnGet = false;
  throwOnSet = true;
  assert.doesNotThrow(() => colWidths.writeTableColumnWidths(oldestScope, { id: 180 }));
  throwOnSet = false;
});

test("isCellInSelection and getSelectedCells match rectangular, full-row and non-contiguous selections", () => {
  assert.equal(sel.isCellInSelection(sel.EMPTY_SELECTION, 0, 0, 4), false);
  assert.deepEqual(sel.getSelectedCells(sel.EMPTY_SELECTION, 4), []);

  // Reversed range: anchor (2, 2) -> focus (1, 1)
  const r0 = sel.selectSingleCell(2, 2, 5, 4);
  const range = sel.extendRangeSelection(r0, 1, 1, 5, 4, false);
  assert.equal(sel.isCellInSelection(range, 1, 1, 4), true);
  assert.equal(sel.isCellInSelection(range, 2, 2, 4), true);
  assert.equal(sel.isCellInSelection(range, 1, 2, 4), true);
  assert.equal(sel.isCellInSelection(range, 0, 1, 4), false);
  assert.equal(sel.isCellInSelection(range, 2, 3, 4), false);
  assert.deepEqual(sel.getSelectedCells(range, 4), [
    { r: 1, c: 1 },
    { r: 1, c: 2 },
    { r: 2, c: 1 },
    { r: 2, c: 2 },
  ]);

  // Non-contiguous rows selected in reverse order: row 3 then row 1
  const m0 = sel.selectWholeRow(3, 5, 3);
  const multiRows = sel.toggleRowSelection(m0, 1, 0, 5, 3);
  assert.equal(sel.isCellInSelection(multiRows, 1, 2, 3), true);
  assert.equal(sel.isCellInSelection(multiRows, 3, 0, 3), true);
  assert.equal(sel.isCellInSelection(multiRows, 2, 0, 3), false);
  assert.deepEqual(
    sel.getSelectedCells(multiRows, 3).map((c) => `${c.r}:${c.c}`),
    ["1:0", "1:1", "1:2", "3:0", "3:1", "3:2"],
  );
});

test("serializeSelectionToCsv follows RFC 4180, honors dirty edits and visual ascending order", () => {
  const rows = [
    [1, "plain", 'say "hi"', "a,b"],
    [2, "line1\nline2", null, "cr\r\nlf"],
    [3, "tab\there", true, undefined],
  ];
  const dirty = new Map([["1:2", "edited, \"val\""]]);
  const valueAt = (r, c) => (dirty.has(`${r}:${c}`) ? dirty.get(`${r}:${c}`) : rows[r][c]);

  // Single cell with comma
  const single = sel.selectSingleCell(0, 3, 3, 4);
  assert.equal(sel.serializeSelectionToCsv(single, 4, valueAt), '"a,b"');

  // Reversed rectangular range (2,1) -> (0,3)
  const range = sel.extendRangeSelection(sel.selectSingleCell(2, 1, 3, 4), 0, 3, 3, 4, false);
  assert.equal(
    sel.serializeSelectionToCsv(range, 4, valueAt),
    [
      'plain,"say ""hi""","a,b"',
      '"line1\nline2","edited, ""val""","cr\r\nlf"',
      'tab\there,true,',
    ].join("\n"),
  );

  // Non-contiguous rows selected out of order (row 2 then row 0) -> ascending order
  const multi = sel.toggleRowSelection(sel.selectWholeRow(2, 3, 4), 0, 0, 3, 4);
  assert.equal(
    sel.serializeSelectionToCsv(multi, 4, valueAt),
    [
      '1,plain,"say ""hi""","a,b"',
      '3,tab\there,true,',
    ].join("\n"),
  );
});

test("serializeSelectionToJson emits 2-space pretty JSON with typed values, SQL NULL, dirty edits and duplicate column fallback", () => {
  const columns = ["id", "name", "note", "active"];
  const rows = [
    [1, "alpha", null, true],
    [2, "beta", "orig", false],
    [3, "gamma", undefined, true],
  ];
  const dirty = new Map([["1:2", "updated"]]);
  const valueAt = (r, c) => (dirty.has(`${r}:${c}`) ? dirty.get(`${r}:${c}`) : rows[r][c]);

  // Non-contiguous rows selected in reverse order (2 then 0)
  const multi = sel.toggleRowSelection(sel.selectWholeRow(2, 3, 4), 0, 0, 3, 4);
  const json = sel.serializeSelectionToJson(multi, columns, valueAt);
  assert.equal(
    json,
    JSON.stringify(
      [
        { id: 1, name: "alpha", note: null, active: true },
        { id: 3, name: "gamma", note: null, active: true },
      ],
      null,
      2,
    ),
  );

  // Rectangular range including staged dirty edit
  const range = sel.extendRangeSelection(sel.selectSingleCell(1, 1, 3, 4), 1, 2, 3, 4, false);
  assert.deepEqual(JSON.parse(sel.serializeSelectionToJson(range, columns, valueAt)), [
    { name: "beta", note: "updated" },
  ]);

  // Duplicate column names fall back to positional { columns, rows } so no values are lost
  const dupCols = ["id", "id"];
  const dupRows = [[10, 20]];
  const dupRange = sel.extendRangeSelection(sel.selectSingleCell(0, 0, 1, 2), 0, 1, 1, 2, false);
  assert.deepEqual(
    JSON.parse(sel.serializeSelectionToJson(dupRange, dupCols, (r, c) => dupRows[r][c])),
    { columns: ["id", "id"], rows: [[10, 20]] },
  );
});

test("formatFilterByValueSql handles NULL, quotes, numbers, booleans and SQL dialects safely", () => {
  // NULL always uses IS NULL (never = NULL)
  assert.equal(tv.formatFilterByValueSql("note", null, "postgres"), '"note" IS NULL');
  assert.equal(tv.formatFilterByValueSql("note", null, "mysql"), "`note` IS NULL");
  assert.equal(tv.formatFilterByValueSql("note", null, "sqlite"), '"note" IS NULL');
  assert.equal(tv.formatFilterByValueSql("note", null, "d1"), '"note" IS NULL');

  // Identifier escaping
  assert.equal(tv.formatFilterByValueSql('a"b', 1, "postgres"), '"a""b" = 1');
  assert.equal(tv.formatFilterByValueSql("a`b", 1, "mysql"), "`a``b` = 1");

  // Single quotes & empty string
  assert.equal(tv.formatFilterByValueSql("name", "O'Reilly", "postgres"), `"name" = 'O''Reilly'`);
  assert.equal(tv.formatFilterByValueSql("name", "", "mysql"), "`name` = ''");

  // Numbers & booleans
  assert.equal(tv.formatFilterByValueSql("price", -42.5, "postgres"), '"price" = -42.5');
  assert.equal(tv.formatFilterByValueSql("active", true, "postgres"), '"active" = TRUE');
  assert.equal(tv.formatFilterByValueSql("active", false, "sqlite"), '"active" = FALSE');

  // Dialect backslash / NUL / non-finite number escaping matches backend SqlPool::quote_lit
  assert.equal(tv.formatFilterByValueSql("path", "C:\\tmp\\a'b", "postgres"), `"path" = E'C:\\\\tmp\\\\a''b'`);
  assert.equal(tv.formatFilterByValueSql("path", "a\\b", "mysql"), "`path` = CONVERT(X'615c62' USING utf8mb4)");
  assert.equal(tv.formatFilterByValueSql("raw", "a\0b", "mysql"), "`raw` = CONVERT(X'610062' USING utf8mb4)");
  assert.equal(tv.formatFilterByValueSql("path", "a\\'b", "mysql"), "`path` = CONVERT(X'615c2762' USING utf8mb4)");
  assert.equal(tv.formatFilterByValueSql("raw", "a\0b", "sqlite"), `"raw" = CAST(X'610062' AS TEXT)`);
  assert.equal(tv.formatFilterByValueSql("raw", "a\0b", "d1"), `"raw" = CAST(X'610062' AS TEXT)`);
  assert.equal(tv.formatFilterByValueSql("metric", Number.NaN, "postgres"), `"metric" = 'NaN'`);
  assert.equal(tv.formatFilterByValueSql("metric", Number.POSITIVE_INFINITY, "postgres"), `"metric" = 'Infinity'`);
  assert.equal(tv.formatFilterByValueSql("metric", Number.NEGATIVE_INFINITY, "mysql"), "`metric` = '-Infinity'");

  // Visual filter builder for protected connections
  assert.deepEqual(tv.buildVisualFilterByValue("note", null), {
    matchAny: false,
    conditions: [{ column: "note", operator: "isNull", value: "" }],
  });
  assert.deepEqual(tv.buildVisualFilterByValue("name", "O'Reilly"), {
    matchAny: false,
    conditions: [{ column: "name", operator: "equals", value: "O'Reilly" }],
  });
});

test("canFilterCellValue honestly disables NUL-byte strings on protected connections and Postgres", () => {
  assert.equal(tv.canFilterCellValue("a\0b", "postgres", "automatic"), false);
  assert.equal(tv.canFilterCellValue("a\0b", "postgres", "confirm"), false);
  assert.equal(tv.canFilterCellValue("a\0b", "postgres", "browseOnly"), false);
  assert.equal(tv.canFilterCellValue("a\0b", "mysql", "confirm"), false);
  assert.equal(tv.canFilterCellValue("a\0b", "sqlite", "browseOnly"), false);
  assert.equal(tv.canFilterCellValue("a\0b", "sqlite", "automatic"), true);
  assert.equal(tv.canFilterCellValue("a\0b", "mysql", "automatic"), true);
  assert.equal(tv.canFilterCellValue("plain", "postgres", "confirm"), true);
  assert.equal(tv.canFilterCellValue(null, "postgres", "browseOnly"), true);
  assert.equal(tv.canFilterCellValue(42, "mysql", "confirm"), true);
});

test("remapSelectionAfterInsertedRowDelete shifts selection when earlier inserted rows are deleted", () => {
  const baseRows = 4;
  // Base rows stay untouched
  assert.deepEqual(tv.remapSelectionAfterInsertedRowDelete({ r: 2, c: 1 }, baseRows, new Set([0])), { r: 2, c: 1 });
  // Null selection stays null
  assert.equal(tv.remapSelectionAfterInsertedRowDelete(null, baseRows, new Set([0])), null);
  // Deleting the selected inserted row clears selection
  assert.equal(tv.remapSelectionAfterInsertedRowDelete({ r: 4, c: 2 }, baseRows, new Set([0])), null);
  // Deleting an earlier inserted row shifts later inserted selection backward without going out of bounds
  assert.deepEqual(tv.remapSelectionAfterInsertedRowDelete({ r: 5, c: 1 }, baseRows, new Set([0])), { r: 4, c: 1 });
  // Deleting two earlier inserted rows shifts by 2
  assert.deepEqual(tv.remapSelectionAfterInsertedRowDelete({ r: 6, c: 3 }, baseRows, new Set([0, 1])), { r: 4, c: 3 });
  // Deleting a later inserted row keeps earlier inserted selection unchanged
  assert.deepEqual(tv.remapSelectionAfterInsertedRowDelete({ r: 4, c: 1 }, baseRows, new Set([2])), { r: 4, c: 1 });
});

test("clampMenuPosition keeps context menu inside viewport at 1280x800 and 760x480", () => {
  assert.deepEqual(clampMenuPosition(1200, 720, 220, 290, 1280, 800, 8), { left: 1052, top: 502 });
  assert.deepEqual(clampMenuPosition(700, 440, 220, 290, 760, 480, 8), { left: 532, top: 182 });
  assert.deepEqual(clampMenuPosition(-20, -10, 220, 290, 760, 480, 8), { left: 8, top: 8 });
  assert.deepEqual(clampMenuPosition(120, 140, 220, 290, 1280, 800, 8), { left: 120, top: 140 });
});

test("column width persistence supports prototype-named columns without polluting Object.prototype", () => {
  store.clear();
  const protoCols = ["constructor", "toString", "__proto__", "prototype", "valueOf"];
  const scope = colWidths.buildTableColumnWidthScope("c", "db", "public", "proto_tbl");
  const input = Object.assign(colWidths.emptyColumnWidths(), {
    constructor: 140,
    toString: 180,
    ["__proto__"]: 220,
    prototype: 260,
    valueOf: 300,
  });
  assert.equal(Object.hasOwn(input, "__proto__"), true);
  colWidths.writeTableColumnWidths(scope, input);
  const loaded = colWidths.readTableColumnWidths(scope, protoCols);
  assert.equal(Object.getPrototypeOf(loaded), null);
  assert.equal(Object.hasOwn(loaded, "__proto__"), true);
  assert.equal(loaded["__proto__"], 220);
  for (const col of protoCols) {
    assert.equal(Object.hasOwn(loaded, col), true, `Missing own key for prototype-named column ${col}`);
    assert.equal(loaded[col], input[col], `Expected persisted width for prototype-named column ${col}`);
  }
  assert.equal(({}).constructor, Object);
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted"), false);
  assert.equal(typeof ({}).toString, "function");
});

test("serializeSelectionToJson preserves prototype-named columns including __proto__ with string and null values", () => {
  const columns = ["id", "toString", "constructor", "__proto__"];
  const rows = [
    [1, "str-val", "ctor-val", "proto-str"],
    [2, "str-2", "ctor-2", null],
  ];
  const all = sel.extendRangeSelection(sel.selectSingleCell(0, 0, 2, 4), 1, 3, 2, 4, false);
  const json = sel.serializeSelectionToJson(all, columns, (r, c) => rows[r][c]);
  assert.match(json, /"__proto__":\s*"proto-str"/, `Expected string __proto__ key in JSON, got:\n${json}`);
  assert.match(json, /"__proto__":\s*null/, `Expected null __proto__ key in JSON, got:\n${json}`);
  assert.match(json, /"toString":\s*"str-val"/);
  assert.match(json, /"constructor":\s*"ctor-val"/);
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
});

test("PR-B3 CSS block in src/styles.css obeys strict token hygiene and Designer spec", async () => {
  const stylesCss = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  const rootBlock = stylesCss.split(":root {")[1]?.split("}")[0];
  assert.ok(rootBlock, "Missing :root token block");
  const rootTokens = new Set([...rootBlock.matchAll(/--([\w-]+)\s*:/g)].map((m) => `--${m[1]}`));

  const start = stylesCss.indexOf("/* === Lane B 1.6.0 PR-B3 Grid Column Resize & Context Menu === */");
  const end = stylesCss.indexOf("/* === End Lane B 1.6.0 PR-B3 Grid Column Resize & Context Menu === */");
  assert.ok(start > 0 && end > start, "Missing isolated PR-B3 CSS block");
  const block = stylesCss.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, "");

  assert.deepEqual([...block.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0]), []);
  assert.deepEqual([...block.matchAll(/\brgba?\s*\(/gi)].map((m) => m[0]), []);
  assert.deepEqual([...block.matchAll(/--env-[\w-]+/g)].map((m) => m[0]), []);
  const rawZ = [...block.matchAll(/z-index\s*:\s*([^;]+);/g)]
    .map((m) => m[1].trim())
    .filter((v) => !v.includes("var(--z-"));
  assert.deepEqual(rawZ, []);
  const undefinedVars = [...new Set([...block.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]))]
    .filter((name) => !rootTokens.has(name));
  assert.deepEqual(undefinedVars, []);

  // Designer spec checks
  assert.match(block, /\.col-resize-handle:hover::after[\s\S]*?color-mix\(in srgb, var\(--accent\) 75%, var\(--border-default\)\)/);
  assert.match(block, /\.col-resize-handle\.is-resizing::after[\s\S]*?background:\s*var\(--accent\)/);
  assert.match(block, /\.col-resize-handle:focus-visible[\s\S]*?outline:\s*2px solid var\(--focus-ring\)/);
  assert.match(block, /\.grid-context-menu button\.grid-menu-item:disabled:hover/);
  assert.match(block, /\.grid-context-menu button\.grid-menu-item\.danger[\s\S]*?color:\s*var\(--danger-text\)/);
});
