import type { Cell, ColumnDraft, ColumnType, Kind, QueryResult, SchemaChange, SqlProtection, TableFilter } from "./api";

export interface PendingBreakdown {
  inserted: number;
  updated: number;
  deleted: number;
  total: number;
}

export function countPendingChanges(
  edits: Readonly<Record<number, Readonly<Record<number, Cell>>>>,
  deleted: ReadonlySet<number>,
  insertedCount: number,
): PendingBreakdown {
  let updated = 0;
  for (const [rowKey, cols] of Object.entries(edits)) {
    const rowIndex = Number(rowKey);
    if (!deleted.has(rowIndex) && Object.keys(cols).length > 0) updated++;
  }
  const del = deleted.size;
  const ins = Math.max(0, insertedCount);
  return { inserted: ins, updated, deleted: del, total: ins + updated + del };
}

export interface ColumnMeta {
  name: string;
  rawType: string;
  /** Exact lossless preset match for SchemaEditor ALTER TYPE; null when the raw DB type cannot be represented losslessly. */
  exactDataType: ColumnType | null;
  nullable: boolean;
  notNull: boolean;
  defaultValue: string | null;
  primaryKey: boolean;
}

/**
 * Only maps a raw SQL type to a SchemaEditor ColumnType preset when the backend's
 * ColumnType::sql(dialect) produces an equivalent type without changing precision,
 * length, timezone semantics or domain identity.
 */
export function mapSqlTypeToExactColumnType(rawType: string, kind: Kind = "postgres"): ColumnType | null {
  const normalized = rawType.trim().toLowerCase().replace(/\s+/g, " ");
  if (!normalized) return null;

  if (kind === "postgres") {
    if (normalized === "integer" || normalized === "int4" || normalized === "int") return "integer";
    if (normalized === "bigint" || normalized === "int8") return "bigint";
    if (normalized === "numeric(18,6)" || normalized === "numeric(18, 6)" || normalized === "decimal(18,6)" || normalized === "decimal(18, 6)") return "decimal";
    if (normalized === "double precision" || normalized === "float8") return "real";
    if (normalized === "boolean" || normalized === "bool") return "boolean";
    if (normalized === "text") return "text";
    if (normalized === "character varying(255)" || normalized === "varchar(255)") return "varchar";
    if (normalized === "date") return "date";
    if (normalized === "timestamp without time zone" || normalized === "timestamp") return "timestamp";
    if (normalized === "jsonb") return "json";
    if (normalized === "bytea") return "binary";
    return null;
  }

  if (kind === "mysql") {
    if (normalized === "int" || normalized === "integer") return "integer";
    if (normalized === "bigint") return "bigint";
    if (normalized === "decimal(18,6)" || normalized === "decimal(18, 6)") return "decimal";
    if (normalized === "double") return "real";
    if (normalized === "boolean" || normalized === "tinyint(1)") return "boolean";
    if (normalized === "text") return "text";
    if (normalized === "varchar(255)") return "varchar";
    if (normalized === "date") return "date";
    if (normalized === "datetime") return "timestamp";
    if (normalized === "json") return "json";
    if (normalized === "blob") return "binary";
    return null;
  }

  if (normalized === "integer") return "integer";
  if (normalized === "real") return "real";
  if (normalized === "text") return "text";
  if (normalized === "blob") return "binary";
  return null;
}

export function parseNullableCell(cell: Cell | undefined): boolean {
  if (cell === undefined || cell === null) return true;
  if (typeof cell === "boolean") return cell;
  if (typeof cell === "number") return cell !== 0;
  const text = String(cell).trim().toLowerCase();
  if (text === "no" || text === "false" || text === "0" || text === "not null") return false;
  return true;
}

export function parseDefaultCell(cell: Cell | undefined): string | null {
  if (cell === undefined || cell === null) return null;
  return String(cell);
}

