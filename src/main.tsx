import React, { Suspense, lazy } from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "@tauri-apps/api/core";
import { observeDebugMode } from "./invoke";
import "./styles.css";

const App = lazy(() => import("./App"));
const SettingsDialog = lazy(() =>
  import("./components/SettingsDialog").then((module) => ({ default: module.SettingsDialog })),
);
const DebugConsole = lazy(() =>
  import("./components/DebugConsole").then((module) => ({ default: module.DebugConsole })),
);

const windowLabel = isTauri() ? getCurrentWindow().label : "main";
if (isTauri() && windowLabel !== "debug-console") void observeDebugMode().catch(() => {});
const Root = windowLabel === "settings" ? SettingsDialog : windowLabel === "debug-console" ? DebugConsole : App;

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Suspense fallback={null}>
      <Root />
    </Suspense>
  </React.StrictMode>,
);
