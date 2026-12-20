import { useCallback, useEffect, useRef, useState } from "react";
import { isImeKey, topLayer } from "./layers";
import { inEditor } from "./settings";
import { listen } from "@tauri-apps/api/event";
import { pendingConnectionTabId, type useConnectionSessions } from "./useConnectionSessions";

export interface MenuAction {
  id: string;
}

interface Options {
  sessions: Pick<ReturnType<typeof useConnectionSessions>, "active" | "opened" | "connecting" | "setActive" | "closeActive">;
  quit: () => Promise<void>;
  openCommands: () => void;
  openQuick: () => void;
  openNewConnection: () => void;
  openNewConnectionFromUrl: () => void;
  openSettings: () => void;
  openAbout: () => void;
}

export function useAppMenu({
  sessions, quit, openCommands, openQuick, openNewConnection, openNewConnectionFromUrl, openSettings, openAbout,
}: Options) {
  const { active, opened, connecting, setActive, closeActive } = sessions;
  const [homeAction, setHomeAction] = useState<MenuAction | null>(null);
  const consumeHomeAction = useCallback((action: MenuAction) => {
    setHomeAction((current) => current === action ? null : current);
  }, []);
  const [heldTabModifier, setHeldTabModifier] = useState<"cmd" | "ctrl" | null>(null);

  // Native menu: session-level items here, the rest go to the home screen.
  const menuRef = useRef<(id: string) => void>(() => {});
  menuRef.current = (id: string) => {
    if (id === "find" && document.activeElement?.closest(".cm-editor")) return;
    const layer = topLayer();
    if (layer) {
      // The application menu can replace a Home context menu, never a form or its submenu.
      if (layer.matches(".home-view > .menu") && (id === "new-connection" || id === "new-connection-url")) {
        layer.dispatchEvent(new Event("dbdock:dismiss-menu"));
      } else if (id !== "quit-app" || layer.matches("dialog")) return;
    }
    const ids = [null, ...connecting.map(({ key }) => pendingConnectionTabId(key)), ...opened.map((o) => o.session.sessionId)];
    const cycle = (d: number) => setActive(ids[(ids.indexOf(active) + d + ids.length) % ids.length]);
    const cycleDatabaseTab = (position: { index: number } | { direction: number }) => {
      if (active) window.dispatchEvent(new CustomEvent("dbdock:cycle-database-tab", {
        detail: { sessionId: active, ...position },
      }));
    };
    if (id.startsWith("session-slot-")) {
      const index = Number(id.slice("session-slot-".length)) - 1;
      if (index >= 0 && index < ids.length) setActive(ids[index]);
      return;
    }
    if (id.startsWith("database-slot-")) {
      cycleDatabaseTab({ index: Number(id.slice("database-slot-".length)) - 1 });
      return;
    }
    switch (id) {
      case "quit-app":
        void quit();
        return;
      case "command-palette":
        return openCommands();
      case "quick-switch":
        return openQuick();
      case "new-connection":
        return openNewConnection();
      case "new-connection-url":
        return openNewConnectionFromUrl();
      case "settings":
        return openSettings();
      case "about":
        return openAbout();
      case "home":
        return setActive(null);
      case "close-tab":
      case "new-sql-tab":
      case "ai-draft":
      case "focus-sql-editor":
      case "format-sql":
      case "close-database-tab": {
        if (!active) return;
        const unhandled = id === "close-tab" || window.dispatchEvent(new CustomEvent("dbdock:database-action", {
          detail: { sessionId: active, action: id },
          cancelable: true,
        }));
        if (unhandled && (id === "close-tab" || id === "close-database-tab")) closeActive();
        return;
      }
      case "next-database-tab":
      case "prev-database-tab":
        cycleDatabaseTab({ direction: id === "next-database-tab" ? 1 : -1 });
        return;
      case "next-tab":
        return cycle(1);
      case "prev-tab":
        return cycle(-1);
      default:
        setActive(null);
        setHomeAction({ id });
    }
  };
  const dispatchMenu = useCallback((id: string) => menuRef.current(id), []);
  useEffect(() => {
    const un = listen<string>("menu", (e) => dispatchMenu(e.payload));
    const unModifier = listen<string>("tab-modifier", (e) => setHeldTabModifier(e.payload === "cmd" ? "cmd" : e.payload === "ctrl" ? "ctrl" : null));
    // Buttons inside the page can trigger the same actions.
    const local = (e: Event) => dispatchMenu((e as CustomEvent<string>).detail);
    window.addEventListener("dbdock:menu", local);
    const modifier = (e: KeyboardEvent) => setHeldTabModifier(e.metaKey && !e.ctrlKey ? "cmd" : e.ctrlKey && !e.metaKey ? "ctrl" : null);
    const clearModifier = () => setHeldTabModifier(null);
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || isImeKey(event) || event.ctrlKey === event.metaKey) return;
      const digit = !event.shiftKey && /^Digit([1-9])$/.exec(event.code)?.[1];
      const key = event.key.toLowerCase();
      const palette = event.shiftKey && key === "p" ? "command-palette" : !event.shiftKey && key === "k" ? "quick-switch" : null;
      // Leave Vim control chords and the editor's own search binding alone.
      if (inEditor(event) && (key === "f" || (event.ctrlKey && palette))) return;
      if (topLayer()) {
        if (digit || palette || key === "f") {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      modifier(event);
      if (!digit && !palette) return;
      event.preventDefault();
      event.stopPropagation();
      if (digit) dispatchMenu(`${event.ctrlKey ? "session" : "database"}-slot-${digit}`);
      else if (palette && !event.repeat) dispatchMenu(palette);
    };
    window.addEventListener("keydown", shortcut, true);
    window.addEventListener("keyup", modifier, true);
    window.addEventListener("blur", clearModifier);
    return () => {
      void un.then((f) => f());
      void unModifier.then((f) => f());
      window.removeEventListener("dbdock:menu", local);
      window.removeEventListener("keydown", shortcut, true);
      window.removeEventListener("keyup", modifier, true);
      window.removeEventListener("blur", clearModifier);
    };
  }, [dispatchMenu]);

  return { dispatchMenu, heldTabModifier, homeAction, consumeHomeAction };
}
