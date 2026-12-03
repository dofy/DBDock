import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { api, cancellableBrowserRequest, errText, type SessionInfo, type TableInfo } from "../api";
import { aiPresets, validServiceUrl, type AiProfile } from "../aiProfile";
import { t, tf } from "../i18n";
import { updateSettings, useSettings } from "../settings";
import { Cable, KeyRound, List, Network, SlidersHorizontal } from "lucide-react";
import { PreferenceGroup, PreferenceRow } from "./PreferenceGroup";
import { RequestLog } from "./RequestLog";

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
        await invoke("generate_sql_draft", { profile: current, dialect: "sqlite", prompt: "Return SELECT 1", schema: null });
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

interface DraftProps {
  session: SessionInfo;
  schema: string;
  tables: TableInfo[];
  onClose: () => void;
  onDraft: (sql: string) => void;
}

export function AiDraftDialog({ session, schema, tables, onClose, onDraft }: DraftProps) {
  const { ai } = useSettings();
  const [prompt, setPrompt] = useState("");
  const [table, setTable] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generateButton = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  const cancelRead = useRef<() => void>(undefined);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; cancelRead.current?.(); }; }, []);
  const workspace = { sessionId: session.sessionId, schema };
  const canGenerate = !busy && !!ai.model.trim() && !!prompt.trim();

  async function draftFromPrompt() {
    let context = null;
    if (table) {
      const request = cancellableBrowserRequest(id => api.structure(session.sessionId, schema, table, id));
      cancelRead.current = request.cancel;
      const structure = await request.promise;
      cancelRead.current = undefined;
      if (!structure.rows.length) throw new Error(t("Table structure is unavailable"));
      const fields = ["column", "type", "nullable", "key"];
      const columns = structure.rows.map(row => Object.fromEntries(fields.flatMap(field => {
        const index = structure.columns.indexOf(field);
        return index < 0 ? [] : [[field, row[index]]];
      })));
      context = JSON.stringify({ schema, table, columns });
    }
    if (!mounted.current) return;
    return invoke<string>("generate_sql_draft", { profile: ai, dialect: session.kind, prompt, schema: context, workspace });
  }

  async function generate(shortcut?: "listTablesAndViews" | "listNonemptyTables") {
    if (busy || (!shortcut && !canGenerate)) return;
    setBusy(true); setError("");
    try {
      const sql = shortcut
        ? await invoke<string>("sql_draft_shortcut", { workspace, shortcut })
        : await draftFromPrompt();
      if (mounted.current && sql) onDraft(sql);
    } catch (e) { if (mounted.current) setError(errText(e)); }
    finally { if (mounted.current) setBusy(false); }
  }
  return <div className="modal-backdrop" onMouseDown={onClose} onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
    <form className="modal small ai-draft" role="dialog" aria-modal="true" aria-label={t("AI draft")} onMouseDown={e => e.stopPropagation()}
      onKeyDown={e => {
        if (e.key !== "Enter" || !e.metaKey || e.ctrlKey || e.shiftKey || e.altKey ||
            e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat && canGenerate) generateButton.current?.click();
      }}
      onSubmit={e => { e.preventDefault(); void generate(); }}>
      <h2>{t("AI draft")}</h2>
      <fieldset className="draft-shortcuts" disabled={busy || !schema}>
        <legend>{t("Quick commands")}</legend>
        {session.kind === "postgres" && <button type="button" onClick={() => void generate("listNonemptyTables")}>{t("List nonempty tables")}</button>}
        <button type="button" onClick={() => void generate("listTablesAndViews")}>{t("List tables and views")}</button>
      </fieldset>
      <label>{t("Request")}<textarea autoFocus required maxLength={16384} rows={4} value={prompt} disabled={busy} onChange={e => setPrompt(e.target.value)} /></label>
      <label>{t("Include table structure")}<select value={table} disabled={busy} onChange={e => setTable(e.target.value)}>
        <option value="">{t("None")}</option>{tables.map(item => <option key={item.name}>{item.name}</option>)}
      </select></label>
      <p className="muted small">{ai.model ? `${ai.model} · ${ai.baseUrl}` : t("Choose a model in Settings → AI service.")}</p>
      {error && <p role="alert">{error}</p>}
      <RequestLog />
      <div className="row"><button type="button" onClick={onClose}>{t("Cancel")}</button>
        <button ref={generateButton} type="submit" className="primary" aria-keyshortcuts="Meta+Enter" disabled={!canGenerate}>
          {busy ? t("Generating…") : t("Generate draft")}<kbd className="button-shortcut" aria-hidden="true">⌘↵</kbd>
        </button></div>
    </form>
  </div>;
}
