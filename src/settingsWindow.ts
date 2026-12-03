import { useEffect, useRef, useState } from "react";
import type { useAppUpdate } from "./useAppUpdate";

type Updater = ReturnType<typeof useAppUpdate>;
type UpdateState = Pick<Updater, "supported" | "label" | "busy" | "notice">;
type UpdateMessage = "read" | "run" | UpdateState;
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
export function usePublishUpdates(updater: Updater) {
  const latest = useRef(updater);
  latest.current = updater;
  const channel = useRef<ReturnType<typeof updateChannel> | null>(null);
  useEffect(() => {
    const port = updateChannel(message => {
      const { supported, label, busy, notice, run } = latest.current;
      if (message === "read") port.send({ supported, label, busy, notice });
      if (message === "run") void run();
    });
    channel.current = port;
    return () => { channel.current = null; port.close(); };
  }, []);
  const { supported, label, busy, notice } = updater;
  useEffect(() => { channel.current?.send({ supported, label, busy, notice }); }, [supported, label, busy, notice]);
}

export function useWindowUpdates() {
  const [state, setState] = useState<UpdateState>();
  const channel = useRef<ReturnType<typeof updateChannel> | null>(null);
  useEffect(() => {
    const port = updateChannel(message => { if (message && typeof message === "object" && typeof message.supported === "boolean") setState(message); });
    channel.current = port;
    port.send("read");
    return () => { channel.current = null; port.close(); };
  }, []);
  return { ...state, run: () => channel.current?.send("run") };
}
