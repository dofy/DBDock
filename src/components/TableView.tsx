import { t, tf, tfPlural } from "../i18n";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useFeedbackDialog } from "./FeedbackDialog";
import { useToast } from "./Toast";
import { Modal } from "./Modal";
import { isImeKey, topLayer } from "../layers";
import { api, cancellableBrowserRequest, errorDiagnostic, errText, type Cell, type Change, type FilteredExport, type Kind, type MetadataKind, type QueryResult, type SqlProtection, type TableData, type TableFilter } from "../api";
import { DataGrid, ResultEmpty, type DataGridExportSelection, type DataGridExportSelectionHandle, type GridEditing, type GridSelectionSummary, type RowState, type Selection } from "./DataGrid";
import { SelectionExportButton } from "./SelectionExportButton";
import { RowDetails } from "./RowDetails";
import { SqlInput } from "./SqlInput";
import { describeVisualFilter, VisualFilter } from "./VisualFilter";
import { SchemaEditor } from "./SchemaEditor";
import { TableTransfer } from "./TableTransfer";
import { confirmSqlWrite } from "../sqlWriteConfirmation";
import { buildTableColumnWidthScope } from "../gridColumnWidths";
import { buildVisualFilterByValue, canFilterCellValue, countPendingChanges, formatFilterByValueSql, parseStructureColumns, readStoredBool, remapSelectionAfterInsertedRowDelete, ROW_DETAILS_OPEN_KEY, writeStoredValue } from "../tableViewHelpers";
import { Check, ChevronLeft, ChevronRight, ChevronsLeft, CircleSlash, Copy, Eye, FileDown, FileUp, Filter, Info, List, Minus, Plus, RefreshCw, Settings2, Undo2, X } from "lucide-react";

interface Props {
  sessionId: string;
  connectionId?: string;
  database?: string;
  kind: Kind;
  schema: string;
  table: string;
  isView: boolean;
  sidePanelOpen: boolean;
  onRowToggle: (open: boolean) => void;
  protection: SqlProtection;
  connectionName: string;
  env: string;
  dark: boolean;
  onSchemaChanged: () => void;
  onReconnected: () => void;
  onDirtyChange: (dirty: boolean, busy: boolean) => void;
}

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1000;
const BINARY = /blob|binary|bytea|bit\b|geometry|point|polygon/i;
const CONNECTION_ERROR = /error communicating with database|database connection wait timed out|connection (?:reset|aborted|refused)|broken pipe|unexpected eof|unexpected end of (?:file|stream)|without sending tls close_notify|server closed the connection|terminating connection due to idle|server has gone away|lost connection to (?:mysql |mariadb )?server/i;

interface InsertedRow {
  id: number;
  cells: (Cell | undefined)[];
}

