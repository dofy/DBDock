import { useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { t, tf } from "../i18n";
import { pendingConnectionTabId, type useConnectionSessions } from "../useConnectionSessions";
import { isImeKey } from "../layers";
import { DbIcon } from "./DbIcon";
import { EnvBadge } from "./Home";

export function sessionPanel(id: string | null) {
  const key = id === null ? "home" : "session-" + encodeURIComponent(id);
  return { role: "tabpanel", id: `panel-${key}`, "aria-labelledby": `tab-${key}` };
}

type Sessions = ReturnType<typeof useConnectionSessions>;

export function SessionTabs({ sessions, numbered }: { sessions: Sessions; numbered: boolean }) {
  const { active, setActive, connecting, opened } = sessions;
  const list = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  const [cursor, setCursor] = useState<string | null | undefined>();
  const tabs = [
    { id: null, label: t("Connections"), conn: undefined, title: undefined, close: undefined },
    ...connecting.map(({ key, conn, database }) => ({
      id: pendingConnectionTabId(key), label: database ? `${conn.name} / ${database}` : conn.name,
      conn, title: undefined, close: () => sessions.cancelPending(key),
    })),
    ...opened.map(({ session, conn, alternate, database }) => ({
      id: session.sessionId, label: alternate ? `${conn.name} / ${database}` : conn.name,
      conn, title: session.serverVersion, close: () => void sessions.close(session.sessionId),
    })),
  ];
  const stop = tabs.some(tab => tab.id === cursor) ? cursor : active;

  useLayoutEffect(() => {
    const selected = list.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    // Closing a focused tab or replacing a pending one can send focus to body.
    if (focused.current && !focused.current.isConnected && document.activeElement === document.body) selected?.focus();
    selected?.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, numbered, connecting.length, opened.length]);

  useLayoutEffect(() => {
    setCursor(undefined);
    if (list.current?.contains(document.activeElement)) {
      list.current.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    }
  }, [active]);

  return <div ref={list} className="session-tabs" role="tablist" aria-label={t("Connections")}
    onFocus={event => { focused.current = event.target; }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setCursor(undefined); }}>
    {tabs.map(({ id, label, conn, title, close }, index) => {
      const panel = sessionPanel(id);
      const pending = index > 0 && index <= connecting.length;
      const action = close && tf(pending ? "Cancel connection to {name}" : "Close connection {name}", { name: label });
      return <div key={panel.id} className="session-tab" role="presentation">
        <button type="button" role="tab" id={panel["aria-labelledby"]} aria-controls={panel.id}
          aria-selected={active === id} tabIndex={stop === id ? 0 : -1} title={title}
          className={`top-tab${!conn ? " home" : ""}${active === id ? " on" : ""}${conn?.env === "production" ? " prod-tab" : ""}`}
          onClick={event => { event.currentTarget.focus(); setCursor(undefined); setActive(id); }}
          onKeyDown={event => {
            if (isImeKey(event.nativeEvent) || event.altKey || event.ctrlKey || event.metaKey) return;
            const delta = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
            if (event.key === "Enter") {
              event.preventDefault();
              setActive(id);
            } else if (delta || event.key === "Home" || event.key === "End") {
              event.preventDefault();
              const next = delta ? (index + delta + tabs.length) % tabs.length : event.key === "Home" ? 0 : tabs.length - 1;
              setCursor(tabs[next].id);
              const item = list.current?.children[next];
              item?.querySelector("button")?.focus();
              item?.scrollIntoView({ block: "nearest", inline: "nearest" });
            }
          }}>
          {pending ? <span className="loading-spinner" aria-hidden="true" /> : conn && <DbIcon kind={conn.kind} size={16} />}
          <span className="session-label" title={label}>{label}</span>
          {conn && <EnvBadge env={conn.env} />}
          {numbered && index < 9 && <kbd className="tab-number" aria-hidden="true">{index + 1}</kbd>}
        </button>
        {close && <button type="button" className="x" title={action} aria-label={action} onClick={close}><X size={12} /></button>}
      </div>;
    })}
  </div>;
}
