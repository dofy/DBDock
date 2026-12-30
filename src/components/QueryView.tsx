import { backendErrorSummary, t, tf, tfPlural } from "../i18n";
import { AlertTriangle, AlignLeft, ChevronDown, FileDown, FileUp, History, ListTree, Play, RotateCw, Square } from "lucide-react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { useFeedbackDialog } from "./FeedbackDialog";
import { isImeKey, topLayer } from "../layers";
import { selectedOrCurrentStatement } from "../sqlStatement";
import { executingStatement, sqlStatementHighlight } from "../sqlStatementHighlight";
import { tabFocusEscapeExtension } from "../editorFocus";
import { createEditorTheme } from "../editorTheme";
import { parseSqlErrorLocation, resolveDocumentErrorLocation } from "../sqlErrorLocation";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import CodeMirror, { type ReactCodeMirrorRef } from "@uiw/react-codemirror";
import { EditorView, keymap, tooltips, type ViewUpdate } from "@codemirror/view";
import { getCM, Vim } from "@replit/codemirror-vim";
import { EditorSelection, Prec } from "@codemirror/state";
import { api, errorDiagnostic, errText, type ExecutionPlan, type Kind, type PlanMode, type QueryResult, type SqlProtection } from "../api";
import type { CompletionCatalog } from "../sqlCompletionCatalog";
import { QueryOutput } from "./QueryOutput";
import { ResultEmpty, type DataGridExportSelection, type DataGridExportSelectionHandle, type GridSelectionSummary } from "./DataGrid";
import { SelectionExportButton } from "./SelectionExportButton";
import { ExecutionPlanView } from "./ExecutionPlanView";
import { InlineErrorCard } from "./InlineErrorCard";
import { querySqlExtensions } from "../sqlComplete";
import { clampSqlEditorShare, DEFAULT_SQL_EDITOR_SHARE, MAX_SQL_EDITOR_SHARE, MIN_SQL_EDITOR_SHARE, updateSettings, useSettings } from "../settings";
import { vimExtension } from "./CodeEditor";
import { serializeResult, type ExportFormat } from "../sqlResultExport";
import { confirmSqlWrite } from "../sqlWriteConfirmation";
import { CommandPalette } from "./CommandPalette";
import { SqlAssistant, type AssistProps } from "./AiSupport";
import { useToast } from "./Toast";

import { type EditorQueue, QueueCancelled, type QueryJob } from "../editorQueue";

const editorSetup = { foldGutter: false };

interface Props {
  queue: EditorQueue;
  onBusy: (busy: boolean, queued?: boolean) => void;
  sessionId: string;
  canCancelQuery: boolean;
  protection: SqlProtection;
  connectionName: string;
  database: string;
  env: string;
  kind: Kind;
  history: string[];
  visible: boolean;
  focusRequest: number;
  assistant: AssistProps;
  onExecuted: (sql: string) => void;
  value: string;
  onChange: (v: string) => void;
  completionCatalog: CompletionCatalog;
  completionRevision: number;
  onCompletionChanged: (clearColumns: boolean) => void;
  dark: boolean;
}

type ExecutionMode = "all" | "selection" | "statement";

interface ExecutionOrigin {
  sql: string;
  doc: string;
  range: { from: number; to: number };
  mode: ExecutionMode;
  time: string;
  canExportAll: boolean;
}

interface ErrorContext {
  sql: string;
  doc: string;
  rangeFrom: number;
  rangeTo: number;
  planMode?: PlanMode;
}

type PlanState =
  | { mode: PlanMode; status: "running" }
  | { mode: PlanMode; status: "ready"; plan: ExecutionPlan }
  | { mode: PlanMode; status: "error"; error: string; ctx: ErrorContext };

