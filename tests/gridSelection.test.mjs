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
const { tf, tfPlural } = await vite.ssrLoadModule("/src/i18n.ts");
const { updateSettings } = await vite.ssrLoadModule("/src/settings.ts");

test("platform multi-row modifier uses Cmd on macOS and Ctrl on non-macOS", () => {
  assert.equal(sel.isMacPlatform("MacIntel"), true);
  assert.equal(sel.isMacPlatform("Linux x86_64"), false);
  assert.equal(sel.isMacPlatform("Win32"), false);

  // macOS: metaKey only (Ctrl+Click stays free for context menus)
  assert.equal(sel.isMultiRowModifier({ metaKey: true, ctrlKey: false, altKey: false }, true), true);
  assert.equal(sel.isMultiRowModifier({ metaKey: false, ctrlKey: true, altKey: false }, true), false);
  assert.equal(sel.isMultiRowModifier({ metaKey: true, ctrlKey: true, altKey: false }, true), false);
  assert.equal(sel.isMultiRowModifier({ metaKey: true, ctrlKey: false, altKey: true }, true), false);

  // Non-macOS: ctrlKey only
  assert.equal(sel.isMultiRowModifier({ metaKey: false, ctrlKey: true, altKey: false }, false), true);
  assert.equal(sel.isMultiRowModifier({ metaKey: true, ctrlKey: false, altKey: false }, false), false);
  assert.equal(sel.isMultiRowModifier({ metaKey: true, ctrlKey: true, altKey: false }, false), false);
  assert.equal(sel.isMultiRowModifier({ metaKey: false, ctrlKey: true, altKey: true }, false), false);
});

test("rectangular Shift range extends, contracts and pivots around a stable anchor", () => {
  const s0 = sel.selectSingleCell(1, 2, 10, 5);
  assert.equal(sel.isMultiCellSelection(s0, 5), false);
  assert.deepEqual(sel.summarizeSelection(s0, 5), {
    mode: "cell",
    rowCount: 1,
    colCount: 1,
    cellCount: 1,
    selectedRows: [1],
  });

  // Same-column downward extension
  const s1 = sel.extendRangeSelection(s0, 3, 2, 10, 5, false);
  assert.equal(sel.isMultiCellSelection(s1, 5), true);
  assert.deepEqual(sel.getSelectionRange(s1, 5), { minR: 1, maxR: 3, minC: 2, maxC: 2 });
  assert.deepEqual(sel.getSelectionFocus(s1), { r: 3, c: 2 });
  assert.deepEqual(sel.summarizeSelection(s1, 5), {
    mode: "range",
    rowCount: 3,
    colCount: 1,
    cellCount: 3,
    selectedRows: [1, 2, 3],
  });

  // Cross-row, cross-column extension to bottom-right
  const s2 = sel.extendRangeSelection(s1, 4, 4, 10, 5, false);
  assert.deepEqual(sel.getSelectionRange(s2, 5), { minR: 1, maxR: 4, minC: 2, maxC: 4 });
  assert.deepEqual(sel.summarizeSelection(s2, 5), {
    mode: "range",
    rowCount: 4,
    colCount: 3,
    cellCount: 12,
    selectedRows: [1, 2, 3, 4],
  });

  // Pivot above and left of anchor (1, 2) -> (0, 0)
  const s3 = sel.extendRangeSelection(s2, 0, 0, 10, 5, false);
  assert.deepEqual(sel.getSelectionRange(s3, 5), { minR: 0, maxR: 1, minC: 0, maxC: 2 });
  assert.deepEqual(sel.getSelectionFocus(s3), { r: 0, c: 0 });
  assert.deepEqual(sel.summarizeSelection(s3, 5), {
    mode: "range",
    rowCount: 2,
    colCount: 3,
    cellCount: 6,
    selectedRows: [0, 1],
  });

  // Contract all the way back to anchor (1, 2) -> single cell again
  const s4 = sel.extendRangeSelection(s3, 1, 2, 10, 5, false);
  assert.equal(sel.isMultiCellSelection(s4, 5), false);
  assert.deepEqual(sel.summarizeSelection(s4, 5).mode, "cell");

  // Shift+Click on # row number column selects whole rows across all columns
  const s5 = sel.extendRangeSelection(s4, 4, 0, 10, 5, true);
  assert.deepEqual(sel.getSelectionRange(s5, 5), { minR: 1, maxR: 4, minC: 0, maxC: 4 });
  assert.deepEqual(sel.getSelectionFocus(s5), { r: 4, c: 0 });
  assert.deepEqual(sel.summarizeSelection(s5, 5), {
    mode: "rows",
    rowCount: 4,
    colCount: 5,
    cellCount: 20,
    selectedRows: [1, 2, 3, 4],
  });

  // Shift+Click with no prior anchor initializes anchor at clicked cell
  const fromEmpty = sel.extendRangeSelection(sel.EMPTY_SELECTION, 2, 3, 10, 5, false);
  assert.deepEqual(sel.getSelectionFocus(fromEmpty), { r: 2, c: 3 });
  assert.equal(sel.isMultiCellSelection(fromEmpty, 5), false);
});

