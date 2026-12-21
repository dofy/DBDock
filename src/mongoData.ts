import type { Doc } from "./api";
import { tryFormatJson } from "./tableViewHelpers";
import {
  buildVariableOffsets,
  computeVariableVirtualWindow,
  computeVariableVisibleRange,
  computeVirtualWindow,
  computeVisibleRange,
  type VirtualWindow,
  type VisibleRange,
} from "./virtualWindow";

export {
  buildVariableOffsets,
  computeVariableVirtualWindow,
  computeVariableVisibleRange,
  computeVirtualWindow,
  computeVisibleRange,
  type VirtualWindow,
  type VisibleRange,
};

export const MONGO_TABLE_ROW_HEIGHT = 28;
export const MONGO_TREE_ROW_HEIGHT = 24;
export const MONGO_JSON_CARD_ESTIMATE = 180;
export const MONGO_JSON_CARD_GAP = 6;

export type JsonPathSegment = string | number;

/**
 * Encode a JSON tree path unambiguously from typed segments (`number` for doc
 * or array index, `string` for object property key). Eliminates collisions
 * between nested `{ a: { b: 1 } }` and literal `{ "a.b": 2 }` or `"0"` vs `[0]`.
 */
export function encodeJsonTreePath(segments: readonly JsonPathSegment[]): string {
  return JSON.stringify(segments);
}

/**
 * Check whether an object is a MongoDB numeric Extended JSON wrapper
 * (`$numberInt`, `$numberLong`, `$numberDouble`, `$numberDecimal`).
 */
export function isExtendedJsonNumeric(v: unknown): boolean {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const keys = Object.keys(v as Record<string, unknown>);
  if (keys.length !== 1) return false;
  const k = keys[0];
  return (k === "$numberInt" || k === "$numberLong" || k === "$numberDouble" || k === "$numberDecimal")
    && typeof (v as Record<string, unknown>)[k] === "string";
}

/**
 * Check whether an object is a MongoDB relaxed Extended JSON scalar wrapper
 * (e.g. ObjectId, Date, Decimal128, Long, Regex, Binary, UUID, Timestamp).
 */
export function isExtendedJsonScalar(v: unknown): boolean {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 1) {
    const k = keys[0];
    const value = o[k];
    if (k === "$oid" || k === "$uuid") return typeof value === "string";
    if (k === "$date" && (typeof value === "string" || Number.isSafeInteger(value))) return true;
    if (k !== "$date" && k !== "$timestamp" && k !== "$binary" && k !== "$regularExpression") {
      return isExtendedJsonNumeric(o);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const body = value as Record<string, unknown>;
    const count = Object.keys(body).length;
    if (k === "$date") return count === 1 && typeof body.$numberLong === "string";
    if (count !== 2) return false;
    if (k === "$binary") return typeof body.base64 === "string" && typeof body.subType === "string";
    if (k === "$regularExpression") return typeof body.pattern === "string" && typeof body.options === "string";
    return k === "$timestamp" && [body.t, body.i].every(
      (n) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 0xffffffff,
    );
  }
  if (keys.length === 2) {
    return (
      (typeof o.$regex === "string" && !o.$regex.includes("\0")
        && typeof o.$options === "string" && /^[ilmsux]*$/.test(o.$options)) ||
      (typeof o.$binary === "string" && typeof o.$type === "string")
    );
  }
  return false;
}

/** Format Extended JSON scalar wrappers compactly without serializing large subtrees. */
export function formatExtendedJsonScalar(o: Record<string, unknown>): string | null {
  if (!isExtendedJsonScalar(o)) return null;
  if (typeof o.$oid === "string") return `ObjectId("${o.$oid}")`;
  if (o.$date !== undefined) {
    if (typeof o.$date === "string") return o.$date;
    if (typeof o.$date === "object" && o.$date !== null && "$numberLong" in (o.$date as Record<string, unknown>)) {
      return `Date(${String((o.$date as Record<string, unknown>).$numberLong)})`;
    }
    return JSON.stringify(o.$date);
  }
  if (o.$numberDecimal !== undefined) return String(o.$numberDecimal);
  if (o.$numberLong !== undefined) return String(o.$numberLong);
  if (o.$numberInt !== undefined) return String(o.$numberInt);
  if (o.$numberDouble !== undefined) return String(o.$numberDouble);
  if (typeof o.$uuid === "string") return `UUID("${o.$uuid}")`;
  if (typeof o.$regex === "string") return `/${o.$regex}/${typeof o.$options === "string" ? o.$options : ""}`;
  return null;
}

