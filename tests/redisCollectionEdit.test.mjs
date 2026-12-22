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
  cacheDir: "node_modules/.vite-redis-col",
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom",
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());

const helpers = await vite.ssrLoadModule("/src/redisEditHelpers.ts");
const { t } = await vite.ssrLoadModule("/src/i18n.ts");
const { updateSettings } = await vite.ssrLoadModule("/src/settings.ts");

test("getRedisToolbarState enables Edit for all 4 collections and guards >MAX_CREATE_ITEMS", () => {
  const base = {
    keyGone: false,
    keyLoading: false,
    switchingDb: false,
    cmdExecuting: false,
    dbUnknown: false,
    serverVersion: "Redis 7.2.4",
  };
  for (const type of ["hash", "set", "zset", "list"]) {
    const ok = helpers.getRedisToolbarState({
      ...base,
      selected: { id: "k", key: "k", type, ttl: -1, size: helpers.MAX_CREATE_ITEMS, value: [], truncated: false },
    });
    assert.equal(ok.showReadOnlyPill, false, `${type} must not show Read-only pill`);
    assert.equal(ok.editDisabled, false, `${type} Edit must be enabled at MAX_CREATE_ITEMS`);
    assert.equal(ok.ttlDisabled, false, `${type} TTL must be enabled at MAX_CREATE_ITEMS`);

    const over = helpers.getRedisToolbarState({
      ...base,
      selected: { id: "k", key: "k", type, ttl: -1, size: helpers.MAX_CREATE_ITEMS + 1, value: [], truncated: false },
    });
    assert.equal(over.editDisabled, true, `${type} Edit must be disabled above MAX_CREATE_ITEMS`);
    assert.equal(over.editReason, "too_large");
    assert.equal(over.ttlDisabled, true, `${type} TTL must be disabled above MAX_CREATE_ITEMS`);
    assert.equal(over.ttlReason, "too_large");
  }
  const stream = helpers.getRedisToolbarState({
    ...base,
    selected: { id: "s", key: "s", type: "stream", ttl: -1, size: 1, value: [], truncated: false },
  });
  assert.equal(stream.showReadOnlyPill, true);
  assert.equal(stream.editDisabled, true);
  assert.equal(stream.editReason, "unsupported_type");
  assert.equal(stream.ttlDisabled, false);
});

test("isCollectionValueEqual matches canonical backend semantics across all 4 types", () => {
  // Hash: order independent
  assert.equal(
    helpers.isCollectionValueEqual(
      { kind: "hash", entries: [{ field: "b", value: "2" }, { field: "a", value: "1" }] },
      { kind: "hash", entries: [{ field: "a", value: "1" }, { field: "b", value: "2" }] },
    ),
    true,
  );
  assert.equal(
    helpers.isCollectionValueEqual(
      { kind: "hash", entries: [{ field: "a", value: "1" }] },
      { kind: "hash", entries: [{ field: "a", value: "2" }] },
    ),
    false,
  );

  // Set: order independent
  assert.equal(
    helpers.isCollectionValueEqual(
      { kind: "set", members: ["z", "a"] },
      { kind: "set", members: ["a", "z"] },
    ),
    true,
  );
  assert.equal(
    helpers.isCollectionValueEqual(
      { kind: "set", members: ["a", "b"] },
      { kind: "set", members: ["a", "c"] },
    ),
    false,
  );

  // Zset: order independent, -0 === 0, exact decimal strings preserved
  assert.equal(
    helpers.isCollectionValueEqual(
      { kind: "zset", entries: [{ member: "b", score: "2" }, { member: "a", score: "-0" }] },
      { kind: "zset", entries: [{ member: "a", score: "0" }, { member: "b", score: "2" }] },
    ),
    true,
  );
  assert.equal(
    helpers.isCollectionValueEqual(
      { kind: "zset", entries: [{ member: "a", score: "1" }] },
      { kind: "zset", entries: [{ member: "a", score: "2" }] },
    ),
    false,
  );
  assert.equal(
    helpers.isCollectionValueEqual(
      { kind: "zset", entries: [{ member: "keep", score: "1.0000000000000007" }] },
      { kind: "zset", entries: [{ member: "keep", score: "1.0000000000000009" }] },
    ),
    false,
  );
  // Non-zero underflow must NOT be treated as equal to 0.
  assert.equal(
    helpers.isCollectionValueEqual(
      { kind: "zset", entries: [{ member: "a", score: "1e-400" }] },
      { kind: "zset", entries: [{ member: "a", score: "0" }] },
    ),
    false,
  );

  // List: order sensitive
  assert.equal(
    helpers.isCollectionValueEqual(
      { kind: "list", items: ["a", "b"] },
      { kind: "list", items: ["a", "b"] },
    ),
    true,
  );
  assert.equal(
    helpers.isCollectionValueEqual(
      { kind: "list", items: ["a", "b"] },
      { kind: "list", items: ["b", "a"] },
    ),
    false,
  );
});