test("Cmd+Click toggles non-contiguous rows, promotes single/range selections and falls back cleanly", () => {
  // From empty -> adds row 0
  let s = sel.toggleRowSelection(sel.EMPTY_SELECTION, 0, 1, 10, 5);
  assert.deepEqual(sel.summarizeSelection(s, 5), {
    mode: "rows",
    rowCount: 1,
    colCount: 5,
    cellCount: 5,
    selectedRows: [0],
  });
  assert.deepEqual(sel.getSelectionFocus(s), { r: 0, c: 1 });

  // Add non-contiguous rows 4 then 2 (out of order) -> ascending summary [0, 2, 4]
  s = sel.toggleRowSelection(s, 4, 2, 10, 5);
  s = sel.toggleRowSelection(s, 2, 3, 10, 5);
  assert.deepEqual(sel.summarizeSelection(s, 5).selectedRows, [0, 2, 4]);
  assert.deepEqual(sel.getSelectionFocus(s), { r: 2, c: 3 });

  // Toggle off row 2 (currently focused row) -> moves focus to nearest remaining row (0 or 4, tie breaks to lower 0)
  s = sel.toggleRowSelection(s, 2, 3, 10, 5);
  assert.deepEqual(sel.summarizeSelection(s, 5).selectedRows, [0, 4]);
  assert.ok(s.kind === "rows" && s.rows.has(s.focus.r), "Focus must remain on an actually selected row");

  // Toggle off remaining rows -> falls back to EMPTY_SELECTION
  s = sel.toggleRowSelection(s, 0, 1, 10, 5);
  assert.deepEqual(sel.summarizeSelection(s, 5).selectedRows, [4]);
  assert.deepEqual(sel.getSelectionFocus(s), { r: 4, c: 1 });
  s = sel.toggleRowSelection(s, 4, 1, 10, 5);
  assert.deepEqual(s, sel.EMPTY_SELECTION);

  // Smooth promotion from single-cell selection (row 1) + Cmd+Click row 3 -> [1, 3]
  const single = sel.selectSingleCell(1, 2, 10, 5);
  const promoted = sel.toggleRowSelection(single, 3, 2, 10, 5);
  assert.deepEqual(sel.summarizeSelection(promoted, 5), {
    mode: "rows",
    rowCount: 2,
    colCount: 5,
    cellCount: 10,
    selectedRows: [1, 3],
  });

  // Smooth promotion from rectangular range (rows 1..3) + Cmd+Click row 2 -> removes row 2 leaving [1, 3]
  const rect = sel.extendRangeSelection(sel.selectSingleCell(1, 1, 10, 5), 3, 3, 10, 5, false);
  const toggledFromRect = sel.toggleRowSelection(rect, 2, 1, 10, 5);
  assert.deepEqual(sel.summarizeSelection(toggledFromRect, 5).selectedRows, [1, 3]);
});

