import { useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Activity, BookOpen, Braces, Check, ChevronLeft, ChevronRight, Info, CircuitBoard, Copy, ExternalLink, Globe, Keyboard, Monitor, Plug, RefreshCw, Settings2, SquareTerminal, X } from "lucide-react";
import { AiSettings } from "./AiSupport";
import { RequestLogContents } from "./RequestLog";
import { PreferenceGroup, PreferenceRow } from "./PreferenceGroup";
import { errText } from "../api";
import { t, resolveLocale } from "../i18n";
import { useDarkMode, useSettings, updateSettings } from "../settings";
import { useWindowUpdates } from "../settingsWindow";
import "./settings.css";

const pages = [
  { id: "general", title: "General", icon: Settings2 },
  { id: "appearance", title: "Appearance", icon: Monitor },
  { id: "editor", title: "Editor", icon: Keyboard },
  { id: "ai", title: "AI service", icon: CircuitBoard },
  { id: "mcp", title: "MCP", icon: Plug },
  { id: "log", title: "Request log", icon: Activity },
  { id: "about", title: "About", icon: Info },
] as const;

type Page = typeof pages[number]["id"];

function McpSettings() {
  const [config, setConfig] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let active = true;
    invoke<string>("mcp_executable").then(command => {
      if (active) setConfig(JSON.stringify({ mcpServers: { dbdock: { command, args: ["--mcp"] } } }, null, 2));
    }).catch(e => { if (active) setError(errText(e)); });
    return () => { active = false; };
  }, []);
  return <PreferenceGroup title={t("MCP client configuration")}>
    <PreferenceRow icon={Plug} title={t("Connect an MCP client")} detail={t("Enable MCP in each connection you want to share. Keep DBDock open while using the client.")}>
      <button type="button" disabled={!config} onClick={async () => {
        try { await navigator.clipboard.writeText(config); setCopied(true); setError(""); } catch (e) { setError(errText(e)); }
      }}>{copied ? <Check size={14}/> : <Copy size={14}/>} {t(copied ? "Copied" : "Copy")}</button>
    </PreferenceRow>
    {config && <textarea className="mcp-config" aria-label={t("MCP client configuration")} readOnly rows={9} value={config} onFocus={e => e.target.select()} />}
    {error && <p className="preference-note" role="alert">{error}</p>}
  </PreferenceGroup>;
}

