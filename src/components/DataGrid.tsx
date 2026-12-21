import { t, tf, tfPlural } from "../i18n";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { api, errText, type Cell, type QueryResult } from "../api";
import { serializeResult, type ExportFormat } from "../sqlResultExport";
import { isImeKey } from "../layers";
import { useSettings } from "../settings";
import { useToast } from "./Toast";
import { Braces, ChevronDown, ChevronUp, CircleSlash, Copy, FileDown, Filter, Table2, Trash2, Undo2, X } from "lucide-react";
import emptyResultsArt from "../assets/empty-results.webp";
import {
  clampColumnWidth,
  emptyColumnWidths,
  GRID_COL_LARGE_STEP,
  GRID_COL_MAX_WIDTH,
  GRID_COL_MIN_WIDTH,
  GRID_COL_STEP,
  readTableColumnWidths,
  writeTableColumnWidths,
} from "../gridColumnWidths";
import { GridContextMenu, type GridContextMenuGroup, type GridContextMenuItem } from "./GridContextMenu";
import {
  clampGridWindow,
  computeGridWindow,
  createRafThrottle,
  GRID_ROW_HEIGHT,
  shouldWindowRows,
  type GridWindow,
  type RafThrottle,
} from "../gridVirtual";
import {
  EMPTY_SELECTION,
  extendRangeSelection,
  extractSelectionResult,
  getRowSelectionSlice,
  getSelectedCells,
  getSelectionFocus,
  isCellInSelection,
  isMultiCellSelection,
  isMultiRowModifier,
  RANGE_EDGE_BOTTOM,
  RANGE_EDGE_TOP,
  reconcileSelection,
  sanitizeExportFileName,
  selectionsEqual,
  selectSingleCell,
  selectWholeRow,
  serializeSelectionToCsv,
  serializeSelectionToJson,
  serializeSelectionToTsv,
  shouldPreserveFullRows,
  summarizeSelection,
  toggleRowSelection,
  type GridSelectionState,
  type GridSelectionSummary,
} from "../gridSelection";

export type { GridSelectionSummary };

export type RowState = "deleted" | "inserted" | undefined;
export type RowPending = Readonly<Record<number, Cell | undefined>> | readonly (Cell | undefined)[];

export interface GridEditing {
  canEdit: (col: number) => boolean;
  /** Optional column-level NULL allowance (defaults to `canEdit(col)` when omitted). */
  canSetNull?: (col: number) => boolean;
  /** Pending value overriding the stored one, if any. */
  pending: (row: number, col: number) => Cell | undefined;
  /** Optional per-row pending slice whose identity only changes when that row's edits change. */
  pendingRow?: (row: number) => RowPending | undefined;
  /** Optional stable identity per row so deleting/shifting inserted rows never transfers edits across rows. */
  rowKey?: (row: number) => string | number;
  rowState: (row: number) => RowState;
  /** undefined restores the stored value (DEFAULT for a new row). */
  onChange: (row: number, col: number, value: Cell | undefined) => void;
  /** Optional staged delete handler for one or more selected rows (used by the grid context menu). */
  onDeleteRows?: (rows: readonly number[]) => void;
  /** Optional per-row delete guard (defaults to `rowState(r) !== "deleted"` when omitted). */
  canDeleteRow?: (row: number) => boolean;
}

export interface GridContextMenuContext {
  selection: GridSelectionState;
  summary: GridSelectionSummary;
  cell: Selection;
  columns: readonly string[];
}

export interface GridContextMenuExtraItem {
  id: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  danger?: boolean;
  group?: "copy" | "export" | "edit" | "filter" | "danger";
  onSelect: (context: GridContextMenuContext) => void;
}

export interface DataGridExportSelectionHandle {
  exportSelection: (format: ExportFormat) => Promise<void>;
}

export interface DataGridExportSelection {
  /** Base filename (e.g. table name or "result-1"), sanitized via sanitizeExportFileName. */
  fileNameBase?: string;
  /** Disables export triggers while the host view is loading or busy. */
  disabled?: boolean;
  /** Optional ref exposing the export trigger to host footer controls. */
  controllerRef?: RefObject<DataGridExportSelectionHandle | null>;
  /** Optional callback notified when an in-flight selection export starts or ends. */
  onExportingChange?: (exporting: boolean) => void;
}

export interface Selection {
  r: number;
  c: number;
}

interface EditTarget extends Selection {
  datasetKey: unknown;
  datasetGen: number;
  rowKey: string | number;
}

interface ActiveEditorHandle {
  datasetKey: unknown;
  datasetGen: number;
  rowKey: string | number;
  r: number;
  c: number;
  element: () => HTMLTextAreaElement | null;
  commit: (restoreFocus: boolean) => void;
}

const EMPTY_COLUMNS: readonly string[] = [];

// Stable per-column CSS variable style objects so GridRow's React.memo stays completely
// isolated from column resize drags and width changes.
const COL_CELL_STYLE_CACHE: CSSProperties[] = [];
function getColCellStyle(c: number): CSSProperties {
  if (!COL_CELL_STYLE_CACHE[c]) {
    COL_CELL_STYLE_CACHE[c] = {
      width: `var(--dg-col-${c})`,
      minWidth: `var(--dg-col-${c})`,
      maxWidth: `var(--dg-col-${c}, 360px)`,
    };
  }
  return COL_CELL_STYLE_CACHE[c];
}

interface ContextMenuState {
  x: number;
  y: number;
  cell: Selection;
}

interface Props {
  result: QueryResult;
  /** Column names to show when the result has no rows (and so no columns). */
  fallbackColumns?: string[];
  orderBy?: string;
  orderDesc?: boolean;
  onSort?: (column: string) => void;
  rowOffset?: number;
  editing?: GridEditing;
  selection?: { current: Selection | null; onChange: (sel: Selection | null) => void };
  onSelectionSummaryChange?: (summary: GridSelectionSummary) => void;
  hideCellDetails?: boolean;
  /** Selection resets when this changes (defaults to `result`). */
  resetKey?: unknown;
  emptyState?: ReactNode;
  /** Optional ref to the focusable grid tbody (e.g. for returning focus when a side drawer closes). */
  bodyRef?: RefObject<HTMLTableSectionElement | null>;
  /** Optional stable table scope for persisting column widths in localStorage. */
  columnWidthKey?: string;
  /** Optional table filter handler for the "Filter by value" context menu action. */
  onFilterByValue?: (column: string, value: Cell) => void;
  /** Optional per-cell predicate controlling whether "Filter by value" is enabled for a given column/value. */
  canFilterByValue?: (column: string, value: Cell) => boolean;
  /** Disables "Filter by value" while the host table is loading or busy. */
  filterByValueDisabled?: boolean;
  /** Opt-in frontend-only selection export (CSV/JSON) via native save dialog + write_sql_file. */
  exportSelection?: DataGridExportSelection;
  /** Extensibility seam for host views (e.g. export selection) to append context menu items. */
  contextMenuExtraItems?: (context: GridContextMenuContext) => readonly GridContextMenuExtraItem[];
}

function formatExportSelectionToast(summary: GridSelectionSummary, format: ExportFormat): string {
  if (summary.mode === "rows") {
    return format === "csv"
      ? tfPlural(summary.rowCount, "Exported {count} row as CSV", "Exported {count} rows as CSV", { count: summary.rowCount })
      : tfPlural(summary.rowCount, "Exported {count} row as JSON", "Exported {count} rows as JSON", { count: summary.rowCount });
  }
  if (summary.mode === "range") {
    return format === "csv"
      ? tf("Exported {rows}×{cols} cells as CSV", { rows: summary.rowCount, cols: summary.colCount })
      : tf("Exported {rows}×{cols} cells as JSON", { rows: summary.rowCount, cols: summary.colCount });
  }
  return format === "csv"
    ? tfPlural(summary.cellCount, "Exported {count} cell as CSV", "Exported {count} cells as CSV", { count: summary.cellCount })
    : tfPlural(summary.cellCount, "Exported {count} cell as JSON", "Exported {count} cells as JSON", { count: summary.cellCount });
}

export function ResultEmpty({ title, detail, action, illustrated }: {
  title: string;
  detail?: string;
  action?: ReactNode;
  illustrated?: boolean;
}) {
  return <div className={illustrated ? "grid-empty result-empty result-empty--illustrated" : "grid-empty result-empty"}>
    {illustrated && <img className="result-empty-illustration" src={emptyResultsArt} alt="" width={384} height={347} />}
    <div role="status">
      <strong>{title}</strong>
      {detail && <p className="muted">{detail}</p>}
    </div>
    {action}
  </div>;
}

function show(v: Cell | undefined): string {
  if (v === undefined) return "DEFAULT";
  if (v === null) return "NULL";
  if (typeof v === "boolean") return v ? "true" : "false";
  return String(v);
}

function stickyHeaderRect(vp: HTMLDivElement): DOMRect | null {
  const th = vp.querySelector("thead th.rownum") ?? vp.querySelector("thead th");
  return th ? th.getBoundingClientRect() : null;
}

function isCellVisibleInViewport(vp: HTMLDivElement, cell: HTMLTableCellElement): boolean {
  const vpRect = vp.getBoundingClientRect();
  const cellRect = cell.getBoundingClientRect();
  if (vpRect.width <= 0 || vpRect.height <= 0 || cellRect.width <= 0 || cellRect.height <= 0) return false;
  const thRect = stickyHeaderRect(vp);
  const visibleTop = thRect && thRect.height > 0 ? Math.max(vpRect.top, thRect.bottom) : vpRect.top;
  const visibleBottom = vpRect.top + vp.clientHeight;
  const rownumEl = cell.parentElement?.querySelector("td.rownum") ?? vp.querySelector("thead th.rownum");
  const rownumRect = rownumEl?.getBoundingClientRect();
  const visibleLeft = rownumRect && rownumRect.width > 0 ? Math.max(vpRect.left, rownumRect.right) : vpRect.left;
  const visibleRight = vpRect.left + vp.clientWidth;
  return (
    cellRect.top >= visibleTop - 1 &&
    cellRect.bottom <= visibleBottom + 1 &&
    cellRect.left >= visibleLeft - 1 &&
    cellRect.right <= visibleRight + 1
  );
}

