import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "vite";

const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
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

const helpers = await vite.ssrLoadModule("/src/redisEditHelpers.ts");
const { t } = await vite.ssrLoadModule("/src/i18n.ts");
const { updateSettings } = await vite.ssrLoadModule("/src/settings.ts");

test("encodeUtf8Base64 handles ASCII, spaces, CJK, and emoji matching UTF-8 bytes", () => {
  const cases = ["hello", "user profile:1 / test", "你好世界", "🚀key"];
  for (const s of cases) {
    assert.equal(helpers.encodeUtf8Base64(s), Buffer.from(s, "utf8").toString("base64"));
  }
});

test("parseRedisEditError recognizes already_exists structured error", () => {
  const err = helpers.parseRedisEditError({ kind: "already_exists", message: "key already exists" });
  assert.deepEqual(err, { kind: "already_exists", message: "key already exists" });
});

test("formatWriteTarget respects includeHexForLossy for non-production vs production confirms (B2 P2-2)", () => {
  assert.equal(helpers.formatWriteTarget("Prod", 0, "\uFFFD", "/w==", true), "Prod · db0 · \uFFFD [0xff]");
  assert.equal(helpers.formatWriteTarget("Dev", 0, "\uFFFD", "/w==", false), "Dev · db0 · \uFFFD");
  assert.equal(helpers.formatWriteTarget("Prod", 2, "normal:key", helpers.encodeUtf8Base64("normal:key"), true), "Prod · db2 · normal:key");
});

test("getRedisCreateKeyState enforces version and busy disabled states", () => {
  const base = {
    serverVersion: "Redis 7.2.4",
    switchingDb: false,
    dbUnknown: false,
    keyLoading: false,
    cmdExecuting: false,
    scanLoading: false,
  };
  assert.deepEqual(helpers.getRedisCreateKeyState(base), { disabled: false, reason: null });
  assert.deepEqual(helpers.getRedisCreateKeyState({ ...base, serverVersion: "Redis 6.0.8" }), {
    disabled: true,
    reason: "server_too_old",
  });
  assert.deepEqual(helpers.getRedisCreateKeyState({ ...base, serverVersion: "Redis 6.0.9" }), {
    disabled: false,
    reason: null,
  });
  for (const flag of ["switchingDb", "dbUnknown", "keyLoading", "cmdExecuting", "scanLoading"]) {
    assert.deepEqual(helpers.getRedisCreateKeyState({ ...base, [flag]: true }), {
      disabled: true,
      reason: "busy",
    });
  }
});

test("parseZsetScore validates finite floats and rejects empty, NaN, Infinity, and junk", () => {
  assert.deepEqual(helpers.parseZsetScore("0"), { ok: true, score: 0 });
  assert.deepEqual(helpers.parseZsetScore("-1.5"), { ok: true, score: -1.5 });
  assert.deepEqual(helpers.parseZsetScore("+42.25"), { ok: true, score: 42.25 });
  assert.deepEqual(helpers.parseZsetScore("1e3"), { ok: true, score: 1000 });
  assert.deepEqual(helpers.parseZsetScore("   "), { ok: false, reason: "empty" });
  for (const bad of ["NaN", "Infinity", "-Infinity", "abc", "12px", "1e999"]) {
    assert.deepEqual(helpers.parseZsetScore(bad), { ok: false, reason: "invalid" }, `expected invalid for ${bad}`);
  }
});

