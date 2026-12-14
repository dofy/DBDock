import { t, tf } from "../i18n";
import { tableListStatus } from "../tableListStatus";
import { EditorQueue } from "../editorQueue";
import { SqlHistory } from "../sqlHistory";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, errText, type SessionInfo, type TableInfo } from "../api";
import { createCompletionCatalog } from "../sqlCompletionCatalog";
import { ObjectColumns, ObjectInspector, useObjectRead, type CatalogObject } from "./ObjectInspector";
import { TableView } from "./TableView";
import { QueryView } from "./QueryView";
import { SqlAssistant, type AssistProps, type AssistStatus } from "./AiSupport";
import { ResultEmpty } from "./DataGrid";
import { ChevronDown, ChevronRight, Database, Eye, FileCode, LockKeyhole, PanelLeft, PanelRight, Plus, RefreshCw, RotateCcw, Save, Search, ShieldAlert, Sparkles, Table2, X } from "lucide-react";
import { useFeedbackDialog } from "./FeedbackDialog";
import { SchemaEditor } from "./SchemaEditor";
import { EnvBadge } from "./Home";
import { useToast } from "./Toast";
import type { NavigationCatalog, NavigationTarget } from "../navigation";

type ObjectTarget = Extract<NavigationTarget, { type: "schema" | "table" }>;

