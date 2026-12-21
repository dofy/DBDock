//! Saved connection configs (JSON on disk) and their secrets (OS keychain).

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

/// The legacy per-field entries and the consolidated vault share this service.
/// macOS may require authorization when legacy entries were written by another build.
const KEYRING_SERVICE: &str = "xyz.phpz.app.dbdock";

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Mysql,
    Postgres,
    Sqlite,
    Redis,
    /// Cloudflare D1 over the REST API: `cf_account_id` + `database` (the database UUID),
    /// API token as the password.
    D1,
    Mongodb,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SshAuth {
    #[default]
    Password,
    Key,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SshConfig {
    pub enabled: bool,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: SshAuth,
    /// Private key path; empty means try ~/.ssh/id_ed25519, id_ecdsa, id_rsa.
    pub key_path: String,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SqlProtection {
    #[default]
    Automatic,
    Confirm,
    BrowseOnly,
}

impl SqlProtection {
    pub fn effective(self, environment: &str) -> Self {
        match self {
            Self::Automatic if environment == "production" => Self::Confirm,
            mode => mode,
        }
    }

    pub fn check_execution(self, confirmed: bool) -> Result<()> {
        match self {
            Self::BrowseOnly => anyhow::bail!("This connection is in browse-only mode"),
            Self::Confirm if !confirmed => anyhow::bail!("Confirm this SQL operation first"),
            _ => Ok(()),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum McpAccess {
    #[default]
    Off,
    Schema,
    Read,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionConfig {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub kind: Kind,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub database: String,
    /// SQLite database file.
    #[serde(default)]
    pub file: String,
    #[serde(default)]
    pub redis_db: i64,
    /// Cloudflare account ID (D1 only).
    #[serde(default)]
    pub cf_account_id: String,
    /// Extra connection options as a query string, e.g. `authSource=admin&tls=true` (MongoDB).
    #[serde(default)]
    pub options: String,
    #[serde(default)]
    pub color: String,
    /// Environment tag: local, development, testing, staging, production, or empty.
    #[serde(default)]
    pub env: String,
    #[serde(default)]
    pub sql_protection: SqlProtection,
    #[serde(default)]
    pub mcp_access: McpAccess,
    /// Folder path shown in the list, e.g. "Acme / AI".
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub ssh: SshConfig,
}

impl ConnectionConfig {
    fn ssh_auth(&self) -> Option<SshAuth> {
        (self.ssh.enabled && !matches!(self.kind, Kind::Sqlite | Kind::D1)).then_some(self.ssh.auth)
    }

    pub(crate) fn mcp_enabled(&self) -> bool {
        self.mcp_access != McpAccess::Off && matches!(self.kind, Kind::Mysql | Kind::Postgres | Kind::Sqlite | Kind::D1)
    }

    pub(crate) fn mcp_queries(&self) -> bool {
        self.mcp_plans() && self.kind != Kind::D1
    }

    pub(crate) fn mcp_plans(&self) -> bool {
        self.mcp_enabled() && self.mcp_access == McpAccess::Read && self.sql_protection != SqlProtection::BrowseOnly
    }
}

/// Secrets sent from the UI. `None` keeps the stored value, `Some("")` deletes it.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SecretsInput {
    pub password: Option<String>,
    pub ssh_password: Option<String>,
    pub ssh_passphrase: Option<String>,
}

/// Resolved secrets used to open a connection.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Secrets {
    pub password: Option<String>,
    pub ssh_password: Option<String>,
    pub ssh_passphrase: Option<String>,
}

const FIELDS: [&str; 3] = ["password", "ssh_password", "ssh_passphrase"];

// A new item receives the current signed app's access identity. Keep the old
// item as a recovery copy because it may be bound to an ad-hoc build hash.
const OLD_VAULT_ACCOUNT: &str = "__dbdock_vault_v1";
const VAULT_ACCOUNT: &str = "__dbdock_vault_v2";

trait Credentials: Send + Sync {
    fn read(&self, account: &str) -> Result<Option<String>>;
    fn write(&self, account: &str, value: Option<&str>) -> Result<()>;
}

struct Keychain;
impl Credentials for Keychain {
    fn read(&self, account: &str) -> Result<Option<String>> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, account)
            .map_err(|e| anyhow::anyhow!("keychain unavailable: {e}"))?;
        match entry.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(anyhow::anyhow!("keychain read failed: {e}")),
        }
    }
    fn write(&self, account: &str, value: Option<&str>) -> Result<()> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, account)
            .map_err(|e| anyhow::anyhow!("keychain unavailable: {e}"))?;
        match value {
            Some(value) => entry.set_password(value)
                .map_err(|e| anyhow::anyhow!("keychain write failed: {e}")),
            None => match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(e) => Err(anyhow::anyhow!("keychain delete failed: {e}")),
            },
        }
    }
}

#[derive(Serialize, Deserialize, PartialEq, Eq, Debug)]
struct Vault {
    version: u32,
    secrets: BTreeMap<String, Secrets>,
}

impl SecretsInput {
    /// Only an unchanged, active method may inherit a saved SSH secret.
    /// On edits use the store's explicit clear so both backends drop stale
    /// fields, including values hidden by older versions of the form.
    fn scoped(&self, cfg: &ConnectionConfig, previous: Option<&ConnectionConfig>) -> Self {
        let auth = cfg.ssh_auth();
        let old = previous.and_then(ConnectionConfig::ssh_auth);
        let editing_ssh = previous.is_some() && (old.is_some() || auth.is_some()
            || self.ssh_password.is_some() || self.ssh_passphrase.is_some());
        let field = |method, value: &Option<String>| {
            if auth == Some(method) && (value.is_some() || old == auth) {
                value.clone()
            } else {
                editing_ssh.then(String::new)
            }
        };
        Self {
            password: self.password.clone(),
            ssh_password: field(SshAuth::Password, &self.ssh_password),
            ssh_passphrase: field(SshAuth::Key, &self.ssh_passphrase),
        }
    }

    fn as_array(&self) -> [&Option<String>; 3] {
        [&self.password, &self.ssh_password, &self.ssh_passphrase]
    }

    fn apply(&self, secrets: &mut Secrets) {
        for (value, target) in self.as_array().into_iter().zip([
            &mut secrets.password, &mut secrets.ssh_password, &mut secrets.ssh_passphrase,
        ]) {
            if let Some(value) = value {
                *target = (!value.is_empty()).then(|| value.clone());
            }
        }
    }
}

impl Secrets {
    fn retain_active_ssh(&mut self, cfg: &ConnectionConfig) {
        let auth = cfg.ssh_auth();
        if auth != Some(SshAuth::Password) { self.ssh_password = None; }
        if auth != Some(SshAuth::Key) { self.ssh_passphrase = None; }
    }
}

