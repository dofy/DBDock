import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "@tauri-apps/api/core";
import { SettingsDialog } from "./components/SettingsDialog";

import { DebugConsole } from "./components/DebugConsole";
import { observeDebugMode } from "./invoke";

const windowLabel = isTauri() ? getCurrentWindow().label : "main";
if (isTauri() && windowLabel !== "debug-console") void observeDebugMode().catch(() => {});
const Root = windowLabel === "settings" ? SettingsDialog : windowLabel === "debug-console" ? DebugConsole : App;

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
);
