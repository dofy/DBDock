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

test("parseRedisServerVersion and isRedisEditServerSupported handle 2-part, 3-part, and invalid strings", () => {
  assert.deepEqual(helpers.parseRedisServerVersion("Redis 7.2.4"), { major: 7, minor: 2, patch: 4 });
  assert.deepEqual(helpers.parseRedisServerVersion("7.2"), { major: 7, minor: 2, patch: 0 });
  assert.equal(helpers.parseRedisServerVersion("Redis ?"), null);
  assert.equal(helpers.parseRedisServerVersion(""), null);
  assert.equal(helpers.parseRedisServerVersion("7.0.0-rc1"), null);
  assert.equal(helpers.parseRedisServerVersion("6.0.9.1"), null);

  assert.equal(helpers.isRedisEditServerSupported("Redis 6.0.8"), false);
  assert.equal(helpers.isRedisEditServerSupported("Redis 6.0"), false);
  assert.equal(helpers.isRedisEditServerSupported("Redis 6.0.9"), true);
  assert.equal(helpers.isRedisEditServerSupported("Redis 6.2"), true);
  assert.equal(helpers.isRedisEditServerSupported("Redis 7.2.4"), true);
  assert.equal(helpers.isRedisEditServerSupported("Redis ?"), false);
  assert.equal(helpers.isRedisEditServerSupported(""), false);
});

test("utf8ByteLength counts multibyte characters accurately against 1 MiB boundary", () => {
  assert.equal(helpers.utf8ByteLength(""), 0);
  assert.equal(helpers.utf8ByteLength("hello"), 5);
  assert.equal(helpers.utf8ByteLength("你好"), 6);
  assert.equal(helpers.utf8ByteLength("🚀"), 4);
  assert.equal(helpers.utf8ByteLength("a".repeat(helpers.MAX_EDITABLE_BYTES)), helpers.MAX_EDITABLE_BYTES);
  assert.equal(helpers.utf8ByteLength("a".repeat(helpers.MAX_EDITABLE_BYTES + 1)), helpers.MAX_EDITABLE_BYTES + 1);
});

test("formatJsonText preserves >2^53 integers, exponents, and duplicate object keys verbatim", () => {
  const ok = helpers.formatJsonText('{"a":1,"b":[2,3]}');
  assert.equal(ok.ok, true);
  assert.equal(ok.text, '{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}');

  const big = helpers.formatJsonText(
    '{"id":9007199254740993,"huge":1234567890123456789012345,"exp":1e400,"prec":0.1000,"neg":-0}',
  );
  assert.equal(big.ok, true);
  assert.ok(big.text.includes('"id": 9007199254740993'));
  assert.ok(big.text.includes('"huge": 1234567890123456789012345'));
  assert.ok(big.text.includes('"exp": 1e400'));
  assert.ok(big.text.includes('"prec": 0.1000'));
  assert.ok(big.text.includes('"neg": -0'));

  const dup = helpers.formatJsonText('{"a":1,"a":2,"\\u0061":3}');
  assert.equal(dup.ok, true);
  assert.equal(
    dup.text,
    '{\n  "a": 1,\n  "a": 2,\n  "\\u0061": 3\n}',
  );

  const bad = helpers.formatJsonText("{not json}");
  assert.equal(bad.ok, false);
  assert.ok(bad.error.length > 0);
});

