import type { Cell, QueryResult } from "./api";
import { serializeResult, type ExportFormat } from "./sqlResultExport";

export interface CellCoord {
  r: number;
  c: number;
}

export interface CellRange {
  minR: number;
  maxR: number;
  minC: number;
  maxC: number;
}

export type GridSelectionState =
  | { kind: "none" }
  | { kind: "range"; anchor: CellCoord; focus: CellCoord; fullRows: boolean }
  | { kind: "rows"; rows: ReadonlySet<number>; anchor: CellCoord; focus: CellCoord };

export interface GridSelectionSummary {
  mode: "none" | "cell" | "range" | "rows";
  rowCount: number;
  colCount: number;
  cellCount: number;
  selectedRows: readonly number[];
  /** Inclusive column bounds of the active selection (omitted when mode === "none"). */
  colRange?: { start: number; end: number };
}

export interface RowSelectionSlice {
  selectedCol: number;
  rangeStartCol: number;
  rangeEndCol: number;
  /** Bitmask for rectangular multi-cell perimeter borders: 1 = top edge, 2 = bottom edge. */
  rangeEdges: number;
  rowSelected: boolean;
}

export const EMPTY_SELECTION: GridSelectionState = { kind: "none" };
export const RANGE_EDGE_TOP = 1;
export const RANGE_EDGE_BOTTOM = 2;

