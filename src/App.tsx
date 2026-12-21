import { t, tf } from "./i18n";
import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { ConnectionForm } from "./components/ConnectionForm";
import { Home } from "./components/Home";
import { listen } from "@tauri-apps/api/event";
import { api } from "./api";
import { invoke } from "./invoke";
import { SessionTabs, sessionPanel } from "./components/SessionTabs";
import { ToastProvider, useToast } from "./components/Toast";
import { SettingsDialog } from "./components/SettingsDialog";
import { CommandPalette } from "./components/CommandPalette";
import { appPaletteCommands } from "./appPaletteCommands";
import { AboutDialog } from "./components/AboutDialog";
import "./styles.css";
import { ArrowDownToLine, Database, Search } from "lucide-react";
import { FeedbackDialogProvider } from "./components/FeedbackDialog";
import { updateSettings, useDarkMode, useSettings } from "./settings";
import { resolveLocale } from "./i18n";
import { useSettingsHost } from "./settingsWindow";
import { SqlHistory } from "./sqlHistory";
import { QuickNavigation } from "./components/QuickNavigation";
import type { NavigationTarget } from "./navigation";
import { useAppPalettes } from "./useAppPalettes";
import { useAppMenu } from "./useAppMenu";
import { useAppQuit } from "./useAppQuit";
import { useAppUpdate } from "./useAppUpdate";
import { useConnectionProfiles } from "./useConnectionProfiles";
import { pendingConnectionTabId, useConnectionSessions } from "./useConnectionSessions";

function createLazyLoader<T>(load: () => Promise<T>) {
  let pending: Promise<T> | null = null;
  return () => {
    if (!pending) {
      pending = load().catch((error) => {
        pending = null;
        throw error;
      });
    }
    return pending;
  };
}

const loadSqlWorkspace = createLazyLoader(() =>
  import("./components/SqlWorkspace").then((module) => ({ default: module.SqlWorkspace })),
);
const loadRedisWorkspace = createLazyLoader(() =>
  import("./components/RedisWorkspace").then((module) => ({ default: module.RedisWorkspace })),
);
const loadMongoWorkspace = createLazyLoader(() =>
  import("./components/MongoWorkspace").then((module) => ({ default: module.MongoWorkspace })),
);

const SqlWorkspace = lazy(loadSqlWorkspace);
const RedisWorkspace = lazy(loadRedisWorkspace);
const MongoWorkspace = lazy(loadMongoWorkspace);

function preloadWorkspace(kind: string) {
  if (kind === "redis") void loadRedisWorkspace().catch(() => {});
  else if (kind === "mongodb") void loadMongoWorkspace().catch(() => {});
  else void loadSqlWorkspace().catch(() => {});
}