test("line ending detection, CRLF normalization/restore, and unsafe mixed/CR classification", () => {
  assert.equal(helpers.detectLineEndingStyle(""), "lf");
  assert.equal(helpers.detectLineEndingStyle("hello\nworld"), "lf");
  assert.equal(helpers.detectLineEndingStyle("a\r\nb\r\n"), "crlf");
  assert.equal(helpers.detectLineEndingStyle("\r\n"), "crlf");
  assert.equal(helpers.detectLineEndingStyle("a\rb"), "cr");
  assert.equal(helpers.detectLineEndingStyle("trailing\r"), "cr");
  assert.equal(helpers.detectLineEndingStyle("a\r\nb\nc"), "mixed");
  assert.equal(helpers.detectLineEndingStyle("a\r\nb\rc"), "mixed");
  assert.equal(helpers.detectLineEndingStyle("a\rb\nc"), "mixed");
  assert.equal(helpers.detectLineEndingStyle("\n\r"), "mixed");

  assert.equal(helpers.isSafeLineEndingStyle("lf"), true);
  assert.equal(helpers.isSafeLineEndingStyle("crlf"), true);
  assert.equal(helpers.isSafeLineEndingStyle("cr"), false);
  assert.equal(helpers.isSafeLineEndingStyle("mixed"), false);

  const normalized = helpers.normalizeForTextarea("line1\r\nline2\r\n", "crlf");
  assert.equal(normalized, "line1\nline2\n");
  assert.equal(helpers.restoreLineEndings(normalized, "crlf"), "line1\r\nline2\r\n");
  assert.equal(helpers.restoreLineEndings("line1\nline2\nextra", "crlf"), "line1\r\nline2\r\nextra");
  assert.equal(helpers.restoreLineEndings("line1\r\nline2", "crlf"), "line1\r\nline2");
  assert.equal(helpers.restoreLineEndings("line1\nline2", "lf"), "line1\nline2");
});

test("formatWriteTarget disambiguates distinct binary keys with identical lossy display names", () => {
  // Raw [0xff] -> "/w==", raw [0xfe] -> "/g==", literal UTF-8 U+FFFD [0xef,0xbf,0xbd] -> "77+9"
  assert.equal(helpers.isLossyRedisKey("ok:key", btoa("ok:key")), false);
  assert.equal(helpers.formatWriteTarget("Prod", 0, "ok:key", btoa("ok:key")), "Prod · db0 · ok:key");

  assert.equal(helpers.isLossyRedisKey("\uFFFD", "/w=="), true);
  assert.equal(helpers.isLossyRedisKey("\uFFFD", "/g=="), true);
  const tFf = helpers.formatWriteTarget("Prod", 0, "\uFFFD", "/w==");
  const tFe = helpers.formatWriteTarget("Prod", 0, "\uFFFD", "/g==");
  const tRepl = helpers.formatWriteTarget("Prod", 0, "\uFFFD", "77+9");
  assert.notEqual(tFf, tFe);
  assert.notEqual(tFf, tRepl);
  assert.notEqual(tFe, tRepl);
  assert.ok(tFf.includes("0xff"));
  assert.ok(tFe.includes("0xfe"));
  assert.ok(tRepl.includes("0xefbfbd"));
});

test("parseTtlSeconds enforces positive integer and MAX_TTL_SECONDS bounds", () => {
  assert.deepEqual(helpers.parseTtlSeconds("1"), { ok: true, seconds: 1, ttlMs: 1000 });
  assert.deepEqual(helpers.parseTtlSeconds(String(helpers.MAX_TTL_SECONDS)), {
    ok: true,
    seconds: helpers.MAX_TTL_SECONDS,
    ttlMs: helpers.MAX_TTL_SECONDS * 1000,
  });
  assert.deepEqual(helpers.parseTtlSeconds(""), { ok: false, reason: "empty" });
  assert.deepEqual(helpers.parseTtlSeconds("   "), { ok: false, reason: "empty" });
  assert.deepEqual(helpers.parseTtlSeconds("0"), { ok: false, reason: "not_positive" });
  assert.deepEqual(helpers.parseTtlSeconds("-5"), { ok: false, reason: "not_positive" });
  assert.deepEqual(helpers.parseTtlSeconds("1.5"), { ok: false, reason: "not_integer" });
  assert.deepEqual(helpers.parseTtlSeconds("1e3"), { ok: false, reason: "not_integer" });
  assert.deepEqual(helpers.parseTtlSeconds("abc"), { ok: false, reason: "not_integer" });
  assert.deepEqual(helpers.parseTtlSeconds(String(helpers.MAX_TTL_SECONDS + 1)), {
    ok: false,
    reason: "too_large",
  });
  assert.deepEqual(helpers.parseTtlSeconds("999999999999999999999999999"), {
    ok: false,
    reason: "too_large",
  });
});

