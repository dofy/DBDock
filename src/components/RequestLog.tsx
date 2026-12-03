import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { errText } from "../api";
import { t } from "../i18n";

type Kind = "AI" | "SQL" | "MCP" | "Local" | "IPC";
interface Entry {
  id: number; time: number; kind: Kind; title: string;
  status: string; hasDetail: boolean; httpStatus: number | null; elapsedMs: number | null;
}
interface Snapshot { enabled: boolean; entries: Entry[] }
interface Detail { request: string | null; output: string | null }

function EntryDetail({ entry }: { entry: Entry }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    invoke<Detail | null>("debug_log_detail", { id: entry.id }).then(value => {
      if (current) { setDetail(value); setError(""); }
    }).catch(e => { if (current) setError(errText(e)); });
    return () => { current = false; };
  }, [entry.id, entry.status]);

  if (error) return <p role="alert">{error}</p>;
  if (!detail) return null;
  let body: { model?: string; system?: string; messages?: { role: string; content: string }[] } | undefined;
  if (entry.kind === "AI" && detail.request) {
    try { body = JSON.parse(detail.request); } catch { /* Display the captured text below. */ }
  }
  const system = body?.system ?? body?.messages?.find(m => m.role === "system")?.content;
  const user = body?.messages?.find(m => m.role === "user")?.content;
  return <div className="request-log-detail">
    {body?.model && <div>{t("Model")} · {body.model}</div>}
    {system && <><b>{t("System prompt")}</b><pre>{system}</pre></>}
    {user && <><b>{t("User prompt")}</b><pre>{user}</pre></>}
    {detail.request && (body
      ? <details><summary>{t("Request JSON")}</summary><pre>{JSON.stringify(body, null, 2)}</pre></details>
      : <><b>{t(entry.kind === "Local" ? "Schema" : "Request body")}</b><pre>{detail.request}</pre></>)}
    {detail.output && <><b>{t(entry.status === "Failed" ? "Error details" : entry.kind === "Local" ? "Generated SQL" : "Model reply")}</b><pre>{detail.output}</pre></>}
  </div>;
}

export function RequestLogContents() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [filter, setFilter] = useState<Kind | "All">("All");
  const [selected, setSelected] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const writing = useRef(false);
  useEffect(() => {
    let current = true;
    let timer: number;
    async function read() {
      const seq = generation.current;
      if (!writing.current) {
        try {
          const data = await invoke<Snapshot>("debug_log_read");
          if (current && seq === generation.current) { setSnapshot(data); setError(""); }
        } catch (e) { if (current && seq === generation.current) setError(errText(e)); }
      }
      if (current) timer = window.setTimeout(read, 1000);
    }
    void read();
    return () => { current = false; generation.current++; window.clearTimeout(timer); };
  }, []);
  async function change(enabled?: boolean) {
    if (writing.current) return;
    const seq = ++generation.current;
    writing.current = true;
    setBusy(true);
    try {
      const data = enabled === undefined
        ? await invoke<Snapshot>("debug_log_clear")
        : await invoke<Snapshot>("debug_log_enable", { enabled });
      if (seq === generation.current) { setSnapshot(data); setSelected(undefined); setError(""); }
    } catch (e) { if (seq === generation.current) setError(errText(e)); }
    finally { writing.current = false; if (seq === generation.current) setBusy(false); }
  }
  const entries = snapshot?.entries.filter(e => filter === "All" || e.kind === filter) ?? [];
  return <div className="request-log">
    <label className="setting-row"><span className="switch"><input type="checkbox" checked={snapshot?.enabled ?? false}
      disabled={!snapshot || busy} onChange={e => void change(e.target.checked)} /><span /></span>
      <b>{t("Debug mode")}</b></label>
    <p className="muted small">{t("Requests are kept in memory for this session. Turning off debug mode clears the log.")}</p>
    {error && <p role="alert">{error}</p>}
    {snapshot?.enabled && <>
      <div className="request-log-controls"><select aria-label={t("Request type")} value={filter} onChange={e => setFilter(e.target.value as typeof filter)}>
        <option value="All">{t("All requests")}</option>
        {(["AI", "SQL", "MCP", "Local", "IPC"] as const).map(k => <option key={k} value={k}>{k === "Local" ? t("Local draft") : k}</option>)}
      </select><button type="button" disabled={busy || !snapshot.entries.length} onClick={() => void change()}>{t("Clear log")}</button></div>
      {!entries.length && <p className="muted small">{t("No matching requests yet.")}</p>}
      <div className="request-log-entries">
        {entries.map(entry => {
          const label = entry.kind === "AI" || entry.kind === "IPC" ? entry.title : t(entry.title);
          const line = <><time>{new Date(entry.time).toLocaleTimeString()}</time> <strong>{entry.kind === "Local" ? t("Local draft") : entry.kind}</strong> {label}
            <small>{t(entry.status)}{entry.httpStatus !== null && ` · HTTP ${entry.httpStatus}`}{entry.elapsedMs !== null && ` · ${entry.elapsedMs} ms`}</small></>;
          return <div key={entry.id} className="request-log-entry">
            {!entry.hasDetail ? <div>{line}</div> : <button type="button" aria-expanded={selected === entry.id}
              onClick={() => setSelected(selected === entry.id ? undefined : entry.id)}>{line}</button>}
            {selected === entry.id && <EntryDetail entry={entry} />}
          </div>;
        })}
      </div>
    </>}
  </div>;
}

export function RequestLog() {
  const [open, setOpen] = useState(false);
  return <details className="request-log-panel" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{t("Request log")}</summary>
    {open && <RequestLogContents />}
  </details>;
}
