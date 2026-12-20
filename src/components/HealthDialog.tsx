import { Modal } from "./Modal";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Activity, CheckCircle2, Circle, AlertCircle } from "lucide-react";
import { useFeedbackDialog } from "./FeedbackDialog";
import { api, ENV_LABEL, type ConnectionConfig } from "../api";
import { configurationIssues, summarizeHealth, type ConnectionCheckResult } from "../connectionHealth";
import { beginHealthCheck, clearHealth, finishHealthCheck } from "../healthHistory";
import { healthCheckQueue, HEALTH_CHECK_CONCURRENCY } from "../healthCheckQueue";
import { backendErrorSummary, t, tf } from "../i18n";
import { EnvBadge } from "./Home";
import { DbIcon } from "./DbIcon";
import { ConnectionForm } from "./ConnectionForm";

type Result = ConnectionCheckResult & { skipped?: boolean };
const phases = {
  ready: "Ready to test", running: "Testing…", stopping: "Stopping…", stopped: "Stopped", done: "Completed",
};
export function HealthDialog({ connections, groups, onClose, onSaved, onDelete }: { connections: ConnectionConfig[]; groups: string[]; onClose: () => void; onSaved: (c: ConnectionConfig) => void; onDelete: (c: ConnectionConfig) => Promise<void> }) {
  const { ask } = useFeedbackDialog();
  const [items, setItems] = useState(connections);
  const [results, setResults] = useState<Record<string, Result>>({});
  const [editing, setEditing] = useState<ConnectionConfig | null>(null);
  const id = useId();
  const [phase, setPhase] = useState<keyof typeof phases>("ready");
  const stopping = phase === "stopping";
  const running = phase === "running" || stopping;
  const action = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteRef = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { controller.current?.abort(); mounted.current = false; }; }, []);
  const issues = items.map(configurationIssues);
  const testable = items.filter((_, i) => issues[i].length === 0);
  const summary = summarizeHealth(items.map((item) => item.id), results);

  const failed = testable.filter(c => results[c.id]?.status === "error");
  const untested = testable.filter(c => !results[c.id] || results[c.id].status === "waiting").length;
  useLayoutEffect(() => {
    if (deleting || !returnFocus.current) return;
    if (document.activeElement === document.body || document.activeElement?.matches(":disabled")) {
      const target = returnFocus.current;
      (target.isConnected && !target.matches(":disabled") ? target : action.current)?.focus();
    }
    if (!running) returnFocus.current = null;
  }, [running, deleting]);

  async function run(retry = false) {
    const targets = retry ? failed : testable;
    if (!targets.length || runningRef.current || deleteRef.current) return;
    returnFocus.current = action.current;
    runningRef.current = true;
    const batch = new AbortController();
    controller.current = batch;
    setPhase("running");
    setDeleteError(null);
    const waiting = Object.fromEntries(targets.map(c => [c.id, { status: "waiting" } as const]));
    setResults(retry ? { ...results, ...waiting } : waiting);
    try {
      await Promise.all(targets.map((c) => healthCheckQueue.schedule(c.id, batch.signal, async () => {
        if (mounted.current) setResults((r) => ({ ...r, [c.id]: { status: "running" } }));
        let result: Result;
        const token = beginHealthCheck(c);
        try { await api.checkSavedConnection(c.id); result = { status: "ok" }; }
        catch (error) { result = { status: "error", error: backendErrorSummary(String(error)) ?? t("Connection test failed. Check the settings and retry.") }; }
        finishHealthCheck(token, result.status === "ok" ? "ok" : "error");
        if (mounted.current) setResults((r) => ({ ...r, [c.id]: result }));
      })));
    } finally {
      if (controller.current === batch) controller.current = null;
      runningRef.current = false;
      if (mounted.current) {
        if (batch.signal.aborted) {
          // Mark skipped items separately so a later retry does not queue them visually.
          setResults(current => {
            const next = { ...current };
            for (const c of targets) {
              if (current[c.id]?.status !== "waiting") continue;
              next[c.id] = retry ? results[c.id] : { status: "waiting", skipped: true };
            }
            return next;
          });
        }
        setPhase(batch.signal.aborted ? "stopped" : "done");
      }
    }
  }

  const stop = () => { controller.current?.abort(); setPhase("stopping"); };
  async function remove(c: ConnectionConfig, button: HTMLButtonElement) {
    if (runningRef.current || deleteRef.current) return;
    returnFocus.current = button;
    deleteRef.current = true;
    setDeleting(true);
    setDeleteError(null);
    try {
      const production = c.env === "production";
      const confirmed = await ask(tf('Delete connection "{name}"? The database is not deleted. Legacy Keychain copies may remain.', { name: c.name }), {
        title: t("Delete"), kind: "danger", okLabel: t("Delete"),
        production, target: production ? t(ENV_LABEL.production) : undefined,
      });
      if (!confirmed || !mounted.current) return;
      await onDelete(c);
      if (!mounted.current) return;
      setItems((current) => current.filter((item) => item.id !== c.id));
      setResults((current) => { const next = { ...current }; delete next[c.id]; return next; });
    } catch (error) {
      if (mounted.current) setDeleteError(backendErrorSummary(String(error)) ?? t("Could not delete the connection."));
    } finally {
      deleteRef.current = false;
      if (mounted.current) setDeleting(false);
    }
  }
  return <>
  <Modal className="health-dialog" bodyClassName="health-body" title={<><Activity size={16} />{t("Connection health")}</>}
    onClose={onClose} busy={running || deleting} footer={<>
      <span className="spacer" />
      <button disabled={running || deleting} onClick={onClose}>{t("Close")}</button>
      {!running && failed.length > 0 && <button disabled={deleting} onClick={() => void run(true)}>{tf("Retry failed ({count})", { count: failed.length })}</button>}
      {running ? <button ref={action} onClick={stop} disabled={stopping}>{t(stopping ? "Stopping…" : "Stop")}</button>
        : <button ref={action} className="primary" disabled={!testable.length || deleting} onClick={() => void run()}>{tf("Batch test {count} connection(s)", { count: testable.length })}</button>}
    </>}>
      <p className="health-phase" role="status" data-phase={phase}>{running && <span className="loading-spinner" />}{t(phases[phase])}</p>
      <p className="hint health-intro">{tf("Required fields are checked locally; credentials are checked only during a connection test. Up to {count} tests run at once and may request Keychain access. Stopping waits for running checks to finish.", { count: HEALTH_CHECK_CONCURRENCY })}</p>
      <div className="health-summary" aria-live="polite">
        <span>{tf("{count} not run", { count: untested })}</span>
        <span>{tf("{count} configuration issue(s)", { count: issues.filter((x) => x.length > 0).length })}</span>
        <span>{tf("{count} tested", { count: summary.tested })}</span>
        <span className="health-ok">{tf("{count} connected", { count: summary.connected })}</span>
        <span className={summary.failed ? "health-warning" : undefined}>{tf("{count} failed", { count: summary.failed })}</span>
      </div>
      {deleteError && <div className="status bad" role="alert">{deleteError}</div>}
      <div className="health-list" role="region" aria-label={t("Connections")} tabIndex={0}>
        {!items.length && <div className="empty" role="status">{t("No connections to check")}</div>}
        {items.map((c, i) => {
          const r = results[c.id];
          const problem = issues[i];
          const waiting = r?.status === "waiting" && !r.skipped && phase === "running";
          return <div className="health-row" key={c.id}>
            <DbIcon kind={c.kind} size={28} />
            <div className="health-details"><div className="health-name"><b>{c.name}</b><EnvBadge env={c.env} />{c.group && <span className="muted">{c.group}</span>}</div>
              <div className={problem.length ? "health-warning" : "muted"}>{problem.length ? problem.map(t).join(" · ") : t("Required fields are present")}</div>
              {r?.error && <div className="health-error" role="alert">{r.error}</div>}
            </div>
            <div id={`${id}-${i}`} className={`health-result ${r?.status ?? ""}`}>
              {r?.status === "running" ? <><span className="loading-spinner" />{t("Testing")}</>
                : r?.status === "ok" ? <><CheckCircle2 size={14} />{t("Connected")}</>
                : r?.status === "error" ? <><AlertCircle size={14} />{t("Failed")}</>
                : <><Circle size={14} />{t(waiting ? "Waiting" : r?.status === "waiting" ? "Not run" : "Not tested")}</>}
            </div>
            <button aria-label={tf("Edit connection {name}", { name: c.name })} aria-describedby={`${id}-${i}`} disabled={running || deleting} onClick={e => { e.currentTarget.focus(); setEditing(c); }}>{t("Edit")}</button>
            <button className="danger" aria-label={tf("Delete connection {name}", { name: c.name })} disabled={running || deleting} onClick={e => void remove(c, e.currentTarget)}>{t("Delete")}</button>
          </div>;
        })}
      </div>
  </Modal>
  {editing && <ConnectionForm initial={editing} groups={groups} onClose={() => setEditing(null)} onSaved={(saved) => {
    clearHealth([saved.id]);
    setPhase("ready");
    setItems((current) => current.map((item) => item.id === saved.id ? saved : item));
    setResults((current) => { const next = { ...current }; delete next[saved.id]; return next; });
    setEditing(null);
    onSaved(saved);
  }} />}
  </>;
}