test("formatTtlBreakdown and summarizeCurrentTtl format human-readable strings", () => {
  assert.equal(helpers.formatTtlBreakdown(45), "45s");
  assert.equal(helpers.formatTtlBreakdown(60), "1m 0s");
  assert.equal(helpers.formatTtlBreakdown(125), "2m 5s");
  assert.equal(helpers.formatTtlBreakdown(3600), "1h 0m");
  assert.equal(helpers.formatTtlBreakdown(90_000), "1d 1h");

  assert.deepEqual(helpers.summarizeCurrentTtl(-1), { kind: "none" });
  assert.deepEqual(helpers.summarizeCurrentTtl(-2), { kind: "gone" });
  assert.deepEqual(helpers.summarizeCurrentTtl(3_592_000), { kind: "seconds", seconds: 3592 });
});

test("getRedisToolbarState matches B2 disabled-state matrix", () => {
  const base = {
    keyGone: false,
    keyLoading: false,
    switchingDb: false,
    cmdExecuting: false,
    dbUnknown: false,
    serverVersion: "Redis 7.2.4",
  };
  const strKey = { id: "a", key: "a", type: "string", ttl: -1, size: 5, value: "hello", truncated: false };

  // Normal string
  assert.deepEqual(helpers.getRedisToolbarState({ ...base, selected: strKey }), {
    showReadOnlyPill: false,
    editDisabled: false,
    editReason: null,
    ttlDisabled: false,
    ttlReason: null,
    copyDisabled: false,
    deleteDisabled: false,
  });

  // Stream -> Read-only pill, Edit disabled, TTL enabled
  const streamKey = { ...strKey, type: "stream", value: [] };
  const streamState = helpers.getRedisToolbarState({ ...base, selected: streamKey });
  assert.equal(streamState.showReadOnlyPill, true);
  assert.equal(streamState.editDisabled, true);
  assert.equal(streamState.editReason, "unsupported_type");
  assert.equal(streamState.ttlDisabled, false);

  // Unknown/module type -> Read-only pill
  const moduleKey = { ...strKey, type: "ReJSON-RL", value: "" };
  assert.equal(helpers.getRedisToolbarState({ ...base, selected: moduleKey }).showReadOnlyPill, true);

  // Hash -> no Read-only pill, Edit disabled, TTL enabled
  const hashKey = { ...strKey, type: "hash", value: [] };
  const hashState = helpers.getRedisToolbarState({ ...base, selected: hashKey });
  assert.equal(hashState.showReadOnlyPill, false);
  assert.equal(hashState.editDisabled, true);
  assert.equal(hashState.editReason, "unsupported_type");
  assert.equal(hashState.ttlDisabled, false);

  // Binary string -> Edit disabled, TTL enabled
  const binKey = { ...strKey, binary: true };
  const binState = helpers.getRedisToolbarState({ ...base, selected: binKey });
  assert.equal(binState.editDisabled, true);
  assert.equal(binState.editReason, "binary");
  assert.equal(binState.ttlDisabled, false);

  // Oversized string (> 1 MiB) -> both Edit and TTL disabled (aligned with B1 P1-4)
  const bigKey = { ...strKey, size: helpers.MAX_EDITABLE_BYTES + 1 };
  const bigState = helpers.getRedisToolbarState({ ...base, selected: bigKey });
  assert.equal(bigState.editDisabled, true);
  assert.equal(bigState.editReason, "too_large");
  assert.equal(bigState.ttlDisabled, true);
  assert.equal(bigState.ttlReason, "too_large");

  // Exact 1 MiB string -> Edit and TTL enabled
  const exactKey = { ...strKey, size: helpers.MAX_EDITABLE_BYTES };
  const exactState = helpers.getRedisToolbarState({ ...base, selected: exactKey });
  assert.equal(exactState.editDisabled, false);
  assert.equal(exactState.ttlDisabled, false);

  // Old Redis (< 6.0.9) -> both Edit and TTL disabled
  const oldState = helpers.getRedisToolbarState({ ...base, selected: strKey, serverVersion: "Redis 6.0.8" });
  assert.equal(oldState.editDisabled, true);
  assert.equal(oldState.editReason, "server_too_old");
  assert.equal(oldState.ttlDisabled, true);
  assert.equal(oldState.ttlReason, "server_too_old");

  // switchingDb / dbUnknown / keyGone
  assert.equal(helpers.getRedisToolbarState({ ...base, selected: strKey, switchingDb: true }).editDisabled, true);
  assert.equal(helpers.getRedisToolbarState({ ...base, selected: strKey, switchingDb: true }).deleteDisabled, true);
  assert.equal(helpers.getRedisToolbarState({ ...base, selected: strKey, dbUnknown: true }).ttlDisabled, true);
  const goneState = helpers.getRedisToolbarState({ ...base, selected: null, keyGone: true });
  assert.equal(goneState.editDisabled, true);
  assert.equal(goneState.ttlDisabled, true);
  assert.equal(goneState.copyDisabled, true);
  assert.equal(goneState.deleteDisabled, true);
});

