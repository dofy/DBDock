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
  let preference = "system";
  try {
    const raw = localStorage.getItem("dbdock.settings");
    if (raw) {
      const parsed = JSON.parse(raw) as { language?: unknown };
      if (typeof parsed.language === "string") preference = parsed.language;
    }
  } catch { /* Fall back to system locale. */ }
  if (preference !== "system") {
    return (["en", "zh-CN", "zh-TW", "ja"] as string[]).includes(preference)
      ? (preference as WindowLocale)
      : "en";
  }
  const system = navigator.languages?.length ? navigator.languages : [navigator.language || "en"];
  for (const lang of system) {
    const tag = lang.toLowerCase();
    if (tag.startsWith("zh")) return /hant|\b(tw|hk|mo)\b/.test(tag) ? "zh-TW" : "zh-CN";
    if (tag.startsWith("ja")) return "ja";
    if (tag.startsWith("en")) return "en";
  }
  return "en";
}

const WINDOW_ERRORS: Record<WindowLocale, {
  title: string;
  mainDescription: string;
  debugDescription: string;
  settingsDescription: string;
  retry: string;
  close: string;
  closeError: string;
}> = {
  en: {
    title: "Could not load this window.",
    mainDescription: "Retry loading this window, or close it from the title bar or with ⌘Q.",
    debugDescription: "Retry loading this window, or close it from the title bar or with ⌘W.",
    settingsDescription: "Retry loading this window or close it.",
    retry: "Retry",
    close: "Close window",
    closeError: "Could not close this window. Close it from the title bar or with ⌘W.",
  },
  "zh-CN": {
    title: "无法加载此窗口。",
    mainDescription: "请重试加载此窗口，或通过标题栏或 ⌘Q 关闭。",
    debugDescription: "请重试加载此窗口，或通过标题栏或 ⌘W 关闭。",
    settingsDescription: "请重试加载此窗口，或将其关闭。",
    retry: "重试",
    close: "关闭窗口",
    closeError: "无法关闭此窗口，请通过标题栏或 ⌘W 关闭。",
  },
  "zh-TW": {
    title: "無法載入此視窗。",
    mainDescription: "請重試載入此視窗，或透過標題列或 ⌘Q 關閉。",
    debugDescription: "請重試載入此視窗，或透過標題列或 ⌘W 關閉。",
    settingsDescription: "請重試載入此視窗，或將其關閉。",
    retry: "重試",
    close: "關閉視窗",
    closeError: "無法關閉此視窗，請透過標題列或 ⌘W 關閉。",
  },
  ja: {
    title: "このウィンドウを読み込めませんでした。",
    mainDescription: "読み込みを再試行するか、タイトルバーまたは ⌘Q で閉じてください。",
    debugDescription: "読み込みを再試行するか、タイトルバーまたは ⌘W で閉じてください。",
    settingsDescription: "読み込みを再試行するか、このウィンドウを閉じてください。",
    retry: "再試行",
    close: "ウィンドウを閉じる",
    closeError: "このウィンドウを閉じられませんでした。タイトルバーまたは ⌘W で閉じてください。",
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
const description = windowLabel === "settings"
  ? strings.settingsDescription
  : windowLabel === "debug-console"
    ? strings.debugDescription
    : strings.mainDescription;

// Only the settings window capability grants core:window:allow-close.
const closeWindow = isTauri() && windowLabel === "settings"
  ? () => getCurrentWindow().close()
  : undefined;

let rootMounted = false;
const markRootMounted = () => { rootMounted = true; };
const handleWindowRetry = () => {
  // On a cold first-load failure in production, WKWebView caches rejected ESM
  // URLs per document; explicit user Retry reloads only before any UI mounts.
  if (!rootMounted && !import.meta.env.DEV) {
    window.location.reload();
    return true;
  }
};

// Start fetching this window's chunk during module evaluation (before window.onload)
// so cold startup is immediate and explicit Retry reloads always bypass stale cache.
entry.preload();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <LazySlot
      entry={entry}
      componentProps={{}}
      title={strings.title}
      description={description}
      retryLabel={strings.retry}
      closeLabel={closeWindow ? strings.close : undefined}
      closeErrorMessage={strings.closeError}
      onRetry={handleWindowRetry}
      onClose={closeWindow}
      onMount={markRootMounted}
    />
  </React.StrictMode>,
);
