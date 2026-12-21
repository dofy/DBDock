import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { invoke } from "./invoke";
import { t } from "./i18n";
import { useToast } from "./components/Toast";
import type { useAppUpdate } from "./useAppUpdate";

type Updater = ReturnType<typeof useAppUpdate>;
type UpdateState = Pick<Updater, "policy" | "label" | "busy" | "notice">;
type UpdateMessage = "read" | "run" | UpdateState | { section: "ai"; id: number } | { received: number };
const channelName = "dbdock.settings.updater";

// Storage events also reach separate WKWebViews on macOS versions without BroadcastChannel.
function updateChannel(receive: (message: UpdateMessage) => void) {
  if (typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel(channelName);
    channel.onmessage = ({ data }) => receive(data);
    return { send: (message: UpdateMessage) => channel.postMessage(message), close: () => channel.close() };
  }
  const local = (event: Event) => receive((event as CustomEvent<UpdateMessage>).detail);
  const remote = (event: StorageEvent) => {
    if (event.key !== channelName || !event.newValue) return;
    try { receive(JSON.parse(event.newValue)); } catch { /* Ignore an invalid message. */ }
  };
  window.addEventListener(channelName, local);
  window.addEventListener("storage", remote);
  return {
    send(message: UpdateMessage) {
      window.dispatchEvent(new CustomEvent(channelName, { detail: message }));
      // Removing the item also allows repeated identical messages to be delivered.
      try {
        localStorage.setItem(channelName, JSON.stringify(message));
        localStorage.removeItem(channelName);
      } catch { /* Same-window delivery remains available without web storage. */ }
    },
    close() {
      window.removeEventListener(channelName, local);
      window.removeEventListener("storage", remote);
    },
  };
}

// The updater resource and the decision to restart belong to the main workspace.
export function useSettingsHost(updater: Updater) {
  const toast = useToast();
  const [inline, setInline] = useState<number | null>(null);
  const sequence = useRef(0);
  const pending = useRef<number | null>(null);
  const opening = useRef<Promise<void> | null>(null);
  const latest = useRef(updater);
  latest.current = updater;
  const channel = useRef<ReturnType<typeof updateChannel> | null>(null);
  function openSettings(ai = false) {
    if (!isTauri()) {
      setInline(ai ? ++sequence.current : 0);
      return;
    }
    // Coalesce concurrent callers, including a request during an ordinary open.
    if (ai) pending.current = ++sequence.current;
    else if (!opening.current) pending.current = null;
    if (opening.current) return;
    opening.current = invoke<void>("open_settings").then(() => {
      // A reused window may already be listening. A new one also asks on mount.
      if (pending.current !== null) channel.current?.send({ section: "ai", id: pending.current });
    }).catch(() => {
      pending.current = null;
      toast("error", t("Could not open settings."));
    }).finally(() => { opening.current = null; });
  }
  useEffect(() => {
    const request = (event: Event) => {
      if (!event.cancelable || event.defaultPrevented || (event as CustomEvent).detail?.section !== "ai") return;
      event.preventDefault();
      openSettings(true);
    };
    window.addEventListener("dbdock:open-settings-section", request);
    const port = updateChannel(message => {
      const { policy, label, busy, notice, run } = latest.current;
      if (message === "read") {
        port.send({ policy, label, busy, notice });
        if (pending.current !== null) port.send({ section: "ai", id: pending.current });
      }
      if (message && typeof message === "object" && "received" in message && message.received === pending.current) pending.current = null;
      if (message === "run") void run();
    });
    channel.current = port;
    return () => {
      window.removeEventListener("dbdock:open-settings-section", request);
      channel.current = null;
      port.close();
    };
  }, []);
  const { policy, label, busy, notice } = updater;
  useEffect(() => { channel.current?.send({ policy, label, busy, notice }); }, [policy, label, busy, notice]);
  return { inline, openSettings, closeSettings: () => setInline(null) };
}

export function useWindowUpdates() {
  const [aiRequest, setAiRequest] = useState(0);
  const [state, setState] = useState<UpdateState>();
  const channel = useRef<ReturnType<typeof updateChannel> | null>(null);
  useEffect(() => {
    const port = updateChannel(message => {
      if (!message || typeof message !== "object") return;
      if ("policy" in message && ["unsupported", "local", "supported"].includes(message.policy)) setState(message);
      if ("section" in message && message.section === "ai" && Number.isSafeInteger(message.id)) {
        setAiRequest(message.id);
        port.send({ received: message.id });
      }
    });
    channel.current = port;
    port.send("read");
    return () => { channel.current = null; port.close(); };
  }, []);
  return { ...state, aiRequest, run: () => channel.current?.send("run") };
}