test("clampSelection and getRowSelectionSlice guard dataset shrink and produce primitive per-row props", () => {
  // Range clamping on dataset shrink
  const bigRange = sel.extendRangeSelection(sel.selectSingleCell(2, 1, 20, 6), 15, 5, 20, 6, false);
  const clampedRange = sel.clampSelection(bigRange, 5, 3);
  assert.deepEqual(sel.getSelectionRange(clampedRange, 3), { minR: 2, maxR: 4, minC: 1, maxC: 2 });

  // Multi-row clamping drops out-of-bounds rows and recovers focus
  let multi = sel.toggleRowSelection(sel.EMPTY_SELECTION, 1, 4, 10, 6);
  multi = sel.toggleRowSelection(multi, 8, 4, 10, 6);
  const clampedRows = sel.clampSelection(multi, 4, 3);
  assert.deepEqual(sel.summarizeSelection(clampedRows, 3).selectedRows, [1]);
  assert.deepEqual(sel.getSelectionFocus(clampedRows), { r: 1, c: 2 });

  // Shrinking to 0 rows or 0 cols resets to EMPTY_SELECTION
  assert.deepEqual(sel.clampSelection(clampedRows, 0, 3), sel.EMPTY_SELECTION);
  assert.deepEqual(sel.clampSelection(clampedRows, 4, 0), sel.EMPTY_SELECTION);

  // Per-row slices: single cell has no range markers; multi-cell range marks edges accurately
  const oneCell = sel.selectSingleCell(1, 1, 5, 4);
  assert.deepEqual(sel.getRowSelectionSlice(oneCell, 1, 4), {
    selectedCol: 1,
    rangeStartCol: -1,
    rangeEndCol: -1,
    rangeEdges: 0,
    rowSelected: false,
  });

  const rect = sel.extendRangeSelection(sel.selectSingleCell(1, 1, 5, 4), 3, 2, 5, 4, false);
  assert.deepEqual(sel.getRowSelectionSlice(rect, 0, 4), {
    selectedCol: -1,
    rangeStartCol: -1,
    rangeEndCol: -1,
    rangeEdges: 0,
    rowSelected: false,
  });
  assert.deepEqual(sel.getRowSelectionSlice(rect, 1, 4), {
    selectedCol: -1,
    rangeStartCol: 1,
    rangeEndCol: 2,
    rangeEdges: sel.RANGE_EDGE_TOP,
    rowSelected: false,
  });
  assert.deepEqual(sel.getRowSelectionSlice(rect, 2, 4), {
    selectedCol: -1,
    rangeStartCol: 1,
    rangeEndCol: 2,
    rangeEdges: 0,
    rowSelected: false,
  });
  assert.deepEqual(sel.getRowSelectionSlice(rect, 3, 4), {
    selectedCol: 2,
    rangeStartCol: 1,
    rangeEndCol: 2,
    rangeEdges: sel.RANGE_EDGE_BOTTOM,
    rowSelected: false,
  });

  // Single-row multi-column range sets both TOP and BOTTOM edge bits
  const oneRowRect = sel.extendRangeSelection(sel.selectSingleCell(2, 0, 5, 4), 2, 2, 5, 4, false);
  assert.equal(sel.getRowSelectionSlice(oneRowRect, 2, 4).rangeEdges, sel.RANGE_EDGE_TOP | sel.RANGE_EDGE_BOTTOM);
});