pub struct Store {
    path: PathBuf,
    lock: Mutex<()>,
    credentials: Box<dyn Credentials>,
}

struct StoreGuard<'a> {
    _mutex: std::sync::MutexGuard<'a, ()>,
    #[cfg(unix)]
    _file: std::fs::File,
}

/// Remove userinfo passwords without parsing the host list as a URL (MongoDB URIs
/// can contain multiple hosts). Never include the original URI in errors.
pub fn strip_mongo_password(cfg: &mut ConnectionConfig) -> Result<Option<String>> {
    if cfg.kind != Kind::Mongodb { return Ok(None); }
    let Some((scheme, rest)) = cfg.host.split_once("://") else { return Ok(None) };
    if scheme != "mongodb" && scheme != "mongodb+srv" { return Ok(None); }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    let Some((userinfo, hosts)) = authority.rsplit_once('@') else { return Ok(None) };
    let Some((user, password)) = userinfo.split_once(':') else { return Ok(None) };
    let password = url::form_urlencoded::parse(format!("x={}", password.replace('+', "%2B")).as_bytes())
        .next().map(|(_, v)| v.into_owned()).unwrap_or_default();
    let sanitized = format!("{scheme}://{user}@{hosts}{}", &rest[end..]);
    // The form's default name can contain the original host verbatim.
    cfg.name = cfg.name.replace(&cfg.host, &sanitized);
    cfg.host = sanitized;
    Ok(Some(password))
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Self { path: dir.join("connections.json"), lock: Mutex::new(()), credentials: Box::new(Keychain) }
    }

    fn acquire(&self) -> Result<StoreGuard<'_>> {
        let mutex = self.lock.lock().map_err(|_| anyhow::anyhow!("connection store lock poisoned"))?;
        #[cfg(unix)]
        let file = {
            use std::os::fd::AsRawFd;
            let dir = self.path.parent().context("connection store has no parent")?;
            std::fs::create_dir_all(dir)?;
            let file = std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(dir.join("connections.lock"))?;
            // Closing this descriptor releases the advisory process lock.
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) } != 0 {
                return Err(std::io::Error::last_os_error().into());
            }
            file
        };
        Ok(StoreGuard { _mutex: mutex, #[cfg(unix)] _file: file })
    }

    pub fn list(&self) -> Result<Vec<ConnectionConfig>> {
        let _guard = self.acquire()?;
        self.list_locked()
    }

    fn read_configs(&self) -> Result<Vec<ConnectionConfig>> {
        if !self.path.exists() {
            return Ok(vec![]);
        }
        let text = std::fs::read_to_string(&self.path)
            .with_context(|| format!("read {}", self.path.display()))?;
        serde_json::from_str(&text).with_context(|| format!("parse {}", self.path.display()))
    }

    fn list_locked(&self) -> Result<Vec<ConnectionConfig>> {
        let mut list = self.read_configs()?;
        let mut updates = Vec::new();
        for cfg in &mut list {
            if let Some(password) = strip_mongo_password(cfg)? {
                updates.push((cfg.id.clone(), SecretsInput { password: Some(password), ..Default::default() }));
            }
        }
        if !updates.is_empty() { self.write_with_secrets(&list, &updates)?; }
        Ok(list)
    }

    fn write(&self, list: &[ConnectionConfig]) -> Result<()> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = self.path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        std::fs::write(&tmp, serde_json::to_string_pretty(list)?)?;
        std::fs::rename(&tmp, &self.path)?;
        Ok(())
    }

    /// Read without migrating. A preview needs no writes, and a save must
    /// apply its edits before publishing a copy of an old recovery vault.
    fn vault_snapshot(&self) -> Result<Option<(Vault, String, bool)>> {
        let (raw, legacy) = match self.credentials.read(VAULT_ACCOUNT)? {
            Some(raw) => (raw, false),
            None => match self.credentials.read(OLD_VAULT_ACCOUNT)? {
                Some(raw) => (raw, true),
                None => return Ok(None),
            },
        };
        let vault: Vault = serde_json::from_str(&raw).context("invalid credential vault")?;
        anyhow::ensure!(vault.version == 1, "unsupported credential vault version");
        Ok(Some((vault, raw, legacy)))
    }

    fn vault(&self) -> Result<Option<Vault>> {
        let Some((vault, raw, legacy)) = self.vault_snapshot()? else { return Ok(None) };
        if legacy {
            // Never delete the old item or fall back to stale per-connection secrets.
            self.credentials.write(VAULT_ACCOUNT, Some(&raw)).context("credential vault migration failed")?;
            let verified = self.credentials.read(VAULT_ACCOUNT).and_then(|copy| match copy {
                Some(copy) if copy == raw => Ok(()),
                _ => Err(anyhow::anyhow!("credential vault copy verification failed")),
            });
            if let Err(error) = verified {
                if let Err(cleanup) = self.credentials.write(VAULT_ACCOUNT, None) {
                    anyhow::bail!("{error:#}; incomplete credential vault cleanup failed: {cleanup}");
                }
                return Err(error);
            }
        }
        Ok(Some(vault))
    }

    fn legacy_secrets(&self, id: &str) -> Result<Secrets> {
        self.legacy_fields(id, [true; 3])
    }

    fn legacy_fields(&self, id: &str, needs: [bool; 3]) -> Result<Secrets> {
        let read = |i: usize| if needs[i] {
            self.credentials.read(&format!("{id}:{}", FIELDS[i]))
        } else { Ok(None) };
        Ok(Secrets { password: read(0)?, ssh_password: read(1)?, ssh_passphrase: read(2)? })
    }

    fn save_vault(&self, vault: &Vault) -> Result<()> {
        let raw = serde_json::to_string(vault)?;
        self.credentials.write(VAULT_ACCOUNT, Some(&raw))?;
        anyhow::ensure!(self.credentials.read(VAULT_ACCOUNT)? == Some(raw), "credential vault verification failed");
        Ok(())
    }

    /// Called under the store lock. Legacy entries remain untouched even on success.
    fn migrate_vault(&self, configs: &[ConnectionConfig], ids: Option<&[String]>) -> Result<Vault> {
        let mut vault = self.vault()?.unwrap_or_else(|| Vault { version: 1, secrets: BTreeMap::new() });
        let mut changed = false;
        for config in configs.iter().filter(|c| ids.is_none_or(|ids| ids.contains(&c.id))) {
            if !vault.secrets.contains_key(&config.id) {
                let mut saved = self.legacy_secrets(&config.id)?;
                saved.retain_active_ssh(config);
                vault.secrets.insert(config.id.clone(), saved);
                changed = true;
            }
        }
        if changed { self.save_vault(&vault)?; }
        Ok(vault)
    }

    /// A draft must never clean up or migrate credentials, even when testing fails.
    pub fn preview_secrets(&self, cfg: &ConnectionConfig, input: &SecretsInput) -> Result<Secrets> {
        let _guard = self.acquire()?;
        let previous = if cfg.id.is_empty() { None } else {
            self.read_configs()?.into_iter().find(|c| c.id == cfg.id)
        };
        let input = input.scoped(cfg, previous.as_ref());
        let mut secrets = Secrets::default();
        let needs = [
            input.password.is_none(),
            cfg.ssh_auth() == Some(SshAuth::Password) && input.ssh_password.is_none(),
            cfg.ssh_auth() == Some(SshAuth::Key) && input.ssh_passphrase.is_none(),
        ];
        if previous.is_some() && needs.contains(&true) {
            secrets = match self.vault_snapshot()?.and_then(|(mut v, _, _)| v.secrets.remove(&cfg.id)) {
                Some(saved) => saved,
                None => self.legacy_fields(&cfg.id, needs)?,
            };
        }
        input.apply(&mut secrets);
        secrets.retain_active_ssh(cfg);
        Ok(secrets)
    }

    fn saved_secrets_locked(&self, cfg: &ConnectionConfig) -> Result<Secrets> {
        let mut vault = self.migrate_vault(std::slice::from_ref(cfg), None)?;
        let mut saved = vault.secrets.remove(&cfg.id).unwrap_or_default();
        saved.retain_active_ssh(cfg);
        Ok(saved)
    }

    /// Read the route and its credentials together. A queued attempt may have
    /// expired while another process held the store lock or a Keychain prompt.
    pub(crate) fn session_connection(&self, id: &str, still_needed: impl Fn() -> bool) -> Result<(ConnectionConfig, Secrets)> {
        let _guard = self.acquire()?;
        anyhow::ensure!(still_needed(), "connection cancelled");
        let cfg = self.list_locked()?.into_iter().find(|c| c.id == id)
            .with_context(|| format!("connection {id} not found"))?;
        let secrets = if cfg.kind == Kind::Sqlite { Secrets::default() }
            else {
                anyhow::ensure!(still_needed(), "connection cancelled");
                self.saved_secrets_locked(&cfg)?
            };
        Ok((cfg, secrets))
    }

    /// Snapshot the route, authorization and credentials under the same store lock.
    pub(crate) fn mcp_connection(&self, id: &str, query: bool, explain: bool) -> Result<(ConnectionConfig, Secrets)> {
        let _guard = self.acquire()?;
        let cfg = self.list_locked()?.into_iter().find(|c| c.id == id && c.mcp_enabled())
            .context("Connection is unavailable to MCP")?;
        anyhow::ensure!(!query || cfg.mcp_queries(), "Read-only queries are disabled for this connection");
        anyhow::ensure!(!explain || cfg.mcp_plans(), "Estimated plans are disabled for this connection");
        let secrets = if cfg.kind == Kind::Sqlite { Secrets::default() }
            else { self.saved_secrets_locked(&cfg)? };
        Ok((cfg, secrets))
    }

    /// Take a consistent snapshot while preventing concurrent credential updates.
    pub fn export_snapshot(&self, include_secrets: bool, ids: Option<&[String]>) -> Result<(Vec<ConnectionConfig>, BTreeMap<String, Secrets>)> {
        let _guard = self.acquire()?;
        let configs = self.list_locked()?;
        let mut secrets = if include_secrets { self.migrate_vault(&configs, ids)?.secrets } else { BTreeMap::new() };
        let mut configs = configs;
        for cfg in &mut configs {
            cfg.mcp_access = McpAccess::Off;
            if let Some(saved) = secrets.get_mut(&cfg.id) { saved.retain_active_ssh(cfg); }
        }
        Ok((configs, secrets))
    }

    fn write_with_secrets(&self, list: &[ConnectionConfig], updates: &[(String, SecretsInput)]) -> Result<()> {
        if !updates.iter().any(|(_, input)| input.as_array().iter().any(|value| value.is_some())) {
            return self.write(list);
        }
        let (mut vault, previous_vault) = match self.vault_snapshot()? {
            Some((vault, raw, legacy)) => (Some(vault), (!legacy).then_some(raw)),
            None => (None, None),
        };
        let mut fields = BTreeMap::new();
        for (id, input) in updates {
            if !input.as_array().iter().any(|value| value.is_some()) { continue; }
            let config = if input.ssh_password.is_some() || input.ssh_passphrase.is_some() {
                list.iter().find(|c| c.id == *id)
            } else { None };
            if let Some(vault) = &mut vault {
                if !vault.secrets.contains_key(id) {
                    vault.secrets.insert(id.clone(), self.legacy_secrets(id)?);
                }
                let saved = vault.secrets.entry(id.clone()).or_default();
                input.apply(saved);
                if let Some(cfg) = config { saved.retain_active_ssh(cfg); }
            }
            for (field, value) in FIELDS.iter().zip(input.as_array()) {
                let Some(value) = value else { continue };
                // Migration can leave per-field copies behind. Only an SSH
                // clear on the edited profile should also remove such a copy.
                let clear_copy = value.is_empty() && *field != FIELDS[0] && config.is_some();
                if vault.is_none() || clear_copy {
                    fields.insert(format!("{id}:{field}"), (!value.is_empty()).then_some(value.as_str()));
                }
            }
        }
        // Read before changing anything. Write replacements before removals,
        // then commit the config with the existing atomic rename.
        let mut changes = Vec::new();
        for (account, value) in fields {
            let old = self.credentials.read(&account)?;
            if old.as_deref() != value { changes.push((account, old, value)); }
        }
        changes.sort_by_key(|(_, _, value)| value.is_none());
        let mut previous = Vec::new();
        let result = (|| -> Result<()> {
            if let Some(vault) = vault {
                previous.push((VAULT_ACCOUNT.to_owned(), previous_vault));
                self.save_vault(&vault)?;
            }
            for (account, old, value) in changes {
                self.credentials.write(&account, value)?;
                previous.push((account, old));
            }
            self.write(list)
        })();
        if let Err(error) = result {
            let mut rollback_errors = Vec::new();
            for (account, old) in previous.into_iter().rev() {
                if let Err(e) = self.credentials.write(&account, old.as_deref()) { rollback_errors.push(e.to_string()); }
            }
            if !rollback_errors.is_empty() { anyhow::bail!("{error:#}; Keychain rollback failed: {}", rollback_errors.join("; ")); }
            return Err(error);
        }
        Ok(())
    }

    pub fn get(&self, id: &str) -> Result<ConnectionConfig> {
        self.list()?
            .into_iter()
            .find(|c| c.id == id)
            .with_context(|| format!("connection {id} not found"))
    }

    pub fn save(&self, mut cfg: ConnectionConfig, secrets: &SecretsInput) -> Result<ConnectionConfig> {
        let _guard = self.acquire()?;
        if cfg.id.is_empty() {
            cfg.id = uuid::Uuid::new_v4().to_string();
        }
        let mut list = self.list_locked()?;
        cfg.group = crate::groups::normalize(&cfg.group);
        let mut secrets = secrets.clone();
        if let Some(password) = strip_mongo_password(&mut cfg)? {
            if secrets.password.is_none() { secrets.password = Some(password); }
        }
        let previous = list.iter_mut().find(|c| c.id == cfg.id);
        let secrets = secrets.scoped(&cfg, previous.as_deref());
        match previous {
            Some(slot) => *slot = cfg.clone(),
            None => list.push(cfg.clone()),
        }
        self.write_with_secrets(&list, &[(cfg.id.clone(), secrets)])?;
        Ok(cfg)
    }

    /// Import configs without supplying credentials.
    #[cfg(test)]
    pub fn upsert_many(&self, items: Vec<ConnectionConfig>) -> Result<(usize, usize)> {
        self.upsert_with_secrets(items.into_iter().map(|c| (c, SecretsInput::default())).collect())
    }

    pub fn upsert_with_secrets(&self, items: Vec<(ConnectionConfig, SecretsInput)>) -> Result<(usize, usize)> {
        let _guard = self.acquire()?;
        let mut list = self.list_locked()?;
        let (mut added, mut updated) = (0, 0);
        let mut updates = Vec::new();
        for (mut cfg, mut secrets) in items {
            // Imports, including replacements by ID, require a fresh local grant.
            cfg.mcp_access = McpAccess::Off;
            if let Some(password) = strip_mongo_password(&mut cfg)? {
                if secrets.password.is_none() { secrets.password = Some(password); }
            }
            let previous = list.iter_mut().find(|c| c.id == cfg.id);
            updates.push((cfg.id.clone(), secrets.scoped(&cfg, previous.as_deref())));
            match previous {
                Some(slot) => {
                    *slot = cfg;
                    updated += 1;
                }
                None => {
                    list.push(cfg);
                    added += 1;
                }
            }
        }
        self.write_with_secrets(&list, &updates)?;
        Ok((added, updated))
    }

    /// Apply `f` to every connection's group; `Some(new)` replaces it. Returns how many changed.
    pub fn update_groups(&self, f: impl Fn(&str) -> Option<String>) -> Result<usize> {
        let _guard = self.acquire()?;
        let mut list = self.list_locked()?;
        let mut n = 0;
        for c in list.iter_mut() {
            if let Some(g) = f(&crate::groups::normalize(&c.group)) {
                if g != c.group {
                    c.group = g;
                    n += 1;
                }
            }
        }
        self.write(&list)?;
        Ok(n)
    }

    pub fn move_to_group(&self, ids: &[String], group: &str) -> Result<usize> {
        let _guard = self.acquire()?;
        let group = crate::groups::normalize(group);
        let mut list = self.list_locked()?;
        let mut n = 0;
        for c in list.iter_mut().filter(|c| ids.contains(&c.id)) {
            c.group = group.clone();
            n += 1;
        }
        self.write(&list)?;
        Ok(n)
    }

    pub fn delete(&self, id: &str) -> Result<()> {
        let _guard = self.acquire()?;
        let mut list = self.list_locked()?;
        list.retain(|c| c.id != id);
        self.write_with_secrets(&list, &[(id.to_string(), SecretsInput {
            password: Some(String::new()), ssh_password: Some(String::new()), ssh_passphrase: Some(String::new()),
        })])
    }
}

