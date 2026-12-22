import type {
  KeyValue,
  RedisConflictRemoteSummary,
  RedisCreateKeyType,
  RedisCreateValue,
  RedisEditError,
  RedisEditErrorKind,
  RedisEditValue,
  RedisHashEntry,
  RedisZsetEntry,
} from "./api";
import { tryFormatJson } from "./tableViewHelpers";

/** Maximum editable string size in bytes (1 MiB), matching Rust backend. */
export const MAX_EDITABLE_BYTES = 1_048_576;

/** Maximum number of entries/items/members when creating a collection key, matching Rust backend. */
export const MAX_CREATE_ITEMS = 10_000;

/** Fixed per-entry overhead charged against `MAX_EDITABLE_BYTES`, matching Rust backend. */
export const ENTRY_OVERHEAD_BYTES = 16;

/** Fixed score byte overhead charged per sorted-set entry, matching Rust backend. */
export const SCORE_OVERHEAD_BYTES = 8;

/** Maximum length in characters/bytes of a trimmed raw sorted-set score string, matching Rust backend. */
export const MAX_ZSET_SCORE_STR_LEN = 64;

/** Upper bound for TTL in milliseconds (2^53 - 1), matching Rust backend. */
export const MAX_TTL_MS = 9_007_199_254_740_991;

/** Upper bound for TTL in whole seconds. */
export const MAX_TTL_SECONDS = Math.floor(MAX_TTL_MS / 1000);

export const REDIS_TTL_PRESETS = [
  { label: "60s", seconds: 60 },
  { label: "10m", seconds: 600 },
  { label: "1h", seconds: 3600 },
  { label: "24h", seconds: 86_400 },
  { label: "7d", seconds: 604_800 },
] as const;

export const REDIS_CREATE_TTL_PRESETS = [
  { label: "60s", seconds: 60 },
  { label: "1h", seconds: 3600 },
  { label: "24h", seconds: 86_400 },
  { label: "7d", seconds: 604_800 },
] as const;

export const REDIS_CREATE_KEY_TYPES: readonly RedisCreateKeyType[] = [
  "string",
  "hash",
  "set",
  "zset",
  "list",
];

export const REDIS_EDITABLE_COMPOUND_TYPES = new Set(["hash", "set", "zset", "list"]);

export interface ParsedRedisVersion {
  major: number;
  minor: number;
  patch: number;
}

const MIN_REDIS_VERSION: ParsedRedisVersion = { major: 6, minor: 0, patch: 9 };

const KNOWN_ERROR_KINDS = new Set<RedisEditErrorKind>([
  "conflict",
  "not_found",
  "already_exists",
  "confirmation_required",
  "db_mismatch",
  "too_large",
  "binary",
  "unsupported",
  "server_too_old",
  "acl_denied",
  "readonly",
  "moved",
  "invalid_input",
  "other",
]);

const textEncoder = new TextEncoder();
const textDecoderStrict = new TextDecoder("utf-8", { fatal: true });

/** Parse `"Redis 7.2.4"`, `"7.2.4"`, `"Redis 7.2"`, or `"7.2"` strictly. */
export function parseRedisServerVersion(raw: string): ParsedRedisVersion | null {
  const trimmed = raw.trim().replace(/^Redis\s+/i, "");
  if (!trimmed) return null;
  const parts = trimmed.split(".");
  if (parts.length !== 2 && parts.length !== 3) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isSafeInteger(n) || n < 0) return null;
    nums.push(n);
  }
  return { major: nums[0], minor: nums[1], patch: nums[2] ?? 0 };
}

/** True when `serverVersion` parses and is `>= 6.0.9`. */
export function isRedisEditServerSupported(raw: string): boolean {
  const v = parseRedisServerVersion(raw);
  if (!v) return false;
  if (v.major !== MIN_REDIS_VERSION.major) return v.major > MIN_REDIS_VERSION.major;
  if (v.minor !== MIN_REDIS_VERSION.minor) return v.minor > MIN_REDIS_VERSION.minor;
  return v.patch >= MIN_REDIS_VERSION.patch;
}

/** True for stream and unknown/module types that show a Read-only badge. */
export function isRedisReadOnlyType(keyType: string): boolean {
  return keyType !== "string" && !REDIS_EDITABLE_COMPOUND_TYPES.has(keyType);
}

/** Exact UTF-8 byte length using `TextEncoder`. */
export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).length;
}

