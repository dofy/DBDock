import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import {
  ArrowDown, ArrowUp, Check, Copy, Database, FileCode2, ListTree, Pin, RotateCw, Settings, Sparkles, Square, X,
} from "lucide-react";
import {
  isNearBottom, isSqlFenceLanguage, needsAiSettings, openAiSettings, parseAnswerBlocks, parseInlineCode,
} from "../aiAssistHelpers";
import { cancellableBrowserRequest, errText } from "../api";
import type { AiProfile } from "../aiProfile";
import { invoke } from "../invoke";
import { t, tf } from "../i18n";
import { isImeKey, topLayer } from "../layers";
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
      title={t("Pin AI assist across tabs")} onClick={() => onPin(!pinned)}><Pin size={14} fill={pinned ? "currentColor" : "none"} /></button>
    <button type="button" className="link" aria-label={t("Close")} onClick={onClose}><X size={14} /></button>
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

type ChatError =
  | { kind: "request"; message: string; question: string; table: string }
  | { kind: "copy"; message: string; text: string; copyKey: string };

type ChatProps = AssistProps & {
  editor?: EditorView;
  profile: AiProfile;
  onSql: () => void;
  onDraft?: (question: string, reference: string) => void;
};

function Evidence({
  reply,
  reference,
  open,
  onToggle,
}: {
  reply: Reply;
  reference: string;
  open: boolean;
  onToggle: (open: boolean) => void;
}) {
  const scopeKey = reply.tableCount === 1
    ? (reply.viewCount === 1 ? "{tables} table, {views} view" : "{tables} table, {views} views")
    : (reply.viewCount === 1 ? "{tables} tables, {views} view" : "{tables} tables, {views} views");
  const scope = reference || tf(scopeKey, { tables: reply.tableCount, views: reply.viewCount });
  if (!reply.sources.length) return <div className="chat-catalog"><ListTree size={14} aria-hidden="true" />{scope}</div>;
  return <details className="chat-evidence" open={open} onToggle={e => onToggle(e.currentTarget.open)}>
    <summary>{t("Schema context")} · {reply.sources.map(s => s.table).join(", ")}</summary>
    <div className="chat-catalog"><ListTree size={14} aria-hidden="true" />{scope}</div>
    {reply.sources.map(source => <div className="chat-source" key={source.table}>
      <strong>{source.table}</strong>
      {source.columns.map(c => <div key={c.column}>
        <code>{c.column}</code>
        <span>
          {c.type}
          {c.key === "PRI" && <> <abbr className="chat-pk-badge" title={t("Primary key")} aria-label={t("Primary key")}>PK</abbr></>}
        </span>
      </div>)}
      {source.foreignKeys.flatMap((key, i) => key.columns.map(c =>
        <code key={i + ":" + c.column}>{c.column} → {key.referencedTable}.{c.referencedColumn}</code>))}
      {!!source.indexes.length && <small>{t("Indexes")} · {[...new Set(source.indexes.map(i => i.name ?? i.index))].join(", ")}</small>}
    </div>)}
  </details>;
}

function InlineText({ text }: { text: string }) {
  return <>{parseInlineCode(text).map((seg, i) =>
    seg.kind === "code" ? <code key={i}>{seg.value}</code> : seg.value)}</>;
}

function CodeBlock({
  copyKey,
  copied,
  lang,
  code,
  onNewQuery,
  onCopy,
}: {
  copyKey: string;
  copied: boolean;
  lang: string;
  code: string;
  onNewQuery: (sql: string, activate: boolean) => void;
  onCopy: (key: string, text: string) => void;
}) {
  const sqlLike = isSqlFenceLanguage(lang, code);
  const label = lang.trim() ? lang.trim().toUpperCase() : t("Code");

  return <div className="chat-code-block">
    <div className="chat-code-head">
      <span className="chat-code-lang">{label}</span>
      <div className="chat-code-actions">
        <button type="button" className="link chat-code-copy" onClick={() => onCopy(copyKey, code)}>
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          {t(copied ? "Copied" : "Copy code")}
        </button>
        {sqlLike && <button type="button" className="link chat-code-open" onClick={() => onNewQuery(code, true)}>
          <FileCode2 size={12} aria-hidden="true" />{t("Open in new query")}
        </button>}
      </div>
    </div>
    <pre className="chat-code-body"><code>{code}</code></pre>
  </div>;
}

