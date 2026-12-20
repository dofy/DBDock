import { t, tf } from "../i18n";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { Cell, QueryResult } from "../api";
import { useSettings } from "../settings";
import { ChevronDown, ChevronUp, Copy, X } from "lucide-react";
import emptyResultsArt from "../assets/empty-results.webp";
import {
  clampGridWindow,
  computeGridWindow,
  createRafThrottle,
  GRID_ROW_HEIGHT,
  shouldWindowRows,
  type GridWindow,
  type RafThrottle,
} from "../gridVirtual";

export type RowState = "deleted" | "inserted" | undefined;
export type RowPending = Readonly<Record<number, Cell | undefined>> | readonly (Cell | undefined)[];

export interface GridEditing {
  canEdit: (col: number) => boolean;
  /** Pending value overriding the stored one, if any. */
  pending: (row: number, col: number) => Cell | undefined;
  /** Optional per-row pending slice whose identity only changes when that row's edits change. */
  pendingRow?: (row: number) => RowPending | undefined;
  /** Optional stable identity per row so deleting/shifting inserted rows never transfers edits across rows. */
  rowKey?: (row: number) => string | number;
  rowState: (row: number) => RowState;
  /** undefined restores the stored value (DEFAULT for a new row). */
  onChange: (row: number, col: number, value: Cell | undefined) => void;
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
  hideCellDetails?: boolean;
  /** Selection resets when this changes (defaults to `result`). */
  resetKey?: unknown;
  emptyState?: ReactNode;
  /** Optional ref to the focusable grid tbody (e.g. for returning focus when a side drawer closes). */
  bodyRef?: RefObject<HTMLTableSectionElement | null>;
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

function CellEditor({ initial, label, r, c, datasetKey, datasetGen, rowKey, onDone, registerEditor }: {
  initial: Cell | undefined;
  label: string;
  r: number;
  c: number;
  datasetKey: unknown;
  datasetGen: number;
  rowKey: string | number;
  onDone: (v: Cell | undefined, restoreFocus: boolean) => void;
  registerEditor?: (handle: ActiveEditorHandle | null, previous?: ActiveEditorHandle) => void;
}) {
  const init = initial === null || initial === undefined ? "" : String(initial);
  const [v, setV] = useState(init);
  const latestValue = useRef(v);
  latestValue.current = v;
  const finished = useRef(false);
  const finish = (value: Cell | undefined, restoreFocus: boolean) => {
    if (finished.current) return;
    finished.current = true;
    onDone(value === init ? undefined : value, restoreFocus);
  };
  const finishRef = useRef(finish);
  finishRef.current = finish;
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    ref.current?.focus();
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
      onChange={(e) => setV(e.target.value)}
      onBlur={() => finish(v, false)}
      onKeyDown={(e) => {
        // Enter saves, Shift/Alt+Enter inserts a newline, Escape cancels.
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          finish(v, true);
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
  editingCol: number;
  editorDatasetKey: unknown;
  editorDatasetGen: number;
  editorRowKey: string | number | undefined;
  selectedCellRef: RefObject<HTMLTableCellElement | null>;
  onSelectCell: (r: number, c: number) => void;
  onStartEdit: (r: number, c: number) => void;
  onFinishEdit: (datasetKey: unknown, datasetGen: number, rowKey: string | number, r: number, c: number, value: Cell | undefined, focusGrid: boolean) => void;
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
  editingCol,
  editorDatasetKey,
  editorDatasetGen,
  editorRowKey,
  selectedCellRef,
  onSelectCell,
  onStartEdit,
  onFinishEdit,
  registerEditor,
}: GridRowProps) {
  return (
    <tr aria-rowindex={r + 2} className={`${selectedCol >= 0 ? "sel-row" : ""} ${rowState ? `row-${rowState}` : ""}`}>
      <td className="rownum" onClick={() => onSelectCell(r, 0)}>{rowNumber}</td>
      {row.map((stored, c) => {
        const pendingVal = rowPending !== undefined ? rowPending[c] : pendingFn?.(r, c);
        const dirty = pendingVal !== undefined;
        const v = dirty ? pendingVal : stored;
        const isEditing = editingCol === c;
        const isSelected = selectedCol === c;
        const rk = editorRowKey ?? r;
        return (
          <td
            key={c}
            ref={isSelected ? selectedCellRef : undefined}
            className={`${v == null ? "null" : typeof v === "number" ? "num" : typeof v === "boolean" ? "bool" : ""} ${isSelected ? "sel" : ""} ${dirty ? "dirty" : ""} ${isEditing ? "editing" : ""}`}
            onClick={() => { if (!isEditing) onSelectCell(r, c); }}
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

export function DataGrid({ result, fallbackColumns, orderBy, orderDesc, onSort, rowOffset = 0, editing, selection, hideCellDetails, resetKey, emptyState, bodyRef }: Props) {
  // Subscribe to settings so language changes update localized labels and controls immediately.
  useSettings();
  const [localSelection, setLocalSelection] = useState<Selection | null>(null);
  const sel = selection ? selection.current : localSelection;
  const selRef = useRef(sel);
  selRef.current = sel;
  const setSel = selection?.onChange ?? setLocalSelection;
  const setSelRef = useRef(setSel);
  setSelRef.current = setSel;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const columns = result.columns.length ? result.columns : (fallbackColumns ?? EMPTY_COLUMNS);
  const datasetKey = resetKey ?? result;
  const currentDatasetKeyRef = useRef(datasetKey);
  currentDatasetKeyRef.current = datasetKey;
  const datasetGenRef = useRef(0);
  const rowCountRef = useRef(result.rows.length);
  rowCountRef.current = result.rows.length;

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

  // Reset scroll, selection (uncontrolled), and active editor synchronously on dataset replacement
  // before measuring the new window, so a stale editor can never write into the replacement dataset.
  useLayoutEffect(() => {
    datasetGenRef.current += 1;
    activeEditorRef.current = null;
    editCellRef.current = null;
    restoreFocus.current = false;
    scrollThrottle.current?.cancel();
    const el = viewport.current;
    if (el) {
      el.scrollTop = 0;
      if (windowed) measure(el, false);
    }
    if (!selection) {
      setLocalSelection(gridBody.current === document.activeElement && result.rows.length && columns.length
        ? { r: 0, c: 0 } : null);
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

  const selectCell = useCallback((r: number, c: number) => {
    gridBody.current?.focus({ preventScroll: true });
    setSelRef.current({ r, c });
  }, []);

  const startEdit = useCallback((r: number, c: number) => {
    const ed = editingRef.current;
    if (!ed || !ed.canEdit(c) || ed.rowState(r) === "deleted") return;
    revealCell.current = true;
    setSelRef.current({ r, c });
    const target: EditTarget = {
      r,
      c,
      datasetKey: currentDatasetKeyRef.current,
      datasetGen: datasetGenRef.current,
      rowKey: ed.rowKey ? ed.rowKey(r) : r,
    };
    editCellRef.current = target;
    setEditCell(target);
  }, []);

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
  useEffect(() => {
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

  useEffect(() => {
    if (revealCell.current) {
      if (windowed && hasSel && sel && (sel.r < firstRow || sel.r >= endRow || !selectedCell.current) && viewport.current) {
        viewport.current.scrollTop = sel.r * GRID_ROW_HEIGHT;
        measure(viewport.current, false);
        return;
      }
      revealCell.current = false;
      selectedCell.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [activeEdit, sel, hasSel, firstRow, endRow, windowed, hideCellDetails, measure]);

  const valueAt = (r: number, c: number): Cell | undefined => {
    const p = editing?.pending(r, c);
    if (p !== undefined) return p;
    return result.rows[r]?.[c];
  };
  const selected = hasSel && sel ? valueAt(sel.r, sel.c) : undefined;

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
        <table className={windowed ? "grid data-grid grid-windowed" : "grid data-grid"} aria-rowcount={result.rows.length + 1}>
          <thead>
            <tr>
              <th className="rownum">#</th>
              {columns.map((c, i) => (
                <th key={i} className={onSort ? "sortable" : ""}
                  aria-sort={orderBy === c ? (orderDesc ? "descending" : "ascending") : undefined}>
                  {onSort ? <button type="button" className="link grid-sort" onClick={() => onSort(c)}>
                    <span>{c}</span>
                    {orderBy === c && <span className="sort" aria-hidden="true">{orderDesc ? <ChevronDown size={12} /> : <ChevronUp size={12} />}</span>}
                  </button> : c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody
            ref={attachGridBody}
            tabIndex={result.rows.length ? 0 : undefined}
            onFocus={(e) => {
              if (e.target === e.currentTarget && !sel && result.rows.length && e.currentTarget.matches(":focus-visible")) {
                revealCell.current = true;
                setSel({ r: 0, c: 0 });
              }
            }}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget || activeEdit || !result.rows.length) return;
              const move = (dr: number, dc: number) => {
                e.preventDefault();
                revealCell.current = true;
                const r = sel ? Math.max(0, Math.min(result.rows.length - 1, sel.r + dr)) : 0;
                const c = sel ? Math.max(0, Math.min(columns.length - 1, sel.c + dc)) : 0;
                setSel({ r, c });
              };
              if (e.key === "ArrowDown") move(1, 0);
              else if (e.key === "ArrowUp") move(-1, 0);
              else if (e.key === "ArrowLeft") move(0, -1);
              else if (e.key === "ArrowRight") move(0, 1);
              else if (e.key === "Enter" && hasSel && sel && editing?.canEdit(sel.c) && editing.rowState(sel.r) !== "deleted") {
                e.preventDefault();
                startEdit(sel.r, sel.c);
              } else if (hasSel && (e.metaKey || e.ctrlKey) && e.key === "c") {
                void navigator.clipboard.writeText(show(selected));
              }
            }}
          >
            {spacer(firstRow)}
            {result.rows.slice(firstRow, endRow).map((row, index) => {
              const r = firstRow + index;
              const state = editing?.rowState(r);
              const rk = rowKeyAt(r);
              const isEditingRow = activeEdit?.r === r;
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
                  selectedCol={sel?.r === r ? sel.c : -1}
                  editingCol={isEditingRow ? activeEdit.c : -1}
                  editorDatasetKey={isEditingRow ? activeEdit.datasetKey : undefined}
                  editorDatasetGen={isEditingRow ? activeEdit.datasetGen : -1}
                  editorRowKey={isEditingRow ? activeEdit.rowKey : undefined}
                  selectedCellRef={selectedCell}
                  onSelectCell={selectCell}
                  onStartEdit={startEdit}
                  onFinishEdit={finishEdit}
                  registerEditor={registerEditor}
                />
              );
            })}
            {spacer(result.rows.length - endRow)}
          </tbody>
        </table>
        {!result.rows.length && (emptyState ?? <div className="grid-empty">{t("0 rows")}</div>)}
      </div>
      {!hideCellDetails && hasSel && sel && (
        <div className="cell-detail">
          <div className="cell-detail-head">
            <b>{columns[sel.c]}</b>
            <button className="link" onClick={() => navigator.clipboard.writeText(show(selected))}>
              <Copy size={14} />{t("Copy")}</button>
            <button className="link" aria-label={t("Close cell details")} onClick={() => {
              gridBody.current?.focus({ preventScroll: true });
              setSel(null);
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
