import type { Cell, ColumnDraft, ColumnType, QueryResult, SchemaChange } from "./api";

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
  dataType: ColumnType;
  nullable: boolean;
  notNull: boolean;
  defaultValue: string | null;
  primaryKey: boolean;
}

export function mapSqlTypeToColumnType(rawType: string): ColumnType {
  const normalized = rawType.trim().toLowerCase();
  if (!normalized) return "text";
  if (/^tinyint\s*\(\s*1\s*\)|^bool(?:ean)?\b/.test(normalized)) return "boolean";
  if (/\bbigint\b|\bint8\b|\bbigserial\b/.test(normalized)) return "bigint";
  if (/\b(?:decimal|numeric|money)\b/.test(normalized)) return "decimal";
  if (/\b(?:double|float|real|float4|float8)\b/.test(normalized)) return "real";
  if (/\b(?:timestamp|timestamptz|datetime)\b/.test(normalized)) return "timestamp";
  if (/\bdate\b/.test(normalized)) return "date";
  if (/\bjsonb?\b/.test(normalized)) return "json";
  if (/\b(?:bytea|blob|binary|varbinary|tinyblob|mediumblob|longblob)\b/.test(normalized)) return "binary";
  if (/\b(?:varchar|character varying|nvarchar|char|character)\b/.test(normalized)) return "varchar";
  if (/\b(?:int|integer|int2|int4|smallint|mediumint|tinyint|serial|smallserial)\b/.test(normalized)) return "integer";
  return "text";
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

export function parseStructureColumns(structure: QueryResult | null | undefined): ColumnMeta[] {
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
      dataType: mapSqlTypeToColumnType(rawType),
      nullable,
      notNull: !nullable,
      defaultValue,
      primaryKey,
    };
  });
}

export type AlterSchemaOp = Exclude<SchemaChange["op"], "create">;

export interface SchemaValidationInput {
  create: boolean;
  tableName: string;
  op: AlterSchemaOp;
  drafts: readonly ColumnDraft[];
  existingColumns: readonly string[];
  selectedColumn: string;
  newName: string;
}

export interface SchemaValidationResult {
  valid: boolean;
  tableError?: string;
  columnErrors: Record<number, string>;
  duplicateIndexes: number[];
  renameError?: string;
  targetError?: string;
}

export function validateSchemaForm(input: SchemaValidationInput): SchemaValidationResult {
  const columnErrors: Record<number, string> = {};
  const duplicateIndexes: number[] = [];
  let tableError: string | undefined;
  let renameError: string | undefined;
  let targetError: string | undefined;

  const existingSet = new Set(input.existingColumns.map((col) => col.trim().toLowerCase()).filter(Boolean));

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
      const key = trimmed.toLowerCase();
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
    } else if (existingSet.has(trimmed.toLowerCase())) {
      columnErrors[0] = "Column already exists";
      duplicateIndexes.push(0);
    }
  } else {
    if (!input.selectedColumn) {
      targetError = "Column name is required";
    }
    if (input.op === "rename") {
      const trimmed = input.newName.trim();
      if (!trimmed) {
        renameError = "Column name is required";
      } else if (trimmed.toLowerCase() === input.selectedColumn.trim().toLowerCase()) {
        renameError = "New column name must be different";
      } else if (existingSet.has(trimmed.toLowerCase())) {
        renameError = "Column already exists";
      }
    }
  }

  const valid = !tableError && !renameError && !targetError && Object.keys(columnErrors).length === 0;
  return { valid, tableError, columnErrors, duplicateIndexes, renameError, targetError };
}

export function isLikelyJson(text: string, colType?: string): boolean {
  if (/json/i.test(colType ?? "")) return text.trim().length > 0;
  const trimmed = text.trim();
  return (trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"));
}

export function tryFormatJson(text: string): { ok: true; formatted: string } | { ok: false } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return { ok: true, formatted: JSON.stringify(parsed, null, 2) };
  } catch {
    return { ok: false };
  }
}

export const ROW_DETAILS_OPEN_KEY = "dbdock.rowDetails.open";
export const ROW_DETAILS_WIDTH_KEY = "dbdock.rowDetails.width";
export const OBJECT_INSPECTOR_WIDTH_KEY = "dbdock.objectInspector.width";
export const DRAWER_MIN_WIDTH = 240;
export const DRAWER_MAX_WIDTH = 640;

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