test("inspectCollectionLineEndings and CRLF restoration work losslessly across all 4 types", () => {
  // Safe LF and uniform CRLF
  assert.deepEqual(
    helpers.inspectCollectionLineEndings({ kind: "hash", entries: [{ field: "f", value: "a\nb" }] }),
    { safe: true, hasCrlf: false },
  );
  assert.deepEqual(
    helpers.inspectCollectionLineEndings({ kind: "hash", entries: [{ field: "k\r\n1", value: "a\r\nb" }] }),
    { safe: true, hasCrlf: true },
  );
  assert.deepEqual(
    helpers.inspectCollectionLineEndings({ kind: "set", members: ["x\r\ny", "z"] }),
    { safe: true, hasCrlf: true },
  );
  assert.deepEqual(
    helpers.inspectCollectionLineEndings({ kind: "zset", entries: [{ member: "m\r\n1", score: "-0" }] }),
    { safe: true, hasCrlf: true },
  );
  assert.deepEqual(
    helpers.inspectCollectionLineEndings({ kind: "list", items: ["one\r\ntwo", "three\nfour"] }),
    { safe: true, hasCrlf: true },
  );

  // Unsafe standalone CR and mixed
  assert.deepEqual(
    helpers.inspectCollectionLineEndings({ kind: "hash", entries: [{ field: "f", value: "a\rb" }] }),
    { safe: false, style: "cr" },
  );
  assert.deepEqual(
    helpers.inspectCollectionLineEndings({ kind: "hash", entries: [{ field: "f\r\n1\n2", value: "v" }] }),
    { safe: false, style: "mixed" },
  );
  assert.deepEqual(
    helpers.inspectCollectionLineEndings({ kind: "set", members: ["ok", "bad\r\nline\n"] }),
    { safe: false, style: "mixed" },
  );
  assert.deepEqual(
    helpers.inspectCollectionLineEndings({ kind: "zset", entries: [{ member: "a\rb", score: "1" }] }),
    { safe: false, style: "cr" },
  );
  assert.deepEqual(
    helpers.inspectCollectionLineEndings({ kind: "list", items: ["a\r\nb", "c\rd"] }),
    { safe: false, style: "mixed" },
  );

  // Round-trip CRLF -> LF textarea -> restored CRLF byte budget & values
  const hashDraft = helpers.collectionValueToDraftRows({
    kind: "hash",
    entries: [{ field: "f\r\n1", value: "v\r\n1" }],
  });
  assert.equal(hashDraft.hash[0].field, "f\n1");
  assert.equal(hashDraft.hash[0].value, "v\n1");
  assert.equal(hashDraft.hash[0].fieldLineEnding, "crlf");
  assert.equal(hashDraft.hash[0].valueLineEnding, "crlf");
  hashDraft.hash[0].value = "v\n1\n2";
  const hashVal = helpers.validateRedisHashDraft(hashDraft.hash);
  assert.equal(hashVal.ok, true);
  assert.deepEqual(hashVal.entries, [{ field: "f\r\n1", value: "v\r\n1\r\n2" }]);
  assert.equal(
    hashVal.totalBytes,
    helpers.ENTRY_OVERHEAD_BYTES + helpers.utf8ByteLength("f\r\n1") + helpers.utf8ByteLength("v\r\n1\r\n2"),
  );

  const listDraft = helpers.collectionValueToDraftRows({ kind: "list", items: ["a\r\nb"] });
  assert.equal(listDraft.list[0].value, "a\nb");
  assert.deepEqual(helpers.validateRedisListDraft(listDraft.list).items, ["a\r\nb"]);

  const setDraft = helpers.collectionValueToDraftRows({ kind: "set", members: ["m\r\n1"] });
  assert.equal(setDraft.set[0].member, "m\n1");
  assert.deepEqual(helpers.validateRedisSetDraft(setDraft.set).members, ["m\r\n1"]);

  const zsetDraft = helpers.collectionValueToDraftRows({
    kind: "zset",
    entries: [
      { member: "z\r\n1", score: "-0" },
      { member: "keep", score: "1.0000000000000007" },
    ],
  });
  assert.equal(zsetDraft.zset[0].member, "z\n1");
  assert.equal(zsetDraft.zset[0].score, "0");
  assert.equal(zsetDraft.zset[1].score, "1.0000000000000007");
  assert.deepEqual(helpers.validateRedisZsetDraft(zsetDraft.zset).entries, [
    { member: "z\r\n1", score: "0" },
    { member: "keep", score: "1.0000000000000007" },
  ]);

  // Multiline detection
  assert.equal(helpers.isMultilineCell("plain"), false);
  assert.equal(helpers.isMultilineCell("a\nb"), true);
  assert.equal(helpers.isMultilineCell("a\rb"), true);
});

