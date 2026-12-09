//! SSH tunnel: listen on 127.0.0.1:<random> and forward each accepted socket
//! through a `direct-tcpip` channel to the database host as seen from the SSH server.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use russh::client;
use russh::keys::agent::{AgentIdentity, client::{AgentClient, AgentStream}};
use russh::keys::{
    check_known_hosts, load_secret_key, PrivateKeyWithHashAlg,
    PublicKeyOrCertificate,
};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

use crate::store::{expand_tilde, SshAuth, SshConfig};

pub struct Tunnel {
    pub local_port: u16,
    task: JoinHandle<()>,
    _handle: Arc<client::Handle<HostCheck>>,
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub struct HostCheck {
    host: String,
    port: u16,
}

impl client::Handler for HostCheck {
    type Error = russh::Error;

    /// Only connect when the host key is already trusted by OpenSSH.
    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            return Ok(false);
        };
        // A disposable SSH server has its own pinned host key during integration tests.
        #[cfg(test)]
        if let Some(path) = std::env::var_os("DBDOCK_IT_KNOWN_HOSTS") {
            return Ok(russh::keys::check_known_hosts_path(&self.host, self.port, key, path).unwrap_or(false));
        }
        match check_known_hosts(&self.host, self.port, key) {
            Ok(true) => Ok(true),
            Ok(false) => Ok(false),
            Err(russh::keys::Error::KeyChanged { line }) => {
                eprintln!(
                    "host key for {}:{} changed (known_hosts line {line}); refusing",
                    self.host, self.port
                );
                Ok(false)
            }
            Err(_) => Ok(false),
        }
    }
}

async fn discover_agent<S: AgentStream + Unpin>(
    connect: impl std::future::Future<Output = Result<AgentClient<S>, russh::keys::Error>>,
) -> Result<Option<(AgentClient<S>, Vec<AgentIdentity>)>> {
    // A socket can accept connections without answering. File keys must still
    // be tried. This short deadline does not apply to signing with a hardware key.
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut agent = connect.await.ok()?;
        let ids = agent.request_identities().await.ok()?;
        (!ids.is_empty()).then_some((agent, ids))
    }).await.context("SSH agent did not respond")
}

