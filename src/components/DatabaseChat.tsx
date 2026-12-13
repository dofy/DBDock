import { useLayoutEffect, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { ArrowUp, Copy, Database, FileCode2, ListTree, Pin, Sparkles, Square, X } from "lucide-react";
import { cancellableBrowserRequest, errText } from "../api";
import type { AiProfile } from "../aiProfile";
import { invoke } from "../invoke";
import { t, tf } from "../i18n";
import type { AssistProps } from "./AiSupport";

type HeadingProps = Pick<AssistProps, "pinned" | "onPin" | "onClose"> & {
  chat: boolean;
  busy: boolean;
  onSwitch: () => void;
};

export function AssistHeader({ chat, busy, pinned, onPin, onClose, onSwitch }: HeadingProps) {
  return <div className="panel-heading">
    <Sparkles size={16} aria-hidden="true" />
    <div className="assist-modes" role="group" aria-label={t("AI assist")}>
      <button type="button" aria-pressed={!chat} disabled={busy} onClick={!chat ? undefined : onSwitch}>{t("SQL draft")}</button>
      <button type="button" aria-pressed={chat} disabled={busy} onClick={chat ? undefined : onSwitch}>{t("Chat")}</button>
    </div>
    <button type="button" className="link assist-pin" aria-pressed={pinned} aria-label={t("Pin AI assist across tabs")}
      title={t("Pin AI assist across tabs")} onClick={() => onPin(!pinned)}><Pin size={16} fill={pinned ? "currentColor" : "none"} /></button>
    <button type="button" className="link" aria-label={t("Close")} onClick={onClose}><X size={14}/></button>
  </div>;
}

type ReferenceProps = Pick<AssistProps, "tables"> & { table: string; onTable: (name: string) => void };

export function ReferencePicker({ tables, table, onTable, busy, chat }: ReferenceProps & { busy: boolean; chat?: boolean }) {
  return <label className="assist-schema" title={t(chat ? "Changing the reference starts a new chat." :
    "AI can choose relevant tables automatically, or use the column names and types of one table or view you select.")}>
    <span>{t("Reference schema")}</span>
    <select value={table} disabled={busy} onChange={e => onTable(e.target.value)}>
      <option value="">{t("Auto-select")}</option>
      {table && !tables.some(item => item.name === table) && <option value={table}>{table}</option>}
      {tables.map(item => <option key={item.name}>{item.name}</option>)}
    </select>
  </label>;
}

interface Source {
  table: string;
  columns: { column: string; type: string; key: string }[];
  foreignKeys: { referencedTable: string; columns: { column: string; referencedColumn: string }[] }[];
  indexes: { name?: string; index?: string }[];
}

interface Reply {
  answer: string | null;
  tableCount: number;
  viewCount: number;
  sources: Source[];
}

interface Exchange extends Reply {
  answer: string;
  id: number;
  question: string;
}

type ChatProps = AssistProps & {
  editor?: EditorView;
  profile: AiProfile;
  onSql: () => void;
  onDraft?: (question: string, reference: string) => void;
};

function Evidence({ reply, reference }: { reply: Reply; reference: string }) {
  const scope = reference || tf("{tables} tables, {views} views", { tables: reply.tableCount, views: reply.viewCount });
  if (!reply.sources.length) return <div className="chat-catalog"><ListTree size={14} />{scope}</div>;
  return <details className="chat-evidence">
    <summary>{t("Schema context")} · {reply.sources.map(s => s.table).join(", ")}</summary>
    <div className="chat-catalog"><ListTree size={14} />{scope}</div>
    {reply.sources.map(source => <div className="chat-source" key={source.table}>
      <strong>{source.table}</strong>
      {source.columns.map(c => <div key={c.column}><code>{c.column}</code><span>{c.type} {c.key === "PRI" && "PK"}</span></div>)}
      {source.foreignKeys.flatMap((key, i) => key.columns.map(c =>
        <code key={i + ":" + c.column}>{c.column} → {key.referencedTable}.{c.referencedColumn}</code>))}
      {!!source.indexes.length && <small>{t("Indexes")} · {[...new Set(source.indexes.map(i => i.name ?? i.index))].join(", ")}</small>}
    </div>)}
  </details>;
}

// Treat model responses as text. Only give inline identifiers a visual accent.
function Answer({ text }: { text: string }) {
  return <div className="assist-answer">{text.split(/(`[^`\n]+`)/g).map((part, i) =>
    i % 2 ? <code key={i}>{part.slice(1, -1)}</code> : part)}</div>;
}

export function DatabaseChat({ open, visible, focusRequest, schema, referenceTable, tables, profile,
  pinned, onPin, onSql, onDraft, onClose, onStatus, editor, sessionId }: ChatProps) {
  const [table, setTable] = useState(referenceTable ?? "");
  const [turns, setTurns] = useState<Exchange[]>([]);
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ cancel: () => void } | null>(null);
  const nextId = useRef(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const thread = useRef<HTMLDivElement>(null);

  const cancel = () => {
    pending.current?.cancel();
    pending.current = null;
  };
  useLayoutEffect(() => cancel, []);
  useLayoutEffect(() => {
    if (!open) {
      cancel();
      setBusy(false);
    }
  }, [open]);
  useLayoutEffect(() => {
    if (visible && focusRequest !== null) input.current?.focus();
  }, [visible, focusRequest]);
  useLayoutEffect(() => {
    const log = thread.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [visible, turns, busy, error]);

  if (!visible) return null;
  const ready = !!schema && !!profile.model.trim() && !!question.trim() && !busy;
  const close = () => { onClose(); editor?.focus(); };
  async function send() {
    if (!ready || pending.current) return;
    const text = question.trim();
    const history = turns.slice(-6).map(({ question, answer }) => ({ question, answer }));
    const request = cancellableBrowserRequest(requestId => invoke<Reply>("ask_database", {
      requestId, profile, workspace: { sessionId, schema }, table: table || null, question: text, history,
    }));
    pending.current = request;
    setBusy(true);
    setError("");
    onStatus("pending");
    try {
      const reply = await request.promise;
      if (pending.current !== request) return;
      const answer = reply.answer ?? t("This question needs a query. Chat only reads the schema. Use SQL draft to review the query before running it.");
      const exchange = { ...reply, answer, question: text, id: nextId.current++ };
      setTurns(previous => [...previous.slice(-23), exchange]);
      setQuestion("");
    } catch (e) {
      if (pending.current === request) setError(typeof e === "string" && t(e) !== e ? t(e) : errText(e));
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setBusy(false);
        onStatus("ready");
      }
    }
  }

  return <form className="sql-assist database-chat" aria-label={t("Chat")}
    onSubmit={e => { e.preventDefault(); void send(); }}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
      if (e.target === input.current && e.key === "Enter" && e.metaKey && !e.shiftKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault(); e.stopPropagation(); if (!e.repeat) void send();
      }
    }}>
    <AssistHeader chat onSwitch={onSql} busy={busy} pinned={pinned} onPin={onPin} onClose={close} />
    <div className="assist-scope chat-scope"><Database size={14} />
      <code title={schema}>{schema}</code><span title={profile.model}>{profile.model}</span>
      {(!!turns.length || !!error) && <button type="button" className="link" disabled={busy} onClick={() => {
        setTurns([]); setError(""); setQuestion(""); input.current?.focus();
      }}>{t("Clear chat")}</button>}
    </div>
    <div ref={thread} className="assist-thread" role="log" aria-label={t("Chat")}>
      {!turns.length && !busy && !error && <div className="assist-intro">
        <strong>{t("Explore this database")}</strong>
        <p>{t("Questions, recent replies and schema details go to your AI provider. No data rows or editor text are sent.")}</p>
        {(table ? ["What fields does this table have?", "What are its keys and indexes?"] :
          ["What tables and views are here?", "How are the main tables related?"]).map(label =>
          <button key={label} type="button" className="link chat-suggestion" onClick={() => {
            setQuestion(t(label)); input.current?.focus();
          }}>{t(label)}</button>)}
      </div>}
      {turns.map(turn => <article key={turn.id}>
        <div className="assist-question">{turn.question}</div>
        <Answer text={turn.answer} />
        <Evidence reply={turn} reference={table} />
        <div className="chat-tools">
          <button type="button" className="link" onClick={() => void navigator.clipboard.writeText(turn.answer).catch(e => setError(errText(e)))}>
            <Copy size={13}/>{t("Copy")}
          </button>
          {onDraft && <button type="button" className="link" disabled={busy} onClick={() =>
            onDraft(turn.question, table || (turn.sources.length === 1 ? turn.sources[0].table : ""))}>
            <FileCode2 size={13}/>{t("Use question in SQL draft")}
          </button>}
        </div>
      </article>)}
      {busy && <><div className="assist-question">{question}</div><div className="assist-pending" role="status">{t("Generating…")}</div></>}
      {error && <div className="assist-error" role="alert">{error}</div>}
      {!profile.model.trim() && <small>{t("Choose a model in Settings → AI service.")}</small>}
    </div>
    <div className="assist-compose">
      <ReferencePicker chat table={table} tables={tables} busy={busy} onTable={name => {
        setTable(name); setTurns([]); setError("");
      }} />
      <textarea ref={input} rows={2} maxLength={16384} aria-label={t("Question")} readOnly={busy}
        placeholder={t(turns.length ? "Ask a follow-up…" : "Ask about this database…")}
        value={busy ? "" : question} onChange={e => setQuestion(e.target.value)} />
      <div className="chat-actions">
        <small>{t("Schema only")}</small>
        {busy ? <button type="button" onClick={() => {
          cancel(); setBusy(false); onStatus("ready"); input.current?.focus();
        }}><Square size={13}/>{t("Stop")}</button> :
          <button className="primary" type="submit" disabled={!ready} aria-keyshortcuts="Meta+Enter">
            <ArrowUp size={15}/>{t("Send")} <kbd>⌘↵</kbd>
          </button>}
      </div>
    </div>
  </form>;
}
