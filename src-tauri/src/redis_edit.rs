//! Typed Redis editing backend (1.6.1 B1).
//!
//! Scope: string value updates (`string_set`), TTL updates (`ttl_set`), TTL clear
//! (`ttl_persist`), and read-only snapshot metadata for all key types. Key creation
//! (B3) and collection edits (B4) are reserved enum variants returning `unsupported`.
//!
//! NOTE: Production confirmation nonces are an accidental-write guardrail for the UI,
//! not a security boundary against a compromised frontend. Redis ACLs and roles remain
//! the actual authorization boundary.

use std::collections::HashMap;
use std::fmt;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use redis::aio::MultiplexedConnection;
use redis::{RedisError, Value as RValue};
use serde::{Deserialize, Serialize};

use crate::redis_db::RedisConn;

/// Maximum editable string size in bytes (1 MiB).
pub(crate) const MAX_EDITABLE_BYTES: usize = 1_048_576;

/// Lifetime of a single-use production confirmation nonce.
pub(crate) const NONCE_TTL: Duration = Duration::from_secs(60);

/// Minimum supported Redis version for editing (6.0.9).
const MIN_REDIS_VERSION: RedisVersion = RedisVersion { major: 6, minor: 0, patch: 9 };

/// First Redis version supporting `PEXPIRETIME` (7.0.0).
const PEXPIRETIME_VERSION: RedisVersion = RedisVersion { major: 7, minor: 0, patch: 0 };

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct RedisVersion {
    pub(crate) major: u32,
    pub(crate) minor: u32,
    pub(crate) patch: u32,
}

impl RedisVersion {
    pub(crate) fn is_supported(self) -> bool {
        self >= MIN_REDIS_VERSION
    }