/**
 * Bounded preview serializer that avoids full-document JSON.stringify during
 * table rendering on large collections (e.g. limit=1000).
 */
function previewBounded(v: unknown, budget: number, depth = 0): string {
  if (budget <= 0) return "…";
  if (v === null) return "null";
  if (v === undefined) return "";
  if (typeof v === "string") {
    const escaped = JSON.stringify(v.length > budget ? v.slice(0, budget) : v);
    return v.length > budget ? `${escaped.slice(0, Math.max(2, budget))}…"` : escaped;
  }
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (typeof v !== "object") return String(v);

  const formatted = formatExtendedJsonScalar(v as Record<string, unknown>);
  if (formatted !== null) return formatted.slice(0, budget);

  if (Array.isArray(v)) {
    if (v.length === 0) return "[]";
    if (depth >= 2) return `[${v.length}]`;
    let out = "[";
    for (let i = 0; i < v.length; i++) {
      if (i > 0) out += ", ";
      if (out.length >= budget) {
        out += "…";
        break;
      }
      out += previewBounded(v[i], budget - out.length, depth + 1);
      if (out.length >= budget && i < v.length - 1) {
        out += ", …";
        break;
      }
    }
    return `${out}]`;
  }

  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length === 0) return "{}";
  if (depth >= 2) return `{${entries.length}}`;
  let out = "{";
  for (let i = 0; i < entries.length; i++) {
    const [k, val] = entries[i];
    if (i > 0) out += ", ";
    if (out.length >= budget) {
      out += "…";
      break;
    }
    out += `${k}: ${previewBounded(val, budget - out.length - k.length - 2, depth + 1)}`;
    if (out.length >= budget && i < entries.length - 1) {
      out += ", …";
      break;
    }
  }
  return `${out}}`;
}

/** Compact display of one Extended JSON value in a table cell. */
export function cellText(v: unknown, maxLen = 160): string {
  if (v === null) return "null";
  if (v === undefined) return "";
  if (typeof v === "string") return v.length > maxLen ? `${v.slice(0, maxLen)}…` : v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    const scalar = formatExtendedJsonScalar(o);
    if (scalar !== null) return scalar.length > maxLen ? `${scalar.slice(0, maxLen)}…` : scalar;
    if (Array.isArray(v)) {
      const prefix = `[${v.length}] `;
      const rest = previewBounded(v, Math.max(16, maxLen - prefix.length));
      const full = `${prefix}${rest}`;
      return full.length > maxLen ? `${full.slice(0, maxLen)}…` : full;
    }
    const text = previewBounded(v, maxLen);
    return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
  }
  return String(v);
}

/** Union of top-level keys, `_id` first, in first-seen order. */
export function columnsOf(docs: Doc[]): string[] {
  const seen = new Set<string>(["_id"]);
  for (const d of docs) {
    for (const k of Object.keys(d)) seen.add(k);
  }
  return [...seen].filter((k) => k !== "_id" || docs.some((d) => "_id" in d));
}

export type JsonNodeKind = "object" | "array" | "string" | "number" | "boolean" | "null" | "bson" | "undefined";

export interface JsonTreeRow {
  path: string;
  parentPath: string | null;
  docIndex: number;
  depth: number;
  keyLabel: string;
  kind: JsonNodeKind;
  expandable: boolean;
  expanded: boolean;
  summary: string;
  childCount: number;
}

