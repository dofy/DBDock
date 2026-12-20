import { Modal } from "./Modal";
import { t, tf } from "../i18n";
import { Menu } from "./Menu";
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "../invoke";
import { useFeedbackDialog } from "./FeedbackDialog";
import { useConnectionAction, useFieldError } from "./connectionActions";
import { configurationFields } from "../connectionHealth";
import { isImeKey } from "../layers";
import { ArrowRight, BookUser, ClipboardPaste, Server } from "lucide-react";

interface SshHost {
  alias: string;
  hostName: string | null;
  user: string | null;
  port: number | null;
  identityFile: string | null;
}
import { DbIcon } from "./DbIcon";
import { api, blankConnection, DEFAULT_PORT, isSql, isTunnelable, ENV_LABEL, ENVS, KIND_LABEL, type ConnectionConfig, type Kind, type SecretsInput } from "../api";
import { FolderOpen, Save, Zap } from "lucide-react";

interface Props {
  initial?: ConnectionConfig;
  /** Group for a new connection. */
  initialGroup?: string;
  fromUrl?: boolean;
  groups: string[];
  onClose: () => void;
  onSaved: (c: ConnectionConfig) => void;
}

const KINDS: Kind[] = ["mysql", "postgres", "sqlite", "redis", "mongodb", "d1"];
// The store normalizes "/" to the empty path, so it cannot be a saved group.
const NEW_GROUP = "/";

// Auto and explicit files both use key authentication. Preserve an explicit
// clear ("") only for the active field. Omission lets edits reuse saved values.
function activeSecrets(input: SecretsInput, auth?: ConnectionConfig["ssh"]["auth"]): SecretsInput {
  const result: SecretsInput = {};
  if (input.password !== undefined) result.password = input.password;
  if (auth === "password" && input.sshPassword !== undefined) result.sshPassword = input.sshPassword;
  if (auth === "key" && input.sshPassphrase !== undefined) result.sshPassphrase = input.sshPassphrase;
  return result;
}

