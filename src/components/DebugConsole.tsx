import { invoke } from "@tauri-apps/api/core";
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { FeedbackDialogProvider, useFeedbackDialog } from "./FeedbackDialog";
import { resolveLocale, t } from "../i18n";
import { useDarkMode, useSettings } from "../settings";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ArrowDown, ChevronDown, ChevronRight, Trash2 } from "lucide-react";
import "./debugConsole.css";

type Kind = "AI" | "SQL" | "MCP" | "Local" | "IPC";
interface Entry {
  id: number; time: number; kind: Kind; title: string;
  status: string; hasDetail: boolean; httpStatus: number | null; elapsedMs: number | null;
}
interface Snapshot { enabled: boolean; entries: Entry[] }
interface Detail { request: string | null; output: string | null }

function EntryDetail({ entry }: { entry: Entry }) {
  const [detail, setDetail] = useState<Detail | null>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    invoke<Detail | null>("debug_log_detail", { id: entry.id }).then(value => {
      if (current) { setDetail(value); setError(false); }
    }).catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [entry.id, entry.status, retry]);

  if (error) return <div className="console-error" role="alert">{t("Could not load request details.")}
    <button onClick={event => {
      event.currentTarget.closest("tr")?.previousElementSibling?.querySelector("button")?.focus();
      setError(false);
      setRetry(value => value + 1);
    }}>{t("Retry")}</button>
  </div>;
  if (detail === undefined) return <Loading />;
  if (!detail?.request && !detail?.output) return <p className="console-empty" data-state="unavailable" role="status">{t("Request details unavailable.")}</p>;
  let body: { model?: string; system?: string; messages?: { role: string; content: string }[] } | undefined;
  if (entry.kind === "AI" && detail.request) {
    try { body = JSON.parse(detail.request); } catch { /* Display the captured text below. */ }
  }
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const system = body?.system ?? messages.find(m => m?.role === "system")?.content;
  const user = messages.find(m => m?.role === "user")?.content;
  return <div className="console-detail">
    {typeof body?.model === "string" && <div>{t("Model")} · {body.model}</div>}
    {typeof system === "string" && <><b>{t("System prompt")}</b><pre>{system}</pre></>}
    {typeof user === "string" && <><b>{t("User prompt")}</b><pre>{user}</pre></>}
    {detail.request && (body
      ? <details><summary>{t("Request JSON")}</summary><pre>{JSON.stringify(body, null, 2)}</pre></details>
      : <><b>{t(entry.kind === "Local" ? "Schema" : entry.kind === "SQL" || entry.kind === "MCP" ? "SQL" : "Request body")}</b><pre>{detail.request}</pre></>)}
    {detail.output && <><b>{t(entry.status === "Failed" ? "Error details" : entry.kind === "Local" ? "Generated SQL" : "Model reply")}</b><pre>{detail.output}</pre></>}
  </div>;
}

const categories: Kind[] = ["AI", "SQL", "MCP", "Local", "IPC"];
const statuses = ["Pending", "Succeeded", "Failed"];
const categoryName = (kind: Kind) => kind === "Local" ? t("Local draft") : kind;

function Loading() {
  return <div className="console-empty row" data-state="loading" role="status"><span className="loading-spinner" />{t("Loading…")}</div>;
}

export function DebugConsole() {
  return <FeedbackDialogProvider><RequestLog /></FeedbackDialogProvider>;
}

