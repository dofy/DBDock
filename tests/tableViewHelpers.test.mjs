import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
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

test("parseStructureColumns preserves raw DB definitions and only maps exact lossless presets", () => {
  const structure = {
    columns: ["column", "type", "nullable", "default", "key"],
    rows: [
      ["id", "bigint", "NO", "nextval('items_id_seq'::regclass)", "PRI"],
      ["title", "character varying(120)", "NO", "'untitled'::character varying", ""],
      ["price", "numeric(30,10)", "NO", "0.00", ""],
      ["std_price", "numeric(18,6)", "YES", null, ""],
      ["ext_id", "uuid", "NO", null, ""],
      ["meta", "jsonb", "YES", "'{}'", ""],
      ["raw", "bytea", "YES", null, ""],
      ["created_at", "timestamp with time zone", "NO", "now()", ""],
      ["naive_at", "timestamp without time zone", "YES", null, ""],
      ["ratio", "double precision", "YES", "0.5", ""],
      ["v255", "character varying(255)", "YES", null, ""],
    ],
    rowsAffected: null,
    truncated: false,
    elapsedMs: 1,
  };
  const parsed = helpers.parseStructureColumns(structure, "postgres");
  assert.equal(parsed.length, 11);
  assert.equal(parsed[0].exactDataType, "bigint");
  assert.equal(parsed[0].primaryKey, true);
  assert.equal(parsed[0].notNull, true);
  assert.equal(parsed[0].defaultValue, "nextval('items_id_seq'::regclass)");

  // Lossy or unsupported types MUST stay null (never silently downgraded).
  assert.equal(parsed[1].exactDataType, null);
  assert.equal(parsed[2].exactDataType, null);
  assert.equal(parsed[4].exactDataType, null);
  assert.equal(parsed[7].exactDataType, null);

  // Exact lossless PostgreSQL presets map cleanly.
  assert.equal(parsed[3].exactDataType, "decimal");
  assert.equal(parsed[5].exactDataType, "json");
  assert.equal(parsed[6].exactDataType, "binary");
  assert.equal(parsed[8].exactDataType, "timestamp");
  assert.equal(parsed[9].exactDataType, "real");
  assert.equal(parsed[10].exactDataType, "varchar");
});