test("parseRedisEditError extracts structured conflict and falls back verbatim", () => {
  const conflict = helpers.parseRedisEditError({
    kind: "conflict",
    message: "modified",
    remote: { exists: true, keyType: "string", ttlMs: 5000, expireAtMs: 1_700_000_000_000 },
  });
  assert.equal(conflict.kind, "conflict");
  assert.equal(conflict.remote?.ttlMs, 5000);

  const acl = helpers.parseRedisEditError({ kind: "acl_denied", message: "NOPERM denied" });
  assert.deepEqual(acl, { kind: "acl_denied", message: "NOPERM denied" });

  const raw = helpers.parseRedisEditError("plain network error");
  assert.deepEqual(raw, { kind: "other", message: "plain network error" });
});

test("B2 UI i18n keys exist across all 4 locales", () => {
  const keys = [
    "Edit TTL",
    "Save changes",
    "Revert",
    "Wrap",
    "Loading full value…",
    "Existing TTL is preserved",
    "Requires Redis 6.0.9+",
    "Binary values cannot be edited",
    "Values over 1 MiB cannot be edited",
    "Values over 1 MiB cannot update TTL",
    "Key changed by another client",
    "Key was deleted by another client",
    "Reload latest",
    "Copy draft",
    "Overwrite",
    "Apply TTL",
    "Set expiration",
    "No expiration (PERSIST)",
    "Current TTL: No expiration",
    "Update TTL",
    "Remove expiration",
    "Invalid JSON syntax.",
    "CRLF line endings are preserved on save.",
    "This value uses mixed line endings (CRLF, LF, or CR) and cannot be edited safely without altering bytes.",
    "This value uses standalone CR line endings and cannot be edited safely without altering bytes.",
    "Key type changed from {from} to {to}. Review before saving.",
    "Confirm key type change",
    "Overwrite TTL",
  ];
  for (const language of ["zh-CN", "zh-TW", "ja"]) {
    updateSettings({ language });
    for (const key of keys) {
      assert.notEqual(t(key), key, `Missing ${language} translation for "${key}"`);
    }
  }
  updateSettings({ language: "en" });
});

test("Lane B 1.6.1 CSS block contains zero hardcoded color literals", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const start = css.indexOf("/* === Lane B 1.6.1 Redis Edit & Create === */");
  const end = css.indexOf("/* === End Lane B 1.6.1 Redis Edit & Create === */");
  assert.ok(start >= 0 && end > start, "Missing isolated Lane B 1.6.1 CSS markers");
  const block = css.slice(start, end);
  assert.equal(/#[\da-f]{3,8}\b/i.test(block), false, "Found hex color literal in Lane B 1.6.1 CSS");
  assert.equal(/\brgba?\s*\(/i.test(block), false, "Found rgb()/rgba() literal in Lane B 1.6.1 CSS");
  assert.equal(/\bhsla?\s*\(/i.test(block), false, "Found hsl()/hsla() literal in Lane B 1.6.1 CSS");
});
