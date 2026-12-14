import { defaultAiProfile, loadAiProfile, type AiProfile } from "./aiProfile";
import { useSyncExternalStore } from "react";

/** UI preferences, per machine. */
export interface Settings {
  ai: AiProfile;
  /** Vim key bindings in every code editor. */
  vim: boolean;
  theme: "system" | "light" | "dark";
  language: "system" | "en" | "zh-CN" | "zh-TW" | "ja";
  sshTerminal: "terminal" | "iterm";
  sqlEditorShare: number;
  automaticallyCheckForUpdates: boolean;
  groupDragTipDismissed: boolean;
}

export const DEFAULT_SQL_EDITOR_SHARE = 38;
export const MIN_SQL_EDITOR_SHARE = 25;
export const MAX_SQL_EDITOR_SHARE = 75;

export function clampSqlEditorShare(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SQL_EDITOR_SHARE;
  return Math.max(MIN_SQL_EDITOR_SHARE, Math.min(MAX_SQL_EDITOR_SHARE, Math.round(value)));
}

const KEY = "dbdock.settings";
const DEFAULTS: Settings = {
  ai: defaultAiProfile,
  vim: false,
  theme: "system",
  language: "system",
  sshTerminal: "terminal",
  sqlEditorShare: DEFAULT_SQL_EDITOR_SHARE,
  automaticallyCheckForUpdates: true,
  groupDragTipDismissed: false,
};

function load(fallback = DEFAULTS): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return fallback;
    const saved = JSON.parse(raw);
    return {
      ai: loadAiProfile(saved.ai),
      vim: typeof saved.vim === "boolean" ? saved.vim : DEFAULTS.vim,
      theme: ["system", "light", "dark"].includes(saved.theme) ? saved.theme : DEFAULTS.theme,
      language: ["system", "en", "zh-CN", "zh-TW", "ja"].includes(saved.language) ? saved.language : DEFAULTS.language,
      sshTerminal: saved.sshTerminal === "iterm" ? "iterm" : "terminal",
      sqlEditorShare: clampSqlEditorShare(saved.sqlEditorShare),
      automaticallyCheckForUpdates: saved.automaticallyCheckForUpdates !== false,
      groupDragTipDismissed: saved.groupDragTipDismissed === true,
    };
  } catch {
    return fallback;
  }
}

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
export function useDarkMode(): boolean {
  const { theme } = useSettings();
  const systemDark = useSyncExternalStore(
    (callback) => { darkQuery.addEventListener("change", callback); return () => darkQuery.removeEventListener("change", callback); },
    () => darkQuery.matches,
  );
  return theme === "system" ? systemDark : theme === "dark";
}

let current = load();
const listeners = new Set<() => void>();

window.addEventListener("storage", event => {
  if (event.storageArea === localStorage && (event.key === KEY || event.key === null)) {
    current = load();
    listeners.forEach(listener => listener());
  }
});

export function getSettings(): Settings {
  return current;
}

// A storage event from the preferences window may still be queued when an update check completes.
export function savedSettings(): Settings {
  return load(current);
}

export function updateSettings(patch: Partial<Settings>) {
  current = { ...savedSettings(), ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* storage unavailable: keep for this session */
  }
  listeners.forEach((l) => l());
}

export function useSettings(): Settings {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

/** Escape inside a code editor belongs to the editor (Vim leaves insert mode), not the dialog. */
export function inEditor(e: KeyboardEvent): boolean {
  return !!(e.target as HTMLElement | null)?.closest?.(".cm-editor");
}