test("validateSchemaForm aligns ASCII case folding with Rust backend and supports prototype-property column names", () => {
  // PostgreSQL is case-sensitive for quoted identifiers
  const pgCaseCreate = helpers.validateSchemaForm({
    create: true,
    kind: "postgres",
    tableName: "orders",
    op: "add",
    drafts: [
      { name: "field", dataType: "text", notNull: true, primaryKey: false, defaultValue: null },
      { name: "Field", dataType: "varchar", notNull: false, primaryKey: false, defaultValue: null },
    ],
    existingColumns: [],
    selectedColumn: "",
    newName: "",
  });
  assert.equal(pgCaseCreate.valid, true);

  const pgExactDup = helpers.validateSchemaForm({
    create: true,
    kind: "postgres",
    tableName: "orders",
    op: "add",
    drafts: [
      { name: "email", dataType: "text", notNull: true, primaryKey: false, defaultValue: null },
      { name: "email ", dataType: "varchar", notNull: false, primaryKey: false, defaultValue: null },
    ],
    existingColumns: [],
    selectedColumn: "",
    newName: "",
  });
  assert.equal(pgExactDup.valid, false);
  assert.equal(pgExactDup.columnErrors[0], "Duplicate column name");
  assert.equal(pgExactDup.columnErrors[1], "Duplicate column name");

  const pgCaseRename = helpers.validateSchemaForm({
    create: false,
    kind: "postgres",
    tableName: "orders",
    op: "rename",
    drafts: [],
    existingColumns: ["id", "title"],
    selectedColumn: "title",
    newName: "Title",
  });
  assert.equal(pgCaseRename.valid, true);

  // MySQL / SQLite fold ASCII A-Z only (matching Rust to_ascii_lowercase())
  const mysqlCaseDup = helpers.validateSchemaForm({
    create: true,
    kind: "mysql",
    tableName: "orders",
    op: "add",
    drafts: [
      { name: "title", dataType: "text", notNull: true, primaryKey: false, defaultValue: null },
      { name: "Title", dataType: "varchar", notNull: false, primaryKey: false, defaultValue: null },
    ],
    existingColumns: [],
    selectedColumn: "",
    newName: "",
  });
  assert.equal(mysqlCaseDup.valid, false);
  assert.equal(mysqlCaseDup.columnErrors[1], "Duplicate column name");

  const mysqlNonAsciiDistinct = helpers.validateSchemaForm({
    create: true,
    kind: "mysql",
    tableName: "orders",
    op: "add",
    drafts: [
      { name: "É", dataType: "text", notNull: false, primaryKey: false, defaultValue: null },
      { name: "é", dataType: "text", notNull: false, primaryKey: false, defaultValue: null },
    ],
    existingColumns: [],
    selectedColumn: "",
    newName: "",
  });
  assert.equal(mysqlNonAsciiDistinct.valid, true);

  const sqliteNonAsciiDistinct = helpers.validateSchemaForm({
    create: true,
    kind: "sqlite",
    tableName: "orders",
    op: "add",
    drafts: [
      { name: "É", dataType: "text", notNull: false, primaryKey: false, defaultValue: null },
      { name: "é", dataType: "text", notNull: false, primaryKey: false, defaultValue: null },
    ],
    existingColumns: [],
    selectedColumn: "",
    newName: "",
  });
  assert.equal(sqliteNonAsciiDistinct.valid, true);

  const mysqlCaseRename = helpers.validateSchemaForm({
    create: false,
    kind: "mysql",
    tableName: "orders",
    op: "rename",
    drafts: [],
    existingColumns: ["id", "title"],
    selectedColumn: "title",
    newName: "TITLE",
  });
  assert.equal(mysqlCaseRename.valid, false);
  assert.equal(mysqlCaseRename.renameError, "New column name must be different");

  // Prototype-property column names are valid identifiers
  for (const special of ["constructor", "toString", "__proto__", "valueOf"]) {
    const res = helpers.validateSchemaForm({
      create: false,
      kind: "postgres",
      tableName: "orders",
      op: "rename",
      drafts: [],
      existingColumns: ["id", "constructor", "toString", "__proto__", "valueOf"],
      selectedColumn: special,
      newName: `${special}_next`,
    });
    assert.equal(res.valid, true, `Should validate rename for ${special}`);
  }

  // Alter no-change guards
  const numericMeta = {
    name: "price",
    rawType: "numeric(30,10)",
    exactDataType: null,
    nullable: false,
    notNull: true,
    defaultValue: "0.00",
    primaryKey: false,
  };
  const unchangedLossyType = helpers.validateSchemaForm({
    create: false,
    kind: "postgres",
    tableName: "orders",
    op: "type",
    drafts: [],
    existingColumns: ["price"],
    selectedColumn: "price",
    newName: "",
    selectedMeta: numericMeta,
    selectedType: "",
  });
  assert.equal(unchangedLossyType.valid, false);
  assert.equal(unchangedLossyType.noChange, true);

  const unchangedNullability = helpers.validateSchemaForm({
    create: false,
    kind: "postgres",
    tableName: "orders",
    op: "nullability",
    drafts: [],
    existingColumns: ["price"],
    selectedColumn: "price",
    newName: "",
    selectedMeta: numericMeta,
    selectedNotNull: true,
  });
  assert.equal(unchangedNullability.valid, false);
  assert.equal(unchangedNullability.noChange, true);

  const keepDefault = helpers.validateSchemaForm({
    create: false,
    kind: "postgres",
    tableName: "orders",
    op: "default",
    drafts: [],
    existingColumns: ["price"],
    selectedColumn: "price",
    newName: "",
    selectedMeta: numericMeta,
    defaultMode: "keep",
  });
  assert.equal(keepDefault.valid, false);
  assert.equal(keepDefault.noChange, true);

  const setLiteralDefault = helpers.validateSchemaForm({
    create: false,
    kind: "postgres",
    tableName: "orders",
    op: "default",
    drafts: [],
    existingColumns: ["price"],
    selectedColumn: "price",
    newName: "",
    selectedMeta: numericMeta,
    defaultMode: "set",
  });
  assert.equal(setLiteralDefault.valid, true);

  // Dropped or absent column must be rejected
  const droppedCol = helpers.validateSchemaForm({
    create: false,
    kind: "postgres",
    tableName: "orders",
    op: "drop",
    drafts: [],
    existingColumns: ["id"],
    selectedColumn: "price",
    newName: "",
  });
  assert.equal(droppedCol.valid, false);
  assert.equal(droppedCol.targetError, "Column name is required");
});