export function parseStructureColumns(structure: QueryResult | null | undefined, kind: Kind = "postgres"): ColumnMeta[] {
  if (!structure?.rows.length) return [];
  const lower = structure.columns.map((col) => col.toLowerCase());
  const typeIdx = lower.indexOf("type");
  const nullableIdx = lower.indexOf("nullable");
  const defaultIdx = lower.indexOf("default");
  const keyIdx = lower.indexOf("key");
  return structure.rows.map((row) => {
    const name = String(row[0] ?? "");
    const rawType = typeIdx >= 0 ? String(row[typeIdx] ?? "") : "";
    const nullable = nullableIdx >= 0 ? parseNullableCell(row[nullableIdx]) : true;
    const defaultValue = defaultIdx >= 0 ? parseDefaultCell(row[defaultIdx]) : null;
    const primaryKey = keyIdx >= 0 && row[keyIdx] === "PRI";
    return {
      name,
      rawType,
      exactDataType: mapSqlTypeToExactColumnType(rawType, kind),
      nullable,
      notNull: !nullable,
      defaultValue,
      primaryKey,
    };
  });
}

export type AlterSchemaOp = Exclude<SchemaChange["op"], "create">;
export type AlterDefaultMode = "keep" | "drop" | "set";

export interface SchemaValidationInput {
  create: boolean;
  kind?: Kind;
  tableName: string;
  op: AlterSchemaOp;
  drafts: readonly ColumnDraft[];
  existingColumns: readonly string[];
  selectedColumn: string;
  newName: string;
  selectedMeta?: ColumnMeta;
  selectedType?: ColumnType | "";
  selectedNotNull?: boolean;
  defaultMode?: AlterDefaultMode;
}

export interface SchemaValidationResult {
  valid: boolean;
  tableError?: string;
  columnErrors: Record<number, string>;
  duplicateIndexes: number[];
  renameError?: string;
  targetError?: string;
  noChange?: boolean;
}

