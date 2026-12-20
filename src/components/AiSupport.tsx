import { reviewClauses } from "../aiSqlReview";
import { matchingTerms, parseTerms } from "../aiTerms";
import { buildPreservedDraft, needsAiSettings, openAiSettings, type PreservedDraft } from "../aiAssistHelpers";
import { isImeKey, topLayer } from "../layers";
import { useFeedbackDialog } from "./FeedbackDialog";
import { invoke } from "../invoke";
import { currentQueryInsertion, standaloneDraft, type SqlDraft } from "../aiSqlInsertion";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cancellableBrowserRequest, errText, type Kind, type TableInfo } from "../api";
import type { EditorView } from "@codemirror/view";
import { selectedOrCurrentStatement } from "../sqlStatement";
import { aiPresets, validServiceUrl, type AiProfile } from "../aiProfile";
import { t, tf, tfPlural } from "../i18n";
import { updateSettings, useSettings } from "../settings";
import {
  AlertTriangle, Cable, Check, CircleCheck, Copy, Database, FileCode2, KeyRound, List, Network,
  RotateCw, Settings, SlidersHorizontal, Sparkles, Square, Table2,
} from "lucide-react";
import { PreferenceGroup, PreferenceRow } from "./PreferenceGroup";
import { AssistHeader, DatabaseChat, ReferencePicker } from "./DatabaseChat";