pub fn expand_tilde(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[derive(Default)]
    struct MemoryCredentials {
        values: Mutex<BTreeMap<String, String>>,
        reads: Mutex<Vec<String>>,
        writes: Mutex<Vec<(String, bool)>>,
        fail_read: Mutex<Option<String>>,
        fail_write: Mutex<bool>,
        fail_delete: Mutex<Option<String>>,
    }

    impl Credentials for Arc<MemoryCredentials> {
        fn read(&self, account: &str) -> Result<Option<String>> {
            self.reads.lock().unwrap().push(account.to_string());
            if self.fail_read.lock().unwrap().as_deref() == Some(account) { anyhow::bail!("access denied"); }
            Ok(self.values.lock().unwrap().get(account).cloned())
        }
        fn write(&self, account: &str, value: Option<&str>) -> Result<()> {
            self.writes.lock().unwrap().push((account.into(), value.is_some()));
            if value.is_none() && self.fail_delete.lock().unwrap().as_deref() == Some(account) {
                anyhow::bail!("delete denied");
            }
            if *self.fail_write.lock().unwrap() { anyhow::bail!("write denied"); }
            let mut values = self.values.lock().unwrap();
            match value { Some(value) => { values.insert(account.into(), value.into()); }, None => { values.remove(account); } }
            Ok(())
        }
    }

    fn ssh_fixture(vault: bool) -> (Store, Arc<MemoryCredentials>, PathBuf, ConnectionConfig) {
        let (store, credentials, dir) = memory_store();
        let cfg = store.get("one").unwrap();
        credentials.values.lock().unwrap().extend([
            ("one:ssh_passphrase".into(), "stale".into()),
            ("two:ssh_password".into(), "other".into()),
        ]);
        if vault {
            let secrets = ["one", "two"].into_iter().map(|id| (id.into(), store.legacy_secrets(id).unwrap())).collect();
            store.save_vault(&Vault { version: 1, secrets }).unwrap();
        }
        credentials.reads.lock().unwrap().clear();
        credentials.writes.lock().unwrap().clear();
        (store, credentials, dir, cfg)
    }

    fn import_profile(store: &Store, cfg: &ConnectionConfig, secrets: Option<crate::transfer::ExportSecrets>) -> Result<crate::sources::Report> {
        let path = store.path.with_file_name("import.json");
        let item = crate::transfer::ExportItem { config: cfg.clone(), secrets };
        let file = serde_json::json!({"format": "dbdock.connections", "version": 1, "connections": [item]});
        std::fs::write(&path, serde_json::to_vec(&file)?)?;
        crate::sources::import_file(store, &path, None)
    }

    #[test]
    fn ssh_import_switch_or_disable_clears_only_the_replaced_profiles_stale_copies() {
        for vault in [false, true] {
            for next in [Some(SshAuth::Key), Some(SshAuth::Password), None] {
                let (store, credentials, dir, mut cfg) = ssh_fixture(vault);
                let other = store.legacy_secrets("two").unwrap();
                let expected = Secrets { password: store.legacy_secrets("one").unwrap().password, ..Default::default() };
                if next == Some(SshAuth::Password) {
                    cfg.ssh.auth = SshAuth::Key;
                    store.write(&[cfg.clone(), store.get("two").unwrap()]).unwrap();
                }
                cfg.ssh.enabled = next.is_some();
                cfg.ssh.auth = next.unwrap_or_default();
                let report = import_profile(&store, &cfg, None).unwrap();
                assert_eq!((report.added, report.updated, report.with_secrets), (0, 1, 0));
                assert_eq!(store.get("one").unwrap().ssh_auth(), next);
                assert!(store.legacy_secrets("one").unwrap() == expected, "stale per-field copy");
                assert!(store.legacy_secrets("two").unwrap() == other);
                assert!(!credentials.writes.lock().unwrap().iter().any(|(k, _)| k.starts_with("two:") || k == "one:password"));
                if vault {
                    let saved = store.vault().unwrap().unwrap();
                    assert!(saved.secrets["one"] == expected && saved.secrets["two"] == other);
                }
                assert!(store.preview_secrets(&cfg, &SecretsInput::default()).unwrap() == expected);
                assert!(saved_secrets(&store).unwrap() == expected);
                assert!(store.export_snapshot(true, Some(&[cfg.id])).unwrap().1["one"] == expected);
                std::fs::remove_dir_all(dir).unwrap();
            }
        }
    }

    #[test]
    fn ssh_import_repeated_id_uses_the_preceding_route_without_reviving_vault_secrets() {
        let (store, _, dir, cfg) = ssh_fixture(true);
        let mut off = cfg.clone();
        off.ssh.enabled = false;
        assert_eq!(store.upsert_many(vec![off, cfg]).unwrap(), (0, 2));
        let saved = saved_secrets(&store).unwrap();
        assert!(saved.password.is_some() && saved.ssh_password.is_none() && saved.ssh_passphrase.is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ssh_import_distinguishes_empty_file_fields_mixed_payloads_and_explicit_clears() {
        use crate::transfer::ExportSecrets;
        for vault in [false, true] {
            let (store, _, dir, mut cfg) = ssh_fixture(vault);
            let original = store.legacy_secrets("one").unwrap();
            let empty = ExportSecrets { ssh_password: Some(String::new()), ..Default::default() };
            assert_eq!(import_profile(&store, &cfg, Some(empty)).unwrap().with_secrets, 0);
            let raw = || if vault { store.vault().unwrap().unwrap().secrets["one"].clone() }
                else { store.legacy_secrets("one").unwrap() };
            assert!(raw().ssh_password == original.ssh_password && raw().ssh_passphrase.is_none());
            assert!(store.legacy_secrets("one").unwrap().ssh_passphrase.is_none());

            cfg.ssh.auth = SshAuth::Key;
            let sample = || Some(uuid::Uuid::new_v4().to_string());
            let mixed = ExportSecrets { password: sample(), ssh_password: sample(), ssh_passphrase: sample() };
            assert_eq!(import_profile(&store, &cfg, Some(mixed.clone())).unwrap().with_secrets, 1);
            let expected = Secrets { password: mixed.password, ssh_passphrase: mixed.ssh_passphrase, ..Default::default() };
            assert!(raw() == expected && store.legacy_secrets("one").unwrap().ssh_password.is_none());
            import_profile(&store, &cfg, None).unwrap();
            assert!(raw() == expected);
            let clear = SecretsInput { ssh_passphrase: Some(String::new()), ..Default::default() };
            store.upsert_with_secrets(vec![(cfg, clear)]).unwrap();
            assert!(raw().ssh_passphrase.is_none() && raw().password == expected.password);
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn ssh_import_unrelated_edits_and_new_profiles_leave_historical_entries_alone() {
        let (store, credentials, dir, mut cfg) = ssh_fixture(true);
        cfg.ssh.enabled = false;
        store.write(&[cfg.clone(), store.get("two").unwrap()]).unwrap();
        let before = credentials.values.lock().unwrap().clone();
        assert_eq!(import_profile(&store, &cfg, None).unwrap().updated, 1);
        cfg.id.clear();
        cfg.ssh.enabled = true;
        assert_eq!(import_profile(&store, &cfg, None).unwrap().added, 1);
        assert!(credentials.reads.lock().unwrap().is_empty());
        assert!(credentials.writes.lock().unwrap().is_empty());
        assert!(*credentials.values.lock().unwrap() == before);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ssh_import_failed_delete_rolls_back_and_retry_preserves_recovery_vault() {
        let (store, credentials, dir, mut cfg) = ssh_fixture(true);
        let mut values = credentials.values.lock().unwrap();
        let old = values.remove(VAULT_ACCOUNT).unwrap();
        values.insert(OLD_VAULT_ACCOUNT.into(), old.clone());
        let before = values.clone();
        drop(values);
        cfg.ssh.enabled = false;
        *credentials.fail_delete.lock().unwrap() = Some("one:ssh_password".into());
        assert!(import_profile(&store, &cfg, None).is_err());
        assert!(store.get("one").unwrap().ssh.enabled);
        assert!(*credentials.values.lock().unwrap() == before);
        *credentials.fail_delete.lock().unwrap() = None;
        import_profile(&store, &cfg, None).unwrap();
        let saved = store.vault().unwrap().unwrap();
        assert!(saved.secrets["one"].ssh_password.is_none() && saved.secrets["one"].ssh_passphrase.is_none());
        assert!(credentials.values.lock().unwrap()[OLD_VAULT_ACCOUNT] == old);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ssh_preview_scopes_mixed_input_and_saved_values_without_writes() {
        for vault in [false, true] {
            let (store, credentials, dir, mut cfg) = ssh_fixture(vault);
            let before = credentials.values.lock().unwrap().clone();
            let omitted = SecretsInput::default();
            let mixed = SecretsInput { ssh_password: Some("p".into()), ssh_passphrase: Some("q".into()), ..Default::default() };
            let saved = store.preview_secrets(&cfg, &omitted).unwrap();
            assert!(saved.password.is_some() && saved.ssh_password.is_some() && saved.ssh_passphrase.is_none());
            assert!(!credentials.reads.lock().unwrap().iter().any(|k| k == "one:ssh_passphrase"));
            let password = store.preview_secrets(&cfg, &mixed).unwrap();
            assert!(password.ssh_password == mixed.ssh_password && password.ssh_passphrase.is_none());
            cfg.ssh.auth = SshAuth::Key;
            let switched = store.preview_secrets(&cfg, &omitted).unwrap();
            assert!(switched.ssh_password.is_none() && switched.ssh_passphrase.is_none());
            for path in ["", "fixture"] {
                cfg.ssh.key_path = path.into();
                let key = store.preview_secrets(&cfg, &mixed).unwrap();
                assert!(key.ssh_password.is_none() && key.ssh_passphrase == mixed.ssh_passphrase);
                assert!(key.password == saved.password);
            }
            cfg.ssh.enabled = false;
            let off = store.preview_secrets(&cfg, &mixed).unwrap();
            assert!(off.ssh_password.is_none() && off.ssh_passphrase.is_none() && off.password == saved.password);
            assert!(store.session_connection(&cfg.id, || false).is_err());
            assert!(credentials.writes.lock().unwrap().is_empty());
            assert!(*credentials.values.lock().unwrap() == before);
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn ssh_saved_sessions_and_exports_filter_historical_values_without_cleaning_other_profiles() {
        let (store, credentials, dir, cfg) = ssh_fixture(true);
        let before = credentials.values.lock().unwrap().clone();
        let (_, saved) = store.session_connection(&cfg.id, || true).unwrap();
        assert!(saved.ssh_password.is_some() && saved.ssh_passphrase.is_none());
        let (_, export) = store.export_snapshot(true, Some(&[cfg.id.clone()])).unwrap();
        assert!(export[&cfg.id] == saved);
        assert!(*credentials.values.lock().unwrap() == before);
        assert!(credentials.writes.lock().unwrap().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ssh_switch_without_input_never_reactivates_a_hidden_credential() {
        for vault in [false, true] {
            let (store, credentials, dir, mut cfg) = ssh_fixture(vault);
            cfg.ssh.auth = SshAuth::Key;
            store.save(cfg.clone(), &SecretsInput::default()).unwrap();
            let (_, saved) = store.session_connection(&cfg.id, || true).unwrap();
            assert!(saved.password.is_some() && saved.ssh_password.is_none() && saved.ssh_passphrase.is_none());
            let persisted = store.vault().unwrap().unwrap();
            assert!(persisted.secrets["one"] == saved);
            let writes = credentials.writes.lock().unwrap();
            for field in ["one:ssh_password", "one:ssh_passphrase"] {
                assert!(writes.contains(&(field.into(), false)));
                assert!(!writes.contains(&(field.into(), true)));
            }
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn ssh_preview_and_failed_save_leave_recovery_vault_untouched() {
        let (store, credentials, dir, mut cfg) = ssh_fixture(true);
        let mut values = credentials.values.lock().unwrap();
        let old = values.remove(VAULT_ACCOUNT).unwrap();
        values.insert(OLD_VAULT_ACCOUNT.into(), old);
        let before = values.clone();
        drop(values);
        let preview = store.preview_secrets(&cfg, &SecretsInput::default()).unwrap();
        assert!(preview.ssh_password.is_some() && preview.ssh_passphrase.is_none());
        assert!(credentials.writes.lock().unwrap().is_empty());
        cfg.ssh.enabled = false;
        *credentials.fail_delete.lock().unwrap() = Some("one:ssh_password".into());
        assert!(store.save(cfg, &SecretsInput::default()).is_err());
        assert!(*credentials.values.lock().unwrap() == before);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ssh_save_replaces_only_the_edited_profiles_inactive_fields() {
        for vault in [false, true] {
            let (store, credentials, dir, mut cfg) = ssh_fixture(vault);
            let mixed = SecretsInput { ssh_password: Some("p".into()), ssh_passphrase: Some("q".into()), ..Default::default() };
            let other = store.legacy_secrets("two").unwrap();
            let db = store.legacy_secrets("one").unwrap().password;
            for auth in [SshAuth::Key, SshAuth::Password] {
                cfg.ssh.auth = auth;
                store.save(cfg.clone(), &mixed).unwrap();
                store.save(cfg.clone(), &SecretsInput::default()).unwrap();
                let persisted = if vault { store.vault().unwrap().unwrap().secrets["one"].clone() }
                    else { store.legacy_secrets("one").unwrap() };
                assert!(persisted.password == db);
                if auth == SshAuth::Key {
                    assert!(persisted.ssh_password.is_none() && persisted.ssh_passphrase == mixed.ssh_passphrase);
                    assert!(store.legacy_secrets("one").unwrap().ssh_password.is_none());
                } else {
                    assert!(persisted.ssh_passphrase.is_none() && persisted.ssh_password == mixed.ssh_password);
                    assert!(store.legacy_secrets("one").unwrap().ssh_passphrase.is_none());
                }
                assert!(store.preview_secrets(&cfg, &SecretsInput::default()).unwrap() == persisted);
                assert!(store.get("one").unwrap().ssh.auth == auth);
            }
            cfg.ssh.enabled = false;
            store.save(cfg.clone(), &mixed).unwrap();
            let expected = Secrets { password: db, ..Default::default() };
            assert!(store.legacy_secrets("one").unwrap() == expected);
            assert!(store.legacy_secrets("two").unwrap() == other);
            if vault {
                let saved = store.vault().unwrap().unwrap();
                assert!(saved.secrets["one"] == expected && saved.secrets["two"] == other);
            }
            assert!(!credentials.writes.lock().unwrap().iter().any(|(k, _)| k.starts_with("two:") || k == "one:password"));
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn ssh_new_records_drop_inactive_fields_and_allow_explicit_clears() {
        for vault in [false, true] {
            let (store, credentials, dir, mut cfg) = ssh_fixture(vault);
            let mixed = SecretsInput { password: Some("d".into()), ssh_password: Some("p".into()), ssh_passphrase: Some("q".into()) };
            for kind in [Kind::Postgres, Kind::D1, Kind::Sqlite] {
                cfg.kind = kind;
                cfg.id.clear();
                let preview = store.preview_secrets(&cfg, &mixed).unwrap();
                assert!(preview.ssh_password.is_some() == (kind == Kind::Postgres));
                assert!(preview.ssh_passphrase.is_none() && preview.password == mixed.password);
                let saved = store.save(cfg.clone(), &mixed).unwrap();
                let raw = || if vault { store.vault().unwrap().unwrap().secrets[&saved.id].clone() }
                    else { store.legacy_secrets(&saved.id).unwrap() };
                assert!(raw() == preview);
                let clear = SecretsInput { ssh_password: Some(String::new()), ..Default::default() };
                store.save(saved.clone(), &clear).unwrap();
                assert!(raw().ssh_password.is_none() && raw().password == mixed.password);
            }
            assert!(!credentials.writes.lock().unwrap().iter().any(|(k, _)| k.ends_with(":ssh_passphrase")));
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn ssh_failed_cleanup_or_config_write_restores_credentials() {
        for vault in [false, true] {
            let (mut store, credentials, dir, mut cfg) = ssh_fixture(vault);
            let before = credentials.values.lock().unwrap().clone();
            let input = SecretsInput { ssh_passphrase: Some("new".into()), ..Default::default() };
            cfg.ssh.auth = SshAuth::Key;
            *credentials.fail_delete.lock().unwrap() = Some("one:ssh_password".into());
            assert!(store.save(cfg.clone(), &input).is_err());
            assert!(store.get("one").unwrap().ssh.auth == SshAuth::Password);
            assert!(*credentials.values.lock().unwrap() == before);
            *credentials.fail_delete.lock().unwrap() = None;
            let scoped = input.scoped(&cfg, Some(&store.get("one").unwrap()));
            store.path = dir.join("blocked");
            std::fs::create_dir(&store.path).unwrap();
            assert!(store.write_with_secrets(&[cfg], &[("one".into(), scoped)]).is_err());
            assert!(*credentials.values.lock().unwrap() == before);
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    fn memory_store() -> (Store, Arc<MemoryCredentials>, PathBuf) {
        let dir = std::env::temp_dir().join(format!("dbdock-vault-{}", uuid::Uuid::new_v4()));
        let credentials = Arc::new(MemoryCredentials::default());
        let store = Store { path: dir.join("connections.json"), lock: Mutex::new(()), credentials: Box::new(credentials.clone()) };
        let configs = ["one", "two"].into_iter().map(|id| serde_json::from_value(serde_json::json!({
            "id":id, "name":id, "kind":"postgres", "ssh":{"enabled":true,"auth":"password"}
        })).unwrap()).collect();
        store.upsert_many(configs).unwrap();
        credentials.values.lock().unwrap().extend([
            ("one:password".into(), "first".into()),
            ("one:ssh_password".into(), "ssh".into()),
            ("two:password".into(), "second".into()),
        ]);
        (store, credentials, dir)
    }

    #[test]
    fn sql_protection_applies_to_existing_production_connections() {
        let connection: ConnectionConfig = serde_json::from_value(serde_json::json!({
            "name": "fixture", "kind": "postgres", "env": "production"
        })).unwrap();
        let mode = connection.sql_protection.effective(&connection.env);
        assert_eq!(mode, SqlProtection::Confirm);
        assert!(mode.check_execution(false).is_err());
        assert!(mode.check_execution(true).is_ok());
        assert!(SqlProtection::BrowseOnly.effective(&connection.env).check_execution(true).is_err());
        assert!(SqlProtection::Automatic.effective("development").check_execution(false).is_ok());
    }

    fn saved_secrets(store: &Store) -> Result<Secrets> {
        store.session_connection("one", || true).map(|(_, secrets)| secrets)
    }

    #[test]
    fn resolving_legacy_credentials_migrates_only_the_requested_connection() {
        let (store, credentials, dir) = memory_store();
        let first = saved_secrets(&store).unwrap();
        assert_eq!(first.password.as_deref(), Some("first"));
        assert_eq!(first.ssh_password.as_deref(), Some("ssh"));
        assert!(!credentials.reads.lock().unwrap().iter().any(|key| key.starts_with("two:")));
        credentials.reads.lock().unwrap().clear();
        saved_secrets(&store).unwrap();
        assert!(!credentials.reads.lock().unwrap().iter().any(|key| key.starts_with("one:")));
        assert_eq!(credentials.values.lock().unwrap()["one:password"], "first");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn old_vault_is_copied_once_and_remains_untouched() {
        let (store, credentials, dir) = memory_store();
        let raw = serde_json::to_string(&Vault { version: 1, secrets: BTreeMap::from([
            ("one".into(), Secrets { password: Some("saved".into()), ..Default::default() }),
        ]) }).unwrap();
        credentials.values.lock().unwrap().insert(OLD_VAULT_ACCOUNT.into(), raw.clone());
        assert_eq!(saved_secrets(&store).unwrap().password.as_deref(), Some("saved"));
        assert_eq!(credentials.values.lock().unwrap()[OLD_VAULT_ACCOUNT], raw);
        assert_eq!(credentials.values.lock().unwrap()[VAULT_ACCOUNT], raw);
        credentials.reads.lock().unwrap().clear();
        *credentials.fail_read.lock().unwrap() = Some(OLD_VAULT_ACCOUNT.into());
        assert_eq!(saved_secrets(&store).unwrap().password.as_deref(), Some("saved"));
        assert!(!credentials.reads.lock().unwrap().iter().any(|name| name == OLD_VAULT_ACCOUNT));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn vault_copy_failure_never_loses_or_uses_stale_credentials() {
        let (store, credentials, dir) = memory_store();
        let raw = serde_json::to_string(&Vault { version: 1, secrets: BTreeMap::from([
            ("one".into(), Secrets { password: Some("saved".into()), ..Default::default() }),
        ]) }).unwrap();
        credentials.values.lock().unwrap().insert(OLD_VAULT_ACCOUNT.into(), raw.clone());
        *credentials.fail_read.lock().unwrap() = Some(OLD_VAULT_ACCOUNT.into());
        assert!(saved_secrets(&store).is_err());
        *credentials.fail_read.lock().unwrap() = None;
        *credentials.fail_write.lock().unwrap() = true;
        assert!(saved_secrets(&store).is_err());
        assert_eq!(credentials.values.lock().unwrap()[OLD_VAULT_ACCOUNT], raw);
        assert!(!credentials.values.lock().unwrap().contains_key(VAULT_ACCOUNT));
        *credentials.fail_write.lock().unwrap() = false;
        assert_eq!(saved_secrets(&store).unwrap().password.as_deref(), Some("saved"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn malformed_old_vault_is_not_migrated() {
        let (store, credentials, dir) = memory_store();
        credentials.values.lock().unwrap().insert(OLD_VAULT_ACCOUNT.into(), "invalid".into());
        assert!(saved_secrets(&store).is_err());
        assert!(!credentials.values.lock().unwrap().contains_key(VAULT_ACCOUNT));
        assert_eq!(credentials.values.lock().unwrap()[OLD_VAULT_ACCOUNT], "invalid");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn migration_is_scoped_and_subsequent_reads_use_vault() {
        let (store, credentials, dir) = memory_store();
        let (_, snapshot) = store.export_snapshot(true, Some(&["one".into()])).unwrap();
        assert_eq!(snapshot["one"].password.as_deref(), Some("first"));
        assert_eq!(snapshot["one"].ssh_password.as_deref(), Some("ssh"));
        assert!(!credentials.reads.lock().unwrap().iter().any(|s| s.starts_with("two:")));
        credentials.reads.lock().unwrap().clear();
        store.export_snapshot(true, Some(&["one".into()])).unwrap();
        assert!(!credentials.reads.lock().unwrap().iter().any(|s| s.starts_with("one:")));
        assert_eq!(credentials.values.lock().unwrap().get("one:password").unwrap(), "first");
        let (_, snapshot) = store.export_snapshot(true, None).unwrap();
        assert_eq!(snapshot["two"].password.as_deref(), Some("second"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn migration_failure_preserves_legacy_and_retry_succeeds() {
        let (store, credentials, dir) = memory_store();
        *credentials.fail_read.lock().unwrap() = Some("two:password".into());
        assert!(store.export_snapshot(true, None).is_err());
        assert!(!credentials.values.lock().unwrap().contains_key(VAULT_ACCOUNT));
        assert_eq!(credentials.values.lock().unwrap().get("one:password").unwrap(), "first");
        *credentials.fail_read.lock().unwrap() = None;
        *credentials.fail_write.lock().unwrap() = true;
        assert!(store.export_snapshot(true, None).is_err());
        assert!(!credentials.values.lock().unwrap().contains_key(VAULT_ACCOUNT));
        *credentials.fail_write.lock().unwrap() = false;
        let (_, secrets) = store.export_snapshot(true, None).unwrap();
        assert_eq!(secrets["one"].password.as_deref(), Some("first"));
        assert_eq!(secrets["two"].password.as_deref(), Some("second"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn updates_and_deletion_do_not_resurrect_legacy_values() {
        let (store, credentials, dir) = memory_store();
        store.export_snapshot(true, Some(&["one".into()])).unwrap();
        let config = store.get("one").unwrap();
        store.save(config, &SecretsInput { password: Some("updated".into()), ..Default::default() }).unwrap();
        let got = saved_secrets(&store).unwrap();
        assert_eq!(got.password.as_deref(), Some("updated"));
        assert_eq!(got.ssh_password.as_deref(), Some("ssh"));
        store.delete("one").unwrap();
        assert_eq!(store.vault().unwrap().unwrap().secrets["one"], Secrets::default());
        assert_eq!(credentials.values.lock().unwrap().get("one:password").unwrap(), "first");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn incremental_migration_failure_keeps_existing_vault_unchanged() {
        let (store, credentials, dir) = memory_store();
        store.export_snapshot(true, Some(&["one".into()])).unwrap();
        let previous = credentials.values.lock().unwrap()[VAULT_ACCOUNT].clone();
        *credentials.fail_read.lock().unwrap() = Some("two:password".into());
        assert!(store.export_snapshot(true, None).is_err());
        assert_eq!(credentials.values.lock().unwrap()[VAULT_ACCOUNT], previous);
        assert_eq!(saved_secrets(&store).unwrap().password.as_deref(), Some("first"));
        *credentials.fail_read.lock().unwrap() = None;
        assert_eq!(store.export_snapshot(true, None).unwrap().1["two"].password.as_deref(), Some("second"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn vault_update_rolls_back_if_config_write_fails() {
        let (mut store, credentials, dir) = memory_store();
        store.export_snapshot(true, None).unwrap();
        let configs = store.list().unwrap();
        let previous = credentials.values.lock().unwrap()[VAULT_ACCOUNT].clone();
        // A directory at the target path makes the atomic rename fail.
        store.path = dir.join("unwritable-target");
        std::fs::create_dir(&store.path).unwrap();
        let result = store.write_with_secrets(&configs, &[("one".into(), SecretsInput { password: Some("new".into()), ..Default::default() })]);
        assert!(result.is_err());
        assert_eq!(credentials.values.lock().unwrap()[VAULT_ACCOUNT], previous);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn malformed_vault_never_falls_back_to_stale_legacy_data() {
        let (store, credentials, dir) = memory_store();
        credentials.values.lock().unwrap().insert(VAULT_ACCOUNT.into(), "invalid".into());
        assert!(saved_secrets(&store).is_err());
        assert!(store.export_snapshot(true, None).is_err());
        assert_eq!(credentials.values.lock().unwrap().get("one:password").unwrap(), "first");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn separate_stores_serialize_credential_updates() {
        let (store, credentials, dir) = memory_store();
        store.export_snapshot(true, None).unwrap();
        let other = Store { path: store.path.clone(), lock: Mutex::new(()), credentials: Box::new(credentials.clone()) };
        let first = std::thread::spawn(move || {
            for i in 0..20 {
                let cfg = store.get("one").unwrap();
                store.save(cfg, &SecretsInput { password: Some(format!("first-{i}")), ..Default::default() }).unwrap();
            }
            store
        });
        let second = std::thread::spawn(move || {
            for i in 0..20 {
                let cfg = other.get("two").unwrap();
                other.save(cfg, &SecretsInput { password: Some(format!("second-{i}")), ..Default::default() }).unwrap();
            }
        });
        let store = first.join().unwrap();
        second.join().unwrap();
        let (_, secrets) = store.export_snapshot(true, None).unwrap();
        assert_eq!(secrets["one"].password.as_deref(), Some("first-19"));
        assert_eq!(secrets["two"].password.as_deref(), Some("second-19"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn strips_password_from_mongo_multi_host_uri() {
        let mut cfg: ConnectionConfig = serde_json::from_value(serde_json::json!({"name":"mongodb://alice:p%40ss%2Bword@host1:27017,host2:27017/db?replicaSet=rs:27017", "kind":"mongodb", "host":"mongodb://alice:p%40ss%2Bword@host1:27017,host2:27017/db?replicaSet=rs"})).unwrap();
        assert_eq!(strip_mongo_password(&mut cfg).unwrap().as_deref(), Some("p@ss+word"));
        assert_eq!(cfg.host, "mongodb://alice@host1:27017,host2:27017/db?replicaSet=rs");
        assert!(!cfg.name.contains("p%40ss"));
        assert!(strip_mongo_password(&mut cfg).unwrap().is_none());
    }

    #[test]
    fn concurrent_updates_do_not_lose_connections() {
        let dir = std::env::temp_dir().join(format!("dbdock-store-{}", uuid::Uuid::new_v4()));
        let store = std::sync::Arc::new(Store::new(dir.clone()));
        let threads: Vec<_> = (0..20).map(|i| {
            let store = store.clone();
            std::thread::spawn(move || {
                let cfg = serde_json::from_value(serde_json::json!({"id":i.to_string(), "name":i.to_string(), "kind":"sqlite"})).unwrap();
                store.upsert_many(vec![cfg]).unwrap();
            })
        }).collect();
        for t in threads { t.join().unwrap(); }
        assert_eq!(store.list().unwrap().len(), 20);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn move_connections_updates_only_selected_items_and_persists() {
        let dir = std::env::temp_dir().join(format!("dbdock-move-{}", uuid::Uuid::new_v4()));
        let store = Store::new(dir.clone());
        let configs = ["one", "two", "other"].into_iter().map(|id| {
            serde_json::from_value(serde_json::json!({"id": id, "name": id, "kind": "sqlite", "group": "Source"})).unwrap()
        }).collect();
        store.upsert_many(configs).unwrap();
        assert_eq!(store.move_to_group(&["one".into(), "two".into()], " Target / Nested ").unwrap(), 2);
        let reopened = Store::new(dir.clone());
        assert_eq!(reopened.get("one").unwrap().group, "Target / Nested");
        assert_eq!(reopened.get("two").unwrap().group, "Target / Nested");
        assert_eq!(reopened.get("other").unwrap().group, "Source");
        assert_eq!(reopened.move_to_group(&["one".into()], "").unwrap(), 1);
        assert_eq!(store.get("one").unwrap().group, "");
        std::fs::remove_dir_all(dir).unwrap();
    }
}

