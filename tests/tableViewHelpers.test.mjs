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

const helpers = await vite.ssrLoadModule("/src/tableViewHelpers.ts");
const { t, tf } = await vite.ssrLoadModule("/src/i18n.ts");
const { updateSettings } = await vite.ssrLoadModule("/src/settings.ts");

test("countPendingChanges splits inserted, updated and deleted counts without double-counting deleted edits", () => {
  const edits = {
    0: { 1: "new-a" },
    2: { 1: "edited-but-deleted" },
    4: { 2: "new-b", 3: "new-c" },
    5: {},
  };
  const deleted = new Set([2, 6]);
  const counts = helpers.countPendingChanges(edits, deleted, 3);
  assert.deepEqual(counts, { inserted: 3, updated: 2, deleted: 2, total: 7 });
});

test("parseStructureColumns extracts type, NOT NULL, DEFAULT and primary key metadata", () => {
  const structure = {
    columns: ["column", "type", "nullable", "default", "key"],
    rows: [
      ["id", "bigint", "NO", "nextval('items_id_seq'::regclass)", "PRI"],
      ["title", "character varying(120)", "NO", "'untitled'", ""],
      ["active", "tinyint(1)", "NO", "1", ""],
      ["price", "decimal(10,2)", "YES", null, ""],
      ["meta", "jsonb", "YES", "'{}'", ""],
      ["raw", "bytea", "YES", null, ""],
      ["created_at", "timestamp with time zone", "NO", "now()", ""],
      ["born_on", "date", "YES", null, ""],
      ["ratio", "double precision", "YES", "0.5", ""],
    ],
    rowsAffected: null,
    truncated: false,
    elapsedMs: 1,
  };
  const parsed = helpers.parseStructureColumns(structure);
  assert.equal(parsed.length, 9);
  assert.deepEqual(parsed[0], {
    name: "id",
    rawType: "bigint",
    dataType: "bigint",
    nullable: false,
    notNull: true,
    defaultValue: "nextval('items_id_seq'::regclass)",
    primaryKey: true,
  });
  assert.equal(parsed[1].dataType, "varchar");
  assert.equal(parsed[1].notNull, true);
  assert.equal(parsed[1].defaultValue, "'untitled'");
  assert.equal(parsed[2].dataType, "boolean");
  assert.equal(parsed[3].dataType, "decimal");
  assert.equal(parsed[3].nullable, true);
  assert.equal(parsed[3].defaultValue, null);
  assert.equal(parsed[4].dataType, "json");
  assert.equal(parsed[5].dataType, "binary");
  assert.equal(parsed[6].dataType, "timestamp");
  assert.equal(parsed[7].dataType, "date");
  assert.equal(parsed[8].dataType, "real");
});

test("validateSchemaForm flags empty table name, empty column names, duplicates and alter conflicts", () => {
  const emptyCreate = helpers.validateSchemaForm({
    create: true,
    tableName: "   ",
    op: "add",
    drafts: [{ name: "", dataType: "text", notNull: false, primaryKey: false, defaultValue: null }],
    existingColumns: [],
    selectedColumn: "",
    newName: "",
  });
  assert.equal(emptyCreate.valid, false);
  assert.equal(emptyCreate.tableError, "Table name is required");
  assert.equal(emptyCreate.columnErrors[0], "Column name is required");

  const dupCreate = helpers.validateSchemaForm({
    create: true,
    tableName: "orders",
    op: "add",
    drafts: [
      { name: "email", dataType: "text", notNull: true, primaryKey: false, defaultValue: null },
      { name: "Email ", dataType: "varchar", notNull: false, primaryKey: false, defaultValue: null },
    ],
    existingColumns: [],
    selectedColumn: "",
    newName: "",
  });
  assert.equal(dupCreate.valid, false);
  assert.equal(dupCreate.columnErrors[0], "Duplicate column name");
  assert.equal(dupCreate.columnErrors[1], "Duplicate column name");
  assert.deepEqual(dupCreate.duplicateIndexes, [0, 1]);

  const alterDup = helpers.validateSchemaForm({
    create: false,
    tableName: "orders",
    op: "add",
    drafts: [{ name: "ID", dataType: "integer", notNull: false, primaryKey: false, defaultValue: null }],
    existingColumns: ["id", "title"],
    selectedColumn: "id",
    newName: "",
  });
  assert.equal(alterDup.valid, false);
  assert.equal(alterDup.columnErrors[0], "Column already exists");

  const alterRenameSame = helpers.validateSchemaForm({
    create: false,
    tableName: "orders",
    op: "rename",
    drafts: [],
    existingColumns: ["id", "title"],
    selectedColumn: "title",
    newName: "TITLE",
  });
  assert.equal(alterRenameSame.valid, false);
  assert.equal(alterRenameSame.renameError, "New column name must be different");

  const validCreate = helpers.validateSchemaForm({
    create: true,
    tableName: "orders",
    op: "add",
    drafts: [
      { name: "id", dataType: "bigint", notNull: true, primaryKey: true, defaultValue: null },
      { name: "status", dataType: "varchar", notNull: true, primaryKey: false, defaultValue: "pending" },
    ],
    existingColumns: [],
    selectedColumn: "",
    newName: "",
  });
  assert.equal(validCreate.valid, true);
});