test("serializeRedisDraft produces lossless JSON for collections including __proto__ fields", () => {
  assert.equal(helpers.serializeRedisDraft({ kind: "string", text: "raw" }), "raw");
  const hashJson = helpers.serializeRedisDraft({
    kind: "hash",
    entries: [{ field: "__proto__", value: "safe\r\nval" }],
  });
  assert.deepEqual(JSON.parse(hashJson), {
    kind: "hash",
    entries: [{ field: "__proto__", value: "safe\r\nval" }],
  });
});

test("B4 UI i18n keys exist across all 4 locales", () => {
  const keys = [
    "Collections over {max} items cannot be edited",
    "Collections over {max} items cannot update TTL",
    "Save {type} key ({detail}). Existing TTL is preserved.",
    "Overwrite the remote {type} value with your draft ({detail}). Existing TTL is preserved.",
    "Recreate this {type} key with your draft ({detail})? Original TTL will not be restored automatically.",
    "Key type changed from {from} to {to}. Reload the latest value to edit the new type.",
    "This collection contains mixed line endings (CRLF, LF, or CR) and cannot be edited safely without altering bytes.",
    "This collection contains standalone CR line endings and cannot be edited safely without altering bytes.",
    "{count} field",
    "{count} member",
    "Edit {type} key",
  ];
  for (const language of ["zh-CN", "zh-TW", "ja"]) {
    updateSettings({ language });
    for (const key of keys) {
      assert.notEqual(t(key), key, `Missing ${language} translation for "${key}"`);
    }
  }
  updateSettings({ language: "en" });
});