function toAsciiLowerCase(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function comparableIdentifier(name: string, kind: Kind): string {
  const trimmed = name.trim();
  return kind === "postgres" ? trimmed : toAsciiLowerCase(trimmed);
}

export function validateSchemaForm(input: SchemaValidationInput): SchemaValidationResult {
  const kind = input.kind ?? "postgres";
  const columnErrors: Record<number, string> = {};
  const duplicateIndexes: number[] = [];
  let tableError: string | undefined;
  let renameError: string | undefined;
  let targetError: string | undefined;
  let noChange = false;

  const existingSet = new Set(
    input.existingColumns.map((col) => comparableIdentifier(col, kind)).filter(Boolean),
  );

  if (input.create) {
    if (!input.tableName.trim()) {
      tableError = "Table name is required";
    }
    const seen = new Map<string, number[]>();
    input.drafts.forEach((draft, index) => {
      const trimmed = draft.name.trim();
      if (!trimmed) {
        columnErrors[index] = "Column name is required";
        return;
      }
      const key = comparableIdentifier(trimmed, kind);
      const list = seen.get(key) ?? [];
      list.push(index);
      seen.set(key, list);
    });
    for (const indexes of seen.values()) {
      if (indexes.length > 1) {
        for (const index of indexes) {
          columnErrors[index] = "Duplicate column name";
          duplicateIndexes.push(index);
        }
      }
    }
  } else if (input.op === "add") {
    const trimmed = (input.drafts[0]?.name ?? "").trim();
    if (!trimmed) {
      columnErrors[0] = "Column name is required";
    } else if (existingSet.has(comparableIdentifier(trimmed, kind))) {
      columnErrors[0] = "Column already exists";
      duplicateIndexes.push(0);
    }
  } else {
    if (!input.selectedColumn || !input.existingColumns.includes(input.selectedColumn)) {
      targetError = "Column name is required";
    }
    if (input.op === "rename") {
      const trimmed = input.newName.trim();
      if (!trimmed) {
        renameError = "Column name is required";
      } else if (comparableIdentifier(trimmed, kind) === comparableIdentifier(input.selectedColumn, kind)) {
        renameError = "New column name must be different";
      } else if (existingSet.has(comparableIdentifier(trimmed, kind))) {
        renameError = "Column already exists";
      }
    } else if (input.op === "type") {
      const chosen = input.selectedType ?? "";
      const currentExact = input.selectedMeta?.exactDataType ?? null;
      if (!chosen || chosen === currentExact) {
        noChange = true;
      }
    } else if (input.op === "nullability") {
      if (input.selectedMeta && input.selectedNotNull === input.selectedMeta.notNull) {
        noChange = true;
      }
    } else if (input.op === "default") {
      const mode = input.defaultMode ?? "keep";
      if (mode === "keep") {
        noChange = true;
      } else if (mode === "drop" && input.selectedMeta && input.selectedMeta.defaultValue === null) {
        noChange = true;
      }
    }
  }

  const valid = !tableError && !renameError && !targetError && !noChange && Object.keys(columnErrors).length === 0;
  return { valid, tableError, columnErrors, duplicateIndexes, renameError, targetError, noChange };
}

export function isLikelyJson(text: string, colType?: string): boolean {
  if (/json/i.test(colType ?? "")) return text.trim().length > 0;
  const trimmed = text.trim();
  return (trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"));
}

type JsonToken =
  | { kind: "punct"; raw: "{" | "}" | "[" | "]" | ":" | "," }
  | { kind: "string"; raw: string; decoded: string }
  | { kind: "number"; raw: string }
  | { kind: "literal"; raw: "true" | "false" | "null" };

const MAX_JSON_DEPTH = 256;

function isHexDigit(code: number): boolean {
  return (code >= 0x30 && code <= 0x39)
    || (code >= 0x41 && code <= 0x46)
    || (code >= 0x61 && code <= 0x66);
}

function lexJson(source: string): JsonToken[] | null {
  const tokens: JsonToken[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source.charCodeAt(i);
    // RFC 8259 whitespace: space, tab, LF, CR
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      i++;
      continue;
    }
    if (ch === 0x7b || ch === 0x7d || ch === 0x5b || ch === 0x5d || ch === 0x3a || ch === 0x2c) {
      tokens.push({ kind: "punct", raw: source[i] as "{" | "}" | "[" | "]" | ":" | "," });
      i++;
      continue;
    }
    if (ch === 0x22) {
      // String token: validate strictly, preserve raw slice verbatim, decode only for duplicate-key detection.
      const start = i;
      i++;
      let decoded = "";
      let closed = false;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 0x22) {
          i++;
          closed = true;
          break;
        }
        if (c < 0x20) return null; // unescaped control char
        if (c === 0x5c) {
          i++;
          if (i >= len) return null;
          const esc = source.charCodeAt(i);
          switch (esc) {
            case 0x22: decoded += '"'; i++; break;
            case 0x5c: decoded += "\\"; i++; break;
            case 0x2f: decoded += "/"; i++; break;
            case 0x62: decoded += "\b"; i++; break;
            case 0x66: decoded += "\f"; i++; break;
            case 0x6e: decoded += "\n"; i++; break;
            case 0x72: decoded += "\r"; i++; break;
            case 0x74: decoded += "\t"; i++; break;
            case 0x75: {
              if (i + 4 >= len) return null;
              for (let k = 1; k <= 4; k++) {
                if (!isHexDigit(source.charCodeAt(i + k))) return null;
              }
              const unit = parseInt(source.slice(i + 1, i + 5), 16);
              decoded += String.fromCharCode(unit);
              i += 5;
              break;
            }
            default:
              return null;
          }
        } else {
          decoded += source[i];
          i++;
        }
      }
      if (!closed) return null;
      tokens.push({ kind: "string", raw: source.slice(start, i), decoded });
      continue;
    }
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      // RFC 8259 number: -?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?
      const start = i;
      if (ch === 0x2d) {
        i++;
        if (i >= len) return null;
      }
      const firstDigit = source.charCodeAt(i);
      if (firstDigit === 0x30) {
        i++;
      } else if (firstDigit >= 0x31 && firstDigit <= 0x39) {
        i++;
        while (i < len && source.charCodeAt(i) >= 0x30 && source.charCodeAt(i) <= 0x39) i++;
      } else {
        return null;
      }
      if (i < len && source.charCodeAt(i) === 0x2e) {
        i++;
        if (i >= len || source.charCodeAt(i) < 0x30 || source.charCodeAt(i) > 0x39) return null;
        while (i < len && source.charCodeAt(i) >= 0x30 && source.charCodeAt(i) <= 0x39) i++;
      }
      if (i < len && (source.charCodeAt(i) === 0x65 || source.charCodeAt(i) === 0x45)) {
        i++;
        if (i < len && (source.charCodeAt(i) === 0x2b || source.charCodeAt(i) === 0x2d)) i++;
        if (i >= len || source.charCodeAt(i) < 0x30 || source.charCodeAt(i) > 0x39) return null;
        while (i < len && source.charCodeAt(i) >= 0x30 && source.charCodeAt(i) <= 0x39) i++;
      }
      tokens.push({ kind: "number", raw: source.slice(start, i) });
      continue;
    }
    if (source.startsWith("true", i)) {
      tokens.push({ kind: "literal", raw: "true" });
      i += 4;
      continue;
    }
    if (source.startsWith("false", i)) {
      tokens.push({ kind: "literal", raw: "false" });
      i += 5;
      continue;
    }
    if (source.startsWith("null", i)) {
      tokens.push({ kind: "literal", raw: "null" });
      i += 4;
      continue;
    }
    return null;
  }

  return tokens;
}

