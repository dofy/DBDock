import { useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { api } from "../api";
import { t, tf } from "../i18n";
import { Modal } from "./Modal";
import { useFeedbackDialog } from "./FeedbackDialog";
import { useConnectionAction, useFieldError } from "./connectionActions";

interface Props {
  ids: string[];
  scope: string;
  onClose: () => void;
  onDone: (message: string) => void;
}

export function TransferDialog({ ids, scope, onClose, onDone }: Props) {
  const { ask } = useFeedbackDialog();
  const [withSecrets, setWithSecrets] = useState(false);
  const [encrypted, setEncrypted] = useState(false);
  const [pass, setPass] = useState("");
  const [repeat, setRepeat] = useState("");
  const [exporting, setExporting] = useState(false);
  const { busy, run, error, setError, errorRef } = useConnectionAction();
  const { id, field, error: issue, invalid, clear } = useFieldError();

  const changeEncryption = (enabled: boolean) => {
    setEncrypted(enabled);
    setPass("");
    setRepeat("");
    clear();
    setError("");
  };

  const doExport = () => {
    if (!ids.length) return;
    if (encrypted && !pass.trim()) return invalid("pass", t("Enter a passphrase to encrypt the file."));
    if (encrypted && pass !== repeat) return invalid("repeat", t("Passphrases do not match"));
    void run("export", async () => {
      if (withSecrets && !encrypted && !await ask(t("Anyone with this file can read the credentials. Export without encryption?"), {
        kind: "danger", title: t("Export plain-text credentials?"), target: scope, okLabel: t("Export without encryption"),
      })) return;
      const day = new Date().toISOString().slice(0, 10);
      const path = await save({ defaultPath: `dbdock-connections-${day}.json`, filters: [{ name: "JSON", extensions: ["json"] }] });
      if (!path) return;
      const transfer = api.exportConnections(path, ids, withSecrets, encrypted ? pass : undefined);
      setExporting(true);
      const n = await transfer.finally(() => setExporting(false));
      const protection = encrypted ? t("File encrypted.") : withSecrets ? t("Contains plain-text passwords; keep it safe.") : "";
      onDone([tf("Exported {count} connection(s) to {path}.", { count: n, path }), protection].join(" ").trim());
    });
  };

  return (
    <Modal className="connection-export" title={t("Export connections")} onClose={onClose} busy={busy} dirty={!!pass || !!repeat}
      footer={dismiss => <>
        <span className="spacer" />
        <button disabled={busy} onClick={dismiss}>{t("Cancel")}</button>
        <button className="primary" disabled={busy || !ids.length} onClick={doExport}>{t(exporting ? "Exporting…" : "Export…")}</button>
      </>}>
      <p className="transfer-scope">{scope}</p>
      <label htmlFor={id + "include"} className="check">
        <input id={id + "include"} data-initial-focus type="checkbox" disabled={busy} checked={withSecrets} onChange={e => {
          setWithSecrets(e.target.checked);
          changeEncryption(e.target.checked);
        }} />
        {t("Include passwords and SSH passphrases")}
      </label>
      {withSecrets && <p className="hint">{t("The first export of each connection may require authorization for existing Keychain items. Once migrated, credentials use one item; existing items are retained.")}</p>}
      <label htmlFor={id + "encrypt"} className="check">
        <input id={id + "encrypt"} type="checkbox" checked={encrypted} disabled={busy} onChange={e => changeEncryption(e.target.checked)} />
        {t("Encrypt JSON file with a passphrase")}
      </label>
      {encrypted ? <div className="form export-pass">
        <label htmlFor={id + "pass"}>{t("Passphrase")}</label>
        <input {...field("pass")} disabled={busy} type="password" autoComplete="new-password" value={pass} onChange={e => { clear(); setPass(e.target.value); }} />
        <label htmlFor={id + "repeat"}>{t("Repeat")}</label>
        <input {...field("repeat")} disabled={busy} type="password" autoComplete="new-password" value={repeat} onChange={e => { clear(); setRepeat(e.target.value); }} />
        {issue && <div id={id + "-error"} className="field-error" role="alert">{issue.message}</div>}
      </div> : withSecrets && <p className="status bad" role="alert">{t("Contains plain-text passwords; keep it safe.")}</p>}
      {error && <div className="status bad" ref={errorRef} tabIndex={-1} role="alert">{error}</div>}
    </Modal>
  );
}
