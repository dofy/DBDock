import { useCallback, useEffect, useRef, useState } from "react";
import { api, errText, type ConnectionConfig, type ConnectionStage, type Kind, type SessionInfo } from "./api";
import { useFeedbackDialog } from "./components/FeedbackDialog";
import { useToast } from "./components/Toast";
import { t, tf } from "./i18n";
import { destinationKey, sessionDatabase, type NavigationTarget } from "./navigation";

interface OpenSession {
  conn: ConnectionConfig;
  session: SessionInfo;
  database: string;
  destination: string;
  alternate: boolean;
}

interface PendingConnection {
  key: string;
  conn: ConnectionConfig;
  stage: ConnectionStage | "workspace";
  database?: string;
}

type ObjectTarget = Extract<NavigationTarget, { type: "schema" | "table" }>;

interface PendingAttempt {
  attemptId: string;
  conn: ConnectionConfig;
  target?: ObjectTarget;
  drafts: ((sid?: string) => void)[];
  sessionId?: string;
  released: boolean;
  stage: ConnectionStage | "workspace";
  abortWait: (() => void) | null;
}

// A grant or display-name change may happen while the user has a session open.
function sameSqlDestination(a: ConnectionConfig, b: ConnectionConfig) {
  return a.kind === b.kind && a.host === b.host && a.port === b.port && a.user === b.user
    && a.database === b.database && a.file === b.file && a.cfAccountId === b.cfAccountId
    && a.options === b.options && a.env === b.env && a.sqlProtection === b.sqlProtection
    && JSON.stringify(a.ssh) === JSON.stringify(b.ssh);
}

const pendingTabPrefix = "connecting:";

export function pendingConnectionTabId(key: string): string {
  return `${pendingTabPrefix}${key}`;
}

