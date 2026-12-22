import { t, tf } from "../i18n";
import { tableListStatus } from "../tableListStatus";
import { EditorQueue } from "../editorQueue";
import { SqlHistory } from "../sqlHistory";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, errText, type SessionInfo, type TableInfo } from "../api";
import { isImeKey, topLayer } from "../layers";
import { createCompletionCatalog } from "../sqlCompletionCatalog";
import { ObjectColumns, ObjectInspector, useObjectRead, type CatalogObject } from "./ObjectInspector";
import { TableView } from "./TableView";
import { QueryView } from "./QueryView";
import { SqlAssistant, type AssistProps, type AssistStatus } from "./AiSupport";
import { ResultEmpty } from "./DataGrid";
import { Check, ChevronDown, ChevronRight, Database, Eye, FileCode, LockKeyhole, PanelLeft, PanelRight, Plus, RefreshCw, RotateCcw, Save, Search, ShieldAlert, Sparkles, Table2, X } from "lucide-react";
import { useFeedbackDialog } from "./FeedbackDialog";
import { Menu } from "./Menu";
import { SchemaEditor } from "./SchemaEditor";
import { EnvBadge } from "./Home";
import { useToast } from "./Toast";
import type { NavigationCatalog, NavigationTarget } from "../navigation";

type ObjectTarget = Extract<NavigationTarget, { type: "schema" | "table" }>;

type Tab =
  | { id: string; type: "table"; schema: string; table: string; isView: boolean }
  | { id: string; type: "query"; title: string; sql: string };

type TabActivity = "dirty" | "busy" | "query";
type TabVisualActivity = TabActivity | "queued";

const MAX_CLOSED_DRAFTS = 10;

function CurrentMenuItemFocus({ activeRef }: { activeRef: React.RefObject<HTMLButtonElement | null> }) {
  // Run in useEffect (after Menu's useLayoutEffect) so the current tab stays focused and scrolled into view.
  useEffect(() => {
    const el = activeRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "nearest" });
  }, [activeRef]);
  return null;
}

function tabDisplayTitle(tab: Tab): string {
  return tab.type === "table" ? tab.table : tab.title;
}

function tabFullLabel(tab: Tab): string {
  return tab.type === "table" ? `${tab.schema}.${tab.table}` : tab.title;
}

interface Props {
  draft?: { id: string; sql: string };
  onDraftOpened: (id: string, opened: boolean) => void;
  session: SessionInfo;
  connectionId: string;
  connectionName: string;
  database: string;
  env: string;
  history: SqlHistory;
  visible: boolean;
  showQuick: boolean;
  onCatalog: (catalog: NavigationCatalog) => void;
  navigationRequest?: { target: ObjectTarget };
  onNavigate: (target: NavigationTarget) => void;
  onVisit: (target: NavigationTarget) => void;
  showTabNumbers: boolean;
  dark: boolean;
  dirtyTabs: React.MutableRefObject<Map<string, Map<string, "dirty" | "busy" | "query">>>;
}

const PAGE = 250;
type Catalog = { schema: string; status: "loading" | "ready" | "error"; items: TableInfo[]; more?: boolean; error?: string };

function useTableList(sid: string, catalog: Catalog, filter: string) {
  const search = filter.trim();
  const [page, setPage] = useState<{ base: Catalog; search: string; items: TableInfo[]; more: boolean; loading?: boolean; error?: string }>();
  const current = page?.base === catalog && page.search === search ? page : undefined;
  const local = useMemo(() => {
    if (!search) return catalog.items;
    if (catalog.more) return [];
    const words = search.toLowerCase().split(/\s+/);
    return catalog.items.filter(item => words.every(word => item.name.toLowerCase().includes(word)));
  }, [catalog, search]);

  // Keep small catalogs entirely local. On large catalogs a new filter starts
  // at offset zero and an old page can never append to the new search.
  const pending = catalog.more && (current ? current.loading : !!search);
  useEffect(() => {
    if (!pending) return;
    let stopped = false;
    const items = current?.items ?? [];
    const timer = window.setTimeout(() => {
      api.tables(sid, catalog.schema, { search, offset: items.length }).then(rows => {
        if (!stopped) setPage({ base: catalog, search, items: [...items, ...rows.slice(0, PAGE)], more: rows.length > PAGE });
      }).catch(e => {
        if (!stopped) setPage({ base: catalog, search, items, error: errText(e), more: true });
      });
    }, items.length ? 0 : 180);
    return () => { stopped = true; clearTimeout(timer); };
  }, [sid, catalog, current, search, pending]);
  const items = current?.items ?? local;
  return {
    items, pending, more: current?.more ?? catalog.more, error: current?.error,
    loadMore: () => setPage({ base: catalog, search, items, more: true, loading: true }),
  };
}

let seq = 0;
const newId = () => `t${++seq}`;