export function AiSettings() {
  const profile = useSettings().ai;
  const [url, setUrl] = useState(profile.baseUrl);
  const [key, setKey] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  const [credential, setCredential] = useState<{ scope: string; saved: boolean } | null>(null);
  const keyCheck = useRef(0);
  const { protocol, baseUrl } = profile;
  const keyScope = (endpoint: string) => JSON.stringify([protocol, endpoint.trim()]);
  const saved = credential?.scope === keyScope(url) ? credential.saved : undefined;
  useEffect(() => {
    const revision = ++keyCheck.current;
    if (!validServiceUrl(baseUrl)) return;
    const scope = JSON.stringify([protocol, baseUrl.trim()]);
    invoke<boolean>("has_ai_key", { profile: { protocol, baseUrl, model: "" } })
      .then(saved => { if (revision === keyCheck.current) setCredential({ scope, saved }); })
      .catch(() => { if (revision === keyCheck.current) setCredential(null); });
    return () => { ++keyCheck.current; };
  }, [protocol, baseUrl]);

  function change(next: AiProfile) {
    updateSettings({ ai: next });
    setStatus("");
  }
  function changeEndpoint() {
    setKey("");
    setModels([]);
    setStatus("");
  }
  async function configure(action: "save" | "clear" | "models" | "test") {
    if (!validServiceUrl(url)) { setStatus(t("Enter a valid service URL.")); return; }
    const current = { ...profile, baseUrl: url };
    change(current);
    setBusy(true);
    try {
      if (key || action === "clear") {
        await invoke("save_ai_key", { profile: current, key: action === "clear" ? "" : key });
        ++keyCheck.current;
        setCredential({ scope: keyScope(current.baseUrl), saved: action !== "clear" && !!key.trim() });
        setKey("");
      }
      if (action === "models") {
        const list = await invoke<string[]>("ai_models", { profile: current });
        setModels(list);
        setStatus(tfPlural(list.length, "{count} model available", "{count} models available", { count: list.length }));
      } else if (action === "test") {
        await invoke("test_ai_model", { profile: current });
        setStatus(t("Model responded"));
      } else setStatus(t("Saved"));
    } catch (error) { setStatus(errText(error)); }
    finally { setBusy(false); }
  }

  return <fieldset className="preference-ai" disabled={busy} aria-label={t("AI service")}>
    <PreferenceGroup title={t("Service connection")}>
      <PreferenceRow icon={Network} title={t("Provider")}><select aria-label={t("Provider")} value={profile.preset} onChange={e => {
        const preset = e.target.value;
        const next = { preset, ...aiPresets[preset] };
        changeEndpoint(); setUrl(next.baseUrl); change(next);
      }}>{Object.keys(aiPresets).map(p => <option key={p} value={p}>{p === "Custom" ? t("Custom") : p}</option>)}</select></PreferenceRow>
      {profile.preset === "Custom" && <PreferenceRow icon={SlidersHorizontal} title={t("Protocol")}>
        <select aria-label={t("Protocol")} value={profile.protocol} onChange={e => {
          changeEndpoint(); change({ ...profile, protocol: e.target.value as AiProfile["protocol"] });
        }}><option value="openai">OpenAI Chat Completions</option><option value="anthropic">Anthropic Messages</option><option value="ollama">Ollama</option></select>
      </PreferenceRow>}
      <PreferenceRow icon={Cable} title={t("Service URL")}><input aria-label={t("Service URL")} type="url" spellCheck={false} value={url}
        onChange={e => { changeEndpoint(); setUrl(e.target.value); }}
        onBlur={() => { if (validServiceUrl(url)) change({ ...profile, baseUrl: url }); else setStatus(t("Enter a valid service URL.")); }} /></PreferenceRow>
    </PreferenceGroup>
    <PreferenceGroup title={t("API key")}>
      <PreferenceRow icon={KeyRound} title={t("API key")} detail={t("Stored in Keychain")}>
        <input aria-label={t("API key")} type="password" autoComplete="new-password"
          placeholder={t(saved === true ? "Key saved · enter a replacement" : saved === false ? "No key saved · enter an API key" : "API key")}
          value={key} onChange={e => setKey(e.target.value)} />
      </PreferenceRow>
      <div className="preference-actions"><button type="button" disabled={saved === false} onClick={() => void configure("clear")}>{t("Clear saved key")}</button>
        <button type="button" disabled={!key.trim()} onClick={() => void configure("save")}>{t("Save key")}</button></div>
    </PreferenceGroup>
    <PreferenceGroup title={t("Model")}>
      <PreferenceRow icon={List} title={t("Model")}><input aria-label={t("Model")} list="ai-models" value={profile.model} onChange={e => change({ ...profile, model: e.target.value })}/>
        <datalist id="ai-models">{models.map(model => <option key={model} value={model} />)}</datalist></PreferenceRow>
      <div className="preference-actions"><button type="button" onClick={() => void configure("models")}>{t("Fetch models")}</button>
        <button type="button" disabled={!profile.model.trim()} onClick={() => void configure("test")}>{t("Test model")}</button></div>
    </PreferenceGroup>
    {status && <p className="preference-note" role="status">{status}</p>}
  </fieldset>;
}

type CheckedDraft = SqlDraft & { validation?: { context: string[]; readQuery: boolean } };
type DraftReceipt = CheckedDraft & { prompt: string };
type AssistReply = CheckedDraft | { issue: string; detail: string } | { answer: string };
type InsertDestination = "current" | "new";
type TargetSnapshot = ReturnType<typeof assistTarget>;

type DraftError =
  | {
      kind: "request";
      message: string;
      destination: InsertDestination;
      prompt: string;
      table: string;
      snapshot: TargetSnapshot | null;
      terms: string;
    }
  | { kind: "copy"; message: string; text: string; copyId: string }
  | { kind: "info"; message: string };

export type AssistStatus = "pending" | "ready";

export interface AssistProps {
  visible: boolean;
  onStatus: (status: AssistStatus) => void;
  open: boolean;
  referenceTable?: string;
  pinned: boolean;
  onPin: (pin: boolean) => void;
  connectionId: string;
  database: string;
  sessionId: string;
  schema: string;
  kind: Kind;
  tables: TableInfo[];
  focusRequest: number | null;
  onNewQuery: (sql: string, activate: boolean) => void;
  onClose: () => void;
  onOpenSettings?: () => void;
}

