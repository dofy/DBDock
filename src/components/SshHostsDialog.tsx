import { Modal } from "./Modal";
import { t, tf, tfPlural } from "../i18n";
import { useConnectionAction, useFieldError } from "./connectionActions";
import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "../invoke";
import { open } from "@tauri-apps/plugin-dialog";
import { useFeedbackDialog } from "./FeedbackDialog";
import { FileCode, FolderOpen, Plus, RefreshCw, Save, Server, SquareTerminal, Trash2, Zap } from "lucide-react";
import type { ConnectionConfig } from "../api";
import { useToast } from "./Toast";
import { updateSettings, useSettings } from "../settings";
import { CodeEditor } from "./CodeEditor";

interface HostForm {
  alias: string;
  hostName: string;
  user: string;
  port: string;
  identityFile: string;
  proxyJump: string;
}

interface HostBlock extends HostForm {
  pattern: boolean;
  other: string[];
  comments: string[];
}

const EMPTY: HostForm = { alias: "", hostName: "", user: "", port: "", identityFile: "", proxyJump: "" };

interface Props {
  conns: ConnectionConfig[];
  onClose: () => void;
  /** Hosts changed: connection forms should reload their list. */
  onChanged?: () => void;
}

/** Manage ~/.ssh/config: list, edit, add, delete and test Host blocks, or edit the raw file. */
export function SshHostsDialog({ conns, onClose, onChanged }: Props) {
  const toast = useToast();
  const { ask } = useFeedbackDialog();
  const settings = useSettings();
  const [hosts, setHosts] = useState<HostBlock[]>([]);
  const [sel, setSel] = useState<string | null>(null); // alias, "" = new
  const [form, setForm] = useState<HostForm>(EMPTY);
  const rawEditor = useRef<HTMLDivElement>(null);
  const [savedRaw, setSavedRaw] = useState("");
  const [raw, setRaw] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [loadFailed, setLoadFailed] = useState(false);
  const { busy, pending, run, error, setError, errorRef } = useConnectionAction();
  const { field, id, error: issue, invalid, clear } = useFieldError();

  useEffect(() => { void reload(); }, []);

  const usedBy = useMemo(() => {
    const m = new Map<string, ConnectionConfig[]>();
    for (const c of conns) if (c.ssh.enabled && c.ssh.host) m.set(c.ssh.host, [...(m.get(c.ssh.host) ?? []), c]);
    return m;
  }, [conns]);

  const pick = (h: HostBlock) => {
    setRaw(null);
    setSel(h.alias);
    setForm({ alias: h.alias, hostName: h.hostName, user: h.user, port: h.port, identityFile: h.identityFile, proxyJump: h.proxyJump });
  };
  const current = hosts.find((h) => h.alias === sel);
  const set = (k: keyof HostForm, v: string) => { clear(); setError(""); setForm(f => ({ ...f, [k]: v })); };
  const dirty = raw !== null ? savedRaw !== raw : sel === "" ? Object.values(form).some(Boolean)
    : !!current && (Object.keys(EMPTY) as (keyof HostForm)[]).some(k => form[k] !== current[k]);
  const leave = async () => {
    if (dirty && !await ask(t("Discard unsaved changes?"), { title: t("Discard changes"), kind: "danger", okLabel: t("Discard") })) return false;
    clear();
    return true;
  };
  const load = async (preferred?: string, keepRaw = false) => {
    try {
      const list = await invoke<HostBlock[]>("ssh_hosts_list");
      setLoadFailed(false);
      setHosts(list);
      if (keepRaw) return;
      const next = list.find(h => !h.pattern && h.alias === preferred) ?? list.find(h => !h.pattern);
      if (next) pick(next);
      else {
        setRaw(null);
        setSel(null);
        setForm(EMPTY);
      }
    } catch (e) {
      setLoadFailed(true);
      throw e;
    }
  };
  const reload = () => run("reload", async () => {
    if (await leave()) await load(sel ?? undefined);
  });
  const switchHost = (host?: HostBlock) => run("switch", async () => {
    if (!await leave()) return;
    if (host) pick(host);
    else {
      setRaw(null);
      setSel("");
      setForm(EMPTY);
    }
  });

  const save = () => {
    const alias = form.alias.trim();
    if (!alias || /[\s*?!#]/.test(alias)) return invalid("alias", t("Enter one alias without wildcards or spaces."));
    if (alias !== sel && hosts.some(h => h.alias === alias)) return invalid("alias", t("Name taken"));
    if (form.port.trim() && (!/^\d+$/.test(form.port.trim()) || Number(form.port) < 1 || Number(form.port) > 65535)) {
      return invalid("port", t("SSH port must be between 1 and 65535, or empty for default"));
    }
    void run("save", async () => {
      await invoke("ssh_host_save", { original: sel || null, form });
      toast("ok", tf("Saved {name} to ~/.ssh/config (backup kept next to it)", { name: alias }));
      onChanged?.();
      await load(alias);
    });
  };

  const del = () => run("delete", async () => {
    if (!current || !await leave()) return;
    const users = usedBy.get(current.alias)?.length ?? 0;
    const msg = tf("Delete Host {name} from ~/.ssh/config?", { name: current.alias }) + (users ? `\n\n${tfPlural(users, "{count} DBDock connection uses it and will stop resolving.", "{count} DBDock connections use it and will stop resolving.", { count: users })}` : "") + `\n\n${t("A backup of the file is kept.")}`;
    if (!await ask(msg, { title: t("Delete SSH host"), kind: "danger", okLabel: t("Delete") })) return;
    await invoke("ssh_host_delete", { alias: current.alias });
    toast("ok", tf("Deleted {name}", { name: current.alias }));
    onChanged?.();
    await load();
  });

  const test = () => run("test", async () => {
    if (!sel || dirty) return;
    toast("ok", `${sel}: ${t(await invoke<string>("ssh_host_test", { alias: sel }))}`);
  });

  const openTerminal = () => run("terminal", async () => {
    if (!current || dirty) return;
    await invoke("ssh_host_open_terminal", { alias: current.alias, terminal: settings.sshTerminal });
  });

  const editRaw = () => run("raw", async () => {
    if (!await leave()) return;
    const source = await invoke<string>("ssh_config_raw");
    setSavedRaw(source);
    setRaw(source);
    setSel(null);
  });

  const saveRaw = () => run("save", async () => {
    if (raw === null || !rawEditor.current) return;
    await invoke("ssh_config_write", { text: raw });
    setSavedRaw(raw);
    toast("ok", t("Saved ~/.ssh/config (backup kept next to it)"));
    onChanged?.();
    await load(undefined, true);
  });

  const pickKey = () => run("key", async () => {
    const f = await open({ multiple: false, defaultPath: "~/.ssh" });
    if (typeof f === "string") set("identityFile", f.replace(/^\/Users\/[^/]+/, "~"));
  });

  const q = query.toLowerCase();
  const shown = hosts.filter((h) => `${h.alias} ${h.hostName} ${h.user}`.toLowerCase().includes(q));

  return (
    <Modal className="ssh-hosts" bodyClassName="ssh-hosts-body" onClose={onClose}
      busy={busy} dirty={dirty}
      title={<><Server size={16} />{t("SSH Hosts")} <span className="muted small">~/.ssh/config</span></>}
      actions={<button className="icon-btn" disabled={busy} aria-label={t("Reload")} onClick={() => void reload()} title={t("Reload")}><RefreshCw size={14} /></button>}>
          <aside className="ssh-hosts-list">
            <label className="connection-label" htmlFor={id + "search"}>{t("Filter hosts")}</label>
            <input {...field("search")} data-initial-focus className="search" placeholder={t("Filter hosts")} value={query} onChange={(e) => setQuery(e.target.value)} />
            <ul className="list">
              {!loadFailed && shown.map((h) => (
                <li key={h.alias} className={sel === h.alias ? "on" : ""}>
                  <button className="host-entry" disabled={busy} aria-pressed={sel === h.alias}
                    onClick={() => h.pattern ? void editRaw() : void switchHost(h)} title={h.pattern ? t("Pattern block — edit in the raw file") : undefined}>
                    <Server size={14} className="icon" />
                    <span className="host-text">
                      <b>{h.alias}</b>
                      <span className="muted small">
                        {h.pattern ? t("pattern · raw only") : `${h.user ? `${h.user}@` : ""}${h.hostName || h.alias}${h.port ? `:${h.port}` : ""}`}
                      </span>
                    </span>
                    {!!usedBy.get(h.alias)?.length && <span className="count" title={t("dbdock connections using this host")}>{usedBy.get(h.alias)!.length}</span>}
                  </button>
                </li>
              ))}
              {pending === "reload" ? <li role="status">{t("Loading…")}</li>
                : loadFailed ? <li><button disabled={busy} onClick={() => void reload()}>{t("Retry")}</button></li>
                : !shown.length && <li className="muted" role="status">{t(hosts.length ? "No matching hosts." : "No hosts")}</li>}
            </ul>
            <div className="row">
              <button disabled={busy || loadFailed} onClick={() => void switchHost()}>
                <Plus size={14} />  {t("New host")} </button>
              <button disabled={busy} onClick={() => void editRaw()} className={raw !== null ? "on-btn" : ""}>
                <FileCode size={14} />  {t("Raw file")} </button>
            </div>
          </aside>

          <section className="ssh-hosts-edit">
            {error && <div className="status bad" role="alert" tabIndex={-1} ref={errorRef}>{error}</div>}
            {loadFailed && raw === null ? null : raw !== null ? (
              <>
                <div ref={rawEditor} className="raw-config" inert={busy}>
                  <CodeEditor value={raw} onChange={setRaw} onSave={() => void saveRaw()} autoFocus />
                </div>
                <div className="actions">
                  <span className="muted small">{t("The whole file, saved as is. A timestamped backup is written first.")}</span>
                  <span className="spacer" />
                  <button className="primary" disabled={busy} onClick={() => void saveRaw()}>
                    <Save size={14} />  {t("Save file")} </button>
                </div>
              </>
            ) : sel !== null ? (
              <>
                <fieldset className="form connection-fields" disabled={busy}>
                  <label htmlFor={id + "alias"}>{t("Host")}</label>
                  <input {...field("alias")} value={form.alias} onChange={(e) => set("alias", e.target.value)} placeholder={t("alias, e.g. bastion")} spellCheck={false} autoFocus={sel === ""} />
                  <label htmlFor={id + "hostName"}>HostName</label>
                  <input {...field("hostName")} value={form.hostName} onChange={(e) => set("hostName", e.target.value)} placeholder={t("IP or DNS name (empty = the alias)")} spellCheck={false} />
                  <label htmlFor={id + "user"}>{t("User")}</label>
                  <input {...field("user")} value={form.user} onChange={(e) => set("user", e.target.value)} placeholder={t("login user")} spellCheck={false} />
                  <label htmlFor={id + "port"}>{t("Port")}</label>
                  <input {...field("port")} className="port" value={form.port} onChange={(e) => set("port", e.target.value)} placeholder="22" spellCheck={false} />
                  <label htmlFor={id + "identityFile"}>IdentityFile</label>
                  <div className="row">
                    <input {...field("identityFile")} value={form.identityFile} onChange={(e) => set("identityFile", e.target.value)} placeholder={t("~/.ssh/id_ed25519 (empty = agent / defaults)")} spellCheck={false} />
                    <button aria-label={t("Key file")} onClick={() => void pickKey()}>
                      <FolderOpen size={14} />
                    </button>
                  </div>
                  <label htmlFor={id + "proxyJump"}>ProxyJump</label>
                  <input {...field("proxyJump")} value={form.proxyJump} onChange={(e) => set("proxyJump", e.target.value)} placeholder={t("jump host alias (used by ssh; dbdock tunnels do not follow it yet)")} spellCheck={false} />
                  {issue && <div className="field-error" id={id + "-error"} role="alert">{issue.message}</div>}
                </fieldset>
                {current && (current.other.length > 0 || current.comments.length > 0) && (
                  <div className="kept-lines">
                    <span className="muted small">{t("Kept as is")}</span>
                    <pre>{[...current.other, ...current.comments].join("\n")}</pre>
                  </div>
                )}
                {current && !!usedBy.get(current.alias)?.length && (
                  <p className="hint">{t("Used by:")} {usedBy.get(current.alias)!.map((c) => c.name).join(", ")}</p>
                )}
                <div className="actions">
                  {current && (
                    <button disabled={busy} className="danger" onClick={() => void del()}>
                      <Trash2 size={14} />  {t("Delete")} </button>
                  )}
                  {current && (
                    <button onClick={() => void test()} disabled={busy || dirty} title={dirty ? t("Save first") : t("Log in with agent / key")}>
                      <Zap size={14} />  {t("Test login")} </button>
                  )}
                  {current && <div className="ssh-terminal-actions">
                    <label className="connection-label" htmlFor={id + "terminal"}>{t("Terminal application")}</label>
                    <select {...field("terminal")} disabled={busy} aria-label={t("Terminal application")} value={settings.sshTerminal} onChange={(e) => updateSettings({ sshTerminal: e.target.value as typeof settings.sshTerminal })}>
                      <option value="terminal">Terminal</option>
                      <option value="iterm">iTerm2</option>
                    </select>
                    <button onClick={() => void openTerminal()} disabled={busy || dirty} title={dirty ? t("Save first") : t("Open SSH in terminal")}>
                      <SquareTerminal size={14} /> {t("Connect")}
                    </button>
                  </div>}
                  <span className="spacer" />
                  <button className="primary" disabled={busy || !dirty || loadFailed} onClick={() => void save()}>
                    <Save size={14} /> {sel === "" ? t("Add host") : t("Save")}
                  </button>
                </div>
              </>
            ) : (
              !loadFailed && !busy && <div className="grid-empty muted">{t("Pick a host, or add one.")}</div>
            )}
          </section>
    </Modal>
  );
}