/**
 * Token-level lossless JSON formatter with 2-space indentation.
 * Preserves integers > 2^53, huge exponents, trailing zeros, string escapes,
 * key order, AND duplicate object keys verbatim without `JSON.parse`/`JSON.stringify`.
 */
export function formatJsonText(text: string): { ok: true; text: string } | { ok: false; error: string } {
  const res = tryFormatJson(text, { allowDuplicateKeys: true });
  if (res.ok) return { ok: true, text: res.formatted };
  return { ok: false, error: res.reason };
}

export type LineEndingStyle = "lf" | "crlf" | "mixed" | "cr";

/**
 * Classify line endings in a Redis string snapshot so `<textarea>` editing never
 * silently rewrites `\r\n`, bare `\r`, or mixed endings.
 */
export function detectLineEndingStyle(text: string): LineEndingStyle {
  let hasCrlf = false;
  let hasBareLf = false;
  let hasBareCr = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 0x0d) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 0x0a) {
        hasCrlf = true;
        i++;
      } else {
        hasBareCr = true;
      }
    } else if (ch === 0x0a) {
      hasBareLf = true;
    }
  }

  if (!hasCrlf && !hasBareCr) return "lf";
  if (hasCrlf && !hasBareLf && !hasBareCr) return "crlf";
  if (!hasCrlf && !hasBareLf && hasBareCr) return "cr";
  return "mixed";
}

export function isSafeLineEndingStyle(style: LineEndingStyle): style is "lf" | "crlf" {
  return style === "lf" || style === "crlf";
}

/** Normalize CRLF to LF for HTML `<textarea>` display. */
export function normalizeForTextarea(text: string, style: "lf" | "crlf"): string {
  return style === "crlf" ? text.replace(/\r\n/g, "\n") : text;
}

/** Restore exact line endings from a `<textarea>` value (avoids doubling `\r`). */
export function restoreLineEndings(textareaValue: string, style: "lf" | "crlf"): string {
  return style === "crlf" ? textareaValue.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n") : textareaValue;
}

export type TtlParseErrorReason = "empty" | "not_integer" | "not_positive" | "too_large";

export type TtlParseResult =
  | { ok: true; seconds: number; ttlMs: number }
  | { ok: false; reason: TtlParseErrorReason };

/** Parse a user-entered TTL in whole seconds with strict bounds checking. */
export function parseTtlSeconds(raw: string): TtlParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  if (!/^-?\d+$/.test(trimmed)) return { ok: false, reason: "not_integer" };
  const big = BigInt(trimmed);
  if (big <= 0n) return { ok: false, reason: "not_positive" };
  if (big > BigInt(MAX_TTL_SECONDS)) return { ok: false, reason: "too_large" };
  const seconds = Number(big);
  return { ok: true, seconds, ttlMs: seconds * 1000 };
}

/** Human-readable breakdown for a positive TTL in seconds, e.g. `"1h 0m"` or `"1m 30s"`. */
export function formatTtlBreakdown(seconds: number): string {
  const s = Math.max(0, Math.trunc(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) {
    return `${Math.floor(s / 60)}m ${s % 60}s`;
  }
  if (s < 86_400) {
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  }
  return `${Math.floor(s / 86_400)}d ${Math.floor((s % 86_400) / 3600)}h`;
}

/** Structured summary for the current TTL status line inside the TTL modal. */
export function summarizeCurrentTtl(ttlMs: number): { kind: "none" | "gone" | "seconds"; seconds?: number } {
  if (ttlMs === -1) return { kind: "none" };
  if (ttlMs === -2) return { kind: "gone" };
  return { kind: "seconds", seconds: Math.max(0, Math.round(ttlMs / 1000)) };
}

/** Parse a rejected Tauri IPC value into a typed `RedisEditError`. */
export function parseRedisEditError(err: unknown): RedisEditError {
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const kind = rec.kind;
    const message = rec.message;
    if (typeof kind === "string" && KNOWN_ERROR_KINDS.has(kind as RedisEditErrorKind) && typeof message === "string") {
      if (kind === "conflict") {
        const remote = parseConflictRemote(rec.remote);
        return remote ? { kind: "conflict", message, remote } : { kind: "conflict", message };
      }
      return { kind: kind as Exclude<RedisEditErrorKind, "conflict">, message };
    }
  }
  const fallback =
    typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : JSON.stringify(err) ?? String(err);
  return { kind: "other", message: fallback };
}