test("5-type create validation covers empty, duplicate, non-finite score, 1 MiB, and TTL bounds", () => {
  // String: empty allowed, exact 1 MiB allowed, > 1 MiB rejected
  const strDrafts = helpers.createEmptyRedisDrafts();
  const strEmpty = helpers.validateRedisCreateKeyDraft({
    keyName: "k",
    activeType: "string",
    drafts: strDrafts,
    ttlMode: "none",
    ttlSeconds: "",
  });
  assert.equal(strEmpty.ok, true);
  assert.deepEqual(strEmpty.value, { kind: "string", text: "" });
  assert.equal(strEmpty.ttlMs, null);

  // Empty key rejected, spaces/special chars allowed
  assert.equal(
    helpers.validateRedisCreateKeyDraft({
      keyName: "",
      activeType: "string",
      drafts: strDrafts,
      ttlMode: "none",
      ttlSeconds: "",
    }).keyError,
    "empty",
  );
  assert.equal(
    helpers.validateRedisCreateKeyDraft({
      keyName: "user profile:1 / 你好",
      activeType: "string",
      drafts: strDrafts,
      ttlMode: "none",
      ttlSeconds: "",
    }).ok,
    true,
  );

  // TTL bounds
  for (const [raw, expected] of [
    ["0", "not_positive"],
    ["-5", "not_positive"],
    ["1.5", "not_integer"],
    [String(helpers.MAX_TTL_SECONDS + 1), "too_large"],
    ["", "empty"],
  ]) {
    const res = helpers.validateRedisCreateKeyDraft({
      keyName: "k",
      activeType: "string",
      drafts: strDrafts,
      ttlMode: "set",
      ttlSeconds: raw,
    });
    assert.equal(res.ok, false);
    assert.equal(res.ttlError, expected);
  }
  const okTtl = helpers.validateRedisCreateKeyDraft({
    keyName: "k",
    activeType: "string",
    drafts: strDrafts,
    ttlMode: "set",
    ttlSeconds: "3600",
  });
  assert.equal(okTtl.ok, true);
  assert.equal(okTtl.ttlMs, 3_600_000);

  // String > 1 MiB
  strDrafts.string = "a".repeat(helpers.MAX_EDITABLE_BYTES + 1);
  assert.equal(
    helpers.validateRedisCreateKeyDraft({
      keyName: "k",
      activeType: "string",
      drafts: strDrafts,
      ttlMode: "none",
      ttlSeconds: "",
    }).stringTooLarge,
    true,
  );

  // Hash: empty collection, empty field, duplicate field, > 1 MiB
  assert.equal(helpers.validateRedisHashDraft([]).formError, "empty_collection");
  const hashEmpty = helpers.validateRedisHashDraft([{ id: "1", field: "", value: "v" }]);
  assert.equal(hashEmpty.ok, false);
  assert.ok(hashEmpty.emptyFieldIds.has("1"));
  const hashDup = helpers.validateRedisHashDraft([
    { id: "1", field: "a", value: "1" },
    { id: "2", field: "a", value: "2" },
  ]);
  assert.equal(hashDup.ok, false);
  assert.ok(hashDup.duplicateFieldIds.has("1") && hashDup.duplicateFieldIds.has("2"));
  assert.equal(
    helpers.validateRedisHashDraft([{ id: "1", field: "f", value: "x".repeat(helpers.MAX_EDITABLE_BYTES) }]).formError,
    "too_large",
  );

  // List: empty rejected, empty string & duplicate items allowed, > 1 MiB rejected
  assert.equal(helpers.validateRedisListDraft([]).formError, "empty_collection");
  assert.equal(
    helpers.validateRedisListDraft([
      { id: "1", value: "" },
      { id: "2", value: "" },
    ]).ok,
    true,
  );
  assert.equal(
    helpers.validateRedisListDraft([
      { id: "1", value: "x".repeat(helpers.MAX_EDITABLE_BYTES) },
      { id: "2", value: "y" },
    ]).formError,
    "too_large",
  );

  // Set: empty rejected, duplicate rejected, empty string allowed, > 1 MiB rejected
  assert.equal(helpers.validateRedisSetDraft([]).formError, "empty_collection");
  const setDup = helpers.validateRedisSetDraft([
    { id: "1", member: "m" },
    { id: "2", member: "m" },
  ]);
  assert.equal(setDup.ok, false);
  assert.ok(setDup.duplicateMemberIds.has("1") && setDup.duplicateMemberIds.has("2"));
  assert.equal(
    helpers.validateRedisSetDraft([
      { id: "1", member: "" },
      { id: "2", member: "ok" },
    ]).ok,
    true,
  );
  assert.equal(
    helpers.validateRedisSetDraft([{ id: "1", member: "x".repeat(helpers.MAX_EDITABLE_BYTES + 1) }]).formError,
    "too_large",
  );

  // Zset: empty rejected, duplicate member, NaN/Inf/empty score, > 1 MiB rejected
  assert.equal(helpers.validateRedisZsetDraft([]).formError, "empty_collection");
  const zsetBad = helpers.validateRedisZsetDraft([
    { id: "1", member: "m", score: "NaN" },
    { id: "2", member: "m", score: "Infinity" },
    { id: "3", member: "ok", score: "" },
  ]);
  assert.equal(zsetBad.ok, false);
  assert.ok(zsetBad.duplicateMemberIds.has("1") && zsetBad.duplicateMemberIds.has("2"));
  assert.equal(zsetBad.scoreErrors.get("1"), "invalid");
  assert.equal(zsetBad.scoreErrors.get("2"), "invalid");
  assert.equal(zsetBad.scoreErrors.get("3"), "empty");
  assert.equal(
    helpers.validateRedisZsetDraft([
      { id: "1", member: "", score: "-1.5" },
      { id: "2", member: "b", score: "2" },
    ]).ok,
    true,
  );
  assert.equal(
    helpers.validateRedisZsetDraft([{ id: "1", member: "x".repeat(helpers.MAX_EDITABLE_BYTES + 1), score: "1" }]).formError,
    "too_large",
  );
});

