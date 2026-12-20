import { t, tf } from "../i18n";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { Cell, QueryResult } from "../api";
import { Copy } from "lucide-react";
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
  rowState: (row: number) => RowState;
  /** undefined restores the stored value (DEFAULT for a new row). */
  onChange: (row: number, col: number, value: Cell | undefined) => void;
}

export interface Selection {
  r: number;
  c: number;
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

function CellEditor({ initial, label, onDone, registerCommit }: {
  initial: Cell | undefined;
  label: string;
  onDone: (v: Cell | undefined, restoreFocus: boolean) => void;
  registerCommit?: (fn: (() => void) | null) => void;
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
    if (!registerCommit) return;
    registerCommit(() => finishRef.current(latestValue.current, false));
    return () => registerCommit(null);
  }, [registerCommit]);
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
  selectedCellRef: RefObject<HTMLTableCellElement | null>;
  onSelectCell: (r: number, c: number) => void;
  onStartEdit: (r: number, c: number) => void;
  onFinishEdit: (r: number, c: number, value: Cell | undefined, focusGrid: boolean) => void;
  registerCommit: (fn: (() => void) | null) => void;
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
  selectedCellRef,
  onSelectCell,
  onStartEdit,
  onFinishEdit,
  registerCommit,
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
        return (
          <td
            key={c}
            ref={isSelected ? selectedCellRef : undefined}
            className={`${v == null ? "null" : typeof v === "number" ? "num" : ""} ${isSelected ? "sel" : ""} ${dirty ? "dirty" : ""} ${isEditing ? "editing" : ""}`}
            onClick={() => { if (!isEditing) onSelectCell(r, c); }}
            onDoubleClick={() => onStartEdit(r, c)}
            title={typeof v === "string" && v.length > 60 ? v.slice(0, 500) : undefined}
          >
            {isEditing ? (
              <CellEditor
                initial={v}
                label={columns[c]}
                registerCommit={registerCommit}
                onDone={(nv, focusGrid) => onFinishEdit(r, c, nv, focusGrid)}
              />
            ) : (
              show(v).slice(0, 200)
            )}
          </td>
        );
      })}
    </tr>
  );
});

