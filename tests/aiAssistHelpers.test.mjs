import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

const store = new Map();
globalThis.localStorage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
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

const {
  buildPreservedDraft,
  isNearBottom,
  isSqlFenceLanguage,
  needsAiSettings,
  openAiSettings,
  parseAnswerBlocks,
  parseInlineCode,
} = await vite.ssrLoadModule("/src/aiAssistHelpers.ts");
const { updateSettings } = await vite.ssrLoadModule("/src/settings.ts");
const { t, tf } = await vite.ssrLoadModule("/src/i18n.ts");

test("parseAnswerBlocks safely parses fenced code blocks, lists, and paragraphs without HTML", () => {
  const input = [
    "Here is the schema summary with `orders.id` and <script>alert(1)</script>:",
    "",
    "- `orders` stores customer purchases",
    "- `customers` links via `customer_id`",
    "",
    "1. Check active rows",
    "2. Group by status",
    "",
    "```sql",
    "SELECT status, COUNT(*) AS total",
    "FROM orders",
    "GROUP BY status;",
    "```",
    "",
    "```json",
    '{"table": "orders"}',
    "```",
  ].join("\r\n");

  const blocks = parseAnswerBlocks(input);
  assert.deepEqual(blocks, [
    { kind: "paragraph", text: "Here is the schema summary with `orders.id` and <script>alert(1)</script>:" },
    { kind: "list", ordered: false, items: ["`orders` stores customer purchases", "`customers` links via `customer_id`"] },
    { kind: "list", ordered: true, start: 1, items: ["Check active rows", "Group by status"] },
    { kind: "code", lang: "sql", code: "SELECT status, COUNT(*) AS total\nFROM orders\nGROUP BY status;" },
    { kind: "code", lang: "json", code: '{"table": "orders"}' },
  ]);

  assert.deepEqual(parseInlineCode("Column `user_id` <img onerror=x>"), [
    { kind: "text", value: "Column " },
    { kind: "code", value: "user_id" },
    { kind: "text", value: " <img onerror=x>" },
  ]);
});

test("parseAnswerBlocks handles spaced fence languages, loose lists, and non-1 start numbers", () => {
  const spaced = [
    "``` sql",
    "SELECT id FROM first;",
    "```",
    "Explanation text after SQL.",
    "``` json",
    '{"a": 1}',
    "```",
  ].join("\n");
  assert.deepEqual(parseAnswerBlocks(spaced), [
    { kind: "code", lang: "sql", code: "SELECT id FROM first;" },
    { kind: "paragraph", text: "Explanation text after SQL." },
    { kind: "code", lang: "json", code: '{"a": 1}' },
  ]);

  const looseOrdered = "1. First step\n\n2. Second step\n\n3. Third step";
  assert.deepEqual(parseAnswerBlocks(looseOrdered), [
    { kind: "list", ordered: true, start: 1, items: ["First step", "Second step", "Third step"] },
  ]);

  const offsetOrdered = "3. Third item\n4. Fourth item";
  assert.deepEqual(parseAnswerBlocks(offsetOrdered), [
    { kind: "list", ordered: true, start: 3, items: ["Third item", "Fourth item"] },
  ]);

  const looseUnordered = "- Alpha\n\n- Beta";
  assert.deepEqual(parseAnswerBlocks(looseUnordered), [
    { kind: "list", ordered: false, items: ["Alpha", "Beta"] },
  ]);
});

test("parseAnswerBlocks handles plain text and unclosed code fences gracefully", () => {
  assert.deepEqual(parseAnswerBlocks("The table has an id column."), [
    { kind: "paragraph", text: "The table has an id column." },
  ]);
  assert.deepEqual(parseAnswerBlocks("```postgresql\nSELECT 1;"), [
    { kind: "code", lang: "postgresql", code: "SELECT 1;" },
  ]);
});

test("isSqlFenceLanguage identifies SQL fences and unlabeled SQL statements", () => {
  assert.equal(isSqlFenceLanguage("sql", "SELECT 1"), true);
  assert.equal(isSqlFenceLanguage("PostgreSQL", "SELECT 1"), true);
  assert.equal(isSqlFenceLanguage("sqlite", "PRAGMA table_info(a)"), true);
  assert.equal(isSqlFenceLanguage("", "-- count rows\nSELECT count(*) FROM orders"), true);
  assert.equal(isSqlFenceLanguage("", "WITH cte AS (SELECT 1) SELECT * FROM cte"), true);
  assert.equal(isSqlFenceLanguage("json", '{"sql": "SELECT 1"}'), false);
  assert.equal(isSqlFenceLanguage("bash", "echo hello"), false);
  assert.equal(isSqlFenceLanguage("", "orders -> customers via customer_id"), false);
});