test("P2-4: MAX_CREATE_ITEMS cap and per-entry/score overhead byte accounting match Rust", () => {
  assert.equal(helpers.MAX_CREATE_ITEMS, 10_000);
  assert.equal(helpers.ENTRY_OVERHEAD_BYTES, 16);
  assert.equal(helpers.SCORE_OVERHEAD_BYTES, 8);

  const overItems = Array.from({ length: helpers.MAX_CREATE_ITEMS + 1 }, (_, i) => ({
    id: `l-${i}`,
    value: "",
  }));
  assert.equal(helpers.validateRedisListDraft(overItems).formError, "too_many_items");
  const exactItems = overItems.slice(0, helpers.MAX_CREATE_ITEMS);
  assert.equal(helpers.validateRedisListDraft(exactItems).ok, true);
  assert.equal(
    helpers.validateRedisListDraft(exactItems).totalBytes,
    helpers.MAX_CREATE_ITEMS * helpers.ENTRY_OVERHEAD_BYTES,
  );

  // Hash overhead: 16 + field(1) + value
  assert.equal(
    helpers.validateRedisHashDraft([
      { id: "1", field: "f", value: "x".repeat(helpers.MAX_EDITABLE_BYTES - helpers.ENTRY_OVERHEAD_BYTES - 1) },
    ]).ok,
    true,
  );
  assert.equal(
    helpers.validateRedisHashDraft([
      { id: "1", field: "f", value: "x".repeat(helpers.MAX_EDITABLE_BYTES - helpers.ENTRY_OVERHEAD_BYTES) },
    ]).formError,
    "too_large",
  );

  // Set overhead: 16 + member
  assert.equal(
    helpers.validateRedisSetDraft([
      { id: "1", member: "x".repeat(helpers.MAX_EDITABLE_BYTES - helpers.ENTRY_OVERHEAD_BYTES) },
    ]).ok,
    true,
  );
  assert.equal(
    helpers.validateRedisSetDraft([
      { id: "1", member: "x".repeat(helpers.MAX_EDITABLE_BYTES - helpers.ENTRY_OVERHEAD_BYTES + 1) },
    ]).formError,
    "too_large",
  );

  // Zset overhead: 16 + 8 (score) + member + raw score string length ("1" = 1 byte)
  assert.equal(
    helpers.validateRedisZsetDraft([
      { id: "1", member: "x".repeat(helpers.MAX_EDITABLE_BYTES - helpers.ENTRY_OVERHEAD_BYTES - helpers.SCORE_OVERHEAD_BYTES - 1), score: "1" },
    ]).ok,
    true,
  );
  assert.equal(
    helpers.validateRedisZsetDraft([
      { id: "1", member: "x".repeat(helpers.MAX_EDITABLE_BYTES - helpers.ENTRY_OVERHEAD_BYTES - helpers.SCORE_OVERHEAD_BYTES), score: "1" },
    ]).formError,
    "too_large",
  );
});