export function SettingsDialog({ onClose }: { onClose?: () => void }) {
  const settings = useSettings();
  const dark = useDarkMode();
  const locale = resolveLocale(settings.language);
  const updates = useWindowUpdates();
  const [history, setHistory] = useState<{ pages: Page[]; index: number }>({ pages: ["general"], index: 0 });
  const page = history.pages[history.index];
  const title = t(pages.find(item => item.id === page)!.title);
  const content = useRef<HTMLDivElement>(null);
  const [version, setVersion] = useState("");
  const [visitedAi, setVisitedAi] = useState(false);
  function choose(next: Page) {
    if (next === "ai") setVisitedAi(true);
    setHistory(h => h.pages[h.index] === next ? h : { pages: [...h.pages.slice(0, h.index + 1), next], index: h.index + 1 });
  }
  function move(offset: number) {
    setHistory(h => ({ ...h, index: Math.max(0, Math.min(h.pages.length - 1, h.index + offset)) }));
  }
  useEffect(() => { if (content.current) content.current.scrollTop = 0; }, [page]);
  useEffect(() => { getVersion().then(setVersion).catch(() => {}); }, []);
  useEffect(() => {
    if (onClose) return;
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.documentElement.lang = locale;
    const name = `DBDock · ${t("Settings")}`;
    document.title = name;
    void getCurrentWindow().setTitle(name).catch(() => {});
  }, [locale, dark, onClose]);
  function close() { if (onClose) onClose(); else void getCurrentWindow().close(); }
  useEffect(() => {
    const keydown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || document.querySelector("dialog[open]")) return;
      if (e.key === "Escape") { e.preventDefault(); if (onClose) onClose(); else void getCurrentWindow().close(); }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [onClose]);
  const toggle = (label: string, checked: boolean, change: (value: boolean) => void) =>
    <span className="switch"><input type="checkbox" aria-label={label} checked={checked} onChange={e => change(e.target.checked)} /><span /></span>;

  return <div className={onClose ? "modal-backdrop settings-backdrop" : "settings-window"}>
    <div className="preferences" role={onClose ? "dialog" : undefined} aria-label={t("Settings")} aria-modal={onClose ? true : undefined}>
      <aside className="preference-sidebar">
        <div className="preference-drag" data-tauri-drag-region />
        <nav aria-label={t("Settings")}>{pages.map(({ id, title: label, icon: Icon }) =>
          <button type="button" key={id} aria-current={page === id ? "page" : undefined} onClick={() => choose(id)}>
            <Icon size={18} aria-hidden="true" />{t(label)}
          </button>)}</nav>
      </aside>
      <div className="preference-main">
        <header className="preference-header" data-tauri-drag-region>
          <div className="preference-history">
            <button aria-label={t("Back")} disabled={!history.index} onClick={() => move(-1)}><ChevronLeft size={18}/></button>
            <button aria-label={t("Forward")} disabled={history.index + 1 === history.pages.length} onClick={() => move(1)}><ChevronRight size={18}/></button>
          </div>
          <h1 data-tauri-drag-region>{title}</h1>
          {onClose && <button className="preference-close" aria-label={t("Close")} onClick={close}><X size={16}/></button>}
        </header>
        <main className="preference-content" ref={content} aria-label={title}>
          {page === "general" && <>
            {updates.supported && <PreferenceGroup title={t("Updates")}>
              <PreferenceRow icon={RefreshCw} title={t("Check for updates automatically")} detail={t("Notify me when a new version is available.")}>
                <button type="button" disabled={updates.busy} onClick={updates.run}>{updates.label}</button>
                {toggle(t("Check for updates automatically"), settings.automaticallyCheckForUpdates, automaticallyCheckForUpdates => updateSettings({ automaticallyCheckForUpdates }))}
              </PreferenceRow>
              {updates.notice && <p className="preference-note" role="status">{updates.notice}</p>}
            </PreferenceGroup>}
            <PreferenceGroup title={t("Language and terminal")}>
              <PreferenceRow icon={Globe} title={t("Language")} detail={t("Language used in windows and menus.")}>
                <select aria-label={t("Language")} value={settings.language} onChange={e => updateSettings({ language: e.target.value as typeof settings.language })}>
                  <option value="system">{t("System")}</option><option value="en">English</option><option value="zh-CN">简体中文</option><option value="zh-TW">繁體中文</option><option value="ja">日本語</option>
                </select>
              </PreferenceRow>
              <PreferenceRow icon={SquareTerminal} title={t("Terminal application")} detail={t("Open SSH connections with this terminal.")}>
                <select aria-label={t("Terminal application")} value={settings.sshTerminal} onChange={e => updateSettings({ sshTerminal: e.target.value as typeof settings.sshTerminal })}>
                  <option value="terminal">Terminal</option><option value="iterm">iTerm2</option>
                </select>
              </PreferenceRow>
            </PreferenceGroup>
          </>}
          {page === "appearance" && <PreferenceGroup title={t("Theme")}><div className="preference-themes">
            {(["system", "light", "dark"] as const).map((theme, i) => <label key={theme} className="preference-theme">
              <input name="theme" type="radio" checked={settings.theme === theme} onChange={() => updateSettings({ theme })}/>
              <span className={`theme-sample sample-${theme}`} aria-hidden="true"><i/><i/><i/></span>
              <span>{t(["System", "Light", "Dark"][i])}</span>
            </label>)}
          </div></PreferenceGroup>}
          {page === "editor" && <>
            <PreferenceGroup title={t("Editing")}><PreferenceRow icon={Keyboard} title={t("Vim mode")} detail={t("SQL editor, Mongo shell, document editor and the SSH config editor. Esc, hjkl, :w saves (in the SQL editor and shell, :w runs).")}>
              {toggle(t("Vim mode"), settings.vim, vim => updateSettings({ vim }))}
            </PreferenceRow></PreferenceGroup>
            <PreferenceGroup title={t("Keyboard shortcuts")}>{([
              [Braces, "Format SQL", "⌘I"], [CircuitBoard, "AI draft", "⇧⌘A"], [Keyboard, "Generate draft", "⌘↵"],
             ] as const).map(([icon, label, key]) => <PreferenceRow key={label} icon={icon} title={t(label)}><kbd>{key}</kbd></PreferenceRow>)}</PreferenceGroup>
          </>}
          {visitedAi && <div hidden={page !== "ai"}><AiSettings /></div>}
          {page === "mcp" && <McpSettings />}
          {page === "log" && <PreferenceGroup title={t("Debug mode")}><RequestLogContents /></PreferenceGroup>}
          {page === "about" && <>
            <div className="preference-brand"><img src="/dbdock-icon.svg" alt="" width={72} height={72}/>
              <div><h2>DBDock</h2><p>{t("Version")} {version}</p><small>© 2026 phpz.org · MIT License</small></div></div>
            <PreferenceGroup title={t("Resources")}>
              <PreferenceRow icon={BookOpen} title={t("DBDock Help")}><button aria-label={t("Help")} onClick={() => void invoke("open_help")}><ExternalLink size={15}/></button></PreferenceRow>
              <PreferenceRow icon={Braces} title="GitHub" detail="dofy/DBDock"><button aria-label="GitHub" onClick={() => void invoke("open_github")}><ExternalLink size={15}/></button></PreferenceRow>
            </PreferenceGroup>
          </>}
        </main>
      </div>
    </div>
  </div>;
}