export type FormatJsonResult =
  | { ok: true; formatted: string }
  | { ok: false; reason: "invalid" | "duplicate-key" };

/**
 * Token-level lossless RFC 8259 JSON formatter.
 * Never converts numbers or strings through JS runtime values, so big integers
 * (e.g. 9007199254740993), huge exponents (1e400), trailing fractional zeros,
 * string escapes, and key order remain byte-for-byte identical. Rejects duplicate
 * object keys rather than silently dropping entries.
 */
export function tryFormatJson(
  text: string,
  options?: { allowDuplicateKeys?: boolean },
): FormatJsonResult {
  const allowDuplicateKeys = options?.allowDuplicateKeys === true;
  const tokens = lexJson(text);
  if (!tokens || tokens.length === 0) return { ok: false, reason: "invalid" };

  let pos = 0;
  let errorReason: "invalid" | "duplicate-key" | null = null;
  const out: string[] = [];

  const indentStr = (depth: number) => "  ".repeat(depth);

  const parseValue = (depth: number): boolean => {
    if (depth > MAX_JSON_DEPTH || pos >= tokens.length) {
      errorReason = "invalid";
      return false;
    }
    const tok = tokens[pos];
    if (tok.kind === "string" || tok.kind === "number" || tok.kind === "literal") {
      out.push(tok.raw);
      pos++;
      return true;
    }
    if (tok.kind === "punct" && tok.raw === "{") {
      pos++;
      if (pos < tokens.length && tokens[pos].kind === "punct" && tokens[pos].raw === "}") {
        pos++;
        out.push("{}");
        return true;
      }
      const seenKeys = allowDuplicateKeys ? null : new Set<string>();
      out.push("{\n");
      let first = true;
      while (pos < tokens.length) {
        if (!first) {
          if (tokens[pos].kind !== "punct" || tokens[pos].raw !== ",") {
            errorReason = "invalid";
            return false;
          }
          pos++;
          out.push(",\n");
        }
        first = false;
        const keyTok = tokens[pos];
        if (!keyTok || keyTok.kind !== "string") {
          errorReason = "invalid";
          return false;
        }
        if (seenKeys) {
          if (seenKeys.has(keyTok.decoded)) {
            errorReason = "duplicate-key";
            return false;
          }
          seenKeys.add(keyTok.decoded);
        }
        pos++;
        const colonTok = tokens[pos];
        if (!colonTok || colonTok.kind !== "punct" || colonTok.raw !== ":") {
          errorReason = "invalid";
          return false;
        }
        pos++;
        out.push(indentStr(depth + 1), keyTok.raw, ": ");
        if (!parseValue(depth + 1)) return false;
        if (pos < tokens.length && tokens[pos].kind === "punct" && tokens[pos].raw === "}") {
          pos++;
          out.push("\n", indentStr(depth), "}");
          return true;
        }
      }
      errorReason = "invalid";
      return false;
    }
    if (tok.kind === "punct" && tok.raw === "[") {
      pos++;
      if (pos < tokens.length && tokens[pos].kind === "punct" && tokens[pos].raw === "]") {
        pos++;
        out.push("[]");
        return true;
      }
      out.push("[\n");
      let first = true;
      while (pos < tokens.length) {
        if (!first) {
          if (tokens[pos].kind !== "punct" || tokens[pos].raw !== ",") {
            errorReason = "invalid";
            return false;
          }
          pos++;
          out.push(",\n");
        }
        first = false;
        out.push(indentStr(depth + 1));
        if (!parseValue(depth + 1)) return false;
        if (pos < tokens.length && tokens[pos].kind === "punct" && tokens[pos].raw === "]") {
          pos++;
          out.push("\n", indentStr(depth), "]");
          return true;
        }
      }
      errorReason = "invalid";
      return false;
    }
    errorReason = "invalid";
    return false;
  };

  if (!parseValue(0) || pos !== tokens.length) {
    return { ok: false, reason: errorReason ?? "invalid" };
  }
  return { ok: true, formatted: out.join("") };
}

