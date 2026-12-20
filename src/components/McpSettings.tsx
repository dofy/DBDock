import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "../invoke";
import { Check, Copy, Plug } from "lucide-react";
import { t } from "../i18n";
import { PreferenceGroup, PreferenceRow } from "./PreferenceGroup";

type ClientConfiguration = { name: string; config: string };

export function McpSettings({ active }: { active: boolean }) {
  const id = useId();
  const [clients, setClients] = useState<ClientConfiguration[]>([]);
  const [selection, setSelection] = useState("");
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [copyState, setCopyState] = useState<"idle" | "busy" | "copied" | "failed">("idle");
  const copyId = useRef(0);
  const retryFocus = useRef(false);
  const retryButton = useRef<HTMLButtonElement>(null);
  const agent = useRef<HTMLSelectElement>(null);
  const client = clients.find(item => item.name === selection);
  const refresh = () => setRevision(value => value + 1);

  useLayoutEffect(() => {
    if (!active || state === "loading" || !retryFocus.current) return;
    if (document.activeElement === document.body) (agent.current ?? retryButton.current)?.focus();
    retryFocus.current = false;
  }, [active, state]);

  useEffect(() => {
    if (!active) {
      retryFocus.current = false;
      setState("loading");
      setClients([]);
      return;
    }
    let current = true;
    setState("loading");
    invoke<ClientConfiguration[]>("mcp_client_configurations").then(next => {
      if (!current) return;
      setClients(next);
      setSelection(previous => {
        if (next.some(item => item.name === previous)) return previous;
        if (previous && next.some(item => item.name === "JSON")) return "JSON";
        return next[0]?.name ?? "";
      });
      setState("ready");
    }).catch(() => {
      if (current) { setClients([]); setState("error"); }
    });
    return () => { current = false; };
  }, [active, revision]);

  useEffect(() => {
    setCopyState("idle");
    return () => { ++copyId.current; };
  }, [active, client?.name, client?.config]);

  async function copy() {
    if (!client || state !== "ready" || copyState === "busy") return;
    const request = ++copyId.current;
    setCopyState("busy");
    try {
      await navigator.clipboard.writeText(client.config);
      if (copyId.current === request) setCopyState("copied");
    } catch {
      if (copyId.current === request) setCopyState("failed");
    }
  }

  if (!active) return null;
  const busy = state === "loading";
  return <PreferenceGroup title={t("MCP client configuration")}>
    <PreferenceRow htmlFor={client ? id : undefined} icon={Plug} title={t("Agent")} detail={t("Enable MCP in each connection you want to share. Keep DBDock open while using the client.")}>
      {client && <>
        <select ref={agent} id={id} aria-label={t("Agent")} value={selection} onChange={e => setSelection(e.target.value)}
          onPointerDown={refresh} onFocus={() => { if (!retryFocus.current) refresh(); }} onKeyDown={e => {
            if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(e.key)) refresh();
          }}>
          {clients.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
        </select>
        <button type="button" disabled={busy || copyState === "busy"} onClick={copy} aria-live="polite">
          {copyState === "copied" ? <Check size={14}/> : <Copy size={14}/>}
          {t(copyState === "copied" ? "Copied" : "Copy")}
        </button>
      </>}
    </PreferenceRow>
    {busy && <div className="preference-note row" role="status"><span className="loading-spinner"/>{t("Loading…")}</div>}
    {!client && !busy && <div className="preference-note row">
      {state === "error" ? <span role="alert">{t("Could not load MCP configurations.")}</span>
        : <span role="status">{t("No MCP configurations available.")}</span>}
      <button ref={retryButton} type="button" onClick={() => {
        retryFocus.current = true;
        refresh();
      }}>{t("Retry")}</button>
    </div>}
    {client && <>
      <label className="connection-label" htmlFor={`${id}-config`}>{t("MCP client configuration")}</label>
      <textarea id={`${id}-config`} className="mcp-config" readOnly spellCheck={false}
        rows={client.name === "JSON" ? 10 : 3} value={client.config} onFocus={e => e.target.select()} />
    </>}
    {copyState === "failed" && <p className="preference-note" role="alert">{t("Copy failed. Try again.")}</p>}
  </PreferenceGroup>;
}