test("TSV serialization and RFC 4180 escaping cover tabs, newlines, CRLF, quotes, NULL, empty, numbers, Unicode and multi-row ordering", () => {
  // Unit checks for escapeTsvField
  assert.equal(sel.escapeTsvField("plain text"), "plain text");
  assert.equal(sel.escapeTsvField(""), "");
  assert.equal(sel.escapeTsvField("123.45"), "123.45");
  assert.equal(sel.escapeTsvField("中文 🚀 日本語"), "中文 🚀 日本語");
  assert.equal(sel.escapeTsvField("a\tb"), '"a\tb"');
  assert.equal(sel.escapeTsvField("line1\nline2"), '"line1\nline2"');
  assert.equal(sel.escapeTsvField("line1\r\nline2"), '"line1\r\nline2"');
  assert.equal(sel.escapeTsvField("cr\ronly"), '"cr\ronly"');
  assert.equal(sel.escapeTsvField('say "hi"'), '"say ""hi"""');
  assert.equal(sel.escapeTsvField('mix\t"quoted"\r\nnext'), '"mix\t""quoted""\r\nnext"');

  // Unit checks for formatTsvCellValue
  assert.equal(sel.formatTsvCellValue(null), "");
  assert.equal(sel.formatTsvCellValue(undefined), "");
  assert.equal(sel.formatTsvCellValue(""), "");
  assert.equal(sel.formatTsvCellValue(true), "true");
  assert.equal(sel.formatTsvCellValue(false), "false");
  assert.equal(sel.formatTsvCellValue(42), "42");
  assert.equal(sel.formatTsvCellValue(0), "0");

  const grid = [
    [1, "alpha", null, 'say "ok"', true],
    [2, "has\ttab", "", "multi\nline", false],
    [3, "crlf\r\nval", undefined, 'combo\t"x"\nend', "🎉 こんにちは"],
    [4, "plain", 99.5, "last", "中文"],
  ];
  const valueAt = (r, c) => grid[r]?.[c];

  // Rectangular range (rows 0..2, cols 1..3)
  const rect = sel.extendRangeSelection(sel.selectSingleCell(0, 1, 4, 5), 2, 3, 4, 5, false);
  const rectTsv = sel.serializeSelectionToTsv(rect, 5, valueAt);
  assert.equal(
    rectTsv,
    [
      'alpha\t\t"say ""ok"""',
      '"has\ttab"\t\t"multi\nline"',
      '"crlf\r\nval"\t\t"combo\t""x""\nend"',
    ].join("\n"),
  );

  // Reverse-dragged rectangular range produces identical ascending row/col order
  const reverseRect = sel.extendRangeSelection(sel.selectSingleCell(2, 3, 4, 5), 0, 1, 4, 5, false);
  assert.equal(sel.serializeSelectionToTsv(reverseRect, 5, valueAt), rectTsv);

  // Non-contiguous multi-row selection clicked out of order (row 3 then row 0) -> ascending rows 0, 3
  let nonContiguous = sel.toggleRowSelection(sel.EMPTY_SELECTION, 3, 0, 4, 5);
  nonContiguous = sel.toggleRowSelection(nonContiguous, 0, 0, 4, 5);
  assert.equal(
    sel.serializeSelectionToTsv(nonContiguous, 5, valueAt),
    [
      '1\talpha\t\t"say ""ok"""\ttrue',
      "4\tplain\t99.5\tlast\t中文",
    ].join("\n"),
  );

  // Whole-row Shift range via # (rows 1..2)
  const fullRowRange = sel.extendRangeSelection(sel.selectWholeRow(2, 4, 5), 1, 0, 4, 5, true);
  assert.equal(
    sel.serializeSelectionToTsv(fullRowRange, 5, valueAt),
    [
      '2\t"has\ttab"\t\t"multi\nline"\tfalse',
      '3\t"crlf\r\nval"\t\t"combo\t""x""\nend"\t🎉 こんにちは',
    ].join("\n"),
  );

  // Empty selection produces empty string
  assert.equal(sel.serializeSelectionToTsv(sel.EMPTY_SELECTION, 5, valueAt), "");
});

test("PR-B2 multi-select i18n keys translate cleanly across all 4 locales with proper pluralization", () => {
  const locales = ["en", "zh-CN", "zh-TW", "ja"];
  for (const locale of locales) {
    updateSettings({ language: locale });
    for (const [singular, plural, n, expectedEn] of [
      ["{count} cell selected", "{count} cells selected", 1, "1 cell selected"],
      ["{count} cell selected", "{count} cells selected", 6, "6 cells selected"],
      ["{count} row selected", "{count} rows selected", 1, "1 row selected"],
      ["{count} row selected", "{count} rows selected", 3, "3 rows selected"],
      ["Copied {count} row as TSV", "Copied {count} rows as TSV", 1, "Copied 1 row as TSV"],
      ["Copied {count} row as TSV", "Copied {count} rows as TSV", 4, "Copied 4 rows as TSV"],
    ]) {
      const rendered = tfPlural(n, singular, plural, { count: n });
      assert.ok(rendered.length > 0 && !/\{\w+\}/.test(rendered), `${locale}: bad render "${rendered}"`);
      if (locale === "en") assert.equal(rendered, expectedEn);
      else assert.notEqual(rendered, expectedEn, `${locale}: fell back to English for "${plural}"`);
    }

    const copiedRect = tf("Copied {rows}×{cols} cells as TSV", { rows: 3, cols: 2 });
    assert.ok(copiedRect.includes("3×2") && !/\{\w+\}/.test(copiedRect), `${locale}: bad rect copy "${copiedRect}"`);
    if (locale === "en") assert.equal(copiedRect, "Copied 3×2 cells as TSV");
    else assert.notEqual(copiedRect, "Copied 3×2 cells as TSV");
  }
  updateSettings({ language: "en" });
});