test("Lane B 1.6.1 CSS block contains zero hardcoded color literals after B4 additions", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const start = css.indexOf("/* === Lane B 1.6.1 Redis Edit & Create === */");
  const end = css.indexOf("/* === End Lane B 1.6.1 Redis Edit & Create === */");
  assert.ok(start >= 0 && end > start, "Missing isolated Lane B 1.6.1 CSS markers");
  const block = css.slice(start, end);
  assert.equal(/#[\da-f]{3,8}\b/i.test(block), false, "Found hex color literal in Lane B 1.6.1 CSS");
  assert.equal(/\brgba?\s*\(/i.test(block), false, "Found rgb()/rgba() literal in Lane B 1.6.1 CSS");
  assert.equal(/\bhsla?\s*\(/i.test(block), false, "Found hsl()/hsla() literal in Lane B 1.6.1 CSS");
});

test("parseZsetScore rejects non-zero underflow and accepts valid zero spellings", () => {
  for (const bad of ["1e-400", "-1e-500", "0.0001e-400"]) {
    assert.deepEqual(helpers.parseZsetScore(bad), { ok: false, reason: "invalid" }, `should reject ${bad}`);
    const validation = helpers.validateRedisZsetDraft([{ id: "r1", member: "m", score: bad }]);
    assert.equal(validation.ok, false, `draft validation should reject ${bad}`);
    assert.equal(validation.scoreErrors.get("r1"), "invalid");
  }
  for (const zero of ["0", "-0", "0.0", "0e-400", "+0.00e10"]) {
    const parsed = helpers.parseZsetScore(zero);
    assert.equal(parsed.ok, true, `should accept ${zero}`);
    assert.equal(Object.is(parsed.score, 0), true, `${zero} must normalize to +0`);
    const validation = helpers.validateRedisZsetDraft([{ id: "r1", member: "m", score: zero }]);
    assert.equal(validation.ok, true, `draft validation should accept ${zero}`);
    assert.equal(validation.entries[0].score, "0");
  }
});

test("ZSet canonical score budget matches Rust and enforces MAX_ZSET_SCORE_STR_LEN before zero norm", () => {
  assert.equal(helpers.MAX_ZSET_SCORE_STR_LEN, 64);

  // Overlong zero string rejected before zero normalization; exact 64 zeros accepted.
  const zero64 = "0".repeat(64);
  const zero65 = "0".repeat(65);
  assert.deepEqual(helpers.parseZsetScore(zero64), { ok: true, score: 0 });
  assert.equal(helpers.validateRedisZsetDraft([{ id: "r1", member: "m", score: zero64 }]).ok, true);
  assert.deepEqual(helpers.parseZsetScore(zero65), { ok: false, reason: "invalid" });
  const overlong = helpers.validateRedisZsetDraft([{ id: "r1", member: "m", score: zero65 }]);
  assert.equal(overlong.ok, false);
  assert.equal(overlong.scoreErrors.get("r1"), "invalid");

  // Canonical equivalence matrix.
  assert.equal(
    helpers.canonicalZsetScoreBudgetBytes(0.1),
    helpers.canonicalZsetScoreBudgetBytes(0.10000000000000001),
  );
  assert.equal(helpers.canonicalZsetScoreBudgetBytes(-0), helpers.SCORE_OVERHEAD_BYTES + 1);
  assert.equal(helpers.canonicalZsetScoreBudgetBytes(0), helpers.SCORE_OVERHEAD_BYTES + 1);
  assert.equal(helpers.canonicalZsetScoreBudgetBytes(1e-300), helpers.SCORE_OVERHEAD_BYTES + 6);
  assert.equal(helpers.canonicalZsetScoreBudgetBytes(1e300), helpers.SCORE_OVERHEAD_BYTES + 6);
  assert.equal(helpers.canonicalZsetScoreBudgetBytes(1e20), helpers.SCORE_OVERHEAD_BYTES + 21);
  assert.equal(helpers.canonicalZsetScoreBudgetBytes(1e21), helpers.SCORE_OVERHEAD_BYTES + 5);

  // Exact 1_048_576-byte boundary matrix with 1_048_548-byte ASCII member.
  const member548 = "a".repeat(1_048_548);
  for (const [score, expectedBytes] of [
    ["1e-7", 1_048_576],
    ["0.0000001", 1_048_576],
    ["1.0000000000000000", 1_048_573],
    ["1", 1_048_573],
  ]) {
    const res = helpers.validateRedisZsetDraft([{ id: "r1", member: member548, score }]);
    assert.equal(res.totalBytes, expectedBytes, `totalBytes for ${score}`);
    assert.equal(res.ok, true, `expected ALLOW for ${score}`);
    assert.equal(res.formError, null);
  }
  for (const [score, expectedBytes] of [
    ["1e-6", 1_048_580],
    ["1.0000000000000007", 1_048_590],
  ]) {
    const res = helpers.validateRedisZsetDraft([{ id: "r1", member: member548, score }]);
    assert.equal(res.totalBytes, expectedBytes, `totalBytes for ${score}`);
    assert.equal(res.ok, false, `expected REJECT for ${score}`);
    assert.equal(res.formError, "too_large");
  }
  const over549 = helpers.validateRedisZsetDraft([{ id: "r1", member: "a".repeat(1_048_549), score: "1e-7" }]);
  assert.equal(over549.totalBytes, 1_048_577);
  assert.equal(over549.ok, false);
  assert.equal(over549.formError, "too_large");

  // Untouched exact score spelling preserved in validated entries.
  const kept = helpers.validateRedisZsetDraft([{ id: "r1", member: "m", score: "1.0000000000000007" }]);
  assert.equal(kept.entries[0].score, "1.0000000000000007");
});