test("lossless JSON formatter preserves big integers, huge exponents, precision, escapes and rejects duplicate keys", () => {
  const big = helpers.tryFormatJson('{"id":9007199254740993,"huge":1e400,"prec":0.100000000000000005551,"neg":-0,"esc":"a\\n\\u0041\\u2603","emptyObj":{},"emptyArr":[]}');
  assert.equal(big.ok, true);
  assert.ok(big.formatted.includes('"id": 9007199254740993'), `Big int mutated: ${big.formatted}`);
  assert.ok(big.formatted.includes('"huge": 1e400'), `1e400 mutated: ${big.formatted}`);
  assert.ok(big.formatted.includes('"prec": 0.100000000000000005551'), `Decimal mutated: ${big.formatted}`);
  assert.ok(big.formatted.includes('"neg": -0'), `-0 mutated: ${big.formatted}`);
  assert.ok(big.formatted.includes('"esc": "a\\n\\u0041\\u2603"'), `String escape mutated: ${big.formatted}`);
  assert.ok(big.formatted.includes('"emptyObj": {}'));
  assert.ok(big.formatted.includes('"emptyArr": []'));

  // Exact key order preserved (even numeric keys that V8 reorders in JSON.parse!)
  const ordered = helpers.tryFormatJson('{"b":1,"2":2,"1":3,"a":4}');
  assert.equal(ordered.ok, true);
  assert.equal(ordered.formatted, '{\n  "b": 1,\n  "2": 2,\n  "1": 3,\n  "a": 4\n}');

  // Duplicate keys rejected without dropping entries
  const dup = helpers.tryFormatJson('{"a":1,"a":2}');
  assert.deepEqual(dup, { ok: false, reason: "duplicate-key" });
  const escapedDup = helpers.tryFormatJson('{"a":1,"\\u0061":2}');
  assert.deepEqual(escapedDup, { ok: false, reason: "duplicate-key" });

  // Strict RFC 8259 invalid inputs rejected
  for (const invalid of ['{"broken": }', '{"n":01}', '[1,]', '{"s":"raw\nnewline"}', '{"a":1} trailing', '']) {
    assert.deepEqual(helpers.tryFormatJson(invalid), { ok: false, reason: "invalid" }, `Should reject: ${invalid}`);
  }
});

test("drawer width clamping reserves workspace main width and persists cleanly", () => {
  store.clear();
  assert.equal(helpers.readStoredBool(helpers.ROW_DETAILS_OPEN_KEY, false), false);
  helpers.writeStoredValue(helpers.ROW_DETAILS_OPEN_KEY, "true");
  assert.equal(helpers.readStoredBool(helpers.ROW_DETAILS_OPEN_KEY, false), true);

  assert.equal(helpers.computeMaxDrawerWidth(1280, 0.45, 420), 576);
  assert.equal(helpers.computeMaxDrawerWidth(760, 0.45, 420), 340);
  assert.equal(helpers.computeMaxDrawerWidth(560, 0.45, 420), 240);

  assert.equal(helpers.clampDrawerWidth(120, 320), helpers.DRAWER_MIN_WIDTH);
  assert.equal(helpers.clampDrawerWidth(999, 320), helpers.DRAWER_MAX_WIDTH);
  assert.equal(helpers.clampDrawerWidth("invalid", 320), 320);

  helpers.writeStoredValue(helpers.ROW_DETAILS_WIDTH_KEY, "410");
  assert.equal(helpers.readStoredWidth(helpers.ROW_DETAILS_WIDTH_KEY), 410);
  helpers.writeStoredValue(helpers.ROW_DETAILS_WIDTH_KEY, null);
  assert.equal(helpers.readStoredWidth(helpers.ROW_DETAILS_WIDTH_KEY), null);
});

test("all PR-B4 and reused PR-A3 i18n keys are translated across en, zh-CN, zh-TW and ja", () => {
  const keys = [
    "{count} pending changes",
    "First page",
    "Go to page",
    "Page {page} of {total}",
    "Page {page}",
    "Use visual filters on protected connections",
    "Unsaved cell edit was discarded while changing page.",
    "Copy failed. Try again.",
    "Resize row details",
    "Resize object details",
    "Format JSON",
    "Format JSON for {name}",
    "Invalid JSON",
    "Duplicate JSON key; kept original value",
    "Expand editor",
    "Expand {name}",
    "Table name is required",
    "Column name is required",
    "Duplicate column name",
    "Column already exists",
    "New column name must be different",
    "Current: {details}",
    "Keep current ({type})",
    "Keep current default",
    "Remove default",
    "Set new literal default",
    "New literal value",
    "Truncated to 5000 rows",
    "Open table data",
    "Copy SQL",
    "Retry",
    "Applied change. Remaining unsaved drafts were kept.",
    "Refreshing structure…",
    "Unable to refresh table structure. Retry before previewing or applying more changes.",
  ];
  for (const language of ["en", "zh-CN", "zh-TW", "ja"]) {
    updateSettings({ language });
    for (const key of keys) {
      const rendered = tf(key, { count: 3, page: 2, total: 9, name: "payload", details: "bigint · NOT NULL", type: "uuid" });
      assert.ok(rendered.length > 0, `${language}: empty translation for ${key}`);
      assert.ok(!/\{\w+\}/.test(rendered), `${language}: uninterpolated placeholder in ${rendered}`);
      if (language !== "en") {
        const rawFallback = key
          .replace("{count}", "3")
          .replace("{page}", "2")
          .replace("{total}", "9")
          .replace("{name}", "payload")
          .replace("{details}", "bigint · NOT NULL")
          .replace("{type}", "uuid");
        assert.notEqual(rendered, rawFallback, `${language}: missing translation for "${key}"`);
      }
    }
    assert.ok(t("Truncated to 5000 rows").startsWith("·") === false, `${language}: truncated text should not start with leading dot`);
  }
  updateSettings({ language: "en" });
});