export function SqlWorkspace({ draft, onDraftOpened, session, connectionId, connectionName, database, env, history, visible, showQuick, onCatalog,
  navigationRequest, onNavigate, onVisit, showTabNumbers, dark, dirtyTabs }: Props) {
  const sid = session.sessionId;
  const isMysql = session.kind === "mysql";
  const isPostgres = session.kind === "postgres";
  const toast = useToast();
  const { ask, message } = useFeedbackDialog();
  const [schemas, setSchemas] = useState<string[]>([]);
  const [schema, setSchema] = useState(session.defaultSchema || "");
  const [postgresDatabases, setPostgresDatabases] = useState<string[]>([]);
  const [databaseStatus, setDatabaseStatus] = useState<{ loading: boolean; error: string | null }>({ loading: false, error: null });
  const [tableState, setTableState] = useState<Catalog>({ schema: "", status: "loading", items: [] });
  const [schemasStatus, setSchemasStatus] = useState<"loading" | "ready" | "error">("loading");
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const [schemaReload, setSchemaReload] = useState(0);
  const tableRequest = useRef(0);
  const navigationEpoch = useRef(0);
  const [filter, setFilter] = useState("");
  const [sidebar, setSidebar] = useState(true);
  const [inspector, setInspector] = useState(false);
  const [object, setObject] = useState<CatalogObject>();
  const [expanded, setExpanded] = useState(false);
  const [objectRevision, setObjectRevision] = useState(0);
  const [creating, setCreating] = useState(false);
  const queue = useMemo(() => new EditorQueue(), [sid]);
  const draftKey = "dbdock.openSql." + JSON.stringify([connectionId, database]);
  const [remember, setRemember] = useState(() => localStorage.getItem(draftKey) !== null);
  const [tabs, setTabs] = useState<Tab[]>(() => {
    if (remember) {
      try {
        const stored = JSON.parse(localStorage.getItem(draftKey) ?? "[]");
        if (Array.isArray(stored) && stored.length && stored.every(v => typeof v === "string")) {
          return stored.map((sql, i) => ({
            id: newId(),
            type: "query",
            title: tf("Query {n}", { n: i + 1 }),
            sql,
          }));
        }
      } catch { /* Recover with a blank editor. */ }
    }
    return [{ id: newId(), type: "query", title: tf("Query {n}", { n: 1 }), sql: "" }];
  });
  const nextQuery = useRef(tabs.length + 1);
  const [closed, setClosed] = useState<string[]>([]);
  const closedRef = useRef(closed);
  closedRef.current = closed;
  const [tabStates, setTabStates] = useState<Record<string, TabVisualActivity>>({});
  const closingTabs = useRef<Set<string>>(new Set());
  const setTabActivity = useCallback((tabId: string, state: TabVisualActivity | null) => {
    const map = dirtyTabs.current.get(sid) ?? new Map<string, TabActivity>();
    const guardState: TabActivity | null = state === "queued" ? "query" : state;
    if (guardState) map.set(tabId, guardState);
    else map.delete(tabId);
    if (map.size) dirtyTabs.current.set(sid, map);
    else dirtyTabs.current.delete(sid);
    setTabStates((prev) => {
      if ((prev[tabId] ?? null) === state) return prev;
      const next = { ...prev };
      if (state) next[tabId] = state;
      else delete next[tabId];
      return next;
    });
  }, [dirtyTabs, sid]);
  const setTabActivityRef = useRef(setTabActivity);
  setTabActivityRef.current = setTabActivity;
  const tableDirtyHandlers = useRef(new Map<string, (dirty: boolean, busy: boolean) => void>());
  const queryBusyHandlers = useRef(new Map<string, (busy: boolean, queued?: boolean) => void>());
  useEffect(() => {
    tableDirtyHandlers.current.clear();
    queryBusyHandlers.current.clear();
  }, [sid]);
  const getTableDirtyHandler = useCallback((tabId: string) => {
    let fn = tableDirtyHandlers.current.get(tabId);
    if (!fn) {
      fn = (dirty: boolean, busy: boolean) => {
        setTabActivityRef.current(tabId, busy ? "busy" : dirty ? "dirty" : null);
      };
      tableDirtyHandlers.current.set(tabId, fn);
    }
    return fn;
  }, []);
  const getQueryBusyHandler = useCallback((tabId: string) => {
    let fn = queryBusyHandlers.current.get(tabId);
    if (!fn) {
      fn = (busy: boolean, queued?: boolean) => {
        setTabActivityRef.current(tabId, busy ? (queued ? "queued" : "query") : null);
      };
      queryBusyHandlers.current.set(tabId, fn);
    }
    return fn;
  }, []);
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [showAllTabs, setShowAllTabs] = useState(false);
  const [tabMenu, setTabMenu] = useState<{ tabId: string; anchor: HTMLElement; point: { x: number; y: number } } | null>(null);
  const [tabOverflow, setTabOverflow] = useState({ left: false, right: false });
  const allTabsButton = useRef<HTMLButtonElement>(null);
  const newQueryButton = useRef<HTMLButtonElement>(null);
  const inspectorTriggerRef = useRef<HTMLButtonElement>(null);
  const activeMenuItemRef = useRef<HTMLButtonElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  // Flush the latest draft on a quick disconnect as well as page exit. An
  // explicit opt-out clears the pending write before removing the stored copy.
  const pendingWrite = useRef<(() => void) | null>(null);
  useEffect(() => {
    const flush = () => pendingWrite.current?.();
    window.addEventListener("pagehide", flush);
    return () => { window.removeEventListener("pagehide", flush); flush(); };
  }, []);
  useEffect(() => {
    if (!remember) return;
    const write = () => {
      if (pendingWrite.current !== write) return;
      try {
        localStorage.setItem(draftKey, JSON.stringify(tabs.flatMap(tab => tab.type === "query" && tab.sql.trim() ? [tab.sql] : [])));
        pendingWrite.current = null;
      } catch { toast("error", t("Could not save SQL drafts.")); }
    };
    pendingWrite.current = write;
    const timer = window.setTimeout(write, 350);
    return () => clearTimeout(timer);
  }, [tabs, remember, draftKey, toast]);
  const toggleRemember = async () => {
    if (remember) {
      if (!await ask(t("Remove the local draft copy? Open tabs will stay open."))) return;
      pendingWrite.current = null;
      localStorage.removeItem(draftKey);
    } else if (!await ask(t("Save open SQL text locally for this database? SQL can contain sensitive values. Results are excluded."))) return;
    setRemember(!remember);
  };
  const [active, setActive] = useState<string | null>(() => tabs[0].id);
  const activeRef = useRef(active);
  activeRef.current = active;
  const [focusRequest, setFocusRequest] = useState(0);
  const editorFocusSeq = useRef(1);
  const [editorFocusRequest, setEditorFocusRequest] = useState<{ tabId: string; token: number } | null>(() => (
    tabs[0]?.type === "query" ? { tabId: tabs[0].id, token: 1 } : null
  ));
  const requestEditorFocus = useCallback((tabId: string | null) => {
    if (!tabId) {
      setEditorFocusRequest(null);
      return;
    }
    setEditorFocusRequest({ tabId, token: ++editorFocusSeq.current });
  }, []);
  const tabStrip = useRef<HTMLDivElement>(null);
  const focusTabButton = useCallback((tabId: string) => {
    const el = tabStrip.current?.querySelector<HTMLButtonElement>(`[data-tab-id="${tabId}"] .sql-tab-select`);
    el?.focus();
  }, []);
  const hasValidVisibleFocus = useCallback(() => {
    const ae = document.activeElement;
    if (!(ae instanceof HTMLElement)) return false;
    if (ae === document.body || ae === document.documentElement || !ae.isConnected) return false;
    if (ae.closest("[hidden], [aria-hidden='true']")) return false;
    const style = window.getComputedStyle(ae);
    if (style.display === "none" || style.visibility === "hidden") return false;
    if (ae.offsetParent === null && style.position !== "fixed") return false;
    const rect = ae.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    return true;
  }, []);
  const recoverLostFocus = useCallback((fallbackTab?: Tab, preferEditor = false) => {
    if (topLayer()) return;
    if (document.activeElement?.closest(".sql-tab-rename-input")) return;
    if (hasValidVisibleFocus()) return;
    const target = fallbackTab ?? tableActions.current.tabs.find((tab) => tab.id === activeRef.current);
    if (!target) {
      newQueryButton.current?.focus();
      return;
    }
    if (preferEditor && target.type === "query") {
      requestEditorFocus(target.id);
    } else {
      focusTabButton(target.id);
    }
  }, [focusTabButton, hasValidVisibleFocus, requestEditorFocus]);
  const updateTabOverflow = useCallback(() => {
    const el = tabStrip.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setTabOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);
  useEffect(() => {
    if (visible) {
      tabStrip.current?.querySelector(".tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
      updateTabOverflow();
    }
  }, [active, visible, tabs, showTabNumbers, sidebar, updateTabOverflow]);
  useEffect(() => {
    const el = tabStrip.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => updateTabOverflow());
    observer.observe(el);
    return () => observer.disconnect();
  }, [updateTabOverflow]);
  useEffect(() => {
    if (!editingTabId) return;
    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [editingTabId]);
  // Dismiss popovers and inline rename immediately when the session becomes hidden,
  // and recover focus to the active tab/editor when returning to a visible session
  // whose focus fell back to document.body or a hidden element.
  const prevVisible = useRef(visible);
  useEffect(() => {
    const wasVisible = prevVisible.current;
    prevVisible.current = visible;
    if (!visible) {
      setShowAllTabs(false);
      setTabMenu(null);
      setEditingTabId(null);
      return;
    }
    if (!wasVisible) {
      recoverLostFocus(undefined, true);
    }
  }, [visible, recoverLostFocus]);
  // Close menus if their anchor or target tab disappears.
  const showAllTabsTrigger = tabOverflow.left || tabOverflow.right || tabs.length > 2;
  useEffect(() => {
    if (showAllTabs && !showAllTabsTrigger) setShowAllTabs(false);
  }, [showAllTabs, showAllTabsTrigger]);
  useEffect(() => {
    if (tabMenu && !tabs.some((tab) => tab.id === tabMenu.tabId)) setTabMenu(null);
  }, [tabMenu, tabs]);
  const lastQueryId = useRef(active);
  const selectTab = useCallback((id: string) => {
    activeRef.current = id;
    setActive(id);
    setFocusRequest((request) => request + 1);
    const target = tableActions.current.tabs.find((tab) => tab.id === id);
    if (target?.type === "table") {
      setEditorFocusRequest(null);
      const beforeFocus = document.activeElement;
      requestAnimationFrame(() => {
        if (activeRef.current !== id || topLayer()) return;
        if (document.activeElement?.closest(".sql-tab-rename-input")) return;
        const ae = document.activeElement;
        if (ae !== beforeFocus && hasValidVisibleFocus()) return;
        focusTabButton(id);
      });
    } else {
      requestEditorFocus(id);
    }
  }, [focusTabButton, hasValidVisibleFocus, requestEditorFocus]);
  const completionCatalog = useMemo(() => createCompletionCatalog(
    (name) => api.columns(sid, name),
    () => api.completionSession(sid),
    (schema, table) => api.completionForeignKeys(sid, schema, table),
  ), [sid]);
  const [completionRevision, setCompletionRevision] = useState(0);
  const refreshCompletion = useCallback((clearColumns: boolean) => {
    if (clearColumns) setObjectRevision(n => n + 1);
    completionCatalog.invalidate(clearColumns);
    setCompletionRevision((version) => version + 1);
  }, [completionCatalog]);
  const [, setHistoryVersion] = useState(0);

  useEffect(() => {
    let current = true;
    setSchemasStatus("loading");
    setSchemaError(null);
    api.schemas(sid).then((s) => {
      if (!current) return;
      setSchemas(s);
      if (!isMysql) setSchema((cur) => cur || s[0] || "");
      setSchemasStatus("ready");
    }).catch((e) => {
      if (!current) return;
      setSchemaError(errText(e));
      setSchemasStatus("error");
    });
    return () => { current = false; };
  }, [sid, schemaReload, isMysql]);

  const loadTables = useCallback(() => {
    if (!schema) return;
    const request = ++tableRequest.current;
    setTableState({ schema, status: "loading", items: [] });
    api.tables(sid, schema, { search: "", offset: 0 }).then((items) => {
      if (request === tableRequest.current) setTableState({ schema, status: "ready", items: items.slice(0, PAGE), more: items.length > PAGE });
    }).catch((e) => {
      if (request === tableRequest.current) setTableState({ schema, status: "error", items: [], error: errText(e) });
    });
  }, [sid, schema]);

  const refreshTables = (name = schema) => {
    setObjectRevision(n => n + 1);
    refreshCompletion(false);
    if (name) completionCatalog.forget(name);
    if (name === schema) loadTables();
  };

  useEffect(() => {
    loadTables();
    return () => { tableRequest.current++; };
  }, [loadTables]);

  // The pin belongs to this workspace. Each tab owns its request and reply,
  // even when another query or another connection is in the foreground.
  const [pinned, setPinned] = useState(false);
  const [assistTab, setAssistTab] = useState<string | null>(null);
  const [compact, setCompact] = useState(() => window.matchMedia("(max-width: 1050px)").matches);
  const [panelOverride, setPanelOverride] = useState<"tree" | "row" | null>(null);
  useEffect(() => setPanelOverride(null), [active, compact]);
  const [assistStatus, setAssistStatus] = useState<Record<string, AssistStatus>>({});
  const activeTab = tabs.find(tab => tab.id === active);
  const assistantVisible = !inspector && !panelOverride && !!activeTab && (pinned || assistTab === active || !!assistStatus[activeTab.id]);
  const forgetAssist = (id: string) => {
    setAssistStatus(current => {
      if (!current[id]) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  };
  const [directory, setDirectory] = useState<{ base: Catalog; items: TableInfo[] }>();
  const needAll = tableState.schema === schema && tableState.more && (showQuick || assistantVisible || inspector);
  useEffect(() => {
    if (!needAll || directory?.base === tableState) return;
    let stopped = false;
    api.tables(sid, schema).then(items => {
      if (!stopped) setDirectory({ base: tableState, items });
    }).catch(e => { if (!stopped) toast("error", errText(e)); });
    return () => { stopped = true; };
  }, [needAll, directory, tableState, sid, schema, toast]);
  const tables = useMemo(() => tableState.schema !== schema ? [] :
    directory?.base === tableState ? directory.items : tableState.items, [tableState, directory, schema]);
  const tableError = tableState.schema === schema && tableState.status === "error" ? tableState.error : null;

  useEffect(() => {
    const cycle = (event: Event) => {
      const { sessionId, direction, index } = (event as CustomEvent<{ sessionId: string; direction?: number; index?: number }>).detail;
      if (sessionId !== sid || !tabs.length) return;
      navigationEpoch.current++;
      if (index !== undefined) {
        if (index >= 0 && index < tabs.length) selectTab(tabs[index].id);
        return;
      }
      const currentIndex = tabs.findIndex((tab) => tab.id === activeRef.current);
      const nextTab = tabs[(currentIndex + (direction ?? 1) + tabs.length) % tabs.length];
      if (nextTab) selectTab(nextTab.id);
    };
    window.addEventListener("dbdock:cycle-database-tab", cycle);
    return () => window.removeEventListener("dbdock:cycle-database-tab", cycle);
  }, [sid, tabs, selectTab]);


  const selectSchema = useCallback((name: string) => {
    navigationEpoch.current++;
    setObject(undefined);
    setExpanded(false);
    if (tableActions.current.schema !== name) {
      // Query editors follow the schema picker. Table tabs keep their own schema.
      const ids = new Set(tableActions.current.tabs.filter(tab => tab.type === "table").map(tab => tab.id));
      setAssistStatus(current => Object.fromEntries(Object.entries(current).filter(([id]) => ids.has(id))));
    }
    setSchema(name);
    setFilter("");
  }, []);

  const openTable = (table: TableInfo, tableSchema = schema): string => {
    navigationEpoch.current++;
    const existing = tabs.find((tab) => tab.type === "table" && tab.schema === tableSchema && tab.table === table.name);
    if (existing) { activeRef.current = existing.id; setActive(existing.id); return existing.id; }
    const tab: Tab = { id: newId(), type: "table", schema: tableSchema, table: table.name, isView: table.kind === "view" };
    setTabs((items) => [...items, tab]);
    activeRef.current = tab.id;
    setActive(tab.id);
    return tab.id;
  };

  const activeQueryId = activeTab?.type === "query" ? activeTab.id : undefined;
  useEffect(() => {
    if (activeQueryId) lastQueryId.current = activeQueryId;
  }, [activeQueryId]);

  const activeTable = activeTab?.type === "table" ? activeTab : undefined;
  useEffect(() => {
    if (visible && activeTable?.type === "table") {
      onVisit({ type: "table", connectionId, database, schema: activeTable.schema, table: activeTable.table });
    }
  }, [visible, activeTable, connectionId, database, onVisit]);

  // Keep the last inspected object available while editing a query.
  useEffect(() => {
    if (activeTable?.type !== "table") return;
    setObject({ schema: activeTable.schema, name: activeTable.table, kind: activeTable.isView ? "view" : "table" });
  }, [activeTable]);
  const tableActions = useRef({ openTable, tableState, tabs, schema, schemas, schemasStatus });
  tableActions.current = { openTable, tableState, tabs, schema, schemas, schemasStatus };
  useEffect(() => {
    if (!navigationRequest) return;
    const { target } = navigationRequest;
    const epoch = ++navigationEpoch.current;
    const stillCurrent = () => epoch === navigationEpoch.current;
    const openTarget = async () => {
      const { tableState: state, tabs: openTabs, schemas: knownSchemas, schemasStatus: status } = tableActions.current;
      if (target.type === "schema") {
        const available = status === "ready" ? knownSchemas : await api.schemas(sid);
        if (!stillCurrent()) return;
        if (!available.includes(target.schema)) { toast("error", t("This schema is no longer available")); return; }
        selectSchema(target.schema);
        onVisit(target);
        return;
      }
      const existing = openTabs.find((tab) => tab.type === "table" && tab.schema === target.schema && tab.table === target.table);
      if (existing) {
        selectSchema(target.schema);
        setActive(existing.id);
        return;
      }
      const items = state.schema === target.schema && state.status === "ready" && !state.more ? state.items : await api.tables(sid, target.schema);
      if (!stillCurrent()) return;
      const table = items.find(({ name }) => name === target.table);
      if (!table) {
        toast("error", t("This table is no longer available"));
        return;
      }
      selectSchema(target.schema);
      tableActions.current.openTable(table, target.schema);
    };
    void openTarget().catch((error) => { if (stillCurrent()) toast("error", errText(error)); });
    return () => { navigationEpoch.current++; };
  }, [navigationRequest, sid, selectSchema, onVisit, toast]);

  useEffect(() => {
    if (!isPostgres || !showQuick) return;
    let current = true;
    setDatabaseStatus({ loading: true, error: null });
    api.databases(sid).then((items) => {
      if (!current) return;
      setPostgresDatabases(items);
      setDatabaseStatus({ loading: false, error: null });
    }).catch((error) => {
      if (current) setDatabaseStatus({ loading: false, error: errText(error) });
    });
    return () => { current = false; };
  }, [isPostgres, showQuick, sid]);

  useEffect(() => {
    if (!showQuick) return;
    const databases = isPostgres ? postgresDatabases : isMysql ? schemas : [];
    const targets: NavigationTarget[] = [
      ...databases.map((name): NavigationTarget => ({ type: "database", connectionId, database: name })),
      ...(isMysql ? [] : schemas.map((name): NavigationTarget => ({ type: "schema", connectionId, database, schema: name }))),
      ...tables.map((item): NavigationTarget => ({ type: "table", connectionId, database, schema, table: item.name })),
    ];
    onCatalog({
      sessionId: sid, targets,
      loadingDatabases: isPostgres ? databaseStatus.loading : isMysql && schemasStatus === "loading",
      databaseError: isPostgres ? databaseStatus.error : isMysql ? schemaError : null,
    });
  }, [showQuick, isPostgres, postgresDatabases, isMysql, schemas, schema, tables, databaseStatus, schemasStatus, schemaError, onCatalog, connectionId, database, sid]);

  const newQuery = (sql = "", activate = true) => {
    if (activate) navigationEpoch.current++;
    if (!tableActions.current.tabs.some(item => item.type === "query")) nextQuery.current = 1;
    const n = nextQuery.current++;
    const tab: Tab = { id: newId(), type: "query", title: tf("Query {n}", { n }), sql };
    setTabs((ts) => [...ts, tab]);
    if (activate) selectTab(tab.id);
    return tab.id;
  };

  useEffect(() => {
    if (!draft) return;
    if (tabs.some(tab => tab.id === draft.id)) { onDraftOpened(draft.id, true); return; }
    navigationEpoch.current++;
    setTabs(items => items.some(tab => tab.id === draft.id) ? items : [...items, { id: draft.id, type: "query", title: t("MCP draft"), sql: draft.sql }]);
    selectTab(draft.id);
  }, [draft, tabs, onDraftOpened, selectTab]);

  const queryToFocus = () => {
    const queryTabs = tabs.filter((tab) => tab.type === "query");
    return activeQueryId ?? queryTabs.find((tab) => tab.id === lastQueryId.current)?.id ?? queryTabs[0]?.id;
  };

  const openAssistant = () => {
    navigationEpoch.current++;
    const target = activeTab && (assistantVisible || pinned || assistStatus[activeTab.id]) ? activeTab.id : queryToFocus() ?? newQuery();
    setPanelOverride(null);
    selectTab(target);
    setInspector(false);
    setAssistTab(target);
  };

  // Clear a stale tab before the next interaction. A deferred reset from a
  // closed drawer can otherwise overwrite an immediate reopen.
  useLayoutEffect(() => {
    if (assistTab !== null && (!visible || assistTab !== active)) setAssistTab(null);
  }, [active, assistTab, visible]);

  const closeAssist = (id: string) => {
    forgetAssist(id);
    setAssistTab(null);
    setPinned(false);
  };

  const focusSqlEditor = () => {
    const target = queryToFocus();
    if (target) {
      setAssistTab(null);
      navigationEpoch.current++;
      selectTab(target);
    }
  };

  const startRenameTab = (tab: Tab) => {
    if (tab.type !== "query") return;
    setTabMenu(null);
    setShowAllTabs(false);
    setEditorFocusRequest(null);
    setEditingTabId(tab.id);
    setEditingTitle(tabDisplayTitle(tab));
  };

  const commitRenameTab = (id: string, restoreFocus = false) => {
    const trimmed = editingTitle.trim();
    if (trimmed) {
      setTabs((ts) => ts.map((item) => (
        item.id === id && item.type === "query"
          ? { ...item, title: trimmed }
          : item
      )));
    }
    setEditingTabId(null);
    if (restoreFocus) requestAnimationFrame(() => focusTabButton(id));
  };

  const cancelRenameTab = (id: string) => {
    setEditingTabId(null);
    requestAnimationFrame(() => focusTabButton(id));
  };

  const cleanupClosedTabState = (id: string) => {
    setTabActivity(id, null);
    forgetAssist(id);
    tableDirtyHandlers.current.delete(id);
    queryBusyHandlers.current.delete(id);
  };

  const closeTab = async (id: string): Promise<boolean> => {
    if (closingTabs.current.has(id)) return false;
    const current = tableActions.current.tabs.find(tab => tab.id === id);
    if (!current) return false;
    const state = dirtyTabs.current.get(sid)?.get(id);
    if (state === "query") {
      await message(t("Cancel or finish the query before closing this tab."), { kind: "warning" });
      return false;
    }
    if (state === "busy") {
      await message(t("Wait for the commit to finish before closing this tab."), { kind: "warning" });
      return false;
    }
    closingTabs.current.add(id);
    try {
      if (state === "dirty" && !(await ask(tf('Discard uncommitted changes in "{name}"?', { name: tabFullLabel(current) }), { title: t("Discard changes"), kind: "warning", okLabel: t("Discard") }))) {
        return false;
      }
      const postState = dirtyTabs.current.get(sid)?.get(id);
      if (postState === "query" || postState === "busy") return false;
      const latestTabs = tableActions.current.tabs;
      const idx = latestTabs.findIndex(tab => tab.id === id);
      if (idx < 0) return false;
      const latest = latestTabs[idx];
      if (latest.type === "query" && latest.sql.trim()) {
        setClosed(prev => [latest.sql, ...prev].slice(0, MAX_CLOSED_DRAFTS));
        toast("ok", t("Query closed. Use Reopen closed query to restore it."));
      }
      cleanupClosedTabState(id);
      if (editingTabId === id) setEditingTabId(null);
      const next = latestTabs.filter((item) => item.id !== id);
      setTabs(next);
      if (id === activeRef.current) {
        const nextTab = next[Math.max(0, idx - 1)];
        const nextId = nextTab?.id ?? null;
        activeRef.current = nextId;
        setActive(nextId);
        if (nextTab?.type === "query") requestEditorFocus(nextTab.id);
        else {
          setEditorFocusRequest(null);
          requestAnimationFrame(() => {
            if (nextTab) focusTabButton(nextTab.id);
            else newQueryButton.current?.focus();
          });
        }
      } else {
        const activeAfter = next.find((item) => item.id === activeRef.current);
        requestAnimationFrame(() => recoverLostFocus(activeAfter, false));
      }
      return true;
    } finally {
      closingTabs.current.delete(id);
    }
  };

  const closeTabsBatch = async (targetIds: string[], keepId: string) => {
    setTabMenu(null);
    const idSet = new Set(targetIds.filter((id) => !closingTabs.current.has(id)));
    if (!idSet.size) return;

    const snapshotTabs = tableActions.current.tabs;
    const targets = snapshotTabs.filter((tab) => idSet.has(tab.id));
    if (!targets.length) return;

    const activityMap = dirtyTabs.current.get(sid);
    const blocked: Tab[] = [];
    const closable: Tab[] = [];
    for (const tab of targets) {
      const st = activityMap?.get(tab.id);
      if (st === "query" || st === "busy") blocked.push(tab);
      else closable.push(tab);
    }

    if (!closable.length) {
      if (blocked.length) {
        await message(t("Cancel or finish active work before closing these tabs."), { kind: "warning" });
      }
      return;
    }

    const dirtyList = closable.filter((tab) => activityMap?.get(tab.id) === "dirty");
    const nonEmptyQueries = closable.filter((tab): tab is Extract<Tab, { type: "query" }> => tab.type === "query" && !!tab.sql.trim());
    const unrecoverableCount = Math.max(0, closedRef.current.length + nonEmptyQueries.length - MAX_CLOSED_DRAFTS);

    for (const tab of closable) closingTabs.current.add(tab.id);
    try {
      if (dirtyList.length > 0 || unrecoverableCount > 0) {
        const lines: string[] = [];
        if (dirtyList.length > 0) {
          lines.push(tf("Discard uncommitted changes in {names}?", { names: dirtyList.map(tabFullLabel).join(", ") }));
        }
        if (unrecoverableCount > 0) {
          lines.push(tf("{count} SQL draft(s) exceed the 10-item reopen limit and will be permanently lost.", { count: unrecoverableCount }));
        }
        if (blocked.length > 0) {
          lines.push(tf("{count} running or committing tab(s) will stay open.", { count: blocked.length }));
        }
        const confirmed = await ask(lines.join("\n"), {
          title: t("Close tabs"),
          kind: "warning",
          okLabel: t("Close tabs"),
        });
        if (!confirmed) return;
      }

      // Re-validate against latest tabs and live activity after confirmation.
      const latestTabs = tableActions.current.tabs;
      const latestMap = dirtyTabs.current.get(sid);
      const closableIds = new Set(closable.map((tab) => tab.id));
      const actuallyClosing: Tab[] = [];
      let skippedCount = blocked.length;
      for (const tab of latestTabs) {
        if (!closableIds.has(tab.id)) continue;
        const st = latestMap?.get(tab.id);
        if (st === "query" || st === "busy") {
          skippedCount++;
          continue;
        }
        actuallyClosing.push(tab);
      }
      if (!actuallyClosing.length) {
        if (skippedCount > 0) await message(t("Cancel or finish active work before closing these tabs."), { kind: "warning" });
        return;
      }

      const closingIdSet = new Set(actuallyClosing.map((tab) => tab.id));
      const remaining = latestTabs.filter((tab) => !closingIdSet.has(tab.id));
      const closedSqls = actuallyClosing
        .filter((tab): tab is Extract<Tab, { type: "query" }> => tab.type === "query" && !!tab.sql.trim())
        .map((tab) => tab.sql)
        .reverse();

      if (closedSqls.length) {
        setClosed((prev) => [...closedSqls, ...prev].slice(0, MAX_CLOSED_DRAFTS));
      }
      for (const tab of actuallyClosing) {
        cleanupClosedTabState(tab.id);
      }
      if (editingTabId && closingIdSet.has(editingTabId)) setEditingTabId(null);

      // Compute the single next active tab atomically from the final surviving list.
      const currentActive = activeRef.current;
      const nextActive = (currentActive && remaining.some((tab) => tab.id === currentActive))
        ? currentActive
        : (remaining.some((tab) => tab.id === keepId) ? keepId : (remaining[0]?.id ?? null));

      setTabs(remaining);
      activeRef.current = nextActive;
      setActive(nextActive);
      const nextTab = remaining.find((tab) => tab.id === nextActive);
      if (nextActive !== currentActive) {
        if (nextTab?.type === "query") requestEditorFocus(nextTab.id);
        else {
          setEditorFocusRequest(null);
          requestAnimationFrame(() => {
            if (nextTab) focusTabButton(nextTab.id);
            else newQueryButton.current?.focus();
          });
        }
      } else {
        requestAnimationFrame(() => recoverLostFocus(nextTab, false));
      }

      if (skippedCount > 0) {
        toast("warning", tf("{count} running or committing tab(s) will stay open.", { count: skippedCount }));
      } else if (closedSqls.length > 0 && unrecoverableCount === 0) {
        toast("ok", t("Query closed. Use Reopen closed query to restore it."));
      }
    } finally {
      for (const tab of closable) closingTabs.current.delete(tab.id);
    }
  };

  const closeOtherTabs = async (keepId: string) => {
    const targets = tableActions.current.tabs.filter((tab) => tab.id !== keepId).map((tab) => tab.id);
    await closeTabsBatch(targets, keepId);
  };

  const closeTabsToRight = async (anchorId: string) => {
    const list = tableActions.current.tabs;
    const idx = list.findIndex((tab) => tab.id === anchorId);
    if (idx < 0) return;
    await closeTabsBatch(list.slice(idx + 1).map((tab) => tab.id), anchorId);
  };

  useLayoutEffect(() => {
    const onAction = (event: Event) => {
      const { sessionId, action } = (event as CustomEvent<{ sessionId: string; action: string }>).detail;
      if (sessionId !== sid) return;
      if (action === "new-sql-tab") newQuery();
      else if (action === "ai-draft") openAssistant();
      else if (action === "focus-sql-editor") focusSqlEditor();
      else if (action === "close-database-tab" && tabs.length) {
        // Claim the shortcut before any asynchronous discard confirmation.
        event.preventDefault();
        void closeTab((tabs.find((tab) => tab.id === active) ?? tabs[0]).id);
      }
    };
    window.addEventListener("dbdock:database-action", onAction);
    return () => window.removeEventListener("dbdock:database-action", onAction);
  });

  const list = useTableList(sid, tableState, filter);
  const shown = tableState.schema === schema ? list.items : [];
  const listStatus = tableListStatus(schema, schemasStatus, tableState.schema, tableState.status, tables.length, shown.length);
  const currentSchema = activeTable?.type === "table" ? activeTable.schema : schema;
  const rightOpen = inspector || assistantVisible;
  useEffect(() => {
    const media = window.matchMedia("(max-width: 1050px)");
    const update = () => setCompact(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const showTree = sidebar && !(compact && rightOpen);
  const columns = useObjectRead(sid, visible && (inspector || (expanded && showTree)) ? object : undefined, objectRevision);
  const toggleInspector = () => {
    setAssistTab(null);
    setPanelOverride(null);
    setInspector(!inspector);
  };
  const toggleTree = () => {
    if (compact && rightOpen) {
      // The catalog temporarily occupies the panel space. Keep the pin and
      // any in-flight request intact until the user explicitly closes AI.
      setPanelOverride("tree");
      setAssistTab(null);
      setInspector(false);
    } else {
      setPanelOverride(null);
    }
    setSidebar(!showTree);
  };
  const toggleRowDetails = (open: boolean) => {
    // Explicitly switching panels should not unpin AI or cancel a request.
    if (open && rightOpen) {
      setInspector(false);
      setAssistTab(null);
      setPanelOverride("row");
    } else if (!open && panelOverride === "row") setPanelOverride(null);
  };
  const assistantFor = (tab: Tab): AssistProps => {
    const selected = active === tab.id;
    const scope = tab.type === "table" ? tab.schema : schema;
    return {
      connectionId, database, sessionId: sid, kind: session.kind, schema: scope,
      tables: scope === schema ? tables : [],
      referenceTable: tab.type === "table" ? tab.table : undefined,
      open: !!assistStatus[tab.id] || (selected && assistantVisible),
      visible: visible && selected && assistantVisible,
      focusRequest: selected && assistTab === tab.id && !inspector ? focusRequest : null,
      pinned, onPin: pin => { setPinned(pin); if (!pin) setAssistTab(tab.id); },
      onStatus: status => setAssistStatus(current => ({ ...current, [tab.id]: status })),
      onNewQuery: newQuery, onClose: () => closeAssist(tab.id),
    };
  };
  const tableNameCounts = new Map<string, number>();
  for (const tab of tabs) {
    if (tab.type === "table") tableNameCounts.set(tab.table, (tableNameCounts.get(tab.table) ?? 0) + 1);
  }

  return (
    <div className="workspace sql-workspace">
      <aside className="sidebar" hidden={!showTree}>
        <div className="row schema-selector">
          <Database size={16} />
          <select value={schema} onChange={(e) => {
            const name = e.target.value;
            if (isMysql) onNavigate({ type: "database", connectionId, database: name });
            else {
              selectSchema(name);
              onVisit({ type: "schema", connectionId, database, schema: name });
            }
          }} title={t(isMysql ? "Database" : "Schema")} aria-label={t(isMysql ? "Database" : "Schema")}>
            {!schema && <option value="" disabled>{isMysql ? t("Choose database") : ""}</option>}
            {!!schema && !schemas.includes(schema) && <option>{schema}</option>}
            {schemas.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          <button className="tool-icon" aria-label={t("Reload")} onClick={() => { setSchemaReload(n => n + 1); refreshTables(); }} title={t("Reload")}>
            <RefreshCw size={16} />
          </button>
        </div>
        <div className="catalog-search">
          <Search size={16} aria-hidden="true" />
          <input className="search" aria-label={t("Filter tables")} maxLength={256} placeholder={t("Filter tables")} value={filter} onChange={e => setFilter(e.target.value)} />
          {filter && <button className="link" aria-label={t("Clear filter")} onClick={() => setFilter("")}><X size={14} /></button>}
        </div>
        <div className="catalog-heading">{t("Tables and views")}<span>{shown.length}{list.more && "+"}</span></div>
        {schemaError && <div className="status bad">{schemaError}</div>}
        {tableError && <div className="status bad">{tableError}</div>}
        <ul className="list">
          {shown.map((table) => {
            const on = tabs.some((x) => x.id === active && x.type === "table" && x.schema === schema && x.table === table.name);
            const open = expanded && object?.schema === schema && object.name === table.name;
            const Icon = table.kind === "view" ? Eye : Table2;
            return (
              <li key={table.name} className={`sql-object ${on || open ? "on" : ""}`}>
                <div className="object-row">
                  <button type="button" className="link" aria-current={on ? "true" : undefined} onClick={() => openTable(table)} title={table.name}>
                    <Icon size={16} className={table.kind === "view" ? "object-view-icon" : undefined} aria-hidden="true" />
                    <span className="sql-object-name">{table.name}</span>
                  </button>
                  <button type="button" className="link object-expand" aria-label={tf("Fields of {name}", { name: table.name })}
                    aria-expanded={open} onClick={() => {
                      setObject({ ...table, schema });
                      setExpanded(!open);
                    }}>
                    {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </button>
                </div>
                {open && <ObjectColumns read={columns} />}
              </li>
            );
          })}
          {list.error && <li className="status bad">{list.error}</li>}
          {list.more && !list.pending && <li><button type="button" onClick={list.loadMore}>{t("Load more…")}</button></li>}
          {(listStatus === "loading" || list.pending) && <li className="muted loading-status" role="status"><span className="loading-spinner" aria-hidden="true" />{t("Loading tables…")}</li>}
          {listStatus === "no-schemas" && <li className="muted">{t(isMysql && schemas.length ? "Choose database" : "No schemas")}</li>}
          {listStatus === "no-tables" && <li className="muted">{t("No tables")}</li>}
          {listStatus === "no-matches" && !list.pending && !list.error && <li className="muted">{t("No matching tables")}</li>}
        </ul>
        {session.sqlProtection !== "browseOnly" && <button disabled={!schema || schemasStatus !== "ready"} onClick={() => setCreating(true)}>
          <Plus size={14} />{t("New table")}
        </button>}
      </aside>

      <section className="main">
        <div className={`sql-connection-context${env === "production" ? " production" : ""}`}>
          <button type="button" className="link sidebar-toggle" aria-expanded={showTree} aria-label={t("Tables and views")}
            title={t("Tables and views")} onClick={toggleTree}><PanelLeft size={16} /></button>
          {env === "production" ? <ShieldAlert size={15} aria-hidden="true" /> : <Database size={15} aria-hidden="true" />}
          <EnvBadge env={env} />
          <strong title={connectionName}>{connectionName}</strong>
          {(isMysql || isPostgres) && database && <span className="sql-context-database" title={database}>{database}</span>}
          {currentSchema && currentSchema !== database && <span className="sql-context-database" title={currentSchema}>{currentSchema}</span>}
          <span className="context-space" />
          {session.sqlProtection !== "automatic" && <span className="sql-protection">
            <LockKeyhole size={13} aria-hidden="true" />
            {t(session.sqlProtection === "browseOnly" ? "Browse only" : "Confirm writes")}
          </span>}
        </div>
        <div className="sql-tab-bar" role="group" aria-label={t("Workspace tabs")}>
          <div className={`sql-tab-strip-wrap${tabOverflow.left ? " overflow-left" : ""}${tabOverflow.right ? " overflow-right" : ""}`}>
            <div className="sql-tab-strip" ref={tabStrip} onScroll={updateTabOverflow}>
              {tabs.map((tab, index) => {
                const displayTitle = tabDisplayTitle(tab);
                const fullName = tabFullLabel(tab);
                const qualified = tab.type === "table" && (tableNameCounts.get(tab.table) ?? 0) > 1;
                const activity = tabStates[tab.id];
                const isRunningActivity = activity === "query" || activity === "busy" || activity === "queued";
                const activityLabel = activity === "dirty"
                  ? t("Unsaved changes")
                  : activity === "queued"
                    ? t("Queued")
                    : isRunningActivity
                      ? t("Running…")
                      : null;
                const isEditing = editingTabId === tab.id && tab.type === "query";
                return <div
                  key={tab.id}
                  data-tab-id={tab.id}
                  data-tab-state={activity}
                  className={`tab sql-workspace-tab${tab.id === active ? " on" : ""}${activity === "dirty" ? " is-dirty" : ""}${isRunningActivity ? " is-running" : ""}`}
                  onMouseDown={(event) => {
                    if (event.button === 1) event.preventDefault();
                  }}
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      event.preventDefault();
                      void closeTab(tab.id);
                    }
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setShowAllTabs(false);
                    const anchor = event.currentTarget.querySelector<HTMLElement>(".sql-tab-select") ?? event.currentTarget;
                    setTabMenu({
                      tabId: tab.id,
                      anchor,
                      point: { x: event.clientX, y: event.clientY },
                    });
                  }}
                >
                  {isEditing ? (
                    <input
                      ref={renameInputRef}
                      type="text"
                      className="sql-tab-rename-input"
                      aria-label={t("Rename tab")}
                      value={editingTitle}
                      maxLength={80}
                      onChange={(event) => setEditingTitle(event.target.value)}
                      onBlur={() => commitRenameTab(tab.id)}
                      onKeyDown={(event) => {
                        if (isImeKey(event.nativeEvent)) return;
                        event.stopPropagation();
                        if (event.key === "Enter") {
                          event.preventDefault();
                          commitRenameTab(tab.id, true);
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          cancelRenameTab(tab.id);
                        }
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      className="link sql-tab-select"
                      aria-label={fullName}
                      aria-pressed={tab.id === active}
                      title={activityLabel ? `${fullName} · ${activityLabel}` : fullName}
                      onClick={(event) => {
                        navigationEpoch.current++;
                        // Ignore the second click of a mouse double-click on query tabs so
                        // QueryView does not schedule an editor focus that blurs the rename input.
                        if (tab.type === "query" && event.detail >= 2) {
                          setActive(tab.id);
                          setEditorFocusRequest(null);
                          return;
                        }
                        selectTab(tab.id);
                      }}
                      onDoubleClick={() => startRenameTab(tab)}
                      onKeyDown={(event) => {
                        if (isImeKey(event.nativeEvent)) return;
                        if (event.key === "F2" && tab.type === "query") {
                          event.preventDefault();
                          startRenameTab(tab);
                          return;
                        }
                        if (event.key !== "ArrowRight" && event.key !== "ArrowLeft" && event.key !== "Home" && event.key !== "End") return;
                        event.preventDefault();
                        const nextIdx = event.key === "Home" ? 0
                          : event.key === "End" ? tabs.length - 1
                          : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
                        const nextTab = tabs[nextIdx];
                        if (nextTab) {
                          navigationEpoch.current++;
                          setEditorFocusRequest(null);
                          activeRef.current = nextTab.id;
                          setActive(nextTab.id);
                          requestAnimationFrame(() => focusTabButton(nextTab.id));
                        }
                      }}
                    >
                      {assistStatus[tab.id] === "pending" ? <Sparkles className="tab-generating" size={14} aria-label={t("Generating…")} />
                        : tab.type === "table" ? <Table2 size={14} /> : <FileCode size={14} />}
                      {qualified && <span className="sql-tab-schema" aria-hidden="true">{tab.schema}.</span>}
                      <span className="sql-tab-name">{displayTitle}</span>
                      {isRunningActivity && (
                        <span
                          className={`sql-tab-running${activity === "queued" ? " is-queued" : ""}`}
                          role="img"
                          aria-label={activity === "queued" ? t("Queued") : t("Running…")}
                          title={activity === "queued" ? t("Queued") : t("Running…")}
                        />
                      )}
                      {activity === "dirty" && (
                        <span className="sql-tab-dirty" role="img" aria-label={t("Unsaved changes")} title={t("Unsaved changes")} />
                      )}
                      {showTabNumbers && index < 9 && <kbd className="tab-number" aria-hidden="true">{index + 1}</kbd>}
                    </button>
                  )}
                  <button
                    type="button"
                    className="x"
                    aria-label={tf("Close tab {name}", { name: fullName })}
                    onClick={() => void closeTab(tab.id)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </div>;
              })}
            </div>
          </div>
          {showAllTabsTrigger && (
            <button
              ref={allTabsButton}
              type="button"
              className="tab-add sql-tab-all"
              aria-label={t("All open tabs")}
              title={t("All open tabs")}
              aria-haspopup="menu"
              aria-expanded={showAllTabs}
              onClick={() => {
                setTabMenu(null);
                setShowAllTabs((prev) => !prev);
              }}
            >
              <ChevronDown size={14} aria-hidden="true" />
            </button>
          )}
          <button ref={newQueryButton} type="button" className="tab-add" onClick={() => newQuery()}
            aria-label={t("New query")} title={`${t("New query")} (⌘T)`}>
            <Plus size={15} aria-hidden="true" />
          </button>
          {closed.length > 0 && <button type="button" className="tab-add" aria-label={t("Reopen closed query")} title={t("Reopen closed query")}
            onClick={() => { selectTab(newQuery(closed[0])); setClosed(prev => prev.slice(1)); }}><RotateCcw size={14} /></button>}
          <button type="button" className="tab-add" aria-pressed={remember} aria-label={t("Restore SQL drafts on reconnect")} title={t("Restore SQL drafts on reconnect")}
            onClick={() => void toggleRemember()}><Save size={14} /></button>
          <button ref={inspectorTriggerRef} type="button" className="tab-add inspector-trigger" aria-expanded={inspector} aria-label={t("Object details")}
            title={t("Object details")} onClick={toggleInspector}><PanelRight size={16} /></button>
          <button type="button" className="sql-assist-trigger" aria-expanded={assistantVisible}
            onClick={() => assistantVisible ? closeAssist(activeTab.id) : openAssistant()} title={`${t("AI assist")} (⇧⌘A)`}>
            <Sparkles size={16} aria-hidden="true" />{t("AI assist")}
          </button>
          {visible && showAllTabs && allTabsButton.current && (
            <Menu
              anchor={allTabsButton.current}
              label={t("All open tabs")}
              className="menu sql-tab-menu sql-tab-all-menu"
              onClose={() => setShowAllTabs(false)}
            >
              {tabs.map((tab) => {
                const fullName = tabFullLabel(tab);
                const activity = tabStates[tab.id];
                const isRunningActivity = activity === "query" || activity === "busy" || activity === "queued";
                const isCurrent = tab.id === active;
                return (
                  <button
                    key={tab.id}
                    ref={isCurrent ? activeMenuItemRef : undefined}
                    type="button"
                    role="menuitem"
                    aria-current={isCurrent ? "true" : undefined}
                    className={`sql-tab-menu-item${isCurrent ? " on" : ""}`}
                    onClick={() => {
                      setShowAllTabs(false);
                      navigationEpoch.current++;
                      selectTab(tab.id);
                    }}
                  >
                    {tab.type === "table" ? <Table2 size={14} aria-hidden="true" /> : <FileCode size={14} aria-hidden="true" />}
                    <span className="sql-tab-menu-label">{fullName}</span>
                    {isRunningActivity && (
                      <span
                        className={`sql-tab-running${activity === "queued" ? " is-queued" : ""}`}
                        role="img"
                        aria-label={activity === "queued" ? t("Queued") : t("Running…")}
                      />
                    )}
                    {activity === "dirty" && (
                      <span className="sql-tab-dirty" role="img" aria-label={t("Unsaved changes")} />
                    )}
                    {isCurrent && <Check size={13} className="sql-tab-menu-check" aria-hidden="true" />}
                  </button>
                );
              })}
              <CurrentMenuItemFocus activeRef={activeMenuItemRef} />
            </Menu>
          )}
          {visible && tabMenu && (() => {
            const targetIdx = tabs.findIndex((item) => item.id === tabMenu.tabId);
            const targetTab = targetIdx >= 0 ? tabs[targetIdx] : undefined;
            if (!targetTab) return null;
            return (
              <Menu
                anchor={tabMenu.anchor}
                point={tabMenu.point}
                label={t("Tab actions")}
                className="menu sql-tab-menu sql-tab-context-menu"
                onClose={() => setTabMenu(null)}
              >
                {targetTab.type === "query" && (
                  <button type="button" role="menuitem" className="sql-tab-menu-item" onClick={() => startRenameTab(targetTab)}>
                    {t("Rename")}
                  </button>
                )}
                <button type="button" role="menuitem" className="sql-tab-menu-item" onClick={() => { setTabMenu(null); void closeTab(targetTab.id); }}>
                  {t("Close tab")}
                </button>
                <button type="button" role="menuitem" className="sql-tab-menu-item" disabled={tabs.length <= 1} onClick={() => void closeOtherTabs(targetTab.id)}>
                  {t("Close other tabs")}
                </button>
                <button type="button" role="menuitem" className="sql-tab-menu-item" disabled={targetIdx >= tabs.length - 1} onClick={() => void closeTabsToRight(targetTab.id)}>
                  {t("Close tabs to the right")}
                </button>
              </Menu>
            );
          })()}
        </div>
        <div className="tab-body">
          {tabs.map((t) => (
            <div key={t.id} className="tab-pane" hidden={t.id !== active}>
              {t.type === "table" && <SqlAssistant {...assistantFor(t)} />}
              {t.type === "table" ? (
                <TableView
                  sessionId={sid}
                  connectionId={connectionId}
                  database={database}
                  kind={session.kind}
                  schema={t.schema}
                  table={t.table}
                  isView={t.isView}
                  sidePanelOpen={rightOpen}
                  onRowToggle={toggleRowDetails}
                  protection={session.sqlProtection}
                  connectionName={connectionName}
                  env={env}
                  dark={dark}
                  onSchemaChanged={() => refreshTables(t.schema)}
                  onReconnected={() => refreshCompletion(true)}
                  onDirtyChange={getTableDirtyHandler(t.id)}
                />
              ) : (
                <QueryView
                  queue={queue}
                  onBusy={getQueryBusyHandler(t.id)}
                  sessionId={sid}
                  kind={session.kind}
                  canCancelQuery={session.canCancelQuery}
                  history={history.get(connectionId, database)}
                  visible={visible && t.id === active}
                  focusRequest={editorFocusRequest?.tabId === t.id ? editorFocusRequest.token : 0}
                  assistant={assistantFor(t)}
                  protection={session.sqlProtection}
                  connectionName={connectionName}
                  database={database}
                  env={env}
                  onExecuted={(sql) => { history.add(connectionId, database, sql); setHistoryVersion((n) => n + 1); }}
                  value={t.sql}
                  onChange={(v) => setTabs((ts) => ts.map((x) => (x.id === t.id && x.type === "query" ? { ...x, sql: v } : x)))}
                  completionCatalog={completionCatalog}
                  completionRevision={completionRevision}
                  onCompletionChanged={refreshCompletion}
                  dark={dark}
                />
              )}
            </div>
          ))}
          {!tabs.length && <ResultEmpty
            illustrated
            title={t("No open tabs")}
            detail={t("Open a table from the sidebar to view data.")}
            action={session.sqlProtection !== "browseOnly" && (
              <button type="button" onClick={() => newQuery()} title={`${t("New query")} (⌘T)`}>
                <FileCode size={14} aria-hidden="true" />{t("New query")}
              </button>
            )}
          />}
          {inspector && visible && <ObjectInspector
            sessionId={sid}
            schema={schema}
            target={object}
            tables={tables}
            columns={columns}
            revision={objectRevision}
            triggerRef={inspectorTriggerRef}
            onChange={setObject}
            onRefresh={() => setObjectRevision(n => n + 1)}
            onClose={() => setInspector(false)}
            onOpenTable={(targetSchema, targetName, targetKind) => {
              const match = targetSchema === schema
                ? tables.find((item) => item.name === targetName)
                : undefined;
              const kind: TableInfo["kind"] = targetKind
                ?? match?.kind
                ?? (object?.schema === targetSchema && object.name === targetName ? object.kind : "table");
              const beforeFocus = document.activeElement;
              const tabId = openTable({ name: targetName, kind }, targetSchema);
              setEditorFocusRequest(null);
              requestAnimationFrame(() => {
                if (activeRef.current !== tabId || topLayer()) return;
                if (document.activeElement?.closest(".sql-tab-rename-input")) return;
                const ae = document.activeElement;
                if (ae !== beforeFocus && hasValidVisibleFocus()) return;
                focusTabButton(tabId);
              });
            }}
          />}
        </div>
        {creating && <SchemaEditor sessionId={sid} schema={schema} connectionName={connectionName} env={env} kind={session.kind} protection={session.sqlProtection}
          onClose={() => setCreating(false)}
          onBusy={(busy) => {
            const states = dirtyTabs.current.get(sid) ?? new Map<string, "dirty" | "busy" | "query">();
            if (busy) states.set("create-table", "busy");
            else states.delete("create-table");
            if (states.size) dirtyTabs.current.set(sid, states);
            else dirtyTabs.current.delete(sid);
          }}
          onApplied={(name) => {
            setCreating(false);
            setFilter("");
            refreshTables();
            openTable({ name, kind: "table" });
          }}
        />}
      </section>
    </div>
  );
}