const TSV_NEEDS_QUOTE = /[\t\r\n"]/;
const CSV_NEEDS_QUOTE = /[,"\r\n]/;

export function isMacPlatform(platform?: string): boolean {
  const raw = platform ?? (typeof navigator !== "undefined" ? (navigator.platform || navigator.userAgent || "") : "");
  return /mac|iphone|ipad|ipod/i.test(raw);
}

/**
 * Platform modifier for toggling non-contiguous multi-row selection:
 * Cmd (metaKey) on macOS so Ctrl+Click stays free for context menus;
 * Ctrl (ctrlKey) on non-macOS platforms.
 */
export function isMultiRowModifier(
  event: { metaKey: boolean; ctrlKey: boolean; altKey?: boolean },
  isMac: boolean = isMacPlatform(),
): boolean {
  if (event.altKey) return false;
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

export function clampCoord(coord: CellCoord, rowCount: number, colCount: number): CellCoord {
  return {
    r: Math.max(0, Math.min(rowCount - 1, Math.trunc(coord.r))),
    c: Math.max(0, Math.min(colCount - 1, Math.trunc(coord.c))),
  };
}

export function selectSingleCell(r: number, c: number, rowCount: number, colCount: number): GridSelectionState {
  if (rowCount <= 0 || colCount <= 0) return EMPTY_SELECTION;
  const pos = clampCoord({ r, c }, rowCount, colCount);
  return { kind: "range", anchor: pos, focus: pos, fullRows: false };
}

export function selectWholeRow(r: number, rowCount: number, colCount: number): GridSelectionState {
  if (rowCount <= 0 || colCount <= 0) return EMPTY_SELECTION;
  const pos = clampCoord({ r, c: 0 }, rowCount, colCount);
  return { kind: "rows", rows: new Set([pos.r]), anchor: pos, focus: pos };
}

export function extendRangeSelection(
  current: GridSelectionState,
  r: number,
  c: number,
  rowCount: number,
  colCount: number,
  fullRows = false,
): GridSelectionState {
  if (rowCount <= 0 || colCount <= 0) return EMPTY_SELECTION;
  // Decouple whole-row coverage (fullRows) from anchor/focus column coordinates so vertical
  // Shift navigation keeps focus in the active column, while # row-number clicks explicitly pass c = 0.
  const target = clampCoord({ r, c }, rowCount, colCount);
  const clamped = clampSelection(current, rowCount, colCount);
  const anchor = clamped.kind === "none" ? target : clamped.anchor;
  return {
    kind: "range",
    anchor,
    focus: target,
    fullRows,
  };
}

function nearestRow(rows: ReadonlySet<number>, targetRow: number): number {
  let best = -1;
  let bestDist = Infinity;
  for (const r of rows) {
    const dist = Math.abs(r - targetRow);
    if (dist < bestDist || (dist === bestDist && r < best)) {
      best = r;
      bestDist = dist;
    }
  }
  return best;
}

export function toggleRowSelection(
  current: GridSelectionState,
  r: number,
  c: number,
  rowCount: number,
  colCount: number,
): GridSelectionState {
  if (rowCount <= 0 || colCount <= 0) return EMPTY_SELECTION;
  const target = clampCoord({ r, c }, rowCount, colCount);
  const clamped = clampSelection(current, rowCount, colCount);

  const nextRows = new Set<number>();
  if (clamped.kind === "rows") {
    for (const row of clamped.rows) nextRows.add(row);
  } else if (clamped.kind === "range") {
    const minR = Math.min(clamped.anchor.r, clamped.focus.r);
    const maxR = Math.max(clamped.anchor.r, clamped.focus.r);
    for (let row = minR; row <= maxR; row++) nextRows.add(row);
  }

  const removing = nextRows.has(target.r);
  if (removing) {
    nextRows.delete(target.r);
  } else {
    nextRows.add(target.r);
  }

  if (nextRows.size === 0) return EMPTY_SELECTION;

  if (!removing) {
    return {
      kind: "rows",
      rows: nextRows,
      anchor: target,
      focus: target,
    };
  }

  // When removing a row while others remain selected, keep focus on a still-selected row
  // so the focus ring and RowDetails never point at an unselected row.
  const prevFocus = clamped.kind === "none" ? target : clamped.focus;
  const nextFocusRow = nextRows.has(prevFocus.r) ? prevFocus.r : nearestRow(nextRows, target.r);
  const nextFocus: CellCoord = { r: nextFocusRow, c: target.c };
  const prevAnchor = clamped.kind === "none" ? nextFocus : clamped.anchor;
  const nextAnchor: CellCoord = nextRows.has(prevAnchor.r) ? prevAnchor : nextFocus;

  return {
    kind: "rows",
    rows: nextRows,
    anchor: nextAnchor,
    focus: nextFocus,
  };
}

export function clampSelection(
  state: GridSelectionState,
  rowCount: number,
  colCount: number,
): GridSelectionState {
  if (rowCount <= 0 || colCount <= 0 || state.kind === "none") return EMPTY_SELECTION;
  if (state.kind === "range") {
    const anchor = clampCoord(state.anchor, rowCount, colCount);
    const focus = clampCoord(state.focus, rowCount, colCount);
    if (anchor.r === state.anchor.r && anchor.c === state.anchor.c && focus.r === state.focus.r && focus.c === state.focus.c) {
      return state;
    }
    return { kind: "range", anchor, focus, fullRows: state.fullRows };
  }

  let allInBounds = true;
  for (const r of state.rows) {
    if (!Number.isInteger(r) || r < 0 || r >= rowCount) {
      allInBounds = false;
      break;
    }
  }
  const focusCol = Math.max(0, Math.min(colCount - 1, Math.trunc(state.focus.c)));
  const anchorCol = Math.max(0, Math.min(colCount - 1, Math.trunc(state.anchor.c)));
  if (
    allInBounds &&
    state.rows.size > 0 &&
    state.rows.has(state.focus.r) &&
    state.rows.has(state.anchor.r) &&
    focusCol === state.focus.c &&
    anchorCol === state.anchor.c
  ) {
    return state;
  }

  const rows = new Set<number>();
  for (const r of state.rows) {
    if (Number.isInteger(r) && r >= 0 && r < rowCount) rows.add(r);
  }
  if (rows.size === 0) return EMPTY_SELECTION;
  const focusRow = rows.has(state.focus.r) ? state.focus.r : nearestRow(rows, Math.min(state.focus.r, rowCount - 1));
  const focus: CellCoord = { r: focusRow, c: focusCol };
  const anchorRow = rows.has(state.anchor.r) ? state.anchor.r : focusRow;
  const anchor: CellCoord = { r: anchorRow, c: anchorCol };
  return { kind: "rows", rows, anchor, focus };
}

export function selectionsEqual(a: GridSelectionState, b: GridSelectionState): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === "none") return true;
  if (a.kind === "range" && b.kind === "range") {
    return (
      a.fullRows === b.fullRows &&
      a.anchor.r === b.anchor.r &&
      a.anchor.c === b.anchor.c &&
      a.focus.r === b.focus.r &&
      a.focus.c === b.focus.c
    );
  }
  if (a.kind === "rows" && b.kind === "rows") {
    if (
      a.anchor.r !== b.anchor.r ||
      a.anchor.c !== b.anchor.c ||
      a.focus.r !== b.focus.r ||
      a.focus.c !== b.focus.c ||
      a.rows.size !== b.rows.size
    ) {
      return false;
    }
    for (const r of a.rows) {
      if (!b.rows.has(r)) return false;
    }
    return true;
  }
  return false;
}

/**
 * Reconciles stored multi-selection state against current bounds and (when controlled)
 * external focus changes so stale ranges or rows can never resurrect when coordinates repeat.
 */
export function reconcileSelection(
  stored: GridSelectionState,
  controlled: boolean,
  rawSel: CellCoord | null,
  rowCount: number,
  colCount: number,
): GridSelectionState {
  if (rowCount <= 0 || colCount <= 0) return EMPTY_SELECTION;
  const clamped = clampSelection(stored, rowCount, colCount);
  if (!controlled) return clamped;
  if (!rawSel) return EMPTY_SELECTION;
  if (rawSel.r < 0 || rawSel.r >= rowCount || rawSel.c < 0 || rawSel.c >= colCount) {
    return EMPTY_SELECTION;
  }
  const focus = getSelectionFocus(clamped);
  if (focus && focus.r === rawSel.r && focus.c === rawSel.c) {
    return clamped;
  }
  return selectSingleCell(rawSel.r, rawSel.c, rowCount, colCount);
}

/**
 * Vertical-only Shift navigation (Shift+ArrowUp/Down, Shift+PageUp/PageDown) keeps full-row
 * mode when the current selection is already full-row; horizontal Shift movement switches to a
 * rectangular cell range.
 */
export function shouldPreserveFullRows(state: GridSelectionState, verticalOnly: boolean): boolean {
  if (!verticalOnly) return false;
  return (state.kind === "range" && state.fullRows) || state.kind === "rows";
}

export function getSelectionFocus(state: GridSelectionState): CellCoord | null {
  return state.kind === "none" ? null : state.focus;
}

export function getSelectionRange(state: GridSelectionState, colCount: number): CellRange | null {
  if (state.kind !== "range" || colCount <= 0) return null;
  const minR = Math.min(state.anchor.r, state.focus.r);
  const maxR = Math.max(state.anchor.r, state.focus.r);
  const minC = state.fullRows ? 0 : Math.min(state.anchor.c, state.focus.c);
  const maxC = state.fullRows ? colCount - 1 : Math.max(state.anchor.c, state.focus.c);
  return { minR, maxR, minC, maxC };
}

export function getSelectedRowsAscending(state: GridSelectionState): number[] {
  if (state.kind === "none") return [];
  if (state.kind === "rows") return [...state.rows].sort((a, b) => a - b);
  const minR = Math.min(state.anchor.r, state.focus.r);
  const maxR = Math.max(state.anchor.r, state.focus.r);
  const out: number[] = [];
  for (let r = minR; r <= maxR; r++) out.push(r);
  return out;
}

export function summarizeSelection(state: GridSelectionState, colCount: number): GridSelectionSummary {
  if (state.kind === "none" || colCount <= 0) {
    return { mode: "none", rowCount: 0, colCount: 0, cellCount: 0, selectedRows: [] };
  }
  if (state.kind === "rows") {
    const selectedRows = getSelectedRowsAscending(state);
    return {
      mode: "rows",
      rowCount: selectedRows.length,
      colCount,
      cellCount: selectedRows.length * colCount,
      selectedRows,
      colRange: { start: 0, end: colCount - 1 },
    };
  }
  const range = getSelectionRange(state, colCount)!;
  const rowCount = range.maxR - range.minR + 1;
  const spanCols = range.maxC - range.minC + 1;
  const cellCount = rowCount * spanCols;
  const selectedRows = getSelectedRowsAscending(state);
  const colRange = { start: range.minC, end: range.maxC };
  if (state.fullRows) {
    return { mode: "rows", rowCount, colCount: spanCols, cellCount, selectedRows, colRange };
  }
  if (cellCount <= 1) {
    return { mode: "cell", rowCount: 1, colCount: 1, cellCount: 1, selectedRows, colRange };
  }
  return { mode: "range", rowCount, colCount: spanCols, cellCount, selectedRows, colRange };
}

export function isMultiCellSelection(state: GridSelectionState, colCount: number): boolean {
  const summary = summarizeSelection(state, colCount);
  return summary.cellCount > 1;
}

export function isCellInSelection(
  state: GridSelectionState,
  r: number,
  c: number,
  colCount: number,
): boolean {
  if (state.kind === "none" || colCount <= 0 || c < 0 || c >= colCount) return false;
  if (state.kind === "rows") return state.rows.has(r);
  const range = getSelectionRange(state, colCount)!;
  return r >= range.minR && r <= range.maxR && c >= range.minC && c <= range.maxC;
}

export function getSelectedCells(state: GridSelectionState, colCount: number): CellCoord[] {
  if (state.kind === "none" || colCount <= 0) return [];
  const out: CellCoord[] = [];
  if (state.kind === "rows") {
    for (const r of getSelectedRowsAscending(state)) {
      for (let c = 0; c < colCount; c++) out.push({ r, c });
    }
    return out;
  }
  const range = getSelectionRange(state, colCount)!;
  for (let r = range.minR; r <= range.maxR; r++) {
    for (let c = range.minC; c <= range.maxC; c++) out.push({ r, c });
  }
  return out;
}

export function getRowSelectionSlice(
  state: GridSelectionState,
  r: number,
  colCount: number,
): RowSelectionSlice {
  if (state.kind === "none" || colCount <= 0) {
    return { selectedCol: -1, rangeStartCol: -1, rangeEndCol: -1, rangeEdges: 0, rowSelected: false };
  }
  const selectedCol = state.focus.r === r ? state.focus.c : -1;
  if (state.kind === "rows") {
    const rowSelected = state.rows.has(r);
    return {
      selectedCol,
      rangeStartCol: rowSelected ? 0 : -1,
      rangeEndCol: rowSelected ? colCount - 1 : -1,
      rangeEdges: 0,
      rowSelected,
    };
  }
  const range = getSelectionRange(state, colCount)!;
  if (r < range.minR || r > range.maxR) {
    return { selectedCol, rangeStartCol: -1, rangeEndCol: -1, rangeEdges: 0, rowSelected: false };
  }
  if (state.fullRows) {
    return {
      selectedCol,
      rangeStartCol: 0,
      rangeEndCol: colCount - 1,
      rangeEdges: 0,
      rowSelected: true,
    };
  }
  const isSingleCell = range.minR === range.maxR && range.minC === range.maxC;
  if (isSingleCell) {
    return { selectedCol, rangeStartCol: -1, rangeEndCol: -1, rangeEdges: 0, rowSelected: false };
  }
  let rangeEdges = 0;
  if (r === range.minR) rangeEdges |= RANGE_EDGE_TOP;
  if (r === range.maxR) rangeEdges |= RANGE_EDGE_BOTTOM;
  return {
    selectedCol,
    rangeStartCol: range.minC,
    rangeEndCol: range.maxC,
    rangeEdges,
    rowSelected: false,
  };
}

export function formatTsvCellValue(value: Cell | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

/**
 * RFC 4180 TSV field escaping: wrap in double quotes and double internal quotes
 * whenever the value contains a tab, CR, LF, or double quote.
 */
export function escapeTsvField(raw: string): string {
  if (!TSV_NEEDS_QUOTE.test(raw)) return raw;
  return `"${raw.replace(/"/g, '""')}"`;
}

export function serializeSelectionToTsv(
  state: GridSelectionState,
  colCount: number,
  valueAt: (r: number, c: number) => Cell | undefined,
): string {
  if (state.kind === "none" || colCount <= 0) return "";
  if (state.kind === "rows") {
    const rows = getSelectedRowsAscending(state);
    return rows
      .map((r) => {
        const cols: string[] = [];
        for (let c = 0; c < colCount; c++) {
          cols.push(escapeTsvField(formatTsvCellValue(valueAt(r, c))));
        }
        return cols.join("\t");
      })
      .join("\n");
  }
  const range = getSelectionRange(state, colCount)!;
  const lines: string[] = [];
  for (let r = range.minR; r <= range.maxR; r++) {
    const cols: string[] = [];
    for (let c = range.minC; c <= range.maxC; c++) {
      cols.push(escapeTsvField(formatTsvCellValue(valueAt(r, c))));
    }
    lines.push(cols.join("\t"));
  }
  return lines.join("\n");
}

/**
 * RFC 4180 CSV field escaping: wrap in double quotes and double internal quotes
 * whenever the value contains a comma, CR, LF, or double quote.
 */
export function escapeCsvField(raw: string): string {
  if (!CSV_NEEDS_QUOTE.test(raw)) return raw;
  return `"${raw.replace(/"/g, '""')}"`;
}

export function serializeSelectionToCsv(
  state: GridSelectionState,
  colCount: number,
  valueAt: (r: number, c: number) => Cell | undefined,
): string {
  if (state.kind === "none" || colCount <= 0) return "";
  if (state.kind === "rows") {
    const rows = getSelectedRowsAscending(state);
    return rows
      .map((r) => {
        const cols: string[] = [];
        for (let c = 0; c < colCount; c++) {
          cols.push(escapeCsvField(formatTsvCellValue(valueAt(r, c))));
        }
        return cols.join(",");
      })
      .join("\n");
  }
  const range = getSelectionRange(state, colCount)!;
  const lines: string[] = [];
  for (let r = range.minR; r <= range.maxR; r++) {
    const cols: string[] = [];
    for (let c = range.minC; c <= range.maxC; c++) {
      cols.push(escapeCsvField(formatTsvCellValue(valueAt(r, c))));
    }
    lines.push(cols.join(","));
  }
  return lines.join("\n");
}

function normalizeJsonCellValue(value: Cell | undefined): Cell {
  return value === undefined ? null : value;
}

/**
 * Clean 2-space pretty JSON serialization of the current grid selection.
 * Uses an array of column-keyed row objects when selected column names are distinct,
 * and falls back to positional `{ columns, rows }` (matching sqlResultExport.ts)
 * when two selected columns share a name so values are never silently overwritten.
 */
export function serializeSelectionToJson(
  state: GridSelectionState,
  columns: readonly string[],
  valueAt: (r: number, c: number) => Cell | undefined,
): string {
  const colCount = columns.length;
  if (state.kind === "none" || colCount <= 0) return "";

  const rowIndexes = getSelectedRowsAscending(state);
  let startCol = 0;
  let endCol = colCount - 1;
  if (state.kind === "range") {
    const range = getSelectionRange(state, colCount)!;
    startCol = range.minC;
    endCol = range.maxC;
  }

  const selectedCols = columns.slice(startCol, endCol + 1);
  const seenCols = new Set<string>();
  let hasDuplicateCols = false;
  for (const col of selectedCols) {
    if (seenCols.has(col)) {
      hasDuplicateCols = true;
      break;
    }
    seenCols.add(col);
  }

  if (hasDuplicateCols) {
    const rows = rowIndexes.map((r) => {
      const row: Cell[] = [];
      for (let c = startCol; c <= endCol; c++) {
        row.push(normalizeJsonCellValue(valueAt(r, c)));
      }
      return row;
    });
    return JSON.stringify({ columns: selectedCols, rows }, null, 2);
  }

  const records = rowIndexes.map((r) => {
    const obj = Object.create(null) as Record<string, Cell>;
    for (let c = startCol; c <= endCol; c++) {
      obj[columns[c]] = normalizeJsonCellValue(valueAt(r, c));
    }
    return obj;
  });
  return JSON.stringify(records, null, 2);
}

const EXPORT_CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const EXPORT_RESERVED_CHARS = /[/\\<>:"|?*]+/g;
const EXPORT_REDUNDANT_EXT = /\.(?:csv|json)$/i;
const EXPORT_BASE_MAX_CHARS = 64;

export interface SelectionExportOptions {
  /** Optional row filter predicate (e.g. to omit staged-for-deletion rows). */
  includeRow?: (rowIndex: number) => boolean;
  /** Optional exclusive upper bound on row indices for standalone callers. */
  rowCount?: number;
}

/**
 * Extracts selected columns and rows in visual ascending order for single cell,
 * rectangular range, and non-contiguous multi-row selections.
 * Reads staged dirty edits via `valueAt`, normalizes `undefined` (untouched DEFAULT)
 * to `null`, and keeps positional arrays so duplicate and prototype-named columns
 * (`constructor`, `toString`, `__proto__`, `prototype`, `valueOf`) are always safe.
 */
export function extractSelectionResult(
  state: GridSelectionState,
  columns: readonly string[],
  valueAt: (r: number, c: number) => Cell | undefined,
  options?: SelectionExportOptions,
): Pick<QueryResult, "columns" | "rows"> {
  const colCount = columns.length;
  if (state.kind === "none" || colCount <= 0) {
    return { columns: [], rows: [] };
  }
  const rowCount = options?.rowCount;
  const includeRow = options?.includeRow;
  const rowIndexes = getSelectedRowsAscending(state).filter(
    (r) =>
      Number.isInteger(r) &&
      r >= 0 &&
      (rowCount === undefined || r < rowCount) &&
      (!includeRow || includeRow(r)),
  );
  if (!rowIndexes.length) {
    return { columns: [], rows: [] };
  }

  let startCol = 0;
  let endCol = colCount - 1;
  if (state.kind === "range") {
    const range = getSelectionRange(state, colCount);
    if (!range) return { columns: [], rows: [] };
    startCol = Math.max(0, Math.min(colCount - 1, range.minC));
    endCol = Math.max(startCol, Math.min(colCount - 1, range.maxC));
  }

  const selectedColumns = columns.slice(startCol, endCol + 1);
  const rows: Cell[][] = rowIndexes.map((r) => {
    const row: Cell[] = [];
    for (let c = startCol; c <= endCol; c++) {
      row.push(normalizeJsonCellValue(valueAt(r, c)));
    }
    return row;
  });

  return { columns: selectedColumns, rows };
}

/**
 * Produces a cross-platform safe default filename (`<base>-selection.<ext>` or
 * `selection.<ext>` when sanitized base is empty) by stripping path separators,
 * NUL/control characters, path traversal dots, and reserved filename characters.
 */
export function sanitizeExportFileName(
  baseName: string | null | undefined,
  format: ExportFormat,
): string {
  const ext: ExportFormat = format === "json" ? "json" : "csv";
  let base = String(baseName ?? "")
    .replace(EXPORT_CONTROL_CHARS, "")
    .replace(EXPORT_RESERVED_CHARS, "-")
    .replace(/\.{2,}/g, "")
    .replace(EXPORT_REDUNDANT_EXT, "")
    .replace(/\s+/g, " ")
    .replace(/-{2,}/g, "-")
    .replace(/^[\s.-]+|[\s.-]+$/g, "");
  if (base.length > EXPORT_BASE_MAX_CHARS) {
    base = Array.from(base).slice(0, EXPORT_BASE_MAX_CHARS).join("").replace(/[\s.-]+$/g, "");
  }
  if (!base) return `selection.${ext}`;
  return `${base}-selection.${ext}`;
}

/**
 * Serializes the active grid selection by delegating directly to `serializeResult`
 * in `src/sqlResultExport.ts` (preserving CSV formula neutralization and positional
 * JSON `{ columns, rows }` output without duplicating serialization logic).
 */
export function serializeSelectionExport(
  state: GridSelectionState,
  columns: readonly string[],
  valueAt: (r: number, c: number) => Cell | undefined,
  format: ExportFormat,
  options?: SelectionExportOptions,
): string {
  const extracted = extractSelectionResult(state, columns, valueAt, options);
  if (!extracted.columns.length || !extracted.rows.length) return "";
  return serializeResult(extracted, format);
}