    pub(crate) fn supports_pexpiretime(self) -> bool {
        self >= PEXPIRETIME_VERSION
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CachedRedisVersion {
    pub(crate) raw: String,
    pub(crate) parsed: Option<RedisVersion>,
}

impl CachedRedisVersion {
    pub(crate) fn is_supported(&self) -> bool {
        self.parsed.is_some_and(RedisVersion::is_supported)
    }

    pub(crate) fn supports_pexpiretime(&self) -> bool {
        self.parsed.is_some_and(RedisVersion::supports_pexpiretime)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum EditBlockedReason {
    Binary,
    TooLarge,
    UnsupportedType,
    ServerTooOld,
    NotFound,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum EditValue {
    String { text: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EditSnapshot {
    pub(crate) db: u32,
    pub(crate) key_id: String,
    pub(crate) key_type: String,
    pub(crate) ttl_ms: i64,
    pub(crate) expire_at_ms: Option<i64>,
    pub(crate) server_version: String,
    pub(crate) editable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<EditBlockedReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) value: Option<EditValue>,
    pub(crate) token: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RedisWriteOpKind {
    StringSet,
    TtlSet,
    TtlPersist,
    CreateKey,
    HashSet,
    HashDel,
    SetAdd,
    SetRem,
    ZsetAdd,
    ZsetRem,
    ListPush,
    ListSet,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum RedisWriteOp {
    StringSet {
        text: String,
    },
    TtlSet {
        #[serde(rename = "ttlMs")]
        ttl_ms: i64,
    },
    TtlPersist,
    // Reserved for B3 (key creation, including optional initial atomic TTL).
    CreateKey {
        #[serde(default, rename = "keyType")]
        key_type: Option<String>,
        #[serde(default, rename = "ttlMs")]
        ttl_ms: Option<i64>,
    },
    // Reserved for B4 (collection edits).
    HashSet {},
    HashDel {},
    SetAdd {},
    SetRem {},
    ZsetAdd {},
    ZsetRem {},
    ListPush {},
    ListSet {},
}

impl RedisWriteOp {
    pub(crate) fn kind(&self) -> RedisWriteOpKind {
        match self {
            Self::StringSet { .. } => RedisWriteOpKind::StringSet,
            Self::TtlSet { .. } => RedisWriteOpKind::TtlSet,
            Self::TtlPersist => RedisWriteOpKind::TtlPersist,
            Self::CreateKey { .. } => RedisWriteOpKind::CreateKey,
            Self::HashSet {} => RedisWriteOpKind::HashSet,
            Self::HashDel {} => RedisWriteOpKind::HashDel,
            Self::SetAdd {} => RedisWriteOpKind::SetAdd,
            Self::SetRem {} => RedisWriteOpKind::SetRem,
            Self::ZsetAdd {} => RedisWriteOpKind::ZsetAdd,
            Self::ZsetRem {} => RedisWriteOpKind::ZsetRem,
            Self::ListPush {} => RedisWriteOpKind::ListPush,
            Self::ListSet {} => RedisWriteOpKind::ListSet,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WriteIntent {
    pub(crate) nonce: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedisUpdateRequest {
    pub(crate) db: u32,
    pub(crate) key_id: String,
    pub(crate) token: String,
    pub(crate) op: RedisWriteOp,
    #[serde(default)]
    pub(crate) confirm_nonce: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedisUpdateResponse {
    pub(crate) token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedisConflictRemoteSummary {
    pub(crate) exists: bool,
    pub(crate) key_type: String,
    pub(crate) ttl_ms: i64,
    pub(crate) expire_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum RedisEditError {
    Conflict {
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        remote: Option<RedisConflictRemoteSummary>,
    },
    NotFound {
        message: String,
    },
    ConfirmationRequired {
        message: String,
    },
    DbMismatch {
        message: String,
    },
    TooLarge {
        message: String,
    },
    Binary {
        message: String,
    },
    Unsupported {
        message: String,
    },
    ServerTooOld {
        message: String,
    },
    AclDenied {
        message: String,
    },
    Readonly {
        message: String,
    },
    Moved {
        message: String,
    },
    InvalidInput {
        message: String,
    },
    Other {
        message: String,
    },
}

impl RedisEditError {
    fn message(&self) -> &str {
        match self {
            Self::Conflict { message, .. }
            | Self::NotFound { message }
            | Self::ConfirmationRequired { message }
            | Self::DbMismatch { message }
            | Self::TooLarge { message }
            | Self::Binary { message }
            | Self::Unsupported { message }
            | Self::ServerTooOld { message }
            | Self::AclDenied { message }
            | Self::Readonly { message }
            | Self::Moved { message }
            | Self::InvalidInput { message }
            | Self::Other { message } => message,
        }
    }

    pub(crate) fn conflict(message: impl Into<String>, remote: Option<RedisConflictRemoteSummary>) -> Self {
        Self::Conflict { message: message.into(), remote }
    }

    pub(crate) fn not_found(message: impl Into<String>) -> Self {
        Self::NotFound { message: message.into() }
    }

    pub(crate) fn confirmation_required(message: impl Into<String>) -> Self {
        Self::ConfirmationRequired { message: message.into() }
    }

    pub(crate) fn db_mismatch(message: impl Into<String>) -> Self {
        Self::DbMismatch { message: message.into() }
    }

    pub(crate) fn too_large(message: impl Into<String>) -> Self {
        Self::TooLarge { message: message.into() }
    }

    pub(crate) fn binary(message: impl Into<String>) -> Self {
        Self::Binary { message: message.into() }
    }

    pub(crate) fn unsupported(message: impl Into<String>) -> Self {
        Self::Unsupported { message: message.into() }
    }

    pub(crate) fn server_too_old(message: impl Into<String>) -> Self {
        Self::ServerTooOld { message: message.into() }
    }

    pub(crate) fn invalid_input(message: impl Into<String>) -> Self {
        Self::InvalidInput { message: message.into() }
    }

    pub(crate) fn other(message: impl Into<String>) -> Self {
        Self::Other { message: message.into() }
    }
}

impl fmt::Display for RedisEditError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for RedisEditError {}

// ---------------------------------------------------------------------------
// Version parsing
// ---------------------------------------------------------------------------

pub(crate) fn parse_redis_version(raw: &str) -> Option<RedisVersion> {
    let trimmed = raw.trim();
    let mut parts = trimmed.split('.');
    let major = parse_ascii_u32(parts.next()?)?;
    let minor = parse_ascii_u32(parts.next()?)?;
    let patch = parse_ascii_u32(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some(RedisVersion { major, minor, patch })
}

fn parse_ascii_u32(part: &str) -> Option<u32> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse().ok()
}

pub(crate) fn parse_info_server_version(info: &str) -> CachedRedisVersion {
    let raw = info
        .lines()
        .find_map(|line| line.strip_prefix("redis_version:"))
        .map(|v| v.trim().to_string())
        .unwrap_or_default();
    let parsed = parse_redis_version(&raw);
    CachedRedisVersion { raw, parsed }
}

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

fn classify_error_code(code: &str, original_message: &str) -> Option<RedisEditError> {
    if code.eq_ignore_ascii_case("NOPERM") {
        Some(RedisEditError::AclDenied { message: original_message.to_string() })
    } else if code.eq_ignore_ascii_case("READONLY") {
        Some(RedisEditError::Readonly { message: original_message.to_string() })
    } else if code.eq_ignore_ascii_case("MOVED") || code.eq_ignore_ascii_case("ASK") {
        Some(RedisEditError::Moved { message: original_message.to_string() })
    } else {
        None
    }
}

pub(crate) fn map_error_message(code: Option<&str>, message: &str) -> RedisEditError {
    if let Some(code) = code {
        if let Some(mapped) = classify_error_code(code, message) {
            return mapped;
        }
    }
    let first_word = message.split_ascii_whitespace().next().unwrap_or("");
    if let Some(mapped) = classify_error_code(first_word, message) {
        return mapped;
    }
    RedisEditError::Other { message: message.to_string() }
}

pub(crate) fn map_redis_error(err: RedisError) -> RedisEditError {
    let message = err.to_string();
    let code = err.code().map(str::to_owned);
    if let Some(code) = code.as_deref() {
        if let Some(mapped) = classify_error_code(code, &message) {
            return mapped;
        }
    }
    // MULTI/EXEC failures surface as EXECABORT in `err.code()` while the inner
    // queued command error (e.g. NOPERM, READONLY, MOVED, ASK) is preserved in
    // `into_server_errors()`.
    if let Some(server_errors) = err.into_server_errors() {
        for (_, server_err) in server_errors.iter() {
            if let Some(mapped) = classify_error_code(server_err.code(), &message) {
                return mapped;
            }
        }
    }
    map_error_message(None, &message)
}

// ---------------------------------------------------------------------------
// Key decoding, string classification, and optimistic locking token
// ---------------------------------------------------------------------------

pub(crate) fn decode_key_id(key_id: &str) -> Result<Vec<u8>, RedisEditError> {
    STANDARD
        .decode(key_id)
        .map_err(|e| RedisEditError::invalid_input(format!("invalid base64 keyId: {e}")))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum StringClassification<'a> {
    ValidUtf8(&'a str),
    TooLarge,
    Binary,
}

pub(crate) fn classify_string_bytes(bytes: &[u8]) -> StringClassification<'_> {
    if bytes.len() > MAX_EDITABLE_BYTES {
        StringClassification::TooLarge
    } else if let Ok(text) = std::str::from_utf8(bytes) {
        StringClassification::ValidUtf8(text)
    } else {
        StringClassification::Binary
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TtlTokenMode {
    /// Redis >= 7.0.0: exact `PEXPIRETIME` epoch milliseconds (`-1` if permanent).
    ExpireAtMs(i64),
    /// Redis 6.0.9..7.0.0: distinguishes only has-TTL vs permanent (or missing).
    HasTtl(i64),
    /// Server version < 6.0.9 or unparseable.
    UnsupportedServer,
}

impl TtlTokenMode {
    fn from_version(version: &CachedRedisVersion, ttl_ms: i64, expire_at_ms: Option<i64>) -> Self {
        if !version.is_supported() {
            Self::UnsupportedServer
        } else if version.supports_pexpiretime() {
            Self::ExpireAtMs(expire_at_ms.unwrap_or(ttl_ms))
        } else {
            Self::HasTtl(ttl_ms)
        }
    }

    fn canonical(self) -> String {
        match self {
            Self::ExpireAtMs(ms) => format!("ea:{ms}"),
            Self::HasTtl(ms) if ms >= 0 => "ttl:has".into(),
            Self::HasTtl(-1) => "ttl:perm".into(),
            Self::HasTtl(_) => "ttl:none".into(),
            Self::UnsupportedServer => "ttl:old".into(),
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum ValueTokenInput<'a> {
    StringBytes { bytes: &'a [u8], too_large: bool },
    None,
}

pub(crate) fn compute_token(
    db: u32,
    key_id: &str,
    key_type: &str,
    value: ValueTokenInput<'_>,
    ttl_mode: TtlTokenMode,
) -> String {
    let value_part = match value {
        ValueTokenInput::StringBytes { bytes, too_large } => {
            let prefix = if too_large { "l:" } else { "s:" };
            format!("{prefix}{}", sha256_hex(bytes))
        }
        ValueTokenInput::None => "n".into(),
    };
    let payload = format!(
        "{}\n{}\n{}\n{}\n{}",
        db,
        key_id,
        key_type,
        value_part,
        ttl_mode.canonical()
    );
    format!("v1:{db}:{}", sha256_hex(payload.as_bytes()))
}

pub(crate) fn parse_token_db(token: &str) -> Result<u32, RedisEditError> {
    let rest = token
        .strip_prefix("v1:")
        .ok_or_else(|| RedisEditError::invalid_input("invalid edit token format"))?;
    let (db_str, digest) = rest
        .split_once(':')
        .ok_or_else(|| RedisEditError::invalid_input("invalid edit token format"))?;
    if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
        return Err(RedisEditError::invalid_input("invalid edit token digest"));
    }
    parse_ascii_u32(db_str).ok_or_else(|| RedisEditError::invalid_input("invalid db in edit token"))
}

pub(crate) fn validate_token_db(token: &str, requested_db: u32) -> Result<(), RedisEditError> {
    let token_db = parse_token_db(token)?;
    if token_db != requested_db {
        return Err(RedisEditError::db_mismatch(format!(
            "token db {token_db} does not match requested db {requested_db}"
        )));
    }
    Ok(())
}

/// Validates request inputs that do not depend on Redis or confirmation nonces.
/// Rejecting invalid/unsupported requests first prevents burning a valid nonce.
pub(crate) fn validate_update_request(req: &RedisUpdateRequest) -> Result<Vec<u8>, RedisEditError> {
    match &req.op {
        RedisWriteOp::StringSet { text } => {
            if text.len() > MAX_EDITABLE_BYTES {
                return Err(RedisEditError::too_large(format!(
                    "string value exceeds {} bytes limit",
                    MAX_EDITABLE_BYTES
                )));
            }
        }
        RedisWriteOp::TtlSet { ttl_ms } => {
            if *ttl_ms <= 0 {
                return Err(RedisEditError::invalid_input("ttlMs must be greater than 0"));
            }
        }
        RedisWriteOp::TtlPersist => {}
        RedisWriteOp::CreateKey { .. } => {
            return Err(RedisEditError::unsupported("create_key is not supported in this version"));
        }
        RedisWriteOp::HashSet {}
        | RedisWriteOp::HashDel {}
        | RedisWriteOp::SetAdd {}
        | RedisWriteOp::SetRem {}
        | RedisWriteOp::ZsetAdd {}
        | RedisWriteOp::ZsetRem {}
        | RedisWriteOp::ListPush {}
        | RedisWriteOp::ListSet {} => {
            return Err(RedisEditError::unsupported(format!(
                "{:?} is not supported in this version",
                req.op.kind()
            )));
        }
    }
    let key = decode_key_id(&req.key_id)?;
    validate_token_db(&req.token, req.db)?;
    Ok(key)
}

// ---------------------------------------------------------------------------
// Production confirmation nonce store
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct NonceEntry {
    sid: String,
    db: u32,
    key_id: String,
    op_kind: RedisWriteOpKind,
    expires_at: Instant,
}

#[derive(Default)]
pub(crate) struct NonceStore {
    entries: Mutex<HashMap<String, NonceEntry>>,
}

impl NonceStore {
    pub(crate) fn issue(
        &self,
        sid: String,
        db: u32,
        key_id: String,
        op_kind: RedisWriteOpKind,
    ) -> WriteIntent {
        self.issue_at(sid, db, key_id, op_kind, Instant::now())
    }

    pub(crate) fn issue_at(
        &self,
        sid: String,
        db: u32,
        key_id: String,
        op_kind: RedisWriteOpKind,
        now: Instant,
    ) -> WriteIntent {
        let mut raw = [0u8; 32];
        OsRng.fill_bytes(&mut raw);
        let nonce = hex_encode(&raw);
        let mut map = self.entries.lock().unwrap();
        map.retain(|_, entry| entry.expires_at > now);
        map.insert(
            nonce.clone(),
            NonceEntry {
                sid,
                db,
                key_id,
                op_kind,
                expires_at: now + NONCE_TTL,
            },
        );
        WriteIntent { nonce }
    }

    /// Validates and atomically consumes a single-use nonce bound to `(sid, db, key_id, op_kind)`.
    pub(crate) fn consume(
        &self,
        nonce: Option<&str>,
        sid: &str,
        db: u32,
        key_id: &str,
        op_kind: RedisWriteOpKind,
    ) -> Result<(), RedisEditError> {
        self.consume_at(nonce, sid, db, key_id, op_kind, Instant::now())
    }

    pub(crate) fn consume_at(
        &self,
        nonce: Option<&str>,
        sid: &str,
        db: u32,
        key_id: &str,
        op_kind: RedisWriteOpKind,
        now: Instant,
    ) -> Result<(), RedisEditError> {
        let Some(nonce) = nonce.filter(|n| !n.is_empty()) else {
            return Err(RedisEditError::confirmation_required(
                "production write requires confirmation nonce",
            ));
        };
        let mut map = self.entries.lock().unwrap();
        map.retain(|_, entry| entry.expires_at > now);
        let Some(entry) = map.get(nonce) else {
            return Err(RedisEditError::confirmation_required(
                "confirmation nonce is missing, expired, or already used",
            ));
        };
        if entry.sid != sid || entry.db != db || entry.key_id != key_id || entry.op_kind != op_kind {
            return Err(RedisEditError::confirmation_required(
                "confirmation nonce does not match requested operation",
            ));
        }
        map.remove(nonce);
        Ok(())
    }

    pub(crate) fn remove_session(&self, sid: &str) {
        let mut map = self.entries.lock().unwrap();
        map.retain(|_, entry| entry.sid != sid);
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.lock().unwrap().len()
    }
}

pub(crate) fn check_production_confirmation(
    is_production: bool,
    store: &NonceStore,
    confirm_nonce: Option<&str>,
    sid: &str,
    db: u32,
    key_id: &str,
    op_kind: RedisWriteOpKind,
) -> Result<(), RedisEditError> {
    if !is_production {
        return Ok(());
    }
    store.consume(confirm_nonce, sid, db, key_id, op_kind)
}

// ---------------------------------------------------------------------------
// Redis wire operations (dedicated connection per call, no console strings)
// ---------------------------------------------------------------------------

struct KeyMeta {
    key_type: String,
    ttl_ms: i64,
    expire_at_ms: Option<i64>,
}

impl KeyMeta {
    fn exists(&self) -> bool {
        self.key_type != "none" && self.ttl_ms != -2
    }

    fn to_remote_summary(&self) -> RedisConflictRemoteSummary {
        RedisConflictRemoteSummary {
            exists: self.exists(),
            key_type: self.key_type.clone(),
            ttl_ms: self.ttl_ms,
            expire_at_ms: self.expire_at_ms,
        }
    }
}

struct KeyState {
    meta: KeyMeta,
    string_bytes: Option<Vec<u8>>,
    token: String,
}

async fn select_db(conn: &mut MultiplexedConnection, db: u32) -> Result<(), RedisEditError> {
    let _: () = redis::cmd("SELECT")
        .arg(db)
        .query_async(conn)
        .await
        .map_err(map_redis_error)?;
    Ok(())
}

async fn ensure_server_version(
    redis_conn: &RedisConn,
    conn: &mut MultiplexedConnection,
) -> Result<CachedRedisVersion, RedisEditError> {
    if let Some(cached) = redis_conn.cached_edit_version().await {
        return Ok(cached);
    }
    let info: String = redis::cmd("INFO")
        .arg("server")
        .query_async(conn)
        .await
        .map_err(map_redis_error)?;
    let parsed = parse_info_server_version(&info);
    redis_conn.set_cached_edit_version(parsed.clone()).await;
    Ok(parsed)
}

async fn read_key_meta(
    conn: &mut MultiplexedConnection,
    key: &[u8],
    supports_pexpiretime: bool,
) -> Result<KeyMeta, RedisEditError> {
    if supports_pexpiretime {
        let (key_type, ttl_ms, expire_at_ms): (String, i64, i64) = redis::pipe()
            .cmd("TYPE")
            .arg(key)
            .cmd("PTTL")
            .arg(key)
            .cmd("PEXPIRETIME")
            .arg(key)
            .query_async(conn)
            .await
            .map_err(map_redis_error)?;
        Ok(KeyMeta {
            key_type,
            ttl_ms,
            expire_at_ms: Some(expire_at_ms),
        })
    } else {
        let (key_type, ttl_ms): (String, i64) = redis::pipe()
            .cmd("TYPE")
            .arg(key)
            .cmd("PTTL")
            .arg(key)
            .query_async(conn)
            .await
            .map_err(map_redis_error)?;
        Ok(KeyMeta {
            key_type,
            ttl_ms,
            expire_at_ms: None,
        })
    }
}

async fn read_key_state(
    conn: &mut MultiplexedConnection,
    db: u32,
    key_id: &str,
    key: &[u8],
    version: &CachedRedisVersion,
    read_string_value: bool,
) -> Result<KeyState, RedisEditError> {
    let meta = read_key_meta(conn, key, version.supports_pexpiretime()).await?;
    let ttl_mode = TtlTokenMode::from_version(version, meta.ttl_ms, meta.expire_at_ms);
    let string_bytes = if read_string_value && meta.exists() && meta.key_type == "string" {
        let bytes: Vec<u8> = redis::cmd("GETRANGE")
            .arg(key)
            .arg(0isize)
            .arg(MAX_EDITABLE_BYTES as isize)
            .query_async(conn)
            .await
            .map_err(map_redis_error)?;
        Some(bytes)
    } else {
        None
    };
    let value_input = match &string_bytes {
        Some(bytes) => ValueTokenInput::StringBytes {
            bytes,
            too_large: bytes.len() > MAX_EDITABLE_BYTES,
        },
        None => ValueTokenInput::None,
    };
    let token = compute_token(db, key_id, &meta.key_type, value_input, ttl_mode);
    Ok(KeyState { meta, string_bytes, token })
}

async fn unwatch_best_effort(conn: &mut MultiplexedConnection) {
    let _: Result<(), RedisError> = redis::cmd("UNWATCH").query_async(conn).await;
}

pub(crate) async fn snapshot(
    redis_conn: &RedisConn,
    db: u32,
    key_id: &str,
) -> Result<EditSnapshot, RedisEditError> {
    let key = decode_key_id(key_id)?;
    let mut conn = redis_conn
        .open_dedicated()
        .await
        .map_err(|e| RedisEditError::other(e.to_string()))?;
    select_db(&mut conn, db).await?;
    let version = ensure_server_version(redis_conn, &mut conn).await?;

    if !version.is_supported() {
        let state = read_key_state(&mut conn, db, key_id, &key, &version, false).await?;
        return Ok(EditSnapshot {
            db,
            key_id: key_id.to_string(),
            key_type: state.meta.key_type,
            ttl_ms: state.meta.ttl_ms,
            expire_at_ms: None,
            server_version: version.raw,
            editable: false,
            reason: Some(EditBlockedReason::ServerTooOld),
            value: None,
            token: state.token,
        });
    }

    let state = read_key_state(&mut conn, db, key_id, &key, &version, true).await?;
    if !state.meta.exists() {
        return Ok(EditSnapshot {
            db,
            key_id: key_id.to_string(),
            key_type: state.meta.key_type,
            ttl_ms: state.meta.ttl_ms,
            expire_at_ms: state.meta.expire_at_ms,
            server_version: version.raw,
            editable: false,
            reason: Some(EditBlockedReason::NotFound),
            value: None,
            token: state.token,
        });
    }

    let (editable, reason, value) = if state.meta.key_type == "string" {
        let bytes = state.string_bytes.as_deref().unwrap_or(&[]);
        match classify_string_bytes(bytes) {
            StringClassification::ValidUtf8(text) => (
                true,
                None,
                Some(EditValue::String { text: text.to_string() }),
            ),
            StringClassification::TooLarge => (false, Some(EditBlockedReason::TooLarge), None),
            StringClassification::Binary => (false, Some(EditBlockedReason::Binary), None),
        }
    } else {
        (false, Some(EditBlockedReason::UnsupportedType), None)
    };

    Ok(EditSnapshot {
        db,
        key_id: key_id.to_string(),
        key_type: state.meta.key_type,
        ttl_ms: state.meta.ttl_ms,
        expire_at_ms: state.meta.expire_at_ms,
        server_version: version.raw,
        editable,
        reason,
        value,
        token: state.token,
    })
}

pub(crate) fn write_intent(
    nonces: &NonceStore,
    sid: &str,
    db: u32,
    key_id: &str,
    op_kind: RedisWriteOpKind,
) -> Result<WriteIntent, RedisEditError> {
    let _ = decode_key_id(key_id)?;
    Ok(nonces.issue(sid.to_string(), db, key_id.to_string(), op_kind))
}

pub(crate) async fn update(
    redis_conn: &RedisConn,
    nonces: &NonceStore,
    sid: &str,
    req: RedisUpdateRequest,
) -> Result<RedisUpdateResponse, RedisEditError> {
    // 1 & 2. Validate op, bounds, base64 keyId, and token db before touching Redis or nonces.
    let key = validate_update_request(&req)?;

    // 3. Ensure server version is cached and >= 6.0.9. Reuse the dedicated connection if opened.
    let (version, mut conn) = if let Some(cached) = redis_conn.cached_edit_version().await {
        (cached, None)
    } else {
        let mut dedicated = redis_conn
            .open_dedicated()
            .await
            .map_err(|e| RedisEditError::other(e.to_string()))?;
        select_db(&mut dedicated, req.db).await?;
        let fetched = ensure_server_version(redis_conn, &mut dedicated).await?;
        (fetched, Some(dedicated))
    };

    if !version.is_supported() {
        return Err(RedisEditError::server_too_old(format!(
            "Redis {} is older than required 6.0.9 for safe editing",
            version.raw
        )));
    }

    // 4. Production confirmation check (before any write command).
    check_production_confirmation(
        redis_conn.is_production(),
        nonces,
        req.confirm_nonce.as_deref(),
        sid,
        req.db,
        &req.key_id,
        req.op.kind(),
    )?;

    // 5 & 6. Fresh dedicated connection, SELECT db, WATCH key.
    let mut conn = match conn.take() {
        Some(existing) => existing,
        None => {
            let mut dedicated = redis_conn
                .open_dedicated()
                .await
                .map_err(|e| RedisEditError::other(e.to_string()))?;
            select_db(&mut dedicated, req.db).await?;
            dedicated
        }
    };

    let _: () = redis::cmd("WATCH")
        .arg(&key)
        .query_async(&mut conn)
        .await
        .map_err(map_redis_error)?;

    // 7. Re-read metadata & value (for strings) under WATCH.
    let state = match read_key_state(&mut conn, req.db, &req.key_id, &key, &version, true).await {
        Ok(s) => s,
        Err(e) => {
            unwatch_best_effort(&mut conn).await;
            return Err(e);
        }
    };

    if !state.meta.exists() {
        unwatch_best_effort(&mut conn).await;
        return Err(RedisEditError::not_found("key no longer exists"));
    }

    if state.token != req.token {
        unwatch_best_effort(&mut conn).await;
        return Err(RedisEditError::conflict(
            "key was modified since snapshot was loaded",
            Some(state.meta.to_remote_summary()),
        ));
    }

    if matches!(req.op, RedisWriteOp::StringSet { .. }) {
        if state.meta.key_type != "string" {
            unwatch_best_effort(&mut conn).await;
            return Err(RedisEditError::unsupported(format!(
                "string_set cannot update key of type {}",
                state.meta.key_type
            )));
        }
        let bytes = state.string_bytes.as_deref().unwrap_or(&[]);
        match classify_string_bytes(bytes) {
            StringClassification::ValidUtf8(_) => {}
            StringClassification::TooLarge => {
                unwatch_best_effort(&mut conn).await;
                return Err(RedisEditError::too_large(format!(
                    "current string value exceeds {} bytes limit",
                    MAX_EDITABLE_BYTES
                )));
            }
            StringClassification::Binary => {
                unwatch_best_effort(&mut conn).await;
                return Err(RedisEditError::binary(
                    "current string value is binary (invalid UTF-8)",
                ));
            }
        }
    }

    // 8. Execute atomic MULTI + single typed command + EXEC.
    let mut pipe = redis::pipe();
    pipe.atomic();
    match &req.op {
        RedisWriteOp::StringSet { text } => {
            pipe.cmd("SET").arg(&key).arg(text.as_bytes()).arg("XX").arg("KEEPTTL");
        }
        RedisWriteOp::TtlSet { ttl_ms } => {
            pipe.cmd("PEXPIRE").arg(&key).arg(*ttl_ms);
        }
        RedisWriteOp::TtlPersist => {
            pipe.cmd("PERSIST").arg(&key);
        }
        _ => unreachable!("unsupported ops rejected in validate_update_request"),
    }

    let exec_result: RValue = pipe
        .query_async(&mut conn)
        .await
        .map_err(map_redis_error)?;

    match exec_result {
        // WATCH conflict: EXEC returned RESP Null Array, which redis-rs maps to Value::Nil.
        RValue::Nil => {
            let remote = read_key_meta(&mut conn, &key, version.supports_pexpiretime())
                .await
                .ok()
                .map(|m| m.to_remote_summary());
            return Err(RedisEditError::conflict(
                "key was modified concurrently",
                remote,
            ));
        }
        RValue::Array(items) => {
            let Some(first) = items.into_iter().next() else {
                return Err(RedisEditError::other("empty EXEC response"));
            };
            match &req.op {
                RedisWriteOp::StringSet { .. } => match first {
                    RValue::Nil => {
                        return Err(RedisEditError::not_found("key no longer exists"));
                    }
                    RValue::Okay | RValue::SimpleString(_) => {}
                    other => {
                        return Err(RedisEditError::other(format!(
                            "unexpected SET response: {other:?}"
                        )));
                    }
                },
                RedisWriteOp::TtlSet { .. } => match first {
                    RValue::Int(0) => {
                        return Err(RedisEditError::not_found("key no longer exists"));
                    }
                    RValue::Int(1) => {}
                    other => {
                        return Err(RedisEditError::other(format!(
                            "unexpected PEXPIRE response: {other:?}"
                        )));
                    }
                },
                RedisWriteOp::TtlPersist => match first {
                    RValue::Int(1) => {}
                    RValue::Int(0) => {
                        // Distinguish missing key from key that was already permanent.
                        let kind: String = redis::cmd("TYPE")
                            .arg(&key)
                            .query_async(&mut conn)
                            .await
                            .map_err(map_redis_error)?;
                        if kind == "none" {
                            return Err(RedisEditError::not_found("key no longer exists"));
                        }
                    }
                    other => {
                        return Err(RedisEditError::other(format!(
                            "unexpected PERSIST response: {other:?}"
                        )));
                    }
                },
                _ => unreachable!("unsupported ops rejected in validate_update_request"),
            }
        }
        other => {
            return Err(RedisEditError::other(format!(
                "unexpected EXEC response: {other:?}"
            )));
        }
    }

    // 9. Re-read latest metadata on the same dedicated connection to compute new token.
    let updated = read_key_state(&mut conn, req.db, &req.key_id, &key, &version, true).await?;
    Ok(RedisUpdateResponse { token: updated.token })
}

// ---------------------------------------------------------------------------
// Minimal dependency-free SHA-256 (FIPS 180-4) and hex encoding
// ---------------------------------------------------------------------------

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn sha256_hex(input: &[u8]) -> String {
    hex_encode(&sha256(input))
}

fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];

    let bit_len = (data.len() as u64) * 8;
    let mut msg = Vec::with_capacity(((data.len() + 9 + 63) / 64) * 64);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 64];
    for chunk in msg.chunks_exact(64) {
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn token_tracks_value_ttl_mode_and_db() {
        let key_id = STANDARD.encode("greeting");
        let t7_a = compute_token(
            0,
            &key_id,
            "string",
            ValueTokenInput::StringBytes { bytes: b"hello", too_large: false },
            TtlTokenMode::ExpireAtMs(1_700_000_000_000),
        );
        let t7_b = compute_token(
            0,
            &key_id,
            "string",
            ValueTokenInput::StringBytes { bytes: b"hello", too_large: false },
            TtlTokenMode::ExpireAtMs(1_700_000_000_500),
        );
        assert_ne!(t7_a, t7_b, "Redis 7+ token must change when expireAtMs shifts");

        let t7_val = compute_token(
            0,
            &key_id,
            "string",
            ValueTokenInput::StringBytes { bytes: b"world", too_large: false },
            TtlTokenMode::ExpireAtMs(1_700_000_000_000),
        );
        assert_ne!(t7_a, t7_val, "token must change when string value changes");

        // Redis 6.x only distinguishes has-TTL vs permanent.
        let t6_a = compute_token(
            0,
            &key_id,
            "string",
            ValueTokenInput::StringBytes { bytes: b"hello", too_large: false },
            TtlTokenMode::HasTtl(12_000),
        );
        let t6_b = compute_token(
            0,
            &key_id,
            "string",
            ValueTokenInput::StringBytes { bytes: b"hello", too_large: false },
            TtlTokenMode::HasTtl(11_500),
        );
        let t6_perm = compute_token(
            0,
            &key_id,
            "string",
            ValueTokenInput::StringBytes { bytes: b"hello", too_large: false },
            TtlTokenMode::HasTtl(-1),
        );
        assert_eq!(t6_a, t6_b, "Redis 6.x token must ignore TTL countdown drift");
        assert_ne!(t6_a, t6_perm, "Redis 6.x token must distinguish TTL vs permanent");

        // too_large flag differentiates prefix bytes from exact 1 MiB value.
        let exact_flag = compute_token(
            0,
            &key_id,
            "string",
            ValueTokenInput::StringBytes { bytes: b"x", too_large: false },
            TtlTokenMode::HasTtl(-1),
        );
        let large_flag = compute_token(
            0,
            &key_id,
            "string",
            ValueTokenInput::StringBytes { bytes: b"x", too_large: true },
            TtlTokenMode::HasTtl(-1),
        );
        assert_ne!(exact_flag, large_flag);

        assert_eq!(parse_token_db(&t7_a).unwrap(), 0);
        assert!(matches!(
            validate_token_db(&t7_a, 1),
            Err(RedisEditError::DbMismatch { .. })
        ));
        let valid_hex = "a".repeat(64);
        let upper_hex = "A".repeat(64);
        for malformed in [
            "".to_string(),
            "bad".to_string(),
            "v1:0:short".to_string(),
            format!("v1:abc:{valid_hex}"),
            format!("v1:0:{upper_hex}"),
        ] {
            assert!(
                matches!(validate_token_db(&malformed, 0), Err(RedisEditError::InvalidInput { .. })),
                "expected InvalidInput for malformed token {malformed:?}"
            );
        }
    }

    #[test]
    fn size_and_utf8_boundaries() {
        let exact = vec![b'a'; MAX_EDITABLE_BYTES];
        let over = vec![b'a'; MAX_EDITABLE_BYTES + 1];
        assert_eq!(
            classify_string_bytes(&exact),
            StringClassification::ValidUtf8(std::str::from_utf8(&exact).unwrap())
        );
        assert_eq!(classify_string_bytes(&over), StringClassification::TooLarge);
        assert_eq!(classify_string_bytes(&[0xff, 0xfe]), StringClassification::Binary);
        assert_eq!(classify_string_bytes(b""), StringClassification::ValidUtf8(""));
    }

    #[test]
    fn redis_version_parsing_and_gates() {
        let v608 = parse_info_server_version("# Server\r\nredis_version:6.0.8\r\n");
        assert_eq!(v608.raw, "6.0.8");
        assert!(!v608.is_supported());
        assert!(!v608.supports_pexpiretime());

        let v609 = parse_info_server_version("redis_version:6.0.9\n");
        assert!(v609.is_supported());
        assert!(!v609.supports_pexpiretime());

        let v6214 = parse_info_server_version("redis_version:6.2.14\r\n");
        assert!(v6214.is_supported());
        assert!(!v6214.supports_pexpiretime());

        let v700 = parse_info_server_version("redis_version:7.0.0\r\n");
        assert!(v700.is_supported());
        assert!(v700.supports_pexpiretime());

        let v8122 = parse_info_server_version("redis_version:8.12.2\r\n");
        assert!(v8122.is_supported());
        assert!(v8122.supports_pexpiretime());

        for bad in ["", "redis_version:\r\n", "redis_version:7.0\r\n", "redis_version:7.0.0-rc1\r\n", "redis_version:abc.def.ghi\r\n"] {
            let parsed = parse_info_server_version(bad);
            assert!(parsed.parsed.is_none(), "expected None for {bad:?}");
            assert!(!parsed.is_supported());
            assert!(!parsed.supports_pexpiretime());
        }
    }

    #[test]
    fn error_mapping_preserves_original_message() {
        let noperm = "NOPERM this user has no permissions to run the 'set' command";
        assert_eq!(
            map_error_message(Some("NOPERM"), noperm),
            RedisEditError::AclDenied { message: noperm.into() }
        );
        assert_eq!(
            map_error_message(None, noperm),
            RedisEditError::AclDenied { message: noperm.into() }
        );

        let ro = "READONLY You can't write against a read only replica.";
        assert_eq!(
            map_error_message(Some("READONLY"), ro),
            RedisEditError::Readonly { message: ro.into() }
        );

        let moved = "MOVED 3999 127.0.0.1:6381";
        assert_eq!(
            map_error_message(Some("MOVED"), moved),
            RedisEditError::Moved { message: moved.into() }
        );

        let ask = "ASK 3999 127.0.0.1:6382";
        assert_eq!(
            map_error_message(None, ask),
            RedisEditError::Moved { message: ask.into() }
        );

        let other = "ERR syntax error";
        assert_eq!(
            map_error_message(Some("ERR"), other),
            RedisEditError::Other { message: other.into() }
        );
    }

    #[test]
    fn nonce_lifecycle_binding_expiry_and_cleanup() {
        let store = NonceStore::default();
        let t0 = Instant::now();
        let intent = store.issue_at("s1".into(), 2, "a2V5".into(), RedisWriteOpKind::StringSet, t0);
        assert_eq!(intent.nonce.len(), 64);

        // Wrong session, db, key_id, or op_kind must fail without consuming.
        assert!(matches!(
            store.consume_at(Some(&intent.nonce), "s2", 2, "a2V5", RedisWriteOpKind::StringSet, t0),
            Err(RedisEditError::ConfirmationRequired { .. })
        ));
        assert!(matches!(
            store.consume_at(Some(&intent.nonce), "s1", 3, "a2V5", RedisWriteOpKind::StringSet, t0),
            Err(RedisEditError::ConfirmationRequired { .. })
        ));
        assert!(matches!(
            store.consume_at(Some(&intent.nonce), "s1", 2, "b3Ro", RedisWriteOpKind::StringSet, t0),
            Err(RedisEditError::ConfirmationRequired { .. })
        ));
        assert!(matches!(
            store.consume_at(Some(&intent.nonce), "s1", 2, "a2V5", RedisWriteOpKind::TtlSet, t0),
            Err(RedisEditError::ConfirmationRequired { .. })
        ));

        // Exact match succeeds once and cannot be reused.
        store.consume_at(Some(&intent.nonce), "s1", 2, "a2V5", RedisWriteOpKind::StringSet, t0 + Duration::from_secs(59)).unwrap();
        assert!(matches!(
            store.consume_at(Some(&intent.nonce), "s1", 2, "a2V5", RedisWriteOpKind::StringSet, t0 + Duration::from_secs(59)),
            Err(RedisEditError::ConfirmationRequired { .. })
        ));

        // Expiry at >= 60s.
        let expiring = store.issue_at("s1".into(), 0, "a2V5".into(), RedisWriteOpKind::TtlPersist, t0);
        assert!(matches!(
            store.consume_at(Some(&expiring.nonce), "s1", 0, "a2V5", RedisWriteOpKind::TtlPersist, t0 + NONCE_TTL),
            Err(RedisEditError::ConfirmationRequired { .. })
        ));

        // Session cleanup removes only that session's nonces.
        let _s1 = store.issue_at("s1".into(), 0, "k1".into(), RedisWriteOpKind::StringSet, t0);
        let s2 = store.issue_at("s2".into(), 0, "k2".into(), RedisWriteOpKind::StringSet, t0);
        store.remove_session("s1");
        assert_eq!(store.len(), 1);
        store.consume_at(Some(&s2.nonce), "s2", 0, "k2", RedisWriteOpKind::StringSet, t0).unwrap();

        // Non-production sessions bypass confirmation.
        assert!(check_production_confirmation(false, &store, None, "s1", 0, "k1", RedisWriteOpKind::StringSet).is_ok());
        assert!(matches!(
            check_production_confirmation(true, &store, None, "s1", 0, "k1", RedisWriteOpKind::StringSet),
            Err(RedisEditError::ConfirmationRequired { .. })
        ));
    }

    #[test]
    fn request_validation_and_reserved_ops() {
        let key_id = STANDARD.encode("k");
        let token = compute_token(0, &key_id, "string", ValueTokenInput::None, TtlTokenMode::HasTtl(-1));

        // Reserved B3 create_key (with optional ttlMs) and B4 collection ops return unsupported.
        let b3_json = serde_json::json!({
            "db": 0,
            "keyId": key_id,
            "token": token,
            "op": { "kind": "create_key", "keyType": "string", "ttlMs": 5000 }
        });
        let b3_req: RedisUpdateRequest = serde_json::from_value(b3_json).unwrap();
        assert!(matches!(validate_update_request(&b3_req), Err(RedisEditError::Unsupported { .. })));

        for kind in ["hash_set", "hash_del", "set_add", "set_rem", "zset_add", "zset_rem", "list_push", "list_set"] {
            let req: RedisUpdateRequest = serde_json::from_value(serde_json::json!({
                "db": 0,
                "keyId": key_id,
                "token": token,
                "op": { "kind": kind }
            })).unwrap();
            assert!(
                matches!(validate_update_request(&req), Err(RedisEditError::Unsupported { .. })),
                "expected unsupported for {kind}"
            );
        }

        // ttlMs <= 0 -> invalid_input.
        for bad_ttl in [0, -1, -1000] {
            let req = RedisUpdateRequest {
                db: 0,
                key_id: key_id.clone(),
                token: token.clone(),
                op: RedisWriteOp::TtlSet { ttl_ms: bad_ttl },
                confirm_nonce: None,
            };
            assert!(matches!(validate_update_request(&req), Err(RedisEditError::InvalidInput { .. })));
        }

        // Invalid base64 keyId -> invalid_input.
        let bad_key = RedisUpdateRequest {
            db: 0,
            key_id: "!!!not-base64!!!".into(),
            token: token.clone(),
            op: RedisWriteOp::TtlPersist,
            confirm_nonce: None,
        };
        assert!(matches!(validate_update_request(&bad_key), Err(RedisEditError::InvalidInput { .. })));

        // > 1 MiB string_set -> too_large.
        let huge = RedisUpdateRequest {
            db: 0,
            key_id: key_id.clone(),
            token: token.clone(),
            op: RedisWriteOp::StringSet { text: "a".repeat(MAX_EDITABLE_BYTES + 1) },
            confirm_nonce: None,
        };
        assert!(matches!(validate_update_request(&huge), Err(RedisEditError::TooLarge { .. })));

        // db mismatch -> db_mismatch.
        let wrong_db = RedisUpdateRequest {
            db: 1,
            key_id,
            token,
            op: RedisWriteOp::TtlPersist,
            confirm_nonce: None,
        };
        assert!(matches!(validate_update_request(&wrong_db), Err(RedisEditError::DbMismatch { .. })));
    }

    #[test]
    fn error_json_serialization_matches_contract() {
        let conflict = RedisEditError::conflict(
            "modified",
            Some(RedisConflictRemoteSummary {
                exists: true,
                key_type: "string".into(),
                ttl_ms: 4200,
                expire_at_ms: Some(1_700_000_000_000),
            }),
        );
        assert_eq!(
            serde_json::to_value(&conflict).unwrap(),
            serde_json::json!({
                "kind": "conflict",
                "message": "modified",
                "remote": {
                    "exists": true,
                    "keyType": "string",
                    "ttlMs": 4200,
                    "expireAtMs": 1_700_000_000_000i64
                }
            })
        );

        let conflict_no_remote = RedisEditError::conflict("modified", None);
        assert_eq!(
            serde_json::to_value(&conflict_no_remote).unwrap(),
            serde_json::json!({ "kind": "conflict", "message": "modified" })
        );

        let cases = [
            (RedisEditError::not_found("m"), "not_found"),
            (RedisEditError::confirmation_required("m"), "confirmation_required"),
            (RedisEditError::db_mismatch("m"), "db_mismatch"),
            (RedisEditError::too_large("m"), "too_large"),
            (RedisEditError::binary("m"), "binary"),
            (RedisEditError::unsupported("m"), "unsupported"),
            (RedisEditError::server_too_old("m"), "server_too_old"),
            (RedisEditError::AclDenied { message: "m".into() }, "acl_denied"),
            (RedisEditError::Readonly { message: "m".into() }, "readonly"),
            (RedisEditError::Moved { message: "m".into() }, "moved"),
            (RedisEditError::invalid_input("m"), "invalid_input"),
            (RedisEditError::other("m"), "other"),
        ];
        for (err, expected_kind) in cases {
            assert_eq!(
                serde_json::to_value(&err).unwrap(),
                serde_json::json!({ "kind": expected_kind, "message": "m" })
            );
        }
    }
}
