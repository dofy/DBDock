use std::{collections::HashMap, sync::Mutex};

use serde::Deserialize;
use serde_json::Value;
use tauri::ipc::{InvokeBody, InvokeError, JavaScriptChannelId, Request};
use tauri::{State, Webview};
use tokio::sync::watch;

use crate::sessions::{Conn, Session};
use crate::sql::{Change, QueryResult, SqlPool, TableData, TableInfo};
use crate::sql_browser::{TableFilter, TableMetadata};
use crate::sql_schema::SchemaChange;
use crate::sql_transfer::{ActiveSqliteTransaction, ExportFormat, FilteredExport};
use crate::store::SqlProtection;
use crate::{AppState, CmdResult, err};

use super::sql_connection;

pub(crate) fn browser_pool(s: &Session) -> &SqlPool {
    let connection = sql_connection(s);
    connection.browser.as_ref().unwrap_or(&connection.pool)
}

fn check_browser_filter(protection: SqlProtection, filter: Option<&str>) -> CmdResult<()> {
    if filter.is_some_and(|f| !f.trim().is_empty()) && protection != SqlProtection::Automatic {
        return Err("Use visual filters on protected connections".into());
    }
    Ok(())
}

// Each table read has its own cancellation token; closing one tab must not
// interrupt another tab or the SQL editor.
#[tauri::command]
pub(crate) fn begin_browser_request(
    state: State<'_, AppState>,
    request_id: String,
) -> CmdResult<()> {
    let mut requests = state.browser_requests.lock().unwrap();
    if requests.contains_key(&request_id) {
        return Err("browser request already exists".into());
    }
    let (sender, _) = tokio::sync::watch::channel(false);
    requests.insert(request_id, sender);
    Ok(())
}

#[tauri::command]
pub(crate) fn cancel_browser_request(state: State<'_, AppState>, request_id: String) {
    if let Some(sender) = state.browser_requests.lock().unwrap().remove(&request_id) {
        sender.send_replace(true);
    }
}

pub(crate) async fn browser_request<T>(
    state: &AppState,
    request_id: &str,
    operation: impl std::future::Future<Output = CmdResult<T>>,
) -> CmdResult<T> {
    registered_request(&state.browser_requests, request_id, operation).await
}

async fn registered_request<T, E: From<&'static str>>(
    requests: &Mutex<HashMap<String, watch::Sender<bool>>>,
    request_id: &str,
    operation: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, E> {
    let mut cancelled = {
        let requests = requests.lock().unwrap();
        requests
            .get(request_id)
            .ok_or("browser request cancelled")?
            .subscribe()
    };
    let result = wait_for_browser_request(&mut cancelled, operation).await;
    // Cancellation can race the last poll. Never commit a cancelled request
    // or remove a newer registration that reused its ID.
    let mut requests = requests.lock().unwrap();
    if requests
        .get(request_id)
        .is_none_or(|sender| !cancelled.same_channel(&sender.subscribe()))
    {
        return Err("browser request cancelled".into());
    }
    requests.remove(request_id);
    result
}

async fn wait_for_browser_request<T, E: From<&'static str>>(
    cancelled: &mut tokio::sync::watch::Receiver<bool>,
    operation: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, E> {
    if *cancelled.borrow() {
        return Err("browser request cancelled".into());
    }
    tokio::select! {
        biased;
        _ = cancelled.changed() => Err("browser request cancelled".into()),
        result = operation => result,
    }
}

#[tauri::command]
pub(crate) async fn sql_schemas(
    state: State<'_, AppState>,
    session_id: String,
) -> CmdResult<Vec<String>> {
    let s = state.sessions.sql(&session_id)?;
    browser_pool(&s).schemas().await.map_err(err)
}

#[tauri::command]
pub(crate) async fn sql_databases(
    state: State<'_, AppState>,
    session_id: String,
) -> CmdResult<Vec<String>> {
    let s = state.sessions.sql(&session_id)?;
    browser_pool(&s).databases().await.map_err(err)
}