export function jsonNodeKind(v: unknown): JsonNodeKind {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (typeof v === "string") return "string";
  if (typeof v === "number") return "number";
  if (typeof v === "boolean") return "boolean";
  if (Array.isArray(v)) return "array";
  if (typeof v === "object") {
    return isExtendedJsonScalar(v) ? "bson" : "object";
  }
  return "string";
}

export function isNodeExpanded(
  path: string,
  depth: number,
  overrides: ReadonlyMap<string, boolean>,
  defaultExpandDepth = 1,
): boolean {
  const override = overrides.get(path);
  if (override !== undefined) return override;
  return depth < defaultExpandDepth;
}

function nodeSummary(v: unknown, kind: JsonNodeKind): { summary: string; childCount: number } {
  switch (kind) {
    case "null":
      return { summary: "null", childCount: 0 };
    case "undefined":
      return { summary: "undefined", childCount: 0 };
    case "boolean":
    case "number":
      return { summary: String(v), childCount: 0 };
    case "string": {
      const s = v as string;
      const truncated = s.length > 140 ? `${s.slice(0, 140)}…` : s;
      return { summary: JSON.stringify(truncated), childCount: 0 };
    }
    case "bson": {
      const formatted = formatExtendedJsonScalar(v as Record<string, unknown>);
      return { summary: formatted ?? JSON.stringify(v), childCount: 0 };
    }
    case "array": {
      const arr = v as unknown[];
      return { summary: `[${arr.length}]`, childCount: arr.length };
    }
    case "object": {
      const keys = Object.keys(v as Record<string, unknown>);
      return { summary: `{${keys.length}}`, childCount: keys.length };
    }
  }
}

/**
 * Flatten MongoDB documents into visible tree rows, expanding ONLY nodes whose
 * depth is below `defaultExpandDepth` (default 1: document root expanded to show
 * top-level fields, nested containers collapsed) or explicitly toggled in `overrides`.
 * Uses unambiguous JSON-encoded segment arrays as node paths.
 */
export function flattenJsonTree(
  docs: Doc[],
  overrides: ReadonlyMap<string, boolean>,
  defaultExpandDepth = 1,
  docOffset = 0,
): JsonTreeRow[] {
  const rows: JsonTreeRow[] = [];

  const pushNode = (
    value: unknown,
    segments: JsonPathSegment[],
    parentPath: string | null,
    docIndex: number,
    depth: number,
    keyLabel: string,
    summaryOverride?: string,
  ) => {
    const path = encodeJsonTreePath(segments);
    const kind = jsonNodeKind(value);
    const { summary, childCount } = nodeSummary(value, kind);
    const expandable = (kind === "object" || kind === "array") && childCount > 0;
    const expanded = expandable && isNodeExpanded(path, depth, overrides, defaultExpandDepth);

    rows.push({
      path,
      parentPath,
      docIndex,
      depth,
      keyLabel,
      kind,
      expandable,
      expanded,
      summary: summaryOverride ?? summary,
      childCount,
    });

    if (!expanded) return;

    if (kind === "array") {
      const arr = value as unknown[];
      for (let i = 0; i < arr.length; i++) {
        pushNode(arr[i], [...segments, i], path, docIndex, depth + 1, `[${i}]`);
      }
    } else if (kind === "object") {
      const obj = value as Record<string, unknown>;
      for (const k of Object.keys(obj)) {
        pushNode(obj[k], [...segments, k], path, docIndex, depth + 1, k);
      }
    }
  };

  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i];
    const keyCount = Object.keys(doc).length;
    const idSummary = "_id" in doc ? `${cellText(doc._id, 48)} · {${keyCount}}` : `{${keyCount}}`;
    pushNode(doc, [i], null, i, 0, `#${docOffset + i + 1}`, idSummary);
  }

  return rows;
}

export type MongoInputErrorKind = "not-object" | "unclosed-string" | "unbalanced-brackets" | "unclosed-comment";

/**
 * Lightweight JSON5-compatible object validator for MongoDB filter / sort /
 * projection inputs. Accepts everything the Rust `json5` + shell-helper parser
 * accepts (single/multi-line comments, unquoted keys, single quotes, trailing
 * commas, ObjectId/ISODate helpers) while flagging obvious structural mistakes.
 */
