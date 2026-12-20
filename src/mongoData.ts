import type { Doc } from "./api";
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
 * Check whether an object is a MongoDB relaxed Extended JSON scalar wrapper
 * (e.g. ObjectId, Date, Decimal128, Long, Regex, Binary, UUID, Timestamp).
 */
export function isExtendedJsonScalar(v: unknown): boolean {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 1) {
    const k = keys[0];
    return (
      k === "$oid" ||
      k === "$date" ||
      k === "$numberDecimal" ||
      k === "$numberLong" ||
      k === "$numberInt" ||
      k === "$numberDouble" ||
      k === "$uuid" ||
      k === "$binary" ||
      k === "$timestamp" ||
      k === "$regularExpression"
    );
  }
  if (keys.length === 2) {
    return (
      ("$regex" in o && "$options" in o) ||
      ("$binary" in o && "$type" in o)
    );
  }
  return false;
}

/** Format Extended JSON scalar wrappers compactly without serializing large subtrees. */
export function formatExtendedJsonScalar(o: Record<string, unknown>): string | null {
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

  if (isExtendedJsonScalar(v)) {
    const formatted = formatExtendedJsonScalar(v as Record<string, unknown>);
    if (formatted !== null) return formatted.slice(0, budget);
  }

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

/** Validate and pretty-print a strict JSON document for DocEditor. */
export function parseAndFormatDocument(text: string): { ok: true; doc: Doc; formatted: string } | { ok: false; kind: "not-object" | "syntax"; detail?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { ok: false, kind: "syntax", detail: e instanceof Error ? e.message : String(e) };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, kind: "not-object" };
  }
  return { ok: true, doc: parsed as Doc, formatted: JSON.stringify(parsed, null, 2) };
}