function parseConflictRemote(raw: unknown): RedisConflictRemoteSummary | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.exists !== "boolean" || typeof r.keyType !== "string" || typeof r.ttlMs !== "number") {
    return undefined;
  }
  const expireAtMs = typeof r.expireAtMs === "number" ? r.expireAtMs : null;
  return {
    exists: r.exists,
    keyType: r.keyType,
    ttlMs: r.ttlMs,
    expireAtMs,
  };
}

export type EditDisableReason =
  | "gone"
  | "busy"
  | "server_too_old"
  | "unsupported_type"
  | "binary"
  | "too_large";

export type TtlDisableReason = "gone" | "busy" | "server_too_old" | "too_large";

export interface RedisToolbarState {
  showReadOnlyPill: boolean;
  editDisabled: boolean;
  editReason: EditDisableReason | null;
  ttlDisabled: boolean;
  ttlReason: TtlDisableReason | null;
  copyDisabled: boolean;
  deleteDisabled: boolean;
}

export interface RedisToolbarParams {
  selected: KeyValue | null;
  keyGone: boolean;
  keyLoading: boolean;
  switchingDb: boolean;
  cmdExecuting: boolean;
  dbUnknown: boolean;
  serverVersion: string;
}

/**
 * Compute exact enabled/disabled state and reasons for the Redis key toolbar.
 * Mirrors B1 backend constraints (Redis >= 6.0.9, string <= 1 MiB, UTF-8 only).
 */
export function getRedisToolbarState(params: RedisToolbarParams): RedisToolbarState {
  const { selected, keyGone, keyLoading, switchingDb, cmdExecuting, dbUnknown, serverVersion } = params;
  const busy = keyLoading || switchingDb || cmdExecuting || dbUnknown;

  if (keyGone || !selected) {
    return {
      showReadOnlyPill: false,
      editDisabled: true,
      editReason: keyGone ? "gone" : "busy",
      ttlDisabled: true,
      ttlReason: keyGone ? "gone" : "busy",
      copyDisabled: true,
      deleteDisabled: true,
    };
  }

  const showReadOnlyPill = isRedisReadOnlyType(selected.type);
  const serverSupported = isRedisEditServerSupported(serverVersion);
  const isCompoundEditable = REDIS_EDITABLE_COMPOUND_TYPES.has(selected.type);
  const isTooLarge =
    selected.type === "string"
      ? selected.size > MAX_EDITABLE_BYTES
      : isCompoundEditable
        ? selected.size > MAX_CREATE_ITEMS
        : false;
  const isBinary = selected.type === "string" && selected.binary === true;

  let editReason: EditDisableReason | null = null;
  if (busy) editReason = "busy";
  else if (!serverSupported) editReason = "server_too_old";
  else if (selected.type !== "string" && !isCompoundEditable) editReason = "unsupported_type";
  else if (isBinary) editReason = "binary";
  else if (isTooLarge) editReason = "too_large";

  let ttlReason: TtlDisableReason | null = null;
  if (busy) ttlReason = "busy";
  else if (!serverSupported) ttlReason = "server_too_old";
  else if (isTooLarge) ttlReason = "too_large";

  return {
    showReadOnlyPill,
    editDisabled: editReason !== null,
    editReason,
    ttlDisabled: ttlReason !== null,
    ttlReason,
    copyDisabled: false,
    deleteDisabled: busy,
  };
}