export const ROW_DETAILS_OPEN_KEY = "dbdock.rowDetails.open";
export const ROW_DETAILS_WIDTH_KEY = "dbdock.rowDetails.width";
export const OBJECT_INSPECTOR_WIDTH_KEY = "dbdock.objectInspector.width";
export const DRAWER_MIN_WIDTH = 240;
export const DRAWER_MAX_WIDTH = 640;

/**
 * Computes the effective maximum width for a right-docked drawer so the main table
 * workspace keeps enough room for toolbar actions and pagination without overlap.
 */
export function computeMaxDrawerWidth(
  containerWidth: number | null | undefined,
  ratio = 0.48,
  minMainWidth = 420,
  min = DRAWER_MIN_WIDTH,
  absMax = DRAWER_MAX_WIDTH,
): number {
  if (!containerWidth || !Number.isFinite(containerWidth) || containerWidth <= 0) return absMax;
  const byRatio = Math.floor(containerWidth * ratio);
  const byMainReserve = Math.floor(containerWidth - minMainWidth);
  return Math.max(min, Math.min(absMax, byRatio, byMainReserve));
}

export function clampDrawerWidth(width: unknown, fallback: number, min = DRAWER_MIN_WIDTH, max = DRAWER_MAX_WIDTH): number {
  const num = typeof width === "number" ? width : typeof width === "string" ? Number(width) : NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.round(Math.min(max, Math.max(min, num)));
}

export function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  return fallback;
}

export function readStoredWidth(key: string, min = DRAWER_MIN_WIDTH, max = DRAWER_MAX_WIDTH): number | null {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null || raw.trim() === "") return null;
    const num = Number(raw);
    if (!Number.isFinite(num)) return null;
    return clampDrawerWidth(num, min, min, max);
  } catch {
    return null;
  }
}

export function writeStoredValue(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

function utf8ToHex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function quoteSqlIdentifier(name: string, kind: Kind = "postgres"): string {
  if (kind === "mysql") {
    return "`" + name.replace(/`/g, "``") + "`";
  }
  return '"' + name.replace(/"/g, '""') + '"';
}

export function formatSqlLiteral(value: Cell, kind: Kind = "postgres"): string {
  if (value === null) return "NULL";
  if (typeof value === "number") {
    if (Number.isFinite(value)) return String(value);
  }
  if (typeof value === "boolean") {
    return value ? "TRUE" : "FALSE";
  }
  const str = String(value);
  const quoted = str.replace(/'/g, "''");
  if (kind === "mysql" && (str.includes("\\") || str.includes("\0"))) {
    return `CONVERT(X'${utf8ToHex(str)}' USING utf8mb4)`;
  }
  if (kind === "postgres" && str.includes("\\")) {
    return `E'${quoted.replace(/\\/g, "\\\\")}'`;
  }
  if ((kind === "sqlite" || kind === "d1") && str.includes("\0")) {
    return `CAST(X'${utf8ToHex(str)}' AS TEXT)`;
  }
  return `'${quoted}'`;
}

export function formatFilterByValueSql(column: string, value: Cell, kind: Kind = "postgres"): string {
  const col = quoteSqlIdentifier(column, kind);
  if (value === null) return `${col} IS NULL`;
  return `${col} = ${formatSqlLiteral(value, kind)}`;
}

export function buildVisualFilterByValue(column: string, value: Cell): TableFilter {
  if (value === null) {
    return {
      matchAny: false,
      conditions: [{ column, operator: "isNull", value: "" }],
    };
  }
  return {
    matchAny: false,
    conditions: [{ column, operator: "equals", value: String(value) }],
  };
}

export function canFilterCellValue(value: Cell, kind: Kind, protection: SqlProtection): boolean {
  return !(typeof value === "string" && value.includes("\0") && (protection !== "automatic" || kind === "postgres"));
}

export function remapSelectionAfterInsertedRowDelete<T extends { r: number; c: number }>(
  current: T | null,
  baseRows: number,
  insertedIndices: ReadonlySet<number>,
): T | null {
  if (!current || current.r < baseRows || insertedIndices.size === 0) return current;
  const insertedIdx = current.r - baseRows;
  if (insertedIndices.has(insertedIdx)) return null;
  let removedBefore = 0;
  for (const idx of insertedIndices) {
    if (idx < insertedIdx) removedBefore++;
  }
  return removedBefore > 0 ? { ...current, r: current.r - removedBefore } : current;
}