test("buildPreservedDraft keeps SQL, summary, title, validation metadata, and reason when editor changes", () => {
  const preserved = buildPreservedDraft({
    prompt: "Count active orders",
    sql: "  SELECT count(*) FROM orders WHERE active = true  ",
    standaloneSql: "-- Count active orders\nSELECT count(*) FROM orders WHERE active = true;",
    summary: "Count active orders",
    validation: { context: ["orders"], readQuery: true },
    title: "Draft kept after query changed",
    reason: "The query changed while generating. Your SQL draft is preserved below.",
  });
  assert.equal(preserved.sql, "SELECT count(*) FROM orders WHERE active = true");
  assert.equal(preserved.standaloneSql, "-- Count active orders\nSELECT count(*) FROM orders WHERE active = true;");
  assert.equal(preserved.title, "Draft kept after query changed");
  assert.equal(preserved.acknowledged, false);
  assert.deepEqual(preserved.validation, { context: ["orders"], readQuery: true });
  assert.match(preserved.reason, /query changed/);
});

test("isNearBottom respects threshold and never hijacks upward scroll", () => {
  assert.equal(isNearBottom({ scrollTop: 0, clientHeight: 400, scrollHeight: 350 }), true);
  assert.equal(isNearBottom({ scrollTop: 570, clientHeight: 400, scrollHeight: 1000 }, 32), true);
  assert.equal(isNearBottom({ scrollTop: 500, clientHeight: 400, scrollHeight: 1000 }, 32), false);
  assert.equal(isNearBottom({ scrollTop: 0, clientHeight: 400, scrollHeight: 1000 }, 32), false);
});

test("needsAiSettings flags missing model and credential/endpoint errors only", () => {
  assert.equal(needsAiSettings("anything", ""), true);
  assert.equal(needsAiSettings("AI service returned HTTP 401", "gpt-5-mini"), true);
  assert.equal(needsAiSettings("Configure an AI model first", "gpt-5-mini"), true);
  assert.equal(needsAiSettings("API key rejected (403 Forbidden)", "gpt-5-mini"), true);
  assert.equal(needsAiSettings("Could not match the request to the schema.", "gpt-5-mini"), false);
});

test("openAiSettings dispatches cancelable AI section event and falls back once when unclaimed", () => {
  const sections = [];
  const menus = [];
  const onMenu = event => menus.push(event.detail);
  const onSectionClaimed = event => {
    sections.push({ cancelable: event.cancelable, detail: event.detail });
    event.preventDefault();
  };
  const onSectionUnclaimed = event => {
    sections.push({ cancelable: event.cancelable, detail: event.detail });
  };

  window.addEventListener("dbdock:menu", onMenu);
  window.addEventListener("dbdock:open-settings-section", onSectionClaimed);
  openAiSettings();
  assert.deepEqual(sections, [{ cancelable: true, detail: { section: "ai" } }]);
  assert.deepEqual(menus, []);

  window.removeEventListener("dbdock:open-settings-section", onSectionClaimed);
  window.addEventListener("dbdock:open-settings-section", onSectionUnclaimed);
  openAiSettings();
  assert.equal(sections.length, 2);
  assert.deepEqual(sections[1], { cancelable: true, detail: { section: "ai" } });
  assert.deepEqual(menus, ["settings"]);

  window.removeEventListener("dbdock:open-settings-section", onSectionUnclaimed);
  window.removeEventListener("dbdock:menu", onMenu);
});

test("all PR-B5 UI strings are translated across all four supported languages", () => {
  const plainKeys = [
    "Retry",
    "Open AI settings",
    "AI model not configured",
    "Drafting SQL…",
    "Reviewing SQL…",
    "Draft kept after query changed",
    "Draft kept for manual insertion",
    "Preserved SQL draft",
    "The query changed while generating. Your SQL draft is preserved below.",
    "Draft could not be inserted automatically. Copy it or open it in a new query.",
    "Selection or query changed. Review the updated target below and submit again.",
    "Copy SQL",
    "Open in new query",
    "Back to bottom",
    "New reply · Back to bottom",
    "Current conversation history will be cleared.",
    "Start new chat",
    "Confirm reference change",
    "Copy code",
    "Code",
    "Primary key",
  ];
  for (const language of ["en", "zh-CN", "zh-TW", "ja"]) {
    updateSettings({ language });
    for (const key of plainKeys) {
      const value = t(key);
      assert.ok(value.trim().length > 0, `${language} missing translation for "${key}"`);
      if (language !== "en") {
        assert.notEqual(value, key, `${language} fell back to English for "${key}"`);
      }
    }
    const confirmMsg = tf("Switch reference to {target} and start a new chat?", { target: "orders" });
    assert.ok(confirmMsg.includes("orders") && !confirmMsg.includes("{target}"), `${language} broken {target}`);
    if (language !== "en") assert.notEqual(confirmMsg, "Switch reference to orders and start a new chat?");

    const elapsedMsg = tf("Elapsed {seconds}s", { seconds: 5 });
    assert.ok(elapsedMsg.includes("5") && !elapsedMsg.includes("{seconds}"), `${language} broken {seconds}`);
    if (language !== "en") assert.notEqual(elapsedMsg, "Elapsed 5s");
  }
  updateSettings({ language: "en" });
});
