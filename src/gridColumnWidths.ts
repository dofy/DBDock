export const GRID_COL_MIN_WIDTH = 56;
export const GRID_COL_MAX_WIDTH = 960;
export const GRID_COL_STEP = 16;
export const GRID_COL_LARGE_STEP = 48;
export const GRID_COL_STORAGE_KEY = "dbdock.grid.colWidths.v1";
export const GRID_COL_MAX_TABLES = 100;

interface StoredColumnWidthsPayload {
  v: 1;
  order: string[];
  tables: Record<string, Record<string, number>>;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function isSafeKey(key: string): boolean {
  return key.length > 0 && !FORBIDDEN_KEYS.has(key);
}

export function clampColumnWidth(
  width: unknown,
  min = GRID_COL_MIN_WIDTH,
  max = GRID_COL_MAX_WIDTH,
): number | null {
  const num = typeof width === "number" ? width : typeof width === "string" && width.trim() !== "" ? Number(width) : NaN;
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(Math.min(max, Math.max(min, num)));
}

export function buildTableColumnWidthScope(
  connectionId: string,
  database: string,
  schema: string,
  table: string,
): string {
  return JSON.stringify([connectionId, database, schema, table]);
}

function emptyPayload(): StoredColumnWidthsPayload {
  return { v: 1, order: [], tables: Object.create(null) as Record<string, Record<string, number>> };
}

function parsePayload(raw: string | null): StoredColumnWidthsPayload {
  if (!raw) return emptyPayload();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyPayload();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyPayload();
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1) return emptyPayload();
  const rawTables = obj.tables;
  if (!rawTables || typeof rawTables !== "object" || Array.isArray(rawTables)) return emptyPayload();

  const tables = Object.create(null) as Record<string, Record<string, number>>;
  const seenInOrder = new Set<string>();
  const order: string[] = [];

  const rawOrder = Array.isArray(obj.order) ? obj.order : [];
  for (const item of rawOrder) {
    if (typeof item !== "string" || !isSafeKey(item) || seenInOrder.has(item)) continue;
    if (!Object.prototype.hasOwnProperty.call(rawTables, item)) continue;
    const entry = sanitizeWidthRecord((rawTables as Record<string, unknown>)[item]);
    if (Object.keys(entry).length > 0) {
      tables[item] = entry;
      order.push(item);
      seenInOrder.add(item);
    }
  }

  // Recover any valid table entries missing from `order`.
  for (const scope of Object.keys(rawTables as Record<string, unknown>)) {
    if (!isSafeKey(scope) || seenInOrder.has(scope)) continue;
    const entry = sanitizeWidthRecord((rawTables as Record<string, unknown>)[scope]);
    if (Object.keys(entry).length > 0) {
      tables[scope] = entry;
      order.push(scope);
      seenInOrder.add(scope);
    }
  }

  return { v: 1, order, tables };
}

function sanitizeWidthRecord(
  input: unknown,
  validSet?: ReadonlySet<string>,
): Record<string, number> {
  const out: Record<string, number> = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!isSafeKey(key)) continue;
    if (validSet && !validSet.has(key)) continue;
    const clamped = clampColumnWidth(record[key]);
    if (clamped !== null) out[key] = clamped;
  }
  return out;
}

function readRawStorage(storageKey: string): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

function writeRawStorage(storageKey: string, value: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(storageKey, value);
  } catch {
    // Ignore storage quota or restricted-context errors.
  }
}

export function readTableColumnWidths(
  scope: string | null | undefined,
  validColumns?: readonly string[],
  storageKey = GRID_COL_STORAGE_KEY,
): Record<string, number> {
  if (!scope || !isSafeKey(scope)) return {};
  const payload = parsePayload(readRawStorage(storageKey));
  if (!Object.prototype.hasOwnProperty.call(payload.tables, scope)) return {};
  const validSet = validColumns ? new Set(validColumns) : undefined;
  return sanitizeWidthRecord(payload.tables[scope], validSet);
}

export function writeTableColumnWidths(
  scope: string | null | undefined,
  widths: Readonly<Record<string, number>>,
  maxTables = GRID_COL_MAX_TABLES,
  storageKey = GRID_COL_STORAGE_KEY,
): void {
  if (!scope || !isSafeKey(scope)) return;
  const cap = Math.max(1, Math.trunc(maxTables));
  const payload = parsePayload(readRawStorage(storageKey));
  const sanitized = sanitizeWidthRecord(widths);

  const nextOrder = payload.order.filter((key) => key !== scope);
  if (Object.keys(sanitized).length === 0) {
    delete payload.tables[scope];
  } else {
    payload.tables[scope] = sanitized;
    nextOrder.push(scope);
  }

  while (nextOrder.length > cap) {
    const evicted = nextOrder.shift();
    if (evicted !== undefined) delete payload.tables[evicted];
  }

  const keepSet = new Set(nextOrder);
  const compactTables: Record<string, Record<string, number>> = {};
  for (const key of nextOrder) {
    if (keepSet.has(key) && Object.prototype.hasOwnProperty.call(payload.tables, key)) {
      compactTables[key] = payload.tables[key];
    }
  }

  const nextPayload: StoredColumnWidthsPayload = {
    v: 1,
    order: nextOrder,
    tables: compactTables,
  };
  writeRawStorage(storageKey, JSON.stringify(nextPayload));
}
