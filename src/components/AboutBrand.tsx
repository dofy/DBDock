import { useEffect, useRef, useState, type ReactNode } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "../invoke";
import { t } from "../i18n";
import "./aboutBrand.css";

function PaperBoat() {
  return <svg className="paper-boat" viewBox="0 0 72 48" aria-hidden="true">
    <g stroke="#6294b6" strokeWidth="1.2" strokeLinejoin="round">
      <path fill="#fffdf7" d="M11 23 36 2 60 23 36 31Z" />
      <path fill="#bbd8eb" d="M36 2 60 23 36 31Z" />
      <path fill="#fffdf7" d="M2 17 35 27 70 14 54 40H17Z" />
      <path fill="#bbd8eb" d="M2 17 35 27 54 40H17Z" />
      <path fill="none" stroke="var(--brand-coral)" strokeWidth="2" d="M46 27h6l-4 8" />
    </g>
    <path d="M8 43h20m4 2h12m5-2h13" stroke="#6294b6" strokeWidth="1.5" strokeLinecap="round" opacity=".65" />
  </svg>;
}

export function ResourceButton({ command, children }: { command: "open_help" | "open_github"; children: ReactNode }) {
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  return <>
    <button type="button" aria-label={command === "open_help" ? t("Help") : "GitHub"} disabled={busy} onClick={() => {
      setBusy(true);
      setFailed(false);
      void invoke(command).catch(() => setFailed(true)).finally(() => setBusy(false));
    }}>{children}</button>
    {failed && <span className="field-error" role="alert">{t("Could not open link.")}</span>}
  </>;
}

export function useAppVersion() {
  const [version, setVersion] = useState<string>();
  useEffect(() => {
    getVersion().then(value => setVersion(value.trim())).catch(() => setVersion(""));
  }, []);
  return version;
}

export function AboutBrand({ version }: { version?: string }) {
  const taps = useRef({ count: 0, last: 0 });
  const [showBoat, setShowBoat] = useState(false);

  function tap() {
    if (showBoat) {
      setShowBoat(false);
      return;
    }
    const now = performance.now();
    const count = now - taps.current.last > 800 ? 1 : taps.current.count + 1;
    taps.current = { count: count === 7 ? 0 : count, last: now };
    if (count === 7) setShowBoat(true);
  }

  return <div className="preference-brand" data-boat={showBoat || undefined}>
    <button className="dock-icon" type="button" aria-label="DBDock" onClick={tap}>
      <img src="/dbdock-icon.svg" alt="" draggable={false} width={72} height={72} />
      {showBoat && <svg className="dock-wave" viewBox="0 0 48 12" aria-hidden="true">
        <path stroke="#fff" strokeWidth="4" strokeLinecap="round" fill="none"
          d="M4 6q5-5 10 0t10 0t10 0t10 0" />
      </svg>}
    </button>
    <div className="dock-version" aria-hidden={showBoat}><h2>DBDock</h2><p role="status">{version === undefined ? t("Loading…") : version ? `${t("Version")} ${version}` : t("Version unavailable")}</p><small>© 2026 phpz.org · {t("MIT License")}</small></div>
    {showBoat && <>
      <PaperBoat />
      <div className="boat-result" role="status">
        <code><b>SELECT</b> * <b>FROM</b> lost_thoughts;</code>
        <table>
          <thead><tr><th>id</th><th>origin</th><th>message</th></tr></thead>
          <tbody><tr><td>7</td><td>Inkflit</td><td>{t("I knew you'd find me.")}</td></tr></tbody>
        </table>
        <footer>{t("1 boat affected · 0.007s")}</footer>
      </div>
    </>}
  </div>;
}
