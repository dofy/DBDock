use std::{
    fs::{self, File, OpenOptions},
    io,
    net::Shutdown,
    os::{
        fd::AsRawFd,
        unix::{
            fs::{DirBuilderExt, PermissionsExt},
            net::UnixStream,
        },
    },
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::{Context, Result};
use rmcp::ServiceExt;

use super::Server;
use crate::store::Store;

fn socket(dir: &Path) -> PathBuf {
    dir.join("mcp").join("stdio.sock")
}

/// The CLI copies stdio to the running, signed app. Only it accesses Keychain.
pub fn bridge() -> Result<()> {
    let dir = crate::store::expand_tilde("~/Library/Application Support/xyz.phpz.app.dbdock");
    let mut stream =
        UnixStream::connect(socket(&dir)).context("Open DBDock before connecting an MCP client")?;
    let mut outbound = stream.try_clone()?;
    std::thread::spawn(move || {
        let _ = io::copy(&mut io::stdin().lock(), &mut outbound);
        let _ = outbound.shutdown(Shutdown::Write);
    });
    io::copy(&mut stream, &mut io::stdout().lock())?;
    Ok(())
}

fn bind(dir: &Path) -> Result<Option<(std::os::unix::net::UnixListener, File)>> {
    let path = socket(dir);
    let parent = path.parent().unwrap();
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(parent)?;
    fs::set_permissions(parent, fs::Permissions::from_mode(0o700))?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(parent.join("server.lock"))?;
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::WouldBlock {
            return Ok(None);
        }
        return Err(error.into());
    }
    if path.exists() {
        fs::remove_file(&path)?;
    }
    let listener = std::os::unix::net::UnixListener::bind(&path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    listener.set_nonblocking(true)?;
    Ok(Some((listener, lock)))
}

pub(crate) fn start(dir: &Path, store: Arc<Store>, app: tauri::AppHandle) -> Result<()> {
    let Some((listener, lock)) = bind(dir)? else {
        return Ok(());
    };
    tauri::async_runtime::spawn(async move {
        let _lock = lock;
        let Ok(listener) = tokio::net::UnixListener::from_std(listener) else {
            return;
        };
        while let Ok((stream, _)) = listener.accept().await {
            let server = Server::new(store.clone(), Some(app.clone()));
            tokio::spawn(async move {
                if let Ok(service) = server.serve(stream.into_split()).await {
                    let _ = service.waiting().await;
                }
            });
        }
    });
    Ok(())
}
