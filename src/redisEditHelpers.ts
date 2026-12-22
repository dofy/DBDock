import type {
  KeyValue,
  RedisConflictRemoteSummary,
  RedisCreateKeyType,
  RedisCreateValue,
  RedisEditError,
  RedisEditErrorKind,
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
  const isTooLarge = selected.type === "string" && selected.size > MAX_EDITABLE_BYTES;
  const isBinary = selected.type === "string" && selected.binary === true;

  let editReason: EditDisableReason | null = null;
  if (busy) editReason = "busy";
  else if (!serverSupported) editReason = "server_too_old";
  else if (selected.type !== "string") editReason = "unsupported_type";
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

export interface RedisHashDraftRow {
  id: string;
  field: string;
  value: string;
}

export interface RedisListDraftRow {
  id: string;
  value: string;
}

export interface RedisSetDraftRow {
  id: string;
  member: string;
}

export interface RedisZsetDraftRow {
  id: string;
  member: string;
  score: string;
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
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return { ok: false, reason: "invalid" };
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return { ok: false, reason: "invalid" };
  return { ok: true, score: n };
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
  let totalBytes = 0;

  for (const row of rows) {
    totalBytes += ENTRY_OVERHEAD_BYTES + utf8ByteLength(row.field) + utf8ByteLength(row.value);
    if (row.field.length === 0) {
      emptyFieldIds.add(row.id);
    } else {
      counts.set(row.field, (counts.get(row.field) ?? 0) + 1);
    }
  }
  for (const row of rows) {
    if (row.field.length > 0 && (counts.get(row.field) ?? 0) > 1) {
      duplicateFieldIds.add(row.id);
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
    entries: rows.map(({ field, value }) => ({ field, value })),
  };
}

export interface RedisListValidation {
  ok: boolean;
  totalBytes: number;
  formError: RedisCollectionFormError;
  items: string[];
}

export function validateRedisListDraft(rows: RedisListDraftRow[]): RedisListValidation {
  let totalBytes = 0;
  for (const row of rows) {
    totalBytes += ENTRY_OVERHEAD_BYTES + utf8ByteLength(row.value);
  }
  let formError: RedisCollectionFormError = null;
  if (rows.length === 0) formError = "empty_collection";
  else if (rows.length > MAX_CREATE_ITEMS) formError = "too_many_items";
  else if (totalBytes > MAX_EDITABLE_BYTES) formError = "too_large";
  return {
    ok: formError === null,
    totalBytes,
    formError,
    items: rows.map((r) => r.value),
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
  let totalBytes = 0;

  for (const row of rows) {
    totalBytes += ENTRY_OVERHEAD_BYTES + utf8ByteLength(row.member);
    counts.set(row.member, (counts.get(row.member) ?? 0) + 1);
  }
  for (const row of rows) {
    if ((counts.get(row.member) ?? 0) > 1) {
      duplicateMemberIds.add(row.id);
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
    members: rows.map((r) => r.member),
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
    totalBytes += ENTRY_OVERHEAD_BYTES + SCORE_OVERHEAD_BYTES + utf8ByteLength(row.member);
    counts.set(row.member, (counts.get(row.member) ?? 0) + 1);
    const parsed = parseZsetScore(row.score);
    if (parsed.ok) {
      entries.push({ member: row.member, score: parsed.score });
    } else {
      scoreErrors.set(row.id, parsed.reason);
      entries.push({ member: row.member, score: NaN });
    }
  }
  for (const row of rows) {
    if ((counts.get(row.member) ?? 0) > 1) {
      duplicateMemberIds.add(row.id);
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