function RequestLog() {
  const id = useId();
  const { ask } = useFeedbackDialog();
  const dark = useDarkMode();
  const locale = resolveLocale(useSettings().language);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [category, setCategory] = useState("All");
  const [status, setStatus] = useState("All");
  const [selected, setSelected] = useState<number>();
  const [readError, setReadError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [clearError, setClearError] = useState(false);
  const [clearing, setClearing] = useState(false);
  const revision = useRef(0);
  const scroll = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.documentElement.lang = locale;
    const title = "DBDock · " + t("Debug Console");
    document.title = title;
    void getCurrentWindow().setTitle(title).catch(() => {});
  }, [dark, locale]);

  useEffect(() => {
    if (clearing) return;
    let current = true;
    let timer: number;
    async function read() {
      const before = revision.current;
      try {
        const data = await invoke<Snapshot>("debug_log_read");
        if (current && before === revision.current) { setSnapshot(data); setReadError(false); }
      } catch { if (current && before === revision.current) setReadError(true); }
      if (current) timer = window.setTimeout(read, 500);
    }
    void read();
    return () => { current = false; window.clearTimeout(timer); };
  }, [retry, clearing]);

  async function clear() {
    if (clearing || !await ask(t("Clear all recorded requests? This cannot be undone."), {
      title: t("Clear log"), kind: "danger", okLabel: t("Clear log"),
    })) return;
    scroll.current?.focus();
    revision.current++;
    setClearing(true);
    setClearError(false);
    try {
      const data = await invoke<Snapshot>("debug_log_clear");
      setSnapshot(data);
      setSelected(undefined);
      setReadError(false);
      setFollowing(true);
    } catch { setClearError(true); }
    finally { setClearing(false); }
  }

  const entries = (snapshot?.entries ?? []).filter(e =>
    (category === "All" || category === e.kind) && (status === "All" || status === e.status)).reverse();
  const lastId = entries[entries.length - 1]?.id;
  const expanded = entries.some(entry => entry.id === selected && entry.hasDetail);
  useLayoutEffect(() => {
    if (!expanded && selected !== undefined) setSelected(undefined);
    if (scroll.current && following && !expanded) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [lastId, entries.length, category, status, following, expanded, selected]);

  function resetFilters() {
    scroll.current?.focus();
    setCategory("All");
    setStatus("All");
    setFollowing(true);
  }

  const headers = ["Time", "Category", "Status", "Operation", "Duration"];
  return <main className="debug-console" aria-label={t("Debug Console")}>
    <header className="console-toolbar">
      <label htmlFor={`${id}-category`}>{t("Category")}<select id={`${id}-category`} value={category} onChange={e => { setCategory(e.target.value); setFollowing(true); }}>
        <option value="All">{t("All")}</option>{categories.map(k => <option key={k} value={k}>{categoryName(k)}</option>)}
      </select></label>
      <label htmlFor={`${id}-status`}>{t("Status")}<select id={`${id}-status`} value={status} onChange={e => { setStatus(e.target.value); setFollowing(true); }}>
        <option value="All">{t("All")}</option>{statuses.map(s => <option key={s} value={s}>{t(s)}</option>)}
      </select></label>
      <span className="console-recording" data-active={snapshot?.enabled} title={t("Requests are kept in memory for this session. Turning off debug mode clears the log.")}>
        {snapshot && t(snapshot.enabled ? "Recording" : "Recording off")}
      </span>
      <button type="button" disabled={clearing || !snapshot?.entries.length} onClick={() => void clear()}>{clearing ? <span className="loading-spinner" /> : <Trash2 size={14}/>}{t("Clear log")}</button>
    </header>
    {readError && <div className="console-error" role="alert">{t("Could not load the request log.")}
      <button onClick={() => { scroll.current?.focus(); setReadError(false); setRetry(value => value + 1); }}>{t("Retry")}</button>
    </div>}
    {clearError && <div className="console-error" role="alert">{t("Could not clear the request log.")}</div>}
    <div className="console-scroll" ref={scroll} tabIndex={0} role="region" aria-label={t("Debug Console")} onScroll={e => {
      const el = e.currentTarget;
      if (!expanded) setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 6);
    }}>
      <table className="console-table">
        <colgroup>{headers.map(h => <col key={h} className={"console-col-" + h.toLowerCase()} />)}</colgroup>
        <thead><tr>{headers.map(h => <th key={h} scope="col">{t(h)}</th>)}</tr></thead>
        <tbody>{entries.map(entry => {
          const at = new Date(entry.time);
          const label = entry.kind === "AI" || entry.kind === "IPC" ? entry.title : t(entry.title);
          const opened = selected === entry.id;
          const time = at.toLocaleTimeString(locale, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
          return <Fragment key={entry.id}><tr className="console-entry" data-status={entry.status}>
            <td><time title={at.toLocaleString(locale)} dateTime={at.toISOString()}>{time}</time></td>
            <td><span className="console-category" data-kind={entry.kind}>{categoryName(entry.kind)}</span></td>
            <td><span className="console-status">{t(entry.status)}</span></td>
            <td><div className="console-operation">{entry.hasDetail ? <button type="button" className="console-disclose" aria-expanded={opened} title={label}
              aria-controls={opened ? `${id}-detail` : undefined}
              onClick={event => {
                event.currentTarget.focus({ preventScroll: true });
                setFollowing(false);
                setSelected(opened ? undefined : entry.id);
              }}>
              {opened ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}<span>{label}</span>
            </button> : <span className="console-title" title={label}>{label}</span>}
              {entry.httpStatus !== null && <small>HTTP {entry.httpStatus}</small>}</div></td>
            <td>{entry.elapsedMs === null ? "—" : entry.elapsedMs + " ms"}</td>
          </tr>{opened && entry.hasDetail && <tr><td colSpan={5} id={`${id}-detail`} className="console-detail-cell"><EntryDetail key={entry.status} entry={entry}/></td></tr>}</Fragment>;
        })}</tbody>
      </table>
      {!snapshot && !readError && <Loading />}
      {snapshot && !entries.length && <div className="console-empty" data-state={!snapshot.enabled ? "idle" : !snapshot.entries.length ? "empty" : "filtered"} role="status">
        {!snapshot.enabled ? t("Enable Debug Mode from the Debug menu to record requests.")
          : !snapshot.entries.length ? t("No requests recorded yet.")
          : <>{t("No requests match these filters.")} <button onClick={resetFilters}>{t("Clear filters")}</button></>}
      </div>}
    </div>
    {entries.length > 0 && (expanded || !following) && <footer className="console-follow">
      {expanded ? <span role="status">{t("Auto-follow paused while details are open.")}</span>
        : <button onClick={() => { scroll.current?.focus(); setFollowing(true); }}><ArrowDown size={14}/>{t("Resume auto-follow")}</button>}
    </footer>}
  </main>;
}