// Safely parse responses into pure React nodes: fenced code blocks, lists, and inline code.
function Answer({
  turnId,
  text,
  copiedKey,
  onNewQuery,
  onCopy,
}: {
  turnId: number;
  text: string;
  copiedKey: string | null;
  onNewQuery: (sql: string, activate: boolean) => void;
  onCopy: (key: string, text: string) => void;
}) {
  const blocks = parseAnswerBlocks(text);
  if (blocks.length === 1 && blocks[0].kind === "paragraph") {
    return <div className="assist-answer"><InlineText text={blocks[0].text} /></div>;
  }
  return <div className="assist-answer assist-answer-rich">
    {blocks.map((block, index) => {
      if (block.kind === "code") {
        const key = `code:${turnId}:${index}`;
        return <CodeBlock
          key={index}
          copyKey={key}
          copied={copiedKey === key}
          lang={block.lang}
          code={block.code}
          onNewQuery={onNewQuery}
          onCopy={onCopy}
        />;
      }
      if (block.kind === "list") {
        if (block.ordered) {
          return <ol
            key={index}
            className="chat-list"
            start={block.start !== undefined && block.start !== 1 ? block.start : undefined}
          >
            {block.items.map((item, itemIndex) => <li key={itemIndex}><InlineText text={item} /></li>)}
          </ol>;
        }
        return <ul key={index} className="chat-list">
          {block.items.map((item, itemIndex) => <li key={itemIndex}><InlineText text={item} /></li>)}
        </ul>;
      }
      return <p key={index} className="chat-paragraph"><InlineText text={block.text} /></p>;
    })}
  </div>;
}