function decodeBase64Bytes(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Return true when a Redis key's display string cannot losslessly represent its raw bytes
 * (contains U+FFFD replacement char, or decoded `keyId` bytes do not round-trip to `keyName`).
 */
export function isLossyRedisKey(keyName: string, keyId?: string): boolean {
  if (keyName.includes("\uFFFD")) return true;
  if (!keyId) return false;
  const bytes = decodeBase64Bytes(keyId);
  if (!bytes) return true;
  try {
    return textDecoderStrict.decode(bytes) !== keyName;
  } catch {
    return true;
  }
}

/** Build the confirmation target string: `connection · dbN · key` (with exact hex bytes for lossy/binary keys when `includeHexForLossy` is true). */
export function formatWriteTarget(
  connectionName: string | undefined,
  db: number,
  keyName: string,
  keyId?: string,
  includeHexForLossy = true,
): string {
  const name = connectionName?.trim() || "Redis";
  if (includeHexForLossy && keyId && isLossyRedisKey(keyName, keyId)) {
    const bytes = decodeBase64Bytes(keyId);
    const exactId = bytes ? `0x${bytesToHex(bytes)}` : `b64:${keyId}`;
    return `${name} · db${db} · ${keyName} [${exactId}]`;
  }
  return `${name} · db${db} · ${keyName}`;
}

/** Standard base64 encoding of a UTF-8 string, matching Rust `STANDARD.encode(s.as_bytes())`. */
export function encodeUtf8Base64(text: string): string {
  const bytes = textEncoder.encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export type CreateKeyDisableReason = "busy" | "server_too_old";

export interface RedisCreateKeyButtonState {
  disabled: boolean;
  reason: CreateKeyDisableReason | null;
}

/** Compute enabled/disabled state for both top sidebar and empty-DB `+ New key` buttons. */
export function getRedisCreateKeyState(params: {
  serverVersion: string;
  switchingDb: boolean;
  dbUnknown: boolean;
  keyLoading: boolean;
  cmdExecuting: boolean;
  scanLoading?: boolean;
}): RedisCreateKeyButtonState {
  const { serverVersion, switchingDb, dbUnknown, keyLoading, cmdExecuting, scanLoading = false } = params;
  if (switchingDb || dbUnknown || keyLoading || cmdExecuting || scanLoading) {
    return { disabled: true, reason: "busy" };
  }
  if (!isRedisEditServerSupported(serverVersion)) {
    return { disabled: true, reason: "server_too_old" };
  }
  return { disabled: false, reason: null };
}

export type SafeLineEndingStyle = "lf" | "crlf";

export interface RedisHashDraftRow {
  id: string;
  field: string;
  value: string;
  fieldLineEnding?: SafeLineEndingStyle;
  valueLineEnding?: SafeLineEndingStyle;
}

export interface RedisListDraftRow {
  id: string;
  value: string;
  valueLineEnding?: SafeLineEndingStyle;
}

export interface RedisSetDraftRow {
  id: string;
  member: string;
  memberLineEnding?: SafeLineEndingStyle;
}

export interface RedisZsetDraftRow {
  id: string;
  member: string;
  score: string;
  memberLineEnding?: SafeLineEndingStyle;
}

export function isMultilineCell(text: string): boolean {
  return text.includes("\n") || text.includes("\r");
}

export type CollectionLineEndingInspection =
  | { safe: true; hasCrlf: boolean }
  | { safe: false; style: "cr" | "mixed" };

export type RedisCollectionEditValue = Exclude<RedisEditValue, { kind: "string" }>;

/**
 * Inspect every string in a loaded Redis collection snapshot so `<textarea>`
 * editing never silently alters standalone CR or mixed line endings.
 */
export function inspectCollectionLineEndings(value: RedisEditValue): CollectionLineEndingInspection {
  let hasCrlf = false;
  let sawCr = false;
  const check = (text: string): "mixed" | null => {
    const style = detectLineEndingStyle(text);
    if (style === "mixed") return "mixed";
    if (style === "cr") sawCr = true;
    else if (style === "crlf") hasCrlf = true;
    return null;
  };
  switch (value.kind) {
    case "string":
      if (check(value.text) === "mixed") return { safe: false, style: "mixed" };
      break;
    case "hash":
      for (const entry of value.entries) {
        if (check(entry.field) === "mixed" || check(entry.value) === "mixed") {
          return { safe: false, style: "mixed" };
        }
      }
      break;
    case "set":
      for (const member of value.members) {
        if (check(member) === "mixed") return { safe: false, style: "mixed" };
      }
      break;
    case "zset":
      for (const entry of value.entries) {
        if (check(entry.member) === "mixed") return { safe: false, style: "mixed" };
      }
      break;
    case "list":
      for (const item of value.items) {
        if (check(item) === "mixed") return { safe: false, style: "mixed" };
      }
      break;
  }
  if (sawCr && hasCrlf) return { safe: false, style: "mixed" };
  if (sawCr) return { safe: false, style: "cr" };
  return { safe: true, hasCrlf };
}

function isZeroDecimalMantissa(trimmed: string): boolean {
  const base = trimmed.split(/[eE]/, 1)[0];
  const mantissa = base.replace(/^[+-]/, "");
  let sawDigit = false;
  for (let i = 0; i < mantissa.length; i++) {
    const ch = mantissa[i];
    if (ch === "0") {
      sawDigit = true;
    } else if (ch !== ".") {
      return false;
    }
  }
  return sawDigit;
}

function normalizeZeroScoreStr(raw: string): string {
  const trimmed = raw.trim();
  const n = Number(trimmed);
  if (Number.isFinite(n) && n === 0 && isZeroDecimalMantissa(trimmed)) return "0";
  return trimmed;
}

function cmpCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Canonical equality matching backend token semantics:
 * - hash/set/zset: order-independent (with `-0 === 0` for zset scores)
 * - list: exact index-order comparison
 */
export function isCollectionValueEqual(a: RedisCollectionEditValue, b: RedisCollectionEditValue): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "hash": {
      const bb = b as Extract<RedisCollectionEditValue, { kind: "hash" }>;
      if (a.entries.length !== bb.entries.length) return false;
      const sa = [...a.entries].sort((x, y) => cmpCodeUnit(x.field, y.field) || cmpCodeUnit(x.value, y.value));
      const sb = [...bb.entries].sort((x, y) => cmpCodeUnit(x.field, y.field) || cmpCodeUnit(x.value, y.value));
      return sa.every((e, i) => e.field === sb[i].field && e.value === sb[i].value);
    }
    case "set": {
      const bb = b as Extract<RedisCollectionEditValue, { kind: "set" }>;
      if (a.members.length !== bb.members.length) return false;
      const sa = [...a.members].sort(cmpCodeUnit);
      const sb = [...bb.members].sort(cmpCodeUnit);
      return sa.every((m, i) => m === sb[i]);
    }
    case "zset": {
      const bb = b as Extract<RedisCollectionEditValue, { kind: "zset" }>;
      if (a.entries.length !== bb.entries.length) return false;
      const sa = a.entries
        .map((e) => {
          const score = normalizeZeroScoreStr(e.score);
          return { member: e.member, score, num: Number(score) };
        })
        .sort((x, y) => {
          if (Number.isFinite(x.num) && Number.isFinite(y.num) && x.num !== y.num) return x.num - y.num;
          return cmpCodeUnit(x.member, y.member) || cmpCodeUnit(x.score, y.score);
        });
      const sb = bb.entries
        .map((e) => {
          const score = normalizeZeroScoreStr(e.score);
          return { member: e.member, score, num: Number(score) };
        })
        .sort((x, y) => {
          if (Number.isFinite(x.num) && Number.isFinite(y.num) && x.num !== y.num) return x.num - y.num;
          return cmpCodeUnit(x.member, y.member) || cmpCodeUnit(x.score, y.score);
        });
      return sa.every((e, i) => e.member === sb[i].member && e.score === sb[i].score);
    }
    case "list": {
      const bb = b as Extract<RedisCollectionEditValue, { kind: "list" }>;
      if (a.items.length !== bb.items.length) return false;
      return a.items.every((item, i) => item === bb.items[i]);
    }
  }
}

