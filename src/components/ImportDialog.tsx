import { Modal } from "./Modal";
import { isImeKey } from "../layers";
import { t, tf } from "../i18n";
import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "../invoke";
import { ClipboardPaste, Database, FileDown, FolderOpen, KeyRound } from "lucide-react";
import { useConnectionAction } from "./connectionActions";
import { useFeedbackDialog } from "./FeedbackDialog";

interface Detected {
  format: "dbdock" | "tableplus" | "dbeaver" | "urls";
  encrypted: boolean;
  count: number | null;
}

interface ImportReport {
  added: number;
  updated: number;
  withSecrets: number;
  skipped: string[];
  passwordsNotImported: boolean;
}

interface Props {
  onClose: () => void;
  onImported: () => void;
}

const formats = {
  dbdock: ["DBDock", "JSON, optionally encrypted. May include credentials."],
  tableplus: ["TablePlus", "Connections.plist with groups and tags. Passwords stay in TablePlus."],
  dbeaver: ["DBeaver", "data-sources.json with folders, types and SSH tunnels."],
  urls: ["Connection URLs", "Text or .env with database URLs, including JDBC."],
};

export function ImportDialog({ onClose, onImported }: Props) {
  const [tab, setTab] = useState<"file" | "paste">("file");
  const [tableplus, setTableplus] = useState<string | null>(null);
  const [file, setFile] = useState<{ path: string; info: Detected } | null>(null);
  const [pass, setPass] = useState("");
  const [text, setText] = useState("");
  const [report, setReport] = useState<ImportReport>();
  const { busy, pending, run, error, errorRef, setError } = useConnectionAction();
  const { ask } = useFeedbackDialog();
  const paste = tab === "paste";
  const encrypted = !paste && file?.info.encrypted;
  const format = paste ? "urls" : file?.info.format;
  const count = paste ? text.split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith("#")).length : file?.info.count;
  const ready = paste ? !!count : file && file.info.count !== 0 && (!encrypted || !!pass);

  useEffect(() => {
    invoke<string | null>("tableplus_file").then(setTableplus).catch(() => {});
  }, []);

  const switchTab = (next: typeof tab) => {
    if (tab === next) return;
    void run("switch", async () => {
      if ((text || pass) && !await ask(t("Discard unsaved changes?"), { kind: "danger", okLabel: t("Discard") })) return;
      setPass("");
      setText("");
      setTab(next);
    });
  };

  const choose = (path?: string) => run("choose", async () => {
    if (pass && !await ask(t("Discard unsaved changes?"), { kind: "danger", okLabel: t("Discard") })) return;
    const p = path ?? await open({ multiple: false, filters: [{ name: t("Connections"), extensions: ["json", "plist", "env", "txt", "conf", "*"] }] });
    if (typeof p !== "string") return;
    setPass("");
    setFile(null);
    const info = await invoke<Detected>("detect_import_file", { path: p });
    setFile({ path: p, info });
  });

  const submit = () => {
    if (!ready || busy || report) return;
    void run("import", async () => {
      const result = paste
        ? await invoke<ImportReport>("import_text", { text })
        : await invoke<ImportReport>("import_file", { path: file!.path, passphrase: encrypted ? pass : undefined });
      setReport(result);
      setPass("");
      setText("");
      onImported();
    });
  };

  return (
    <Modal className="import-dialog" title={<><FileDown size={16} />{t("Import connections")}</>} onClose={onClose} busy={busy} dirty={!!text || !!pass}
      footer={report ? <button autoFocus onClick={onClose}>{t("Close")}</button> : <>
        <span className="spacer" />
        <button className="primary" disabled={busy || !ready} onClick={submit}>
          {encrypted ? <KeyRound size={14} /> : <FileDown size={14} />}{t(pending === "import" ? "Working…" : encrypted ? "Decrypt and import" : "Import")}
        </button>
      </>}>
      {report ? <>
        <p role="status">{tf("Imported {added} new, {updated} updated, {secrets} with passwords.", { added: report.added, updated: report.updated, secrets: report.withSecrets })}</p>
        {report.passwordsNotImported && <p>{t("Passwords are not readable from that app; enter each once.")}</p>}
        {report.skipped.length > 0 && <details open>
          <summary>{tf("Skipped: {details}", { details: report.skipped.length })}</summary>
          <ul>{report.skipped.map((item, index) => <li key={index}>{item}</li>)}</ul>
        </details>}
      </> : <>
        <div className="seg import-tabs" role="group" aria-label={t("Import connections")}>
          <button data-initial-focus disabled={busy} aria-pressed={!paste} className={!paste ? "on" : ""} onClick={() => switchTab("file")}>
            <FolderOpen size={14} />{t("From a file")}
          </button>
          <button disabled={busy} aria-pressed={paste} className={paste ? "on" : ""} onClick={() => switchTab("paste")}>
            <ClipboardPaste size={14} />{t("Paste URLs or .env")}
          </button>
        </div>
        {paste ? <>
          <label htmlFor="import-text">{t("Connection URLs")}</label>
          <textarea id="import-text" className="paste-box" autoFocus value={text} disabled={busy}
            onChange={e => { setText(e.target.value); setError(""); }} spellCheck={false}
            placeholder={t("One URL per line, or paste a .env file.") + "\n\nDATABASE_URL=postgres://localhost/app\nredis://localhost/0"} />
          <p className="hint">{t("Passwords in the URLs go to the Keychain. Importing the same URL again updates it instead of adding a copy.")}</p>
        </> : file ? <>
          <div className="row">
            <b>{file.path.split(/[\\/]/).pop()}</b>
            <button disabled={busy} onClick={() => void choose()}>{t("Change file…")}</button>
          </div>
          {encrypted && <div className="form">
            <label htmlFor="import-pass">{t("Passphrase")}</label>
            <input id="import-pass" autoFocus disabled={busy} type="password" value={pass} onChange={e => { setPass(e.target.value); setError(""); }}
              onKeyDown={e => {
                if (e.key === "Enter" && !isImeKey(e.nativeEvent) && !e.repeat) submit();
              }} />
          </div>}
        </> : <>
          <div className="import-sources">
            <button className="import-source" onClick={() => void choose()} disabled={busy}>
              <FolderOpen size={20} /><b>{t("Choose a file…")}</b>
              <span className="muted small">{t("format is detected automatically")}</span>
            </button>
            {tableplus && <button className="import-source" onClick={() => void choose(tableplus)} disabled={busy}>
              <Database size={20} /><b>{t("TablePlus on this Mac")}</b>
            </button>}
          </div>
          <ul className="format-list">
            {Object.values(formats).map(([name, desc]) => <li key={name}><b>{t(name)}</b> <span className="muted">— {t(desc)}</span></li>)}
          </ul>
        </>}
        {format && <div className="transfer-scope" role="status">
          <b>{t(formats[format][0])} · {paste ? tf("{count} input line(s)", { count: count ?? 0 }) : count == null ? t("Count unavailable until decryption") : tf("{count} connection(s)", { count })}</b>
          <div>{count === 0 ? t("No connections to import.") : t("Matching IDs will be updated, including any supplied passwords. Exact conflicts are unknown until import.")}</div>
        </div>}
        {error && <div className="status bad" ref={errorRef} tabIndex={-1} role="alert">{error}</div>}
      </>}
    </Modal>
  );
}
