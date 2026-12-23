import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "vite";

const store = new Map();
globalThis.localStorage = {
  getItem: (key) => store.get(key) ?? null,
  setItem: (key, value) => store.set(key, String(value)),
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

const sel = await vite.ssrLoadModule("/src/gridSelection.ts");
const { serializeResult } = await vite.ssrLoadModule("/src/sqlResultExport.ts");
const { clampMenuPosition } = await vite.ssrLoadModule("/src/components/GridContextMenu.tsx");
const { t, tf, tfPlural } = await vite.ssrLoadModule("/src/i18n.ts");
const { updateSettings } = await vite.ssrLoadModule("/src/settings.ts");

test("extractSelectionResult handles single cell, reversed rectangular range, and non-contiguous multi-row visual ascending order", () => {
  const columns = ["id", "name", "note", "active"];
  const rows = [
    [1, "Alice", "r0", true],
    [2, "Bob", null, false],
    [3, "Cara", undefined, true],
    [4, "Dan", "r3", false],
  ];
  const dirty = new Map([["1:2", "staged-edit"]]);
  const valueAt = (r, c) => (dirty.has(`${r}:${c}`) ? dirty.get(`${r}:${c}`) : rows[r][c]);

  // Single cell
  const single = sel.selectSingleCell(1, 2, 4, 4);
  assert.deepEqual(sel.extractSelectionResult(single, columns, valueAt), {
    columns: ["note"],
    rows: [["staged-edit"]],
  });

  // Reversed rectangular range: anchor (2, 2) -> focus (0, 1) -> ascending rows 0..2, cols 1..2
  const rect = sel.extendRangeSelection(sel.selectSingleCell(2, 2, 4, 4), 0, 1, 4, 4, false);
  assert.deepEqual(sel.extractSelectionResult(rect, columns, valueAt), {
    columns: ["name", "note"],
    rows: [
      ["Alice", "r0"],
      ["Bob", "staged-edit"],
      ["Cara", null], // undefined (untouched inserted DEFAULT) normalized to null
    ],
  });

  // Non-contiguous rows selected in reverse order: row 3, then row 0, then row 2 -> ascending [0, 2, 3]
  let multi = sel.selectWholeRow(3, 4, 4);
  multi = sel.toggleRowSelection(multi, 0, 0, 4, 4);
  multi = sel.toggleRowSelection(multi, 2, 0, 4, 4);
  assert.deepEqual(sel.extractSelectionResult(multi, columns, valueAt), {
    columns: ["id", "name", "note", "active"],
    rows: [
      [1, "Alice", "r0", true],
      [3, "Cara", null, true],
      [4, "Dan", "r3", false],
    ],
  });
});

test("serializeSelectionExport delegates to serializeResult with CSV formula-injection neutralization and CRLF", () => {
  const columns = ["formula", "plus", "minus", "at", "ws", "num", "empty"];
  const rows = [
    ["=SUM(A1)", "+1", "-1", "@cmd", "\t=evil", -5, null],
    ["\n=nl", " =spaced", 'say "hi"', "a,b", undefined, 42, ""],
  ];
  const all = sel.extendRangeSelection(sel.selectSingleCell(0, 0, 2, 7), 1, 6, 2, 7, false);
  const valueAt = (r, c) => rows[r][c];

  const extracted = sel.extractSelectionResult(all, columns, valueAt);
  const csv = sel.serializeSelectionExport(all, columns, valueAt, "csv");
  assert.equal(csv, serializeResult(extracted, "csv"));
  assert.equal(
    csv,
    [
      '"formula","plus","minus","at","ws","num","empty"',
      `"'=SUM(A1)","'+1","'-1","'@cmd","'\t=evil","-5",`,
      `"'\n=nl","' =spaced","say ""hi""","a,b",,"42",""`,
    ].join("\r\n") + "\r\n",
  );
});

test("extractSelectionResult and serializeSelectionExport preserve duplicate and prototype-named columns without polluting Object.prototype", () => {
  const columns = ["constructor", "toString", "__proto__", "prototype", "valueOf", "id", "id"];
  const rows = [
    ["ctor-1", "toStr-1", "proto-1", "p-1", "val-1", 10, 20],
    ["ctor-2", "toStr-2", null, undefined, "val-2", 30, 40],
  ];
  const all = sel.extendRangeSelection(sel.selectSingleCell(0, 0, 2, 7), 1, 6, 2, 7, false);
  const valueAt = (r, c) => rows[r][c];

  const extracted = sel.extractSelectionResult(all, columns, valueAt);
  assert.deepEqual(extracted.columns, columns);
  assert.deepEqual(extracted.rows, [
    ["ctor-1", "toStr-1", "proto-1", "p-1", "val-1", 10, 20],
    ["ctor-2", "toStr-2", null, null, "val-2", 30, 40],
  ]);

  const json = sel.serializeSelectionExport(all, columns, valueAt, "json");
  assert.equal(json, serializeResult(extracted, "json"));
  const parsed = JSON.parse(json);
  assert.deepEqual(parsed.columns, columns);
  assert.deepEqual(parsed.rows, extracted.rows);

  // Object.prototype must remain completely unpolluted
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
  assert.equal(({}).constructor, Object);
  assert.equal(typeof ({}).toString, "function");
  assert.equal(typeof ({}).valueOf, "function");
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted"), false);
});

test("sanitizeExportFileName strips path traversal, separators, NUL/control chars, reserved chars, and falls back to selection", () => {
  // Standard table / query result names
  assert.equal(sel.sanitizeExportFileName("users", "csv"), "users-selection.csv");
  assert.equal(sel.sanitizeExportFileName("users", "json"), "users-selection.json");
  assert.equal(sel.sanitizeExportFileName("result-1", "csv"), "result-1-selection.csv");
  assert.equal(sel.sanitizeExportFileName("用户_表", "json"), "用户_表-selection.json");

  // Path traversal, separators, NUL/control chars, reserved filename chars, redundant .csv
  const nasty = sel.sanitizeExportFileName("../evil/name\0:*.csv", "csv");
  assert.equal(nasty, "evil-name-selection.csv");
  assert.ok(!/[/\\<>:"|?*\u0000-\u001f\u007f]/.test(nasty), `Unsafe chars remained in ${nasty}`);
  assert.ok(!nasty.includes(".."), `Path traversal remained in ${nasty}`);

  const winNasty = sel.sanitizeExportFileName("..\\foo\\bar<>|?\"*\r\n\t.json", "json");
  assert.equal(winNasty, "foo-bar-selection.json");
  assert.ok(!/[/\\<>:"|?*\u0000-\u001f\u007f]/.test(winNasty));

  // Empty, whitespace, punctuation-only, or nullish -> fallback to "selection.<ext>"
  for (const empty of ["", "   ", null, undefined, "../../", "..\\..\\", ":*?<>|", "\0\n\t", "...", ".csv", ".json"]) {
    assert.equal(sel.sanitizeExportFileName(empty, "csv"), "selection.csv", `Expected fallback for ${JSON.stringify(empty)}`);
    assert.equal(sel.sanitizeExportFileName(empty, "json"), "selection.json", `Expected fallback for ${JSON.stringify(empty)}`);
  }

  // Windows reserved device name stays safe because -selection suffix is attached
  assert.equal(sel.sanitizeExportFileName("CON", "csv"), "CON-selection.csv");

  // Very long names are bounded without splitting surrogate pairs
  const longName = "😀".repeat(100);
  const bounded = sel.sanitizeExportFileName(longName, "csv");
  assert.ok(bounded.endsWith("-selection.csv"));
  assert.ok(Buffer.byteLength(bounded, "utf8") <= 275);
  assert.ok(!/[\uD800-\uDFFF]/.test(bounded.replace(/\p{Emoji}/gu, "")));
});

test("empty selection guards return empty result and empty serialized string", () => {
  const columns = ["id", "name"];
  const valueAt = () => "x";

  assert.deepEqual(sel.extractSelectionResult(sel.EMPTY_SELECTION, columns, valueAt), { columns: [], rows: [] });
  assert.equal(sel.serializeSelectionExport(sel.EMPTY_SELECTION, columns, valueAt, "csv"), "");
  assert.equal(sel.serializeSelectionExport(sel.EMPTY_SELECTION, columns, valueAt, "json"), "");

  // Empty columns
  const cell = sel.selectSingleCell(0, 0, 2, 2);
  assert.deepEqual(sel.extractSelectionResult(cell, [], valueAt), { columns: [], rows: [] });
  assert.equal(sel.serializeSelectionExport(cell, [], valueAt, "csv"), "");

  // Empty rows set
  const emptyRowsState = { kind: "rows", rows: new Set(), anchor: { r: 0, c: 0 }, focus: { r: 0, c: 0 } };
  assert.deepEqual(sel.extractSelectionResult(emptyRowsState, columns, valueAt), { columns: [], rows: [] });
  assert.equal(sel.serializeSelectionExport(emptyRowsState, columns, valueAt, "json"), "");
});

test("extractSelectionResult and serializeSelectionExport honor includeRow predicate for live, inserted, and staged-deleted rows", () => {
  const columns = ["id", "name", "note"];
  const rows = [
    [1, "Alice", "live-0"],
    [2, "Bob", "orig-1"],
    [3, "Cara", "live-2"],
    [undefined, "Eve", undefined], // staged inserted row
  ];
  const dirty = new Map([["1:2", "discarded-edit-on-deleted"]]);
  const deletedRows = new Set([1]);
  const includeRow = (r) => !deletedRows.has(r);
  const valueAt = (r, c) => (dirty.has(`${r}:${c}`) ? dirty.get(`${r}:${c}`) : rows[r][c]);

  // Rectangular range covering live (0, 2) + deleted (1) + inserted (3)
  const rect = sel.extendRangeSelection(sel.selectSingleCell(0, 0, 4, 3), 3, 2, 4, 3, false);
  const extractedRect = sel.extractSelectionResult(rect, columns, valueAt, { includeRow, rowCount: 4 });
  assert.deepEqual(extractedRect, {
    columns: ["id", "name", "note"],
    rows: [
      [1, "Alice", "live-0"],
      [3, "Cara", "live-2"],
      [null, "Eve", null],
    ],
  });
  const csv = sel.serializeSelectionExport(rect, columns, valueAt, "csv", { includeRow, rowCount: 4 });
  assert.equal(csv, serializeResult(extractedRect, "csv"));
  assert.ok(!csv.includes("Bob") && !csv.includes("discarded-edit-on-deleted"));
  const json = sel.serializeSelectionExport(rect, columns, valueAt, "json", { includeRow, rowCount: 4 });
  assert.equal(json, serializeResult(extractedRect, "json"));

  // Non-contiguous multi-row selection in reverse click order: inserted (3), deleted (1), live (0)
  let multi = sel.selectWholeRow(3, 4, 3);
  multi = sel.toggleRowSelection(multi, 1, 0, 4, 3);
  multi = sel.toggleRowSelection(multi, 0, 0, 4, 3);
  assert.deepEqual(sel.extractSelectionResult(multi, columns, valueAt, { includeRow, rowCount: 4 }), {
    columns: ["id", "name", "note"],
    rows: [
      [1, "Alice", "live-0"],
      [null, "Eve", null],
    ],
  });

  // Deleted-only selection -> empty result and empty serialized output
  const deletedOnly = sel.selectWholeRow(1, 4, 3);
  assert.deepEqual(sel.extractSelectionResult(deletedOnly, columns, valueAt, { includeRow, rowCount: 4 }), {
    columns: [],
    rows: [],
  });
  assert.equal(sel.serializeSelectionExport(deletedOnly, columns, valueAt, "csv", { includeRow, rowCount: 4 }), "");
  assert.equal(sel.serializeSelectionExport(deletedOnly, columns, valueAt, "json", { includeRow, rowCount: 4 }), "");
});

test("extractSelectionResult and serializeSelectionExport enforce rowCount upper bound for standalone callers", () => {
  const columns = ["id", "name"];
  const rows = [
    [1, "Alice"],
    [2, "Bob"],
    [3, "Cara"],
  ];
  const accessedRows = [];
  const valueAt = (r, c) => {
    accessedRows.push(r);
    return rows[r]?.[c];
  };

  // Unclamped rectangular range extending past rowCount=3
  const outOfBoundsRange = {
    kind: "range",
    anchor: { r: 1, c: 0 },
    focus: { r: 5, c: 1 },
    fullRows: false,
  };
  const extractedRange = sel.extractSelectionResult(outOfBoundsRange, columns, valueAt, { rowCount: 3 });
  assert.deepEqual(extractedRange, {
    columns: ["id", "name"],
    rows: [
      [2, "Bob"],
      [3, "Cara"],
    ],
  });
  assert.ok(accessedRows.every((r) => r >= 0 && r < 3), `Out-of-bounds row read: ${JSON.stringify(accessedRows)}`);

  // Unclamped multi-row set with negative and >= rowCount indices
  accessedRows.length = 0;
  const outOfBoundsRows = {
    kind: "rows",
    rows: new Set([-1, 0, 2, 3, 99]),
    anchor: { r: 0, c: 0 },
    focus: { r: 2, c: 0 },
  };
  assert.deepEqual(sel.extractSelectionResult(outOfBoundsRows, columns, valueAt, { rowCount: 3 }), {
    columns: ["id", "name"],
    rows: [
      [1, "Alice"],
      [3, "Cara"],
    ],
  });
  assert.ok(accessedRows.every((r) => r >= 0 && r < 3), `Out-of-bounds row read: ${JSON.stringify(accessedRows)}`);

  // rowCount=0 yields empty output
  assert.deepEqual(sel.extractSelectionResult(outOfBoundsRows, columns, valueAt, { rowCount: 0 }), {
    columns: [],
    rows: [],
  });
  assert.equal(sel.serializeSelectionExport(outOfBoundsRows, columns, valueAt, "csv", { rowCount: 0 }), "");
});

test("DataGrid runExportSelection snapshots before save() and defers serializeResult until after path & mounted guards", async () => {
  // 1. Extracted snapshot is decoupled from subsequent source array / dirty-map mutations
  const columns = ["id", "name"];
  const rows = [
    [1, "Alice"],
    [2, "Bob"],
  ];
  const dirty = new Map([["0:1", "Alice-before"]]);
  const valueAt = (r, c) => (dirty.has(`${r}:${c}`) ? dirty.get(`${r}:${c}`) : rows[r][c]);
  const range = sel.extendRangeSelection(sel.selectSingleCell(0, 0, 2, 2), 1, 1, 2, 2, false);
  const snapshot = sel.extractSelectionResult(range, columns, valueAt, { rowCount: rows.length });
  dirty.set("0:1", "MUTATED");
  rows[1][1] = "MUTATED_ROW";
  assert.equal(
    serializeResult(snapshot, "csv"),
    '"id","name"\r\n"1","Alice-before"\r\n"2","Bob"\r\n',
  );

  // 2. Static ordering contract in DataGrid.tsx: snapshot before await save(), serializeResult only after path+mounted guard
  const dataGridSrc = await readFile(new URL("../src/components/DataGrid.tsx", import.meta.url), "utf8");
  const fnStart = dataGridSrc.indexOf("const runExportSelection = useCallback(");
  const fnEnd = dataGridSrc.indexOf("useLayoutEffect(() => {\n    const ref = exportSelection?.controllerRef;");
  assert.ok(fnStart > 0 && fnEnd > fnStart, "Could not locate runExportSelection in DataGrid.tsx");
  const fnBody = dataGridSrc.slice(fnStart, fnEnd);

  const extractIdx = fnBody.indexOf("extractSelectionResult(");
  const saveIdx = fnBody.indexOf("await save(");
  const pathGuardIdx = fnBody.indexOf('if (typeof path !== "string" || !path || !mountedRef.current) return;');
  const serializeIdx = fnBody.indexOf("serializeResult(snapshot");
  const writeIdx = fnBody.indexOf("await api.writeSqlFile(");

  assert.ok(extractIdx > 0, "Missing extractSelectionResult() in runExportSelection");
  assert.ok(saveIdx > extractIdx, "extractSelectionResult() must execute synchronously before await save()");
  assert.ok(pathGuardIdx > saveIdx, "Path & mounted guard must execute immediately after await save()");
  assert.ok(serializeIdx > pathGuardIdx, "serializeResult() must be deferred until after path & mounted guard");
  assert.ok(writeIdx > serializeIdx, "api.writeSqlFile() must run after serializeResult()");
  assert.equal(fnBody.indexOf("serializeSelectionExport("), -1, "runExportSelection must not eagerly call serializeSelectionExport() before save()");
});

test("native N2 expectations equal what the product serializers produce for the same gestures", async () => {
  const { COLUMNS, expectedOutputs, syntheticRows } = await import("../scripts/native/lib/fixtures.mjs");
  const exp = expectedOutputs({ nonce: "kabc", filterK: 50 });
  const page = syntheticRows(100);
  const cols = COLUMNS.length;

  // Click id=2 label, Shift-click id=10 note.
  const range = sel.extendRangeSelection(sel.selectSingleCell(1, 1, 100, cols), 9, 3, 100, cols, false);
  assert.equal(sel.serializeSelectionExport(range, COLUMNS, (r, c) => page[r][c], "csv", { rowCount: 100 }), exp.csv["range-2-10"]);

  // id=1 label staged, id=3 qty reverted, id=2 marked for deletion, a new row at the end of the page.
  const rows = [...page, [undefined, exp.staged.insert, undefined, undefined]];
  const n = rows.length;
  const valueAt = (r, c) => (r === 0 && c === 1 ? exp.staged.edit : rows[r][c]);
  const includeRow = (r) => r !== 1;
  const copy = sel.toggleRowSelection(sel.selectWholeRow(0, n, cols), 2, 0, n, cols);
  assert.equal(sel.serializeSelectionToTsv(copy, cols, valueAt), exp.clipboard["staged-rows-1-3"]);
  const rowRange = sel.extendRangeSelection(sel.selectWholeRow(0, n, cols), 2, 0, n, cols, true);
  const exported = sel.toggleRowSelection(rowRange, n - 1, 0, n, cols);
  assert.equal(sel.serializeSelectionExport(exported, COLUMNS, valueAt, "csv", { includeRow, rowCount: n }), exp.csv["staged-rows"]);

  // After discard the same rows copy their stored values.
  const restored = sel.extendRangeSelection(sel.selectWholeRow(0, 100, cols), 2, 0, 100, cols, true);
  assert.equal(sel.serializeSelectionToTsv(restored, cols, (r, c) => page[r][c]), exp.clipboard["rows-1-2-3"]);
});

test("clampMenuPosition supports upward placement above footer trigger and clamps inside 1280x800 and 760x480", () => {
  // Footer button at top=770 -> y=766, menuHeight=68 -> flips upward to top=698
  assert.deepEqual(clampMenuPosition(320, 766, 220, 68, 1280, 800, 8, "above"), { left: 320, top: 698 });
  // Near right edge at 760x480 -> clamps left inside viewport and flips upward above footer
  assert.deepEqual(clampMenuPosition(680, 448, 220, 68, 760, 480, 8, "above"), { left: 532, top: 380 });
  // Near top edge -> clamps top to margin=8
  assert.deepEqual(clampMenuPosition(20, 30, 220, 68, 760, 480, 8, "above"), { left: 20, top: 8 });
});

test("export selection i18n keys localize across all 4 locales with proper English singular/plural grammar", () => {
  const locales = ["en", "zh-CN", "zh-TW", "ja"];
  const staticKeys = [
    "Export selection",
    "Export selection as CSV…",
    "Export selection as JSON…",
    "Export failed. Try again.",
  ];
  for (const locale of locales) {
    updateSettings({ language: locale });
    for (const key of staticKeys) {
      const rendered = t(key);
      assert.ok(rendered.length > 0, `${locale}: empty translation for ${key}`);
      if (locale !== "en") assert.notEqual(rendered, key, `${locale}: untranslated ${key}`);
    }
    const errMsg = tf("Export failed: {error}", { error: "EACCES" });
    assert.ok(errMsg.includes("EACCES") && !errMsg.includes("{error}"));
    if (locale !== "en") assert.notEqual(errMsg, "Export failed: EACCES");

    for (const fmt of ["CSV", "JSON"]) {
      const oneCell = tfPlural(1, `Exported {count} cell as ${fmt}`, `Exported {count} cells as ${fmt}`, { count: 1 });
      const twoCells = tfPlural(2, `Exported {count} cell as ${fmt}`, `Exported {count} cells as ${fmt}`, { count: 2 });
      const oneRow = tfPlural(1, `Exported {count} row as ${fmt}`, `Exported {count} rows as ${fmt}`, { count: 1 });
      const threeRows = tfPlural(3, `Exported {count} row as ${fmt}`, `Exported {count} rows as ${fmt}`, { count: 3 });
      const rangeMsg = tf(`Exported {rows}×{cols} cells as ${fmt}`, { rows: 3, cols: 2 });
      for (const s of [oneCell, twoCells, oneRow, threeRows, rangeMsg]) {
        assert.ok(s.length > 0 && !/\{\w+\}/.test(s), `${locale}: malformed "${s}"`);
      }
      if (locale === "en") {
        assert.equal(oneCell, `Exported 1 cell as ${fmt}`);
        assert.equal(twoCells, `Exported 2 cells as ${fmt}`);
        assert.equal(oneRow, `Exported 1 row as ${fmt}`);
        assert.equal(threeRows, `Exported 3 rows as ${fmt}`);
        assert.equal(rangeMsg, `Exported 3×2 cells as ${fmt}`);
      } else {
        assert.notEqual(oneCell, `Exported 1 cell as ${fmt}`);
        assert.notEqual(oneRow, `Exported 1 row as ${fmt}`);
        assert.notEqual(rangeMsg, `Exported 3×2 cells as ${fmt}`);
      }
    }
  }
  updateSettings({ language: "en" });
});

test("PR-B4 CSS block in src/styles.css obeys strict token hygiene, Designer specs, and WCAG 2.1 AA contrast", async () => {
  const stylesCss = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  const rootBlock = stylesCss.split(":root {")[1]?.split("}")[0];
  assert.ok(rootBlock, "Missing :root token block");
  const rootTokens = new Set([...rootBlock.matchAll(/--([\w-]+)\s*:/g)].map((m) => `--${m[1]}`));

  const start = stylesCss.indexOf("/* === Lane B 1.6.0 PR-B4 Grid Export Selection === */");
  const end = stylesCss.indexOf("/* === End Lane B 1.6.0 PR-B4 Grid Export Selection === */");
  assert.ok(start > 0 && end > start, "Missing isolated PR-B4 CSS block at end of src/styles.css");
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
  assert.match(block, /button\.grid-export-sel-btn[\s\S]*?height:\s*24px/);
  assert.match(block, /button\.grid-export-sel-btn[\s\S]*?background:\s*var\(--surface-0\)/);
  assert.match(block, /button\.grid-export-sel-btn:enabled:hover[\s\S]*?background:\s*var\(--surface-2\)/);
  assert.match(block, /button\.grid-export-sel-btn:focus-visible[\s\S]*?outline:\s*2px solid var\(--focus-ring\)/);
  assert.match(block, /button\.grid-export-sel-btn:disabled:hover[\s\S]*?background:\s*var\(--surface-0\)/);
  assert.match(block, /@media\s*\(max-width:\s*850px\)[\s\S]*?\.grid-export-sel-label\s*\{\s*display:\s*none;\s*\}/);

  // Contrast verification in light & dark 8-bit sRGB
  const parseTheme = (theme) => {
    const parse = (selector) => {
      const b = stylesCss.split(selector + " {")[1]?.split("}")[0];
      assert.ok(b, "Missing " + selector);
      return Object.fromEntries([...b.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, k, v]) => [k, v.trim()]));
    };
    const tokens = parse(":root");
    if (theme === "dark") Object.assign(tokens, parse(':root[data-theme="dark"]'));
    return tokens;
  };
  const resolveRgb = (tokens, name) => {
    const value = tokens[name];
    if (/^#[\da-f]{6}$/i.test(value)) return value.slice(1).match(/../g).map((h) => parseInt(h, 16));
    const alias = value.match(/^var\(--([\w-]+)\)$/);
    assert.ok(alias, `Unsupported token value for --${name}: ${value}`);
    return resolveRgb(tokens, alias[1]);
  };
  const contrastRatio = (a, b) => {
    const lum = (ch) => {
      const [r, g, bl] = ch.map((v) => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
    };
    const l1 = lum(a);
    const l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  for (const theme of ["light", "dark"]) {
    const tokens = parseTheme(theme);
    const textNormal = contrastRatio(resolveRgb(tokens, "text-primary"), resolveRgb(tokens, "surface-0"));
    const textHover = contrastRatio(resolveRgb(tokens, "text-primary"), resolveRgb(tokens, "surface-2"));
    const ringNormal = contrastRatio(resolveRgb(tokens, "focus-ring"), resolveRgb(tokens, "surface-0"));
    assert.ok(textNormal >= 4.5, `${theme}: button text contrast ${textNormal.toFixed(2)} < 4.5`);
    assert.ok(textHover >= 4.5, `${theme}: button hover text contrast ${textHover.toFixed(2)} < 4.5`);
    assert.ok(ringNormal >= 3.0, `${theme}: focus ring contrast ${ringNormal.toFixed(2)} < 3.0`);
  }
});