export function validateMongoObjectInput(raw: string): MongoInputErrorKind | null {
  const stack: string[] = [];
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;
  let sawRootOpen = false;
  let closedRoot = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inLineComment) {
      if (ch === "\n" || ch === "\r") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }

    // Outside strings: skip whitespace and JSON5 comments.
    if (/\s/.test(ch)) continue;
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    if (!sawRootOpen) {
      if (ch !== "{") return "not-object";
      sawRootOpen = true;
      stack.push("{");
      continue;
    }

    if (closedRoot) {
      // Non-whitespace, non-comment token after the closing root brace.
      return "not-object";
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "{" || ch === "[" || ch === "(") {
      stack.push(ch);
    } else if (ch === "}" || ch === "]" || ch === ")") {
      const open = stack.pop();
      if (
        (ch === "}" && open !== "{") ||
        (ch === "]" && open !== "[") ||
        (ch === ")" && open !== "(")
      ) {
        return "unbalanced-brackets";
      }
      if (stack.length === 0) closedRoot = true;
    }
  }

  if (inBlockComment) return "unclosed-comment";
  if (quote) return "unclosed-string";
  if (!sawRootOpen) return null; // empty or comments-only
  if (stack.length !== 0) return "unbalanced-brackets";
  return null;
}

/**
 * Normalize a MongoDB filter / sort / projection string before sending to the
 * Rust JSON5 parser: inputs containing only whitespace and/or JSON5 comments
 * become `""` (empty filter) instead of failing JSON5 parsing on the backend.
 */
export function normalizeMongoObjectInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const next = trimmed[i + 1];
    if (inLineComment) {
      if (ch === "\n" || ch === "\r") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (/\s/.test(ch)) continue;
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    // Found a real non-comment token — return original trimmed string verbatim.
    return trimmed;
  }
  return "";
}

export type MongoDocumentFormatResult =
  | { ok: true; formatted: string }
  | { ok: false; kind: "not-object" | "syntax" | "duplicate-key" | "precision"; detail?: string };

const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;

type CanonicalDecimal =
  | { zero: true; neg: boolean }
  | { zero: false; neg: boolean; sig: string; q: bigint };