test("PR-B2 CSS block obeys strict token hygiene and WCAG 2.1 AA 8-bit sRGB contrast in light and dark themes", async () => {
  const stylesCss = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  const startMarker = "/* === Lane B 1.6.0 PR-B2 Grid Multi-Select === */";
  const endMarker = "/* === End Lane B 1.6.0 PR-B2 Grid Multi-Select === */";
  const start = stylesCss.indexOf(startMarker);
  const end = stylesCss.indexOf(endMarker);
  assert.ok(start >= 0 && end > start, "Missing PR-B2 Grid Multi-Select CSS boundary block");

  const block = stylesCss.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, "");
  // Balanced braces
  let depth = 0;
  for (const ch of block) {
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    assert.ok(depth >= 0, "PR-B2 CSS block: unexpected closing brace");
  }
  assert.equal(depth, 0, "PR-B2 CSS block: unclosed braces");

  // Token hygiene: zero hardcoded colors, zero --env-* borrowing, zero undefined vars
  assert.deepEqual([...block.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0]), [], "Hardcoded hex colors in PR-B2 CSS");
  assert.deepEqual([...block.matchAll(/\brgba?\s*\(/gi)].map((m) => m[0]), [], "Hardcoded rgb/rgba in PR-B2 CSS");
  assert.deepEqual([...block.matchAll(/--env-[\w-]+/g)].map((m) => m[0]), [], "--env-* borrowing in PR-B2 CSS");

  const rootBlock = stylesCss.split(":root {")[1]?.split("}")[0];
  assert.ok(rootBlock, "Missing :root block");
  const rootTokens = new Set([...rootBlock.matchAll(/--([\w-]+)\s*:/g)].map((m) => `--${m[1]}`));
  const undefinedVars = [...new Set([...block.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]))].filter(
    (name) => !rootTokens.has(name),
  );
  assert.deepEqual(undefinedVars, [], `Undefined CSS variables in PR-B2 block: ${undefinedVars.join(", ")}`);

  // 8-bit sRGB contrast check for range background & rownum highlight in both light and dark modes
  const readThemeTokens = (theme) => {
    const parse = (selector) => {
      const b = stylesCss.split(selector + " {")[1]?.split("}")[0];
      assert.ok(b, `Missing ${selector}`);
      return Object.fromEntries([...b.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, k, v]) => [k, v.trim()]));
    };
    const tokens = parse(":root");
    if (theme === "dark") Object.assign(tokens, parse(':root[data-theme="dark"]'));
    return tokens;
  };
  const resolveRgb = (tokens, expr) => {
    if (/^#[\da-f]{6}$/i.test(expr)) return expr.slice(1).match(/../g).map((h) => parseInt(h, 16));
    const alias = expr.match(/^var\(--([\w-]+)\)$/);
    if (alias) return resolveRgb(tokens, tokens[alias[1]]);
    const mix = expr.match(/^color-mix\(in srgb, var\(--([\w-]+)\) (\d+)%, var\(--([\w-]+)\)\)$/);
    assert.ok(mix, `Unsupported token expression: ${expr}`);
    const a = resolveRgb(tokens, tokens[mix[1]]);
    const b = resolveRgb(tokens, tokens[mix[3]]);
    const w = Number(mix[2]);
    return a.map((v, i) => Math.round((v * w + b[i] * (100 - w)) / 100));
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
    const tokens = readThemeTokens(theme);
    const rangeBg = resolveRgb(tokens, "color-mix(in srgb, var(--accent) 11%, var(--surface-0))");
    const rownumBg = resolveRgb(tokens, "color-mix(in srgb, var(--accent) 16%, var(--grid-header-bg))");
    const selBg = resolveRgb(tokens, "var(--sel)");

    for (const [label, fgExpr, bg] of [
      ["text-primary on rangeBg", "var(--text-primary)", rangeBg],
      ["cell-num-fg on rangeBg", "var(--cell-num-fg)", rangeBg],
      ["cell-bool-fg on rangeBg", "var(--cell-bool-fg)", rangeBg],
      ["text-null on rangeBg", "var(--text-null)", rangeBg],
      ["focus-ring on rownumBg", "var(--focus-ring)", rownumBg],
      ["focus-ring on sel badge", "var(--focus-ring)", selBg],
    ]) {
      const ratio = contrastRatio(resolveRgb(tokens, fgExpr), bg);
      assert.ok(ratio >= 4.5, `${theme}: ${label} contrast ${ratio.toFixed(2)} < 4.5`);
    }
    const indicatorRatio = contrastRatio(resolveRgb(tokens, "var(--sel-indicator)"), rownumBg);
    assert.ok(indicatorRatio >= 3.0, `${theme}: sel-indicator on rownumBg ${indicatorRatio.toFixed(2)} < 3.0`);
  }
});
