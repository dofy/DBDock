use std::{
    env, fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

use serde::Serialize;

#[derive(Serialize)]
pub(crate) struct ClientConfiguration {
    name: &'static str,
    config: String,
}

fn search_directories() -> Vec<PathBuf> {
    let mut dirs: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|dir| dir.is_absolute())
        .collect();
    dirs.extend(
        ["PNPM_HOME", "NVM_BIN"]
            .into_iter()
            .filter_map(env::var_os)
            .map(PathBuf::from)
            .filter(|dir| dir.is_absolute()),
    );
    dirs.extend([
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ]);

    let mut app_dirs = vec![PathBuf::from("/Applications")];
    if let Some(home) = env::home_dir() {
        dirs.extend(
            [
                ".local/bin",
                "bin",
                ".npm-global/bin",
                "Library/pnpm",
                ".volta/bin",
                ".bun/bin",
                ".claude/local",
                ".codex/packages/standalone/current/bin",
                ".fnm/aliases/default/bin",
                ".local/share/fnm/aliases/default/bin",
                "Library/Application Support/fnm/aliases/default/bin",
            ]
            .map(|dir| home.join(dir)),
        );
        let nvm = env::var_os("NVM_DIR")
            .map(PathBuf::from)
            .filter(|dir| dir.is_absolute())
            .unwrap_or_else(|| home.join(".nvm"));
        if let Ok(entries) = fs::read_dir(nvm.join("versions/node")) {
            let mut versions = Vec::new();
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(version) = name.to_str().and_then(|s| s.strip_prefix('v')) else {
                    continue;
                };
                if let Ok(parts) = version
                    .split('.')
                    .map(str::parse::<u32>)
                    .collect::<Result<Vec<_>, _>>()
                {
                    versions.push((parts, entry.path().join("bin")));
                }
            }
            versions.sort_unstable_by(|a, b| b.0.cmp(&a.0));
            dirs.extend(versions.into_iter().map(|(_, dir)| dir));
        }
        app_dirs.push(home.join("Applications"));
    }
    // Desktop builds can also provide the CLI inside the application bundle.
    for apps in app_dirs {
        for bundle in ["Codex.app", "ChatGPT.app"] {
            let resources = apps.join(bundle).join("Contents/Resources");
            dirs.push(resources.join("codex-cli/bin"));
            dirs.push(resources);
        }
    }
    dirs
}

fn configurations(command: &str, dirs: &[PathBuf]) -> Vec<ClientConfiguration> {
    let mut configs = Vec::new();
    for (name, binary, registration) in [
        ("Codex", "codex", "mcp add dbdock"),
        (
            "Claude Code",
            "claude",
            "mcp add --transport stdio --scope user dbdock",
        ),
    ] {
        let path = dirs.iter().map(|dir| dir.join(binary)).find(|path| {
            fs::metadata(path)
                .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        });
        if let Some(cli) = path.as_deref().and_then(Path::to_str) {
            let config = format!(
                "{} {} -- {} --mcp",
                shell_words::quote(cli),
                registration,
                shell_words::quote(command)
            );
            configs.push(ClientConfiguration { name, config });
        }
    }
    let json = serde_json::json!({ "mcpServers": { "dbdock": { "command": command, "args": ["--mcp"] } } });
    configs.push(ClientConfiguration {
        name: "JSON",
        config: format!("{json:#}"),
    });
    configs
}

#[tauri::command]
pub(crate) async fn mcp_client_configurations() -> crate::CmdResult<Vec<ClientConfiguration>> {
    let exe = env::current_exe().map_err(|e| e.to_string())?;
    let command = exe
        .to_str()
        .ok_or("DBDock executable path is not valid UTF-8")?;
    Ok(configurations(command, &search_directories()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offers_installed_clients_and_quotes_the_exact_paths() {
        let dir = env::temp_dir().join(format!("dbdock cli's {}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let dirs = [dir.clone()];
        let dbdock = "/a folder/DBDock's.app/dbdock";
        let write = |name: &str, mode| {
            let file = dir.join(name);
            fs::write(&file, "").unwrap();
            fs::set_permissions(file, fs::Permissions::from_mode(mode)).unwrap();
        };
        write("claude", 0o644);
        fs::create_dir(dir.join("codex")).unwrap();
        let only = configurations(dbdock, &dirs);
        assert_eq!(only.len(), 1);
        assert_eq!(only[0].name, "JSON");
        let json: serde_json::Value = serde_json::from_str(&only[0].config).unwrap();
        assert_eq!(json["mcpServers"]["dbdock"]["command"], dbdock);
        assert_eq!(
            json["mcpServers"]["dbdock"]["args"],
            serde_json::json!(["--mcp"])
        );
        fs::remove_dir(dir.join("codex")).unwrap();
        write("codex", 0o755);
        write("claude", 0o755);
        let both = configurations(dbdock, &dirs);
        assert_eq!(
            both.iter().map(|c| c.name).collect::<Vec<_>>(),
            ["Codex", "Claude Code", "JSON"]
        );
        for (config, binary, registration) in [
            (&both[0], "codex", "mcp add dbdock"),
            (
                &both[1],
                "claude",
                "mcp add --transport stdio --scope user dbdock",
            ),
        ] {
            let args = shell_words::split(&config.config).unwrap();
            let mut expected = vec![dir.join(binary).to_str().unwrap().to_owned()];
            expected.extend(
                registration
                    .split(' ')
                    .chain(["--", dbdock, "--mcp"])
                    .map(str::to_owned),
            );
            assert_eq!(args, expected);
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