export function serializeRedisDraft(value: RedisEditValue): string {
  if (value.kind === "string") return value.text;
  return JSON.stringify(value, null, 2);
}

export function collectionValueToDraftRows(value: RedisCollectionEditValue): {
  hash: RedisHashDraftRow[];
  list: RedisListDraftRow[];
  set: RedisSetDraftRow[];
  zset: RedisZsetDraftRow[];
} {
  const empty = {
    hash: [] as RedisHashDraftRow[],
    list: [] as RedisListDraftRow[],
    set: [] as RedisSetDraftRow[],
    zset: [] as RedisZsetDraftRow[],
  };
  switch (value.kind) {
    case "hash":
      empty.hash = value.entries.map((e) => {
        const fRaw = detectLineEndingStyle(e.field);
        const vRaw = detectLineEndingStyle(e.value);
        const fieldLineEnding: SafeLineEndingStyle = fRaw === "crlf" ? "crlf" : "lf";
        const valueLineEnding: SafeLineEndingStyle = vRaw === "crlf" ? "crlf" : "lf";
        return {
          id: nextRedisDraftRowId("h"),
          field: normalizeForTextarea(e.field, fieldLineEnding),
          value: normalizeForTextarea(e.value, valueLineEnding),
          fieldLineEnding,
          valueLineEnding,
        };
      });
      return empty;
    case "list":
      empty.list = value.items.map((item) => {
        const raw = detectLineEndingStyle(item);
        const valueLineEnding: SafeLineEndingStyle = raw === "crlf" ? "crlf" : "lf";
        return {
          id: nextRedisDraftRowId("l"),
          value: normalizeForTextarea(item, valueLineEnding),
          valueLineEnding,
        };
      });
      return empty;
    case "set":
      empty.set = value.members.map((member) => {
        const raw = detectLineEndingStyle(member);
        const memberLineEnding: SafeLineEndingStyle = raw === "crlf" ? "crlf" : "lf";
        return {
          id: nextRedisDraftRowId("s"),
          member: normalizeForTextarea(member, memberLineEnding),
          memberLineEnding,
        };
      });
      return empty;
    case "zset":
      empty.zset = value.entries.map((e) => {
        const raw = detectLineEndingStyle(e.member);
        const memberLineEnding: SafeLineEndingStyle = raw === "crlf" ? "crlf" : "lf";
        return {
          id: nextRedisDraftRowId("z"),
          member: normalizeForTextarea(e.member, memberLineEnding),
          score: normalizeZeroScoreStr(String(e.score)),
          memberLineEnding,
        };
      });
      return empty;
  }
}