function parseUnboundedCanonicalDecimal(raw: string): CanonicalDecimal | null {
  const m = /^([+-]?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(raw);
  if (!m) return null;
  const neg = m[1] === "-";
  const intPart = m[2];
  const fracPart = m[3] ?? "";
  const expStr = m[4];

  const allDigits = intPart + fracPart;
  const firstNonZero = allDigits.search(/[1-9]/);
  if (firstNonZero === -1) {
    return { zero: true, neg };
  }

  const trimmedLeading = allDigits.slice(firstNonZero);
  const sig = trimmedLeading.replace(/0+$/, "");
  const trailingZeros = trimmedLeading.length - sig.length;
  const exp = expStr !== undefined ? BigInt(expStr) : 0n;
  const q = exp - BigInt(fracPart.length) + BigInt(trailingZeros);
  return { zero: false, neg, sig, q };
}

/**
 * Determine whether a valid RFC 8259 bare JSON number token can be stored
 * losslessly in MongoDB BSON as Int32, Int64, or IEEE-754 Double without
 * silently coercing to Decimal128 or losing precision/range:
 * - Bare integers: `-0` (Int32(0)) or signed 64-bit integer (`i64::MIN..=i64::MAX`).
 *   Out-of-range bare integers must be wrapped explicitly in `{"$numberDecimal": "..."}`.
 * - Bare fractional/scientific numbers: canonical zero (`±0.0`), or finite non-zero `f64`
 *   whose shortest round-trip decimal representation matches the input's exact canonical
 *   decimal value (e.g. `1.2300e+40`, `1e30`, `1.25e-7`, `0.000001`, `0.10`, `5e-324`).
 *   Higher-precision decimals or out-of-range exponents (`1e400`, `1e-400`, etc.) must be
 *   wrapped explicitly in `{"$numberDecimal": "..."}`.
 */
export function isBsonLosslessNumberToken(raw: string): boolean {
  const m = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(raw);
  if (!m) return false;
  const hasDot = m[3] !== undefined;
  const hasExp = m[4] !== undefined;

  if (!hasDot && !hasExp) {
    if (raw === "-0") return true;
    const n = BigInt(raw);
    return n >= I64_MIN && n <= I64_MAX;
  }

  const rawCanon = parseUnboundedCanonicalDecimal(raw);
  if (!rawCanon) return false;
  if (rawCanon.zero) return true;

  const f = Number(raw);
  if (!Number.isFinite(f) || f === 0) return false;
  const rtCanon = parseUnboundedCanonicalDecimal(String(f));
  if (!rtCanon || rtCanon.zero) return false;
  return rtCanon.neg === rawCanon.neg && rtCanon.sig === rawCanon.sig && rtCanon.q === rawCanon.q;
}

function hasLoneSurrogateInJsonString(rawStringToken: string): boolean {
  // rawStringToken includes surrounding quotes and has already passed RFC 8259 lexing.
  const end = rawStringToken.length - 1;
  for (let i = 1; i < end; i++) {
    const ch = rawStringToken.charCodeAt(i);
    if (ch === 0x5c) {
      const esc = rawStringToken.charCodeAt(i + 1);
      if (esc === 0x75) {
        const unit = parseInt(rawStringToken.slice(i + 2, i + 6), 16);
        if (unit >= 0xd800 && unit <= 0xdbff) {
          // High surrogate must be followed immediately by a \uDC00-\uDFFF low surrogate escape.
          if (i + 11 < end && rawStringToken.charCodeAt(i + 6) === 0x5c && rawStringToken.charCodeAt(i + 7) === 0x75) {
            const low = parseInt(rawStringToken.slice(i + 8, i + 12), 16);
            if (low >= 0xdc00 && low <= 0xdfff) {
              i += 11;
              continue;
            }
          }
          return true;
        }
        if (unit >= 0xdc00 && unit <= 0xdfff) {
          return true;
        }
        i += 5;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch >= 0xd800 && ch <= 0xdbff) {
      const next = i + 1 < end ? rawStringToken.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (ch >= 0xdc00 && ch <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function decodeValidJsonString(rawStringToken: string): string {
  const end = rawStringToken.length - 1;
  let out = "";
  for (let i = 1; i < end; i++) {
    const ch = rawStringToken.charCodeAt(i);
    if (ch === 0x5c) {
      i++;
      const esc = rawStringToken.charCodeAt(i);
      switch (esc) {
        case 0x22: out += '"'; break;
        case 0x5c: out += "\\"; break;
        case 0x2f: out += "/"; break;
        case 0x62: out += "\b"; break;
        case 0x66: out += "\f"; break;
        case 0x6e: out += "\n"; break;
        case 0x72: out += "\r"; break;
        case 0x74: out += "\t"; break;
        case 0x75:
          out += String.fromCharCode(parseInt(rawStringToken.slice(i + 1, i + 5), 16));
          i += 4;
          break;
      }
    } else {
      out += rawStringToken[i];
    }
  }
  return out;
}

/**
 * Scan raw JSON text (which already failed tryFormatJson with duplicate-key) to
 * identify the first duplicate decoded object key name for error reporting.
 */
function findFirstDuplicateKey(source: string): string | undefined {
  const len = source.length;
  let i = 0;
  type Frame =
    | { kind: "object"; expectKey: boolean; keys: Set<string> }
    | { kind: "array" };
  const stack: Frame[] = [];

  while (i < len) {
    const ch = source.charCodeAt(i);
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      i++;
      continue;
    }
    if (ch === 0x7b) {
      stack.push({ kind: "object", expectKey: true, keys: new Set() });
      i++;
      continue;
    }
    if (ch === 0x7d) {
      stack.pop();
      i++;
      continue;
    }
    if (ch === 0x5b) {
      stack.push({ kind: "array" });
      i++;
      continue;
    }
    if (ch === 0x5d) {
      stack.pop();
      i++;
      continue;
    }
    if (ch === 0x2c) {
      const top = stack[stack.length - 1];
      if (top && top.kind === "object") top.expectKey = true;
      i++;
      continue;
    }
    if (ch === 0x3a) {
      const top = stack[stack.length - 1];
      if (top && top.kind === "object") top.expectKey = false;
      i++;
      continue;
    }
    if (ch === 0x22) {
      const start = i;
      i++;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 0x5c) {
          i += 2;
          continue;
        }
        if (c === 0x22) {
          i++;
          break;
        }
        i++;
      }
      const top = stack[stack.length - 1];
      if (top && top.kind === "object" && top.expectKey) {
        const decoded = decodeValidJsonString(source.slice(start, i));
        if (top.keys.has(decoded)) return decoded;
        top.keys.add(decoded);
        top.expectKey = false;
      }
      continue;
    }
    i++;
  }
  return undefined;
}

/**
 * Inspect a formatted RFC 8259 JSON string token-by-token to verify every
 * string is valid UTF-8 (no unpaired UTF-16 surrogates) and every number token
 * can be stored losslessly in MongoDB BSON.
 */
function inspectFormattedMongoTokens(formatted: string): { ok: true } | { ok: false; kind: "syntax" | "precision"; detail?: string } {
  const len = formatted.length;
  let i = 0;
  while (i < len) {
    const ch = formatted.charCodeAt(i);
    if (ch === 0x22) {
      const start = i;
      i++;
      while (i < len) {
        const c = formatted.charCodeAt(i);
        if (c === 0x5c) {
          i += 2;
          continue;
        }
        if (c === 0x22) {
          i++;
          break;
        }
        i++;
      }
      if (hasLoneSurrogateInJsonString(formatted.slice(start, i))) {
        return { ok: false, kind: "syntax" };
      }
      continue;
    }
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      const start = i;
      i++;
      while (i < len) {
        const c = formatted.charCodeAt(i);
        if (
          (c >= 0x30 && c <= 0x39)
          || c === 0x2e
          || c === 0x65
          || c === 0x45
          || c === 0x2b
          || c === 0x2d
        ) {
          i++;
        } else {
          break;
        }
      }
      const numRaw = formatted.slice(start, i);
      if (!isBsonLosslessNumberToken(numRaw)) {
        return { ok: false, kind: "precision", detail: numRaw };
      }
      continue;
    }
    i++;
  }
  return { ok: true };
}

/**
 * Strictly validate and losslessly pretty-print a MongoDB JSON document at the
 * token level. Never routes numbers or strings through JSON.parse / JSON.stringify,
 * preserving big integers, high-precision decimals, scientific notation, string
 * escapes, and key order byte-for-byte while rejecting non-object roots, invalid
 * syntax/escapes, duplicate keys (including nested and escape-equivalent keys),
 * and numbers outside MongoDB BSON lossless precision.
 */
export function formatMongoDocumentJson(text: string): MongoDocumentFormatResult {
  const formatted = tryFormatJson(text);
  if (!formatted.ok) {
    if (formatted.reason === "duplicate-key") {
      return { ok: false, kind: "duplicate-key", detail: findFirstDuplicateKey(text) };
    }
    return { ok: false, kind: "syntax" };
  }
  if (!formatted.formatted.startsWith("{")) {
    return { ok: false, kind: "not-object" };
  }
  const inspected = inspectFormattedMongoTokens(formatted.formatted);
  if (!inspected.ok) {
    return inspected;
  }
  return { ok: true, formatted: formatted.formatted };
}

/** Validate a MongoDB JSON document losslessly before saving or inserting. */
export function validateMongoDocumentJson(text: string): MongoDocumentFormatResult {
  return formatMongoDocumentJson(text);
}

/** Backwards-compatible lossless document validator and formatter for DocEditor. */
export function parseAndFormatDocument(text: string): MongoDocumentFormatResult {
  return formatMongoDocumentJson(text);
}