export function useConnectionSessions(
  loadWorkspace?: (kind: Kind) => Promise<unknown>,
  onSessionClosed?: (sessionId: string) => void,
) {
  const toast = useToast();
  const { ask, message } = useFeedbackDialog();
  const [opened, setOpened] = useState<OpenSession[]>([]);
  const [active, setActive] = useState<string | null>(null); // Session or pending tab ID, null = home.
  const [connecting, setConnecting] = useState<PendingConnection[]>([]);
  const connectingIds = useRef(new Map<string, PendingAttempt>());
  const [navigationRequest, setNavigationRequest] = useState<{ sessionId: string; target: ObjectTarget }>();
  const dirtyTabs = useRef(new Map<string, Map<string, "dirty" | "busy" | "query">>());
  const closingSessions = useRef(new Set<string>());
  const openSessionIdsRef = useRef(new Set<string>());
  const failedSessionIdsRef = useRef(new Set<string>());
  const unmountedRef = useRef(false);
  const onSessionClosedRef = useRef(onSessionClosed);
  onSessionClosedRef.current = onSessionClosed;

  const isSessionOpen = useCallback((sessionId: string) => openSessionIdsRef.current.has(sessionId), []);
  const isSessionHealthy = useCallback(
    (sessionId: string) => openSessionIdsRef.current.has(sessionId) && !failedSessionIdsRef.current.has(sessionId),
    [],
  );
  const markSessionFailed = useCallback((sessionId: string) => {
    failedSessionIdsRef.current.add(sessionId);
  }, []);
  const clearSessionFailed = useCallback((sessionId: string) => {
    failedSessionIdsRef.current.delete(sessionId);
  }, []);

  const releaseSession = useCallback((attempt: PendingAttempt) => {
    if (attempt.sessionId && !attempt.released) {
      attempt.released = true;
      void api.disconnect(attempt.sessionId).catch(() => {});
    }
  }, []);

  const settleDrafts = useCallback((attempt: PendingAttempt, sid?: string) => {
    attempt.drafts.splice(0).forEach((resolve) => resolve(sid));
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      for (const [key, attempt] of [...connectingIds.current.entries()]) {
        connectingIds.current.delete(key);
        attempt.abortWait?.();
        attempt.abortWait = null;
        settleDrafts(attempt);
        releaseSession(attempt);
        void api.cancelConnect(attempt.attemptId).catch(() => {});
      }
    };
  }, [releaseSession, settleDrafts]);

  const cancelPending = (key: string) => {
    const attempt = connectingIds.current.get(key);
    if (!attempt) return;
    connectingIds.current.delete(key);
    attempt.abortWait?.();
    attempt.abortWait = null;
    settleDrafts(attempt);
    releaseSession(attempt);
    setConnecting((pending) => pending.filter((item) => item.key !== key));
    setActive((current) => current === pendingConnectionTabId(key) ? null : current);
    void api.cancelConnect(attempt.attemptId).catch(() => {});
  };

  const connect = async (conn: ConnectionConfig, target?: NavigationTarget, onSession?: (sid?: string) => void) => {
    const database = target && "database" in target && ["mysql", "postgres"].includes(conn.kind) ? target.database : undefined;
    const wanted = sessionDatabase(conn.kind, database ?? conn.database, "");
    const key = destinationKey(conn.id, wanted);
    const objectTarget = target?.type === "table" || target?.type === "schema" ? target : undefined;
    const existing = opened.find((item) => item.conn.id === conn.id && (item.destination === key || item.database === wanted));
    if (existing) {
      if (onSession && (!sameSqlDestination(existing.conn, conn) || !isSessionHealthy(existing.session.sessionId))) {
        onSession();
        return;
      }
      onSession?.(existing.session.sessionId);
      setActive(existing.session.sessionId);
      if (objectTarget) setNavigationRequest({ sessionId: existing.session.sessionId, target: objectTarget });
      return;
    }
    const pendingId = pendingConnectionTabId(key);
    const pending = connectingIds.current.get(key);
    if (pending) {
      if (onSession && !sameSqlDestination(pending.conn, conn)) { onSession(); return; }
      if (onSession) pending.drafts.push(onSession);
      else pending.target = objectTarget;
      setActive(pendingId);
      return;
    }
    const attemptId = crypto.randomUUID();
    const attempt: PendingAttempt = {
      attemptId,
      conn,
      target: objectTarget,
      drafts: onSession ? [onSession] : [],
      released: false,
      stage: "credentials",
      abortWait: null,
    };
    connectingIds.current.set(key, attempt);
    setConnecting((items) => [...items, { key, conn, database, stage: "credentials" }]);
    setActive(pendingId);
    const stillPending = () => !unmountedRef.current && connectingIds.current.get(key) === attempt;

    const abortSignal = Symbol("abort");
    const raceAbort = <T,>(promise: Promise<T>): Promise<T | typeof abortSignal> => {
      if (!stillPending()) return Promise.resolve(abortSignal);
      let resolveAbort!: (value: typeof abortSignal) => void;
      const abortPromise = new Promise<typeof abortSignal>((resolve) => {
        resolveAbort = resolve;
      });
      const prev = attempt.abortWait;
      attempt.abortWait = () => {
        prev?.();
        resolveAbort(abortSignal);
      };
      return Promise.race([promise, abortPromise]).finally(() => {
        attempt.abortWait = null;
      });
    };

    let workspaceLoaded = false;
    let workspaceFailed = false;
    let workspaceError: unknown = null;
    const workspaceReady = loadWorkspace ? loadWorkspace(conn.kind) : Promise.resolve();
    void workspaceReady.then(
      () => { workspaceLoaded = true; },
      (error) => {
        workspaceFailed = true;
        workspaceError = error;
        if (stillPending() && !attempt.sessionId) {
          attempt.abortWait?.();
        }
      },
    );

    const timeoutMs = import.meta.env.DEV
      ? ((globalThis as { __dbdockConnectTimeoutMs?: number }).__dbdockConnectTimeoutMs ?? 50_000)
      : 50_000;
    // The native deadline is 45 s. Also settle the UI if an IPC reply or chunk never arrives.
    const watchdog = window.setTimeout(() => {
      if (!stillPending()) return;
      const timedOutStage = attempt.stage;
      cancelPending(key);
      toast(
        "error",
        timedOutStage === "workspace"
          ? tf("Timed out loading the workspace for {name}. Please retry.", { name: conn.name })
          : tf("DBDock did not receive a connection result for {name}. Please retry.", { name: conn.name }),
      );
    }, timeoutMs);

    try {
      const beginPromise = api.beginConnect(attemptId);
      void beginPromise.catch(() => {});
      const beginOutcome = await raceAbort(beginPromise);
      if (beginOutcome === abortSignal) {
        if (workspaceFailed && stillPending()) {
          void api.cancelConnect(attemptId).catch(() => {});
          throw workspaceError;
        }
        void api.cancelConnect(attemptId).catch(() => {});
        return;
      }
      // Cancellation may have happened before the backend registered the attempt.
      if (!stillPending()) { void api.cancelConnect(attemptId).catch(() => {}); return; }
      if (workspaceFailed) {
        void api.cancelConnect(attemptId).catch(() => {});
        throw workspaceError;
      }

      const connectGuarded = api.connect(conn.id, attemptId, database || undefined, (stage) => {
        if (stillPending()) {
          attempt.stage = stage;
          setConnecting((items) => items.map((item) => item.key === key ? { ...item, stage } : item));
        }
      }).then((session) => {
        attempt.sessionId = session.sessionId;
        if (!stillPending()) releaseSession(attempt);
        return session;
      });
      void connectGuarded.catch(() => {});

      const connectOutcome = await raceAbort(connectGuarded);
      if (connectOutcome === abortSignal) {
        if (workspaceFailed && stillPending()) {
          void api.cancelConnect(attemptId).catch(() => {});
          releaseSession(attempt);
          throw workspaceError;
        }
        releaseSession(attempt);
        return;
      }
      const session = connectOutcome;
      if (!stillPending()) {
        releaseSession(attempt);
        return;
      }

      const requiredReady = loadWorkspace && session.kind !== conn.kind
        ? loadWorkspace(session.kind)
        : workspaceReady;
      void requiredReady.catch(() => {});

      const alreadyReady = session.kind === conn.kind && workspaceLoaded;
      if (!alreadyReady) {
        attempt.stage = "workspace";
        setConnecting((items) => items.map((item) => item.key === key ? { ...item, stage: "workspace" } : item));
      }

      const readyOutcome = await raceAbort(requiredReady);
      if (readyOutcome === abortSignal || !stillPending()) {
        releaseSession(attempt);
        return;
      }

      const actual = sessionDatabase(conn.kind, database ?? conn.database, session.defaultSchema);
      const alternate = !!database && database !== sessionDatabase(conn.kind, conn.database, "");
      attempt.released = true;
      openSessionIdsRef.current.add(session.sessionId);
      failedSessionIdsRef.current.delete(session.sessionId);
      setOpened((items) => [...items, { conn, session, database: actual, destination: key, alternate }]);
      settleDrafts(attempt, session.sessionId);
      if (attempt.target) setNavigationRequest({ sessionId: session.sessionId, target: attempt.target });
      setActive((current) => current === pendingId ? session.sessionId : current);
    } catch (e) {
      releaseSession(attempt);
      if (stillPending()) {
        const name = database ? `${conn.name} / ${database}` : conn.name;
        toast("error", `${name}: ${errText(e)}`);
        setActive((current) => current === pendingId ? null : current);
      }
    } finally {
      window.clearTimeout(watchdog);
      attempt.abortWait = null;
      releaseSession(attempt);
      settleDrafts(attempt);
      if (connectingIds.current.get(key) === attempt) {
        connectingIds.current.delete(key);
        if (!unmountedRef.current) {
          setConnecting((items) => items.filter((item) => item.key !== key));
        }
      }
    }
  };

  const close = async (sessionId: string, confirmClose = false) => {
    if (closingSessions.current.has(sessionId)) return;
    closingSessions.current.add(sessionId);
    try {
      const tabs = dirtyTabs.current.get(sessionId);
      if (tabs && [...tabs.values()].includes("query")) { await message(t("Wait for the current operation to finish."), { kind: "warning" }); return; }
      if (tabs && [...tabs.values()].includes("busy")) { await message(t("Wait for the commit to finish before closing this connection."), { kind: "warning" }); return; }
      if (confirmClose) {
        const item = opened.find((entry) => entry.session.sessionId === sessionId);
        const name = item?.alternate ? `${item.conn.name} / ${item.database}` : item?.conn.name ?? "";
        const question = tabs?.size
          ? tf('Close connection "{name}" and discard its uncommitted changes?', { name })
          : tf('Close connection "{name}"?', { name });
        if (!(await ask(question, { title: t("Close connection"), kind: tabs?.size ? "warning" : "question", okLabel: t("Close connection") }))) return;
      } else if (tabs?.size && !(await ask(t("Discard uncommitted changes in this connection?"), { title: t("Discard changes"), kind: "warning", okLabel: t("Discard") }))) return;
      dirtyTabs.current.delete(sessionId);
      openSessionIdsRef.current.delete(sessionId);
      failedSessionIdsRef.current.delete(sessionId);
      onSessionClosedRef.current?.(sessionId);
      void api.disconnect(sessionId);
      setOpened((o) => o.filter((x) => x.session.sessionId !== sessionId));
      setActive((current) => current === sessionId ? null : current);
    } finally {
      closingSessions.current.delete(sessionId);
    }
  };

  const forceClose = (sessionId: string) => {
    dirtyTabs.current.delete(sessionId);
    openSessionIdsRef.current.delete(sessionId);
    failedSessionIdsRef.current.delete(sessionId);
    onSessionClosedRef.current?.(sessionId);
    void api.disconnect(sessionId).catch(() => {});
    setOpened((o) => o.filter((x) => x.session.sessionId !== sessionId));
    setActive((current) => current === sessionId ? null : current);
  };

  const closeActive = () => {
    if (!active) return;
    if (active.startsWith(pendingTabPrefix)) cancelPending(active.slice(pendingTabPrefix.length));
    else void close(active, true);
  };

  return {
    opened, active, setActive, connecting, navigationRequest, dirtyTabs,
    connect, cancelPending, close, forceClose, closeActive,
    isSessionOpen, isSessionHealthy, markSessionFailed, clearSessionFailed,
  };
}