function revealCellInViewport(vp: HTMLDivElement, cell: HTMLTableCellElement): boolean {
  const vpRect = vp.getBoundingClientRect();
  const cellRect = cell.getBoundingClientRect();
  if (vpRect.width <= 0 || vpRect.height <= 0 || cellRect.width <= 0 || cellRect.height <= 0) return false;

  const thRect = stickyHeaderRect(vp);
  const visibleTop = thRect && thRect.height > 0 ? Math.max(vpRect.top, thRect.bottom) : vpRect.top;
  const visibleBottom = vpRect.top + vp.clientHeight;
  const rownumEl = cell.parentElement?.querySelector("td.rownum") ?? vp.querySelector("thead th.rownum");
  const rownumRect = rownumEl?.getBoundingClientRect();
  const visibleLeft = rownumRect && rownumRect.width > 0 ? Math.max(vpRect.left, rownumRect.right) : vpRect.left;
  const visibleRight = vpRect.left + vp.clientWidth;

  const beforeTop = vp.scrollTop;
  if (cellRect.top < visibleTop) {
    vp.scrollTop = Math.max(0, vp.scrollTop - (visibleTop - cellRect.top));
  } else if (cellRect.bottom > visibleBottom) {
    vp.scrollTop = Math.max(0, vp.scrollTop + (cellRect.bottom - visibleBottom));
  }

  if (cellRect.left < visibleLeft) {
    vp.scrollLeft = Math.max(0, vp.scrollLeft - (visibleLeft - cellRect.left));
  } else if (cellRect.right > visibleRight) {
    vp.scrollLeft = Math.max(0, vp.scrollLeft + (cellRect.right - visibleRight));
  }

  return Math.abs(vp.scrollTop - beforeTop) > 0.5;
}

function CellEditor({ initial, label, r, c, datasetKey, datasetGen, rowKey, onDone, onTab, registerEditor }: {
  initial: Cell | undefined;
  label: string;
  r: number;
  c: number;
  datasetKey: unknown;
  datasetGen: number;
  rowKey: string | number;
  onDone: (v: Cell | undefined, restoreFocus: boolean) => void;
  onTab?: (v: Cell | undefined, direction: 1 | -1) => void;
  registerEditor?: (handle: ActiveEditorHandle | null, previous?: ActiveEditorHandle) => void;
}) {
  const init = initial === null || initial === undefined ? "" : String(initial);
  const [v, setV] = useState(init);
  const latestValue = useRef(v);
  latestValue.current = v;
  const touched = useRef(false);
  const finished = useRef(false);
  const resolveCommitValue = (value: string): Cell | undefined => {
    // Untouched Enter/Tab/Shift+Tab/blur never implicitly mutates NULL or DEFAULT into "".
    if (!touched.current) return undefined;
    if (value !== init) return value;
    if (initial === null || initial === undefined) return "";
    return undefined;
  };
  const finish = (value: Cell | undefined, restoreFocus: boolean) => {
    if (finished.current) return;
    finished.current = true;
    if (value === undefined) {
      onDone(undefined, restoreFocus);
      return;
    }
    onDone(resolveCommitValue(String(value)), restoreFocus);
  };
  const finishTab = (direction: 1 | -1) => {
    if (finished.current) return;
    finished.current = true;
    const committed = resolveCommitValue(latestValue.current);
    if (onTab) onTab(committed, direction);
    else onDone(committed, true);
  };
  const finishRef = useRef(finish);
  finishRef.current = finish;
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
    ref.current?.select();
  }, []);
  useEffect(() => {
    if (!registerEditor) return;
    const handle: ActiveEditorHandle = {
      datasetKey,
      datasetGen,
      rowKey,
      r,
      c,
      element: () => ref.current,
      commit: (restoreFocus: boolean) => finishRef.current(latestValue.current, restoreFocus),
    };
    registerEditor(handle);
    return () => registerEditor(null, handle);
  }, [registerEditor, datasetKey, datasetGen, rowKey, r, c]);
  return (
    <textarea
      ref={ref}
      className="cell-input"
      aria-label={label}
      value={v}
      rows={1}
      onInput={() => { touched.current = true; }}
      onChange={(e) => { touched.current = true; setV(e.target.value); }}
      onBlur={() => finish(latestValue.current, false)}
      onKeyDown={(e) => {
        // Enter saves, Shift/Alt+Enter inserts a newline, Tab/Shift+Tab commits and advances, Escape cancels.
        if (isImeKey(e.nativeEvent)) return;
        if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          e.stopPropagation();
          finishTab(e.shiftKey ? -1 : 1);
          return;
        }
        if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          finish(latestValue.current, true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          finish(undefined, true);
        }
        e.stopPropagation();
      }}
    />
  );
}

interface GridRowProps {
  r: number;
  row: Cell[];
  columns: readonly string[];
  rowNumber: string | number;
  rowState: RowState;
  rowPending: RowPending | undefined;
  pendingFn: ((row: number, col: number) => Cell | undefined) | undefined;
  selectedCol: number;
  rangeStartCol: number;
  rangeEndCol: number;
  rangeEdges: number;
  rowSelected: boolean;
  editingCol: number;
  editorDatasetKey: unknown;
  editorDatasetGen: number;
  editorRowKey: string | number | undefined;
  selectedCellRef: RefObject<HTMLTableCellElement | null>;
  onCellClick: (r: number, c: number, e: ReactMouseEvent<HTMLTableCellElement>) => void;
  onCellContextMenu: (r: number, c: number, e: ReactMouseEvent<HTMLTableCellElement>) => void;
  onRowNumClick: (r: number, e: ReactMouseEvent<HTMLTableCellElement>) => void;
  onStartEdit: (r: number, c: number) => void;
  onFinishEdit: (datasetKey: unknown, datasetGen: number, rowKey: string | number, r: number, c: number, value: Cell | undefined, focusGrid: boolean) => void;
  onTabEdit: (datasetKey: unknown, datasetGen: number, rowKey: string | number, r: number, c: number, value: Cell | undefined, direction: 1 | -1) => void;
  registerEditor: (handle: ActiveEditorHandle | null, previous?: ActiveEditorHandle) => void;
}

const GridRow = memo(function GridRow({
  r,
  row,
  columns,
  rowNumber,
  rowState,
  rowPending,
  pendingFn,
  selectedCol,
  rangeStartCol,
  rangeEndCol,
  rangeEdges,
  rowSelected,
  editingCol,
  editorDatasetKey,
  editorDatasetGen,
  editorRowKey,
  selectedCellRef,
  onCellClick,
  onCellContextMenu,
  onRowNumClick,
  onStartEdit,
  onFinishEdit,
  onTabEdit,
  registerEditor,
}: GridRowProps) {
  const rowHasRange = rowSelected || rangeStartCol >= 0;
  return (
    <tr
      aria-rowindex={r + 2}
      aria-selected={rowSelected || undefined}
      className={`${selectedCol >= 0 ? "sel-row" : ""} ${rowSelected ? "row-selected" : ""} ${rowState ? `row-${rowState}` : ""}`}
    >
      <td
        className={`rownum${rowHasRange ? " in-range" : ""}`}
        onClick={(e) => onRowNumClick(r, e)}
      >
        {rowNumber}
      </td>
      {row.map((stored, c) => {
        const pendingVal = rowPending !== undefined ? rowPending[c] : pendingFn?.(r, c);
        const dirty = pendingVal !== undefined;
        const v = dirty ? pendingVal : stored;
        const isEditing = editingCol === c;
        const isSelected = selectedCol === c;
        const isInRange = !rowSelected && rangeStartCol >= 0 && c >= rangeStartCol && c <= rangeEndCol;
        const isRangeTop = isInRange && (rangeEdges & RANGE_EDGE_TOP) !== 0;
        const isRangeBottom = isInRange && (rangeEdges & RANGE_EDGE_BOTTOM) !== 0;
        const isRangeLeft = isInRange && c === rangeStartCol;
        const isRangeRight = isInRange && c === rangeEndCol;
        const rk = editorRowKey ?? r;
        return (
          <td
            key={c}
            ref={isSelected ? selectedCellRef : undefined}
            style={getColCellStyle(c)}
            aria-selected={isSelected || isInRange || rowSelected || undefined}
            className={`${v == null ? "null" : typeof v === "number" ? "num" : typeof v === "boolean" ? "bool" : ""} ${isSelected ? "sel" : ""} ${isInRange ? "in-range" : ""} ${isRangeTop ? "range-top" : ""} ${isRangeBottom ? "range-bottom" : ""} ${isRangeLeft ? "range-left" : ""} ${isRangeRight ? "range-right" : ""} ${dirty ? "dirty" : ""} ${isEditing ? "editing" : ""}`}
            onClick={(e) => { if (!isEditing) onCellClick(r, c, e); }}
            onContextMenu={(e) => {
              if (isEditing) return;
              if (e.target instanceof Element && e.target.closest(".cell-input, input, textarea, [contenteditable='true']")) return;
              onCellContextMenu(r, c, e);
            }}
            onDoubleClick={() => onStartEdit(r, c)}
            title={typeof v === "string" && v.length > 60 ? v.slice(0, 500) : undefined}
          >
            {isEditing ? (
              <CellEditor
                key={`${editorDatasetGen}:${rk}:${c}`}
                initial={v}
                label={columns[c]}
                r={r}
                c={c}
                datasetKey={editorDatasetKey}
                datasetGen={editorDatasetGen}
                rowKey={rk}
                registerEditor={registerEditor}
                onDone={(nv, focusGrid) => onFinishEdit(editorDatasetKey, editorDatasetGen, rk, r, c, nv, focusGrid)}
                onTab={(nv, direction) => onTabEdit(editorDatasetKey, editorDatasetGen, rk, r, c, nv, direction)}
              />
            ) : v == null ? (
              <span className="cell-null-pill">{show(v)}</span>
            ) : (
              show(v).slice(0, 200)
            )}
          </td>
        );
      })}
    </tr>
  );
});