export function TableView({ sessionId, connectionId, database, kind, schema, table, isView, sidePanelOpen, onRowToggle, protection, connectionName, env, dark, onSchemaChanged, onReconnected, onDirtyChange }: Props) {
  const { ask } = useFeedbackDialog();
  const toast = useToast();
  const [mode, setMode] = useState<"data" | "structure" | MetadataKind>("data");
  const [data, setData] = useState<TableData | null>(null);
  const [loadedOffset, setLoadedOffset] = useState(0);
  const [structure, setStructure] = useState<QueryResult | null>(null);
  const [structureLoading, setStructureLoading] = useState(true);
  const [structureReload, setStructureReload] = useState(0);
  const [structureVersion, setStructureVersion] = useState(0);
  const [structureError, setStructureError] = useState<string | null>(null);
  const [error, setError] = useState<{ text: string; reconnectable?: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [limit, setLimit] = useState(DEFAULT_PAGE_SIZE);
  const [limitDraft, setLimitDraft] = useState(String(DEFAULT_PAGE_SIZE));
  const [invalidLimit, setInvalidLimit] = useState(false);
  const limitErrorId = useId();
  const [page, setPage] = useState(0);
  const [pageDraft, setPageDraft] = useState("1");
  const [orderBy, setOrderBy] = useState<string | undefined>();
  const [orderDesc, setOrderDesc] = useState(false);
  const [filterDraft, setFilterDraft] = useState("");
  const [filter, setFilter] = useState("");
  const [visualFilter, setVisualFilter] = useState<TableFilter>();
  const [showFilters, setShowFilters] = useState(false);
  const [metadata, setMetadata] = useState<{ kind: MetadataKind; result?: QueryResult; error?: string }>();
  const [metadataReload, setMetadataReload] = useState(0);
  const [operation, setOperation] = useState<"schema" | "import" | "export">();
  const [conflict, setConflict] = useState(false);

  // Pending edits: row index -> column index -> new value.
  const [edits, setEdits] = useState<Record<number, Record<number, Cell>>>({});
  const [deleted, setDeleted] = useState<Set<number>>(new Set());
  const nextInsertId = useRef(1);
  const [inserted, setInserted] = useState<InsertedRow[]>([]);
  const [sel, setSel] = useState<Selection | null>(null);
  const [selectionSummary, setSelectionSummary] = useState<GridSelectionSummary>({
    mode: "none",
    rowCount: 0,
    colCount: 0,
    cellCount: 0,
    selectedRows: [],
  });
  const [exportingSelection, setExportingSelection] = useState(false);
  const exportSelectionRef = useRef<DataGridExportSelectionHandle | null>(null);
  const [showRow, setShowRow] = useState(() => readStoredBool(ROW_DETAILS_OPEN_KEY, false));
  const [preview, setPreview] = useState<string[] | null>(null);
  const [copiedPreview, setCopiedPreview] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const [working, setBusy] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const busy = working || reconnecting;
  const root = useRef<HTMLDivElement>(null);
  const gridBodyRef = useRef<HTMLTableSectionElement>(null);
  const filterToggleRef = useRef<HTMLButtonElement>(null);
  const restoreGridFocus = useRef(false);
  const restoreFilterFocus = useRef(false);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const confirmingGuardRef = useRef(false);
  const skipNextPageBlurRef = useRef(false);
  const skipNextLimitBlurRef = useRef(false);
  const request = useRef(0);
  const currentRead = useRef<{ cancel: () => void } | null>(null);
  const countScope = useMemo(() => ({ sessionId, schema, table, filter: filter || undefined, visualFilter }),
    [sessionId, schema, table, filter, visualFilter]);
  const queryScope = useMemo(() => ({ ...countScope, orderBy, orderDesc }), [countScope, orderBy, orderDesc]);
  const [loadedScope, setLoadedScope] = useState<typeof queryScope>();
  const currentCount = useRef<{ scope: typeof countScope; cancel?: () => void } | null>(null);
  const [total, setTotal] = useState<{ scope: typeof countScope; id: symbol; value?: { result: string; error?: string } }>();

  const resetTotal = useCallback(() => {
    currentCount.current?.cancel?.();
    currentCount.current = null;
    setTotal(undefined);
  }, []);

  useEffect(() => () => {
    currentCount.current?.cancel?.();
    currentCount.current = null;
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  useEffect(() => {
    setPageDraft(String(page + 1));
  }, [page]);

  const baseRows = data?.result.rows.length ?? 0;
  const clearPending = () => {
    setSel(current => current && current.r >= baseRows ? null : current);
    setEdits({});
    setDeleted(new Set());
    setInserted([]);
  };

  const load = useCallback(async (recount = false) => {
    const current = ++request.current;
    currentRead.current?.cancel();
    if (recount || (currentCount.current && currentCount.current.scope !== countScope)) resetTotal();
    const offset = page * limit;
    const read = cancellableBrowserRequest((requestId) => api.tableData({ ...queryScope, requestId, limit, offset, captureVersions: !isView && protection !== "browseOnly" }));
    currentRead.current = read;
    setLoadedScope(undefined);
    setLoading(true);
    setError(null);
    setConflict(false);
    try {
      const d = await read.promise;
      if (current !== request.current) return;
      setData(d);
      setLoadedScope(queryScope);
      setSel(null);
      setLoadedOffset(offset);
      clearPending();
      if (!currentCount.current) {
        const pending = { scope: countScope, id: Symbol() };
        if (offset === 0 && !d.hasMore) {
          currentCount.current = { scope: countScope };
          setTotal({ ...pending, value: { result: String(d.result.rows.length) } });
        } else {
          const count = cancellableBrowserRequest((requestId) => api.tableCount({ ...countScope, requestId }));
          const tracked = { scope: countScope, cancel: count.cancel };
          currentCount.current = tracked;
          setTotal(pending);
          void count.promise.then((result) => {
            if (currentCount.current === tracked) setTotal({ ...pending, value: { result } });
          }).catch((e) => {
            if (currentCount.current === tracked) setTotal({ ...pending, value: { result: "", error: errText(e) } });
          });
        }
      }
    } catch (e) {
      if (current === request.current) {
        const reconnectable = (kind === "postgres" || kind === "mysql") && CONNECTION_ERROR.test(errorDiagnostic(e));
        if (reconnectable) resetTotal();
        setError({ text: errText(e), reconnectable });
      }
    } finally {
      if (current === request.current) { currentRead.current = null; setLoading(false); }
    }
  }, [countScope, queryScope, kind, limit, page, isView, protection, resetTotal]);

  useEffect(() => {
    void load();
    return () => { request.current++; currentRead.current?.cancel(); currentRead.current = null; };
  }, [load]);

  const structureTargetRef = useRef("");
  useEffect(() => {
    let current = true;
    const targetKey = `${sessionId}\0${schema}\0${table}`;
    if (structureTargetRef.current !== targetKey) {
      structureTargetRef.current = targetKey;
      setStructure(null);
    }
    setStructureError(null);
    setStructureLoading(true);
    const read = cancellableBrowserRequest((requestId) => api.structure(sessionId, schema, table, requestId));
    read.promise.then((result) => {
      if (current) {
        setStructure(result);
        setStructureVersion((v) => v + 1);
      }
    }).catch((e) => {
      if (current) setStructureError(errText(e) || "");
    }).finally(() => {
      if (current) setStructureLoading(false);
    });
    return () => { current = false; read.cancel(); };
  }, [sessionId, schema, table, structureReload]);

  useEffect(() => {
    if (mode !== "indexes" && mode !== "foreignKeys") return;
    let current = true;
    setMetadata(undefined);
    const read = cancellableBrowserRequest((requestId) => api.tableMetadata(sessionId, schema, table, mode, requestId));
    read.promise.then((result) => {
      if (current) setMetadata({ kind: mode, result });
    }).catch((e) => {
      if (current) setMetadata({ kind: mode, error: errText(e) });
    });
    return () => { current = false; read.cancel(); };
  }, [mode, sessionId, schema, table, metadataReload]);

  const columnMeta = useMemo(() => parseStructureColumns(structure, kind), [structure, kind]);
  const colNames = useMemo(() => structure?.rows.map((r) => String(r[0])) ?? [], [structure]);
  const columns = data?.result.columns.length ? data.result.columns : colNames;
  const { pk, colTypes, colNullable } = useMemo(() => {
    const keyIdx = structure?.columns.indexOf("key") ?? -1;
    const typeIdx = structure?.columns.indexOf("type") ?? -1;
    const pk = structure && keyIdx >= 0 ? structure.rows.filter((r) => r[keyIdx] === "PRI").map((r) => String(r[0])) : [];
    const colTypes = new Map(structure?.rows.map((r) => [String(r[0]), typeIdx >= 0 ? String(r[typeIdx] ?? "") : ""]) ?? []);
    const colNullable = new Map(columnMeta.map((m) => [m.name, m.nullable]));
    return { pk, colTypes, colNullable };
  }, [structure, columnMeta]);

  const editable = protection !== "browseOnly" && !isView && pk.length > 0 && pk.every((k) => columns.includes(k)) && data?.rowVersions.length === baseRows;
  const pendingBreakdown = useMemo(
    () => countPendingChanges(edits, deleted, inserted.length),
    [edits, deleted, inserted.length],
  );
  const pendingCount = pendingBreakdown.total;
  useLayoutEffect(() => {
    onDirtyChange(pendingCount > 0, busy);
    return () => onDirtyChange(false, false);
  }, [pendingCount, busy, onDirtyChange]);

  const emptyInsertedRow = useMemo(() => columns.map(() => undefined as unknown as Cell), [columns]);
  const display = useMemo<QueryResult | null>(() => {
    if (!data) return null;
    if (!inserted.length) return data.result;
    return { ...data.result, columns, rows: [...data.result.rows, ...inserted.map(() => emptyInsertedRow)] };
  }, [data, inserted, columns, emptyInsertedRow]);

  const rowSelected = sel && display?.rows[sel.r] ? sel : null;
  const rowOpen = !!rowSelected && showRow && !sidePanelOpen;

  useLayoutEffect(() => {
    if (!rowOpen && restoreGridFocus.current) {
      restoreGridFocus.current = false;
      gridBodyRef.current?.focus({ preventScroll: true });
    }
  }, [rowOpen]);

  useLayoutEffect(() => {
    if (!showFilters && restoreFilterFocus.current) {
      restoreFilterFocus.current = false;
      filterToggleRef.current?.focus({ preventScroll: true });
    }
  }, [showFilters]);

  const toggleRowDetails = () => {
    const next = !rowOpen;
    if (next && !rowSelected) setSel({ r: 0, c: 0 });
    setShowRow(next);
    writeStoredValue(ROW_DETAILS_OPEN_KEY, String(next));
    onRowToggle(next);
  };
  const closeRowDetails = useCallback(() => {
    restoreGridFocus.current = true;
    setShowRow(false);
    writeStoredValue(ROW_DETAILS_OPEN_KEY, "false");
    onRowToggle(false);
  }, [onRowToggle]);

  const canEdit = useCallback(
    (c: number) => !loading && !busy && !BINARY.test(colTypes.get(columns[c]) ?? ""),
    [loading, busy, colTypes, columns],
  );
  const canSetNull = useCallback(
    (c: number) => canEdit(c) && (colNullable.get(columns[c]) ?? true),
    [canEdit, colNullable, columns],
  );
  const canDeleteRow = useCallback(
    (r: number) => !loading && !busy && !deleted.has(r),
    [loading, busy, deleted],
  );
  const onDeleteRows = useCallback(
    (rows: readonly number[]) => {
      if (!editable || busy || loading || !rows.length) return;
      const existingToDelete: number[] = [];
      const insertedIndices = new Set<number>();
      for (const r of rows) {
        if (r >= baseRows) insertedIndices.add(r - baseRows);
        else if (r >= 0) existingToDelete.push(r);
      }
      if (existingToDelete.length) {
        setDeleted((d) => {
          const next = new Set(d);
          for (const r of existingToDelete) next.add(r);
          return next;
        });
      }
      if (insertedIndices.size) {
        setInserted((current) => current.filter((_, i) => !insertedIndices.has(i)));
        setSel((current) => remapSelectionAfterInsertedRowDelete(current, baseRows, insertedIndices));
      }
    },
    [editable, busy, loading, baseRows],
  );
  // Untouched cells of inserted rows stay undefined and render as DEFAULT.
  const pending = useCallback(
    (r: number, c: number) => (r >= baseRows ? inserted[r - baseRows]?.cells[c] : edits[r]?.[c]),
    [baseRows, inserted, edits],
  );
  const pendingRow = useCallback(
    (r: number) => (r >= baseRows ? inserted[r - baseRows]?.cells : edits[r]),
    [baseRows, inserted, edits],
  );
  const rowKey = useCallback(
    (r: number) => (r >= baseRows ? `ins:${inserted[r - baseRows]?.id ?? r}` : `row:${r}`),
    [baseRows, inserted],
  );
  const rowState = useCallback(
    (r: number): RowState => (r >= baseRows ? "inserted" : deleted.has(r) ? "deleted" : undefined),
    [baseRows, deleted],
  );
  const onEditChange = useCallback(
    (r: number, c: number, v: Cell | undefined) => {
      if (r >= baseRows) {
        setInserted((rows) => rows.map((row, i) => (
          i === r - baseRows ? { ...row, cells: row.cells.map((x, j) => (j === c ? v : x)) } : row
        )));
      } else {
        const original = data?.result.rows[r]?.[c];
        setEdits((previous) => {
          const unchanged = v === original || (original != null && v === String(original));
          if (v !== undefined && !unchanged) {
            return { ...previous, [r]: { ...previous[r], [c]: v } };
          }
          if (previous[r]?.[c] === undefined) return previous;
          const next = { ...previous, [r]: { ...previous[r] } };
          delete next[r][c];
          if (!Object.keys(next[r]).length) delete next[r];
          return next;
        });
      }
    },
    [baseRows, data],
  );
  const editing = useMemo<GridEditing | undefined>(
    () => (editable ? { canEdit, canSetNull, canDeleteRow, pending, pendingRow, rowKey, rowState, onChange: onEditChange, onDeleteRows } : undefined),
    [editable, canEdit, canSetNull, canDeleteRow, pending, pendingRow, rowKey, rowState, onEditChange, onDeleteRows],
  );
  const gridSelection = useMemo(
    () => ({ current: rowSelected, onChange: setSel }),
    [rowSelected],
  );

  const buildChanges = (): Change[] => {
    if (!data) return [];
    const rows = data.result.rows;
    const keyOf = (row: Cell[]) => Object.fromEntries(pk.map((k) => [k, row[columns.indexOf(k)]]));
    const out: Change[] = [];
    for (const [r, cols] of Object.entries(edits)) {
      const ri = Number(r);
      if (deleted.has(ri)) continue;
      out.push({ op: "update", key: keyOf(rows[ri]), version: data.rowVersions[ri], set: Object.fromEntries(Object.entries(cols).map(([c, v]) => [columns[Number(c)], v])) });
    }
    for (const r of deleted) out.push({ op: "delete", key: keyOf(rows[r]), version: data.rowVersions[r] });
    for (const row of inserted) {
      const values: Record<string, Cell> = {};
      row.cells.forEach((v, c) => {
        if (v !== undefined) values[columns[c]] = v;
      });
      out.push({ op: "insert", values });
    }
    return out;
  };

  const showPreview = async () => {
    try {
      setCopiedPreview(false);
      setPreview(await api.previewChanges(sessionId, schema, table, buildChanges()));
    } catch (e) {
      setError({ text: errText(e) });
    }
  };

  const copyPreviewSql = async () => {
    if (!preview) return;
    try {
      await navigator.clipboard.writeText(preview.map((s) => `${s};`).join("\n"));
      setCopiedPreview(true);
      toast("ok", t("Copied"));
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedPreview(false), 1800);
    } catch {
      setCopiedPreview(false);
      toast("error", t("Copy failed. Try again."));
    }
  };

  const confirmDiscard = async () => {
    if (!pendingCount || busy || loading || confirmingGuardRef.current) return;
    confirmingGuardRef.current = true;
    try {
      if (!(await ask(tf("Discard {count} uncommitted change(s)?", { count: pendingCount }), {
        title: t("Discard changes"),
        kind: "warning",
        okLabel: t("Discard"),
      }))) return;
      clearPending();
    } finally {
      confirmingGuardRef.current = false;
    }
  };

  const commit = async () => {
    if (modeRef.current !== "data" || !pendingCount || busy || loading || operation) return;
    const changes = buildChanges();
    setBusy(true);
    try {
      const confirmed = protection === "confirm";
      if (confirmed) {
        const counts = { insert: 0, update: 0, delete: 0 };
        for (const change of changes) counts[change.op]++;
        const sql = await api.previewChanges(sessionId, schema, table, changes.slice(0, 5));
        if (!(await confirmSqlWrite(ask, {
          connectionName, env, object: `${schema}.${table}`,
          title: t("Confirm table changes"), action: t("Commit"),
          summary: tf("{insert} inserted · {update} updated · {delete} deleted", counts),
          sql: sql.map((statement) => `${statement};`).join("\n") + (changes.length > sql.length ? "\n…" : ""),
        }))) return;
      }
      setError(null);
      setConflict(false);
      await api.applyChanges(sessionId, schema, table, changes, confirmed);
      clearPending();
      setPreview(null);
      await load(true);
    } catch (e) {
      setConflict(String(e).startsWith("Row conflict:"));
      setError({ text: errText(e) });
    } finally {
      setBusy(false);
    }
  };
  const commitRef = useRef(commit);
  commitRef.current = commit;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Never leak Cmd/Ctrl+S through modals, dialogs, palettes, menus, or non-data subviews.
      if (e.defaultPrevented || isImeKey(e) || topLayer() || modeRef.current !== "data") return;
      // Only the visible tab reacts.
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s" && root.current?.offsetParent) {
        e.preventDefault();
        void commitRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const guard = async (fn: () => void, onCancel?: () => void) => {
    if (busy || loading || confirmingGuardRef.current) return;
    if (pendingCount) {
      confirmingGuardRef.current = true;
      try {
        const accepted = await ask(tf("Discard {count} uncommitted change(s)?", { count: pendingCount }), {
          title: t("Discard changes"),
          kind: "warning",
          okLabel: t("Discard"),
        });
        if (!accepted) {
          onCancel?.();
          return;
        }
      } finally {
        confirmingGuardRef.current = false;
      }
    }
    fn();
  };

  const changePage = (nextPage: number | ((current: number) => number), onCancel?: () => void) => void guard(() => {
    if (!pendingCount && root.current?.querySelector(".cell-input")) {
      toast("info", t("Unsaved cell edit was discarded while changing page."));
    }
    setPage(nextPage);
  }, onCancel);

  const applyLimit = (restoreOnInvalid = false, fromEnter = false) => {
    if (!fromEnter) {
      if (skipNextLimitBlurRef.current) {
        skipNextLimitBlurRef.current = false;
        return;
      }
      if (confirmingGuardRef.current) return;
    } else {
      skipNextLimitBlurRef.current = true;
    }
    const raw = limitDraft.trim();
    const next = Number(raw);
    if (!/^[0-9]+$/.test(raw) || next < 1 || next > MAX_PAGE_SIZE) {
      if (fromEnter) skipNextLimitBlurRef.current = false;
      if (restoreOnInvalid) {
        setLimitDraft(String(limit));
        setInvalidLimit(false);
      } else {
        setInvalidLimit(true);
      }
      return;
    }
    setInvalidLimit(false);
    if (next === limit) {
      if (fromEnter) skipNextLimitBlurRef.current = false;
      setLimitDraft(String(limit));
      return;
    }
    const changeLimit = () => {
      setLimitDraft(String(next));
      setLimit(next);
      setPage(0);
    };
    const resetLimitDraft = () => {
      setLimitDraft(String(limit));
      setInvalidLimit(false);
    };
    if (data) void guard(changeLimit, resetLimitDraft);
    else changeLimit();
  };

  const reconnect = () => void guard(async () => {
    setReconnecting(true);
    try {
      if (!(await ask(t("Reconnecting resets database session settings and rolls back any open transaction."), {
        title: t("Reconnect and refresh"), kind: "warning", okLabel: t("Reconnect and refresh"),
      })) || !root.current) return;
      await api.reconnectSql(sessionId);
      if (!root.current) return;
      onReconnected();
      setStructureReload((revision) => revision + 1);
      setMetadataReload((revision) => revision + 1);
      await load(true);
    } catch (e) {
      if (root.current) setError({ text: errText(e), reconnectable: true });
    } finally {
      setReconnecting(false);
    }
  });

  const guardRef = useRef(guard);
  guardRef.current = guard;
  const sortStateRef = useRef({ orderBy, orderDesc });
  sortStateRef.current = { orderBy, orderDesc };
  const sort = useCallback((col: string) =>
    void guardRef.current(() => {
      const { orderBy: curCol, orderDesc: curDesc } = sortStateRef.current;
      if (curCol !== col) {
        setOrderBy(col);
        setOrderDesc(false);
      } else if (!curDesc) setOrderDesc(true);
      else setOrderBy(undefined);
      setPage(0);
    }), []);

  const toggleDelete = () => {
    if (!sel || !editable || busy || loading) return;
    if (sel.r >= baseRows) {
      setInserted((rows) => rows.filter((_, i) => i !== sel.r - baseRows));
      setSel(null);
      return;
    }
    setDeleted((d) => {
      const n = new Set(d);
      if (n.has(sel.r)) n.delete(sel.r);
      else n.add(sel.r);
      return n;
    });
  };

  const setNull = () => {
    if (sel && editing?.canEdit(sel.c) && editing.rowState(sel.r) !== "deleted") editing.onChange(sel.r, sel.c, null);
  };

  const setEmptyString = () => {
    if (sel && editing?.canEdit(sel.c) && editing.rowState(sel.r) !== "deleted") editing.onChange(sel.r, sel.c, "");
  };

  const allowTableWrites = protection !== "browseOnly" && !isView;
  const pendingTitle = pendingCount ? t("Commit or discard pending edits first") : undefined;
  const appliedFilter = visualFilter ? describeVisualFilter(visualFilter) : filter;
  const applyFilter = useCallback((where: string, visual?: TableFilter) => void guardRef.current(() => {
    setPage(0);
    setFilter(where);
    setFilterDraft(where);
    setVisualFilter(visual);
    setShowFilters(false);
  }), []);
  const canFilterByValue = useCallback(
    (_column: string, value: Cell) => canFilterCellValue(value, kind, protection),
    [kind, protection],
  );
  const filterByValue = useCallback((column: string, value: Cell) => {
    if (busy || loading || !canFilterByValue(column, value)) return;
    if (protection === "automatic") {
      applyFilter(formatFilterByValueSql(column, value, kind));
    } else {
      applyFilter("", buildVisualFilterByValue(column, value));
    }
  }, [busy, loading, canFilterByValue, protection, kind, applyFilter]);
  const columnWidthKey = useMemo(
    () => buildTableColumnWidthScope(connectionId ?? sessionId, database ?? "", schema, table),
    [connectionId, sessionId, database, schema, table],
  );
  const exportSelection = useMemo<DataGridExportSelection>(
    () => ({
      fileNameBase: table,
      disabled: loading || busy,
      controllerRef: exportSelectionRef,
      onExportingChange: setExportingSelection,
    }),
    [table, loading, busy],
  );
  const handleFooterExportSelection = useCallback((format: "csv" | "json") => {
    void exportSelectionRef.current?.exportSelection(format);
  }, []);
  const allSelectedRowsDeleted =
    selectionSummary.selectedRows.length > 0 &&
    selectionSummary.selectedRows.every((r) => r < baseRows && deleted.has(r));
  const addRow = () => {
    const id = nextInsertId.current++;
    setInserted((rows) => [...rows, { id, cells: columns.map(() => undefined) }]);
    setSel({ r: baseRows + inserted.length, c: 0 });
  };
  const emptyState = !loading && !error && (appliedFilter
    ? <ResultEmpty illustrated title={t("No rows match these filters")} detail={t("Clear the filters to show all rows.")}
        action={<button type="button" disabled={busy} onClick={() => applyFilter("")}>{t("Clear filters")}</button>} />
    : <ResultEmpty illustrated title={t(page ? "No rows on this page" : "This table is empty")}
        action={!page && editable && <button type="button" disabled={busy} onClick={addRow}><Plus size={14} />{t("Add a row")}</button>} />);
  const activeMetadata = metadata?.kind === mode ? metadata : undefined;
  const showingMetadata = mode === "indexes" || mode === "foreignKeys";
  const refresh = () => {
    if (showingMetadata) {
      setMetadata(undefined);
      setMetadataReload((n) => n + 1);
    } else if (mode === "structure") {
      setStructureReload((n) => n + 1);
    } else if (error?.reconnectable) {
      reconnect();
    } else {
      void guard(() => {
        if (!structure) setStructureReload((n) => n + 1);
        void load(true);
      });
    }
  };

  const scopedTotal = total?.scope === countScope ? total : undefined;
  const count = scopedTotal?.value;
  const locale = document.documentElement.lang || undefined;
  const range = baseRows
    ? `${(loadedOffset + 1).toLocaleString(locale)}–${(loadedOffset + baseRows).toLocaleString(locale)}`
    : "0";
  const totalBig = count?.result && !count.error ? BigInt(count.result) : undefined;
  const totalText = totalBig !== undefined ? totalBig.toLocaleString(locale) : undefined;
  const unknownTotal = count || error ? "Total unavailable" : "Counting…";
  const allowMatchingExport = operation === "export" && (kind === "mysql" || kind === "postgres" || kind === "sqlite");
  // A failed or pending read can leave the previous grid on screen.
  let exportScope: FilteredExport | undefined;
  if (allowMatchingExport && data && loadedScope === queryScope) {
    const { filter, visualFilter, orderBy, orderDesc } = loadedScope;
    const exportOrder = orderBy === undefined ? { orderDesc: false } : { orderBy, orderDesc };
    if (filter?.trim() && !visualFilter && protection === "automatic") exportScope = { filter, ...exportOrder };
    if (!filter && visualFilter?.conditions.length) exportScope = { visualFilter, ...exportOrder };
  }
  const totalPages = totalBig !== undefined
    ? Math.max(1, Number((totalBig + BigInt(limit - 1)) / BigInt(limit)))
    : undefined;
  const rangeText = totalBig !== undefined && totalText !== undefined
    ? baseRows
      ? tfPlural(totalBig, "{range} of {total} row", "{range} of {total} rows", { range, total: totalText })
      : tfPlural(totalBig, "{total} total row", "{total} total rows", { total: totalText })
    : tfPlural(baseRows, "{range} row", "{range} rows", { range });

  const applyPageJump = (fromEnter = false) => {
    if (!fromEnter) {
      if (skipNextPageBlurRef.current) {
        skipNextPageBlurRef.current = false;
        return;
      }
      if (confirmingGuardRef.current) return;
    } else {
      skipNextPageBlurRef.current = true;
    }
    const raw = pageDraft.trim();
    if (!/^[0-9]+$/.test(raw)) {
      if (fromEnter) skipNextPageBlurRef.current = false;
      setPageDraft(String(page + 1));
      return;
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      if (fromEnter) skipNextPageBlurRef.current = false;
      setPageDraft(String(page + 1));
      return;
    }
    const targetPage = totalPages !== undefined ? Math.min(parsed, totalPages) : parsed;
    if (targetPage - 1 === page) {
      if (fromEnter) skipNextPageBlurRef.current = false;
      setPageDraft(String(page + 1));
      return;
    }
    changePage(targetPage - 1, () => {
      setPageDraft(String(page + 1));
    });
  };

  const pendingBreakdownLabel = tf("{insert} inserted · {update} updated · {delete} deleted", {
    insert: pendingBreakdown.inserted,
    update: pendingBreakdown.updated,
    delete: pendingBreakdown.deleted,
  });

  return (
    <div className="tableview" ref={root}>
      <div className="toolbar table-toolbar">
        <div className="seg" role="group" aria-label={t("Table view")}>
          <button className={mode === "data" ? "on" : ""} aria-pressed={mode === "data"} onClick={() => setMode("data")}>
            {t("Data")}
          </button>
          <button className={mode === "structure" ? "on" : ""} aria-pressed={mode === "structure"} onClick={() => setMode("structure")}>
            {t("Structure")}
          </button>
          <button className={mode === "indexes" ? "on" : ""} aria-pressed={mode === "indexes"} onClick={() => setMode("indexes")}>{t("Indexes")}</button>
          <button className={mode === "foreignKeys" ? "on" : ""} aria-pressed={mode === "foreignKeys"} onClick={() => setMode("foreignKeys")}>{t("Foreign keys")}</button>
        </div>
        <div className="workspace-tools table-tools">
          {mode === "data" && editable && <>
            <button disabled={loading || busy} onClick={addRow} title={t("Add a row")} aria-label={t("Add a row")}>
              <Plus size={14} /><span className="table-row-label">{t("Row")}</span></button>
            <button onClick={toggleDelete} disabled={!sel || loading || busy} title={t("Delete or restore the selected row")} aria-label={t("Delete or restore the selected row")}>
              <Minus size={14} /><span className="table-row-label">{t("Row")}</span></button>
            <button type="button" onClick={setNull} disabled={!rowSelected || !editing?.canEdit(rowSelected.c) || editing.rowState(rowSelected.r) === "deleted"} title={t("Set the selected cell to NULL")} aria-label={t("Set the selected cell to NULL")}>
              <CircleSlash size={14} /><span className="table-row-label">NULL</span>
            </button>
            <button type="button" onClick={setEmptyString} disabled={!rowSelected || !editing?.canEdit(rowSelected.c) || editing.rowState(rowSelected.r) === "deleted"} title={t("Set empty string")} aria-label={t("Set empty string")}>
              <span className="table-empty-glyph" aria-hidden="true">""</span><span className="table-row-label">{t("Empty")}</span>
            </button>
          </>}
          {mode === "structure" && allowTableWrites && <button disabled={busy || structureLoading || pendingCount > 0}
            title={pendingTitle} onClick={() => {
              if (structureError !== null || !structure) {
                setStructureError(null);
                setStructureLoading(true);
                setStructureReload((n) => n + 1);
              }
              setOperation("schema");
            }}><Settings2 size={14} />{t("Edit structure")}</button>}
          {mode === "data" && allowTableWrites && <button className="tool-icon" disabled={busy || !colNames.length || pendingCount > 0}
            title={pendingTitle ?? t("Import table data")} onClick={() => setOperation("import")} aria-label={t("Import table data")}><FileUp size={14} /></button>}
          {mode === "data" && <button className="tool-icon" disabled={busy} title={t("Export table data")} onClick={() => setOperation("export")} aria-label={t("Export table data")}><FileDown size={14} /></button>}
          {mode === "data" && <button className={rowOpen ? "row-details-toggle on" : "row-details-toggle"} aria-expanded={rowOpen}
            disabled={!display?.rows.length || loading} title={t("Row details")} aria-label={t("Row details")}
            onClick={toggleRowDetails}><List size={16} /><span className="table-row-label">{t("Row details")}</span></button>}
          <button className="tool-icon" onClick={refresh} disabled={busy || (mode === "data" && loading)} title={t("Refresh")} aria-label={t("Refresh")}>
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      {mode === "data" && <>
        <div className="toolbar table-filter-bar">
          <button ref={filterToggleRef} disabled={!colNames.length} aria-expanded={showFilters} className={appliedFilter || showFilters ? "on-btn" : ""} onClick={() => setShowFilters((v) => !v)}>
            <Filter size={14} />{t("Filters")}
          </button>
          {protection === "automatic" && !showFilters && <div className="filter">
            <span className="muted">WHERE</span>
            <SqlInput kind={kind} table={table} columns={colNames} value={filterDraft} onChange={setFilterDraft}
              onSubmit={() => applyFilter(filterDraft.trim())} placeholder={t("id > 10 AND name LIKE 'a%'   (Enter to apply)")} dark={dark} />
          </div>}
          {protection !== "automatic" && !showFilters && <span className="muted table-filter-hint">
            <Info size={13} aria-hidden="true" />
            {t("Use visual filters on protected connections")}
          </span>}
          {appliedFilter && <div className="applied-filter">
            <span className="muted">{t("Applied filter")}</span>
            <code title={appliedFilter}>{appliedFilter}</code>
            <button className="icon-btn" disabled={busy || loading} onClick={() => applyFilter("")} title={t("Clear filters")} aria-label={t("Clear filters")}><X size={14} /></button>
          </div>}
        </div>
        {showFilters && <VisualFilter columns={colNames} applied={visualFilter} onClose={() => { restoreFilterFocus.current = true; setShowFilters(false); }} onApply={(next) => applyFilter("", next)} />}
      </>}

      {mode === "data" && pendingCount > 0 && (
        <div className="pending-bar">
          <span className="pending-summary">
            {tfPlural(pendingCount, "{count} pending change", "{count} pending changes", { count: pendingCount })}
          </span>
          <span className="pending-breakdown" title={pendingBreakdownLabel} aria-label={pendingBreakdownLabel}>
            <span className={`pending-chip is-insert${pendingBreakdown.inserted ? " is-active" : ""}`}>+{pendingBreakdown.inserted}</span>
            <span className="pending-sep" aria-hidden="true">/</span>
            <span className={`pending-chip is-update${pendingBreakdown.updated ? " is-active" : ""}`}>{pendingBreakdown.updated}</span>
            <span className="pending-sep" aria-hidden="true">/</span>
            <span className={`pending-chip is-delete${pendingBreakdown.deleted ? " is-active" : ""}`}>-{pendingBreakdown.deleted}</span>
          </span>
          <span className="spacer" />
          <button onClick={showPreview} disabled={busy}><Eye size={14} />{t("Preview SQL")}</button>
          <button onClick={() => void confirmDiscard()} disabled={busy || loading}><Undo2 size={14} />{t("Discard")}</button>
          <button className="primary" onClick={() => void commit()} disabled={busy}>
            <Check size={14} />
            {working && operation !== "export" ? t("Committing…") : t("Commit ⌘S")}
          </button>
        </div>
      )}

      {error && mode === "data" && <div>
        <pre className="error">{error.text}</pre>
        {error.reconnectable && <div className="toolbar">
          <button type="button" onClick={reconnect} disabled={busy || loading}>
            <RefreshCw size={14} />{t(reconnecting ? "Reconnecting…" : "Reconnect and refresh")}
          </button>
        </div>}
      </div>}
      {conflict && mode === "data" && <div className="toolbar">
        <button onClick={refresh}><RefreshCw size={14} />{t("Discard and reload rows")}</button>
      </div>}
      {structureError !== null && !showingMetadata && <pre className="error">{t("Unable to load table structure; editing is unavailable.")}{structureError ? ` ${structureError}` : ""}</pre>}

      {((mode === "data" && loading && !display) || (mode === "structure" && structureLoading && !structure)) && <>
        <div className="loading-grid" aria-hidden="true">
          <div className="loading-grid-header" />
          {Array.from({ length: 40 }, (_, i) => <div className="loading-grid-row" key={i} />)}
        </div>
        {mode === "structure" && <div className="statusbar loading-status" role="status" aria-live="polite">
          <span className="loading-spinner" aria-hidden="true" />
          {t("Loading structure…")}
        </div>}
      </>}

      {mode === "data" && display && (
        <div className="table-content" data-reloading={loading ? "true" : undefined}>
          {loading && <div className="table-loading-bar" role="progressbar" aria-label={t("Loading rows…")} />}
          <DataGrid
            result={display}
            fallbackColumns={colNames}
            orderBy={orderBy}
            orderDesc={orderDesc}
            onSort={sort}
            rowOffset={loadedOffset}
            editing={editing}
            resetKey={data}
            selection={gridSelection}
            onSelectionSummaryChange={setSelectionSummary}
            hideCellDetails={rowOpen}
            emptyState={display.rows.length ? undefined : (emptyState || undefined)}
            bodyRef={gridBodyRef}
            columnWidthKey={columnWidthKey}
            onFilterByValue={filterByValue}
            canFilterByValue={canFilterByValue}
            filterByValueDisabled={loading || busy}
            exportSelection={exportSelection}
          />
          {rowOpen && rowSelected && <RowDetails
            columns={columns} types={colTypes} primaryKeys={pk}
            row={display.rows[rowSelected.r]} selected={rowSelected} editing={editing}
            offset={loadedOffset} count={display.rows.length} onSelect={setSel}
            onClose={closeRowDetails} />}
        </div>
      )}

      {mode === "data" && <div className="statusbar table-status">
        <div className="workspace-tools" role="group" aria-label={t("Pagination")}>
          <button type="button" disabled={page === 0 || loading || busy} title={t("First page")} aria-label={t("First page")} onClick={() => changePage(0)}>
            <ChevronsLeft size={14} />
          </button>
          <button type="button" disabled={page === 0 || loading || busy} title={t("Previous page")} aria-label={t("Previous page")} onClick={() => changePage((p) => p - 1)}>
            <ChevronLeft size={14} />
          </button>
          <span className="table-row-count" aria-live="polite" title={count?.error}>
            {data ? rangeText : "—"}
            {data && totalText === undefined && ` · ${t(unknownTotal)}`}
          </span>
          <button type="button" disabled={!data?.hasMore || loading || busy} title={t("Next page")} aria-label={t("Next page")} onClick={() => changePage((p) => p + 1)}>
            <ChevronRight size={14} />
          </button>
          {(totalPages === undefined || totalPages > 1 || page > 0) && (
            <span className="table-page-jump-wrap">
              <input
                className="table-page-jump"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                value={pageDraft}
                aria-label={t("Go to page")}
                title={totalPages !== undefined ? tf("Page {page} of {total}", { page: page + 1, total: totalPages }) : tf("Page {page}", { page: page + 1 })}
                disabled={busy || loading || !data}
                onChange={(e) => { skipNextPageBlurRef.current = false; setPageDraft(e.target.value); }}
                onBlur={() => applyPageJump(false)}
                onKeyDown={(e) => {
                  if (isImeKey(e.nativeEvent)) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    applyPageJump(true);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    skipNextPageBlurRef.current = false;
                    setPageDraft(String(page + 1));
                  }
                }}
              />
              {totalPages !== undefined && <span className="muted table-page-total">/ {totalPages.toLocaleString(locale)}</span>}
            </span>
          )}
          <input
            className="table-page-size" type="text" inputMode="numeric" autoComplete="off" spellCheck={false}
            value={limitDraft} aria-label={t("Rows per page")} aria-invalid={invalidLimit}
            aria-describedby={invalidLimit ? limitErrorId : undefined}
            title={t("Rows per page · Enter to apply")} disabled={busy || (loading && !!data)}
            onChange={(e) => { skipNextLimitBlurRef.current = false; setLimitDraft(e.target.value); setInvalidLimit(false); }}
            onBlur={() => applyLimit(true, false)}
            onKeyDown={(e) => {
              if (isImeKey(e.nativeEvent)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                applyLimit(false, true);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                skipNextLimitBlurRef.current = false;
                setLimitDraft(String(limit));
                setInvalidLimit(false);
              }
            }}
          />
          <span className="muted">{t("/ page")}</span>
        </div>
        {invalidLimit && <span className="table-page-error" id={limitErrorId} role="alert">
          {tf("Enter a whole number from 1 to {max}.", { max: MAX_PAGE_SIZE })}
        </span>}
        {!loading && data && (selectionSummary.mode === "range" || selectionSummary.mode === "rows") && (
          <div className="grid-selection-actions">
            <span className="table-selection-summary" role="status" aria-live="polite">
              {selectionSummary.mode === "rows"
                ? tfPlural(selectionSummary.rowCount, "{count} row selected", "{count} rows selected", { count: selectionSummary.rowCount })
                : <>
                    {tfPlural(selectionSummary.cellCount, "{count} cell selected", "{count} cells selected", { count: selectionSummary.cellCount })}
                    {selectionSummary.rowCount > 1 && selectionSummary.colCount > 1 && (
                      <span className="table-selection-dims">({selectionSummary.rowCount}×{selectionSummary.colCount})</span>
                    )}
                  </>}
            </span>
            <SelectionExportButton
              disabled={loading || busy || !display?.rows.length || allSelectedRowsDeleted}
              exporting={exportingSelection}
              onExport={handleFooterExportSelection}
            />
          </div>
        )}
        {loading ? <span className="loading-status" role="status"><span className="loading-spinner" aria-hidden="true" />{t("Loading rows…")}</span> : data && <>
          {(kind === "postgres" || kind === "mysql") && <span className="muted table-info" title={t("Table browsing uses a separate connection and shows committed data.")} aria-label={t("Table browsing uses a separate connection and shows committed data.")}><Info size={14} /></span>}
          {!editable && structure && protection !== "browseOnly" && <span className="muted">{t(isView ? "view · read-only" : "no primary key · read-only")}</span>}
          {editable && <span className="muted table-edit-hint">{t("double-click to edit · Enter saves · Esc cancels")}</span>}
          <code className="muted sql-line" title={data.sql}>{data.sql}</code>
          <span className="muted table-elapsed">{data.result.elapsedMs} ms</span>
        </>}
      </div>}

      {mode === "structure" && structure && <DataGrid result={structure} />}
      {showingMetadata && (activeMetadata?.result
        ? <DataGrid result={activeMetadata.result} />
        : activeMetadata?.error
          ? <pre className="error">{activeMetadata.error}</pre>
          : <div className="statusbar loading-status" role="status"><span className="loading-spinner" aria-hidden="true" />{t("Loading structure…")}</div>)}

      {operation === "schema" && <SchemaEditor sessionId={sessionId} schema={schema} table={table} columns={colNames}
        columnMeta={columnMeta}
        structureVersion={structureVersion}
        structureRefreshing={structureLoading}
        structureRefreshError={structureError}
        onRetryStructureRefresh={() => {
          setStructureError(null);
          setStructureLoading(true);
          setStructureReload((n) => n + 1);
        }}
        connectionName={connectionName} env={env} kind={kind} protection={protection} onBusy={setBusy}
        onClose={() => setOperation(undefined)}
        onApplied={(_appliedTable, options) => {
          if (!options?.keepOpen) setOperation(undefined);
          // Mark refresh in flight synchronously so an open or reopened modal never observes a stale non-refreshing frame.
          setStructureError(null);
          setStructureLoading(true);
          setStructureReload((n) => n + 1);
          setMetadataReload((n) => n + 1);
          const changedQuery = page !== 0 || !!orderBy || !!filter || !!visualFilter;
          setPage(0);
          setOrderBy(undefined);
          setOrderDesc(false);
          setFilter("");
          setFilterDraft("");
          setVisualFilter(undefined);
          setData(null);
          if (changedQuery) resetTotal();
          else void load(true);
          onSchemaChanged();
        }}
      />}
      {(operation === "import" || operation === "export") && <TableTransfer sessionId={sessionId} schema={schema} table={table}
        connectionName={connectionName} env={env} columns={colNames} mode={operation} onBusy={setBusy} onClose={() => setOperation(undefined)}
        matching={allowMatchingExport ? {
          scope: exportScope, countId: scopedTotal?.id,
          total: count && (totalText === undefined ? t(unknownTotal) : tf("Matching rows: {count}", { count: totalText })),
        } : undefined}
        onImported={() => { setOperation(undefined); void load(true); }} />}

      {preview && (
        <Modal
          title={t("Pending SQL")}
          className="wide"
          busy={busy}
          onClose={() => setPreview(null)}
          footer={(dismiss) => <>
            <button type="button" onClick={() => void copyPreviewSql()}>
              {copiedPreview ? <Check size={14} /> : <Copy size={14} />}
              {t(copiedPreview ? "Copied" : "Copy")}
            </button>
            <span className="spacer" />
            <button type="button" onClick={dismiss} disabled={busy}>
              <X size={14} />{t("Close")}
            </button>
            <button type="button" className="primary" onClick={() => void commit()} disabled={busy}>
              <Check size={14} />{t("Commit")}
            </button>
          </>}
        >
          <p className="sql-dialog-target" data-production={env === "production"}>{env === "production" && <span>{t("PROD")} · </span>}
            {connectionName} / {schema}.{table}
          </p>
          <pre className="sql-preview">{preview.map((s) => `${s};`).join("\n")}</pre>
          <p className="muted small">{t("Runs in one transaction. Each UPDATE / DELETE must match exactly one row, or everything is rolled back.")}</p>
        </Modal>
      )}
    </div>
  );
}