function assistTarget(editor: EditorView, kind: Kind) {
  const { doc, selection } = editor.state;
  const { from, to } = selection.main;
  if (from === to) return { doc, from, to, edit: null };
  const start = selectedOrCurrentStatement(doc, from, from, kind);
  const end = selectedOrCurrentStatement(doc, to - 1, to - 1, kind);
  return { doc, from, to, edit: {
    sql: doc.sliceString(from, to),
    before: typeof start === "object" && start.from < from && start.to > from ? doc.sliceString(start.from, from) : "",
    after: typeof end === "object" && end.from < to && end.to > to ? doc.sliceString(to, end.to) : "",
  } };
}

type PaneProps = AssistProps & { editor?: EditorView };

// Scope both conversations and SQL drafts to this tab and database.
export function SqlAssistant(props: PaneProps) {
  const scope = [props.connectionId, props.sessionId, props.database, props.schema];
  return <AssistantSession key={JSON.stringify(scope)} {...props} />;
}

function AssistantSession(props: PaneProps) {
  const { ai } = useSettings();
  const [prompt, setPrompt] = useState("");
  const [receipt, setReceipt] = useState<DraftReceipt>();
  const [conflictDraft, setConflictDraft] = useState<PreservedDraft | null>(null);
  const [visited, setVisited] = useState(false);
  const [chat, setChat] = useState(false);
  const [sqlTable, setSqlTable] = useState(props.referenceTable ?? "");
  useEffect(() => { if (props.open) setVisited(true); }, [props.open]);
  const chatScope = JSON.stringify([ai.protocol, ai.baseUrl, ai.model]);
  // Replacing the chat also cancels its old in-flight request.
  useLayoutEffect(() => {
    if (chat && props.open) props.onStatus("ready");
  }, [chatScope]);
  if (!props.open && !visited) return null;
  return <>
    {(props.open || props.pinned) && <AssistantForm {...props} visible={props.visible && !chat}
      prompt={prompt} onPromptChange={setPrompt} receipt={receipt} onReceipt={setReceipt}
      conflictDraft={conflictDraft} onConflictDraft={setConflictDraft}
      table={sqlTable} onTable={setSqlTable} onChat={() => setChat(true)} />}
    <DatabaseChat {...props} key={chatScope} visible={props.visible && chat} profile={ai}
      onSql={() => setChat(false)}
      onDraft={prompt.trim() ? undefined : (question, table) => {
        setSqlTable(table);
        setPrompt(question);
        setChat(false);
      }} />
  </>;
}

interface FormProps extends AssistProps {
  editor?: EditorView;
  prompt: string;
  onPromptChange: (value: string) => void;
  table: string;
  onTable: (table: string) => void;
  onChat: () => void;
  receipt?: DraftReceipt;
  onReceipt: (receipt: DraftReceipt) => void;
  conflictDraft: PreservedDraft | null;
  onConflictDraft: (next: PreservedDraft | null | ((current: PreservedDraft | null) => PreservedDraft | null)) => void;
}