async fn try_agent(handle: &mut client::Handle<HostCheck>, user: &str) -> Result<bool> {
    let Some((mut agent, ids)) = discover_agent(AgentClient::connect_env()).await? else { return Ok(false) };
    let hash = handle.best_supported_rsa_hash().await.ok().flatten().flatten();
    for id in ids {
        let key = id.public_key().into_owned();
        if let Ok(res) = handle.authenticate_publickey_with(user, key, hash, &mut agent).await {
            if res.success() {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn default_keys() -> Vec<String> {
    ["~/.ssh/id_ed25519", "~/.ssh/id_ecdsa", "~/.ssh/id_rsa"]
        .iter()
        .map(|s| s.to_string())
        .filter(|p| expand_tilde(p).exists())
        .collect()
}

pub async fn open(
    cfg: &SshConfig,
    password: Option<String>,
    passphrase: Option<String>,
    target_host: String,
    target_port: u16,
) -> Result<Tunnel> {
    // The host may be a ~/.ssh/config alias; explicit form values win over the file.
    let rc = crate::ssh_config::resolve(cfg.host.trim());
    let host = rc.host_name.clone().unwrap_or_else(|| cfg.host.trim().to_string());
    let port = match cfg.port {
        0 | 22 => rc.port.unwrap_or(22),
        p => p,
    };
    let user = match cfg.user.trim() {
        "" => rc.user.clone().unwrap_or_default(),
        u => u.to_string(),
    };
    if user.is_empty() {
        bail!("SSH user is empty (set it here or in ~/.ssh/config)");
    }
    let cfg = &SshConfig { host: host.clone(), port, user, ..cfg.clone() };
    let config = Arc::new(client::Config {
        keepalive_interval: Some(Duration::from_secs(30)),
        ..Default::default()
    });
    let handler = HostCheck { host: cfg.host.clone(), port };
    let mut handle = tokio::time::timeout(
        Duration::from_secs(15),
        client::connect(config, (cfg.host.as_str(), port), handler),
    )
    .await
    .context("SSH connect timed out")?
    .with_context(|| format!("SSH connect to {}:{port} failed. Verify the host key with OpenSSH and add it to known_hosts; certificates are not supported", cfg.host))?;

    let authed = match cfg.auth {
        SshAuth::Password => handle
            .authenticate_password(cfg.user.clone(), password.unwrap_or_default())
            .await?
            .success(),
        SshAuth::Key => {
            let explicit = !cfg.key_path.trim().is_empty();
            // No key file chosen: ssh-agent first (covers ForwardAgent-style setups
            // and keychain-held passphrases), then the default key files.
            let agent = if explicit { Ok(false) } else { try_agent(&mut handle, &cfg.user).await };
            let mut ok = matches!(agent, Ok(true));
            let paths = if explicit {
                vec![cfg.key_path.trim().to_string()]
            } else {
                // IdentityFile entries from ~/.ssh/config first, then the usual defaults.
                let mut p: Vec<String> = rc.identity_files.iter().filter(|f| expand_tilde(f).exists()).cloned().collect();
                for d in default_keys() {
                    if !p.contains(&d) {
                        p.push(d);
                    }
                }
                p
            };
            let mut last_err = None;
            for p in paths {
                if ok {
                    break;
                }
                let key = match load_secret_key(expand_tilde(&p), passphrase.as_deref()) {
                    Ok(k) => k,
                    Err(e) => {
                        last_err = Some(format!("{p}: {e}"));
                        continue;
                    }
                };
                let hash = handle.best_supported_rsa_hash().await?.flatten();
                ok = handle
                    .authenticate_publickey(cfg.user.clone(), PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                    .await?
                    .success();
            }
            if let (false, Some(e)) = (ok, last_err) {
                bail!("SSH key auth failed ({e})");
            }
            if !ok { agent?; }
            ok
        }
    };
    if !authed {
        bail!("SSH authentication failed for {}@{}", cfg.user, cfg.host);
    }

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let local_port = listener.local_addr()?.port();
    let handle = Arc::new(handle);
    let h = handle.clone();
    let task = tokio::spawn(async move {
        while let Ok((mut sock, peer)) = listener.accept().await {
            let h = h.clone();
            let host = target_host.clone();
            tokio::spawn(async move {
                match h
                    .channel_open_direct_tcpip(
                        host,
                        target_port as u32,
                        peer.ip().to_string(),
                        peer.port() as u32,
                    )
                    .await
                {
                    Ok(ch) => {
                        let mut stream = ch.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut sock, &mut stream).await;
                    }
                    Err(e) => eprintln!("ssh direct-tcpip failed: {e}"),
                }
            });
        }
    });

    Ok(Tunnel { local_port, task, _handle: handle })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    #[tokio::test]
    async fn an_agent_that_accepts_but_never_lists_keys_releases_the_file_key_fallback() {
        let (client, mut agent) = duplex(128);
        let pending = discover_agent(async { Ok(AgentClient::connect(client)) });
        let verify = async {
            let mut request = [0; 5];
            agent.read_exact(&mut request).await.unwrap();
            assert_eq!(request, [0, 0, 0, 1, 11]); // SSH_AGENTC_REQUEST_IDENTITIES
            assert_eq!(agent.read(&mut [0]).await.unwrap(), 0);
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(pending, verify) }).await.unwrap();
        assert_eq!(result.err().unwrap().to_string(), "SSH agent did not respond");

        let (client, mut agent) = duplex(128);
        agent.write_all(&[0, 0, 0, 5, 12, 0, 0, 0, 0]).await.unwrap();
        assert!(discover_agent(async { Ok(AgentClient::connect(client)) }).await.unwrap().is_none());
    }
}
