import { after, test } from "node:test";
import assert from "node:assert/strict";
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

const { tf, tfPlural } = await vite.ssrLoadModule("/src/i18n.ts");
const { updateSettings } = await vite.ssrLoadModule("/src/settings.ts");

const LOCALES = ["en", "zh-CN", "zh-TW", "ja"];

const SINGLE_COUNT_CASES = [
  {
    singular: "{count} pending change",
    plural: "{count} pending changes",
    values: (n) => ({ count: n }),
    en: { 0: "0 pending changes", 1: "1 pending change", 2: "2 pending changes" },
  },
  {
    singular: "{range} of {total} row",
    plural: "{range} of {total} rows",
    values: (n) => ({ range: n ? `1–${n}` : "0", total: String(n) }),
    en: { 0: "0 of 0 rows", 1: "1–1 of 1 row", 2: "1–2 of 2 rows" },
  },
  {
    singular: "{total} total row",
    plural: "{total} total rows",
    values: (n) => ({ total: String(n) }),
    en: { 0: "0 total rows", 1: "1 total row", 2: "2 total rows" },
  },
  {
    singular: "{range} row",
    plural: "{range} rows",
    values: (n) => ({ range: n ? `1–${n}` : "0" }),
    en: { 0: "0 rows", 1: "1–1 row", 2: "1–2 rows" },
  },
  {
    singular: "{count} key",
    plural: "{count} keys",
    values: (n) => ({ count: n }),
    en: { 0: "0 keys", 1: "1 key", 2: "2 keys" },
  },
  {
    singular: "{count} item",
    plural: "{count} items",
    values: (n) => ({ count: n }),
    en: { 0: "0 items", 1: "1 item", 2: "2 items" },
  },
  {
    singular: "{count} byte",
    plural: "{count} bytes",
    values: (n) => ({ count: n }),
    en: { 0: "0 bytes", 1: "1 byte", 2: "2 bytes" },
  },
  {
    singular: "Renamed to {name} ({count} connection)",
    plural: "Renamed to {name} ({count} connections)",
    values: (n) => ({ name: "Work", count: n }),
    en: { 0: "Renamed to Work (0 connections)", 1: "Renamed to Work (1 connection)", 2: "Renamed to Work (2 connections)" },
  },
  {
    singular: "Deleted group; moved {count} connection to {group}",
    plural: "Deleted group; moved {count} connections to {group}",
    values: (n) => ({ count: n, group: "Archive" }),
    en: {
      0: "Deleted group; moved 0 connections to Archive",
      1: "Deleted group; moved 1 connection to Archive",
      2: "Deleted group; moved 2 connections to Archive",
    },
  },
  {
    singular: "{count} DBDock connection uses it and will stop resolving.",
    plural: "{count} DBDock connections use it and will stop resolving.",
    values: (n) => ({ count: n }),
    en: {
      0: "0 DBDock connections use it and will stop resolving.",
      1: "1 DBDock connection uses it and will stop resolving.",
      2: "2 DBDock connections use it and will stop resolving.",
    },
  },
  {
    singular: "{count} model available",
    plural: "{count} models available",
    values: (n) => ({ count: n }),
    en: { 0: "0 models available", 1: "1 model available", 2: "2 models available" },
  },
  {
    singular: " · truncated to {count} row",
    plural: " · truncated to {count} rows",
    values: (n) => ({ count: n }),
    en: { 0: " · truncated to 0 rows", 1: " · truncated to 1 row", 2: " · truncated to 2 rows" },
  },
  {
    singular: "{count} cell selected",
    plural: "{count} cells selected",
    values: (n) => ({ count: n }),
    en: { 0: "0 cells selected", 1: "1 cell selected", 2: "2 cells selected" },
  },
  {
    singular: "{count} row selected",
    plural: "{count} rows selected",
    values: (n) => ({ count: n }),
    en: { 0: "0 rows selected", 1: "1 row selected", 2: "2 rows selected" },
  },
  {
    singular: "Copied {count} row as TSV",
    plural: "Copied {count} rows as TSV",
    values: (n) => ({ count: n }),
    en: { 0: "Copied 0 rows as TSV", 1: "Copied 1 row as TSV", 2: "Copied 2 rows as TSV" },
  },
];

test("tfPlural formats count 0, 1, 2 across all 4 locales without English '1 ...s' grammar bugs", () => {
  for (const locale of LOCALES) {
    updateSettings({ language: locale });
    for (const item of SINGLE_COUNT_CASES) {
      for (const n of [0, 1, 2]) {
        const rendered = tfPlural(n, item.singular, item.plural, item.values(n));
        assert.ok(rendered.length > 0, `${locale} (${n}): empty output for ${item.plural}`);
        assert.ok(!/\{\w+\}/.test(rendered), `${locale} (${n}): uninterpolated placeholder in "${rendered}"`);
        if (locale === "en") {
          assert.equal(rendered, item.en[n], `en (${n}) mismatch for ${item.plural}`);
          if (n === 1) {
            assert.doesNotMatch(
              rendered,
              /\b1\s+(?:pending\s+changes|total\s+rows|rows|keys|items|bytes|connections|models|DBDock\s+connections)\b/,
              `English singular grammar bug: "${rendered}"`,
            );
          }
        } else {
          assert.notEqual(rendered, item.en[n], `${locale} (${n}) fell back to English for "${item.plural}"`);
        }
      }
      // Also verify bigint 1n triggers singular properly and large bigints keep exact digits
      if (locale === "en") {
        assert.equal(tfPlural(1n, item.singular, item.plural, item.values(1)), item.en[1]);
        assert.equal(tfPlural(2n, item.singular, item.plural, item.values(2)), item.en[2]);
      }
    }
    const big = tfPlural(9007199254740993n, "{count} key", "{count} keys");
    assert.ok(big.includes("9007199254740993"), `${locale}: bigint lost precision: "${big}"`);
    assert.ok(!big.includes("9007199254740992"), `${locale}: bigint rounded to float: "${big}"`);
  }
  updateSettings({ language: "en" });
});

test("DatabaseChat table/view scope handles all 0/1/2 singular-plural combinations across all 4 locales", () => {
  const formatScope = (tables, views) => {
    const key = tables === 1
      ? (views === 1 ? "{tables} table, {views} view" : "{tables} table, {views} views")
      : (views === 1 ? "{tables} tables, {views} view" : "{tables} tables, {views} views");
    return tf(key, { tables, views });
  };

  for (const locale of LOCALES) {
    updateSettings({ language: locale });
    for (const tables of [0, 1, 2]) {
      for (const views of [0, 1, 2]) {
        const rendered = formatScope(tables, views);
        assert.ok(rendered.length > 0 && !/\{\w+\}/.test(rendered), `${locale} (${tables},${views}): "${rendered}"`);
        const expectedEn = `${tables} ${tables === 1 ? "table" : "tables"}, ${views} ${views === 1 ? "view" : "views"}`;
        if (locale === "en") {
          assert.equal(rendered, expectedEn);
          assert.doesNotMatch(rendered, /\b1\s+(?:tables|views)\b/);
        } else {
          assert.notEqual(rendered, expectedEn, `${locale} (${tables},${views}) fell back to English`);
        }
      }
    }
  }
  updateSettings({ language: "en" });
});
