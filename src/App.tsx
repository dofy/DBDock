import { t, tf } from "./i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { ConnectionForm } from "./components/ConnectionForm";
import { Home } from "./components/Home";
import { listen } from "@tauri-apps/api/event";
import { api, type Kind } from "./api";
import { invoke } from "./invoke";
import { SessionTabs, sessionPanel } from "./components/SessionTabs";
import { ToastProvider, useToast } from "./components/Toast";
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
import { LazySlot, createRetryableLazy } from "./lazy";

const sqlWorkspaceEntry = createRetryableLazy("SqlWorkspace", () =>
  import("./components/SqlWorkspace").then((module) => ({ default: module.SqlWorkspace })),
);
const redisWorkspaceEntry = createRetryableLazy("RedisWorkspace", () =>
  import("./components/RedisWorkspace").then((module) => ({ default: module.RedisWorkspace })),
);
const mongoWorkspaceEntry = createRetryableLazy("MongoWorkspace", () =>
  import("./components/MongoWorkspace").then((module) => ({ default: module.MongoWorkspace })),
);
const settingsDialogEntry = createRetryableLazy("SettingsDialog", () =>
  import("./components/SettingsDialog").then((module) => ({ default: module.SettingsDialog })),
);

function workspaceEntryFor(kind: Kind) {
  if (kind === "redis") return redisWorkspaceEntry;
  if (kind === "mongodb") return mongoWorkspaceEntry;
  return sqlWorkspaceEntry;
}

function loadWorkspace(kind: Kind) {
  const entry = workspaceEntryFor(kind);
  return entry.load().catch((error) => {
    entry.retry();
    throw error;
  });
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
  const sessions = useConnectionSessions(loadWorkspace);
  const {
    opened, active, connecting, navigationRequest, dirtyTabs,
    connect, cancelPending, forceClose,
  } = sessions;
  const connectRef = useRef(connect);
  connectRef.current = connect;
  const openedRef = useRef(opened);
  openedRef.current = opened;
  type IncomingDraft = { id: string; connectionId: string; sql: string };
  const [drafts, setDrafts] = useState<(IncomingDraft & { sid: string })[]>([]);
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const settledDraftsRef = useRef(new Set<string>());
  const finishDraft = useCallback((id: string, wasOpened: boolean) => {
    setDrafts(items => items.filter(item => item.id !== id));
    if (settledDraftsRef.current.has(id)) return;
    settledDraftsRef.current.add(id);
    void invoke("finish_mcp_draft", { id, opened: wasOpened }).catch(() => {});
  }, []);
  const nackSessionDrafts = useCallback((sessionId: string) => {
    for (const item of draftsRef.current) {
      if (item.sid === sessionId) finishDraft(item.id, false);
    }
  }, [finishDraft]);
  useEffect(() => {
    const openIds = new Set(opened.map(item => item.session.sessionId));
    for (const item of drafts) {
      if (!openIds.has(item.sid)) finishDraft(item.id, false);
    }
  }, [opened, drafts, finishDraft]);
  useEffect(() => () => {
    for (const item of draftsRef.current) finishDraft(item.id, false);
  }, [finishDraft]);
  useEffect(() => {
    let mounted = true;
    const subscription = listen<IncomingDraft>("mcp-draft", async ({ payload }) => {
      if (!mounted) return;
      settledDraftsRef.current.delete(payload.id);
      try {
        const conn = (await api.listConnections()).find(item => item.id === payload.connectionId && item.mcpAccess && item.mcpAccess !== "off");
        if (!conn) { finishDraft(payload.id, false); return; }
        await connectRef.current(conn, undefined, sid => {
          if (!sid || !mounted) { finishDraft(payload.id, false); return; }
          void invoke<boolean>("mcp_draft_pending", { id: payload.id, connectionId: conn.id }).then(pending => {
            const stillOpen = openedRef.current.some(item => item.session.sessionId === sid);
            if (mounted && pending && stillOpen) setDrafts(items => [...items, { ...payload, sid }]);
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
  const openSettingsWithPreload = useCallback(() => {
    settingsDialogEntry.preload();
    openSettings();
  }, [openSettings]);

  const { dispatchMenu, heldTabModifier, homeAction, consumeHomeAction } = useAppMenu({
    sessions,
    quit,
    openCommands,
    openQuick,
    openNewConnection,
    openNewConnectionFromUrl,
    openSettings: openSettingsWithPreload,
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
            workspace: "Loading workspace…",
          }[stage])}</span>
          <button onClick={() => cancelPending(key)}>{t("Cancel")}</button>
        </div>
      </div>)}

      {opened.map(({ conn, session, database }) => {
        const workspace = {
          session, connectionName: conn.name, env: conn.env, dirtyTabs,
          showTabNumbers: active === session.sessionId && heldTabModifier === "cmd",
        };
        const closeFailed = () => {
          nackSessionDrafts(session.sessionId);
          forceClose(session.sessionId);
        };
        const onWorkspaceError = () => nackSessionDrafts(session.sessionId);
        const errorLabels = {
          title: t("Could not load the workspace."),
          description: t("Retry or close this tab. Other open tabs are unaffected."),
          retryLabel: t("Retry"),
          closeLabel: t("Close tab"),
          onClose: closeFailed,
          onError: onWorkspaceError,
        };
        return <div key={session.sessionId} {...sessionPanel(session.sessionId)} className="session" hidden={active !== session.sessionId}>
          {session.kind === "redis" ? (
            <LazySlot entry={redisWorkspaceEntry} componentProps={workspace} {...errorLabels} />
          ) : session.kind === "mongodb" ? (
            <LazySlot entry={mongoWorkspaceEntry} componentProps={{ ...workspace, dark }} {...errorLabels} />
          ) : (
            <LazySlot
              entry={sqlWorkspaceEntry}
              componentProps={{
                draft: drafts.find(item => item.sid === session.sessionId),
                onDraftOpened: finishDraft,
                ...workspace,
                connectionId: conn.id,
                database,
                history: sqlHistory,
                visible: active === session.sessionId,
                showQuick: showQuick && active === session.sessionId,
                onCatalog: setCatalog,
                navigationRequest: navigationRequest?.sessionId === session.sessionId ? navigationRequest : undefined,
                onNavigate: navigate,
                onVisit: recordVisit,
                dark,
              }}
              {...errorLabels}
            />
          )}
        </div>;
      })}

      {showCommand && <CommandPalette commands={commands} onClose={closeCommands} onRun={runCommand} />}
      {showQuick && <QuickNavigation connections={conns} catalog={catalog?.sessionId === active ? catalog : undefined} history={navigation}
        onClose={closeQuick} onNavigate={navigate} onFavorite={toggleFavoriteTarget} />}
      {inline !== null && (
        <LazySlot
          entry={settingsDialogEntry}
          componentProps={{ aiRequest: inline, onClose: closeSettings }}
          title={t("Could not load settings.")}
          description={t("Retry loading settings or close the dialog.")}
          retryLabel={t("Retry")}
          closeLabel={t("Close")}
          className="modal-backdrop settings-backdrop"
          onClose={closeSettings}
        />
      )}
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