function AssistantForm({ visible, onStatus, receipt, onReceipt, conflictDraft, onConflictDraft, pinned, onPin,
  connectionId, database, editor, sessionId, schema, kind, tables, referenceTable, focusRequest, prompt,
  onPromptChange, onNewQuery, onClose, onOpenSettings, table, onTable, onChat }: FormProps) {
  const { ai } = useSettings();
  const [target, setTarget] = useState(() => editor ? assistTarget(editor, kind) : null);
  const { ask } = useFeedbackDialog();
  const key = "dbdock.terms." + JSON.stringify([connectionId, database, schema]);
  const [savedTerms, setSavedTerms] = useState(() => localStorage.getItem(key) ?? "");
  const [terms, setTerms] = useState(savedTerms);
  const [review, setReview] = useState(false);
  useEffect(() => {
    if (!visible) return;
    // A different tab can save terms for this schema while this pane is hidden.
    const latest = localStorage.getItem(key) ?? "";
    setSavedTerms(latest);
    setTerms(previous => previous === savedTerms ? latest : previous);
  }, [key, visible]);
  const saveTerms = () => {
    const parsed = parseTerms(terms);
    if (!parsed) { setError({ kind: "info", message: t("Check the glossary format and remove duplicate terms.") }); return; }
    const missing = parsed.find(term => term.table !== referenceTable && !tables.some(item => item.name === term.table));
    if (missing) { setError({ kind: "info", message: t("Unknown table") + " · " + missing.table }); return; }
    try {
      if (terms.trim()) localStorage.setItem(key, terms); else localStorage.removeItem(key);
      setSavedTerms(terms);
      setError(null);
    } catch (e) { setError({ kind: "info", message: errText(e) }); }
  };
  const [generating, setGenerating] = useState<InsertDestination | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const drafting = generating !== null;
  const busy = drafting || reviewing;
  const [activePrompt, setActivePrompt] = useState("");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [error, setError] = useState<DraftError | null>(null);
  const [answer, setAnswer] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimer = useRef<number | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const latestPrompt = useRef(prompt);
  latestPrompt.current = prompt;
  const pending = useRef<{ cancel: () => void; background: boolean } | null>(null);
  const panel = useRef({ visible, pinned });
  const resumeReview = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    panel.current = { visible, pinned };
    if (!visible && pending.current) pending.current.background = true;
    if (visible) resumeReview.current?.();
  }, [visible, pinned]);
  useLayoutEffect(() => () => {
    pending.current?.cancel();
    pending.current = null;
    resumeReview.current?.();
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);
  useEffect(() => {
    if (!drafting) {
      setElapsedSeconds(0);
      return;
    }
    const startedAt = Date.now();
    const id = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);
    return () => window.clearInterval(id);
  }, [drafting]);

  const copyWithFeedback = (id: string, text: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedId(id);
      setError(current => current?.kind === "copy" ? null : current);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => {
        setCopiedId(current => current === id ? null : current);
      }, 2000);
    }).catch(e => {
      setError({ kind: "copy", message: errText(e), text, copyId: id });
    });
  };

  // Only an explicit invocation or a fresh prompt can retarget the selection.
  // Cycling tabs must leave an in-flight edit bound to its original snapshot.
  // Never clear a preserved conflict draft here; only calm its live alert role.
  const refreshTarget = () => {
    if (!editor || !target || pending.current) return target;
    const { doc, selection } = editor.state;
    if (!doc.eq(target.doc) || selection.main.from !== target.from || selection.main.to !== target.to) {
      const next = assistTarget(editor, kind);
      setTarget(next);
      setError(null);
      setAnswer("");
      onConflictDraft(current => current && !current.acknowledged ? { ...current, acknowledged: true } : current);
      return next;
    }
    return target;
  };
  useLayoutEffect(() => {
    if (!visible || focusRequest === null) return;
    refreshTarget();
    input.current?.focus();
  }, [editor, focusRequest, visible]);
  const ready = !busy && !!prompt.trim() && !!schema && !!ai.model.trim();
  const docChangedSince = (snapshot: TargetSnapshot | null) =>
    !!editor && !!snapshot && !editor.state.doc.eq(snapshot.doc);
  const snapshotMatchesEditor = (snapshot: TargetSnapshot | null) => {
    if (!editor) return snapshot === null;
    if (!snapshot) return false;
    const { doc, selection } = editor.state;
    return doc.eq(snapshot.doc) && selection.main.from === snapshot.from && selection.main.to === snapshot.to;
  };

  const stopGenerating = () => {
    if (!pending.current || !drafting) return;
    pending.current.cancel();
    pending.current = null;
    resumeReview.current?.();
    setGenerating(null);
    setReviewing(false);
    onStatus("ready");
    input.current?.focus();
  };

  async function generate(
    destination: InsertDestination,
    retryPayload?: { prompt: string; table: string; snapshot: TargetSnapshot | null; terms: string },
  ) {
    const requestPrompt = retryPayload ? retryPayload.prompt : prompt;
    const requestTable = retryPayload ? retryPayload.table : table;
    const activeTarget = retryPayload ? retryPayload.snapshot : target;
    const requestTerms = retryPayload ? retryPayload.terms : savedTerms;
    if (busy || pending.current || !requestPrompt.trim() || !schema || !ai.model.trim()) return;
    if (!retryPayload && terms !== savedTerms) {
      setError({ kind: "info", message: t("Save or revert your glossary edits first.") });
      return;
    }
    if (docChangedSince(activeTarget)) {
      setError({ kind: "info", message: t("The query changed. Reopen AI assist at the intended selection.") });
      return;
    }
    onStatus("pending");
    setGenerating(destination);
    setActivePrompt(requestPrompt);
    setError(null);
    setAnswer("");
    onConflictDraft(null);
    const task = cancellableBrowserRequest(id => invoke<AssistReply>("generate_sql_draft", {
      profile: ai,
      prompt: requestPrompt,
      terms: activeTarget?.edit ? [] : matchingTerms(requestTerms, requestPrompt),
      table: requestTable || null,
      edit: activeTarget?.edit ?? null,
      workspace: { sessionId, schema },
      requestId: id,
    }));
    const request = { ...task, background: false };
    pending.current = request;
    const isCurrent = () => pending.current === request && (!editor || editor.dom.isConnected);
    let closeAfterInsert = false;
    const setRequestFailure = (message: string) => {
      setError({
        kind: "request",
        message,
        destination,
        prompt: requestPrompt,
        table: requestTable,
        snapshot: activeTarget,
        terms: requestTerms,
      });
    };
    try {
      const result = await request.promise;
      if (!isCurrent()) return;
      if (!("sql" in result)) {
        if ("answer" in result) setAnswer(result.answer);
        else setRequestFailure([t(result.issue), result.detail].filter(Boolean).join("\n"));
        return;
      }
      const draft = { sql: editor?.state.toText(result.sql).toString() ?? result.sql, summary: t(result.summary) };
      const fullSql = (activeTarget?.edit?.before ?? "") + draft.sql + (activeTarget?.edit?.after ?? "");
      const formattedStandalone = standaloneDraft({ ...draft, sql: fullSql }, kind);
      const keepPreservedDraft = (title: string, reason: string) => {
        onConflictDraft(buildPreservedDraft({
          prompt: requestPrompt,
          sql: fullSql,
          standaloneSql: formattedStandalone,
          summary: draft.summary,
          validation: result.validation,
          title,
          reason,
        }));
      };
      if (docChangedSince(activeTarget)) {
        keepPreservedDraft(
          t("Draft kept after query changed"),
          t("The query changed while generating. Your SQL draft is preserved below."),
        );
        return;
      }
      if (review) {
        // Model response arrived: stop the drafting timer and enter explicit review phase.
        setGenerating(null);
        setReviewing(true);
        // The review dialog is shared by the whole window. Show it only on
        // the source tab, even if a different tab is now generating its own SQL.
        while (!panel.current.visible && pending.current === request) {
          await new Promise<void>(resolve => { resumeReview.current = resolve; });
          resumeReview.current = null;
        }
        if (!isCurrent()) return;
        if (docChangedSince(activeTarget)) {
          keepPreservedDraft(
            t("Draft kept after query changed"),
            t("The query changed while generating. Your SQL draft is preserved below."),
          );
          return;
        }
        const clauses = reviewClauses(fullSql, kind);
        const summary = clauses.length > 1 ? [draft.summary, "", ...clauses].join("\n") : draft.summary;
        if (!await ask(summary, { title: t("Review SQL"), target: schema, preview: fullSql, okLabel: t("Insert SQL") })) return;
        if (!isCurrent()) return;
        if (docChangedSince(activeTarget)) {
          keepPreservedDraft(
            t("Draft kept after query changed"),
            t("The query changed while generating. Your SQL draft is preserved below."),
          );
          return;
        }
      }
      const note: DraftReceipt = { prompt: requestPrompt, sql: fullSql.trim(), validation: result.validation, summary: draft.summary };
      const keepOpen = panel.current.pinned || request.background;
      if (destination === "new" || !editor || !activeTarget) {
        onReceipt(note);
        onNewQuery(formattedStandalone, panel.current.visible);
        closeAfterInsert = !keepOpen;
        return;
      }
      const insertion = currentQueryInsertion(activeTarget.doc, kind, activeTarget, draft);
      if (!insertion) {
        keepPreservedDraft(
          t("Draft kept for manual insertion"),
          t("Draft could not be inserted automatically. Copy it or open it in a new query."),
        );
        return;
      }
      editor.dispatch({
        changes: insertion.changes,
        selection: { anchor: insertion.cursor },
        scrollIntoView: true,
        userEvent: "input.ai",
      });
      onReceipt(note);
      if (keepOpen) {
        setTarget(assistTarget(editor, kind));
        // Only clear the input if the user has not replaced it with a newer unsent draft.
        if (panel.current.pinned && latestPrompt.current === requestPrompt) onPromptChange("");
      } else {
        closeAfterInsert = true;
        editor.focus();
      }
    } catch (e) {
      if (pending.current === request) setRequestFailure(errText(e));
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setGenerating(null);
        setReviewing(false);
        if (closeAfterInsert) onClose();
        else onStatus("ready");
      }
    }
  }

  const retryError = () => {
    if (!error) return;
    if (error.kind === "copy") {
      copyWithFeedback(error.copyId, error.text);
      return;
    }
    if (error.kind !== "request") return;
    if (!snapshotMatchesEditor(error.snapshot)) {
      if (editor) setTarget(assistTarget(editor, kind));
      setError({
        kind: "info",
        message: t("Selection or query changed. Review the updated target below and submit again."),
      });
      return;
    }
    void generate(error.destination, {
      prompt: error.prompt,
      table: error.table,
      snapshot: error.snapshot,
      terms: error.terms,
    });
  };

  // Hidden panes retain their state without rendering a duplicate table catalog.
  if (!visible) return null;
  const primary = editor ? "current" : "new";
  const insertLabel = !editor ? "Insert in new query" : target?.edit ? "Replace selection" : "Insert SQL";
  const unconfigured = !ai.model.trim();
  const blockingError = error && error.kind !== "copy";
  const canRetryError = error?.kind === "copy"
    || (error?.kind === "request" && !busy && !!schema && !!ai.model.trim());

  return <form className="sql-assist" aria-label={t("AI assist")} onSubmit={e => { e.preventDefault(); void generate(primary); }}
    onKeyDown={e => {
      if (isImeKey(e.nativeEvent) || topLayer()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) { onClose(); editor?.focus(); }
      }
      if (e.target === input.current && e.key === "Enter" && e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault(); e.stopPropagation(); if (!e.repeat) void generate(e.shiftKey ? "new" : primary);
      }
    }}>
    <AssistHeader chat={false} onSwitch={onChat} busy={busy} pinned={pinned} onPin={onPin}
      onClose={() => { onClose(); editor?.focus(); }} />
    <div className="assist-scope chat-scope"><Database size={14} aria-hidden="true" />
      <code title={schema}>{schema}</code>
      <span title={ai.model || t("AI model not configured")}>{ai.model || t("AI model not configured")}</span>
    </div>
    <div className="assist-thread">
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
      {!unconfigured && !receipt && !answer && !blockingError && !conflictDraft && !busy && <div className="assist-intro">
        <strong>{t("Draft with your schema")}</strong>
        <p>{t("Choose a reference table or let AI find one. Review the draft in the editor before running it.")}</p>
      </div>}
      {receipt && !busy && !answer && !blockingError && !conflictDraft && <div className="assist-receipt">
        <div className="assist-question">{receipt.prompt}</div>
        <div className="assist-receipt-head">
          <strong><Sparkles size={14} aria-hidden="true" />{t("Last draft")}</strong>
          {receipt.sql && <button type="button" className="link assist-copy-inline"
            onClick={() => copyWithFeedback("receipt", receipt.sql)}>
            {copiedId === "receipt" ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            {t(copiedId === "receipt" ? "Copied" : "Copy SQL")}
          </button>}
        </div>
        <p>{receipt.summary}</p>
        {receipt.sql && <code className="assist-sql-code">{receipt.sql}</code>}
        {!!receipt.validation?.context.length && <div className="assist-check">
          <Table2 size={14} aria-hidden="true" />
          <span>{t("Schema context")}</span>
          <div className="assist-pills">
            {receipt.validation.context.map(name => <code key={name} className="assist-table-pill">{name}</code>)}
          </div>
        </div>}
        {receipt.validation && <div className="assist-check">
          <CircleCheck size={14} aria-hidden="true" />
          <span>{t("SQL validated")}</span>
          {receipt.validation.readQuery && <span className="assist-badge">{t("Read query")}</span>}
        </div>}
      </div>}
      {busy && activePrompt && <div className="assist-question">{activePrompt}</div>}
      {answer && !busy && <div role="status" className="assist-answer">{answer}</div>}
      {conflictDraft && !busy && <div
        role={conflictDraft.acknowledged ? "region" : "alert"}
        aria-label={conflictDraft.acknowledged ? t("Preserved SQL draft") : undefined}
        className="assist-conflict"
      >
        <div className="assist-conflict-head">
          <AlertTriangle size={14} aria-hidden="true" />
          <strong>{conflictDraft.title}</strong>
        </div>
        <p className="assist-conflict-reason">{conflictDraft.reason}</p>
        {conflictDraft.summary && <p className="assist-conflict-summary">{conflictDraft.summary}</p>}
        <code className="assist-sql-code">{conflictDraft.standaloneSql}</code>
        {!!conflictDraft.validation?.context.length && <div className="assist-check">
          <Table2 size={14} aria-hidden="true" />
          <span>{t("Schema context")}</span>
          <div className="assist-pills">
            {conflictDraft.validation.context.map(name => <code key={name} className="assist-table-pill">{name}</code>)}
          </div>
        </div>}
        {conflictDraft.validation && <div className="assist-check">
          <CircleCheck size={14} aria-hidden="true" />
          <span>{t("SQL validated")}</span>
          {conflictDraft.validation.readQuery && <span className="assist-badge">{t("Read query")}</span>}
        </div>}
        <div className="assist-conflict-actions">
          <button type="button" className="primary" onClick={() => {
            onReceipt({
              prompt: conflictDraft.prompt,
              sql: conflictDraft.sql,
              summary: conflictDraft.summary,
              validation: conflictDraft.validation,
            });
            onNewQuery(conflictDraft.standaloneSql, true);
            onConflictDraft(null);
            if (!panel.current.pinned) onClose();
          }}>
            <FileCode2 size={14} aria-hidden="true" />{t("Open in new query")}
          </button>
          <button type="button" onClick={() => copyWithFeedback("conflict", conflictDraft.standaloneSql)}>
            {copiedId === "conflict" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            {t(copiedId === "conflict" ? "Copied" : "Copy SQL")}
          </button>
          <button type="button" className="link" onClick={() => onConflictDraft(null)}>{t("Dismiss")}</button>
        </div>
      </div>}
      {error && !busy && <div role="alert" className="assist-error">
        <div className="assist-error-text">{error.message}</div>
        <div className="assist-error-actions">
          {(error.kind === "copy" || error.kind === "request") && <button type="button" className="assist-retry" disabled={!canRetryError} onClick={retryError}>
            <RotateCw size={14} aria-hidden="true" />{t("Retry")}
          </button>}
          {error.kind === "request" && needsAiSettings(error.message, ai.model) && <button type="button" onClick={() => openAiSettings(onOpenSettings)}>
            <Settings size={14} aria-hidden="true" />{t("Open AI settings")}
          </button>}
          {error.kind !== "copy" && <button type="button" className="link" onClick={() =>
            copyWithFeedback("error", error.message.split(/[\r\n]+/).map(line => "-- " + line).join("\n"))}>
            {copiedId === "error" ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            {t(copiedId === "error" ? "Copied" : "Copy as SQL comment")}
          </button>}
        </div>
      </div>}
    </div>
    {drafting && <div className="assist-pending assist-pending-dock" role="status">
      <div className="assist-pending-info">
        <span className="loading-spinner" aria-hidden="true" />
        <span className="assist-pending-stage">{t("Drafting SQL…")}</span>
        <span className="assist-elapsed" aria-label={tf("Elapsed {seconds}s", { seconds: elapsedSeconds })}>{elapsedSeconds}s</span>
      </div>
      <button type="button" className="assist-stop" onClick={stopGenerating}>
        <Square size={12} aria-hidden="true" />{t("Stop")}
      </button>
    </div>}
    {reviewing && !drafting && <div className="assist-pending assist-pending-dock" role="status">
      <div className="assist-pending-info">
        <CircleCheck size={14} aria-hidden="true" />
        <span className="assist-pending-stage">{t("Reviewing SQL…")}</span>
      </div>
    </div>}
    <div className="assist-compose">
      <ReferencePicker table={table} onTable={onTable} tables={tables} busy={busy} />
      {target?.edit && <details><summary>{t("Selected SQL")}</summary><pre>{target?.edit.sql}</pre></details>}
      <textarea ref={input} rows={3} maxLength={16384} aria-label={t("Request")} readOnly={busy}
        placeholder={t(target?.edit ? "How should this SQL change?" : "What SQL would you like to insert?")}
        value={prompt} onFocus={refreshTarget} onChange={e => onPromptChange(e.target.value)} />
      <div className="assist-options">
        <details><summary>{t("Business glossary")}</summary>
          <small>{t("Stored locally for this database and schema. Matching terms are sent to your AI provider. Do not enter secrets.")}</small>
          <textarea aria-label={t("Business glossary")} rows={3} disabled={busy} value={terms}
            placeholder={t("Books = Book\nPaid = orders.status = paid")} onChange={e => setTerms(e.target.value)} />
          <button type="button" disabled={busy || savedTerms === terms} onClick={saveTerms}>{t("Save glossary")}</button>
          {terms !== savedTerms && <button type="button" disabled={busy} onClick={() => {setTerms(savedTerms); setError(null);}}>{t("Cancel")}</button>}
        </details>
        <label><input type="checkbox" checked={review} disabled={busy} onChange={e => setReview(e.target.checked)} />{t("Review SQL")}</label>
      </div>
      <div className="assist-actions">
        <div className="assist-destinations">
          {editor && <button type="button" aria-keyshortcuts="Meta+Shift+Enter" disabled={!ready} onClick={() => void generate("new")}>
            {t(generating === "new" ? "Generating…" : "Insert in new query")} <kbd>⇧⌘↵</kbd>
          </button>}
          <button type="submit" className="primary" aria-keyshortcuts="Meta+Enter" disabled={!ready}>
            {t(generating === primary ? "Generating…" : insertLabel)} <kbd>⌘↵</kbd>
          </button>
        </div>
      </div>
    </div>
  </form>;
}
