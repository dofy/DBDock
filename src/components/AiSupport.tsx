import { invoke } from "../invoke";
import { useLayoutEffect, useRef, useState } from "react";
import { cancellableBrowserRequest, errText, type Kind, type TableInfo } from "../api";
import type { EditorView } from "@codemirror/view";
import { selectedOrCurrentStatement } from "../sqlStatement";
import { aiPresets, validServiceUrl, type AiProfile } from "../aiProfile";
import { t, tf } from "../i18n";
import { updateSettings, useSettings } from "../settings";
import { Cable, KeyRound, List, Network, SlidersHorizontal, Sparkles, X } from "lucide-react";
import { PreferenceGroup, PreferenceRow } from "./PreferenceGroup";

export function AiSettings() {
  const profile = useSettings().ai;
  const [url, setUrl] = useState(profile.baseUrl);
  const [key, setKey] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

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
        <input aria-label={t("API key")} type="password" autoComplete="new-password" value={key} onChange={e => setKey(e.target.value)} />
      </PreferenceRow>
      <div className="preference-actions"><button type="button" onClick={() => void configure("clear")}>{t("Clear saved key")}</button>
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

type AssistReply = string | { issue: string; detail: string } | { answer: string };

interface AssistProps {
  editor: EditorView;
  sessionId: string;
  schema: string;
  kind: Kind;
  tables: TableInfo[];
  focusRequest: number;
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

export function SqlAssistant({ editor, sessionId, schema, kind, tables, focusRequest, onClose }: AssistProps) {
  const { ai } = useSettings();
  const [target, setTarget] = useState(() => assistTarget(editor, kind));
  const [prompt, setPrompt] = useState("");
  const [table, setTable] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [answer, setAnswer] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const pending = useRef<{ cancel: () => void } | null>(null);
  useLayoutEffect(() => {
    const { doc, selection } = editor.state;
    if (doc !== target.doc || selection.main.from !== target.from || selection.main.to !== target.to) {
      pending.current?.cancel();
      pending.current = null;
      setTarget(assistTarget(editor, kind));
      setBusy(false);
      setError("");
      setAnswer("");
    }
    input.current?.focus();
  }, [editor, kind, focusRequest, target]);
  useLayoutEffect(() => () => { pending.current?.cancel(); pending.current = null; }, []);
  const ready = !busy && !!prompt.trim() && !!schema && !!ai.model.trim();
  const changed = () => editor.state.doc !== target.doc;
  async function generate() {
    if (!ready || pending.current) return;
    if (changed()) { setError(t("The query changed. Reopen AI assist at the intended selection.")); return; }
    setBusy(true);
    setError("");
    setAnswer("");
    const request = cancellableBrowserRequest(id => invoke<AssistReply>("generate_sql_draft", {
      profile: ai, prompt, table: table || null, edit: target.edit, workspace: { sessionId, schema }, requestId: id,
    }));
    pending.current = request;
    try {
      const result = await request.promise;
      if (pending.current !== request || !editor.dom.isConnected || editor.dom.closest("[hidden]")) return;
      if (typeof result !== "string") {
        if ("answer" in result) setAnswer(result.answer);
        else setError([t(result.issue), result.detail].filter(Boolean).join("\n"));
        return;
      }
      if (changed()) { setError(t("The query changed. Reopen AI assist at the intended selection.")); return; }
      const insert = editor.state.toText(result);
      editor.dispatch({
        changes: { from: target.from, to: target.to, insert },
        selection: { anchor: target.from + insert.length },
        scrollIntoView: true,
        userEvent: "input.ai",
      });
      onClose();
      editor.focus();
    } catch (e) {
      if (pending.current === request) setError(errText(e));
    } finally {
      if (pending.current === request) { pending.current = null; setBusy(false); }
    }
  }

  return <form className="sql-assist" aria-label={t("AI assist")} onSubmit={e => { e.preventDefault(); void generate(); }}
    onKeyDown={e => {
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); editor.focus(); }
      if (e.key === "Enter" && e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
        e.preventDefault(); e.stopPropagation(); if (!e.repeat) void generate();
      }
    }}>
    <div className="assist-heading"><strong><Sparkles size={14} aria-hidden="true" />{t("AI assist")}</strong>
      <button type="button" className="link" aria-label={t("Close")} onClick={() => { onClose(); editor.focus(); }}><X size={14}/></button></div>
    {target.edit && <details><summary>{t("Selected SQL")}</summary><pre>{target.edit.sql}</pre></details>}
    <textarea ref={input} rows={2} maxLength={16384} aria-label={t("Request")} readOnly={busy}
      placeholder={t(target.edit ? "How should this SQL change?" : "What SQL would you like to insert?")}
      value={prompt} onChange={e => setPrompt(e.target.value)} />
    <div className="assist-actions"><select aria-label={t("Schema shared with the model")} value={table} disabled={busy} onChange={e => setTable(e.target.value)}>
      <option value="">{t("Auto-select from table and view names")}</option>
      {tables.map(item => <option key={item.name}>{item.name}</option>)}
    </select>
      <button type="submit" className="primary" aria-keyshortcuts="Meta+Enter" disabled={!ready}>
        {t(busy ? "Generating…" : target.edit ? "Replace selection" : "Insert SQL")} <kbd>⌘↵</kbd>
      </button>
    </div>
    {!ai.model.trim() && <small>{t("Choose a model in Settings → AI service.")}</small>}
    {answer && <div role="status" className="assist-answer">{answer}</div>}
    {error && <div role="alert" className="assist-error">{error}</div>}
  </form>;
}
