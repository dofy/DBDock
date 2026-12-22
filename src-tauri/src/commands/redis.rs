use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::redis_db::{KeyValue, RedisConn, ScanPage};
use crate::redis_edit::{
    EditSnapshot, RedisCreateKeyRequest, RedisCreateKeyResult, RedisCreateValue,
    RedisEditError, RedisUpdateRequest, RedisUpdateResponse, RedisWriteOpKind, WriteIntent,
};
use crate::sessions::{Conn, Session};
use crate::{AppState, CmdResult, err};

fn redis(s: &Session) -> CmdResult<&RedisConn> {
    match &s.conn {
        Conn::Redis(r) => Ok(r),
        _ => Err("not a Redis session".into()),
    }
}

#[tauri::command]
pub(crate) async fn redis_scan(
    state: State<'_, AppState>,
    session_id: String,
    cursor: u64,
    pattern: String,
    count: u32,
) -> CmdResult<ScanPage> {
    let s = state.sessions.get(&session_id)?;
    redis(&s)?.scan(cursor, &pattern, count).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn redis_get(
    state: State<'_, AppState>,
    session_id: String,
    key: String,
) -> CmdResult<KeyValue> {
    let s = state.sessions.get(&session_id)?;
    redis(&s)?.get(&key).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn redis_delete(
    state: State<'_, AppState>,
    session_id: String,
    key: String,
) -> CmdResult<i64> {
    let s = state.sessions.get(&session_id)?;
    redis(&s)?.delete(&key).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn redis_command(
    state: State<'_, AppState>,
    session_id: String,
    line: String,
) -> CmdResult<Value> {
    let s = state.sessions.get(&session_id)?;
    redis(&s)?.command(&line).await.map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedisDbInfo {
    db: i64,
    dbsize: i64,
}

#[tauri::command]
pub(crate) async fn redis_select(
    state: State<'_, AppState>,
    session_id: String,
    db: Option<i64>,
) -> CmdResult<RedisDbInfo> {
    let s = state.sessions.get(&session_id)?;
    let r = redis(&s)?;
    if let Some(db) = db {
        r.select(db).await.map_err(err)?;
    }
    Ok(RedisDbInfo {
        db: r.db().await,
        dbsize: r.dbsize().await.map_err(err)?,
    })
}

#[tauri::command]
pub(crate) async fn redis_edit_snapshot(
    state: State<'_, AppState>,
    sid: String,
    db: u32,
    key_id: String,
) -> Result<EditSnapshot, RedisEditError> {
    let s = state.sessions.get(&sid).map_err(RedisEditError::other)?;
    let r = redis(&s).map_err(RedisEditError::other)?;
    crate::redis_edit::snapshot(r, db, &key_id).await
}

#[tauri::command]
pub(crate) fn redis_write_intent(
    state: State<'_, AppState>,
    sid: String,
    db: u32,
    key_id: String,
    op_kind: RedisWriteOpKind,
) -> Result<WriteIntent, RedisEditError> {
    let s = state.sessions.get(&sid).map_err(RedisEditError::other)?;
    let _ = redis(&s).map_err(RedisEditError::other)?;
    crate::redis_edit::write_intent(&state.sessions.edit_nonces, &sid, db, &key_id, op_kind)
}

#[tauri::command]
pub(crate) async fn redis_update(
    state: State<'_, AppState>,
    sid: String,
    req: RedisUpdateRequest,
) -> Result<RedisUpdateResponse, RedisEditError> {
    let s = state.sessions.get(&sid).map_err(RedisEditError::other)?;
    let r = redis(&s).map_err(RedisEditError::other)?;
    crate::redis_edit::update(r, &state.sessions.edit_nonces, &sid, req).await
}

#[tauri::command]
pub(crate) async fn redis_create_key(
    state: State<'_, AppState>,
    sid: String,
    db: u32,
    key: String,
    key_id: Option<String>,
    value: RedisCreateValue,
    ttl_ms: Option<u64>,
    confirm_nonce: Option<String>,
) -> Result<RedisCreateKeyResult, RedisEditError> {
    let s = state.sessions.get(&sid).map_err(RedisEditError::other)?;
    let r = redis(&s).map_err(RedisEditError::other)?;
    let req = RedisCreateKeyRequest {
        db,
        key,
        key_id,
        value,
        ttl_ms,
        confirm_nonce,
    };
    crate::redis_edit::create_key(r, &state.sessions.edit_nonces, &sid, req).await
}