type Tab =
  | { id: string; type: "table"; schema: string; table: string; isView: boolean }
  | { id: string; type: "query"; title: string; sql: string };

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
          return stored.map((sql, i) => ({ id: newId(), type: "query", title: `Query ${i+1}`, sql }));
        }
      } catch { /* Recover with a blank editor. */ }
    }
    return [{ id: newId(), type: "query", title: "Query 1", sql: "" }];
  });
  const nextQuery = useRef(tabs.length + 1);
  const [closed, setClosed] = useState<string[]>([]);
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
  const [focusRequest, setFocusRequest] = useState(0);
  const tabStrip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (visible) tabStrip.current?.querySelector(".tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, visible]);
  const lastQueryId = useRef(active);
  const selectTab = useCallback((id: string) => {
    setActive(id);
    setFocusRequest((request) => request + 1);
  }, []);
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
  const needAll = tableState.schema === schema && tableState.more && (showQuick || assistantVisible);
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
      setFocusRequest((request) => request + 1);
      setActive((current) => {
        const currentIndex = tabs.findIndex((tab) => tab.id === current);
        return tabs[(currentIndex + (direction ?? 1) + tabs.length) % tabs.length].id;
      });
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

  const openTable = (table: TableInfo, tableSchema = schema) => {
    navigationEpoch.current++;
    const existing = tabs.find((tab) => tab.type === "table" && tab.schema === tableSchema && tab.table === table.name);
    if (existing) { setActive(existing.id); return; }
    const tab: Tab = { id: newId(), type: "table", schema: tableSchema, table: table.name, isView: table.kind === "view" };
    setTabs((items) => [...items, tab]);
    setActive(tab.id);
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
    const tab: Tab = { id: newId(), type: "query", title: `Query ${n}`, sql };
    setTabs((ts) => [...ts, tab]);
    if (activate) setActive(tab.id);
    return tab.id;
  };

  useEffect(() => {
    if (!draft) return;
    if (tabs.some(tab => tab.id === draft.id)) { onDraftOpened(draft.id, true); return; }
    navigationEpoch.current++;
    setTabs(items => items.some(tab => tab.id === draft.id) ? items : [...items, { id: draft.id, type: "query", title: t("MCP draft"), sql: draft.sql }]);
    setActive(draft.id);
  }, [draft, tabs, onDraftOpened]);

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

  useEffect(() => {
    if (!visible || assistTab !== active) setAssistTab(null);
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

  const closeTab = async (id: string) => {
    const state = dirtyTabs.current.get(sid)?.get(id);
    const current = tabs.find(tab => tab.id === id);
    if (state === "query") {
      await message(t("Cancel or finish the query before closing this tab."), { kind: "warning" });
      return;
    }
    if (current?.type === "query" && current.sql.trim()) {
      setClosed(prev => [current.sql, ...prev].slice(0, 10));
      toast("ok", t("Query closed. Use Reopen closed query to restore it."));
    }
    if (state === "busy") { await message(t("Wait for the commit to finish before closing this tab."), { kind: "warning" }); return; }
    if (state === "dirty" && !(await ask(t("Discard uncommitted changes in this tab?"), { title: t("Discard changes"), kind: "warning", okLabel: t("Discard") }))) return;
    forgetAssist(id);
    setTabs((ts) => {
      const i = ts.findIndex((t) => t.id === id);
      const next = ts.filter((t) => t.id !== id);
      if (id === active) setActive(next[Math.max(0, i - 1)]?.id ?? null);
      return next;
    });
  };

  useEffect(() => {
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
                    <Icon size={16} aria-hidden="true" />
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
          <div className="sql-tab-strip" ref={tabStrip}>
            {tabs.map((tab, index) => {
              const fullName = tab.type === "table" ? `${tab.schema}.${tab.table}` : tab.title;
              const qualified = tab.type === "table" && (tableNameCounts.get(tab.table) ?? 0) > 1;
              return <div key={tab.id} className={`tab sql-workspace-tab ${tab.id === active ? "on" : ""}`}>
                <button type="button" className="link sql-tab-select" aria-label={fullName} aria-pressed={tab.id === active}
                  title={fullName} onClick={() => { navigationEpoch.current++; selectTab(tab.id); }}>
                  {assistStatus[tab.id] === "pending" ? <Sparkles className="tab-generating" size={14} aria-label={t("Generating…")} />
                    : tab.type === "table" ? <Table2 size={14} /> : <FileCode size={14} />}
                  {qualified && <span className="sql-tab-schema" aria-hidden="true">{tab.schema}.</span>}
                  <span className="sql-tab-name">{tab.type === "table" ? tab.table : tab.title}</span>
                  {showTabNumbers && index < 9 && <kbd className="tab-number" aria-hidden="true">{index + 1}</kbd>}
                </button>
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
          <button type="button" className="tab-add" onClick={() => newQuery()}
            aria-label={t("New query")} title={`${t("New query")} (⌘T)`}>
            <Plus size={15} aria-hidden="true" />
          </button>
          {closed.length > 0 && <button type="button" className="tab-add" aria-label={t("Reopen closed query")} title={t("Reopen closed query")}
            onClick={() => { selectTab(newQuery(closed[0])); setClosed(prev => prev.slice(1)); }}><RotateCcw size={14} /></button>}
          <button type="button" className="tab-add" aria-pressed={remember} aria-label={t("Restore SQL drafts on reconnect")} title={t("Restore SQL drafts on reconnect")}
            onClick={() => void toggleRemember()}><Save size={14} /></button>
          <button type="button" className="tab-add inspector-trigger" aria-expanded={inspector} aria-label={t("Object details")}
            title={t("Object details")} onClick={toggleInspector}><PanelRight size={16} /></button>
          <button type="button" className="sql-assist-trigger" aria-expanded={assistantVisible}
            onClick={() => assistantVisible ? closeAssist(activeTab.id) : openAssistant()} title={`${t("AI assist")} (⇧⌘A)`}>
            <Sparkles size={16} aria-hidden="true" />{t("AI assist")}
          </button>
        </div>
        <div className="tab-body">
          {tabs.map((t) => (
            <div key={t.id} className="tab-pane" hidden={t.id !== active}>
              {t.type === "table" && <SqlAssistant {...assistantFor(t)} />}
              {t.type === "table" ? (
                <TableView
                  sessionId={sid}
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
                  onDirtyChange={(dirty, busy) => {
                    const tabs = dirtyTabs.current.get(sid) ?? new Map<string, "dirty" | "busy" | "query">();
                    if (busy) tabs.set(t.id, "busy"); else if (dirty) tabs.set(t.id, "dirty"); else tabs.delete(t.id);
                    if (tabs.size) dirtyTabs.current.set(sid, tabs); else dirtyTabs.current.delete(sid);
                  }}
                />
              ) : (
                <QueryView
                  queue={queue}
                  onBusy={busy => {
                    const states = dirtyTabs.current.get(sid) ?? new Map<string, "dirty" | "busy" | "query">();
                    if (busy) states.set(t.id, "query"); else states.delete(t.id);
                    if (states.size) dirtyTabs.current.set(sid, states); else dirtyTabs.current.delete(sid);
                  }}
                  sessionId={sid}
                  kind={session.kind}
                  canCancelQuery={session.canCancelQuery}
                  history={history.get(connectionId, database)}
                  visible={visible && t.id === active}
                  focusRequest={focusRequest}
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
          {inspector && visible && <ObjectInspector sessionId={sid} schema={schema} target={object}
            tables={shown} columns={columns} revision={objectRevision} onChange={setObject}
            onRefresh={() => setObjectRevision(n => n + 1)} onClose={() => setInspector(false)} />}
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
