mod query;
mod transport;

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use rmcp::{
    ServerHandler,
    handler::server::wrapper::Parameters,
    model::{CallToolResult, Implementation, ServerCapabilities, ServerConfig},
    tool, tool_handler, tool_router,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{Emitter, Manager};
use tokio::sync::oneshot;

use crate::{
    sessions::{Conn, Session, open_session_with_access},
    sql::TableInfo,
    sql_browser::TableMetadata,
    store::{Kind, Store},
};

pub use transport::bridge;
pub(crate) use transport::start;

#[tauri::command]
pub(crate) fn mcp_executable() -> crate::CmdResult<String> {
    std::env::current_exe()
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|e| e.to_string())
}

#[derive(Default)]
pub(crate) struct DraftRequests(Mutex<HashMap<String, oneshot::Sender<bool>>>);

#[tauri::command]
pub(crate) fn mcp_draft_pending(
    requests: tauri::State<'_, DraftRequests>,
    state: tauri::State<'_, crate::AppState>,
    id: String,
    connection_id: String,
) -> bool {
    requests.0.lock().unwrap().contains_key(&id)
        && state
            .store
            .get(&connection_id)
            .is_ok_and(|c| c.mcp_enabled())
}

#[tauri::command]
pub(crate) fn finish_mcp_draft(state: tauri::State<'_, DraftRequests>, id: String, opened: bool) {
    if let Some(sender) = state.0.lock().unwrap().remove(&id) {
        let _ = sender.send(opened);
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DraftEvent {
    id: String,
    connection_id: String,
    sql: String,
}

#[derive(Clone)]
struct Server {
    store: Arc<Store>,
    app: Option<tauri::AppHandle>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Objects {
    connection_id: String,
    kind: ObjectKind,
    /// Schema to search. Defaults to the connection's current schema.
    schema: Option<String>,
    search: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
}
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum ObjectKind {
    Databases,
    Schemas,
    Tables,
}
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Table {
    connection_id: String,
    schema: Option<String>,
    table: String,
}
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Query {
    connection_id: String,
    sql: String,
    /// Positional scalars. Use $1, $2 for PostgreSQL or ? for SQLite and MySQL.
    #[serde(default)]
    params: Vec<Value>,
    /// Default 100, maximum 1000.
    limit: Option<usize>,
}
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Draft {
    connection_id: String,
    sql: String,
}

type ToolResult = Result<CallToolResult, String>;

async fn bounded(future: impl Future<Output = Result<Value>>) -> ToolResult {
    let value = tokio::time::timeout(Duration::from_secs(35), future)
        .await
        .map_err(|_| "DBDock operation timed out".to_owned())?
        .map_err(crate::err)?;
    if serde_json::to_vec(&value).map_err(|e| e.to_string())?.len() > query::MAX_BYTES {
        return Err("Result exceeds the byte limit; narrow the request".into());
    }
    Ok(CallToolResult::structured(value))
}

#[tool_handler]
impl ServerHandler for Server {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("DBDock", env!("CARGO_PKG_VERSION")))
    }
}

#[tool_router]
impl Server {
    fn new(store: Arc<Store>, app: Option<tauri::AppHandle>) -> Self {
        Self { store, app }
    }

    async fn logged_tool(&self, name: &'static str, sql: Option<&str>, future: impl Future<Output = Result<Value>>) -> ToolResult {
        let state = self.app.as_ref().and_then(|app| app.try_state::<crate::AppState>());
        let ticket = state.as_ref().and_then(|s| s.log.begin("MCP", || (name.into(), sql.map(crate::debug_log::safe_text))));
        let result = bounded(future).await;
        if let Some(state) = state {
            state.log.finish(ticket, result.is_ok(), None, || None);
        }
        result
    }

    async fn session(&self, id: &str, query: bool, explain: bool) -> Result<(Session, String)> {
        let store = self.store.clone();
        let id = id.to_owned();
        let (cfg, secrets) =
            tokio::task::spawn_blocking(move || store.mcp_connection(&id, query, explain))
                .await??;
        let (session, _, schema) = open_session_with_access(&cfg, secrets, true).await?;
        Ok((session, schema))
    }

    async fn execute(&self, args: Query, explain: bool) -> ToolResult {
        self.logged_tool(if explain { "explain_sql" } else { "query_sql" }, Some(&args.sql), async {
            let (session, _) = self.session(&args.connection_id, !explain, explain).await?;
            let Conn::Sql(conn) = &session.conn else {
                anyhow::bail!("Expected a SQL connection")
            };
            let result = query::run(
                &conn.pool,
                &args.sql,
                &args.params,
                args.limit.unwrap_or(100),
                explain,
            )
            .await?;
            Ok(serde_json::to_value(result)?)
        })
        .await
    }

    #[tool(
        description = "List authorized SQL connections and their permitted tools. Use the returned id as connectionId.",
        annotations(read_only_hint = true)
    )]
    async fn list_connections(&self) -> ToolResult {
        self.logged_tool("list_connections", None, async {
            let connections: Vec<_> = self.store.list()?.into_iter().filter(|c| c.mcp_enabled()).map(|c| {
                let mut tools = vec!["list_objects", "describe_table", "open_sql_draft"];
                if c.mcp_queries() { tools.push("query_sql"); }
                if c.mcp_plans() { tools.push("explain_sql"); }
                json!({"id":c.id, "name":c.name, "kind":c.kind, "group":c.group, "environment":c.env, "tools":tools})
            }).collect();
            Ok(json!({"connections":connections}))
        }).await
    }

    #[tool(
        description = "List databases, schemas, or tables and views in a schema. Filter names and page using nextOffset.",
        annotations(read_only_hint = true)
    )]
    async fn list_objects(&self, Parameters(args): Parameters<Objects>) -> ToolResult {
        self.logged_tool("list_objects", None, async {
            let limit = args.limit.unwrap_or(100);
            ensure!((1..=1000).contains(&limit), "Invalid limit");
            let (session, default_schema) = self.session(&args.connection_id, false, false).await?;
            let Conn::Sql(conn) = &session.conn else {
                anyhow::bail!("Expected SQL")
            };
            let pool = &conn.pool;
            let sql = match args.kind {
                ObjectKind::Databases => {
                    let names = match pool.dialect() {
                        Kind::Postgres => crate::sql::SqlPool::pg_databases_sql(),
                        Kind::Mysql => pool.schema_names_sql(),
                        _ => "SELECT 'main' AS name",
                    };
                    format!("SELECT name, 'database' AS kind FROM ({names}) dbs")
                }
                ObjectKind::Schemas => format!("SELECT name, 'schema' AS kind FROM ({}) schemas_list", pool.schema_names_sql()),
                ObjectKind::Tables => pool.tables_sql(args.schema.as_deref().unwrap_or(&default_schema)),
            };
            let offset = args.offset.unwrap_or(0);
            let search = args.search.unwrap_or_default();
            let pattern = search.replace('!', "!!").replace('%', "!%").replace('_', "!_");
            let literal = pool.quote_lit(&format!("%{pattern}%"));
            let sql = format!("SELECT name, kind FROM ({sql}) objects WHERE lower(name) LIKE lower({literal}) ESCAPE '!' ORDER BY name LIMIT {} OFFSET {offset}", limit + 1);
            let result = pool.execute(sql).await?.into_iter().next().unwrap_or_default();
            let mut page = Vec::new();
            for row in result.rows {
                let name = row.first().and_then(Value::as_str).context("Invalid catalog name")?;
                let kind = row.get(1).and_then(Value::as_str).context("Invalid catalog type")?.to_lowercase();
                let kind = match args.kind {
                    ObjectKind::Tables if kind.contains("view") => "view",
                    ObjectKind::Tables => "table",
                    _ => &kind,
                };
                page.push(TableInfo { name: name.to_owned(), kind: kind.to_owned() });
            }
            let next = (page.len() > limit).then(|| offset.saturating_add(limit));
            page.truncate(limit);
            Ok(json!({"objects":page,"nextOffset":next}))
        })
        .await
    }

    #[tool(
        description = "Read column definitions, primary keys, indexes and foreign keys for one table.",
        annotations(read_only_hint = true)
    )]
    async fn describe_table(&self, Parameters(args): Parameters<Table>) -> ToolResult {
        self.logged_tool("describe_table", None, async {
            let (session, default_schema) = self.session(&args.connection_id, false, false).await?;
            let Conn::Sql(conn) = &session.conn else {
                anyhow::bail!("Expected SQL")
            };
            let schema = args.schema.unwrap_or(default_schema);
            let pool = &conn.pool;
            let columns = pool.structure(&schema, &args.table).await?;
            ensure!(!columns.rows.is_empty(), "Table not found or inaccessible");
            let indexes = pool
                .metadata(&schema, &args.table, TableMetadata::Indexes)
                .await?;
            let foreign_keys = pool
                .metadata(&schema, &args.table, TableMetadata::ForeignKeys)
                .await?;
            Ok(json!({"columns":columns,"indexes":indexes,"foreignKeys":foreign_keys}))
        })
        .await
    }

    #[tool(
        description = "Execute one parameterized read-only SELECT in the saved database. Returns columns, rows, elapsedMs and truncated.",
        annotations(read_only_hint = true)
    )]
    async fn query_sql(&self, Parameters(args): Parameters<Query>) -> ToolResult {
        self.execute(args, false).await
    }

    #[tool(
        description = "Get an estimated plan for a SELECT. Uses plain EXPLAIN; no ANALYZE.",
        annotations(read_only_hint = true)
    )]
    async fn explain_sql(&self, Parameters(args): Parameters<Query>) -> ToolResult {
        self.execute(args, true).await
    }

    #[tool(
        description = "Open SQL in a new DBDock editor tab on this connection for human review. Never executes the draft."
    )]
    async fn open_sql_draft(&self, Parameters(args): Parameters<Draft>) -> ToolResult {
        self.logged_tool("open_sql_draft", None, async {
            ensure!(
                self.store
                    .list()?
                    .iter()
                    .any(|c| c.id == args.connection_id && c.mcp_enabled()),
                "Connection is unavailable to MCP"
            );
            ensure!(
                !args.sql.trim().is_empty() && args.sql.len() <= 64 * 1024,
                "Invalid SQL draft size"
            );
            let app = self
                .app
                .as_ref()
                .context("Open the DBDock app to receive drafts")?;
            let id = uuid::Uuid::new_v4().to_string();
            let requests = app.state::<DraftRequests>();
            let (sender, receiver) = oneshot::channel();
            requests.0.lock().unwrap().insert(id.clone(), sender);
            struct Pending<'a>(&'a DraftRequests, &'a str);
            impl Drop for Pending<'_> {
                fn drop(&mut self) {
                    self.0.0.lock().unwrap().remove(self.1);
                }
            }
            let _pending = Pending(&requests, &id);
            app.emit_to(
                "main",
                "mcp-draft",
                DraftEvent {
                    id: id.clone(),
                    connection_id: args.connection_id,
                    sql: args.sql,
                },
            )?;
            ensure!(
                receiver.await?,
                "Could not open the draft on this connection"
            );
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_focus();
            }
            Ok(json!({"opened":true}))
        })
        .await
    }
}

#[cfg(test)]
mod tests;
