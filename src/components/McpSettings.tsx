import { useEffect, useState } from "react";
import { invoke } from "../invoke";
import { Check, Copy, Plug } from "lucide-react";
import { errText } from "../api";
import { t } from "../i18n";
import { PreferenceGroup, PreferenceRow } from "./PreferenceGroup";

type ClientConfiguration = { name: string; config: string };

export function McpSettings({ active }: { active: boolean }) {
  const [clients, setClients] = useState<ClientConfiguration[]>([]);
  const [selection, setSelection] = useState("");
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const client = clients.find(item => item.name === selection);
  const isCopied = client !== undefined && copied === client.config;
  const refresh = () => setRevision(value => value + 1);

  useEffect(() => {
    if (!active) return;
    let current = true;
    invoke<ClientConfiguration[]>("mcp_client_configurations").then(next => {
      if (!current) return;
      setClients(next);
      setSelection(previous => {
        if (!previous) return next[0].name;
        return next.some(item => item.name === previous) ? previous : "JSON";
      });
      setError("");
    }).catch(e => {
      if (current) { setClients([]); setError(errText(e)); }
    });
    return () => { current = false; };
  }, [active, revision]);

  if (!active) return null;
  return <PreferenceGroup title={t("MCP client configuration")}>
    <PreferenceRow icon={Plug} title={t("Agent")} detail={t("Enable MCP in each connection you want to share. Keep DBDock open while using the client.")}>
      <select aria-label={t("Agent")} value={selection} onChange={e => {
        setSelection(e.target.value); setCopied(""); setError("");
      }} onPointerDown={refresh} onFocus={refresh} onKeyDown={e => {
        if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(e.key)) refresh();
      }}>
        {clients.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
      </select>
      <button type="button" disabled={!client} onClick={async () => {
        if (!client) return;
        try { await navigator.clipboard.writeText(client.config); setCopied(client.config); setError(""); }
        catch (e) { setError(errText(e)); }
      }}>{isCopied ? <Check size={14}/> : <Copy size={14}/>} {t(isCopied ? "Copied" : "Copy")}</button>
    </PreferenceRow>
    {client && <textarea className="mcp-config" aria-label={t("MCP client configuration")} readOnly
      rows={client.name === "JSON" ? 10 : 3} value={client.config} onFocus={e => e.target.select()} />}
    {error && <p className="preference-note" role="alert">{error}</p>}
  </PreferenceGroup>;
}