export function ConnectionForm({ initial, initialGroup, fromUrl = false, groups, onClose, onSaved }: Props) {
  const editing = !!initial?.id;
  const [c, setC] = useState<ConnectionConfig>(initial ?? { ...blankConnection(), group: initialGroup ?? "" });
  const original = useRef(c);
  // Secrets are never read back from the keychain into the form.
  const [secrets, setSecrets] = useState<SecretsInput>({});
  const { busy, pending, run, error, setError, errorRef } = useConnectionAction();
  const { id, field, error: issue, invalid, clear } = useFieldError();
  const [result, setResult] = useState("");
  const { ask } = useFeedbackDialog();
  const [showUrl, setShowUrl] = useState(fromUrl);
  const [url, setUrl] = useState("");
  const urlId = useId();
  const groupId = useId();
  const [newGroup, setNewGroup] = useState(false);
  const missingGroupName = newGroup && !c.group.split("/").some(part => part.trim());

  const toggleUrl = async () => {
    if (showUrl && url && !await ask(t("Discard unsaved changes?"), { kind: "danger", okLabel: t("Discard") })) return;
    if (showUrl) setUrl("");
    setShowUrl(!showUrl);
  };

  const applyUrl = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !url.trim()) return;
    void run("parse", async () => {
      const { config, password } = await api.parseConnectionUrl(url);
      setC((current) => ({
        ...config,
        name: current.name.trim() ? current.name : config.name,
        group: current.group, env: current.env, color: current.color,
        sqlProtection: current.sqlProtection, ssh: current.ssh,
      }));
      setSecrets((current) => ({ ...(isTunnelable(config.kind) ? current : {}), password: password ?? undefined }));
      setUrl("");
      setShowUrl(false);
    });
  };

  const set = <K extends keyof ConnectionConfig>(k: K, v: ConnectionConfig[K]) => setC((p) => ({ ...p, [k]: v }));
  const setSsh = <K extends keyof ConnectionConfig["ssh"]>(k: K, v: ConnectionConfig["ssh"][K]) =>
    setC((p) => ({ ...p, ssh: { ...p.ssh, [k]: v } }));

  const changeKind = (kind: Kind) => {
    const b = blankConnection(kind);
    if (!isTunnelable(kind)) setSecrets((s) => activeSecrets(s));
    setC((p) => ({ ...p, kind, mcpAccess: "off", port: DEFAULT_PORT[kind], user: p.user || b.user, host: kind === "sqlite" || kind === "d1" ? "" : p.host || b.host }));
  };

  const pickFile = async () => {
    const f = await open({ multiple: false, filters: [{ name: "SQLite", extensions: ["sqlite", "sqlite3", "db", "db3"] }, { name: t("All"), extensions: ["*"] }] });
    if (typeof f === "string") {
      set("file", f);
      if (!c.name) set("name", f.split("/").pop() ?? f);
    }
  };

  const [hosts, setHosts] = useState<SshHost[]>([]);
  const [hostMenu, setHostMenu] = useState<HTMLButtonElement | null>(null);
  const [hostState, setHostState] = useState<"loading" | "error" | "ready">("loading");
  const loadHosts = () => {
    setHostState("loading");
    invoke<SshHost[]>("ssh_config_hosts").then(list => {
      setHosts(list);
      setHostState("ready");
    }).catch(() => setHostState("error"));
  };
  useEffect(loadHosts, []);
  const alias = hosts.find((h) => h.alias === c.ssh.host.trim());
  const isAlias = !!alias;
  // A raw host/user that some ~/.ssh/config alias already describes (e.g. after an import).
  const suggest = !alias && c.ssh.host.trim()
    ? hosts.find((h) => h.hostName === c.ssh.host.trim() && (!c.ssh.user || !h.user || h.user === c.ssh.user) && (h.port ?? 22) === (c.ssh.port || 22))
    : undefined;
  const pickAlias = (h: SshHost) => {
    setHostMenu(null);
    setSecrets((s) => activeSecrets(s, "key"));
    // Keep only what the form overrides; the rest comes from ~/.ssh/config at connect time.
    setC((p) => ({ ...p, ssh: { ...p.ssh, host: h.alias, user: p.ssh.user && p.ssh.user !== h.user ? p.ssh.user : "", port: 22, auth: "key", keyPath: "" } }));
    setWantFile(false);
  };

  // "auto" = key auth without a file (agent, ~/.ssh/config, defaults).
  const [wantFile, setWantFile] = useState(!!c.ssh.keyPath);
  const keyMode = c.ssh.auth === "password" ? "password" : wantFile || c.ssh.keyPath ? "file" : "auto";
  const chooseKeyMode = (m: "auto" | "file" | "password") => {
    const auth = m === "password" ? "password" : "key";
    setSecrets((s) => activeSecrets(s, auth));
    setWantFile(m === "file");
    setC((p) => ({ ...p, ssh: { ...p.ssh, auth, keyPath: m === "file" ? p.ssh.keyPath : "" } }));
  };

  const pickKey = async () => {
    const f = await open({ multiple: false, defaultPath: "~/.ssh" });
    if (typeof f === "string") setSsh("keyPath", f);
  };

  const named = (): ConnectionConfig => ({
    ...c,
    name:
      c.name.trim() ||
      (c.kind === "sqlite" ? c.file.split("/").pop() || "SQLite" : c.kind === "d1" ? `D1 ${c.database.slice(0, 8)}` : `${c.host}:${c.port}`),
  });

  useLayoutEffect(() => {
    setResult("");
    setError("");
    clear();
  }, [c, url, secrets, keyMode]);

  const submit = (action: "test" | "save") => {
    if (busy || url.trim()) return;
    if (missingGroupName) return invalid("path", t("Enter a group name."));
    const problem = configurationFields(c)[0];
    if (problem) return invalid(problem.field, t(problem.message));
    if (network && c.ssh.enabled && keyMode === "file" && !c.ssh.keyPath.trim()) {
      return invalid("keyPath", t("Choose a key file."));
    }
    setResult("");
    const input = activeSecrets(secrets, network && c.ssh.enabled ? c.ssh.auth : undefined);
    void run(action, async () => {
      if (action === "save") onSaved(await api.saveConnection(named(), input));
      else {
        const version = await api.testConnection(named(), input);
        setResult(tf("Connected · {version}", { version }));
      }
    });
  };
  const fieldError = (...keys: string[]) => issue && keys.includes(issue.field) &&
    <div id={id + "-error"} className="field-error" role="alert">{issue.message}</div>;

  const pwPlaceholder = editing ? t("unchanged (saved in Keychain)") : "";
  // Only an omitted field for the original active SSH method can inherit a saved value.
  const sameSshAuth = editing && isTunnelable(initial.kind) && initial.ssh.enabled && initial.ssh.auth === c.ssh.auth;
  const network = isTunnelable(c.kind);
  const mongoUri = c.kind === "mongodb" && /^mongodb(?:\+srv)?:\/\//i.test(c.host.trim());

  return (
    <Modal className="connection-form" bodyClassName="connection-form-body" footerClassName="connection-form-actions"
      title={editing ? t("Edit connection") : t("New connection")} onClose={onClose} busy={busy}
      dirty={!!url || Object.values(secrets).some(value => value !== undefined) || JSON.stringify(c) !== JSON.stringify(original.current)}
      footer={dismiss => <>
          <button onClick={() => submit("test")} disabled={busy || !!url.trim()}>
            <Zap size={14} />{t(pending === "test" ? "Testing…" : "Test")} </button>
          <span className="spacer" />
          <button onClick={dismiss} disabled={busy}>{t("Cancel")}</button>
          <button className="primary" onClick={() => submit("save")} disabled={busy || missingGroupName || !!url.trim()}>
            <Save size={14} />{t(pending === "save" ? "Saving…" : "Save")} </button>
      </>}>
        <fieldset className="connection-fields" disabled={busy}>
        {!editing && <div className="connection-url">
          <button type="button" aria-expanded={showUrl} aria-controls={urlId} disabled={busy}
            onClick={() => void toggleUrl()}>
            <ClipboardPaste size={14} />{t("Paste connection URL…")}
          </button>
          {showUrl && <form id={urlId} className="connection-url-input" onSubmit={applyUrl}>
            <label className="connection-label" htmlFor={id + "url"}>{t("Connection URL")}</label>
            <input {...field("url")} onKeyDown={e => { if (e.key === "Enter" && (isImeKey(e.nativeEvent) || e.repeat)) e.preventDefault(); }} aria-label={t("Connection URL")} type="text" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)}
              placeholder="postgres://user@localhost:5432/app" autoComplete="off" autoCorrect="off" autoCapitalize="none"
              spellCheck={false} data-initial-focus autoFocus={!fromUrl} disabled={busy} />
            <button type="submit" disabled={busy || !url.trim()}>{t("Apply URL")}</button>
          </form>}
          {!!url.trim() && <div className="hint" role="status">{t("Apply or clear the URL before testing or saving.")}</div>}
        </div>}
        <div className="kind-picker" role="group" aria-label={t("Database")}>
          {KINDS.map((k) => (
            <button key={k} aria-pressed={c.kind === k} className={`kind-btn ${c.kind === k ? "active" : ""}`} onClick={() => changeKind(k)}>
              <DbIcon kind={k} size={28} />
              {KIND_LABEL[k]}
            </button>
          ))}
        </div>

        <div className="form">
          <label htmlFor={id + "name"}>{t("Name")}</label>
          <input {...field("name")} data-initial-focus aria-label={t("Name")} value={c.name} onChange={(e) => set("name", e.target.value)} placeholder={t("optional")} />

          <span id={id + "env"}>{t("Environment")}</span>
          <div className="env-picker" role="group" aria-labelledby={id + "env"}>
            <button className={`env-opt env-none ${!c.env ? "on" : ""}`} aria-pressed={!c.env} onClick={() => set("env", "")}>
               {t("none")} </button>
            {ENVS.map((e) => (
              <button key={e} className={`env-opt env-${e} ${c.env === e ? "on" : ""}`} aria-pressed={c.env === e} onClick={() => set("env", e)}>
                {t(ENV_LABEL[e])}
              </button>
            ))}
          </div>
          {isSql(c.kind) && <>
            <label htmlFor="mcp-access">{t("MCP access")}</label>
            <select id="mcp-access" value={c.mcpAccess ?? "off"} onChange={(e) => set("mcpAccess", e.target.value as ConnectionConfig["mcpAccess"])}>
              <option value="off">{t("Off")}</option>
              <option value="schema">{t("Schema and SQL drafts")}</option>
              <option value="read" disabled={c.sqlProtection === "browseOnly"}>{c.kind === "d1" ? t("Schema, plans and drafts") : t("Read-only queries")}</option>
            </select>
            <label htmlFor="sql-protection">{t("SQL protection")}</label>
            <select id="sql-protection" value={c.sqlProtection ?? "automatic"} onChange={(e) => {
              const mode = e.target.value as ConnectionConfig["sqlProtection"];
              setC(current => ({
                ...current, sqlProtection: mode,
                mcpAccess: mode === "browseOnly" && current.mcpAccess === "read" ? "schema" : current.mcpAccess,
              }));
            }}>
              <option value="automatic">{t("Automatic (protect production)")}</option>
              <option value="confirm">{t("Confirm risky SQL and edits")}</option>
              <option value="browseOnly">{t("Browse only")}</option>
            </select>
          </>}
          <label htmlFor={groupId}>{t("Group")}</label>
          <select id={groupId} className="connection-group" value={newGroup ? NEW_GROUP : c.group}
            onChange={(e) => {
              const path = e.target.value;
              setNewGroup(path === NEW_GROUP);
              set("group", path === NEW_GROUP ? "" : path);
            }}>
            <option value="">{t("Ungrouped")}</option>
            {!newGroup && c.group && !groups.includes(c.group) && <option value={c.group}>{c.group}</option>}
            {groups.map(path => <option key={path} value={path}>{path}</option>)}
            <option value={NEW_GROUP}>{t("New group")}…</option>
          </select>
          {newGroup && <>
            <label htmlFor={id + "path"}>{t("Group path")}</label>
            <input {...field("path")} aria-invalid={missingGroupName} aria-describedby={missingGroupName ? id + "-error" : undefined} autoFocus value={c.group} onChange={(e) => set("group", e.target.value)}
              placeholder="Work / Staging" spellCheck={false} />
            {missingGroupName && <div className="field-error" role="alert" id={id + "-error"}>{t("Enter a group name.")}</div>}
          </>}

          {c.kind === "d1" ? (
            <>
              <label htmlFor={id + "account"}>{t("Account ID")}</label>
              <input {...field("account")} value={c.cfAccountId} onChange={(e) => set("cfAccountId", e.target.value.trim())} placeholder="dash.cloudflare.com → Workers & Pages → Account ID" spellCheck={false} />
              {fieldError("account")}
              <label htmlFor={id + "database"}>{t("Database ID")}</label>
              <input {...field("database")} value={c.database} onChange={(e) => set("database", e.target.value.trim())} placeholder={t("UUID, see `wrangler d1 list` or wrangler.jsonc")} spellCheck={false} />
              {fieldError("database")}
              <label htmlFor={id + "token"}>{t("API token")}</label>
              <input {...field("token")}
                type="password"
                value={secrets.password ?? ""}
                onChange={(e) => setSecrets((s) => ({ ...s, password: e.target.value }))}
                placeholder={editing ? t("unchanged (saved in Keychain)") : t("token with D1 Edit permission")}
              />
              <p className="hint">{t("Queries go through the Cloudflare REST API. D1 cannot cancel a running query.")}</p>
            </>
          ) : network ? (
            <>
              <label htmlFor={id + "host"}>{t("Host")}</label>
              <div className="row">
                <input {...field("host")}
                  value={c.host}
                  onChange={(e) => set("host", e.target.value)}
                  placeholder={c.kind === "mongodb" ? "127.0.0.1, or a mongodb:// / mongodb+srv:// URI" : "127.0.0.1"}
                  spellCheck={false}
                />
                {!mongoUri && <input {...field("port")} className="port" type="number" value={c.port || ""} onChange={(e) => set("port", Number(e.target.value))} />}
              </div>
              {!mongoUri && <label className="connection-label" htmlFor={id + "port"}>{t("Port")}</label>}
              {fieldError("port", "host")}
              {c.kind === "postgres" && c.port === 6543 && /\.pooler\.supabase\.com\.?$/i.test(c.host.trim()) && (
                <p className="hint">{t("Supabase uses transaction pooling on port 6543. Use port 5432 for session settings, prepared statements and query cancellation.")}</p>
              )}
              <label htmlFor={id + "user"}>{t("User")}</label>
              <input {...field("user")} value={c.user} onChange={(e) => set("user", e.target.value)} placeholder={c.kind === "redis" ? t("default (ACL user, optional)") : ""} />
              <label htmlFor={id + "password"}>{t("Password")}</label>
              <input {...field("password")}
                type="password"
                value={secrets.password ?? ""}
                onChange={(e) => setSecrets((s) => ({ ...s, password: e.target.value }))}
                placeholder={pwPlaceholder}
              />
              {c.kind === "redis" ? (
                <>
                  <label htmlFor={id + "redisDb"}>{t("Database")}</label>
                  <input {...field("redisDb")} type="number" min={0} value={c.redisDb} onChange={(e) => set("redisDb", Number(e.target.value))} />
                  {fieldError("redisDb")}
                </>
              ) : c.kind === "mongodb" ? (
                !mongoUri && (
                  <>
                    <label htmlFor={id + "database"}>{t("Database")}</label>
                    <input {...field("database")} value={c.database} onChange={(e) => set("database", e.target.value)} placeholder={t("default database (optional)")} spellCheck={false} />
                    {fieldError("database")}
                    <label htmlFor={id + "options"}>{t("Options")}</label>
                    <input {...field("options")} value={c.options} onChange={(e) => set("options", e.target.value)} placeholder="authSource=admin&tls=true" spellCheck={false} />
                  </>
                )
              ) : (
                <>
                  <label htmlFor={id + "database"}>{t("Database")}</label>
                  <input {...field("database")} value={c.database} onChange={(e) => set("database", e.target.value)} placeholder={c.kind === "postgres" ? "postgres" : t("optional")} />
                  {fieldError("database")}
                </>
              )}
              {mongoUri && <p className="hint">{t("User and password above override the ones in the URI when filled. With SSH, use host and port instead of a URI.")}</p>}
            </>
          ) : (
            <>
              <label htmlFor={id + "file"}>{t("File")}</label>
              <div className="row">
                <input {...field("file")} value={c.file} onChange={(e) => set("file", e.target.value)} placeholder="/path/to/db.sqlite" />
                <button onClick={() => void run("file", pickFile)}><FolderOpen size={14} />{t("Choose…")}</button>
              </div>
              {fieldError("file")}
            </>
          )}
        </div>

        {network && (
          <section className={`ssh-card ${c.ssh.enabled ? "on" : ""}`}>
            <label htmlFor={id + "ssh"} className="ssh-head">
              <span className="switch">
                <input {...field("ssh")} type="checkbox" checked={c.ssh.enabled} onChange={(e) => {
                  setSsh("enabled", e.target.checked);
                  if (!e.target.checked) setSecrets((s) => activeSecrets(s));
                }} />
                <span />
              </span>
              <b>{t("Over SSH")}</b>
              <span className="muted small">
                {c.ssh.enabled ? (c.ssh.host ? `via ${c.ssh.user ? `${c.ssh.user}@` : ""}${c.ssh.host}${c.ssh.port && c.ssh.port !== 22 ? `:${c.ssh.port}` : ""}` : t("tunnel through a bastion / jump host")) : t("connect directly")}
              </span>
            </label>
            {c.ssh.enabled && (
              <div className="form ssh-body">
                <label htmlFor={id + "sshHost"}>{t("Server")}</label>
                <div className="row host-row">
                  <input {...field("sshHost")} value={c.ssh.host} onChange={(e) => setSsh("host", e.target.value)} placeholder={t("host, IP, or ~/.ssh/config alias")} spellCheck={false} />
                  <input {...field("sshPort")} className="port" type="number" value={c.ssh.port || ""} onChange={(e) => setSsh("port", Number(e.target.value))} placeholder="22" />
                  <button aria-haspopup="menu" aria-expanded={!!hostMenu} onClick={e => setHostMenu(hostMenu ? null : e.currentTarget)} disabled={!hosts.length} title={hostState === "loading" ? t("Loading…") : hostState === "error" ? t("Could not load SSH aliases.") : hosts.length ? t("Pick a Host from ~/.ssh/config") : t("No hosts in ~/.ssh/config")}>
                    <BookUser size={14} />  {t("Hosts")} </button>
                  {hostMenu && (
                    <Menu className="host-menu" anchor={hostMenu} label={t("Hosts")} onClose={() => setHostMenu(null)}>
                      {hosts.map((h) => (
                        <button role="menuitem" tabIndex={-1} key={h.alias} className={h.alias === c.ssh.host ? "on" : ""} onClick={() => pickAlias(h)}>
                          <Server size={14} />
                          <b>{h.alias}</b>
                          <span className="muted">
                            {h.user ? `${h.user}@` : ""}
                            {h.hostName ?? h.alias}
                            {h.port && h.port !== 22 ? `:${h.port}` : ""}
                          </span>
                        </button>
                      ))}
                    </Menu>
                  )}
                </div>
                <label className="connection-label" htmlFor={id + "sshPort"}>SSH {t("Port")}</label>
                {fieldError("sshPort", "sshHost")}
                {hostState === "error" && <div className="hint field-error" role="alert">
                  {t("Could not load SSH aliases.")} <button onClick={loadHosts}>{t("Retry")}</button>
                </div>}
                {alias && (
                  <p className="hint resolved">
                    <ArrowRight size={12} /> {c.ssh.user || alias.user || "?"}@{alias.hostName ?? alias.alias}:{c.ssh.port && c.ssh.port !== 22 ? c.ssh.port : (alias.port ?? 22)}
                    {alias.identityFile && keyMode === "auto" ? ` · key ${alias.identityFile}` : ""}  {t("— from ~/.ssh/config")} </p>
                )}
                {suggest && (
                  <p className="hint resolved">
                     {t("This is")} <b>{suggest.alias}</b>  {t("in ~/.ssh/config.")}{" "}
                    <button className="link" onClick={() => pickAlias(suggest)}>
                       {t("Use the alias")} </button>{" "}
                     {t("so later edits to the config apply here too.")} </p>
                )}
                <label htmlFor={id + "sshUser"}>{t("User")}</label>
                <input {...field("sshUser")} value={c.ssh.user} onChange={(e) => setSsh("user", e.target.value)} placeholder={isAlias ? t("from ~/.ssh/config") : t("user name")} spellCheck={false} />
                <span id={id + "auth"}>{t("Auth")}</span>
                <div className="seg" role="group" aria-labelledby={id + "auth"}>
                  <button aria-pressed={keyMode === "auto"} className={keyMode === "auto" ? "on" : ""} onClick={() => chooseKeyMode("auto")} title={t("ssh-agent, then IdentityFile from ~/.ssh/config, then ~/.ssh/id_*")}>
                    Agent / ~/.ssh
                  </button>
                  <button aria-pressed={keyMode === "file"} className={keyMode === "file" ? "on" : ""} onClick={() => chooseKeyMode("file")}>
                     {t("Key file")} </button>
                  <button aria-pressed={keyMode === "password"} className={keyMode === "password" ? "on" : ""} onClick={() => chooseKeyMode("password")}>
                     {t("Password")} </button>
                </div>
                {keyMode === "auto" && (
                  <p className="hint">{t("Tries ssh-agent, then IdentityFile from ~/.ssh/config, then ~/.ssh/id_ed25519, id_ecdsa, id_rsa.")}</p>
                )}
                {keyMode === "file" && (
                  <>
                    <label htmlFor={id + "keyPath"}>{t("Key file")}</label>
                    <div className="row">
                      <input {...field("keyPath")} value={c.ssh.keyPath} onChange={(e) => setSsh("keyPath", e.target.value)} placeholder="~/.ssh/id_ed25519" spellCheck={false} />
                      <button onClick={() => void run("key", pickKey)}><FolderOpen size={14} />{t("Choose…")}</button>
                    </div>
                    {fieldError("keyPath")}
                  </>
                )}
                {keyMode !== "password" && (
                  <>
                    <label htmlFor={id + "sshPassphrase"}>{t("Passphrase")}</label>
                    <input {...field("sshPassphrase")}
                      type="password"
                      value={secrets.sshPassphrase ?? ""}
                      onChange={(e) => setSecrets((s) => ({ ...s, sshPassphrase: e.target.value }))}
                      placeholder={sameSshAuth && secrets.sshPassphrase === undefined ? t("unchanged") : t("only if the key file is encrypted")}
                    />
                  </>
                )}
                {keyMode === "password" && (
                  <>
                    <label htmlFor={id + "sshPassword"}>{t("Password")}</label>
                    <input {...field("sshPassword")}
                      type="password"
                      value={secrets.sshPassword ?? ""}
                      onChange={(e) => setSecrets((s) => ({ ...s, sshPassword: e.target.value }))}
                      placeholder={sameSshAuth && secrets.sshPassword === undefined ? t("unchanged (saved in Keychain)") : t("Enter SSH password")}
                    />
                  </>
                )}
                <p className="hint">{t("Host and port above are reached from the SSH server, e.g. 127.0.0.1 for a database on that machine, or a private RDS endpoint.")}</p>
              </div>
            )}
          </section>
        )}
        </fieldset>
        {error && <div ref={errorRef} tabIndex={-1} className="status bad" role="alert">{error}</div>}
        {result && <div className="status ok" role="status">{result}</div>}
    </Modal>
  );
}
