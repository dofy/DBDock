import React from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "@tauri-apps/api/core";
import { observeDebugMode } from "./invoke";
import { LazySlot, createRetryableLazy } from "./lazy";
import "./styles.css";

const appEntry = createRetryableLazy("App", () => import("./App"));
const settingsEntry = createRetryableLazy("SettingsDialog", () =>
  import("./components/SettingsDialog").then((module) => ({ default: module.SettingsDialog })),
);
const debugConsoleEntry = createRetryableLazy("DebugConsole", () =>
  import("./components/DebugConsole").then((module) => ({ default: module.DebugConsole })),
);

type WindowLocale = "en" | "zh-CN" | "zh-TW" | "ja";

function detectWindowLocale(): WindowLocale {
  let lang = "system";
  try {
    const raw = localStorage.getItem("dbdock.settings");
    if (raw) {
      const parsed = JSON.parse(raw) as { language?: unknown };
      if (typeof parsed.language === "string") lang = parsed.language;
    }
  } catch { /* Fall back to system locale. */ }
  const value = (lang === "system" ? navigator.language || "en" : lang).toLowerCase();
  if (value.startsWith("zh")) {
    return /hant|tw|hk|mo/.test(value) ? "zh-TW" : "zh-CN";
  }
  if (value.startsWith("ja")) return "ja";
  return "en";
}

const WINDOW_ERRORS: Record<WindowLocale, {
  title: string;
  description: string;
  retry: string;
  close: string;
}> = {
  en: {
    title: "Could not load this window.",
    description: "Retry loading this window or close it.",
    retry: "Retry",
    close: "Close window",
  },
  "zh-CN": {
    title: "无法加载此窗口。",
    description: "请重试加载此窗口，或将其关闭。",
    retry: "重试",
    close: "关闭窗口",
  },
  "zh-TW": {
    title: "無法載入此視窗。",
    description: "請重試載入此視窗，或將其關閉。",
    retry: "重試",
    close: "關閉視窗",
  },
  ja: {
    title: "このウィンドウを読み込めませんでした。",
    description: "読み込みを再試行するか、このウィンドウを閉じてください。",
    retry: "再試行",
    close: "ウィンドウを閉じる",
  },
};

const windowLabel = isTauri() ? getCurrentWindow().label : "main";
if (isTauri() && windowLabel !== "debug-console") void observeDebugMode().catch(() => {});

const entry = windowLabel === "settings"
  ? settingsEntry
  : windowLabel === "debug-console"
    ? debugConsoleEntry
    : appEntry;

const strings = WINDOW_ERRORS[detectWindowLocale()];
const closeWindow = isTauri()
  ? () => { void getCurrentWindow().close().catch(() => {}); }
  : undefined;

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <LazySlot
      entry={entry}
      componentProps={{}}
      title={strings.title}
      description={strings.description}
      retryLabel={strings.retry}
      closeLabel={closeWindow ? strings.close : undefined}
      onClose={closeWindow}
    />
  </React.StrictMode>,
);