export interface RedisCreateDrafts {
  string: string;
  hash: RedisHashDraftRow[];
  list: RedisListDraftRow[];
  set: RedisSetDraftRow[];
  zset: RedisZsetDraftRow[];
}

let draftRowCounter = 0;
export function nextRedisDraftRowId(prefix: string): string {
  draftRowCounter += 1;
  return `${prefix}-${draftRowCounter}`;
}

export function createEmptyRedisDrafts(): RedisCreateDrafts {
  return {
    string: "",
    hash: [{ id: nextRedisDraftRowId("h"), field: "", value: "" }],
    list: [{ id: nextRedisDraftRowId("l"), value: "" }],
    set: [{ id: nextRedisDraftRowId("s"), member: "" }],
    zset: [{ id: nextRedisDraftRowId("z"), member: "", score: "0" }],
  };
}

export function isRedisCreateDraftDirty(params: {
  keyName: string;
  ttlMode: "none" | "set";
  ttlSeconds: string;
  drafts: RedisCreateDrafts;
}): boolean {
  const { keyName, ttlMode, ttlSeconds, drafts } = params;
  if (keyName.length > 0) return true;
  if (ttlMode === "set" || ttlSeconds.trim().length > 0) return true;
  if (drafts.string.length > 0) return true;
  if (drafts.hash.length !== 1 || drafts.hash[0].field.length > 0 || drafts.hash[0].value.length > 0) {
    return true;
  }
  if (drafts.list.length !== 1 || drafts.list[0].value.length > 0) return true;
  if (drafts.set.length !== 1 || drafts.set[0].member.length > 0) return true;
  if (drafts.zset.length !== 1 || drafts.zset[0].member.length > 0 || drafts.zset[0].score !== "0") {
    return true;
  }
  return false;
}

export type ZsetScoreParseResult =
  | { ok: true; score: number }
  | { ok: false; reason: "empty" | "invalid" };

export function parseZsetScore(raw: string): ZsetScoreParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  if (trimmed.length > MAX_ZSET_SCORE_STR_LEN) return { ok: false, reason: "invalid" };
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return { ok: false, reason: "invalid" };
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return { ok: false, reason: "invalid" };
  if (n === 0 && !isZeroDecimalMantissa(trimmed)) return { ok: false, reason: "invalid" };
  return { ok: true, score: n === 0 ? 0 : n };
}

/**
 * Canonical byte budget charged for a sorted-set score using ECMA-262 §6.1.6.1.20
 * shortest decimal representation (`Number.prototype.toString(10)`), matching Rust backend.
 */
export function canonicalZsetScoreBudgetBytes(score: number): number {
  return SCORE_OVERHEAD_BYTES + String(score === 0 ? 0 : score).length;
}

export type RedisCollectionFormError = "empty_collection" | "too_many_items" | "too_large" | null;

export interface RedisHashValidation {
  ok: boolean;
  totalBytes: number;
  emptyFieldIds: Set<string>;
  duplicateFieldIds: Set<string>;
  formError: RedisCollectionFormError;
  entries: RedisHashEntry[];
}