function formatLiveElapsed(ms: number): string {
  const tenths = Math.floor(Math.max(0, ms) / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const totalSeconds = Math.floor(tenths / 10);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

/** Isolated 100ms live timer so ticks never re-render the SQL editor or result grid. */
function LiveElapsedText({ active }: { active: boolean }) {
  const [ms, setMs] = useState(0);
  useEffect(() => {
    if (!active) {
      setMs(0);
      return;
    }
    const startedAt = performance.now();
    setMs(0);
    const timer = window.setInterval(() => {
      setMs(Math.max(0, Math.round(performance.now() - startedAt)));
    }, 100);
    return () => window.clearInterval(timer);
  }, [active]);
  return <>{formatLiveElapsed(ms)}</>;
}

export function QueryView({ queue, onBusy, sessionId, canCancelQuery, protection, connectionName, database, env, kind, history, visible, focusRequest, assistant, onExecuted, value, onChange, completionCatalog, completionRevision, onCompletionChanged, dark }: Props) {
  const [results, setResults] = useState<QueryResult[]>([]);
  const [plan, setPlan] = useState<PlanState | null>(null);
  const [showPlan, setShowPlan] = useState(false);
  const [active, setActive] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [errorContext, setErrorContext] = useState<ErrorContext | null>(null);
  const [running, setRunning] = useState(false);
  const [runningSnapshot, setRunningSnapshot] = useState(false);
  const [queued, setQueued] = useState(false);
  const [queuePosition, setQueuePosition] = useState(0);
  const [origin, setOrigin] = useState<ExecutionOrigin>();
  const [progress, setProgress] = useState<number | null>(null);
  const resultStripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!showPlan) {
      resultStripRef.current?.querySelector(".chip.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [active, results.length, showPlan]);
  const docRevRef = useRef(0);
  const [docRev, setDocRev] = useState(0);
  const valueRef = useRef(value);
  valueRef.current = value;
  const activeExecutionRef = useRef<{
    sql: string;
    originRange: { from: number; to: number };
    view?: EditorView | null;
    lastDoc?: string;
    lastDocRev?: number;
    lastHighlight?: { from: number; to: number };
    matchedAtExecute?: boolean;
  } | null>(null);
  const job = useRef<QueryJob | null>(null);
  const onBusyRef = useRef(onBusy);
  onBusyRef.current = onBusy;
  const syncActiveExecution = useCallback((docOverride?: string, force = false) => {
    const activeExec = activeExecutionRef.current;
    if (!activeExec) return false;
    const view = ref.current?.view ?? activeExec.view;
    const doc = docOverride ?? view?.state.doc.toString() ?? valueRef.current;
    const { originRange, sql } = activeExec;
    const matches = originRange.from >= 0
      && originRange.to <= doc.length
      && doc.slice(originRange.from, originRange.to) === sql;
    const nextHighlight = matches ? originRange : { from: 0, to: 0 };
    setRunningSnapshot(!matches);
    if (view && ref.current?.view === view) {
      const prev = activeExec.lastHighlight;
      const revChanged = activeExec.lastDocRev !== docRevRef.current;
      const docChanged = activeExec.lastDoc !== doc;
      if (force || revChanged || docChanged || !prev || prev.from !== nextHighlight.from || prev.to !== nextHighlight.to) {
        activeExec.lastHighlight = nextHighlight;
        activeExec.lastDoc = doc;
        activeExec.lastDocRev = docRevRef.current;
        view.dispatch({ effects: executingStatement.of(nextHighlight) });
      }
    }
    return matches;
  }, []);
  useLayoutEffect(() => {
    syncActiveExecution();
  }, [value, docRev, queued, syncActiveExecution]);
  const submit = async <T,>(work: (id: string) => Promise<T>, stop = (id: string) => api.cancel(sessionId, id)) => {
    const item = queue.submit(work, stop, (isQueued) => {
      setQueued(isQueued);
      onBusyRef.current(true, isQueued);
      syncActiveExecution(undefined, true);
    }, setQueuePosition);
    job.current = item;
    try { return await item.promise; }
    finally { job.current = null; setQueued(false); setQueuePosition(0); }
  };
  const [elapsed, setElapsed] = useState<number | null>(null);
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [exporting, setExporting] = useState(false);
  const [exportingSelection, setExportingSelection] = useState(false);
  const exportSelectionRef = useRef<DataGridExportSelectionHandle | null>(null);
  const [selectionSummary, setSelectionSummary] = useState<GridSelectionSummary>({
    mode: "none",
    rowCount: 0,
    colCount: 0,
    cellCount: 0,
    selectedRows: [],
  });
  const assistFocus = assistant?.focusRequest != null;
  const [hasSelection, setHasSelection] = useState(false);
  // @uiw reconfigures CodeMirror when these props change identity. Reconfiguring
  // on every keystroke discards the snippet tab stops installed by CodeMirror.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const changeEditor = useCallback((text: string) => onChangeRef.current(text), []);
  const updateEditor = useCallback((update: ViewUpdate) => {
    if (update.selectionSet || update.docChanged) setHasSelection(!update.state.selection.main.empty);
    if (update.docChanged) {
      docRevRef.current += 1;
      if (activeExecutionRef.current) setDocRev(docRevRef.current);
    }
  }, []);
  const [showRunOptions, setShowRunOptions] = useState(false);
  const [runMenuBelow, setRunMenuBelow] = useState(false);
  const runMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!visible) setShowRunOptions(false);
  }, [visible]);
  useEffect(() => {
    const el = runMenuRef.current;
    if (!showRunOptions || !el) return;
    const dismiss = () => setShowRunOptions(false);
    el.addEventListener("dbdock:dismiss-menu", dismiss);
    return () => el.removeEventListener("dbdock:dismiss-menu", dismiss);
  }, [showRunOptions]);
  const [showHistory, setShowHistory] = useState(false);
  const historyButton = useRef<HTMLButtonElement>(null);
  const toast = useToast();
  const { ask, message } = useFeedbackDialog();
  const executing = useRef(false);
  const ref = useRef<ReactCodeMirrorRef>(null);
  const [editor, setEditor] = useState<EditorView | null>(null);
  const runOptionsButton = useRef<HTMLButtonElement>(null);
  const runAllButton = useRef<HTMLButtonElement>(null);
  const initiallyFocused = useRef(false);
  const editorId = useId();
  const [tooltipHost, setTooltipHost] = useState<HTMLDivElement | null>(null);
  const queryPane = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const resize = useRef<{ pointerId: number; startY: number; height: number; share: number } | null>(null);
  const [pendingShare, setPendingShare] = useState<number | null>(null);

  const lastHandledFocusToken = useRef(0);
  useEffect(() => {
    // Only focus the editor for an explicit, unconsumed focusRequest token.
    // Delay marking the token consumed until focus actually succeeds so React
    // StrictMode double-effect cleanup or delayed editor mount never drops it.
    if (!visible || assistFocus || !focusRequest || focusRequest === lastHandledFocusToken.current) return;
    let cancelled = false;
    const frame = requestAnimationFrame(() => {
      if (cancelled) return;
      const view = ref.current?.view ?? editor;
      if (!view) return;
      if (view.dom.closest("[hidden]") || topLayer() || document.activeElement?.closest(".sql-tab-rename-input")) {
        lastHandledFocusToken.current = focusRequest;
        return;
      }

      view.focus();
      if (view.hasFocus || view.contentDOM.contains(document.activeElement)) {
        lastHandledFocusToken.current = focusRequest;
      }
      if (initiallyFocused.current) return;
      initiallyFocused.current = true;
      // New blank SQL tabs are ready for typing even when Vim is enabled.
      if (view.state.doc.length === 0) {
        const cm = getCM(view);
        if (cm?.state.vim && !cm.state.vim.insertMode) Vim.handleKey(cm, "i", "user");
      }
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [visible, focusRequest, assistFocus, editor]);

  const sqlTarget = (all = false) => {
    const view = ref.current?.view;
    const doc = view?.state.doc ?? value;
    const selection = view?.state.selection.main;
    const range = all ? { from: 0, to: doc.length } : selectedOrCurrentStatement(doc, selection?.from ?? 0, selection?.to ?? 0, kind);
    if (typeof range === "string") return range;
    const text = typeof doc === "string" ? doc.slice(range.from, range.to) : doc.sliceString(range.from, range.to);
    const mode: ExecutionMode = all ? "all" : selection && !selection.empty ? "selection" : "statement";
    return { range, text, view, mode };
  };
  const executeTarget = async (target: {
    text: string;
    originRange: { from: number; to: number };
    highlightRange: { from: number; to: number };
    isSnapshot: boolean;
    mode: ExecutionMode;
    view?: EditorView | null;
    docSnapshot: string;
  }) => {
    if (executing.current || exporting || protection === "browseOnly" || !target.text.trim()) return;
    const { text, view, originRange, highlightRange, isSnapshot, mode, docSnapshot } = target;
    executing.current = true;
    onBusy(true);
    activeExecutionRef.current = {
      sql: text,
      originRange,
      view,
      lastDoc: view?.state.doc.toString() ?? valueRef.current,
      lastDocRev: docRevRef.current,
      lastHighlight: highlightRange,
      matchedAtExecute: !isSnapshot,
    };
    // Pin highlightRange (empty {0,0} for mismatched historical snapshots so
    // sqlStatementHighlight suppresses cursor-statement fallback highlighting).
    view?.dispatch({ effects: executingStatement.of(highlightRange) });
    let t0: number | undefined;
    let metadataChanged = true;
    try {
      const confirmed = protection === "confirm" && await api.sqlNeedsConfirmation(sessionId, text);
      if (confirmed && !(await confirmSqlWrite(ask, {
        connectionName, env, object: database, sql: text,
        title: t("Confirm SQL execution"), action: t("Run"),
        summary: t(mode === "all" ? "Run all SQL (⇧⌘↵)" : mode === "selection" ? "Run selected SQL" : "Run current statement"),
      }))) return;
      setRunning(true);
      syncActiveExecution(undefined, true);
      setShowPlan(false);
      setError(null);
      setErrorContext(null);
      const { results: r, metadataChanged: changed, canExportAll } = await submit(id => {
        const matchedNow = syncActiveExecution(undefined, true);
        if (activeExecutionRef.current) activeExecutionRef.current.matchedAtExecute = matchedNow;
        onExecuted(text);
        t0 = performance.now();
        return api.execute(sessionId, text, confirmed, id);
      });
      setOrigin({
        sql: text,
        doc: docSnapshot,
        range: originRange,
        mode,
        time: new Date().toLocaleTimeString(),
        canExportAll,
      });
      metadataChanged = changed;
      setResults(r);
      // Show the last result that has rows, like most clients.
      const idx = r.map((x) => x.columns.length > 0).lastIndexOf(true);
      setActive(idx >= 0 ? idx : Math.max(0, r.length - 1));
    } catch (e) {
      if (e instanceof QueueCancelled) return;
      const liveDoc = (ref.current?.view ?? view)?.state.doc.toString() ?? valueRef.current;
      const matchesNow = originRange.from >= 0 && originRange.to <= liveDoc.length
        && liveDoc.slice(originRange.from, originRange.to) === text;
      const matchedAtExecute = activeExecutionRef.current?.matchedAtExecute ?? !isSnapshot;
      setError(errorDiagnostic(e));
      setErrorContext(matchedAtExecute && matchesNow ? { sql: text, doc: liveDoc, rangeFrom: originRange.from, rangeTo: originRange.to } : null);
      setResults([]);
      setOrigin(undefined);
    } finally {
      activeExecutionRef.current = null;
      if (view && ref.current?.view === view) view.dispatch({ effects: executingStatement.of(null) });
      executing.current = false;
      onBusy(false);
      if (t0 !== undefined) {
        setElapsed(Math.round(performance.now() - t0));
        onCompletionChanged(metadataChanged);
      }
      setRunning(false);
      setRunningSnapshot(false);
    }
  };
  const run = async (all = false) => {
    setShowRunOptions(false);
    if (executing.current || exporting || protection === "browseOnly") return;
    const current = sqlTarget(all);
    if (current === "ambiguous") {
      toast("warning", t("Select the SQL you want to run, or use Run all"));
      return;
    }
    if (current === "empty" || !current.text.trim()) return;
    const docSnapshot = current.view?.state.doc.toString() ?? value;
    await executeTarget({
      text: current.text,
      originRange: current.range,
      highlightRange: current.range,
      isSnapshot: false,
      mode: current.mode,
      view: current.view,
      docSnapshot,
    });
  };
  const rerunOrigin = async () => {
    setShowRunOptions(false);
    if (!origin || executing.current || exporting || protection === "browseOnly") return;
    const view = ref.current?.view;
    const currentDoc = view?.state.doc.toString() ?? value;
    // Keep origin.range immutable across repeated reruns; only highlight it
    // when the original SQL still sits intact at that exact range.
    const matchesCurrentDoc = origin.range.to <= currentDoc.length
      && currentDoc.slice(origin.range.from, origin.range.to) === origin.sql;
    await executeTarget({
      text: origin.sql,
      originRange: origin.range,
      highlightRange: matchesCurrentDoc ? origin.range : { from: 0, to: 0 },
      isSnapshot: !matchesCurrentDoc,
      mode: origin.mode,
      view,
      docSnapshot: origin.doc,
    });
  };
  const explain = async (mode: PlanMode) => {
    setShowRunOptions(false);
    if (executing.current || exporting || protection === "browseOnly") return;
    const current = sqlTarget();
    if (typeof current === "string") {
      if (current === "ambiguous") toast("warning", t("Select one statement for the execution plan"));
      return;
    }
    const { text, view, range } = current;
    const docSnapshot = view?.state.doc.toString() ?? value;
    executing.current = true;
    onBusy(true);
    view?.dispatch({ effects: executingStatement.of(range) });
    let submitted = false;
    try {
      const analyze = mode === "analyze";
      if (analyze && !(await confirmSqlWrite(ask, {
        connectionName, env, object: database, sql: text,
        title: t("Run EXPLAIN ANALYZE"), action: t("Analyze"),
        summary: t("EXPLAIN ANALYZE executes this statement and can change data."),
      }))) return;
      setRunning(true);
      setShowPlan(true);
      const plan = await submit(id => {
        setPlan({ mode, status: "running" });
        submitted = true;
        return api.executionPlan(sessionId, text, mode, analyze, id);
      });
      setPlan({ mode, status: "ready", plan });
    } catch (e) {
      if (e instanceof QueueCancelled) { setShowPlan(false); return; }
      setPlan({
        mode,
        status: "error",
        error: errorDiagnostic(e),
        ctx: { sql: text, doc: docSnapshot, rangeFrom: range.from, rangeTo: range.to, planMode: mode },
      });
    } finally {
      if (view && ref.current?.view === view) view.dispatch({ effects: executingStatement.of(null) });
      if (submitted && mode === "analyze") onCompletionChanged(true);
      executing.current = false;
      onBusy(false);
      setRunning(false);
    }
  };
  const saveFile = async () => {
    try {
      const path = await save({ defaultPath: "query.sql", filters: [{ name: "SQL", extensions: ["sql"] }] });
      if (path) await api.writeSqlFile(path, ref.current?.view?.state.doc.toString() ?? value);
    } catch (e) { toast("error", errText(e)); }
  };
  const loadFile = async () => {
    try {
      const path = await open({ multiple: false, filters: [{ name: "SQL", extensions: ["sql"] }, { name: "All", extensions: ["*"] }] });
      if (!path || typeof path !== "string") return;
      const text = await api.readSqlFile(path);
      const current = ref.current?.view?.state.doc.toString() ?? value;
      if (current.trim() && text !== current && !(await ask(t("Replace the current SQL text?"), { title: t("Load SQL"), kind: "warning", okLabel: t("Load SQL") }))) return;
      onChange(text);
    } catch (e) { toast("error", errText(e)); }
  };
  const closeHistory = () => {
    setShowHistory(false);
    historyButton.current?.focus();
  };
  const chooseHistory = async (text: string) => {
    closeHistory();
    const current = ref.current?.view?.state.doc.toString() ?? value;
    if (current !== text) {
      if (current.trim() && !(await ask(t("Replace the current SQL text?"), { title: t("Query history"), kind: "warning", okLabel: t("Load into editor") }))) return;
      onChange(text);
    }
    ref.current?.view?.focus();
  };
  const formatEditor = async () => {
    const view = ref.current?.view;
    if (!view) return;
    const { doc, selection } = view.state;
    try {
      const { formatSqlEdit } = await import("../sqlFormat");
      if (view !== ref.current?.view || view.dom.closest("[hidden]") ||
          view.state.doc !== doc || !view.state.selection.eq(selection)) return;
      const { anchor, head } = selection.main;
      const edit = formatSqlEdit(doc.toString(), anchor, head, kind);
      if (edit) view.dispatch({
        changes: { from: edit.from, to: edit.to, insert: edit.text },
        selection: EditorSelection.single(edit.anchor, edit.head),
        scrollIntoView: true,
        userEvent: "format.sql",
      });
      view.focus();
    } catch {
      toast("warning", t("Could not format this SQL"));
    }
  };
  const formatRef = useRef(formatEditor);
  formatRef.current = formatEditor;
  useEffect(() => {
    if (!visible) return;
    const onAction = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId: string; action: string }>).detail;
      if (detail.sessionId === sessionId && detail.action === "format-sql") void formatRef.current();
    };
    window.addEventListener("dbdock:database-action", onAction);
    return () => window.removeEventListener("dbdock:database-action", onAction);
  }, [visible, sessionId]);

  const cancel = () => {
    job.current?.cancel().catch((e) => toast("error", errText(e)));
  };
  const saveRef = useRef(saveFile);
  saveRef.current = saveFile;
  const runRef = useRef(run);
  runRef.current = run;

  const { vim: vimOn, sqlEditorShare } = useSettings();
  const share = pendingShare ?? sqlEditorShare;
  const saveShare = (next: number) => {
    const adjusted = clampSqlEditorShare(next);
    if (sqlEditorShare !== adjusted) updateSettings({ sqlEditorShare: adjusted });
  };
  const editorLabel = t("SQL editor");
  const vimExt = useMemo(() => (vimOn ? [vimExtension(() => void runRef.current())] : []), [vimOn]);
  const focusExt = useMemo(() => tabFocusEscapeExtension(), []);
  const extensions = useMemo(
    () => [
      // Handle ⌘I and platform Mod-Enter / Mod-Shift-Enter with IME protection.
      // Strictly follow platform Mod (Meta on macOS, Ctrl elsewhere) so Ctrl+Enter
      // on macOS never triggers SQL execution.
      Prec.highest(EditorView.domEventHandlers({
        keydown(event, view) {
          if (isImeKey(event) || view.composing) return false;
          const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
          const isMod = isMac
            ? (event.metaKey && !event.ctrlKey && !event.altKey)
            : (event.ctrlKey && !event.metaKey && !event.altKey);
          if (isMod && event.key === "Enter") {
            event.preventDefault();
            if (!event.repeat) void runRef.current(event.shiftKey);
            return true;
          }
          if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
              event.key.toLowerCase() !== "i") return false;
          event.preventDefault();
          if (!event.repeat) void formatRef.current();
          return true;
        },
      })),
      // Vim handles `:w` and its editing commands.
      ...vimExt,
      focusExt,
      ...querySqlExtensions(kind, completionCatalog),
      ...(protection === "browseOnly" ? [] : [sqlStatementHighlight(kind)]),
      // Keep popups outside the editor's clipped scrolling pane, including in WebKit.
      ...(tooltipHost ? [tooltips({ parent: tooltipHost, position: "absolute" })] : []),
      EditorView.contentAttributes.of({ "aria-label": editorLabel }),
      Prec.highest(
        keymap.of([
          {
            key: "Mod-s",
            preventDefault: true,
            run: () => { void saveRef.current(); return true; },
          },
        ]),
      ),
    ],
    [kind, completionCatalog, completionRevision, tooltipHost, vimExt, focusExt, editorLabel, protection],
  );

  const cur = results[active];
  useEffect(() => {
    if (!cur || showPlan) {
      setSelectionSummary((prev) => (prev.mode === "none" ? prev : {
        mode: "none",
        rowCount: 0,
        colCount: 0,
        cellCount: 0,
        selectedRows: [],
      }));
    }
  }, [cur, showPlan]);
  const exportSelection = useMemo<DataGridExportSelection>(
    () => ({
      fileNameBase: `result-${active + 1}`,
      disabled: running || exporting,
      controllerRef: exportSelectionRef,
      onExportingChange: setExportingSelection,
    }),
    [active, running, exporting],
  );
  const handleFooterExportSelection = useCallback((fmt: ExportFormat) => {
    void exportSelectionRef.current?.exportSelection(fmt);
  }, []);
  const runScope = t(hasSelection ? "Run selected SQL" : "Run current statement");
  const focusEditor = () => ref.current?.view?.focus();
  const editSql = protection !== "browseOnly" && <button type="button" onClick={focusEditor}>{t("Back to SQL editor")}</button>;
  const emptyResult = <ResultEmpty illustrated title={t("No rows to display")} detail={t("Review the SQL or adjust its conditions and run it again.")} action={editSql} />;
  const jumpToOffset = (offset: number) => {
    const view = ref.current?.view;
    if (!view) return;
    const clamped = Math.max(0, Math.min(offset, view.state.doc.length));
    view.dispatch({
      selection: EditorSelection.cursor(clamped),
      scrollIntoView: true,
    });
    view.focus();
  };
  const resolveErrorJump = (rawError: string | null, ctx: ErrorContext | null) => {
    if (!rawError || !ctx) return undefined;
    const parsed = parseSqlErrorLocation(rawError, {
      kind,
      executedSql: ctx.sql,
      planMode: ctx.planMode,
    });
    if (!parsed) return undefined;
    const docText = ref.current?.view?.state.doc.toString() ?? value;
    return resolveDocumentErrorLocation(docText, parsed, ctx.rangeFrom, ctx.rangeTo, ctx.doc);
  };
  const queryErrorLoc = useMemo(() => resolveErrorJump(error, errorContext), [error, errorContext, value, kind]);
  const planErrorLoc = useMemo(
    () => (plan?.status === "error" ? resolveErrorJump(plan.error, plan.ctx) : undefined),
    [plan, value, kind],
  );
  const toggleRunMenu = () => {
    setShowRunOptions((prev) => {
      const next = !prev;
      if (next && runOptionsButton.current) {
        const rect = runOptionsButton.current.getBoundingClientRect();
        const spaceAbove = rect.top;
        const spaceBelow = window.innerHeight - rect.bottom;
        setRunMenuBelow(spaceAbove < 120 || spaceBelow >= spaceAbove);
      }
      return next;
    });
  };
  const queuedLabel = queuePosition > 1 ? tf("Queued (#{position})", { position: queuePosition }) : t("Queued");
  const runningPrefix = runningSnapshot ? t("Running previous SQL snapshot") : t("Running…");
  const queuedDisplay = runningSnapshot ? `${queuedLabel} · ${t("Running previous SQL snapshot")}` : queuedLabel;
  const uncancellableReason = running && !queued && !canCancelQuery ? t("This database cannot cancel a running query") : null;
  const viewSwitch = plan ? (
    <div className="seg pill query-view-switch" role="group" aria-label={t("SQL output")}>
      <button type="button" className={!showPlan ? "on" : undefined} aria-pressed={!showPlan} onClick={() => setShowPlan(false)}>{t("Query results")}</button>
      <button type="button" className={showPlan ? "on" : undefined} aria-pressed={showPlan} onClick={() => setShowPlan(true)}>{t("Execution plan")}</button>
    </div>
  ) : null;
  const resultTabs = error === null && results.length > 1 ? (
    <div ref={resultStripRef} className="query-output-tabs query-result-strip" role="group" aria-label={t("Query results")}>
      {results.map((r, i) => (
        <button key={i} type="button" className={`chip${i === active ? " on" : ""}`} aria-pressed={i === active} onClick={() => setActive(i)}>
          {r.columns.length ? tf("Result {number} ({count})", { number: i + 1, count: r.rows.length }) : `#${i + 1} (${r.rowsAffected ?? 0})`}
        </button>
      ))}
    </div>
  ) : null;
  const resultLeading = (viewSwitch || resultTabs) ? (
    <>
      {viewSwitch}
      {viewSwitch && resultTabs && <span className="result-heading-divider" aria-hidden="true" />}
      {resultTabs}
    </>
  ) : undefined;
  const staleBanner = origin && origin.doc !== value && !running ? (
    <div className="query-stale-banner stale-sql" role="status">
      <AlertTriangle size={14} aria-hidden="true" />
      <span>{t("SQL changed · previous result")}</span>
      <div className="query-stale-actions">
        <button type="button" className="link" onClick={() => void message([connectionName, database, origin.time].filter(Boolean).join(" · "), { title: t("Show executed SQL"), preview: origin.sql })}>
          {t("Show executed SQL")}
        </button>
        {protection !== "browseOnly" && (
          <button type="button" disabled={exporting} title={origin.sql} onClick={() => void rerunOrigin()}>
            <RotateCw size={13} aria-hidden="true" />{t("Run again")}
          </button>
        )}
      </div>
    </div>
  ) : undefined;
  const exportResult = async (all = false) => {
    if (!cur?.columns.length || exporting) return;
    if (executing.current) return;
    onBusy(true);
    setExporting(true);
    try {
      if (all && (!origin?.canExportAll || !(await ask(t("Run the original query again? The data or session may have changed."), { title: t("Export all rows"), preview: origin.sql, target: connectionName, okLabel: t("Export all rows") })))) return;
      if (!all && origin && origin.doc !== value && !(await ask(t("Export the previous result? The editor has changed."), { preview: origin.sql }))) return;
      const path = await save({ defaultPath: `result-${active + 1}.${format}`, filters: [{ name: format.toUpperCase(), extensions: [format] }] });
      if (!path) return;
      if (!all || !origin) { await api.writeSqlFile(path, serializeResult(cur, format)); return; }
      let request: ReturnType<typeof api.exportQuery> | undefined;
      let cancelled = false;
      let complete = false;
      setProgress(0);
      try {
        const count = await submit(() => {
          request = api.exportQuery(sessionId, origin.sql, path, format, rows => {
            if (!complete) setProgress(rows);
          });
          return request.promise;
        }, async () => { cancelled = true; request?.cancel(); });
        toast("ok", tf("{count} row(s)", { count }));
      } catch (error) {
        if (!cancelled && !(error instanceof QueueCancelled)) throw error;
      } finally { complete = true; setProgress(null); }
    } catch (e) {
      // Preserve the result when the save is unsuccessful.
      await message(errText(e), { kind: "error", title: t("Export result") });
    } finally {
      onBusy(false);
      setExporting(false);
    }
  };

  return (<>
    {editor && assistant && <SqlAssistant {...assistant} editor={editor} />}
    <div className="query" ref={queryPane} style={{ gridTemplateRows: `minmax(0, ${share}fr) auto auto minmax(0, ${100 - share}fr)` }}>
      <div className={`editor${vimOn ? " vim-on" : ""}`} id={editorId}>
        <CodeMirror ref={ref} onCreateEditor={setEditor} value={value} onChange={changeEditor} onUpdate={updateEditor}
          extensions={extensions} theme={createEditorTheme(dark)} height="100%" indentWithTab={false} basicSetup={editorSetup} />
        {vimOn && <span className="vim-badge">VIM</span>}
      </div>
      <div className="query-tooltip-host" ref={setTooltipHost} />
      <div className="toolbar query-toolbar" ref={toolbar}>
        {running ? (
          <button className="danger" onClick={cancel} disabled={!queued && !canCancelQuery} title={!queued && !canCancelQuery ? t("This database cannot cancel a running query") : t("Cancel the running query")}>
            <Square size={13} />
             {t("Cancel")} </button>
        ) : (
          <div className="query-run" onMouseDown={(event) => {
            // WebKit can blur the focused button before another button receives its click.
            if (showRunOptions && event.button === 0) event.preventDefault();
          }} onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setShowRunOptions(false);
          }} onKeyDown={(event) => {
            if (!showRunOptions || isImeKey(event.nativeEvent)) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              runOptionsButton.current?.focus();
              setShowRunOptions(false);
              return;
            }
            if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
              const items = Array.from(runMenuRef.current?.querySelectorAll<HTMLButtonElement>("button:enabled") ?? []);
              if (!items.length) return;
              const idx = items.indexOf(document.activeElement as HTMLButtonElement);
              if (idx < 0) return;
              event.preventDefault();
              const next = event.key === "Home" ? 0
                : event.key === "End" ? items.length - 1
                : (idx + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
              items[next]?.focus();
            }
          }}>
            <button className="primary" title={`${runScope} (⌘↵)`} aria-label={`${t("Run")} · ${runScope}`} disabled={exporting || protection === "browseOnly"} onClick={() => void run(false)}>
              <Play size={13} />{t("Run")}
            </button>
            <button ref={runOptionsButton} className="primary query-run-toggle" aria-label={t("Run options")} aria-expanded={showRunOptions}
              disabled={exporting || protection === "browseOnly"} onClick={(event) => {
                event.currentTarget.focus();
                toggleRunMenu();
              }} onKeyDown={(event) => {
                if (isImeKey(event.nativeEvent) || event.key !== "ArrowDown") return;
                event.preventDefault();
                if (showRunOptions) runAllButton.current?.focus();
                else toggleRunMenu();
              }}>
              <ChevronDown size={14} aria-hidden="true" />
            </button>
            {showRunOptions && <div ref={runMenuRef} role="menu" aria-label={t("Run options")} className={`menu query-run-options${runMenuBelow ? " open-below" : ""}`}>
              <button ref={runAllButton} role="menuitem" autoFocus title={t("Run all SQL (⇧⌘↵)")} onClick={() => {
                runOptionsButton.current?.focus();
                void run(true);
              }}><span>{t("Run all")}</span><kbd>⇧⌘↵</kbd></button>
              {(kind === "postgres" || kind === "mysql") && <button type="button" role="menuitem" disabled={!value.trim()} onClick={() => {
                runOptionsButton.current?.focus();
                void explain("analyze");
              }}>{t("Analyze query…")}</button>}
            </div>}
          </div>
        )}
        <button type="button" disabled={running || exporting || protection === "browseOnly" || !value.trim()} onClick={() => void explain("explain")}
          title={t("Explain the selected SQL or current statement")}>
          <ListTree size={14} aria-hidden="true" />{t("Explain")}
        </button>
        <button type="button" aria-keyshortcuts="Meta+I" disabled={!value.trim()} onClick={() => void formatEditor()}
          title={`${t("Beautify selection or all SQL")} (⌘I)`}>
          <AlignLeft size={14} aria-hidden="true" />{t("Format SQL")}
        </button>
        <div className="workspace-tools" role="group" aria-label={t("SQL files and history")}>
          <button onClick={() => void saveFile()} title={t("Save SQL to file")} aria-label={t("Save SQL to file")}><FileDown size={14} /></button>
          <button onClick={() => void loadFile()} title={t("Load SQL from file")} aria-label={t("Load SQL from file")}><FileUp size={14} /></button>
          <button ref={historyButton} type="button" title={t("Query history")} aria-label={t("Query history")} onClick={() => setShowHistory(true)}><History size={14} /></button>
        </div>
        {protection !== "browseOnly" && <span className={`muted query-hint${running || queued ? " is-active" : ""}`} title={uncancellableReason ?? (queued ? queuedDisplay : running ? runningPrefix : runScope)}>
          {queued ? queuedDisplay : running ? <>{runningPrefix} <LiveElapsedText active={running && !queued} /></> : runScope}
        </span>}
      </div>
      <div
        className={`query-splitter${pendingShare !== null ? " resizing" : ""}`}
        role="separator"
        tabIndex={0}
        aria-label={t("Resize SQL editor and results")}
        aria-controls={editorId}
        aria-orientation="horizontal"
        aria-valuemin={MIN_SQL_EDITOR_SHARE}
        aria-valuemax={MAX_SQL_EDITOR_SHARE}
        aria-valuenow={share}
        aria-valuetext={tf("SQL editor: {share}%", { share })}
        title={t("Drag to resize. Double-click to reset.")}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0 || !queryPane.current || !toolbar.current) return;
          const handle = event.currentTarget;
          const height = queryPane.current.clientHeight - toolbar.current.offsetHeight - handle.offsetHeight;
          if (height <= 0) return;
          event.preventDefault();
          handle.focus({ preventScroll: true });
          handle.setPointerCapture(event.pointerId);
          resize.current = { pointerId: event.pointerId, startY: event.clientY, height, share };
          setPendingShare(share);
        }}
        onPointerMove={(event) => {
          const drag = resize.current;
          if (drag?.pointerId === event.pointerId) {
            setPendingShare(clampSqlEditorShare(drag.share + (event.clientY - drag.startY) * 100 / drag.height));
          }
        }}
        onPointerUp={(event) => {
          const drag = resize.current;
          if (drag?.pointerId !== event.pointerId) return;
          resize.current = null;
          setPendingShare(null);
          saveShare(drag.share + (event.clientY - drag.startY) * 100 / drag.height);
        }}
        onLostPointerCapture={(event) => {
          if (resize.current?.pointerId === event.pointerId) {
            resize.current = null;
            setPendingShare(null);
          }
        }}
        onDoubleClick={() => saveShare(DEFAULT_SQL_EDITOR_SHARE)}
        onKeyDown={(event) => {
          const adjustments: Record<string, number> = {
            ArrowUp: share - 3, ArrowDown: share + 3,
            Home: MIN_SQL_EDITOR_SHARE, End: MAX_SQL_EDITOR_SHARE, Enter: DEFAULT_SQL_EDITOR_SHARE,
          };
          const next = adjustments[event.key];
          if (next === undefined) return;
          event.preventDefault();
          saveShare(next);
        }}
      />
      <div className="results" aria-busy={running}>
        {running && (
          <div className="query-running-overlay" role="status" aria-live="polite">
            <div className="query-progress-track" aria-hidden="true">
              <div className={`query-progress-bar${queued ? " is-queued" : ""}`} />
            </div>
            <div className="query-running-banner">
              <span className="loading-spinner" aria-hidden="true" />
              <strong className="query-running-status">
                {queued ? queuedDisplay : <>{runningPrefix} <LiveElapsedText active={running && !queued} /></>}
              </strong>
              {uncancellableReason && <span className="query-uncancellable-note">{uncancellableReason}</span>}
            </div>
          </div>
        )}
        {showPlan && plan ? plan.status === "ready" ? <ExecutionPlanView plan={plan.plan} mode={plan.mode} leading={viewSwitch} />
          : plan.status === "running" ? (
            <>
              <div className="toolbar plan-toolbar">{viewSwitch}<strong>{plan.mode === "analyze" ? "EXPLAIN ANALYZE" : "EXPLAIN"}</strong></div>
              <ResultEmpty title={t("Waiting for the execution plan…")} />
            </>
          )
          : (
            <>
              <div className="toolbar plan-toolbar">{viewSwitch}<strong>{plan.mode === "analyze" ? "EXPLAIN ANALYZE" : "EXPLAIN"}</strong></div>
              <InlineErrorCard
                title={t("Could not generate the execution plan")}
                summary={backendErrorSummary(plan.error)}
                detail={plan.error}
                location={planErrorLoc ? { line: planErrorLoc.line, column: planErrorLoc.column } : undefined}
                onJumpToLocation={planErrorLoc ? () => jumpToOffset(planErrorLoc.offset) : undefined}
                action={editSql}
              />
            </>
          )
          : <>
        {error !== null ? (
          <>
            {viewSwitch && <div className="toolbar query-result-tabs plan-tabs">{viewSwitch}</div>}
            <InlineErrorCard
              title={t("Query failed")}
              summary={backendErrorSummary(error)}
              detail={error}
              location={queryErrorLoc ? { line: queryErrorLoc.line, column: queryErrorLoc.column } : undefined}
              onJumpToLocation={queryErrorLoc ? () => jumpToOffset(queryErrorLoc.offset) : undefined}
              action={editSql}
            />
          </>
        ) : cur ? (
          <>
            <QueryOutput
              result={cur}
              elapsed={elapsed}
              emptyState={!cur.rows.length && !cur.rowsAffected ? emptyResult : undefined}
              leading={resultLeading}
              banner={staleBanner}
              dimmed={running}
              exportSelection={exportSelection}
              onSelectionSummaryChange={setSelectionSummary}
              exportAllAction={cur.truncated && origin?.canExportAll && progress === null ? (
                <button type="button" className="result-export-all" disabled={running || exporting} onClick={() => void exportResult(true)}>
                  {t("Export all rows")}
                </button>
              ) : undefined}
            />
            <div className="statusbar query-result-status">
              {origin && <button type="button" className="link" title={t("Show executed SQL")}
                onClick={() => void message([connectionName, database, origin.time].filter(Boolean).join(" · "), { title: t("Show executed SQL"), preview: origin.sql })}>
                {origin.time}
              </button>}
              {!running && cur.columns.length > 0 && cur.rows.length > 0 && (selectionSummary.mode === "range" || selectionSummary.mode === "rows") && (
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
                    disabled={running || exporting || !cur.rows.length}
                    exporting={exportingSelection}
                    onExport={handleFooterExportSelection}
                  />
                </div>
              )}
              {cur.columns.length > 0 && <div className="export-result">
                {progress !== null && <button className="danger" onClick={cancel}>{queued ? t("Queued") : progress} · {t("Cancel")}</button>}
                <select aria-label={t("Export format")} disabled={exporting} value={format} onChange={(e) => setFormat(e.target.value as ExportFormat)}>
                  <option value="csv">CSV</option>
                  <option value="json">JSON</option>
                </select>
                <button disabled={running || exporting} title={t("Export the displayed result")} onClick={() => void exportResult()}>
                  <FileDown size={14} />{t("Export result")}
                </button>
              </div>}
            </div>
          </>
        ) : (
          <div className="query-feedback">
            {running ? null : elapsed !== null ? emptyResult : protection === "browseOnly"
              ? <ResultEmpty title={t("This connection is in browse-only mode")} detail={t("Open a table from the sidebar to view data.")} />
              : <ResultEmpty illustrated title={t("Run SQL to see results")} />}
          </div>
        )}
        </>}
      </div>
      {visible && showHistory && <CommandPalette
        label={t("Query history")}
        placeholder={t("Search SQL history")}
        empty={t(history.length ? "No matching queries" : "No queries in this session yet")}
        preview
        commands={history.map((sql) => ({ id: sql, label: sql.replace(/\s+/g, " "), detail: sql, category: "", run: () => void chooseHistory(sql) }))}
        onClose={closeHistory}
        onRun={(command) => command.run()}
      />}
    </div>
  </>);
}
