use crate::AppState;

use serde::Serialize;
use std::{
    collections::VecDeque,
    sync::{LazyLock, Mutex},
    time::Instant,
};

// This buffer belongs to the running app. Only summaries cross IPC until a request is opened.
const MAX_ENTRIES: usize = 120;
const MAX_BYTES: usize = 6 * 1024 * 1024;
static SENSITIVE: LazyLock<regex_lite::Regex> = LazyLock::new(|| {
    regex_lite::Regex::new(
    r"(?i)(?:\b|_)(password|passwd|pwd|bearer|authorization|cookie|secret|token|(?:api|access|private|secret)[_ -]?key|(?:access|refresh|session)[_-]?token|identified\s+by)(?:\b|_)|密码|密碼|密钥|金鑰|私钥|私鑰|://[^/\s]+:[^/\s]+@|-----BEGIN [^-]*PRIVATE KEY|\b(sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[a-z0-9_-]{8,}|\beyJ[a-z0-9_-]+\.eyJ[a-z0-9_-]+\."
).unwrap()
});

pub(crate) fn safe_text(value: &str) -> String {
    if SENSITIVE.is_match(value) {
        return "[redacted]".into();
    }
    let limit = 1024 * 1024;
    if value.len() > limit {
        return format!(
            "{}\n[… truncated …]",
            &value[..value.floor_char_boundary(limit)]
        );
    }
    value.into()
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Summary {
    id: u64,
    time: i64,
    kind: &'static str,
    title: String,
    status: &'static str,
    has_detail: bool,
    http_status: Option<u16>,
    elapsed_ms: Option<u64>,
}

#[derive(Clone, Default, Serialize)]
pub(crate) struct Detail {
    pub(crate) request: Option<String>,
    pub(crate) output: Option<String>,
}

struct Entry {
    started: Instant,
    summary: Summary,
    detail: Detail,
}
impl Entry {
    fn complete(&mut self, ok: bool, http: Option<u16>) {
        self.summary.status = if ok { "Succeeded" } else { "Failed" };
        self.summary.http_status = http;
        self.summary.elapsed_ms = Some(self.started.elapsed().as_millis() as u64);
    }
}
#[derive(Default)]
struct Buffer {
    enabled: bool,
    next_id: u64,
    entries: VecDeque<Entry>,
}

impl Buffer {
    fn trim(&mut self) {
        let mut bytes = 0;
        let keep = self
            .entries
            .iter()
            .take(MAX_ENTRIES)
            .take_while(|entry| {
                bytes += entry.summary.title.len()
                    + entry.detail.request.as_ref().map_or(0, String::len)
                    + entry.detail.output.as_ref().map_or(0, String::len);
                bytes <= MAX_BYTES
            })
            .count();
        self.entries.truncate(keep);
    }
}

#[derive(Default)]
pub(crate) struct RequestLog(Mutex<Buffer>);

#[derive(Serialize)]
pub(crate) struct Snapshot {
    enabled: bool,
    entries: Vec<Summary>,
}

impl RequestLog {
    pub(crate) fn begin(
        &self,
        kind: &'static str,
        fields: impl FnOnce() -> (String, Option<String>),
    ) -> Option<u64> {
        let mut buffer = self.0.lock().unwrap();
        if !buffer.enabled {
            return None;
        }
        let (title, request) = fields();
        buffer.next_id += 1;
        let id = buffer.next_id;
        let summary = Summary {
            id,
            time: chrono::Utc::now().timestamp_millis(),
            kind,
            title,
            has_detail: request.is_some(),
            status: "Pending",
            http_status: None,
            elapsed_ms: None,
        };
        buffer.entries.push_front(Entry {
            started: Instant::now(),
            summary,
            detail: Detail {
                request,
                output: None,
            },
        });
        buffer.trim();
        Some(id)
    }

    pub(crate) fn finish(
        &self,
        ticket: Option<u64>,
        ok: bool,
        http: Option<u16>,
        output: impl FnOnce() -> Option<String>,
    ) {
        let Some(ticket) = ticket else { return };
        let mut buffer = self.0.lock().unwrap();
        let Some(entry) = buffer.entries.iter_mut().find(|e| e.summary.id == ticket) else {
            return;
        };
        entry.complete(ok, http);
        entry.detail.output = output();
        entry.summary.has_detail = entry.detail.request.is_some() || entry.detail.output.is_some();
        buffer.trim();
    }

    fn snapshot(&self) -> Snapshot {
        let buffer = self.0.lock().unwrap();
        Snapshot {
            enabled: buffer.enabled,
            entries: buffer.entries.iter().map(|e| e.summary.clone()).collect(),
        }
    }

    pub(crate) fn enabled(&self) -> bool {
        self.0.lock().unwrap().enabled
    }

    pub(crate) fn enable(&self, enabled: bool) {
        let mut buffer = self.0.lock().unwrap();
        buffer.enabled = enabled;
        if !enabled {
            buffer.entries.clear();
        }
    }

    pub(crate) fn detail(&self, id: u64) -> Option<Detail> {
        self.0
            .lock()
            .unwrap()
            .entries
            .iter()
            .find(|entry| entry.summary.id == id)
            .map(|entry| entry.detail.clone())
    }
}

#[tauri::command]
pub(crate) fn debug_log_read(state: tauri::State<'_, AppState>) -> Snapshot {
    state.log.snapshot()
}
#[tauri::command]
pub(crate) fn debug_log_enabled(state: tauri::State<'_, AppState>) -> bool {
    state.log.enabled()
}

// IPC entries contain only the command name and its outcome. No arguments or
// response payloads from credential and database commands enter the log.
#[tauri::command]
pub(crate) fn debug_log_ipc_begin(
    state: tauri::State<'_, AppState>,
    command: String,
) -> Option<u64> {
    if command.len() > 100 || !command.bytes().all(|c| c.is_ascii_lowercase() || c == b'_') {
        return None;
    }
    state.log.begin("IPC", || (command, None))
}

#[tauri::command]
pub(crate) fn debug_log_ipc_finish(state: tauri::State<'_, AppState>, id: u64, ok: bool) {
    let mut buffer = state.log.0.lock().unwrap();
    if let Some(entry) = buffer
        .entries
        .iter_mut()
        .find(|e| e.summary.id == id && e.summary.kind == "IPC")
    {
        entry.complete(ok, None);
    }
}

#[tauri::command]
pub(crate) fn debug_log_clear(state: tauri::State<'_, AppState>) -> Snapshot {
    state.log.0.lock().unwrap().entries.clear();
    state.log.snapshot()
}
#[tauri::command]
pub(crate) fn debug_log_detail(state: tauri::State<'_, AppState>, id: u64) -> Option<Detail> {
    state.log.detail(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_is_opt_in_bounded_and_late_completions_cannot_restore_cleared_logs() {
        let log = RequestLog::default();
        assert!(log.begin("AI", || panic!("captured while off")).is_none());
        log.enable(true);
        let a = log.begin("AI", || ("POST".into(), None));
        let b = log.begin("SQL", || ("Run SQL".into(), Some("SELECT 1".into())));
        log.finish(b, false, None, || Some("fixture error".into()));
        assert_eq!(log.snapshot().entries[0].status, "Failed");
        log.enable(false);
        log.enable(true);
        log.finish(a, true, Some(200), || panic!("recording was cleared"));
        assert!(log.snapshot().entries.is_empty());
        for _ in 0..MAX_ENTRIES + 2 {
            log.begin("IPC", || ("sql_tables".into(), None));
        }
        assert_eq!(log.snapshot().entries.len(), MAX_ENTRIES);
        assert!(log.detail(3).is_none());
        assert_eq!(
            safe_text("ALTER ROLE demo PASSWORD 'fixture'"),
            "[redacted]"
        );
    }
}