function Shell() {
  const dark = useDarkMode();
  const settings = useSettings();
  const { language } = settings;
  useEffect(() => { document.documentElement.dataset.theme = dark ? "dark" : "light"; }, [dark]);
  useEffect(() => {
    const locale = resolveLocale(language);
    document.documentElement.lang = locale;
    void invoke("set_menu_language", { language: locale }).catch(() => {});
  }, [language, settings]);
  useEffect(() => {
    const changed = () => updateSettings({});
    window.addEventListener("languagechange", changed);
    return () => window.removeEventListener("languagechange", changed);
  }, []);
  const toast = useToast();
  const sessions = useConnectionSessions();
  const {
    opened, active, connecting, navigationRequest, dirtyTabs,
    connect: openSession, cancelPending,
  } = sessions;
  const connect = useCallback((...args: Parameters<typeof openSession>) => {
    preloadWorkspace(args[0].kind);
    return openSession(...args);
  }, [openSession]);
  const connectRef = useRef(connect);
  connectRef.current = connect;
  type IncomingDraft = { id: string; connectionId: string; sql: string };
  const [drafts, setDrafts] = useState<(IncomingDraft & { sid: string })[]>([]);
  const finishDraft = useCallback((id: string, opened: boolean) => {
    setDrafts(items => items.filter(item => item.id !== id));
    void invoke("finish_mcp_draft", { id, opened }).catch(() => {});
  }, []);
  useEffect(() => {
    let mounted = true;
    const subscription = listen<IncomingDraft>("mcp-draft", async ({ payload }) => {
      if (!mounted) return;
      try {
        const conn = (await api.listConnections()).find(item => item.id === payload.connectionId && item.mcpAccess && item.mcpAccess !== "off");
        if (!conn) { finishDraft(payload.id, false); return; }
        await connectRef.current(conn, undefined, sid => {
          if (!sid || !mounted) { finishDraft(payload.id, false); return; }
          void invoke<boolean>("mcp_draft_pending", { id: payload.id, connectionId: conn.id }).then(pending => {
            if (mounted && pending) setDrafts(items => [...items, { ...payload, sid }]);
            else finishDraft(payload.id, false);
          }).catch(() => finishDraft(payload.id, false));
        });
      } catch { finishDraft(payload.id, false); }
    }, { target: "main" });
    return () => { mounted = false; void subscription.then(unlisten => unlisten()).catch(() => {}); };
  }, [finishDraft]);
  const [showAbout, setShowAbout] = useState(false);
  const {
    showCommand, showQuick, openCommands, openQuick, closeCommands, closeQuick, runCommand,
    catalog, setCatalog, navigation, recordVisit, pruneConnectionHistory, toggleFavoriteTarget, navigate: navigateToTarget,
  } = useAppPalettes(connect);
  const {
    initialLoad, conns, groups, editing, setEditing, reload, openNewConnection, openNewConnectionFromUrl, closeEditor, onSaved,
  } = useConnectionProfiles(pruneConnectionHistory);
  const navigate = (target: NavigationTarget) => navigateToTarget(conns, target);
  const [sqlHistory] = useState(() => new SqlHistory());
  const quit = useAppQuit(sessions);
  const appUpdate = useAppUpdate(settings.automaticallyCheckForUpdates, () => quit(true));

  const { inline, openSettings, closeSettings } = useSettingsHost(appUpdate);

  const { dispatchMenu, heldTabModifier, homeAction, consumeHomeAction } = useAppMenu({
    sessions,
    quit,
    openCommands,
    openQuick,
    openNewConnection,
    openNewConnectionFromUrl,
    openSettings,
    openAbout: () => setShowAbout(true),
  });

  const activeSession = opened.find((item) => item.session.sessionId === active);
  useEffect(() => {
    if (!activeSession) return;
    const { conn, database } = activeSession;
    recordVisit({ type: "connection", connectionId: conn.id });
    if (database && (conn.kind === "mysql" || conn.kind === "postgres")) {
      recordVisit({ type: "database", connectionId: conn.id, database });
    }
  }, [activeSession, recordVisit]);

  const commands = appPaletteCommands({ conns, active, activeSession, settings, dispatchMenu, connect, toast,
    checkForUpdates: appUpdate.checkManually });

  return (
    <div className="app">
      <header className="topbar">
        <SessionTabs sessions={sessions} numbered={heldTabModifier === "ctrl"} />
        <button className="top-tab quick-switch" type="button" title={`${t("Quick switch")} (⌘K)`} aria-label={t("Quick switch")} onClick={event => { event.currentTarget.focus(); openQuick(); }}>
          <Search size={15} aria-hidden="true" />
        </button>
        {appUpdate.pending && <button className="top-tab" type="button" disabled={appUpdate.busy} onClick={() => void appUpdate.run()}>
          <ArrowDownToLine size={15} aria-hidden="true" /> {appUpdate.label}
        </button>}
      </header>

      <div {...sessionPanel(null)} className="session" hidden={active !== null}>
        <Home active={active === null} initialLoad={initialLoad} action={homeAction} onActionHandled={consumeHomeAction} conns={conns} groups={groups} reload={reload} connecting={connecting.filter((item) => !item.database).map(({ conn }) => conn.id)} onConnect={(c) => void connect(c)} onEdit={setEditing} />
      </div>

      {connecting.map(({ key, conn, database, stage }) => <div key={key} {...sessionPanel(pendingConnectionTabId(key))} className="session connecting-workspace" hidden={active !== pendingConnectionTabId(key)}>
        <aside className="connecting-sidebar" aria-hidden="true"><span /><span /><span /><span /></aside>
        <div className="connecting-content" role="status" aria-live="polite">
          <div className="connecting-icon"><Database size={26} aria-hidden="true" /><span className="connecting-spinner" aria-hidden="true"><span className="loading-spinner" /></span></div>
          <strong>{tf("Connecting to {name}…", { name: database ? `${conn.name} / ${database}` : conn.name })}</strong>
          <span>{t({
            credentials: "Reading saved settings and credentials. Check for a Keychain prompt.",
            ssh: "Establishing the SSH tunnel…",
            database: "Connecting to the database…",
          }[stage])}</span>
          <button onClick={() => cancelPending(key)}>{t("Cancel")}</button>
        </div>
      </div>)}

      {opened.map(({ conn, session, database }) => {
        const workspace = {
          session, connectionName: conn.name, env: conn.env, dirtyTabs,
          showTabNumbers: active === session.sessionId && heldTabModifier === "cmd",
        };
        return <div key={session.sessionId} {...sessionPanel(session.sessionId)} className="session" hidden={active !== session.sessionId}>
          <Suspense fallback={null}>
            {session.kind === "redis" ? (
              <RedisWorkspace {...workspace} />
            ) : session.kind === "mongodb" ? (
              <MongoWorkspace {...workspace} dark={dark} />
            ) : (
              <SqlWorkspace draft={drafts.find(item => item.sid === session.sessionId)} onDraftOpened={finishDraft} {...workspace} connectionId={conn.id} database={database} history={sqlHistory}
                visible={active === session.sessionId} showQuick={showQuick && active === session.sessionId} onCatalog={setCatalog}
                navigationRequest={navigationRequest?.sessionId === session.sessionId ? navigationRequest : undefined}
                onNavigate={navigate} onVisit={recordVisit} dark={dark} />
            )}
          </Suspense>
        </div>;
      })}

      {showCommand && <CommandPalette commands={commands} onClose={closeCommands} onRun={runCommand} />}
      {showQuick && <QuickNavigation connections={conns} catalog={catalog?.sessionId === active ? catalog : undefined} history={navigation}
        onClose={closeQuick} onNavigate={navigate} onFavorite={toggleFavoriteTarget} />}
      {inline !== null && <SettingsDialog aiRequest={inline} onClose={closeSettings} />}
      {showAbout && <AboutDialog onClose={() => setShowAbout(false)} />}

      {editing && (
        <ConnectionForm
          initial={"newInGroup" in editing ? undefined : editing}
          initialGroup={"newInGroup" in editing ? editing.newInGroup : undefined}
          fromUrl={"newInGroup" in editing && editing.fromUrl}
          groups={groups}
          onClose={closeEditor}
          onSaved={onSaved}
        />
      )}
    </div>
  );
}

export default function App() {
  return (
    <FeedbackDialogProvider>
      <ToastProvider>
        <Shell />
      </ToastProvider>
    </FeedbackDialogProvider>
  );
}