function clearNativeSelection(): void {
  const docSel = window.getSelection();
  if (docSel && !docSel.isCollapsed) docSel.removeAllRanges();
}

export function DataGrid({
  result,
  fallbackColumns,
  orderBy,
  orderDesc,
  onSort,
  rowOffset = 0,
  editing,
  selection,
  onSelectionSummaryChange,
  hideCellDetails,
  resetKey,
  emptyState,
  bodyRef,
  columnWidthKey,
  onFilterByValue,
  canFilterByValue,
  filterByValueDisabled,
  exportSelection,
  contextMenuExtraItems,
}: Props) {
  // Subscribe to settings so language changes update localized labels and controls immediately.
  useSettings();
  const toast = useToast();
  const [localSelection, setLocalSelection] = useState<Selection | null>(null);
  const [multiSel, setMultiSel] = useState<GridSelectionState>(EMPTY_SELECTION);
  const columns = result.columns.length ? result.columns : (fallbackColumns ?? EMPTY_COLUMNS);
  const columnsSig = columns.join("\0");
  const columnKeyAt = useCallback(
    (colIndex: number, colName: string) => (columnWidthKey ? colName : `${colIndex}\0${colName}`),
    [columnWidthKey],
  );
  const [colWidths, setColWidths] = useState<Record<string, number>>(() =>
    columnWidthKey ? readTableColumnWidths(columnWidthKey, columns) : emptyColumnWidths(),
  );
  const colWidthsRef = useRef(colWidths);
  colWidthsRef.current = colWidths;
  const [measuredColWidths, setMeasuredColWidths] = useState<Record<number, number>>({});
  const [resizingCol, setResizingCol] = useState<number | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [exportingSelection, setExportingSelection] = useState(false);
  const exportingSelectionRef = useRef(false);
  const mountedRef = useRef(true);
  const exportSelectionRef = useRef(exportSelection);
  exportSelectionRef.current = exportSelection;
  const columnsRef = useRef(columns);
  columnsRef.current = columns;
  const [keyboardMenuTick, setKeyboardMenuTick] = useState(0);
  const pendingKeyboardMenuRef = useRef<Selection | null>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const headerCellRefs = useRef<(HTMLTableCellElement | null)[]>([]);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const suppressSortClickRef = useRef(false);
  const suppressClickCleanupRef = useRef<(() => void) | null>(null);
  const prevColumnWidthKeyRef = useRef(columnWidthKey);
  const prevColumnsSigRef = useRef(columnsSig);
  const rawSel = selection ? selection.current : localSelection;
  const rawSelRef = useRef(rawSel);
  rawSelRef.current = rawSel;
  const selfEmittedRef = useRef<{ focus: Selection | null; prevRaw: Selection | null } | null>(null);
  const effectiveSel = useMemo(
    () => reconcileSelection(multiSel, !!selection, rawSel, result.rows.length, columns.length),
    [multiSel, selection, rawSel, result.rows.length, columns.length],
  );
  const effectiveSelRef = useRef(effectiveSel);
  effectiveSelRef.current = effectiveSel;

  const sel = getSelectionFocus(effectiveSel);
  const selRef = useRef(sel);
  selRef.current = sel;
  const setSel = selection?.onChange ?? setLocalSelection;
  const setSelRef = useRef(setSel);
  setSelRef.current = setSel;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const datasetKey = resetKey ?? result;
  const currentDatasetKeyRef = useRef(datasetKey);
  currentDatasetKeyRef.current = datasetKey;
  const datasetGenRef = useRef(0);
  const rowCountRef = useRef(result.rows.length);
  rowCountRef.current = result.rows.length;
  const colCountRef = useRef(columns.length);
  colCountRef.current = columns.length;
  const pointerFocusingRef = useRef(false);

  const applySelection = useCallback((next: GridSelectionState) => {
    const focus = getSelectionFocus(next);
    selfEmittedRef.current = { focus, prevRaw: rawSelRef.current };
    effectiveSelRef.current = next;
    setMultiSel(next);
    selRef.current = focus;
    setSelRef.current(focus);
  }, []);

  // Persist clearing/clamping of internal multiSel whenever external controlled focus clears/diverges
  // or row/column bounds shrink, so stale ranges or rows can never resurrect on coordinate reuse.
  useLayoutEffect(() => {
    const pending = selfEmittedRef.current;
    if (pending) {
      const sameCoord = (a: Selection | null, b: Selection | null) =>
        (!a && !b) || (!!a && !!b && a.r === b.r && a.c === b.c);
      const rawMatchesEmitted = sameCoord(pending.focus, rawSel);
      const rawStillPrev = sameCoord(pending.prevRaw, rawSel);
      if (rawMatchesEmitted) {
        selfEmittedRef.current = null;
      } else if (selection && !rawStillPrev) {
        selfEmittedRef.current = null;
      } else if (selection && rawStillPrev) {
        return;
      } else {
        selfEmittedRef.current = null;
      }
    }
    if (!selectionsEqual(multiSel, effectiveSel)) {
      effectiveSelRef.current = effectiveSel;
      setMultiSel(effectiveSel);
      if (!selection) {
        const nextFocus = getSelectionFocus(effectiveSel);
        selRef.current = nextFocus;
        setLocalSelection(nextFocus);
      }
    }
  }, [multiSel, effectiveSel, rawSel, selection]);

  const selectionSummary = useMemo(
    () => summarizeSelection(effectiveSel, columns.length),
    [effectiveSel, columns.length],
  );
  const onSelectionSummaryChangeRef = useRef(onSelectionSummaryChange);
  onSelectionSummaryChangeRef.current = onSelectionSummaryChange;
  const lastSummarySigRef = useRef("");
  useLayoutEffect(() => {
    const cb = onSelectionSummaryChangeRef.current;
    if (!cb) return;
    const colRangeSig = selectionSummary.colRange
      ? `${selectionSummary.colRange.start}-${selectionSummary.colRange.end}`
      : "";
    const sig = `${selectionSummary.mode}:${selectionSummary.rowCount}:${selectionSummary.colCount}:${selectionSummary.cellCount}:${colRangeSig}:${selectionSummary.selectedRows.join(",")}`;
    if (sig === lastSummarySigRef.current) return;
    lastSummarySigRef.current = sig;
    cb(selectionSummary);
  }, [selectionSummary]);

  const rowKeyAt = (r: number): string | number => (editing?.rowKey ? editing.rowKey(r) : r);
  const [editCell, setEditCell] = useState<EditTarget | null>(null);
  const editRowStillValid =
    !!editCell &&
    Object.is(editCell.datasetKey, datasetKey) &&
    editCell.r < result.rows.length &&
    editCell.c < columns.length &&
    rowKeyAt(editCell.r) === editCell.rowKey &&
    editing?.rowState(editCell.r) !== "deleted";
  const activeEdit = editRowStillValid ? editCell : null;
  const editCellRef = useRef<EditTarget | null>(activeEdit);
  editCellRef.current = activeEdit;
  const activeEditorRef = useRef<ActiveEditorHandle | null>(null);
  const gridBody = useRef<HTMLTableSectionElement>(null);
  const attachGridBody = useCallback((node: HTMLTableSectionElement | null) => {
    gridBody.current = node;
    if (bodyRef) bodyRef.current = node;
  }, [bodyRef]);
  const selectedCell = useRef<HTMLTableCellElement>(null);
  const restoreFocus = useRef(false);
  const revealCell = useRef(false);

  const viewport = useRef<HTMLDivElement>(null);
  const windowed = shouldWindowRows(result.rows.length);
  const [windowRows, setWindowRows] = useState<GridWindow>({ start: 0, count: 48 });

  const measure = useCallback((el: HTMLDivElement, evictEditor = false) => {
    const next = computeGridWindow(el.scrollTop, el.clientHeight, GRID_ROW_HEIGHT);
    if (evictEditor) {
      const currentEdit = editCellRef.current;
      const handle = activeEditorRef.current;
      const currentSel = selRef.current;
      const revealingActiveEdit =
        revealCell.current && !!currentEdit && currentSel?.r === currentEdit.r && currentSel?.c === currentEdit.c;
      const latestRowKey = currentEdit
        ? (editingRef.current?.rowKey ? editingRef.current.rowKey(currentEdit.r) : currentEdit.r)
        : undefined;
      if (
        currentEdit &&
        handle &&
        !revealingActiveEdit &&
        Object.is(currentEdit.datasetKey, currentDatasetKeyRef.current) &&
        Object.is(handle.datasetKey, currentDatasetKeyRef.current) &&
        handle.datasetGen === datasetGenRef.current &&
        handle.rowKey === currentEdit.rowKey &&
        latestRowKey === currentEdit.rowKey &&
        editingRef.current?.rowState(currentEdit.r) !== "deleted" &&
        (currentEdit.r < next.start || currentEdit.r >= next.start + next.count)
      ) {
        const editorEl = handle.element();
        const editorHadFocus =
          !!editorEl && (document.activeElement === editorEl || editorEl.contains(document.activeElement));
        handle.commit(editorHadFocus);
      }
    }
    setWindowRows((old) => (old.start === next.start && old.count === next.count ? old : next));
  }, []);

  const scrollThrottle = useRef<RafThrottle | null>(null);
  const scheduleMeasure = useCallback(() => {
    if (!scrollThrottle.current) {
      scrollThrottle.current = createRafThrottle(() => {
        if (viewport.current) measure(viewport.current, true);
      });
    }
    scrollThrottle.current.trigger();
  }, [measure]);

  useEffect(() => {
    return () => {
      scrollThrottle.current?.cancel();
    };
  }, [windowed]);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
      suppressClickCleanupRef.current?.();
      suppressClickCleanupRef.current = null;
      suppressSortClickRef.current = false;
    };
  }, []);

  // Sync persisted column widths when table scope or column schema changes.
  useLayoutEffect(() => {
    const scopeChanged = prevColumnWidthKeyRef.current !== columnWidthKey;
    const colsChanged = prevColumnsSigRef.current !== columnsSig;
    if (scopeChanged || colsChanged) {
      prevColumnWidthKeyRef.current = columnWidthKey;
      prevColumnsSigRef.current = columnsSig;
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    }
    headerCellRefs.current.length = columns.length;
    if (columnWidthKey) {
      const next = readTableColumnWidths(columnWidthKey, columns);
      colWidthsRef.current = next;
      setColWidths(next);
    } else if (scopeChanged) {
      const empty = emptyColumnWidths();
      colWidthsRef.current = empty;
      setColWidths(empty);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columnWidthKey, columnsSig]);

  // Measure rendered header widths for accurate aria-valuenow on column resize separators.
  useLayoutEffect(() => {
    if (!columns.length) return;
    const next: Record<number, number> = {};
    for (let i = 0; i < columns.length; i++) {
      const w = headerCellRefs.current[i]?.getBoundingClientRect().width;
      if (w && w > 0) next[i] = Math.round(w);
    }
    setMeasuredColWidths((prev) => {
      const keys = Object.keys(next);
      if (keys.length === Object.keys(prev).length && keys.every((k) => prev[Number(k)] === next[Number(k)])) {
        return prev;
      }
      return next;
    });
  }, [columnsSig, colWidths, columns.length]);

  // Reset scroll, selection (uncontrolled), and active editor synchronously on dataset replacement
  // before measuring the new window, so a stale editor can never write into the replacement dataset.
  useLayoutEffect(() => {
    datasetGenRef.current += 1;
    selfEmittedRef.current = null;
    activeEditorRef.current = null;
    editCellRef.current = null;
    restoreFocus.current = false;
    pendingKeyboardMenuRef.current = null;
    resizeCleanupRef.current?.();
    resizeCleanupRef.current = null;
    setContextMenu(null);
    if (!columnWidthKey) {
      const empty = emptyColumnWidths();
      colWidthsRef.current = empty;
      setColWidths(empty);
    }
    scrollThrottle.current?.cancel();
    const el = viewport.current;
    if (el) {
      el.scrollTop = 0;
      if (windowed) measure(el, false);
    }
    if (!selection) {
      const next = gridBody.current === document.activeElement && result.rows.length && columns.length
        ? selectSingleCell(0, 0, result.rows.length, columns.length)
        : EMPTY_SELECTION;
      effectiveSelRef.current = next;
      setMultiSel(next);
      setLocalSelection(getSelectionFocus(next));
    } else {
      effectiveSelRef.current = EMPTY_SELECTION;
      setMultiSel(EMPTY_SELECTION);
    }
    setEditCell(null);
    // Reset only when dataset identity changes, not when toggling windowed via row inserts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [datasetKey]);

  // Clear stale edit coordinates when a row is deleted/shifted/removed under the same resetKey,
  // and recover the virtual window if the dataset shrinks past the current start offset.
  useLayoutEffect(() => {
    if (editCell && !editRowStillValid) {
      activeEditorRef.current = null;
      editCellRef.current = null;
      setEditCell(null);
    }
    const el = viewport.current;
    if (el && windowed && windowRows.start >= result.rows.length && result.rows.length > 0) {
      measure(el, false);
    }
  }, [editCell, editRowStillValid, result.rows.length, windowed, windowRows.start, measure]);

  // When selection jumps to a different cell in the same valid dataset (for example clicking "+ Row"
  // or navigating from RowDetails without prior blur), commit the still-valid active editor once
  // and clear editCell before any reveal scroll unmounts the edited row.
  useLayoutEffect(() => {
    if (!activeEdit || !sel) return;
    if (sel.r === activeEdit.r && sel.c === activeEdit.c) return;
    const handle = activeEditorRef.current;
    const latestRowKey = editingRef.current?.rowKey ? editingRef.current.rowKey(activeEdit.r) : activeEdit.r;
    if (
      handle &&
      Object.is(handle.datasetKey, currentDatasetKeyRef.current) &&
      handle.datasetGen === datasetGenRef.current &&
      handle.rowKey === activeEdit.rowKey &&
      latestRowKey === activeEdit.rowKey &&
      handle.r === activeEdit.r &&
      handle.c === activeEdit.c &&
      editingRef.current?.rowState(activeEdit.r) !== "deleted"
    ) {
      handle.commit(false);
    } else {
      activeEditorRef.current = null;
      editCellRef.current = null;
      setEditCell(null);
    }
  }, [sel, activeEdit]);

  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el || !windowed) return;
    measure(el, false);
    const observer = new ResizeObserver(() => scheduleMeasure());
    observer.observe(el);
    return () => {
      observer.disconnect();
      scrollThrottle.current?.cancel();
    };
  }, [windowed, measure, scheduleMeasure]);

  const { firstRow, endRow } = windowed
    ? clampGridWindow(windowRows, result.rows.length)
    : { firstRow: 0, endRow: result.rows.length };
  const spacer = (count: number) => count > 0 && (
    <tr className="grid-spacer" aria-hidden="true">
      <td className="grid-spacer-cell" colSpan={columns.length + 1} style={{ height: count * GRID_ROW_HEIGHT }} />
    </tr>
  );

  const focusGridBodyFromPointer = useCallback(() => {
    pointerFocusingRef.current = true;
    try {
      gridBody.current?.focus({ preventScroll: true });
    } finally {
      pointerFocusingRef.current = false;
    }
  }, []);

  const commitColumnWidth = useCallback(
    (colIndex: number, colName: string, nextWidth: number | null) => {
      const key = columnKeyAt(colIndex, colName);
      const current = colWidthsRef.current;
      let next: Record<string, number>;
      if (nextWidth === null) {
        if (!Object.prototype.hasOwnProperty.call(current, key)) return;
        next = Object.assign(emptyColumnWidths(), current);
        delete next[key];
      } else {
        const clamped = clampColumnWidth(nextWidth);
        if (clamped === null || (Object.prototype.hasOwnProperty.call(current, key) && current[key] === clamped)) return;
        next = Object.assign(emptyColumnWidths(), current);
        next[key] = clamped;
      }
      colWidthsRef.current = next;
      setColWidths(next);
      if (columnWidthKey) {
        writeTableColumnWidths(columnWidthKey, next);
      }
    },
    [columnKeyAt, columnWidthKey],
  );

  const measureCurrentColumnWidth = useCallback(
    (colIndex: number, colName: string): number => {
      const key = columnKeyAt(colIndex, colName);
      if (Object.prototype.hasOwnProperty.call(colWidthsRef.current, key)) return colWidthsRef.current[key];
      const domWidth = headerCellRefs.current[colIndex]?.getBoundingClientRect().width;
      const clamped = clampColumnWidth(domWidth);
      return clamped ?? 120;
    },
    [columnKeyAt],
  );

  const adjustColumnWidthBy = useCallback(
    (colIndex: number, colName: string, delta: number) => {
      const base = measureCurrentColumnWidth(colIndex, colName);
      commitColumnWidth(colIndex, colName, base + delta);
    },
    [measureCurrentColumnWidth, commitColumnWidth],
  );

  const startColumnResize = useCallback(
    (colIndex: number, colName: string, event: ReactMouseEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      // preventDefault keeps active CellEditor focused and prevents native text selection.
      event.preventDefault();
      event.stopPropagation();
      clearNativeSelection();

      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
      suppressClickCleanupRef.current?.();
      suppressClickCleanupRef.current = null;

      const startX = event.clientX;
      const startWidth = measureCurrentColumnWidth(colIndex, colName);
      let latestWidth = startWidth;
      const cssVar = `--dg-col-${colIndex}`;

      suppressSortClickRef.current = true;
      setResizingCol(colIndex);

      const suppressNextClick = (clickEvent: MouseEvent) => {
        if (clickEvent.target instanceof Node && tableRef.current?.tHead?.contains(clickEvent.target)) {
          clickEvent.preventDefault();
          clickEvent.stopPropagation();
          suppressClickCleanupRef.current?.();
        }
      };

      const restoreCssVar = () => {
        const key = columnKeyAt(colIndex, colName);
        if (Object.prototype.hasOwnProperty.call(colWidthsRef.current, key)) {
          tableRef.current?.style.setProperty(cssVar, `${colWidthsRef.current[key]}px`);
        } else {
          tableRef.current?.style.removeProperty(cssVar);
        }
      };

      const onMouseMove = (moveEvent: MouseEvent) => {
        const clamped = clampColumnWidth(startWidth + (moveEvent.clientX - startX));
        if (clamped === null || clamped === latestWidth) return;
        latestWidth = clamped;
        tableRef.current?.style.setProperty(cssVar, `${clamped}px`);
      };

      let ended = false;
      const cleanup = (commit: boolean) => {
        if (ended) return;
        ended = true;
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("blur", onCancel);
        resizeCleanupRef.current = null;
        setResizingCol((cur) => (cur === colIndex ? null : cur));
        if (commit && latestWidth !== startWidth) {
          commitColumnWidth(colIndex, colName, latestWidth);
        } else {
          restoreCssVar();
        }
        window.addEventListener("click", suppressNextClick, true);
        const timer = window.setTimeout(() => {
          suppressClickCleanupRef.current?.();
        }, 0);
        suppressClickCleanupRef.current = () => {
          window.clearTimeout(timer);
          window.removeEventListener("click", suppressNextClick, true);
          suppressSortClickRef.current = false;
          suppressClickCleanupRef.current = null;
        };
      };

      const onMouseUp = () => cleanup(true);
      const onCancel = () => cleanup(false);

      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("blur", onCancel);
      resizeCleanupRef.current = () => {
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("blur", onCancel);
        ended = true;
        restoreCssVar();
        setResizingCol((cur) => (cur === colIndex ? null : cur));
        suppressSortClickRef.current = false;
        suppressClickCleanupRef.current?.();
      };
    },
    [measureCurrentColumnWidth, commitColumnWidth, columnKeyAt],
  );

  const handleResizeKeyDown = useCallback(
    (colIndex: number, colName: string, event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (isImeKey(event.nativeEvent) || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        adjustColumnWidthBy(colIndex, colName, event.shiftKey ? GRID_COL_LARGE_STEP : GRID_COL_STEP);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        adjustColumnWidthBy(colIndex, colName, -(event.shiftKey ? GRID_COL_LARGE_STEP : GRID_COL_STEP));
      } else if (event.key === "Home" || event.key === "Enter" || event.key === "0" || event.code === "Digit0") {
        event.preventDefault();
        event.stopPropagation();
        commitColumnWidth(colIndex, colName, null);
      }
    },
    [adjustColumnWidthBy, commitColumnWidth],
  );

  const handleCellContextMenu = useCallback(
    (r: number, c: number, e: ReactMouseEvent<HTMLTableCellElement>) => {
      e.preventDefault();
      e.stopPropagation();
      pendingKeyboardMenuRef.current = null;
      const totalRows = rowCountRef.current;
      const totalCols = colCountRef.current;
      if (r < 0 || r >= totalRows || c < 0 || c >= totalCols) return;
      const cur = effectiveSelRef.current;
      if (!isCellInSelection(cur, r, c, totalCols)) {
        applySelection(selectSingleCell(r, c, totalRows, totalCols));
      }
      setContextMenu({ x: e.clientX, y: e.clientY, cell: { r, c } });
    },
    [applySelection],
  );

  const closeContextMenu = useCallback(
    (shouldRestoreFocus: boolean) => {
      setContextMenu(null);
      if (shouldRestoreFocus) {
        focusGridBodyFromPointer();
      }
    },
    [focusGridBodyFromPointer],
  );

  const handleCellClick = useCallback((r: number, c: number, e: ReactMouseEvent<HTMLTableCellElement>) => {
    pendingKeyboardMenuRef.current = null;
    focusGridBodyFromPointer();
    clearNativeSelection();
    const totalRows = rowCountRef.current;
    const totalCols = colCountRef.current;
    if (e.shiftKey) {
      applySelection(extendRangeSelection(effectiveSelRef.current, r, c, totalRows, totalCols, false));
    } else if (isMultiRowModifier(e)) {
      const next = toggleRowSelection(effectiveSelRef.current, r, c, totalRows, totalCols);
      const nextFocus = getSelectionFocus(next);
      // One-shot reveal when deselecting the clicked row falls focus back to another (possibly offscreen) row.
      if (nextFocus && nextFocus.r !== r) revealCell.current = true;
      applySelection(next);
    } else {
      applySelection(selectSingleCell(r, c, totalRows, totalCols));
    }
  }, [focusGridBodyFromPointer, applySelection]);

  const handleRowNumClick = useCallback((r: number, e: ReactMouseEvent<HTMLTableCellElement>) => {
    pendingKeyboardMenuRef.current = null;
    focusGridBodyFromPointer();
    clearNativeSelection();
    const totalRows = rowCountRef.current;
    const totalCols = colCountRef.current;
    if (e.shiftKey) {
      applySelection(extendRangeSelection(effectiveSelRef.current, r, 0, totalRows, totalCols, true));
    } else if (isMultiRowModifier(e)) {
      const next = toggleRowSelection(effectiveSelRef.current, r, 0, totalRows, totalCols);
      const nextFocus = getSelectionFocus(next);
      if (nextFocus && nextFocus.r !== r) revealCell.current = true;
      applySelection(next);
    } else {
      applySelection(selectWholeRow(r, totalRows, totalCols));
    }
  }, [focusGridBodyFromPointer, applySelection]);

  const startEdit = useCallback((r: number, c: number) => {
    const ed = editingRef.current;
    if (!ed || !ed.canEdit(c) || ed.rowState(r) === "deleted") return;
    revealCell.current = true;
    applySelection(selectSingleCell(r, c, rowCountRef.current, colCountRef.current));
    const target: EditTarget = {
      r,
      c,
      datasetKey: currentDatasetKeyRef.current,
      datasetGen: datasetGenRef.current,
      rowKey: ed.rowKey ? ed.rowKey(r) : r,
    };
    editCellRef.current = target;
    setEditCell(target);
  }, [applySelection]);

  const finishEdit = useCallback((editorDatasetKey: unknown, editorDatasetGen: number, editorRowKey: string | number, r: number, c: number, nv: Cell | undefined, focusGrid: boolean) => {
    const latestRowKey = editingRef.current?.rowKey ? editingRef.current.rowKey(r) : r;
    if (
      !Object.is(editorDatasetKey, currentDatasetKeyRef.current) ||
      editorDatasetGen !== datasetGenRef.current ||
      r >= rowCountRef.current ||
      latestRowKey !== editorRowKey ||
      editingRef.current?.rowState(r) === "deleted"
    ) {
      return;
    }
    restoreFocus.current = focusGrid;
    editCellRef.current = null;
    setEditCell(null);
    if (nv !== undefined && editingRef.current) editingRef.current.onChange(r, c, nv);
  }, []);

  const findAdjacentEditableCell = useCallback((r: number, c: number, direction: 1 | -1): Selection | null => {
    const ed = editingRef.current;
    const totalRows = rowCountRef.current;
    const totalCols = colCountRef.current;
    if (!ed || totalRows <= 0 || totalCols <= 0) return null;
    let nr = r;
    let nc = c + direction;
    while (nr >= 0 && nr < totalRows) {
      if (ed.rowState(nr) !== "deleted") {
        while (nc >= 0 && nc < totalCols) {
          if (ed.canEdit(nc)) return { r: nr, c: nc };
          nc += direction;
        }
      }
      nr += direction;
      nc = direction === 1 ? 0 : totalCols - 1;
    }
    return null;
  }, []);

  const tabEdit = useCallback((editorDatasetKey: unknown, editorDatasetGen: number, editorRowKey: string | number, r: number, c: number, nv: Cell | undefined, direction: 1 | -1) => {
    const ed = editingRef.current;
    const latestRowKey = ed?.rowKey ? ed.rowKey(r) : r;
    if (
      !ed ||
      !Object.is(editorDatasetKey, currentDatasetKeyRef.current) ||
      editorDatasetGen !== datasetGenRef.current ||
      r >= rowCountRef.current ||
      latestRowKey !== editorRowKey ||
      ed.rowState(r) === "deleted"
    ) {
      return;
    }
    if (nv !== undefined) ed.onChange(r, c, nv);
    const next = findAdjacentEditableCell(r, c, direction);
    activeEditorRef.current = null;
    if (!next) {
      restoreFocus.current = true;
      editCellRef.current = null;
      setEditCell(null);
      return;
    }
    restoreFocus.current = false;
    revealCell.current = true;
    const target: EditTarget = {
      r: next.r,
      c: next.c,
      datasetKey: currentDatasetKeyRef.current,
      datasetGen: datasetGenRef.current,
      rowKey: ed.rowKey ? ed.rowKey(next.r) : next.r,
    };
    editCellRef.current = target;
    applySelection(selectSingleCell(next.r, next.c, rowCountRef.current, colCountRef.current));
    setEditCell(target);
  }, [findAdjacentEditableCell, applySelection]);

  const registerEditor = useCallback((handle: ActiveEditorHandle | null, previous?: ActiveEditorHandle) => {
    if (handle) {
      activeEditorRef.current = handle;
    } else if (!previous || activeEditorRef.current === previous) {
      activeEditorRef.current = null;
    }
  }, []);

  // Follow changes from the row panel, but let the user scroll the virtual
  // grid away from the selection without snapping back on every render.
  const controlledCell = selection?.current;
  useLayoutEffect(() => {
    if (controlledCell) revealCell.current = true;
  }, [controlledCell, hideCellDetails]);

  const hasSel = sel !== null && sel.r < result.rows.length;

  useLayoutEffect(() => {
    if (restoreFocus.current && !activeEdit) {
      restoreFocus.current = false;
      const active = document.activeElement;
      // Only restore focus to tbody if focus fell back to document/body or remained inside the grid;
      // never steal focus if an external control (e.g. page-size input) took focus in the same frame.
      const focusLostOrInsideGrid =
        !active ||
        active === document.body ||
        active === document.documentElement ||
        (!!gridBody.current && gridBody.current.contains(active));
      if (focusLostOrInsideGrid) {
        gridBody.current?.focus({ preventScroll: true });
      }
    }
  }, [activeEdit]);

  // Reveal the whole cell before CellEditor focuses and selects its text.
  // In WebKit a short selection can leave most of a wide cell offscreen.
  useLayoutEffect(() => {
    if (revealCell.current) {
      if (windowed && hasSel && sel && (sel.r < firstRow || sel.r >= endRow || !selectedCell.current) && viewport.current) {
        const vp = viewport.current;
        const thRect = stickyHeaderRect(vp);
        const headerHeight = thRect && thRect.height > 0 ? thRect.height : GRID_ROW_HEIGHT;
        const visibleBodyHeight = Math.max(GRID_ROW_HEIGHT, vp.clientHeight - headerHeight);
        const rowTop = sel.r * GRID_ROW_HEIGHT;
        const rowBottom = rowTop + GRID_ROW_HEIGHT;
        if (vp.clientHeight <= 0 || rowTop < vp.scrollTop) {
          vp.scrollTop = rowTop;
        } else if (rowBottom > vp.scrollTop + visibleBodyHeight) {
          vp.scrollTop = Math.max(0, rowBottom - visibleBodyHeight);
        }
        measure(vp, false);
        return;
      }
      revealCell.current = false;
      if (viewport.current && selectedCell.current) {
        const scrolledY = revealCellInViewport(viewport.current, selectedCell.current);
        if (windowed && scrolledY) measure(viewport.current, false);
      }
    }
  }, [activeEdit, sel, hasSel, firstRow, endRow, windowed, hideCellDetails, measure]);

  useLayoutEffect(() => {
    const pendingTarget = pendingKeyboardMenuRef.current;
    if (!pendingTarget) return;
    if (
      pendingTarget.r < 0 ||
      pendingTarget.r >= result.rows.length ||
      pendingTarget.c < 0 ||
      pendingTarget.c >= columns.length
    ) {
      pendingKeyboardMenuRef.current = null;
      return;
    }
    if (!hasSel || !sel) return;
    if (sel.r !== pendingTarget.r || sel.c !== pendingTarget.c) {
      pendingKeyboardMenuRef.current = null;
      return;
    }
    const vp = viewport.current;
    if (windowed && vp && (sel.r < firstRow || sel.r >= endRow || !selectedCell.current)) {
      const thRect = stickyHeaderRect(vp);
      const headerHeight = thRect && thRect.height > 0 ? thRect.height : GRID_ROW_HEIGHT;
      const visibleBodyHeight = Math.max(GRID_ROW_HEIGHT, vp.clientHeight - headerHeight);
      const rowTop = sel.r * GRID_ROW_HEIGHT;
      const rowBottom = rowTop + GRID_ROW_HEIGHT;
      if (vp.clientHeight <= 0 || rowTop < vp.scrollTop) {
        vp.scrollTop = rowTop;
      } else if (rowBottom > vp.scrollTop + visibleBodyHeight) {
        vp.scrollTop = Math.max(0, rowBottom - visibleBodyHeight);
      }
      const nextWindow = computeGridWindow(vp.scrollTop, vp.clientHeight, GRID_ROW_HEIGHT);
      if (nextWindow.start !== windowRows.start || nextWindow.count !== windowRows.count) {
        measure(vp, false);
        return;
      }
      pendingKeyboardMenuRef.current = null;
      return;
    }
    const cellEl =
      selectedCell.current ??
      gridBody.current?.querySelector<HTMLTableCellElement>(
        `tr[aria-rowindex="${pendingTarget.r + 2}"] td:nth-child(${pendingTarget.c + 2})`,
      );
    if (vp && cellEl && revealCell.current) {
      revealCell.current = false;
      const scrolledY = revealCellInViewport(vp, cellEl);
      if (windowed && scrolledY) {
        measure(vp, false);
      }
    }
    pendingKeyboardMenuRef.current = null;
    const cellRect = cellEl?.getBoundingClientRect();
    const vpRect = vp?.getBoundingClientRect();
    const x =
      cellRect && cellRect.width > 0
        ? Math.round(cellRect.left + Math.min(cellRect.width * 0.5, 24))
        : Math.round((vpRect?.left ?? 16) + 48);
    const y =
      cellRect && cellRect.height > 0
        ? Math.round(cellRect.bottom + 2)
        : Math.round((vpRect?.top ?? 16) + 36);
    setContextMenu({ x, y, cell: pendingTarget });
  }, [sel, hasSel, firstRow, endRow, windowed, windowRows.start, windowRows.count, result.rows.length, columns.length, keyboardMenuTick, measure]);

  const valueAt = (r: number, c: number): Cell | undefined => {
    const p = editing?.pending(r, c);
    if (p !== undefined) return p;
    return result.rows[r]?.[c];
  };
  const valueAtRef = useRef(valueAt);
  valueAtRef.current = valueAt;
  const selected = hasSel && sel ? valueAt(sel.r, sel.c) : undefined;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (exportingSelectionRef.current) {
        exportSelectionRef.current?.onExportingChange?.(false);
      }
    };
  }, []);

  const runExportSelection = useCallback(
    async (format: ExportFormat) => {
      const cfg = exportSelectionRef.current;
      if (!mountedRef.current || !cfg || cfg.disabled || exportingSelectionRef.current) return;
      const currentSel = effectiveSelRef.current;
      const currentCols = columnsRef.current;
      const currentRowCount = rowCountRef.current;
      if (!currentCols.length || !currentRowCount) return;

      // Capture an immutable snapshot synchronously before awaiting the native save dialog so
      // later dataset refreshes, table switches, or selection mutations cannot corrupt the file,
      // while deferring serialization until after a valid save path is confirmed.
      const summary = summarizeSelection(currentSel, currentCols.length);
      if (summary.cellCount === 0) return;
      const currentEditing = editingRef.current;
      const includeRow = currentEditing
        ? (r: number) => currentEditing.rowState(r) !== "deleted"
        : undefined;
      const snapshot = extractSelectionResult(currentSel, currentCols, valueAtRef.current, {
        includeRow,
        rowCount: currentRowCount,
      });
      if (!snapshot.columns.length || !snapshot.rows.length) return;

      const exportedRowCount = snapshot.rows.length;
      const exportedColCount = snapshot.columns.length;
      const exportedCellCount = exportedRowCount * exportedColCount;
      const exportedSummary: GridSelectionSummary = {
        ...summary,
        mode:
          summary.mode === "rows"
            ? "rows"
            : exportedCellCount <= 1
              ? "cell"
              : "range",
        rowCount: exportedRowCount,
        colCount: exportedColCount,
        cellCount: exportedCellCount,
        selectedRows: summary.selectedRows.filter(
          (r) => r >= 0 && r < currentRowCount && (!includeRow || includeRow(r)),
        ),
      };

      const defaultPath = sanitizeExportFileName(cfg.fileNameBase, format);
      const ext: ExportFormat = format === "json" ? "json" : "csv";
      const filterName = ext === "json" ? "JSON" : "CSV";

      exportingSelectionRef.current = true;
      setExportingSelection(true);
      cfg.onExportingChange?.(true);
      try {
        const path = await save({
          defaultPath,
          filters: [{ name: filterName, extensions: [ext] }],
        });
        if (typeof path !== "string" || !path || !mountedRef.current) return;
        const payload = serializeResult(snapshot, ext);
        await api.writeSqlFile(path, payload);
        if (!mountedRef.current) return;
        toast("ok", formatExportSelectionToast(exportedSummary, ext));
      } catch (e) {
        if (!mountedRef.current) return;
        const detail = errText(e).trim();
        toast("error", detail ? tf("Export failed: {error}", { error: detail }) : t("Export failed. Try again."));
      } finally {
        exportingSelectionRef.current = false;
        if (mountedRef.current) {
          setExportingSelection(false);
          exportSelectionRef.current?.onExportingChange?.(false);
        }
      }
    },
    [toast],
  );

  useLayoutEffect(() => {
    const ref = exportSelection?.controllerRef;
    if (!ref) return;
    const handle: DataGridExportSelectionHandle = {
      exportSelection: runExportSelection,
    };
    ref.current = handle;
    return () => {
      if (ref.current === handle) ref.current = null;
    };
  }, [exportSelection?.controllerRef, runExportSelection]);

  const tableStyle = useMemo<CSSProperties | undefined>(() => {
    const entries: [string, string][] = [];
    for (let i = 0; i < columns.length; i++) {
      const colKey = columnKeyAt(i, columns[i]);
      if (Object.prototype.hasOwnProperty.call(colWidths, colKey)) entries.push([`--dg-col-${i}`, `${colWidths[colKey]}px`]);
    }
    return entries.length ? (Object.fromEntries(entries) as CSSProperties) : undefined;
  }, [columns, colWidths, columnKeyAt]);

  const contextMenuGroups = useMemo<GridContextMenuGroup[] | null>(() => {
    if (!contextMenu || !columns.length || !result.rows.length) return null;
    const { cell } = contextMenu;
    if (cell.r < 0 || cell.r >= result.rows.length || cell.c < 0 || cell.c >= columns.length) return null;

    const currentSel = effectiveSel;
    const summary = summarizeSelection(currentSel, columns.length);
    const targetCells = getSelectedCells(currentSel, columns.length);
    const activeCells = targetCells.length ? targetCells : [cell];
    const selectedRows = summary.selectedRows.length ? summary.selectedRows : [cell.r];

    const runAction = (fn: () => void) => {
      setContextMenu(null);
      focusGridBodyFromPointer();
      fn();
    };

    const copyPayload = (format: "tsv" | "csv" | "json") => {
      const payload =
        format === "tsv"
          ? serializeSelectionToTsv(currentSel, columns.length, valueAt)
          : format === "csv"
            ? serializeSelectionToCsv(currentSel, columns.length, valueAt)
            : serializeSelectionToJson(currentSel, columns, valueAt);
      const multi = isMultiCellSelection(currentSel, columns.length);
      void navigator.clipboard.writeText(payload).then(
        () => {
          if (!multi) {
            toast("ok", t(format === "tsv" ? "Copied as TSV" : format === "csv" ? "Copied as CSV" : "Copied as JSON"));
            return;
          }
          if (summary.mode === "rows") {
            const msg =
              format === "tsv"
                ? tfPlural(summary.rowCount, "Copied {count} row as TSV", "Copied {count} rows as TSV", { count: summary.rowCount })
                : format === "csv"
                  ? tfPlural(summary.rowCount, "Copied {count} row as CSV", "Copied {count} rows as CSV", { count: summary.rowCount })
                  : tfPlural(summary.rowCount, "Copied {count} row as JSON", "Copied {count} rows as JSON", { count: summary.rowCount });
            toast("ok", msg);
          } else {
            const msg =
              format === "tsv"
                ? tf("Copied {rows}×{cols} cells as TSV", { rows: summary.rowCount, cols: summary.colCount })
                : format === "csv"
                  ? tf("Copied {rows}×{cols} cells as CSV", { rows: summary.rowCount, cols: summary.colCount })
                  : tf("Copied {rows}×{cols} cells as JSON", { rows: summary.rowCount, cols: summary.colCount });
            toast("ok", msg);
          }
        },
        () => {
          toast("error", t("Copy failed. Try again."));
        },
      );
    };

    const nullableTargets = editing
      ? activeCells.filter(
          ({ r, c }) =>
            editing.rowState(r) !== "deleted" &&
            (editing.canSetNull ? editing.canSetNull(c) : editing.canEdit(c)),
        )
      : [];
    const emptyStringTargets = editing
      ? activeCells.filter(({ r, c }) => editing.rowState(r) !== "deleted" && editing.canEdit(c))
      : [];
    const revertTargets = editing
      ? activeCells.filter(
          ({ r, c }) =>
            editing.rowState(r) !== "deleted" &&
            editing.canEdit(c) &&
            editing.pending(r, c) !== undefined,
        )
      : [];
    const deletableRows =
      editing && editing.onDeleteRows
        ? selectedRows.filter((r) => (editing.canDeleteRow ? editing.canDeleteRow(r) : editing.rowState(r) !== "deleted"))
        : [];
    const filterCol = columns[cell.c];
    const filterVal = valueAt(cell.r, cell.c);
    const canFilter =
      !!onFilterByValue &&
      !filterByValueDisabled &&
      filterVal !== undefined &&
      (!canFilterByValue || canFilterByValue(filterCol, filterVal));

    const copyItems: GridContextMenuItem[] = [
      {
        id: "copy-tsv",
        label: t("Copy as TSV"),
        icon: <Copy size={14} />,
        onSelect: () => runAction(() => copyPayload("tsv")),
      },
      {
        id: "copy-csv",
        label: t("Copy as CSV"),
        icon: <Table2 size={14} />,
        onSelect: () => runAction(() => copyPayload("csv")),
      },
      {
        id: "copy-json",
        label: t("Copy as JSON"),
        icon: <Braces size={14} />,
        onSelect: () => runAction(() => copyPayload("json")),
      },
    ];

    const hasExportableRow = summary.selectedRows.some(
      (r) => r >= 0 && r < result.rows.length && (!editing || editing.rowState(r) !== "deleted"),
    );

    const exportDisabled =
      !exportSelection ||
      !!exportSelection.disabled ||
      exportingSelection ||
      summary.cellCount === 0 ||
      !hasExportableRow ||
      !result.rows.length ||
      !columns.length;

    const exportItems: GridContextMenuItem[] = exportSelection
      ? [
          {
            id: "export-selection-csv",
            label: t("Export selection as CSV…"),
            icon: <FileDown size={14} />,
            disabled: exportDisabled,
            onSelect: () => runAction(() => { void runExportSelection("csv"); }),
          },
          {
            id: "export-selection-json",
            label: t("Export selection as JSON…"),
            icon: <FileDown size={14} />,
            disabled: exportDisabled,
            onSelect: () => runAction(() => { void runExportSelection("json"); }),
          },
        ]
      : [];

    const editItems: GridContextMenuItem[] = [
      {
        id: "set-null",
        label: t("Set NULL"),
        icon: <CircleSlash size={14} />,
        disabled: nullableTargets.length === 0,
        onSelect: () =>
          runAction(() => {
            if (!editing) return;
            for (const target of nullableTargets) editing.onChange(target.r, target.c, null);
          }),
      },
      {
        id: "set-empty",
        label: t("Set empty string"),
        icon: <span className="grid-menu-glyph">""</span>,
        disabled: emptyStringTargets.length === 0,
        onSelect: () =>
          runAction(() => {
            if (!editing) return;
            for (const target of emptyStringTargets) editing.onChange(target.r, target.c, "");
          }),
      },
      {
        id: "revert-cell",
        label: t("Revert cell"),
        icon: <Undo2 size={14} />,
        disabled: revertTargets.length === 0,
        onSelect: () =>
          runAction(() => {
            if (!editing) return;
            for (const target of revertTargets) editing.onChange(target.r, target.c, undefined);
          }),
      },
    ];

    const filterItems: GridContextMenuItem[] = [
      {
        id: "filter-by-value",
        label: t("Filter by value"),
        icon: <Filter size={14} />,
        disabled: !canFilter,
        onSelect: () =>
          runAction(() => {
            if (!onFilterByValue || filterVal === undefined) return;
            onFilterByValue(filterCol, filterVal);
          }),
      },
    ];

    const dangerItems: GridContextMenuItem[] = [
      {
        id: "delete-row",
        label: t("Delete row"),
        icon: <Trash2 size={14} />,
        danger: true,
        disabled: deletableRows.length === 0,
        onSelect: () =>
          runAction(() => {
            editing?.onDeleteRows?.(deletableRows);
          }),
      },
    ];

    if (contextMenuExtraItems) {
      const ctx: GridContextMenuContext = { selection: currentSel, summary, cell, columns };
      for (const extra of contextMenuExtraItems(ctx)) {
        const mapped: GridContextMenuItem = {
          id: extra.id,
          label: extra.label,
          icon: extra.icon,
          disabled: extra.disabled,
          danger: extra.danger,
          onSelect: () => runAction(() => extra.onSelect(ctx)),
        };
        if (extra.group === "copy") copyItems.push(mapped);
        else if (extra.group === "export") exportItems.push(mapped);
        else if (extra.group === "edit") editItems.push(mapped);
        else if (extra.group === "danger") dangerItems.push(mapped);
        else filterItems.push(mapped);
      }
    }

    return [
      { id: "copy", items: copyItems },
      { id: "export", items: exportItems },
      { id: "edit", items: editItems },
      { id: "filter", items: filterItems },
      { id: "danger", items: dangerItems },
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contextMenu, columns, result.rows, effectiveSel, editing, onFilterByValue, canFilterByValue, filterByValueDisabled, exportSelection, exportingSelection, runExportSelection, contextMenuExtraItems, focusGridBodyFromPointer, toast]);

  if (!columns.length) {
    return (
      <div className="grid-wrap">
        <div className="grid-scroll">
          {emptyState ?? <div className="grid-empty">
            {result.rowsAffected != null ? tf("OK, {count} row(s) affected", { count: result.rowsAffected }) : t("No columns")}
            <span className="muted"> · {result.elapsedMs} ms</span>
          </div>}
        </div>
      </div>
    );
  }

  const fallbackPendingFn = editing && !editing.pendingRow ? editing.pending : undefined;

  return (
    <div className="grid-wrap">
      <div
        className="grid-scroll"
        ref={viewport}
        onScroll={windowed ? scheduleMeasure : undefined}
        role="region"
        aria-label={t("Data grid")}
      >
        <table
          ref={tableRef}
          style={tableStyle}
          className={windowed ? "grid data-grid grid-windowed" : "grid data-grid"}
          aria-rowcount={result.rows.length + 1}
        >
          <thead>
            <tr>
              <th className="rownum">#</th>
              {columns.map((c, i) => {
                const colKey = columnKeyAt(i, c);
                const rawWidth = Object.prototype.hasOwnProperty.call(colWidths, colKey) ? colWidths[colKey] : (measuredColWidths[i] ?? 120);
                const widthValue = clampColumnWidth(rawWidth) ?? GRID_COL_MIN_WIDTH;
                return (
                  <th
                    key={i}
                    ref={(node) => { headerCellRefs.current[i] = node; }}
                    style={getColCellStyle(i)}
                    className={onSort ? "sortable col-resizable" : "col-resizable"}
                    aria-sort={orderBy === c ? (orderDesc ? "descending" : "ascending") : undefined}
                  >
                    <div className="col-header-inner">
                      {onSort ? <button type="button" className="link grid-sort" onClick={() => {
                        if (suppressSortClickRef.current) return;
                        onSort(c);
                      }}>
                        <span>{c}</span>
                        {orderBy === c && <span className="sort" aria-hidden="true">{orderDesc ? <ChevronDown size={12} /> : <ChevronUp size={12} />}</span>}
                      </button> : <span className="col-header-label">{c}</span>}
                      <div
                        className={`col-resize-handle${resizingCol === i ? " is-resizing" : ""}`}
                        role="separator"
                        aria-orientation="vertical"
                        aria-label={tf("Resize column {column}", { column: c })}
                        aria-valuemin={GRID_COL_MIN_WIDTH}
                        aria-valuemax={GRID_COL_MAX_WIDTH}
                        aria-valuenow={widthValue}
                        title={t("Drag to resize column. Double-click to reset.")}
                        tabIndex={0}
                        onMouseDown={(e) => startColumnResize(i, c, e)}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                        }}
                        onDoubleClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          commitColumnWidth(i, c, null);
                        }}
                        onKeyDown={(e) => handleResizeKeyDown(i, c, e)}
                      />
                    </div>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody
            ref={attachGridBody}
            tabIndex={result.rows.length ? 0 : undefined}
            onMouseDown={(e) => {
              if (e.button !== 0) return;
              const target = e.target instanceof Element ? e.target : null;
              if (!target?.closest("tbody td") || target.closest(".cell-input, input, textarea, button, a")) return;
              if (e.shiftKey || isMultiRowModifier(e)) e.preventDefault();
              clearNativeSelection();
            }}
            onFocus={(e) => {
              if (
                !pointerFocusingRef.current &&
                e.target === e.currentTarget &&
                !selRef.current &&
                result.rows.length &&
                e.currentTarget.matches(":focus-visible")
              ) {
                revealCell.current = true;
                applySelection(selectSingleCell(0, 0, result.rows.length, columns.length));
              }
            }}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget || activeEdit || !result.rows.length || isImeKey(e.nativeEvent)) return;
              // Keyboard column resize shortcuts: Alt+ArrowLeft/Right (±16px), Alt+Shift+ArrowLeft/Right (±48px), Alt+0 reset.
              if (e.altKey && !e.ctrlKey && !e.metaKey) {
                if (hasSel && sel && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
                  e.preventDefault();
                  const step = e.shiftKey ? GRID_COL_LARGE_STEP : GRID_COL_STEP;
                  adjustColumnWidthBy(sel.c, columns[sel.c], e.key === "ArrowRight" ? step : -step);
                  return;
                }
                if (hasSel && sel && (e.key === "0" || e.code === "Digit0")) {
                  e.preventDefault();
                  commitColumnWidth(sel.c, columns[sel.c], null);
                  return;
                }
              }
              // Keyboard-reachable context menu: ContextMenu key or Shift+F10.
              if (e.key === "ContextMenu" || (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === "F10")) {
                e.preventDefault();
                e.stopPropagation();
                const target = hasSel && sel ? sel : { r: 0, c: 0 };
                const cellEl =
                  hasSel && sel
                    ? (selectedCell.current ??
                      gridBody.current?.querySelector<HTMLTableCellElement>(
                        `tr[aria-rowindex="${target.r + 2}"] td:nth-child(${target.c + 2})`,
                      ))
                    : null;
                const vp = viewport.current;
                if (!hasSel || !sel || !cellEl || (vp && !isCellVisibleInViewport(vp, cellEl))) {
                  pendingKeyboardMenuRef.current = target;
                  revealCell.current = true;
                  if (!hasSel || !sel) {
                    applySelection(selectSingleCell(target.r, target.c, result.rows.length, columns.length));
                  } else {
                    setKeyboardMenuTick((n) => n + 1);
                  }
                  return;
                }
                const cellRect = cellEl.getBoundingClientRect();
                const x = Math.round(cellRect.left + Math.min(cellRect.width * 0.5, 24));
                const y = Math.round(cellRect.bottom + 2);
                setContextMenu({ x, y, cell: target });
                return;
              }
              const moveTo = (targetRow: number, targetCol: number, verticalOnly = false) => {
                e.preventDefault();
                pendingKeyboardMenuRef.current = null;
                revealCell.current = true;
                clearNativeSelection();
                const r = Math.max(0, Math.min(result.rows.length - 1, targetRow));
                const c = Math.max(0, Math.min(columns.length - 1, targetCol));
                if (e.shiftKey) {
                  const cur = effectiveSelRef.current;
                  const keepFullRows = shouldPreserveFullRows(cur, verticalOnly);
                  applySelection(extendRangeSelection(cur, r, c, result.rows.length, columns.length, keepFullRows));
                } else {
                  applySelection(selectSingleCell(r, c, result.rows.length, columns.length));
                }
              };
              const curR = sel ? sel.r : 0;
              const curC = sel ? sel.c : 0;
              const move = (dr: number, dc: number) => moveTo(sel ? curR + dr : 0, sel ? curC + dc : 0, dc === 0);
              if (e.key === "ArrowDown") move(1, 0);
              else if (e.key === "ArrowUp") move(-1, 0);
              else if (e.key === "ArrowLeft") move(0, -1);
              else if (e.key === "ArrowRight") move(0, 1);
              else if (e.key === "Home") {
                moveTo(e.ctrlKey || e.metaKey ? 0 : curR, 0, false);
              } else if (e.key === "End") {
                moveTo(e.ctrlKey || e.metaKey ? result.rows.length - 1 : curR, columns.length - 1, false);
              } else if (e.key === "PageUp" || e.key === "PageDown") {
                const vp = viewport.current;
                const thRect = vp ? stickyHeaderRect(vp) : null;
                const headerHeight = thRect && thRect.height > 0 ? thRect.height : GRID_ROW_HEIGHT;
                const visibleBodyHeight = vp ? Math.max(GRID_ROW_HEIGHT, vp.clientHeight - headerHeight) : GRID_ROW_HEIGHT;
                const pageStep = Math.max(1, Math.floor(visibleBodyHeight / GRID_ROW_HEIGHT));
                moveTo(e.key === "PageDown" ? curR + pageStep : curR - pageStep, curC, true);
              } else if (e.key === "Enter" && hasSel && sel && editing?.canEdit(sel.c) && editing.rowState(sel.r) !== "deleted") {
                e.preventDefault();
                startEdit(sel.r, sel.c);
              } else if (hasSel && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c") {
                const nativeText = window.getSelection()?.toString() ?? "";
                if (nativeText) return;
                e.preventDefault();
                const currentSelection = effectiveSelRef.current;
                const multi = isMultiCellSelection(currentSelection, columns.length);
                const payload = multi
                  ? serializeSelectionToTsv(currentSelection, columns.length, valueAt)
                  : show(selected);
                const summary = summarizeSelection(currentSelection, columns.length);
                void navigator.clipboard.writeText(payload).then(
                  () => {
                    if (!multi) return;
                    if (summary.mode === "rows") {
                      toast("ok", tfPlural(summary.rowCount, "Copied {count} row as TSV", "Copied {count} rows as TSV", { count: summary.rowCount }));
                    } else {
                      toast("ok", tf("Copied {rows}×{cols} cells as TSV", { rows: summary.rowCount, cols: summary.colCount }));
                    }
                  },
                  () => {
                    toast("error", t("Copy failed. Try again."));
                  },
                );
              }
            }}
          >
            {spacer(firstRow)}
            {result.rows.slice(firstRow, endRow).map((row, index) => {
              const r = firstRow + index;
              const state = editing?.rowState(r);
              const rk = rowKeyAt(r);
              const isEditingRow = activeEdit?.r === r;
              const slice = getRowSelectionSlice(effectiveSel, r, columns.length);
              return (
                <GridRow
                  key={rk}
                  r={r}
                  row={row}
                  columns={columns}
                  rowNumber={state === "inserted" ? "+" : rowOffset + r + 1}
                  rowState={state}
                  rowPending={editing?.pendingRow ? editing.pendingRow(r) : undefined}
                  pendingFn={fallbackPendingFn}
                  selectedCol={slice.selectedCol}
                  rangeStartCol={slice.rangeStartCol}
                  rangeEndCol={slice.rangeEndCol}
                  rangeEdges={slice.rangeEdges}
                  rowSelected={slice.rowSelected}
                  editingCol={isEditingRow ? activeEdit.c : -1}
                  editorDatasetKey={isEditingRow ? activeEdit.datasetKey : undefined}
                  editorDatasetGen={isEditingRow ? activeEdit.datasetGen : -1}
                  editorRowKey={isEditingRow ? activeEdit.rowKey : undefined}
                  selectedCellRef={selectedCell}
                  onCellClick={handleCellClick}
                  onCellContextMenu={handleCellContextMenu}
                  onRowNumClick={handleRowNumClick}
                  onStartEdit={startEdit}
                  onFinishEdit={finishEdit}
                  onTabEdit={tabEdit}
                  registerEditor={registerEditor}
                />
              );
            })}
            {spacer(result.rows.length - endRow)}
          </tbody>
        </table>
        {!result.rows.length && (emptyState ?? <div className="grid-empty">{t("0 rows")}</div>)}
      </div>
      {contextMenu && contextMenuGroups && (
        <GridContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          label={t("Cell actions")}
          groups={contextMenuGroups}
          scrollContainerRef={viewport}
          onClose={closeContextMenu}
        />
      )}
      {!hideCellDetails && hasSel && sel && (
        <div className="cell-detail">
          <div className="cell-detail-head">
            <b title={columns[sel.c]}>{columns[sel.c]}</b>
            {!onSelectionSummaryChange && (selectionSummary.mode === "range" || selectionSummary.mode === "rows") && (
              <span className="grid-selection-badge" role="status" aria-live="polite">
                {selectionSummary.mode === "rows"
                  ? tfPlural(selectionSummary.rowCount, "{count} row selected", "{count} rows selected", { count: selectionSummary.rowCount })
                  : tfPlural(selectionSummary.cellCount, "{count} cell selected", "{count} cells selected", { count: selectionSummary.cellCount })}
              </span>
            )}
            <button className="link" onClick={() => navigator.clipboard.writeText(show(selected))}>
              <Copy size={14} />{t("Copy")}</button>
            <button className="link" aria-label={t("Close cell details")} onClick={() => {
              focusGridBodyFromPointer();
              applySelection(EMPTY_SELECTION);
            }}>
              <X size={14} aria-hidden="true" />
            </button>
          </div>
          <pre>{show(selected)}</pre>
        </div>
      )}
    </div>
  );
}