test("isRedisCreateDraftDirty tracks user edits without false positives", () => {
  const drafts = helpers.createEmptyRedisDrafts();
  assert.equal(
    helpers.isRedisCreateDraftDirty({ keyName: "", ttlMode: "none", ttlSeconds: "", drafts }),
    false,
  );
  assert.equal(
    helpers.isRedisCreateDraftDirty({ keyName: "k", ttlMode: "none", ttlSeconds: "", drafts }),
    true,
  );
  assert.equal(
    helpers.isRedisCreateDraftDirty({ keyName: "", ttlMode: "set", ttlSeconds: "60", drafts }),
    true,
  );
  const edited = helpers.createEmptyRedisDrafts();
  edited.zset[0].score = "42";
  assert.equal(
    helpers.isRedisCreateDraftDirty({ keyName: "", ttlMode: "none", ttlSeconds: "", drafts: edited }),
    true,
  );
});

test("B3 UI i18n keys exist across all 4 locales", () => {
  const keys = [
    "New key",
    "Create key",
    "Creating…",
    "Key created",
    "Recreate key",
    "Key recreated",
    "Key name",
    "Key name cannot be empty.",
    "Key name exceeds 1 MiB limit.",
    "Key type",
    "Initial TTL",
    "Set TTL",
    "Field",
    "Member",
    "Score",
    "Add field",
    "Add item",
    "Add member",
    "Move up",
    "Move down",
    "Remove row",
    "Field cannot be empty.",
    "Duplicate field name.",
    "Duplicate member.",
    "Score is required.",
    "Score must be a finite number.",
    "At least one field is required.",
    "At least one item is required.",
    "At least one member is required.",
    "Database changed while creating. Review the target database and reopen this dialog.",
    "Key already exists. Your draft is preserved below.",
    "Create {type} key ({detail}). {ttl}",
    "TTL {seconds}s (= {breakdown})",
    "{count} fields",
    "{count} members",
    "Original TTL will not be restored automatically.",
    "Recreate this key with your draft ({count} bytes)? Original TTL will not be restored automatically.",
    "Your draft is preserved below. Close to discard, or recreate the key with your draft.",
    "Wait for the current operation to finish.",
    "Too many items (maximum {max}).",
  ];
  for (const language of ["zh-CN", "zh-TW", "ja"]) {
    updateSettings({ language });
    for (const key of keys) {
      assert.notEqual(t(key), key, `Missing ${language} translation for "${key}"`);
    }
  }
  updateSettings({ language: "en" });
});

test("Lane B 1.6.1 CSS block contains zero hardcoded color literals after B3 additions", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const start = css.indexOf("/* === Lane B 1.6.1 Redis Edit & Create === */");
  const end = css.indexOf("/* === End Lane B 1.6.1 Redis Edit & Create === */");
  assert.ok(start >= 0 && end > start, "Missing isolated Lane B 1.6.1 CSS markers");
  const block = css.slice(start, end);
  assert.equal(/#[\da-f]{3,8}\b/i.test(block), false, "Found hex color literal in Lane B 1.6.1 CSS");
  assert.equal(/\brgba?\s*\(/i.test(block), false, "Found rgb()/rgba() literal in Lane B 1.6.1 CSS");
  assert.equal(/\bhsla?\s*\(/i.test(block), false, "Found hsl()/hsla() literal in Lane B 1.6.1 CSS");
});