test("JSON detection and formatting validate and pretty-print JSON payloads", () => {
  assert.equal(helpers.isLikelyJson('{"a":1}'), true);
  assert.equal(helpers.isLikelyJson("[1,2,3]"), true);
  assert.equal(helpers.isLikelyJson("plain text"), false);
  assert.equal(helpers.isLikelyJson('"quoted"', "jsonb"), true);

  const ok = helpers.tryFormatJson('{"user":{"id":1},"tags":["a","b"]}');
  assert.equal(ok.ok, true);
  assert.equal(ok.formatted, '{\n  "user": {\n    "id": 1\n  },\n  "tags": [\n    "a",\n    "b"\n  ]\n}');

  const bad = helpers.tryFormatJson('{"broken": }');
  assert.equal(bad.ok, false);
});

test("drawer width and boolean preference helpers clamp and persist cleanly", () => {
  store.clear();
  assert.equal(helpers.readStoredBool(helpers.ROW_DETAILS_OPEN_KEY, false), false);
  helpers.writeStoredValue(helpers.ROW_DETAILS_OPEN_KEY, "true");
  assert.equal(helpers.readStoredBool(helpers.ROW_DETAILS_OPEN_KEY, false), true);

  assert.equal(helpers.clampDrawerWidth(120, 320), helpers.DRAWER_MIN_WIDTH);
  assert.equal(helpers.clampDrawerWidth(999, 320), helpers.DRAWER_MAX_WIDTH);
  assert.equal(helpers.clampDrawerWidth("invalid", 320), 320);

  helpers.writeStoredValue(helpers.ROW_DETAILS_WIDTH_KEY, "410");
  assert.equal(helpers.readStoredWidth(helpers.ROW_DETAILS_WIDTH_KEY), 410);
  helpers.writeStoredValue(helpers.ROW_DETAILS_WIDTH_KEY, null);
  assert.equal(helpers.readStoredWidth(helpers.ROW_DETAILS_WIDTH_KEY), null);
});

test("all PR-B4 i18n keys are translated across en, zh-CN, zh-TW and ja", () => {
  const keys = [
    "{count} pending change(s)",
    "First page",
    "Go to page",
    "Page {page} of {total}",
    "Page {page}",
    "Use visual filters on protected connections",
    "Unsaved cell edit was discarded while changing page.",
    "Could not copy",
    "Resize row details",
    "Resize object details",
    "Format JSON",
    "Format JSON for {name}",
    "Invalid JSON",
    "Expand editor",
    "Expand {name}",
    "Table name is required",
    "Column name is required",
    "Duplicate column name",
    "Column already exists",
    "New column name must be different",
    "Current: {details}",
    "Truncated to 5,000 rows",
    "Open table data",
    "Copy SQL",
  ];
  for (const language of ["en", "zh-CN", "zh-TW", "ja"]) {
    updateSettings({ language });
    for (const key of keys) {
      const rendered = tf(key, { count: 3, page: 2, total: 9, name: "payload", details: "bigint · NOT NULL" });
      assert.ok(rendered.length > 0, `${language}: empty translation for ${key}`);
      assert.ok(!/\{\w+\}/.test(rendered), `${language}: uninterpolated placeholder in ${rendered}`);
      if (language !== "en") {
        const rawFallback = key
          .replace("{count}", "3")
          .replace("{page}", "2")
          .replace("{total}", "9")
          .replace("{name}", "payload")
          .replace("{details}", "bigint · NOT NULL");
        assert.notEqual(rendered, rawFallback, `${language}: missing translation for "${key}"`);
      }
    }
    assert.ok(t("Truncated to 5,000 rows").startsWith("·") === false, `${language}: truncated text should not start with leading dot`);
  }
  updateSettings({ language: "en" });
});