export function validateRedisHashDraft(rows: RedisHashDraftRow[]): RedisHashValidation {
  const emptyFieldIds = new Set<string>();
  const duplicateFieldIds = new Set<string>();
  const counts = new Map<string, number>();
  const entries: RedisHashEntry[] = [];
  let totalBytes = 0;

  for (const row of rows) {
    const field = restoreLineEndings(row.field, row.fieldLineEnding ?? "lf");
    const value = restoreLineEndings(row.value, row.valueLineEnding ?? "lf");
    entries.push({ field, value });
    totalBytes += ENTRY_OVERHEAD_BYTES + utf8ByteLength(field) + utf8ByteLength(value);
    if (field.length === 0) {
      emptyFieldIds.add(row.id);
    } else {
      counts.set(field, (counts.get(field) ?? 0) + 1);
    }
  }
  for (let i = 0; i < rows.length; i++) {
    const field = entries[i].field;
    if (field.length > 0 && (counts.get(field) ?? 0) > 1) {
      duplicateFieldIds.add(rows[i].id);
    }
  }

  let formError: RedisCollectionFormError = null;
  if (rows.length === 0) formError = "empty_collection";
  else if (rows.length > MAX_CREATE_ITEMS) formError = "too_many_items";
  else if (totalBytes > MAX_EDITABLE_BYTES) formError = "too_large";

  const ok = formError === null && emptyFieldIds.size === 0 && duplicateFieldIds.size === 0;
  return {
    ok,
    totalBytes,
    emptyFieldIds,
    duplicateFieldIds,
    formError,
    entries,
  };
}

export interface RedisListValidation {
  ok: boolean;
  totalBytes: number;
  formError: RedisCollectionFormError;
  items: string[];
}

export function validateRedisListDraft(rows: RedisListDraftRow[]): RedisListValidation {
  const items: string[] = [];
  let totalBytes = 0;
  for (const row of rows) {
    const value = restoreLineEndings(row.value, row.valueLineEnding ?? "lf");
    items.push(value);
    totalBytes += ENTRY_OVERHEAD_BYTES + utf8ByteLength(value);
  }
  let formError: RedisCollectionFormError = null;
  if (rows.length === 0) formError = "empty_collection";
  else if (rows.length > MAX_CREATE_ITEMS) formError = "too_many_items";
  else if (totalBytes > MAX_EDITABLE_BYTES) formError = "too_large";
  return {
    ok: formError === null,
    totalBytes,
    formError,
    items,
  };
}

export interface RedisSetValidation {
  ok: boolean;
  totalBytes: number;
  duplicateMemberIds: Set<string>;
  formError: RedisCollectionFormError;
  members: string[];
}

export function validateRedisSetDraft(rows: RedisSetDraftRow[]): RedisSetValidation {
  const duplicateMemberIds = new Set<string>();
  const counts = new Map<string, number>();
  const members: string[] = [];
  let totalBytes = 0;

  for (const row of rows) {
    const member = restoreLineEndings(row.member, row.memberLineEnding ?? "lf");
    members.push(member);
    totalBytes += ENTRY_OVERHEAD_BYTES + utf8ByteLength(member);
    counts.set(member, (counts.get(member) ?? 0) + 1);
  }
  for (let i = 0; i < rows.length; i++) {
    if ((counts.get(members[i]) ?? 0) > 1) {
      duplicateMemberIds.add(rows[i].id);
    }
  }

  let formError: RedisCollectionFormError = null;
  if (rows.length === 0) formError = "empty_collection";
  else if (rows.length > MAX_CREATE_ITEMS) formError = "too_many_items";
  else if (totalBytes > MAX_EDITABLE_BYTES) formError = "too_large";

  return {
    ok: formError === null && duplicateMemberIds.size === 0,
    totalBytes,
    duplicateMemberIds,
    formError,
    members,
  };
}

export interface RedisZsetValidation {
  ok: boolean;
  totalBytes: number;
  duplicateMemberIds: Set<string>;
  scoreErrors: Map<string, "empty" | "invalid">;
  formError: RedisCollectionFormError;
  entries: RedisZsetEntry[];
}