export function DatabaseChat({ open, visible, focusRequest, schema, referenceTable, tables, profile,
  pinned, onPin, onSql, onDraft, onNewQuery, onClose, onOpenSettings, onStatus, editor, sessionId }: ChatProps) {
  const [table, setTable] = useState(referenceTable ?? "");
  const [pendingTable, setPendingTable] = useState<string | null>(null);
  const [turns, setTurns] = useState<Exchange[]>([]);
  const [expandedEvidence, setExpandedEvidence] = useState<Record<number, true>>({});
  const [question, setQuestion] = useState("");
  const [activeQuestion, setActiveQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [error, setError] = useState<ChatError | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);

  const pending = useRef<{ cancel: () => void } | null>(null);
  const nextId = useRef(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const latestQuestion = useRef(question);
  latestQuestion.current = question;
  const thread = useRef<HTMLDivElement>(null);
  const copyTimer = useRef<number | null>(null);
  const pinnedToBottom = useRef(true);
  const scrollAnchor = useRef<{ turnId: number; offset: number } | null>(null);
  const fallbackScrollTop = useRef(0);
  const lastSeenTurnId = useRef(-1);
  const latestTurnId = turns.length ? turns[turns.length - 1].id : -1;

  const cancel = () => {
    pending.current?.cancel();
    pending.current = null;
  };
  useLayoutEffect(() => () => {
    cancel();
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);
  useLayoutEffect(() => {
    if (!open) {
      cancel();
      setBusy(false);
    }
  }, [open]);
  useLayoutEffect(() => {
    if (visible && focusRequest !== null) input.current?.focus();
  }, [visible, focusRequest]);
  useEffect(() => {
    if (!busy) {
      setElapsedSeconds(0);
      return;
    }
    const startedAt = Date.now();
    const id = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);
    return () => window.clearInterval(id);
  }, [busy]);

  useLayoutEffect(() => {
    const kept = new Set(turns.map(item => item.id));
    setExpandedEvidence(current => {
      const entries = Object.entries(current).filter(([id]) => kept.has(Number(id)));
      return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
    });
  }, [turns]);

  const captureScrollAnchor = (log: HTMLDivElement) => {
    fallbackScrollTop.current = log.scrollTop;
    const articles = log.querySelectorAll<HTMLElement>("article[data-turn-id]");
    for (const article of articles) {
      if (article.offsetTop + article.offsetHeight > log.scrollTop) {
        const turnId = Number(article.dataset.turnId);
        if (!Number.isNaN(turnId)) {
          scrollAnchor.current = { turnId, offset: log.scrollTop - article.offsetTop };
          return;
        }
      }
    }
    scrollAnchor.current = null;
  };

  // Restore reading position by stable turn ID across mode/tab switches and 24-turn truncation.
  // Only auto-scroll when pinned at bottom; unread tracks delivered assistant replies strictly.
  useLayoutEffect(() => {
    const log = thread.current;
    const unread = latestTurnId > lastSeenTurnId.current;
    if (!visible || !log) {
      setHasUnreadBelow(!pinnedToBottom.current && unread);
      if (!pinnedToBottom.current && unread) setShowScrollDown(true);
      return;
    }
    if (pinnedToBottom.current) {
      log.scrollTop = log.scrollHeight;
      lastSeenTurnId.current = latestTurnId;
      scrollAnchor.current = null;
      fallbackScrollTop.current = 0;
      setShowScrollDown(false);
      setHasUnreadBelow(false);
      return;
    }
    const anchor = scrollAnchor.current;
    if (anchor) {
      const target = log.querySelector<HTMLElement>(`article[data-turn-id="${anchor.turnId}"]`);
      if (target) {
        log.scrollTop = Math.max(0, target.offsetTop + anchor.offset);
      } else {
        log.scrollTop = 0;
        captureScrollAnchor(log);
      }
    } else {
      log.scrollTop = fallbackScrollTop.current;
    }
    if (isNearBottom(log)) {
      pinnedToBottom.current = true;
      lastSeenTurnId.current = latestTurnId;
      scrollAnchor.current = null;
      setShowScrollDown(false);
      setHasUnreadBelow(false);
    } else {
      setShowScrollDown(true);
      setHasUnreadBelow(unread);
    }
  }, [visible, turns, busy, error, latestTurnId]);

  const handleThreadScroll = () => {
    const log = thread.current;
    if (!log) return;
    const near = isNearBottom(log);
    pinnedToBottom.current = near;
    if (near) {
      scrollAnchor.current = null;
      fallbackScrollTop.current = 0;
      lastSeenTurnId.current = latestTurnId;
      setShowScrollDown(false);
      setHasUnreadBelow(false);
    } else {
      captureScrollAnchor(log);
      setShowScrollDown(true);
    }
  };

  const resetScrollState = () => {
    pinnedToBottom.current = true;
    scrollAnchor.current = null;
    fallbackScrollTop.current = 0;
    lastSeenTurnId.current = -1;
    setShowScrollDown(false);
    setHasUnreadBelow(false);
  };

  const scrollToBottom = () => {
    const log = thread.current;
    pinnedToBottom.current = true;
    scrollAnchor.current = null;
    fallbackScrollTop.current = 0;
    lastSeenTurnId.current = latestTurnId;
    setShowScrollDown(false);
    setHasUnreadBelow(false);
    if (log) log.scrollTop = log.scrollHeight;
  };

  const handleReferenceChange = (next: string) => {
    if (next === table) {
      setPendingTable(null);
      return;
    }
    if (!turns.length) {
      setTable(next);
      setError(null);
      setPendingTable(null);
      return;
    }
    setPendingTable(next);
  };

  const confirmReferenceChange = () => {
    if (pendingTable === null) return;
    setTable(pendingTable);
    setTurns([]);
    setExpandedEvidence({});
    setError(null);
    setPendingTable(null);
    resetScrollState();
    input.current?.focus();
  };

  const cancelReferenceChange = () => {
    setPendingTable(null);
    input.current?.focus();
  };

  const copyWithFeedback = (key: string, text: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedKey(key);
      setError(current => current?.kind === "copy" ? null : current);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => {
        setCopiedKey(current => current === key ? null : current);
      }, 2000);
    }).catch(e => {
      setError({ kind: "copy", message: errText(e), text, copyKey: key });
    });
  };

  if (!visible) return null;
  const unconfigured = !profile.model.trim();
  const ready = !!schema && !unconfigured && !!question.trim() && !busy;
  const close = () => { onClose(); editor?.focus(); };
  async function send(retryQuestion?: string) {
    const text = (retryQuestion ?? question).trim();
    if (!schema || unconfigured || !text || busy || pending.current) return;
    const history = turns.slice(-6).map(({ question, answer }) => ({ question, answer }));
    const requestTable = table;
    const request = cancellableBrowserRequest(requestId => invoke<Reply>("ask_database", {
      requestId, profile, workspace: { sessionId, schema }, table: requestTable || null, question: text, history,
    }));
    pending.current = request;
    setActiveQuestion(text);
    setPendingTable(null);
    setBusy(true);
    setError(null);
    onStatus("pending");
    try {
      const reply = await request.promise;
      if (pending.current !== request) return;
      const answer = reply.answer ?? t("This question needs a query. Chat only reads the schema. Use SQL draft to review the query before running it.");
      const exchange = { ...reply, answer, question: text, id: nextId.current++ };
      setTurns(previous => [...previous.slice(-23), exchange]);
      if (retryQuestion === undefined || latestQuestion.current.trim() === text) setQuestion("");
    } catch (e) {
      if (pending.current === request) {
        setError({
          kind: "request",
          message: typeof e === "string" && t(e) !== e ? t(e) : errText(e),
          question: text,
          table: requestTable,
        });
      }
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setBusy(false);
        onStatus("ready");
      }
    }
  }

  const retryError = () => {
    if (!error) return;
    if (error.kind === "copy") {
      copyWithFeedback(error.copyKey, error.text);
      return;
    }
    void send(error.question);
  };

  const canRetryError = error?.kind === "copy"
    || (error?.kind === "request" && !busy && !!schema && !unconfigured && error.table === table);

  return <form className="sql-assist database-chat" aria-label={t("Chat")}
    onSubmit={e => { e.preventDefault(); void send(); }}
    onKeyDown={e => {
      if (isImeKey(e.nativeEvent) || topLayer()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        if (pendingTable !== null) {
          cancelReferenceChange();
        } else {
          close();
        }
        return;
      }
      if (e.target === input.current && e.key === "Enter" && e.metaKey && !e.shiftKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault(); e.stopPropagation(); if (!e.repeat) void send();
      }
    }}>
    <AssistHeader chat onSwitch={onSql} busy={busy} pinned={pinned} onPin={onPin} onClose={close} />
    <div className="assist-scope chat-scope"><Database size={14} aria-hidden="true" />
      <code title={schema}>{schema}</code>
      <span title={profile.model || t("AI model not configured")}>{profile.model || t("AI model not configured")}</span>
      {(!!turns.length || !!error) && <button type="button" className="link" disabled={busy} onClick={() => {
        setTurns([]); setExpandedEvidence({}); setError(null); setQuestion(""); setPendingTable(null);
        resetScrollState();
        input.current?.focus();
      }}>{t("Clear chat")}</button>}
    </div>
    <div className="chat-thread-wrap">
      <div
        ref={thread}
        className={`assist-thread${showScrollDown ? " chat-thread-has-pill" : ""}`}
        role="log"
        aria-label={t("Chat")}
        onScroll={handleThreadScroll}
      >
        {unconfigured && <div className="assist-unconfigured">
          <div className="assist-unconfigured-head">
            <Settings size={16} aria-hidden="true" />
            <strong>{t("AI model not configured")}</strong>
          </div>
          <p>{t("Choose a model in Settings → AI service.")}</p>
          <button type="button" onClick={() => openAiSettings(onOpenSettings)}>
            <Settings size={14} aria-hidden="true" />{t("Open AI settings")}
          </button>
        </div>}
        {!unconfigured && !turns.length && !busy && !error && <div className="assist-intro">
          <strong>{t("Explore this database")}</strong>
          <p>{t("Questions, recent replies and schema details go to your AI provider. No data rows or editor text are sent.")}</p>
          {(table ? ["What fields does this table have?", "What are its keys and indexes?"] :
            ["What tables and views are here?", "How are the main tables related?"]).map(label =>
            <button key={label} type="button" className="link chat-suggestion" onClick={() => {
              setQuestion(t(label)); input.current?.focus();
            }}>{t(label)}</button>)}
        </div>}
        {turns.map(turn => <article key={turn.id} data-turn-id={turn.id}>
          <div className="assist-question">{turn.question}</div>
          <Answer
            turnId={turn.id}
            text={turn.answer}
            copiedKey={copiedKey}
            onNewQuery={onNewQuery}
            onCopy={copyWithFeedback}
          />
          <Evidence
            reply={turn}
            reference={table}
            open={!!expandedEvidence[turn.id]}
            onToggle={isOpen => setExpandedEvidence(current => {
              if (isOpen) return current[turn.id] ? current : { ...current, [turn.id]: true };
              if (!current[turn.id]) return current;
              const next = { ...current };
              delete next[turn.id];
              return next;
            })}
          />
          <div className="chat-tools">
            <button type="button" className="link" onClick={() => copyWithFeedback(`turn:${turn.id}`, turn.answer)}>
              {copiedKey === `turn:${turn.id}` ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              {t(copiedKey === `turn:${turn.id}` ? "Copied" : "Copy")}
            </button>
            {onDraft && <button type="button" className="link" disabled={busy} onClick={() =>
              onDraft(turn.question, table || (turn.sources.length === 1 ? turn.sources[0].table : ""))}>
              <FileCode2 size={14} aria-hidden="true" />{t("Use question in SQL draft")}
            </button>}
          </div>
        </article>)}
        {busy && <>
          <div className="assist-question">{activeQuestion || question}</div>
          <div className="assist-pending" role="status">
            <div className="assist-pending-info">
              <span className="loading-spinner" aria-hidden="true" />
              <span className="assist-pending-stage">{t("Generating…")}</span>
              <span className="assist-elapsed" aria-label={tf("Elapsed {seconds}s", { seconds: elapsedSeconds })}>{elapsedSeconds}s</span>
            </div>
          </div>
        </>}
        {error && <div className="assist-error" role="alert">
          <div className="assist-error-text">{error.message}</div>
          <div className="assist-error-actions">
            <button type="button" className="assist-retry" disabled={!canRetryError} onClick={retryError}>
              <RotateCw size={14} aria-hidden="true" />{t("Retry")}
            </button>
            {error.kind === "request" && needsAiSettings(error.message, profile.model) && <button type="button" onClick={() => openAiSettings(onOpenSettings)}>
              <Settings size={14} aria-hidden="true" />{t("Open AI settings")}
            </button>}
          </div>
        </div>}
      </div>
      {showScrollDown && <button type="button" className="chat-scroll-bottom" onClick={scrollToBottom}>
        <ArrowDown size={14} aria-hidden="true" />
        {t(hasUnreadBelow ? "New reply · Back to bottom" : "Back to bottom")}
      </button>}
    </div>
    <div className="assist-compose">
      <ReferencePicker chat table={table} tables={tables} busy={busy} onTable={handleReferenceChange} />
      {pendingTable !== null && <div className="chat-ref-confirm" role="group" aria-label={t("Confirm reference change")}>
        <div className="chat-ref-confirm-copy">
          <strong>{tf("Switch reference to {target} and start a new chat?", { target: pendingTable || t("Auto-select") })}</strong>
          <p>{t("Current conversation history will be cleared.")}</p>
        </div>
        <div className="chat-ref-confirm-actions">
          <button type="button" className="primary" onClick={confirmReferenceChange}>{t("Start new chat")}</button>
          <button type="button" onClick={cancelReferenceChange}>{t("Cancel")}</button>
        </div>
      </div>}
      <textarea ref={input} rows={2} maxLength={16384} aria-label={t("Question")} readOnly={busy}
        placeholder={t(turns.length ? "Ask a follow-up…" : "Ask about this database…")}
        value={busy ? "" : question} onChange={e => setQuestion(e.target.value)} />
      <div className="chat-actions">
        <small>{t("Schema only")}</small>
        {busy ? <button type="button" onClick={() => {
          cancel(); setBusy(false); onStatus("ready"); input.current?.focus();
        }}><Square size={14} aria-hidden="true" />{t("Stop")}</button> :
          <button className="primary" type="submit" disabled={!ready} aria-keyshortcuts="Meta+Enter">
            <ArrowUp size={14} aria-hidden="true" />{t("Send")} <kbd>⌘↵</kbd>
          </button>}
      </div>
    </div>
  </form>;
}
