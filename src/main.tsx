import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "@tauri-apps/api/core";
import { SettingsDialog } from "./components/SettingsDialog";

const preferences = isTauri() && getCurrentWindow().label === "settings";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    {preferences ? <SettingsDialog /> : <App />}
  </React.StrictMode>,
);