export function validateRedisZsetDraft(rows: RedisZsetDraftRow[]): RedisZsetValidation {
  const duplicateMemberIds = new Set<string>();
  const scoreErrors = new Map<string, "empty" | "invalid">();
  const counts = new Map<string, number>();
  const entries: RedisZsetEntry[] = [];
  let totalBytes = 0;

  for (const row of rows) {
    const member = restoreLineEndings(row.member, row.memberLineEnding ?? "lf");
    const parsed = parseZsetScore(row.score);
    const normScoreStr = parsed.ok ? normalizeZeroScoreStr(row.score) : row.score.trim();
    totalBytes +=
      ENTRY_OVERHEAD_BYTES +
      utf8ByteLength(member) +
      (parsed.ok ? canonicalZsetScoreBudgetBytes(parsed.score) : SCORE_OVERHEAD_BYTES);
    counts.set(member, (counts.get(member) ?? 0) + 1);
    if (parsed.ok) {
      entries.push({ member, score: normScoreStr });
    } else {
      scoreErrors.set(row.id, parsed.reason);
      entries.push({ member, score: normScoreStr });
    }
  }
  for (let i = 0; i < rows.length; i++) {
    if ((counts.get(entries[i].member) ?? 0) > 1) {
      duplicateMemberIds.add(rows[i].id);
    }
  }

  let formError: RedisCollectionFormError = null;
  if (rows.length === 0) formError = "empty_collection";
  else if (rows.length > MAX_CREATE_ITEMS) formError = "too_many_items";
  else if (totalBytes > MAX_EDITABLE_BYTES) formError = "too_large";

  return {
    ok: formError === null && duplicateMemberIds.size === 0 && scoreErrors.size === 0,
    totalBytes,
    duplicateMemberIds,
    scoreErrors,
    formError,
    entries,
  };
}

export interface RedisCreateKeyValidation {
  ok: boolean;
  value: RedisCreateValue;
  ttlMs: number | null;
  ttlSeconds: number | null;
  byteCount: number;
  keyError: "empty" | "too_large" | null;
  ttlError: TtlParseErrorReason | null;
  stringTooLarge: boolean;
  hashValidation: RedisHashValidation;
  listValidation: RedisListValidation;
  setValidation: RedisSetValidation;
  zsetValidation: RedisZsetValidation;
}

export function validateRedisCreateKeyDraft(params: {
  keyName: string;
  activeType: RedisCreateKeyType;
  drafts: RedisCreateDrafts;
  ttlMode: "none" | "set";
  ttlSeconds: string;
}): RedisCreateKeyValidation {
  const { keyName, activeType, drafts, ttlMode, ttlSeconds } = params;
  let keyError: RedisCreateKeyValidation["keyError"] = null;
  if (keyName.length === 0) keyError = "empty";
  else if (utf8ByteLength(keyName) > MAX_EDITABLE_BYTES) keyError = "too_large";

  let ttlError: TtlParseErrorReason | null = null;
  let ttlMs: number | null = null;
  let parsedSeconds: number | null = null;
  if (ttlMode === "set") {
    const res = parseTtlSeconds(ttlSeconds);
    if (res.ok) {
      ttlMs = res.ttlMs;
      parsedSeconds = res.seconds;
    } else {
      ttlError = res.reason;
    }
  }

  const stringBytes = utf8ByteLength(drafts.string);
  const stringTooLarge = stringBytes > MAX_EDITABLE_BYTES;
  const hashValidation = validateRedisHashDraft(drafts.hash);
  const listValidation = validateRedisListDraft(drafts.list);
  const setValidation = validateRedisSetDraft(drafts.set);
  const zsetValidation = validateRedisZsetDraft(drafts.zset);

  let value: RedisCreateValue;
  let byteCount: number;
  let valueOk: boolean;
  switch (activeType) {
    case "string":
      value = { kind: "string", text: drafts.string };
      byteCount = stringBytes;
      valueOk = !stringTooLarge;
      break;
    case "hash":
      value = { kind: "hash", entries: hashValidation.entries };
      byteCount = hashValidation.totalBytes;
      valueOk = hashValidation.ok;
      break;
    case "list":
      value = { kind: "list", items: listValidation.items };
      byteCount = listValidation.totalBytes;
      valueOk = listValidation.ok;
      break;
    case "set":
      value = { kind: "set", members: setValidation.members };
      byteCount = setValidation.totalBytes;
      valueOk = setValidation.ok;
      break;
    case "zset":
      value = { kind: "zset", entries: zsetValidation.entries };
      byteCount = zsetValidation.totalBytes;
      valueOk = zsetValidation.ok;
      break;
  }

  return {
    ok: keyError === null && ttlError === null && valueOk,
    value,
    ttlMs,
    ttlSeconds: parsedSeconds,
    byteCount,
    keyError,
    ttlError,
    stringTooLarge,
    hashValidation,
    listValidation,
    setValidation,
    zsetValidation,
  };
}