function findDuplicateMessageKeys(source, fileName = "messages-extra.ts") {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const seenByTarget = new Map();
  const duplicates = [];

  const scanObjectLiteral = (obj, target) => {
    let seen = seenByTarget.get(target);
    if (!seen) {
      seen = new Map();
      seenByTarget.set(target, seen);
    }
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      let key;
      if (ts.isStringLiteral(prop.name) || ts.isNoSubstitutionTemplateLiteral(prop.name)) {
        key = prop.name.text;
      } else if (ts.isIdentifier(prop.name)) {
        key = prop.name.text;
      } else {
        continue;
      }
      const line = sf.getLineAndCharacterOfPosition(prop.getStart(sf)).line + 1;
      if (seen.has(key)) {
        duplicates.push({ target, key, firstLine: seen.get(key), duplicateLine: line });
      } else {
        seen.set(key, line);
      }
    }
  };

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer && ts.isObjectLiteralExpression(decl.initializer)) {
          scanObjectLiteral(decl.initializer, decl.name.text);
        }
      }
    } else if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) {
      const call = stmt.expression;
      if (
        ts.isPropertyAccessExpression(call.expression) &&
        ts.isIdentifier(call.expression.expression) &&
        call.expression.expression.text === "Object" &&
        call.expression.name.text === "assign" &&
        call.arguments.length >= 2 &&
        ts.isIdentifier(call.arguments[0])
      ) {
        const target = call.arguments[0].text;
        for (const arg of call.arguments.slice(1)) {
          if (ts.isObjectLiteralExpression(arg)) {
            scanObjectLiteral(arg, target);
          }
        }
      }
    }
  }
  return duplicates;
}

test("AST scanner catches cross-block duplicate keys in messages-extra.ts and real file has zero duplicates", async () => {
  // In-memory counterexample: key duplicated between export const extraMessages and Object.assign(extraMessages, ...)
  const sampleWithCrossBlockDup = `
    export const extraMessages = {
      "Copy SQL": ["a", "b", "c"],
      "Unique key": ["a", "b", "c"],
    };
    Object.assign(extraMessages, {
      "Copy SQL": ["x", "y", "z"],
    });
    Object.assign(extraMessages, {
      "Unique key": ["p", "q", "r"],
    });
  `;
  const sampleDups = findDuplicateMessageKeys(sampleWithCrossBlockDup, "sample.ts");
  assert.equal(sampleDups.length, 2, `Expected 2 cross-block duplicates, got ${JSON.stringify(sampleDups)}`);
  assert.deepEqual(sampleDups.map((d) => d.key), ["Copy SQL", "Unique key"]);

  // Real src/messages-extra.ts must have zero duplicates across all declarations and Object.assign blocks.
  const source = await readFile(new URL("../src/messages-extra.ts", import.meta.url), "utf8");
  const realDups = findDuplicateMessageKeys(source, "src/messages-extra.ts");
  assert.deepEqual(realDups, [], `Duplicate keys in src/messages-extra.ts: ${JSON.stringify(realDups)}`);

  // Validate 4-language completeness and placeholder consistency for every entry in extraMessages.
  const { extraMessages } = await vite.ssrLoadModule("/src/messages-extra.ts");
  const placeholderSet = (str) => [...str.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const [enKey, tuple] of Object.entries(extraMessages)) {
    assert.ok(Array.isArray(tuple) && tuple.length === 3, `Expected 3 translations for "${enKey}"`);
    const expectedPlaceholders = placeholderSet(enKey);
    for (let i = 0; i < 3; i++) {
      assert.ok(typeof tuple[i] === "string" && tuple[i].length > 0, `Empty translation[${i}] for "${enKey}"`);
      assert.deepEqual(
        placeholderSet(tuple[i]),
        expectedPlaceholders,
        `Placeholder mismatch in translation[${i}] for "${enKey}": got "${tuple[i]}"`,
      );
    }
  }
});
