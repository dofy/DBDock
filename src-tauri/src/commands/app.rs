use crate::{CmdResult, menu};

#[tauri::command]
pub(crate) async fn open_settings(app: tauri::AppHandle) -> CmdResult<()> {
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    // Serialize repeat menu invocations so both target the same window.
    static OPEN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = OPEN.lock().await;
    if let Some(window) = app.get_webview_window("settings") {
        window.unminimize().map_err(|e| e.to_string())?;
        window.show().map_err(|e| e.to_string())?;
        return window.set_focus().map_err(|e| e.to_string());
    }
    let builder = WebviewWindowBuilder::new(&app, "settings", WebviewUrl::App("index.html".into()))
        .title("DBDock Settings")
        .inner_size(810.0, 580.0)
        .min_inner_size(650.0, 440.0)
        .center();
    #[cfg(target_os = "macos")]
    let builder = builder.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true);
    builder.build().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub(crate) fn open_help(app: tauri::AppHandle, section: Option<String>) -> CmdResult<()> {
    menu::open_help(&app, section.as_deref()).map_err(|e| e.to_string())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum AppUpdatePolicy {
    Unsupported,
    Local,
    Supported,
}

impl AppUpdatePolicy {
    pub(crate) fn current() -> Self {
        if !cfg!(all(
            target_os = "macos",
            target_arch = "aarch64",
            not(debug_assertions)
        )) {
            return Self::Unsupported;
        }
        std::env::current_exe()
            .as_deref()
            .map_or(Self::Unsupported, Self::for_executable)
    }

    fn for_executable(path: &std::path::Path) -> Self {
        let Some(bundle) = path.ancestors().nth(3) else {
            return Self::Unsupported;
        };
        let file = bundle.join("Contents/Info.plist");
        if bundle.extension() != Some(std::ffi::OsStr::new("app")) || !file.is_file() {
            return Self::Unsupported;
        }
        let Ok(plist::Value::Dictionary(info)) = plist::Value::from_file(file) else {
            return Self::Unsupported;
        };
        // Only install-local.sh adds this key. An unreadable or unknown marker must never enable installation.
        match info.get("DBDockLocalSigningIdentity") {
            None => Self::Supported,
            Some(value) if value.as_string() == Some("DBDock Local Development") => Self::Local,
            Some(_) => Self::Unsupported,
        }
    }
}

#[tauri::command]
pub(crate) fn app_update_policy(policy: tauri::State<'_, AppUpdatePolicy>) -> AppUpdatePolicy {
    *policy
}

#[tauri::command]
pub(crate) fn confirm_quit(app: tauri::AppHandle, restart: Option<bool>) {
    if restart == Some(true) {
        app.request_restart();
    } else {
        app.exit(0);
    }
}

#[tauri::command]
pub(crate) fn set_menu_language(app: tauri::AppHandle, language: String) -> CmdResult<()> {
    let menu = menu::build(&app, &language).map_err(|e| e.to_string())?;
    app.set_menu(menu).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub(crate) fn open_github() {
    menu::open_github();
}

#[cfg(test)]
mod tests {
    use super::AppUpdatePolicy::{self, Local, Supported, Unsupported};
    use std::fs;

    #[test]
    fn update_policy_follows_the_running_bundle() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let contents = dir.join("DBDock.app/Contents");
        fs::create_dir_all(contents.join("MacOS")).unwrap();
        let file = contents.join("Info.plist");
        let exe = contents.join("MacOS/dbdock");
        let policy = || AppUpdatePolicy::for_executable(&exe);
        assert_eq!(policy(), Unsupported);
        fs::write(&file, "invalid").unwrap();
        assert_eq!(policy(), Unsupported);

        let mut info = plist::Dictionary::new();
        info.insert("CFBundleIdentifier".into(), "xyz.phpz.app.dbdock".into());
        plist::to_file_xml(&file, &info).unwrap();
        assert_eq!(policy(), Supported);
        let key = "DBDockLocalSigningIdentity";
        info.insert(key.into(), "DBDock Local Development".into());
        plist::to_file_binary(&file, &info).unwrap();
        assert_eq!(policy(), Local);
        info.insert(key.into(), false.into());
        plist::to_file_xml(&file, &info).unwrap();
        assert_eq!(policy(), Unsupported);
        fs::remove_dir_all(dir).unwrap();
    }
}