#[tauri::command]
pub(crate) async fn sql_tables(
    state: State<'_, AppState>,
    session_id: String,
    schema: String,
    search: Option<String>,
    offset: Option<usize>,
) -> CmdResult<Vec<TableInfo>> {
    let s = state.sessions.sql(&session_id)?;
    let pool = browser_pool(&s);
    if let Some(offset) = offset {
        // Read one extra name to signal that the next page exists.
        return pool
            .table_page(&schema, search.as_deref().unwrap_or_default(), offset, 251)
            .await
            .map_err(err);
    }
    pool.tables(&schema).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn sql_structure(
    state: State<'_, AppState>,
    session_id: String,
    schema: String,
    table: String,
    request_id: String,
) -> CmdResult<QueryResult> {
    browser_request(&state, &request_id, async {
        let s = state.sessions.sql(&session_id)?;
        browser_pool(&s)
            .structure(&schema, &table)
            .await
            .map_err(err)
    })
    .await
}

#[tauri::command]
pub(crate) async fn sql_table_metadata(
    state: State<'_, AppState>,
    session_id: String,
    schema: String,
    table: String,
    kind: TableMetadata,
    request_id: String,
) -> CmdResult<QueryResult> {
    browser_request(&state, &request_id, async {
        let s = state.sessions.sql(&session_id)?;
        browser_pool(&s)
            .metadata(&schema, &table, kind)
            .await
            .map_err(err)
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn sql_table_data(
    state: State<'_, AppState>,
    session_id: String,
    schema: String,
    table: String,
    limit: u32,
    offset: u64,
    order_by: Option<String>,
    order_desc: bool,
    filter: Option<String>,
    visual_filter: Option<TableFilter>,
    capture_versions: bool,
    request_id: String,
) -> CmdResult<TableData> {
    browser_request(&state, &request_id, async {
        let s = state.sessions.sql(&session_id)?;
        check_browser_filter(s.sql_protection, filter.as_deref())?;
        let capture_versions = capture_versions && s.sql_protection != SqlProtection::BrowseOnly;
        browser_pool(&s)
            .table_data(
                &schema,
                &table,
                limit,
                offset,
                order_by,
                order_desc,
                filter,
                visual_filter,
                capture_versions,
            )
            .await
            .map_err(err)
    })
    .await
}

#[tauri::command]
pub(crate) async fn sql_table_count(
    state: State<'_, AppState>,
    session_id: String,
    schema: String,
    table: String,
    filter: Option<String>,
    visual_filter: Option<TableFilter>,
    request_id: String,
) -> CmdResult<String> {
    browser_request(&state, &request_id, async {
        let s = state.sessions.sql(&session_id)?;
        check_browser_filter(s.sql_protection, filter.as_deref())?;
        browser_pool(&s)
            .table_count(&schema, &table, filter, visual_filter)
            .await
            .map_err(err)
    })
    .await
}

#[tauri::command]
pub(crate) async fn sql_preview_changes(
    state: State<'_, AppState>,
    session_id: String,
    schema: String,
    table: String,
    changes: Vec<Change>,
) -> CmdResult<Vec<String>> {
    let s = state.sessions.sql(&session_id)?;
    browser_pool(&s)
        .change_sql(&schema, &table, &changes)
        .await
        .map_err(err)
}

#[tauri::command]
pub(crate) async fn sql_apply_changes(
    state: State<'_, AppState>,
    session_id: String,
    schema: String,
    table: String,
    changes: Vec<Change>,
    confirmed: bool,
) -> CmdResult<usize> {
    let s = state.sessions.sql(&session_id)?;
    s.sql_protection.check_execution(confirmed).map_err(err)?;
    browser_pool(&s)
        .apply(&schema, &table, &changes)
        .await
        .map_err(err)
}

#[tauri::command]
pub(crate) fn sql_preview_schema(
    state: State<'_, AppState>,
    session_id: String,
    schema: String,
    table: String,
    change: SchemaChange,
) -> CmdResult<String> {
    let s = state.sessions.sql(&session_id)?;
    browser_pool(&s)
        .schema_sql(&schema, &table, &change)
        .map_err(err)
}

#[tauri::command]
pub(crate) async fn sql_apply_schema(
    state: State<'_, AppState>,
    session_id: String,
    schema: String,
    table: String,
    change: SchemaChange,
    confirmed: bool,
) -> CmdResult<()> {
    let s = state.sessions.sql(&session_id)?;
    s.sql_protection.check_execution(confirmed).map_err(err)?;
    if matches!(&change, SchemaChange::Drop { .. }) && !confirmed {
        return Err("Confirm this SQL operation first".into());
    }
    let db = browser_pool(&s);
    let sql = db.schema_sql(&schema, &table, &change).map_err(err)?;
    db.apply_schema(sql).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn sql_import_rows(
    state: State<'_, AppState>,
    session_id: String,
    schema: String,
    table: String,
    columns: Vec<String>,
    rows: Vec<Vec<Value>>,
    confirmed: bool,
) -> CmdResult<usize> {
    let s = state.sessions.sql(&session_id)?;
    s.sql_protection.check_execution(confirmed).map_err(err)?;
    if !confirmed {
        return Err("Confirm this SQL operation first".into());
    }
    browser_pool(&s)
        .import_rows(&schema, &table, columns, rows)
        .await
        .map_err(err)
}

#[tauri::command]
pub(crate) async fn sql_export_query(
    state: State<'_, AppState>,
    session_id: String,
    sql: String,
    path: String,
    format: ExportFormat,
    request_id: String,
    progress: tauri::ipc::Channel<u64>,
    confirmed: bool,
) -> CmdResult<u64> {
    browser_request(&state, &request_id, async {
        let s = state.sessions.sql(&session_id)?;
        s.sql_protection.check_execution(confirmed).map_err(err)?;
        if !confirmed {
            return Err("Confirm the query before exporting.".into());
        }
        // Preserve the transaction, search path and temporary objects of the editor.
        let conn = sql_connection(&s);
        conn.editor
            .run(request_id.clone(), async {
                conn.pool
                    .export_query(sql, std::path::Path::new(&path), format, |n| {
                        let _ = progress.send(n);
                    })
                    .await
                    .map_err(err)
            })
            .await
    })
    .await
}

fn export_error(code: &str, message: &str) -> InvokeError {
    InvokeError(serde_json::json!({ "code": code, "message": message }))
}

fn table_export_failure(filtered: bool, error: anyhow::Error) -> InvokeError {
    if !filtered {
        return err(error).into();
    }
    if error.is::<ActiveSqliteTransaction>() {
        export_error("transactionActive", &error.to_string())
    } else if error.is::<sqlx::Error>() {
        export_error(
            "queryFailed",
            "Cannot export matching rows. Check the filter and reload the table.",
        )
    } else if error.is::<std::io::Error>() || error.is::<tokio::task::JoinError>() {
        export_error("writeFailed", "Cannot write the export file.")
    } else {
        export_error("invalidScope", "Invalid table export scope")
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TableExportRequest {
    #[serde(rename = "requestId")]
    _request_id: String,
    session_id: String,
    schema: String,
    table: String,
    path: String,
    format: ExportFormat,
    source: Option<String>,
    filtered: Option<FilteredExport>,
    progress: Option<JavaScriptChannelId>,
}

impl TableExportRequest {
    // Tauri ignores extra argument names, and serde accepts positional structs
    // and null Option fields. Only the exact legacy shape implies a full table.
    fn parse(body: &Value) -> Result<Self, InvokeError> {
        let invalid = || export_error("invalidScope", "Invalid table export scope");
        let args = body.as_object().ok_or_else(invalid)?;
        if args.values().any(Value::is_null) || !body["format"].is_string() {
            return Err(invalid());
        }
        if let Some(scope) = args.get("filtered") {
            let fields = scope.as_object().ok_or_else(invalid)?;
            if fields.values().any(Value::is_null)
                || fields.contains_key("filter") == fields.contains_key("visualFilter")
            {
                return Err(invalid());
            }
            if let Some(visual) = scope.get("visualFilter") {
                let conditions = visual["conditions"].as_array().ok_or_else(invalid)?;
                if visual.as_object().ok_or_else(invalid)?.len() != 2
                    || !conditions.iter().all(|c| {
                        c.as_object().is_some_and(|o| o.len() == 3) && c["operator"].is_string()
                    })
                {
                    return Err(invalid());
                }
            }
        }
        let request = Self::deserialize(body).map_err(|_| invalid())?;
        match (request.source.as_deref(), &request.filtered) {
            (None, None) if request.progress.is_none() => Ok(request),
            (Some("table"), None) | (Some("filtered"), Some(_)) => Ok(request),
            _ => Err(invalid()),
        }
    }

    fn check_filter(&self, protection: SqlProtection) -> Result<(), InvokeError> {
        check_browser_filter(
            protection,
            self.filtered.as_ref().and_then(|f| f.filter.as_deref()),
        )
        .map_err(|message| export_error("protected", &message))
    }

    fn target<'a>(&self, pool: Option<&'a SqlPool>) -> Result<&'a SqlPool, InvokeError> {
        if self.filtered.is_some() && matches!(pool, None | Some(SqlPool::D1(_))) {
            return Err(export_error(
                "unsupported",
                "Filtered export is unavailable for this database.",
            ));
        }
        pool.ok_or_else(|| "not a SQL session".into())
    }
}

#[tauri::command]
pub(crate) async fn sql_export_table(
    state: State<'_, AppState>,
    webview: Webview,
    request: Request<'_>,
    request_id: String,
) -> Result<u64, InvokeError> {
    let (pending, filtered) = registered_request(&state.browser_requests, &request_id, async {
        let InvokeBody::Json(body) = request.body() else {
            return Err(export_error("invalidScope", "Invalid table export scope"));
        };
        let mut args = TableExportRequest::parse(body)?;
        let progress = args
            .progress
            .take()
            .map(|id| id.channel_on::<_, u64>(webview));
        let s = state.sessions.get(&args.session_id)?;
        let pool = args.target(matches!(&s.conn, Conn::Sql(_)).then(|| browser_pool(&s)))?;
        args.check_filter(s.sql_protection)?;
        let filtered = args.filtered.is_some();
        let pending = pool
            .stage_table_export(
                &args.schema,
                &args.table,
                std::path::Path::new(&args.path),
                args.format,
                args.filtered,
                |n| {
                    if let Some(channel) = &progress {
                        let _ = channel.send(n);
                    }
                },
            )
            .await
            .map_err(|e| table_export_failure(filtered, e))?;
        Ok((pending, filtered))
    })
    .await?;
    // Dropping an in-flight Tokio rename would not stop the filesystem operation.
    pending
        .publish()
        .await
        .map_err(|e| table_export_failure(filtered, e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn export_request(extra: Value) -> Value {
        let mut body = json!({
            "requestId":"r", "sessionId":"s", "schema":"main",
            "table":"sample", "format":"csv", "path":"test.csv"
        });
        body.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        body
    }

    #[test]
    fn table_export_accepts_legacy_and_explicit_sources_and_checks_effective_protection() {
        use SqlProtection::*;
        let parse = |extra| TableExportRequest::parse(&export_request(extra)).unwrap();
        assert!(parse(json!({})).filtered.is_none());
        let table = parse(json!({"source":"table","progress":"__CHANNEL__:42"}));
        assert!(table.filtered.is_none() && table.progress.is_some());
        let raw =
            parse(json!({"source":"filtered","filtered":{"filter":"id > 5","orderDesc":false}}));
        let visual = parse(json!({"source":"filtered","filtered":{
            "orderDesc":false, "visualFilter":{"matchAny":false,"conditions":[
                {"column":"id","operator":"greater","value":"5"}
            ]}
        }}));
        raw.check_filter(Automatic).unwrap();
        for protection in [Confirm, BrowseOnly, Automatic.effective("production")] {
            assert_eq!(
                raw.check_filter(protection).unwrap_err().0["code"],
                "protected"
            );
            visual.check_filter(protection).unwrap();
        }
    }

    #[test]
    fn filtered_export_returns_structured_errors_without_database_details() {
        let d1 =
            SqlPool::D1(crate::d1::D1Client::new("fixture", "db", Some("fixture".into())).unwrap());
        let request = TableExportRequest::parse(&export_request(json!({
            "source":"filtered", "filtered":{"filter":"id=1","orderDesc":false}
        })))
        .unwrap();
        // MongoDB sessions have no SQL browser pool.
        for pool in [None, Some(&d1)] {
            let error = request.target(pool).err().unwrap().0;
            assert_eq!(error["code"], "unsupported");
            assert!(error["message"].is_string());
        }
        let legacy = TableExportRequest::parse(&export_request(json!({}))).unwrap();
        assert!(legacy.target(Some(&d1)).is_ok());
        assert_eq!(legacy.target(None).err().unwrap().0, "not a SQL session");
        let failure = sqlx::Error::Protocol("private data".to_owned());
        let error = table_export_failure(true, failure.into()).0;
        assert_eq!(error["code"], "queryFailed");
        assert!(!error.to_string().contains("private data"));
        assert_eq!(
            table_export_failure(true, ActiveSqliteTransaction.into()).0["code"],
            "transactionActive"
        );
        assert_eq!(
            table_export_failure(true, std::io::Error::other("write").into()).0["code"],
            "writeFailed"
        );
        assert_eq!(
            table_export_failure(true, anyhow::anyhow!("bad")).0["code"],
            "invalidScope"
        );
        assert_eq!(
            table_export_failure(false, anyhow::anyhow!("legacy")).0,
            "legacy"
        );
    }

    #[test]
    fn table_export_rejects_malformed_ipc_instead_of_ignoring_scope() {
        let invalid = |extra: Value| {
            let body = export_request(extra);
            let error = TableExportRequest::parse(&body)
                .err()
                .expect("must reject invalid scope");
            assert_eq!(error.0["code"], "invalidScope", "{body}");
        };
        for extra in [
            json!({"source":null}),
            json!({"source":false}),
            json!({"source":"other"}),
            json!({"source":"filtered"}),
            json!({"source":"filtered","filtered":null}),
            json!({"source":"table","filtered":null}),
            json!({"source":"table","filtered":{"filter":"id=1","orderDesc":false}}),
            json!({"filtered":{"filter":"id=1","orderDesc":false}}),
            json!({"filter":"id=1"}),
            json!({"orderBy":"id"}),
            json!({"sql":"SELECT 1"}),
            json!({"progress":"__CHANNEL__:42"}),
            json!({"source":"table","progress":"invalid"}),
            json!({"soruce":"filtered"}),
        ] {
            invalid(extra);
        }
        for scope in [
            json!([]),
            json!({"filter":"id=1"}),
            json!({"orderBy":"id","orderDesc":true}),
            json!({"orderBy":"id","orderDesc":false}),
            json!({"filter":"id=1","orderBy":42,"orderDesc":false}),
            json!({"filter":"id=1","orderBy":"id","orderDesc":"false"}),
            json!({"orderBy":"id","orderDesc":false,"filter":null}),
            json!({"filter":"id=1","orderDesc":false,"visualFilter":null}),
            json!({"filter":"id=1","orderDesc":false,"orderBy":null}),
            json!({"filter":"id=1","orderBy":"id","orderDesc":true,"limit":1}),
            json!({"filter":"id=1","orderDesc":false,"offset":1}),
            json!({"orderDesc":false,"visualFilter":[false,[["id","equals","1"]]]}),
            json!({"orderDesc":false,"visualFilter":{"matchAny":true,"conditions":[["id","equals","1"]]}}),
            json!({"orderDesc":false,"visualFilter":{"matchAny":true,"conditions":[
                {"column":"id","operator":"unknown","value":"1"}
            ]}}),
            json!({"orderDesc":false,"visualFilter":{"matchAny":true,"conditions":[
                {"column":"id","operator":"equals","value":"1","sql":"id=1"}
            ]}}),
        ] {
            invalid(json!({"source":"filtered","filtered":scope}));
        }
    }

    #[tokio::test]
    async fn cancelled_table_export_cannot_publish_or_remove_a_newer_request() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let db = SqlPool::Lite(pool);
        db.execute(
            "CREATE TABLE sample(id INTEGER); \
            WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<5001) \
            INSERT INTO sample SELECT n FROM nums"
                .into(),
        )
        .await
        .unwrap();
        let dir = std::env::temp_dir().join(format!("dbdock-cancel-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("test.csv");
        std::fs::write(&path, "previous").unwrap();
        let requests = Mutex::new(HashMap::new());
        for during_stream in [true, false] {
            requests
                .lock()
                .unwrap()
                .insert("r".into(), watch::channel(false).0);
            let cancel = || {
                let mut map = requests.lock().unwrap();
                map.remove("r").unwrap().send_replace(true);
                map.insert("r".into(), watch::channel(false).0);
            };
            let result = registered_request(&requests, "r", async {
                let scope =
                    serde_json::from_value(json!({"filter":"id>0","orderDesc":false})).unwrap();
                let staged = db
                    .stage_table_export(
                        "main",
                        "sample",
                        &path,
                        ExportFormat::Csv,
                        Some(scope),
                        |n| {
                            if during_stream && n == 1000 {
                                cancel();
                            }
                        },
                    )
                    .await
                    .map_err(err)?;
                if !during_stream {
                    cancel();
                }
                Ok::<_, String>(staged)
            })
            .await;
            assert_eq!(result.err().as_deref(), Some("browser request cancelled"));
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "previous");
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
            assert_eq!(
                registered_request(&requests, "r", async { Ok::<_, String>(7) })
                    .await
                    .unwrap(),
                7
            );
            assert!(requests.lock().unwrap().is_empty());
        }
        requests
            .lock()
            .unwrap()
            .insert("r".into(), watch::channel(false).0);
        let bad = export_request(json!({"source":"filtered"}));
        assert!(
            registered_request(&requests, "r", async { TableExportRequest::parse(&bad) })
                .await
                .is_err()
        );
        assert!(requests.lock().unwrap().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn browser_cancellation_drops_only_its_own_read() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        struct DropFlag(Arc<AtomicBool>);
        impl Drop for DropFlag {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let (sender, mut receiver) = tokio::sync::watch::channel(false);
        let (_other_sender, mut other_receiver) = tokio::sync::watch::channel(false);
        let dropped = Arc::new(AtomicBool::new(false));
        let flag = DropFlag(dropped.clone());
        let task = tokio::spawn(async move {
            super::wait_for_browser_request(&mut receiver, async move {
                let _flag = flag;
                std::future::pending::<super::CmdResult<()>>().await
            })
            .await
        });
        tokio::task::yield_now().await;
        sender.send_replace(true);
        assert_eq!(
            task.await.unwrap().unwrap_err(),
            "browser request cancelled"
        );
        assert!(dropped.load(Ordering::SeqCst));
        assert_eq!(
            super::wait_for_browser_request(&mut other_receiver, async { Ok::<_, String>(42) })
                .await
                .unwrap(),
            42
        );
        let mut already_cancelled = sender.subscribe();
        assert!(
            super::wait_for_browser_request(&mut already_cancelled, async { Ok::<_, String>(()) })
                .await
                .is_err()
        );
    }
}
