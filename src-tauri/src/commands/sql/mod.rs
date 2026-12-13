pub(crate) mod browser;
pub(crate) mod files;

use tauri::State;

use crate::sessions::{Conn, Session};
use crate::sql::{CompletionColumn, CompletionSession, QueryExecution, SqlConn};
use crate::sql_browser::CompletionForeignKey;
use crate::sql_plan::{ExecutionPlan, PlanMode};
use crate::store::SqlProtection;
use crate::{AppState, CmdResult, err, sql_protection};
use crate::debug_log::safe_text;

fn sql_connection(session: &Session) -> &SqlConn {
    let Conn::Sql(connection) = &session.conn else {
        unreachable!()
    };
    connection
}

#[tauri::command]
pub(crate) fn sql_needs_confirmation(
    state: State<'_, AppState>,
    session_id: String,
    sql: String,
) -> CmdResult<bool> {
    let s = state.sessions.sql(&session_id)?;
    Ok(s.sql_protection == SqlProtection::Confirm
        && sql_protection::needs_confirmation(&sql, sql_connection(&s).pool.dialect()))
}

#[tauri::command]
pub(crate) async fn sql_execute(
    state: State<'_, AppState>,
    session_id: String,
    sql: String,
    confirmed: bool,
    request_id: String,
) -> CmdResult<QueryExecution> {
    let s = state.sessions.sql(&session_id)?;
    let pool = &sql_connection(&s).pool;
    let metadata_changed = sql_protection::needs_confirmation(&sql, pool.dialect());
    if s.sql_protection != SqlProtection::Confirm || (!confirmed && metadata_changed) {
        s.sql_protection.check_execution(confirmed).map_err(err)?;
    }
    let ticket = state.log.begin("SQL", || ("Run SQL".into(), Some(safe_text(&sql))));
    let can_export_all = pool.exportable(&sql);
    let results = sql_connection(&s)
        .editor
        .run(request_id, async {
            pool.editor_results(&sql).await.map_err(err)
        })
        .await;
    state.log.finish(ticket, results.is_ok(), None, || {
        results.as_ref().err().map(|error| safe_text(error))
    });
    let results = results?;
    Ok(QueryExecution {
        results,
        metadata_changed,
        can_export_all,
    })
}

#[tauri::command]
pub(crate) async fn sql_execution_plan(
    state: State<'_, AppState>,
    session_id: String,
    sql: String,
    mode: PlanMode,
    confirmed: bool,
    request_id: String,
) -> CmdResult<ExecutionPlan> {
    let s = state.sessions.sql(&session_id)?;
    let title = match mode { PlanMode::Explain => "Explain SQL", PlanMode::Analyze => "Analyze SQL" };
    let ticket = state.log.begin("SQL", || (title.into(), Some(safe_text(&sql))));
    let result = sql_connection(&s).editor.run(request_id,async { sql_connection(&s)
        .pool
        .execution_plan(&sql, mode, s.sql_protection, confirmed)
        .await
        .map_err(err) }).await;
    state.log.finish(ticket, result.is_ok(), None, || result.as_ref().err().map(|error| safe_text(error)));
    result
}

#[tauri::command]
pub(crate) async fn sql_cancel(
    state: State<'_, AppState>,
    session_id: String,
    request_id: String,
) -> CmdResult<()> {
    let s = state.sessions.sql(&session_id)?;
    let conn = sql_connection(&s);
    conn.editor
        .cancel(&request_id, conn.cancel())
        .await
        .map_err(err)
}

#[tauri::command]
pub(crate) async fn sql_completion_session(
    state: State<'_, AppState>,
    session_id: String,
) -> CmdResult<CompletionSession> {
    let s = state.sessions.sql(&session_id)?;
    sql_connection(&s)
        .pool
        .completion_session()
        .await
        .map_err(err)
}

#[tauri::command]
pub(crate) async fn sql_columns(
    state: State<'_, AppState>,
    session_id: String,
    schema: String,
) -> CmdResult<std::collections::BTreeMap<String, Vec<CompletionColumn>>> {
    let s = state.sessions.sql(&session_id)?;
    sql_connection(&s).pool.columns(&schema).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn sql_completion_foreign_keys(
    state: State<'_, AppState>,
    session_id: String,
    schema: String,
    table: String,
) -> CmdResult<Vec<CompletionForeignKey>> {
    let s = state.sessions.sql(&session_id)?;
    sql_connection(&s)
        .pool
        .completion_foreign_keys(&schema, &table)
        .await
        .map_err(err)
}
