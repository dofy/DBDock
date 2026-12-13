import { reviewClauses } from "../aiSqlReview";
import { matchingTerms, parseTerms } from "../aiTerms";
import { useFeedbackDialog } from "./FeedbackDialog";
import { invoke } from "../invoke";
import { currentQueryInsertion, standaloneDraft, type SqlDraft } from "../aiSqlInsertion";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cancellableBrowserRequest, errText, type Kind, type TableInfo } from "../api";
import type { EditorView } from "@codemirror/view";
import { selectedOrCurrentStatement } from "../sqlStatement";
import { aiPresets, validServiceUrl, type AiProfile } from "../aiProfile";
import { t, tf } from "../i18n";
import { updateSettings, useSettings } from "../settings";
import { Cable, CircleCheck, Database, KeyRound, List, Network, Pin, SlidersHorizontal, Sparkles, Table2, X } from "lucide-react";
import { PreferenceGroup, PreferenceRow } from "./PreferenceGroup";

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
        setStatus(tf("{count} models available", { count: list.length }));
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
export type DraftReceipt = Omit<CheckedDraft, "sql"> & { schema: string; prompt: string };
type AssistReply = CheckedDraft | { issue: string; detail: string } | { answer: string };
type InsertDestination = "current" | "new";

interface AssistProps {
  receipt?: DraftReceipt;
  onReceipt: (receipt: DraftReceipt) => void;
  pinned: boolean;
  onPin: (pin: boolean) => void;
  connectionId: string;
  database: string;
  editor: EditorView;
  sessionId: string;
  schema: string;
  kind: Kind;
  tables: TableInfo[];
  focusRequest: number;
  prompt: string;
  onPromptChange: (value: string) => void;
  onNewQuery: (sql: string) => void;
  onClose: () => void;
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

export function SqlAssistant({ receipt, onReceipt, pinned, onPin, connectionId, database, editor, sessionId, schema, kind, tables, focusRequest, prompt, onPromptChange, onNewQuery, onClose }: AssistProps) {
  const { ai } = useSettings();
  const [target, setTarget] = useState(() => assistTarget(editor, kind));
  const [table, setTable] = useState("");
  const { ask } = useFeedbackDialog();
  const key = "dbdock.terms." + JSON.stringify([connectionId, database, schema]);
  const [savedTerms, setSavedTerms] = useState(() => localStorage.getItem(key) ?? "");
  const [terms, setTerms] = useState(savedTerms);
  const [review, setReview] = useState(false);
  const saveTerms = () => {
    const parsed = parseTerms(terms);
    if (!parsed) { setError(t("Check the glossary format and remove duplicate terms.")); return; }
    const missing = parsed.find(term => !tables.some(item => item.name === term.table));
    if (missing) { setError(t("Unknown table") + " · " + missing.table); return; }
    try {
      if (terms.trim()) localStorage.setItem(key, terms); else localStorage.removeItem(key);
      setSavedTerms(terms);
      setError("");
    } catch (e) { setError(errText(e)); }
  };
  const [generating, setGenerating] = useState<InsertDestination | null>(null);
  const busy = generating !== null;
  const [error, setError] = useState("");
  const [answer, setAnswer] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const pending = useRef<{ cancel: () => void } | null>(null);
  useLayoutEffect(() => {
    const { doc, selection } = editor.state;
    if (!doc.eq(target.doc) || selection.main.from !== target.from || selection.main.to !== target.to) {
      pending.current?.cancel();
      pending.current = null;
      setTarget(assistTarget(editor, kind));
      setGenerating(null);
      setError("");
      setAnswer("");
    }
    input.current?.focus();
  }, [editor, kind, focusRequest, target]);
  useLayoutEffect(() => () => { pending.current?.cancel(); pending.current = null; }, []);
  const ready = !busy && !!prompt.trim() && !!schema && !!ai.model.trim();
  const changed = () => !editor.state.doc.eq(target.doc);
  async function generate(destination: InsertDestination) {
    if (!ready || pending.current) return;
    if (terms !== savedTerms) { setError(t("Save or revert your glossary edits first.")); return; }
    if (changed()) { setError(t("The query changed. Reopen AI assist at the intended selection.")); return; }
    setGenerating(destination);
    setError("");
    setAnswer("");
    const request = cancellableBrowserRequest(id => invoke<AssistReply>("generate_sql_draft", {
      profile: ai, prompt, terms: target.edit ? [] : matchingTerms(savedTerms, prompt), table: table || null, edit: target.edit, workspace: { sessionId, schema }, requestId: id,
    }));
    pending.current = request;
    try {
      const result = await request.promise;
      if (pending.current !== request || !editor.dom.isConnected || editor.dom.closest("[hidden]")) return;
      if (!("sql" in result)) {
        if ("answer" in result) setAnswer(result.answer);
        else setError([t(result.issue), result.detail].filter(Boolean).join("\n"));
        return;
      }
      if (changed()) { setError(t("The query changed. Reopen AI assist at the intended selection.")); return; }
      const draft = { sql: editor.state.toText(result.sql).toString(), summary: t(result.summary) };
      if (review) {
        const preview = (target.edit?.before ?? "") + draft.sql + (target.edit?.after ?? "");
        const clauses = reviewClauses(preview, kind);
        const summary = clauses.length > 1 ? [draft.summary, "", ...clauses].join("\n") : draft.summary;
        if (!await ask(summary, { title: t("Review SQL"), target: schema, preview, okLabel: t("Insert SQL") })) return;
        if (pending.current !== request || changed() || !editor.dom.isConnected || editor.dom.closest("[hidden]")) return;
      }
      const note = { prompt, schema, validation: result.validation, summary: draft.summary };
      if (destination === "new") {
        onReceipt(note);
        const sql = (target.edit?.before ?? "") + draft.sql + (target.edit?.after ?? "");
        onNewQuery(standaloneDraft({ ...draft, sql }, kind));
        onClose();
        return;
      }
      const insertion = currentQueryInsertion(target.doc, kind, target, draft);
      if (!insertion) { setError(t("Select the SQL to replace or insert the draft in a new query.")); return; }
      editor.dispatch({
        changes: insertion.changes,
        selection: { anchor: insertion.cursor },
        scrollIntoView: true,
        userEvent: "input.ai",
      });
      onReceipt(note);
      if (pinned) {
        setTarget(assistTarget(editor, kind));
        onPromptChange("");
      } else {
        onClose();
        editor.focus();
      }
    } catch (e) {
      if (pending.current === request) setError(errText(e));
    } finally {
      if (pending.current === request) { pending.current = null; setGenerating(null); }
    }
  }

  return <form className="sql-assist" aria-label={t("AI assist")} onSubmit={e => { e.preventDefault(); void generate("current"); }}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); editor.focus(); }
      if (e.target === input.current && e.key === "Enter" && e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault(); e.stopPropagation(); if (!e.repeat) void generate(e.shiftKey ? "new" : "current");
      }
    }}>
    <div className="panel-heading"><Sparkles size={16} aria-hidden="true" /><strong>{t("AI assist")}</strong>
      <button type="button" className="link assist-pin" disabled={busy} aria-pressed={pinned} aria-label={t("Keep open after insertion")}
        title={t("Keep open after insertion")} onClick={() => onPin(!pinned)}><Pin size={16} /></button>
      <button type="button" className="link" aria-label={t("Close")} onClick={() => { onClose(); editor.focus(); }}><X size={14}/></button></div>
    <div className="assist-thread">
      <div className="assist-scope"><Database size={14} />{schema}<span>{ai.model}</span></div>
      {!receipt && !answer && !error && !busy && <div className="assist-intro">
        <strong>{t("Draft with your schema")}</strong>
        <p>{t("Choose a reference table or let AI find one. Review the draft in the editor before running it.")}</p>
      </div>}
      {receipt && !busy && !answer && !error && <div className="assist-receipt">
        <div className="assist-question">{receipt.prompt}</div>
        <strong><Sparkles size={14} />{t("Last draft")}</strong>
        <p>{receipt.summary}</p>
        {!!receipt.validation?.context.length && <div className="assist-check">
          <Table2 size={14} />{t("Schema context")}<code>{receipt.validation.context.join(", ")}</code>
        </div>}
        {receipt.validation && <div className="assist-check">
          <CircleCheck size={14} />{t("SQL validated")}
          {receipt.validation.readQuery && <span>{t("Read query")}</span>}
        </div>}
      </div>}
      {busy && <div className="assist-pending" role="status">{t("Generating…")}</div>}
      {!ai.model.trim() && <small>{t("Choose a model in Settings → AI service.")}</small>}
      {answer && <div role="status" className="assist-answer">{answer}</div>}
      {error && <div role="alert" className="assist-error">{error}
        <button type="button" className="link" onClick={() => void navigator.clipboard.writeText(error.split(/[\r\n]+/).map(line => "-- " + line).join("\n")).catch(e => setError(errText(e)))}>{t("Copy as SQL comment")}</button>
      </div>}
    </div>
    <div className="assist-compose">
      {target.edit && <details><summary>{t("Selected SQL")}</summary><pre>{target.edit.sql}</pre></details>}
      <textarea ref={input} rows={3} maxLength={16384} aria-label={t("Request")} readOnly={busy}
        placeholder={t(target.edit ? "How should this SQL change?" : "What SQL would you like to insert?")}
        value={prompt} onChange={e => onPromptChange(e.target.value)} />
      <div className="assist-options">
        <details><summary>{t("Business glossary")}</summary>
          <small>{t("Stored locally for this database and schema. Matching terms are sent to your AI provider. Do not enter secrets.")}</small>
          <textarea aria-label={t("Business glossary")} rows={3} disabled={busy} value={terms}
            placeholder={t("Books = Book\nPaid = orders.status = paid")} onChange={e => setTerms(e.target.value)} />
          <button type="button" disabled={busy || savedTerms === terms} onClick={saveTerms}>{t("Save glossary")}</button>
          {terms !== savedTerms && <button type="button" disabled={busy} onClick={() => {setTerms(savedTerms); setError("");}}>{t("Cancel")}</button>}
        </details>
        <label><input type="checkbox" checked={review} disabled={busy} onChange={e => setReview(e.target.checked)} />{t("Review SQL")}</label>
      </div>
      <div className="assist-actions">
        <label className="assist-schema" title={t("AI can choose relevant tables automatically, or use the column names and types of one table or view you select.")}>
          <span>{t("Reference schema")}</span>
          <select value={table} disabled={busy} onChange={e => setTable(e.target.value)}>
            <option value="">{t("Auto-select")}</option>
            {tables.map(item => <option key={item.name}>{item.name}</option>)}
          </select>
        </label>
        <div className="assist-destinations">
          <button type="button" aria-keyshortcuts="Meta+Shift+Enter" disabled={!ready} onClick={() => void generate("new")}>
            {t(generating === "new" ? "Generating…" : "Insert in new query")} <kbd>⇧⌘↵</kbd>
          </button>
          <button type="submit" className="primary" aria-keyshortcuts="Meta+Enter" disabled={!ready}>
            {t(generating === "current" ? "Generating…" : target.edit ? "Replace selection" : "Insert SQL")} <kbd>⌘↵</kbd>
          </button>
        </div>
      </div>
    </div>
  </form>;
}