export const DataGrid = memo(function DataGrid({ result, fallbackColumns, orderBy, orderDesc, onSort, rowOffset = 0, editing, selection, hideCellDetails, resetKey, emptyState }: Props) {
  const [localSelection, setLocalSelection] = useState<Selection | null>(null);
  const sel = selection ? selection.current : localSelection;
  const setSel = selection?.onChange ?? setLocalSelection;
  const setSelRef = useRef(setSel);
  setSelRef.current = setSel;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const [editCell, setEditCell] = useState<Selection | null>(null);
  const editCellRef = useRef(editCell);
  editCellRef.current = editCell;
  const activeEditorCommit = useRef<(() => void) | null>(null);
  const gridBody = useRef<HTMLTableSectionElement>(null);
  const selectedCell = useRef<HTMLTableCellElement>(null);
  const restoreFocus = useRef(false);
  const revealCell = useRef(false);
  const columns = result.columns.length ? result.columns : (fallbackColumns ?? EMPTY_COLUMNS);

  const viewport = useRef<HTMLDivElement>(null);
  const windowed = shouldWindowRows(result.rows.length);
  const [windowRows, setWindowRows] = useState<GridWindow>({ start: 0, count: 48 });

  const measure = useCallback((el: HTMLDivElement) => {
    const next = computeGridWindow(el.scrollTop, el.clientHeight, GRID_ROW_HEIGHT);
    const activeEdit = editCellRef.current;
    if (activeEdit && !revealCell.current && (activeEdit.r < next.start || activeEdit.r >= next.start + next.count)) {
      activeEditorCommit.current?.();
    }
    setWindowRows((old) => (old.start === next.start && old.count === next.count ? old : next));
  }, []);

  const scrollThrottle = useRef<RafThrottle | null>(null);
  const scheduleMeasure = useCallback(() => {
    if (!scrollThrottle.current) {
      scrollThrottle.current = createRafThrottle(() => {
        if (viewport.current) measure(viewport.current);
      });
    }
    scrollThrottle.current.trigger();
  }, [measure]);

  useEffect(() => {
    return () => {
      scrollThrottle.current?.cancel();
    };
  }, [windowed]);

  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    scrollThrottle.current?.cancel();
    el.scrollTop = 0;
    if (windowed) measure(el);
    // Reset scroll position only when the dataset identity changes, not when toggling windowed via row inserts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey ?? result]);

  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el || !windowed) return;
    measure(el);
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
    setEditCell({ r, c });
  }, []);

  const finishEdit = useCallback((r: number, c: number, nv: Cell | undefined, focusGrid: boolean) => {
    restoreFocus.current = focusGrid;
    setEditCell(null);
    if (nv !== undefined && editingRef.current) editingRef.current.onChange(r, c, nv);
  }, []);

  const registerCommit = useCallback((fn: (() => void) | null) => {
    activeEditorCommit.current = fn;
  }, []);

  // TableView clears its own selection when it replaces a page. Other grids
  // manage selection here and keep the first cell reachable from the keyboard.
  useLayoutEffect(() => {
    if (!selection) {
      setLocalSelection(gridBody.current === document.activeElement && result.rows.length && columns.length
        ? { r: 0, c: 0 } : null);
    }
    setEditCell(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey ?? result]);

  // Follow changes from the row panel, but let the user scroll the virtual
  // grid away from the selection without snapping back on every render.
  const controlledCell = selection?.current;
  useEffect(() => {
    if (controlledCell) revealCell.current = true;
  }, [controlledCell, hideCellDetails]);

  const hasSel = sel !== null && sel.r < result.rows.length;

  useEffect(() => {
    if (restoreFocus.current && !editCell) {
      restoreFocus.current = false;
      gridBody.current?.focus({ preventScroll: true });
    }
    if (revealCell.current) {
      if (windowed && hasSel && sel && (sel.r < firstRow || sel.r >= endRow || !selectedCell.current) && viewport.current) {
        viewport.current.scrollTop = sel.r * GRID_ROW_HEIGHT;
        measure(viewport.current);
        return;
      }
      revealCell.current = false;
      selectedCell.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [editCell, sel, hasSel, firstRow, endRow, windowed, hideCellDetails, measure]);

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
                    {orderBy === c && <span className="sort" aria-hidden="true">{orderDesc ? "▼" : "▲"}</span>}
                  </button> : c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody
            ref={gridBody}
            tabIndex={result.rows.length ? 0 : undefined}
            onFocus={(e) => {
              if (e.target === e.currentTarget && !sel && result.rows.length && e.currentTarget.matches(":focus-visible")) {
                revealCell.current = true;
                setSel({ r: 0, c: 0 });
              }
            }}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget || editCell || !result.rows.length) return;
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
              return (
                <GridRow
                  key={r}
                  r={r}
                  row={row}
                  columns={columns}
                  rowNumber={state === "inserted" ? "+" : rowOffset + r + 1}
                  rowState={state}
                  rowPending={editing?.pendingRow ? editing.pendingRow(r) : undefined}
                  pendingFn={fallbackPendingFn}
                  selectedCol={sel?.r === r ? sel.c : -1}
                  editingCol={editCell?.r === r ? editCell.c : -1}
                  selectedCellRef={selectedCell}
                  onSelectCell={selectCell}
                  onStartEdit={startEdit}
                  onFinishEdit={finishEdit}
                  registerCommit={registerCommit}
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
              <Copy size={14} />{t("Copy")} </button>
            <button className="link" aria-label={t("Close cell details")} onClick={() => {
              gridBody.current?.focus({ preventScroll: true });
              setSel(null);
            }}>
              ✕
            </button>
          </div>
          <pre>{show(selected)}</pre>
        </div>
      )}
    </div>
  );
});
