import { isImeKey, topLayer, useLayer } from "../layers";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "../invoke";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { BookOpen, Braces, ChevronLeft, ChevronRight, Info, CircuitBoard, ExternalLink, Globe, Keyboard, RefreshCw, Settings, SquareTerminal, X } from "lucide-react";
import { AiSettings } from "./AiSupport";
import { AboutBrand } from "./AboutBrand";
import { PreferenceGroup, PreferenceRow } from "./PreferenceGroup";
import { McpSettings } from "./McpSettings";
import { t, resolveLocale } from "../i18n";
import { inEditor, useDarkMode, useSettings, updateSettings } from "../settings";
import { useWindowUpdates } from "../settingsWindow";
import "./settings.css";

const pages = [
  { id: "general", title: "General", icon: Settings },
  { id: "ai", title: "AI service", icon: CircuitBoard },
  { id: "mcp", title: "MCP", icon: SquareTerminal },
  { id: "about", title: "About", icon: Info },
] as const;

type Page = typeof pages[number]["id"];

export function SettingsDialog({ onClose }: { onClose?: () => void }) {
  const layer = useLayer(onClose);
  const settings = useSettings();
  const dark = useDarkMode();
  const locale = resolveLocale(settings.language);
  const updates = useWindowUpdates();
  const [history, setHistory] = useState<{ pages: Page[]; index: number }>({ pages: ["general"], index: 0 });
  const page = history.pages[history.index];
  const title = t(pages.find(item => item.id === page)!.title);
  const nav = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [windowFocused, setWindowFocused] = useState(() => document.hasFocus());
  const [version, setVersion] = useState("");
  const [visitedAi, setVisitedAi] = useState(false);
  function choose(next: Page) {
    if (next === "ai") setVisitedAi(true);
    setHistory(h => h.pages[h.index] === next ? h : { pages: [...h.pages.slice(0, h.index + 1), next], index: h.index + 1 });
  }
  function move(offset: number) {
    setHistory(h => ({ ...h, index: Math.max(0, Math.min(h.pages.length - 1, h.index + offset)) }));
  }
  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = 0;
    const current = nav.current?.querySelector<HTMLButtonElement>('[aria-current="page"]');
    if (nav.current?.contains(document.activeElement)) current?.focus();
    current?.scrollIntoView({ block: "nearest" });
  }, [page]);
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
  useLayoutEffect(() => {
    const focus = () => setWindowFocused(true);
    const blur = () => setWindowFocused(false);
    const keydown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeKey(e) || inEditor(e) || topLayer() !== (onClose ? layer.current : undefined)) return;
      if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === "[" || e.key === "]")) {
        e.preventDefault();
        move(e.key === "[" ? -1 : 1);
      }
      if (!onClose && e.key === "Escape") { e.preventDefault(); close(); }
    };
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    window.addEventListener("keydown", keydown);
    return () => {
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
      window.removeEventListener("keydown", keydown);
    };
  }, [onClose]);
  const toggle = (label: string, checked: boolean, change: (value: boolean) => void) =>
    <span className="switch"><input type="checkbox" aria-label={label} checked={checked} onChange={e => change(e.target.checked)} /><span /></span>;

  return <div ref={layer} className={onClose ? "modal-backdrop settings-backdrop" : "settings-window"}>
    <div className="preferences" role={onClose ? "dialog" : undefined} aria-label={t("Settings")} aria-modal={onClose ? true : undefined}>
      <aside className="preference-sidebar" data-active={windowFocused}>
        <div className="preference-drag" data-tauri-drag-region />
        <nav ref={nav} aria-label={t("Settings")} onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
          const index = pages.findIndex(item => item.id === page);
          let next: number;
          switch (e.key) {
            case "ArrowUp": next = index - 1; break;
            case "ArrowDown": next = index + 1; break;
            case "Home": next = 0; break;
            case "End": next = pages.length - 1; break;
            default: return;
          }
          e.preventDefault();
          if (pages[next]) choose(pages[next].id);
        }}>
          {pages.map(({ id, title: label, icon: Icon }) =>
            <button type="button" key={id} aria-current={page === id ? "page" : undefined}
              tabIndex={page === id ? 0 : -1} onClick={e => {
                // WebKit doesn't focus a button on mouse click.
                e.currentTarget.focus();
                choose(id);
              }}>
              <Icon size={20} strokeWidth={1.8} aria-hidden="true" /><span>{t(label)}</span>
            </button>)}
        </nav>
      </aside>
      <div className="preference-main">
        <header className="preference-header" data-tauri-drag-region>
          <div className="preference-history">
            <button aria-label={t("Back")} aria-keyshortcuts="Meta+[" title={t("Back") + " ⌘["} disabled={!history.index} onClick={() => move(-1)}><ChevronLeft size={18}/></button>
            <button aria-label={t("Forward")} aria-keyshortcuts="Meta+]" title={t("Forward") + " ⌘]"} disabled={history.index + 1 === history.pages.length} onClick={() => move(1)}><ChevronRight size={18}/></button>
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
            <PreferenceGroup title={t("Theme")}><div className="preference-themes">
              {(["system", "light", "dark"] as const).map((theme, i) => <label key={theme} className="preference-theme">
                <input name="theme" type="radio" checked={settings.theme === theme} onChange={() => updateSettings({ theme })}/>
                <span className={`theme-sample sample-${theme}`} aria-hidden="true"><i/><i/><i/></span>
                <span>{t(["System", "Light", "Dark"][i])}</span>
              </label>)}
            </div></PreferenceGroup>
            <PreferenceGroup title={t("Editing")}><PreferenceRow icon={Keyboard} title={t("Vim mode")} detail={t("Use Vim in the SQL, MongoDB, document and SSH configuration editors.")}>
              {toggle(t("Vim mode"), settings.vim, vim => updateSettings({ vim }))}
            </PreferenceRow></PreferenceGroup>
          </>}
          {visitedAi && <div hidden={page !== "ai"}><AiSettings /></div>}
          <McpSettings active={page === "mcp"} />
          {page === "about" && <>
            <AboutBrand version={version} />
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
