//! Typed Redis editing backend (1.6.1 B1–B4).
//!
//! Scope: string value updates (`string_set`), collection value updates (`hash_set`,
//! `set_add`, `zset_add`, `list_set` via zero-`DEL` native-TTL-preserving transactions),
//! TTL updates (`ttl_set`), TTL clear (`ttl_persist`), atomic NX key creation
//! (`create_key`), and typed snapshots for `string`, `hash`, `set`, `zset`, and `list`.
//! Stream and unknown/module types remain read-only (`unsupported_type`).
//!
//! NOTE: Production confirmation nonces are an accidental-write guardrail for the UI,
//! not a security boundary against a compromised frontend. Redis ACLs and roles remain
//! the actual authorization boundary.

use std::collections::{HashMap, HashSet};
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

/// Maximum UTF-8 key name length in bytes (1 MiB sanity bound).
pub(crate) const MAX_KEY_BYTES: usize = MAX_EDITABLE_BYTES;

/// Maximum number of entries/items/members accepted when creating a collection key.
pub(crate) const MAX_CREATE_ITEMS: usize = 10_000;

/// Fixed per-entry overhead charged against `MAX_EDITABLE_BYTES` when creating collections.
pub(crate) const ENTRY_OVERHEAD_BYTES: usize = 16;

/// Fixed score byte overhead charged per sorted-set entry against `MAX_EDITABLE_BYTES`.
pub(crate) const SCORE_OVERHEAD_BYTES: usize = 8;

/// Maximum length in bytes of a trimmed raw sorted-set score string.
pub(crate) const MAX_ZSET_SCORE_STR_LEN: usize = 64;

/// Upper bound for `ttlMs` (2^53 - 1) to avoid Redis 6.0.9 `now + ttl_ms` overflow deletion.
pub(crate) const MAX_TTL_MS: i64 = 9_007_199_254_740_991;

/// Lifetime of a single-use production confirmation nonce.
pub(crate) const NONCE_TTL: Duration = Duration::from_secs(60);

/// Maximum active confirmation nonces retained per session.
pub(crate) const MAX_NONCES_PER_SESSION: usize = 64;

/// Maximum active confirmation nonces retained globally across all sessions.
pub(crate) const MAX_TOTAL_NONCES: usize = 1024;

/// Minimum supported Redis version for editing (6.0.9).
const MIN_REDIS_VERSION: RedisVersion = RedisVersion { major: 6, minor: 0, patch: 9 };

/// First Redis version supporting `PEXPIRETIME` (7.0.0).
const PEXPIRETIME_VERSION: RedisVersion = RedisVersion { major: 7, minor: 0, patch: 0 };

/// Safety margin for collection edits on Redis versions lacking
/// `isWatchedKeyExpired` in `EXEC` (`redis/redis#9194`: 6.0.9..=6.0.14, 6.2.0..=6.2.4).
pub(crate) const COLLECTION_EXPIRY_SAFETY_MARGIN_MS: i64 = 2_000;

/// Batch size for incremental collection scanning (`HSCAN`/`SSCAN`/`ZSCAN`/`LRANGE`).
const SCAN_BATCH_SIZE: usize = 256;

/// Reduced batch size when `MEMORY USAGE` estimate exceeds `MAX_EDITABLE_BYTES` (1 MiB)
/// up to `4 * MAX_EDITABLE_BYTES` (4 MiB).
const SCAN_MEDIUM_BATCH_SIZE: usize = 64;

/// Small batch size when `MEMORY USAGE` estimate exceeds `4 * MAX_EDITABLE_BYTES` (4 MiB).
const SCAN_SMALL_BATCH_SIZE: usize = 16;

/// Maps an optional sampled `MEMORY USAGE` byte estimate to an incremental scan batch size.
/// The estimate only shrinks batch size; it never refuses a key as `TooLarge` on its own.
pub(crate) fn choose_scan_batch_size(estimated_bytes: Option<u64>) -> usize {
    let max_bytes = MAX_EDITABLE_BYTES as u64;
    match estimated_bytes {
        Some(bytes) if bytes > 4 * max_bytes => SCAN_SMALL_BATCH_SIZE,
        Some(bytes) if bytes > max_bytes => SCAN_MEDIUM_BATCH_SIZE,
        _ => SCAN_BATCH_SIZE,
    }
}

/// Returns true if the Redis server aborts `EXEC` when a `WATCH`ed key expires
/// (`redis/redis#9194`, `src/multi.c`: `isWatchedKeyExpired(c)`).
/// Present in `6.0.15+` (`8df81c03`), `6.2.5+` (`3f4f9b63`), and `>= 7.0.0`;
/// missing in `6.0.9..=6.0.14` and `6.2.0..=6.2.4` (and conservatively treated as
/// missing on unknown `6.3+` minor lines).
pub(crate) fn supports_exec_expired_watch_abort(ver: (u32, u32, u32)) -> bool {
    ver.0 >= 7
        || (ver.0 == 6 && ver.1 == 0 && ver.2 >= 15)
        || (ver.0 == 6 && ver.1 == 2 && ver.2 >= 5)
}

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

    pub(crate) fn supports_exec_expired_watch_abort(self) -> bool {
        supports_exec_expired_watch_abort((self.major, self.minor, self.patch))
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

    pub(crate) fn supports_exec_expired_watch_abort(&self) -> bool {
        self.parsed
            .is_some_and(RedisVersion::supports_exec_expired_watch_abort)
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum EditValue {
    String { text: String },
    Hash { entries: Vec<RedisHashEntry> },
    Set { members: Vec<String> },
    Zset { entries: Vec<RedisZsetEntry> },
    List { items: Vec<String> },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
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
    // Handled via dedicated `redis_create_key` command (B3).
    CreateKey {
        #[serde(default, rename = "keyType")]
        key_type: Option<String>,
        #[serde(default, rename = "ttlMs")]
        ttl_ms: Option<i64>,
    },
    // B4 atomic zero-DEL full-collection updates.
    HashSet {
        entries: Vec<RedisHashEntry>,
    },
    HashDel {},
    SetAdd {
        members: Vec<String>,
    },
    SetRem {},
    ZsetAdd {
        entries: Vec<RedisZsetEntry>,
    },
    ZsetRem {},
    ListPush {},
    ListSet {
        items: Vec<String>,
    },
}

impl RedisWriteOp {
    pub(crate) fn kind(&self) -> RedisWriteOpKind {
        match self {
            Self::StringSet { .. } => RedisWriteOpKind::StringSet,
            Self::TtlSet { .. } => RedisWriteOpKind::TtlSet,
            Self::TtlPersist => RedisWriteOpKind::TtlPersist,
            Self::CreateKey { .. } => RedisWriteOpKind::CreateKey,
            Self::HashSet { .. } => RedisWriteOpKind::HashSet,
            Self::HashDel {} => RedisWriteOpKind::HashDel,
            Self::SetAdd { .. } => RedisWriteOpKind::SetAdd,
            Self::SetRem {} => RedisWriteOpKind::SetRem,
            Self::ZsetAdd { .. } => RedisWriteOpKind::ZsetAdd,
            Self::ZsetRem {} => RedisWriteOpKind::ZsetRem,
            Self::ListPush {} => RedisWriteOpKind::ListPush,
            Self::ListSet { .. } => RedisWriteOpKind::ListSet,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WriteIntent {
    pub(crate) nonce: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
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
pub(crate) struct RedisHashEntry {
    pub(crate) field: String,
    pub(crate) value: String,
}

fn deserialize_zset_score_string<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct ScoreVisitor;
    impl<'de> serde::de::Visitor<'de> for ScoreVisitor {
        type Value = String;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a finite decimal score string or number")
        }
        fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<String, E> {
            Ok(v.to_string())
        }
        fn visit_string<E: serde::de::Error>(self, v: String) -> Result<String, E> {
            Ok(v)
        }
        fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<String, E> {
            Ok(v.to_string())
        }
        fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<String, E> {
            Ok(v.to_string())
        }
        fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<String, E> {
            if !v.is_finite() {
                return Err(E::custom("sorted set score must be finite"));
            }
            Ok(v.to_string())
        }
    }
    deserializer.deserialize_any(ScoreVisitor)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedisZsetEntry {
    pub(crate) member: String,
    #[serde(deserialize_with = "deserialize_zset_score_string")]
    pub(crate) score: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum RedisCreateValue {
    String { text: String },
    Hash { entries: Vec<RedisHashEntry> },
    Set { members: Vec<String> },
    Zset { entries: Vec<RedisZsetEntry> },
    List { items: Vec<String> },
}

impl RedisCreateValue {
    pub(crate) fn key_type(&self) -> &'static str {
        match self {
            Self::String { .. } => "string",
            Self::Hash { .. } => "hash",
            Self::Set { .. } => "set",
            Self::Zset { .. } => "zset",
            Self::List { .. } => "list",
        }
    }
}

/// Request for atomic NX key creation.
///
/// When `key_id` is `Some`, it takes precedence over `key` so callers (such as
/// deleted-key Recreate) can create non-UTF-8 raw-byte keys losslessly.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct RedisCreateKeyRequest {
    pub(crate) db: u32,
    pub(crate) key: String,
    pub(crate) key_id: Option<String>,
    pub(crate) value: RedisCreateValue,
    pub(crate) ttl_ms: Option<u64>,
    pub(crate) confirm_nonce: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ValidatedCreateKey {
    pub(crate) key_bytes: Vec<u8>,
    pub(crate) key_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RedisCreateKeyResult {
    pub(crate) db: u32,
    pub(crate) key_id: String,
    pub(crate) key: String,
    pub(crate) key_type: String,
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
    AlreadyExists {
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
            | Self::AlreadyExists { message }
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

    pub(crate) fn already_exists(message: impl Into<String>) -> Self {
        Self::AlreadyExists { message: message.into() }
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

pub(crate) fn map_anyhow_error(err: anyhow::Error) -> RedisEditError {
    match err.downcast::<RedisError>() {
        Ok(redis_err) => map_redis_error(redis_err),
        Err(other) => RedisEditError::other(other.to_string()),
    }
}

fn is_wrongtype_error(err: &RedisError) -> bool {
    err.code()
        .is_some_and(|c| c.eq_ignore_ascii_case("WRONGTYPE"))
        || err
            .to_string()
            .split_ascii_whitespace()
            .next()
            .is_some_and(|w| w.eq_ignore_ascii_case("WRONGTYPE"))
}

pub(crate) fn is_oversized_string(key_type: &str, bytes: Option<&[u8]>) -> bool {
    key_type == "string" && bytes.is_some_and(|b| b.len() > MAX_EDITABLE_BYTES)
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
    CollectionHash { key_type: &'a str, digest_hex: &'a str },
    TooLargeCollection { key_type: &'a str, count: usize },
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
        ValueTokenInput::CollectionHash { key_type, digest_hex } => {
            format!("c:{key_type}:{digest_hex}")
        }
        ValueTokenInput::TooLargeCollection { key_type, count } => {
            format!("cl:{key_type}:{count}")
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

// ---------------------------------------------------------------------------
// Canonical domain-separated collection hashing & byte budgets (B4)
// ---------------------------------------------------------------------------

fn normalize_score(score: f64) -> f64 {
    if score == 0.0 { 0.0 } else { score }
}

fn is_zero_decimal_mantissa(trimmed: &str) -> bool {
    let base = trimmed.split(['e', 'E']).next().unwrap_or("");
    let mantissa = base.strip_prefix(['+', '-']).unwrap_or(base);
    let mut saw_digit = false;
    for b in mantissa.bytes() {
        match b {
            b'0' => saw_digit = true,
            b'.' => {}
            _ => return false,
        }
    }
    saw_digit
}

/// Formats a finite `f64` using the exact ECMA-262 §6.1.6.1.20 shortest decimal
/// representation (`Number.prototype.toString(10)`), normalizing `-0.0` to `"0"`.
fn canonical_zset_score_str(score: f64) -> String {
    let normalized = normalize_score(score);
    if normalized == 0.0 {
        return "0".to_string();
    }
    let abs = normalized.abs();
    let sci = format!("{abs:e}");
    let (mantissa, exp_str) = sci
        .split_once('e')
        .expect("scientific notation contains 'e'");
    let exp: i32 = exp_str.parse().expect("valid decimal exponent");
    let mut digits = mantissa.replace('.', "");
    while digits.ends_with('0') {
        digits.pop();
    }
    let k = digits.len() as i32;
    let n = exp + 1;
    let mut out = String::new();
    if normalized.is_sign_negative() {
        out.push('-');
    }
    if k <= n && n <= 21 {
        out.push_str(&digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if 0 < n && n <= 21 {
        let split = n as usize;
        out.push_str(&digits[..split]);
        out.push('.');
        out.push_str(&digits[split..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(&digits);
    } else {
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        let e = n - 1;
        out.push('e');
        if e >= 0 {
            out.push('+');
            out.push_str(&e.to_string());
        } else {
            out.push('-');
            out.push_str(&(-e).to_string());
        }
    }
    out
}

/// Canonical byte budget charged for a sorted-set score across both write validation
/// and `ZSCAN` snapshot reads so equivalent spellings (e.g. `"0.1"` vs `"0.10000000000000001"`,
/// `"1e-7"` vs `"0.0000001"`, `"1.0000000000000000"` vs `"1"`) produce the exact same budget
/// in Rust and TypeScript.
fn canonical_score_budget_bytes(score: f64) -> usize {
    SCORE_OVERHEAD_BYTES.saturating_add(canonical_zset_score_str(score).len())
}

fn zset_score_bytes_budget(s_bytes: &[u8]) -> usize {
    std::str::from_utf8(s_bytes)
        .ok()
        .and_then(|s| parse_finite_zset_score(s).ok())
        .map(|(_, f)| canonical_score_budget_bytes(f))
        .unwrap_or_else(|| SCORE_OVERHEAD_BYTES.saturating_add(s_bytes.len()))
}

/// Parses and validates a decimal ZSet score string using Rust std's exact `f64::from_str`.
/// Preserves the exact trimmed ASCII decimal representation for non-zero scores (zero
/// 1-ulp rounding), rejects strings longer than `MAX_ZSET_SCORE_STR_LEN`, rejects non-zero
/// underflow (e.g. `"1e-400"`), and normalizes true zero spellings (`-0`, `0.0`, `0e-400`)
/// to `("0", 0.0)`.
fn parse_finite_zset_score(raw: &str) -> Result<(String, f64), RedisEditError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(RedisEditError::invalid_input("sorted set score cannot be empty"));
    }
    if trimmed.len() > MAX_ZSET_SCORE_STR_LEN {
        return Err(RedisEditError::invalid_input(format!(
            "sorted set score exceeds {MAX_ZSET_SCORE_STR_LEN} bytes limit"
        )));
    }
    let parsed = trimmed
        .parse::<f64>()
        .map_err(|_| RedisEditError::invalid_input(format!("invalid sorted set score: {trimmed}")))?;
    if !parsed.is_finite() {
        return Err(RedisEditError::invalid_input(format!(
            "sorted set score must be finite: {trimmed}"
        )));
    }
    if parsed == 0.0 {
        if !is_zero_decimal_mantissa(trimmed) {
            return Err(RedisEditError::invalid_input(format!(
                "invalid sorted set score (underflow): {trimmed}"
            )));
        }
        Ok(("0".to_string(), 0.0))
    } else {
        Ok((trimmed.to_string(), parsed))
    }
}

fn push_len_prefixed(buf: &mut Vec<u8>, bytes: &[u8]) {
    buf.extend_from_slice(&(bytes.len() as u64).to_be_bytes());
    buf.extend_from_slice(bytes);
}

pub(crate) fn canonical_hash_digest_raw(entries: &[(Vec<u8>, Vec<u8>)]) -> String {
    let mut sorted: Vec<(&[u8], &[u8])> = entries
        .iter()
        .map(|(f, v)| (f.as_slice(), v.as_slice()))
        .collect();
    sorted.sort_unstable_by(|a, b| a.0.cmp(b.0).then_with(|| a.1.cmp(b.1)));
    let mut buf = Vec::new();
    buf.extend_from_slice(b"hash\0");
    buf.extend_from_slice(&(sorted.len() as u64).to_be_bytes());
    for (f, v) in sorted {
        push_len_prefixed(&mut buf, f);
        push_len_prefixed(&mut buf, v);
    }
    sha256_hex(&buf)
}

pub(crate) fn canonical_hash_digest_entries(entries: &[RedisHashEntry]) -> String {
    let mut sorted: Vec<(&[u8], &[u8])> = entries
        .iter()
        .map(|e| (e.field.as_bytes(), e.value.as_bytes()))
        .collect();
    sorted.sort_unstable_by(|a, b| a.0.cmp(b.0).then_with(|| a.1.cmp(b.1)));
    let mut buf = Vec::new();
    buf.extend_from_slice(b"hash\0");
    buf.extend_from_slice(&(sorted.len() as u64).to_be_bytes());
    for (f, v) in sorted {
        push_len_prefixed(&mut buf, f);
        push_len_prefixed(&mut buf, v);
    }
    sha256_hex(&buf)
}

pub(crate) fn canonical_set_digest_raw(members: &[Vec<u8>]) -> String {
    let mut sorted: Vec<&[u8]> = members.iter().map(Vec::as_slice).collect();
    sorted.sort_unstable();
    let mut buf = Vec::new();
    buf.extend_from_slice(b"set\0");
    buf.extend_from_slice(&(sorted.len() as u64).to_be_bytes());
    for m in sorted {
        push_len_prefixed(&mut buf, m);
    }
    sha256_hex(&buf)
}

pub(crate) fn canonical_set_digest_strings(members: &[String]) -> String {
    let mut sorted: Vec<&[u8]> = members.iter().map(String::as_bytes).collect();
    sorted.sort_unstable();
    let mut buf = Vec::new();
    buf.extend_from_slice(b"set\0");
    buf.extend_from_slice(&(sorted.len() as u64).to_be_bytes());
    for m in sorted {
        push_len_prefixed(&mut buf, m);
    }
    sha256_hex(&buf)
}

pub(crate) fn canonical_zset_digest_raw(entries: &[(Vec<u8>, Vec<u8>)]) -> String {
    let mut parsed_entries: Vec<(Option<f64>, &[u8], &[u8])> = entries
        .iter()
        .map(|(m, s_bytes)| {
            let trimmed = std::str::from_utf8(s_bytes).ok().map(str::trim);
            let num = trimmed
                .and_then(|s| parse_finite_zset_score(s).ok())
                .map(|(_, f)| f);
            (num, m.as_slice(), s_bytes.as_slice())
        })
        .collect();
    parsed_entries.sort_unstable_by(|a, b| match (a.0, b.0) {
        (Some(fa), Some(fb)) => fa.total_cmp(&fb).then_with(|| a.1.cmp(b.1)).then_with(|| a.2.cmp(b.2)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.1.cmp(b.1).then_with(|| a.2.cmp(b.2)),
    });
    let mut buf = Vec::new();
    buf.extend_from_slice(b"zset\0");
    buf.extend_from_slice(&(parsed_entries.len() as u64).to_be_bytes());
    for (num, m, raw_s) in parsed_entries {
        match num {
            Some(score) => {
                buf.push(1);
                buf.extend_from_slice(&score.to_bits().to_be_bytes());
            }
            None => {
                buf.push(0);
                push_len_prefixed(&mut buf, raw_s);
            }
        }
        push_len_prefixed(&mut buf, m);
    }
    sha256_hex(&buf)
}

pub(crate) fn canonical_zset_digest_entries(entries: &[RedisZsetEntry]) -> String {
    let raw: Vec<(Vec<u8>, Vec<u8>)> = entries
        .iter()
        .map(|e| (e.member.as_bytes().to_vec(), e.score.trim().as_bytes().to_vec()))
        .collect();
    canonical_zset_digest_raw(&raw)
}

pub(crate) fn canonical_list_digest_raw(items: &[Vec<u8>]) -> String {
    let mut buf = Vec::new();
    buf.extend_from_slice(b"list\0");
    buf.extend_from_slice(&(items.len() as u64).to_be_bytes());
    for item in items {
        push_len_prefixed(&mut buf, item);
    }
    sha256_hex(&buf)
}

pub(crate) fn canonical_list_digest_strings(items: &[String]) -> String {
    let mut buf = Vec::new();
    buf.extend_from_slice(b"list\0");
    buf.extend_from_slice(&(items.len() as u64).to_be_bytes());
    for item in items {
        push_len_prefixed(&mut buf, item.as_bytes());
    }
    sha256_hex(&buf)
}

fn is_collection_type(key_type: &str) -> bool {
    matches!(key_type, "hash" | "set" | "zset" | "list")
}

// ---------------------------------------------------------------------------
// Zero-DEL collection diff planning (B4)
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
struct HashDiff<'a> {
    to_set: Vec<(&'a [u8], &'a [u8])>,
    expected_added: i64,
    to_del: Vec<&'a [u8]>,
}

fn plan_hash_diff<'a>(
    current: &'a [(Vec<u8>, Vec<u8>)],
    desired: &'a [RedisHashEntry],
) -> HashDiff<'a> {
    let mut current_map: HashMap<&'a [u8], &'a [u8]> = HashMap::with_capacity(current.len());
    for (f, v) in current {
        current_map.insert(f.as_slice(), v.as_slice());
    }
    let mut desired_set: HashSet<&'a [u8]> = HashSet::with_capacity(desired.len());
    let mut to_set = Vec::new();
    let mut expected_added: i64 = 0;
    for entry in desired {
        let f = entry.field.as_bytes();
        let v = entry.value.as_bytes();
        desired_set.insert(f);
        match current_map.get(f) {
            Some(prev) if *prev == v => {}
            Some(_) => to_set.push((f, v)),
            None => {
                to_set.push((f, v));
                expected_added += 1;
            }
        }
    }
    let to_del: Vec<&'a [u8]> = current
        .iter()
        .map(|(f, _)| f.as_slice())
        .filter(|f| !desired_set.contains(f))
        .collect();
    HashDiff { to_set, expected_added, to_del }
}

#[derive(Debug, PartialEq, Eq)]
struct SetDiff<'a> {
    to_add: Vec<&'a [u8]>,
    to_remove: Vec<&'a [u8]>,
}

fn plan_set_diff<'a>(current: &'a [Vec<u8>], desired: &'a [String]) -> SetDiff<'a> {
    let current_set: HashSet<&'a [u8]> = current.iter().map(Vec::as_slice).collect();
    let desired_set: HashSet<&'a [u8]> = desired.iter().map(String::as_bytes).collect();
    let to_add: Vec<&'a [u8]> = desired
        .iter()
        .map(String::as_bytes)
        .filter(|m| !current_set.contains(m))
        .collect();
    let to_remove: Vec<&'a [u8]> = current
        .iter()
        .map(Vec::as_slice)
        .filter(|m| !desired_set.contains(m))
        .collect();
    SetDiff { to_add, to_remove }
}

#[derive(Debug, PartialEq, Eq)]
struct ZsetDiff<'a> {
    to_add_or_update: Vec<(&'a str, &'a [u8])>,
    expected_added: i64,
    to_remove: Vec<&'a [u8]>,
}

fn plan_zset_diff<'a>(
    current: &'a [(Vec<u8>, Vec<u8>)],
    desired: &'a [RedisZsetEntry],
) -> ZsetDiff<'a> {
    let mut current_map: HashMap<&'a [u8], (&'a str, Option<u64>)> =
        HashMap::with_capacity(current.len());
    for (m, s_bytes) in current {
        let trimmed = std::str::from_utf8(s_bytes).ok().map(str::trim).unwrap_or("");
        let bits = parse_finite_zset_score(trimmed).ok().map(|(_, f)| f.to_bits());
        current_map.insert(m.as_slice(), (trimmed, bits));
    }
    let mut desired_set: HashSet<&'a [u8]> = HashSet::with_capacity(desired.len());
    let mut to_add_or_update = Vec::new();
    let mut expected_added: i64 = 0;
    for entry in desired {
        let m = entry.member.as_bytes();
        let trimmed = entry.score.trim();
        let norm_bits = parse_finite_zset_score(trimmed).ok().map(|(_, f)| f.to_bits());
        desired_set.insert(m);
        match current_map.get(m) {
            Some((prev_str, prev_bits))
                if *prev_str == trimmed || (prev_bits.is_some() && *prev_bits == norm_bits) => {}
            Some(_) => to_add_or_update.push((trimmed, m)),
            None => {
                to_add_or_update.push((trimmed, m));
                expected_added += 1;
            }
        }
    }
    let to_remove: Vec<&'a [u8]> = current
        .iter()
        .map(|(m, _)| m.as_slice())
        .filter(|m| !desired_set.contains(m))
        .collect();
    ZsetDiff { to_add_or_update, expected_added, to_remove }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CollectionExecPlan {
    NoopVerifyType(&'static str),
    Hash { hset_added: Option<i64>, hdel_removed: Option<i64> },
    Set { sadd_added: Option<i64>, srem_removed: Option<i64> },
    Zset { zadd_added: Option<i64>, zrem_removed: Option<i64> },
    ListReplace { total_after_push: i64 },
}

fn build_collection_tx_cmds(
    key: &[u8],
    raw: &CollectionRaw,
    op: &RedisWriteOp,
) -> (Vec<redis::Cmd>, CollectionExecPlan) {
    match (raw, op) {
        (CollectionRaw::Hash(current), RedisWriteOp::HashSet { entries }) => {
            let diff = plan_hash_diff(current, entries);
            if diff.to_set.is_empty() && diff.to_del.is_empty() {
                let mut cmd = redis::cmd("TYPE");
                cmd.arg(key);
                return (vec![cmd], CollectionExecPlan::NoopVerifyType("hash"));
            }
            let mut cmds = Vec::with_capacity(2);
            let hset_added = if !diff.to_set.is_empty() {
                let mut cmd = redis::cmd("HSET");
                cmd.arg(key);
                for (f, v) in diff.to_set {
                    cmd.arg(f).arg(v);
                }
                cmds.push(cmd);
                Some(diff.expected_added)
            } else {
                None
            };
            let hdel_removed = if !diff.to_del.is_empty() {
                let mut cmd = redis::cmd("HDEL");
                cmd.arg(key);
                for f in &diff.to_del {
                    cmd.arg(*f);
                }
                cmds.push(cmd);
                Some(diff.to_del.len() as i64)
            } else {
                None
            };
            (cmds, CollectionExecPlan::Hash { hset_added, hdel_removed })
        }
        (CollectionRaw::Set(current), RedisWriteOp::SetAdd { members }) => {
            let diff = plan_set_diff(current, members);
            if diff.to_add.is_empty() && diff.to_remove.is_empty() {
                let mut cmd = redis::cmd("TYPE");
                cmd.arg(key);
                return (vec![cmd], CollectionExecPlan::NoopVerifyType("set"));
            }
            let mut cmds = Vec::with_capacity(2);
            let sadd_added = if !diff.to_add.is_empty() {
                let mut cmd = redis::cmd("SADD");
                cmd.arg(key);
                for m in &diff.to_add {
                    cmd.arg(*m);
                }
                cmds.push(cmd);
                Some(diff.to_add.len() as i64)
            } else {
                None
            };
            let srem_removed = if !diff.to_remove.is_empty() {
                let mut cmd = redis::cmd("SREM");
                cmd.arg(key);
                for m in &diff.to_remove {
                    cmd.arg(*m);
                }
                cmds.push(cmd);
                Some(diff.to_remove.len() as i64)
            } else {
                None
            };
            (cmds, CollectionExecPlan::Set { sadd_added, srem_removed })
        }
        (CollectionRaw::Zset(current), RedisWriteOp::ZsetAdd { entries }) => {
            let diff = plan_zset_diff(current, entries);
            if diff.to_add_or_update.is_empty() && diff.to_remove.is_empty() {
                let mut cmd = redis::cmd("TYPE");
                cmd.arg(key);
                return (vec![cmd], CollectionExecPlan::NoopVerifyType("zset"));
            }
            let mut cmds = Vec::with_capacity(2);
            let zadd_added = if !diff.to_add_or_update.is_empty() {
                let mut cmd = redis::cmd("ZADD");
                cmd.arg(key);
                for (score_str, m) in diff.to_add_or_update {
                    cmd.arg(score_str.as_bytes()).arg(m);
                }
                cmds.push(cmd);
                Some(diff.expected_added)
            } else {
                None
            };
            let zrem_removed = if !diff.to_remove.is_empty() {
                let mut cmd = redis::cmd("ZREM");
                cmd.arg(key);
                for m in &diff.to_remove {
                    cmd.arg(*m);
                }
                cmds.push(cmd);
                Some(diff.to_remove.len() as i64)
            } else {
                None
            };
            (cmds, CollectionExecPlan::Zset { zadd_added, zrem_removed })
        }
        (CollectionRaw::List(current), RedisWriteOp::ListSet { items }) => {
            let unchanged = current.len() == items.len()
                && current
                    .iter()
                    .zip(items.iter())
                    .all(|(cur, des)| cur.as_slice() == des.as_bytes());
            if unchanged {
                let mut cmd = redis::cmd("TYPE");
                cmd.arg(key);
                return (vec![cmd], CollectionExecPlan::NoopVerifyType("list"));
            }
            let n = current.len();
            let m = items.len();
            let mut rpush = redis::cmd("RPUSH");
            rpush.arg(key);
            for item in items {
                rpush.arg(item.as_bytes());
            }
            let mut ltrim = redis::cmd("LTRIM");
            ltrim.arg(key).arg(n as isize).arg(-1isize);
            (
                vec![rpush, ltrim],
                CollectionExecPlan::ListReplace {
                    total_after_push: (n + m) as i64,
                },
            )
        }
        _ => unreachable!("mismatched collection type rejected before tx build"),
    }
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

fn validate_hash_entries(entries: &[RedisHashEntry]) -> Result<(), RedisEditError> {
    if entries.is_empty() {
        return Err(RedisEditError::invalid_input("hash requires at least one field"));
    }
    if entries.len() > MAX_CREATE_ITEMS {
        return Err(RedisEditError::too_large(format!(
            "hash exceeds {MAX_CREATE_ITEMS} entries limit"
        )));
    }
    let mut seen = HashSet::with_capacity(entries.len());
    let mut total_bytes: usize = 0;
    for entry in entries {
        if entry.field.is_empty() {
            return Err(RedisEditError::invalid_input("hash field cannot be empty"));
        }
        if !seen.insert(entry.field.as_str()) {
            return Err(RedisEditError::invalid_input(format!(
                "duplicate hash field: {}",
                entry.field
            )));
        }
        total_bytes = total_bytes
            .saturating_add(ENTRY_OVERHEAD_BYTES)
            .saturating_add(entry.field.len())
            .saturating_add(entry.value.len());
    }
    if total_bytes > MAX_EDITABLE_BYTES {
        return Err(RedisEditError::too_large(format!(
            "hash value exceeds {MAX_EDITABLE_BYTES} bytes limit"
        )));
    }
    Ok(())
}

fn validate_list_items(items: &[String]) -> Result<(), RedisEditError> {
    if items.is_empty() {
        return Err(RedisEditError::invalid_input("list requires at least one item"));
    }
    if items.len() > MAX_CREATE_ITEMS {
        return Err(RedisEditError::too_large(format!(
            "list exceeds {MAX_CREATE_ITEMS} items limit"
        )));
    }
    let mut total_bytes: usize = 0;
    for item in items {
        total_bytes = total_bytes
            .saturating_add(ENTRY_OVERHEAD_BYTES)
            .saturating_add(item.len());
    }
    if total_bytes > MAX_EDITABLE_BYTES {
        return Err(RedisEditError::too_large(format!(
            "list value exceeds {MAX_EDITABLE_BYTES} bytes limit"
        )));
    }
    Ok(())
}

fn validate_set_members(members: &[String]) -> Result<(), RedisEditError> {
    if members.is_empty() {
        return Err(RedisEditError::invalid_input("set requires at least one member"));
    }
    if members.len() > MAX_CREATE_ITEMS {
        return Err(RedisEditError::too_large(format!(
            "set exceeds {MAX_CREATE_ITEMS} members limit"
        )));
    }
    let mut seen = HashSet::with_capacity(members.len());
    let mut total_bytes: usize = 0;
    for member in members {
        if !seen.insert(member.as_str()) {
            return Err(RedisEditError::invalid_input(format!(
                "duplicate set member: {member}"
            )));
        }
        total_bytes = total_bytes
            .saturating_add(ENTRY_OVERHEAD_BYTES)
            .saturating_add(member.len());
    }
    if total_bytes > MAX_EDITABLE_BYTES {
        return Err(RedisEditError::too_large(format!(
            "set value exceeds {MAX_EDITABLE_BYTES} bytes limit"
        )));
    }
    Ok(())
}

fn validate_zset_entries(entries: &[RedisZsetEntry]) -> Result<(), RedisEditError> {
    if entries.is_empty() {
        return Err(RedisEditError::invalid_input(
            "sorted set requires at least one member",
        ));
    }
    if entries.len() > MAX_CREATE_ITEMS {
        return Err(RedisEditError::too_large(format!(
            "sorted set exceeds {MAX_CREATE_ITEMS} members limit"
        )));
    }
    let mut seen = HashSet::with_capacity(entries.len());
    let mut total_bytes: usize = 0;
    for entry in entries {
        if !seen.insert(entry.member.as_str()) {
            return Err(RedisEditError::invalid_input(format!(
                "duplicate sorted set member: {}",
                entry.member
            )));
        }
        let (_, parsed_score) = parse_finite_zset_score(&entry.score)?;
        total_bytes = total_bytes
            .saturating_add(ENTRY_OVERHEAD_BYTES)
            .saturating_add(entry.member.len())
            .saturating_add(canonical_score_budget_bytes(parsed_score));
    }
    if total_bytes > MAX_EDITABLE_BYTES {
        return Err(RedisEditError::too_large(format!(
            "sorted set value exceeds {MAX_EDITABLE_BYTES} bytes limit"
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
            if !(1..=MAX_TTL_MS).contains(ttl_ms) {
                return Err(RedisEditError::invalid_input(format!(
                    "ttlMs must be between 1 and {MAX_TTL_MS}"
                )));
            }
        }
        RedisWriteOp::TtlPersist => {}
        RedisWriteOp::HashSet { entries } => validate_hash_entries(entries)?,
        RedisWriteOp::SetAdd { members } => validate_set_members(members)?,
        RedisWriteOp::ZsetAdd { entries } => validate_zset_entries(entries)?,
        RedisWriteOp::ListSet { items } => validate_list_items(items)?,
        RedisWriteOp::CreateKey { .. } => {
            return Err(RedisEditError::unsupported("create_key is not supported in this version"));
        }
        RedisWriteOp::HashDel {}
        | RedisWriteOp::SetRem {}
        | RedisWriteOp::ZsetRem {}
        | RedisWriteOp::ListPush {} => {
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

/// Validates a `redis_create_key` request before consuming any production nonce
/// or touching Redis.
///
/// When `req.key_id` is `Some`, it takes precedence over `req.key`, is strictly
/// decoded as base64, and must decode to `1..=MAX_KEY_BYTES` raw bytes.
pub(crate) fn validate_create_request(
    req: &RedisCreateKeyRequest,
) -> Result<ValidatedCreateKey, RedisEditError> {
    let (key_bytes, key_id) = match &req.key_id {
        Some(raw_key_id) => {
            let decoded = decode_key_id(raw_key_id)?;
            if decoded.is_empty() {
                return Err(RedisEditError::invalid_input("decoded keyId cannot be empty"));
            }
            if decoded.len() > MAX_KEY_BYTES {
                return Err(RedisEditError::invalid_input(format!(
                    "key name exceeds {MAX_KEY_BYTES} bytes limit"
                )));
            }
            let canonical_id = STANDARD.encode(&decoded);
            (decoded, canonical_id)
        }
        None => {
            if req.key.is_empty() {
                return Err(RedisEditError::invalid_input("key name cannot be empty"));
            }
            if req.key.len() > MAX_KEY_BYTES {
                return Err(RedisEditError::invalid_input(format!(
                    "key name exceeds {MAX_KEY_BYTES} bytes limit"
                )));
            }
            let bytes = req.key.as_bytes().to_vec();
            let id = STANDARD.encode(&bytes);
            (bytes, id)
        }
    };
    if let Some(ms) = req.ttl_ms {
        let max_ttl = MAX_TTL_MS as u64;
        if ms == 0 || ms > max_ttl {
            return Err(RedisEditError::invalid_input(format!(
                "ttlMs must be between 1 and {MAX_TTL_MS}"
            )));
        }
    }

    match &req.value {
        RedisCreateValue::String { text } => {
            if text.len() > MAX_EDITABLE_BYTES {
                return Err(RedisEditError::too_large(format!(
                    "string value exceeds {MAX_EDITABLE_BYTES} bytes limit"
                )));
            }
        }
        RedisCreateValue::Hash { entries } => validate_hash_entries(entries)?,
        RedisCreateValue::List { items } => validate_list_items(items)?,
        RedisCreateValue::Set { members } => validate_set_members(members)?,
        RedisCreateValue::Zset { entries } => validate_zset_entries(entries)?,
    }

    Ok(ValidatedCreateKey { key_bytes, key_id })
}

// ---------------------------------------------------------------------------
// Production confirmation nonce store
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct NonceEntry {
    sid: String,
    db: u32,
    key_id_hash: [u8; 32],
    op_kind: RedisWriteOpKind,
    expires_at: Instant,
    seq: u64,
}

#[derive(Default)]
struct NonceStoreInner {
    entries: HashMap<String, NonceEntry>,
    next_seq: u64,
}

#[derive(Default)]
pub(crate) struct NonceStore {
    inner: Mutex<NonceStoreInner>,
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
        let key_id_hash = sha256(key_id.as_bytes());
        let mut inner = self.inner.lock().unwrap();
        inner.entries.retain(|_, entry| entry.expires_at > now);
        while inner.entries.values().filter(|entry| entry.sid == sid).count() >= MAX_NONCES_PER_SESSION {
            let oldest = inner
                .entries
                .iter()
                .filter(|(_, entry)| entry.sid == sid)
                .min_by_key(|(_, entry)| (entry.expires_at, entry.seq))
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest {
                inner.entries.remove(&k);
            } else {
                break;
            }
        }
        while inner.entries.len() >= MAX_TOTAL_NONCES {
            let oldest = inner
                .entries
                .iter()
                .min_by_key(|(_, entry)| (entry.expires_at, entry.seq))
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest {
                inner.entries.remove(&k);
            } else {
                break;
            }
        }
        let seq = inner.next_seq;
        inner.next_seq = inner.next_seq.wrapping_add(1);
        inner.entries.insert(
            nonce.clone(),
            NonceEntry {
                sid,
                db,
                key_id_hash,
                op_kind,
                expires_at: now + NONCE_TTL,
                seq,
            },
        );
        WriteIntent { nonce }
    }

    /// Validates a single-use nonce bound to `(sid, db, key_id, op_kind)` without consuming it.
    pub(crate) fn peek(
        &self,
        nonce: Option<&str>,
        sid: &str,
        db: u32,
        key_id: &str,
        op_kind: RedisWriteOpKind,
    ) -> Result<(), RedisEditError> {
        self.peek_at(nonce, sid, db, key_id, op_kind, Instant::now())
    }

    pub(crate) fn peek_at(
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
        let key_id_hash = sha256(key_id.as_bytes());
        let mut inner = self.inner.lock().unwrap();
        inner.entries.retain(|_, entry| entry.expires_at > now);
        let Some(entry) = inner.entries.get(nonce) else {
            return Err(RedisEditError::confirmation_required(
                "confirmation nonce is missing, expired, or already used",
            ));
        };
        if entry.sid != sid
            || entry.db != db
            || entry.key_id_hash != key_id_hash
            || entry.op_kind != op_kind
        {
            return Err(RedisEditError::confirmation_required(
                "confirmation nonce does not match requested operation",
            ));
        }
        Ok(())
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
        let key_id_hash = sha256(key_id.as_bytes());
        let mut inner = self.inner.lock().unwrap();
        inner.entries.retain(|_, entry| entry.expires_at > now);
        let Some(entry) = inner.entries.get(nonce) else {
            return Err(RedisEditError::confirmation_required(
                "confirmation nonce is missing, expired, or already used",
            ));
        };
        if entry.sid != sid
            || entry.db != db
            || entry.key_id_hash != key_id_hash
            || entry.op_kind != op_kind
        {
            return Err(RedisEditError::confirmation_required(
                "confirmation nonce does not match requested operation",
            ));
        }
        inner.entries.remove(nonce);
        Ok(())
    }

    pub(crate) fn remove_session(&self, sid: &str) {
        let mut inner = self.inner.lock().unwrap();
        inner.entries.retain(|_, entry| entry.sid != sid);
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.inner.lock().unwrap().entries.len()
    }

    #[cfg(test)]
    fn session_len(&self, sid: &str) -> usize {
        self.inner
            .lock()
            .unwrap()
            .entries
            .values()
            .filter(|entry| entry.sid == sid)
            .count()
    }
}

pub(crate) fn check_production_confirmation_peek(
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
    store.peek(confirm_nonce, sid, db, key_id, op_kind)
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

enum CollectionRaw {
    Hash(Vec<(Vec<u8>, Vec<u8>)>),
    Set(Vec<Vec<u8>>),
    Zset(Vec<(Vec<u8>, Vec<u8>)>),
    List(Vec<Vec<u8>>),
}

struct LoadedCollection {
    raw: CollectionRaw,
    digest_hex: String,
    too_large: bool,
    binary: bool,
    non_finite_score: bool,
}

enum CollectionState {
    Loaded(LoadedCollection),
    TooLargeCardinality { key_type: String, count: usize },
    /// Bounded incremental read (`MEMORY USAGE` high-water mark or `HSCAN`/`SSCAN`/`ZSCAN`/`LRANGE`
    /// batch scan) aborted early before loading all elements or computing SHA-256.
    TooLargeEarly { key_type: String },
}

impl CollectionState {
    fn is_too_large(&self) -> bool {
        match self {
            Self::TooLargeCardinality { .. } | Self::TooLargeEarly { .. } => true,
            Self::Loaded(c) => c.too_large,
        }
    }

    fn token_input(&self) -> ValueTokenInput<'_> {
        match self {
            Self::TooLargeCardinality { key_type, count } => ValueTokenInput::TooLargeCollection {
                key_type: key_type.as_str(),
                count: *count,
            },
            Self::TooLargeEarly { key_type } => ValueTokenInput::TooLargeCollection {
                key_type: key_type.as_str(),
                count: 0,
            },
            Self::Loaded(c) => {
                let key_type = match &c.raw {
                    CollectionRaw::Hash(_) => "hash",
                    CollectionRaw::Set(_) => "set",
                    CollectionRaw::Zset(_) => "zset",
                    CollectionRaw::List(_) => "list",
                };
                ValueTokenInput::CollectionHash {
                    key_type,
                    digest_hex: c.digest_hex.as_str(),
                }
            }
        }
    }
}

struct KeyState {
    meta: KeyMeta,
    string_bytes: Option<Vec<u8>>,
    collection: Option<CollectionState>,
    token: String,
}

fn collection_to_edit_value(loaded: &LoadedCollection) -> Result<(bool, Option<EditBlockedReason>, Option<EditValue>), RedisEditError> {
    if loaded.too_large {
        return Ok((false, Some(EditBlockedReason::TooLarge), None));
    }
    if loaded.non_finite_score {
        return Ok((false, Some(EditBlockedReason::UnsupportedType), None));
    }
    if loaded.binary {
        return Ok((false, Some(EditBlockedReason::Binary), None));
    }
    match &loaded.raw {
        CollectionRaw::Hash(entries) => {
            let mut out = Vec::with_capacity(entries.len());
            for (f, v) in entries {
                let field = std::str::from_utf8(f)
                    .map_err(|_| RedisEditError::binary("hash contains invalid UTF-8"))?;
                let value = std::str::from_utf8(v)
                    .map_err(|_| RedisEditError::binary("hash contains invalid UTF-8"))?;
                out.push(RedisHashEntry {
                    field: field.to_string(),
                    value: value.to_string(),
                });
            }
            out.sort_by(|a, b| a.field.cmp(&b.field).then_with(|| a.value.cmp(&b.value)));
            Ok((true, None, Some(EditValue::Hash { entries: out })))
        }
        CollectionRaw::Set(members) => {
            let mut out = Vec::with_capacity(members.len());
            for m in members {
                let member = std::str::from_utf8(m)
                    .map_err(|_| RedisEditError::binary("set contains invalid UTF-8"))?;
                out.push(member.to_string());
            }
            out.sort();
            Ok((true, None, Some(EditValue::Set { members: out })))
        }
        CollectionRaw::Zset(entries) => {
            let mut sorted: Vec<(&[u8], String, f64)> = Vec::with_capacity(entries.len());
            for (m, s_bytes) in entries {
                let s_utf8 = std::str::from_utf8(s_bytes)
                    .map_err(|_| RedisEditError::other("zset score is not valid UTF-8"))?;
                let (norm_str, norm_num) = parse_finite_zset_score(s_utf8)?;
                sorted.push((m.as_slice(), norm_str, norm_num));
            }
            sorted.sort_unstable_by(|a, b| a.2.total_cmp(&b.2).then_with(|| a.0.cmp(b.0)));
            let mut out = Vec::with_capacity(sorted.len());
            for (m, score, _) in sorted {
                let member = std::str::from_utf8(m)
                    .map_err(|_| RedisEditError::binary("zset contains invalid UTF-8"))?;
                out.push(RedisZsetEntry {
                    member: member.to_string(),
                    score,
                });
            }
            Ok((true, None, Some(EditValue::Zset { entries: out })))
        }
        CollectionRaw::List(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let text = std::str::from_utf8(item)
                    .map_err(|_| RedisEditError::binary("list contains invalid UTF-8"))?;
                out.push(text.to_string());
            }
            Ok((true, None, Some(EditValue::List { items: out })))
        }
    }
}

fn value_to_bytes(val: RValue, label: &str) -> Result<Vec<u8>, RedisEditError> {
    match val {
        RValue::BulkString(b) => Ok(b),
        RValue::SimpleString(s) => Ok(s.into_bytes()),
        RValue::Int(n) => Ok(n.to_string().into_bytes()),
        RValue::Double(d) => Ok(d.to_string().into_bytes()),
        other => Err(RedisEditError::other(format!("unexpected {label} item: {other:?}"))),
    }
}

fn parse_scan_cursor(val: RValue, cmd_name: &str) -> Result<u64, RedisEditError> {
    match val {
        RValue::Int(n) if n >= 0 => Ok(n as u64),
        RValue::BulkString(b) => {
            let s = std::str::from_utf8(&b)
                .map_err(|e| RedisEditError::other(format!("invalid UTF-8 {cmd_name} cursor: {e}")))?;
            s.parse::<u64>()
                .map_err(|e| RedisEditError::other(format!("invalid {cmd_name} cursor '{s}': {e}")))
        }
        RValue::SimpleString(s) => s
            .parse::<u64>()
            .map_err(|e| RedisEditError::other(format!("invalid {cmd_name} cursor '{s}': {e}"))),
        other => Err(RedisEditError::other(format!("unexpected {cmd_name} cursor: {other:?}"))),
    }
}

fn parse_kv_scan_page(raw: RValue, cmd_name: &str) -> Result<(u64, Vec<(Vec<u8>, Vec<u8>)>), RedisEditError> {
    let RValue::Array(mut top) = raw else {
        return Err(RedisEditError::other(format!("unexpected {cmd_name} response: {raw:?}")));
    };
    if top.len() != 2 {
        return Err(RedisEditError::other(format!(
            "unexpected {cmd_name} array length: {}",
            top.len()
        )));
    }
    let items_val = top.pop().unwrap();
    let cursor = parse_scan_cursor(top.pop().unwrap(), cmd_name)?;
    let RValue::Array(items) = items_val else {
        return Err(RedisEditError::other(format!("unexpected {cmd_name} payload: {items_val:?}")));
    };
    let mut pairs = Vec::with_capacity(items.len() / 2);
    let mut iter = items.into_iter();
    while let Some(first) = iter.next() {
        match first {
            RValue::Array(mut nested) if nested.len() == 2 => {
                let v = value_to_bytes(nested.pop().unwrap(), cmd_name)?;
                let k = value_to_bytes(nested.pop().unwrap(), cmd_name)?;
                pairs.push((k, v));
            }
            other_k => {
                let Some(other_v) = iter.next() else {
                    return Err(RedisEditError::other(format!("odd-length {cmd_name} reply")));
                };
                pairs.push((
                    value_to_bytes(other_k, cmd_name)?,
                    value_to_bytes(other_v, cmd_name)?,
                ));
            }
        }
    }
    Ok((cursor, pairs))
}

fn parse_set_scan_page(raw: RValue) -> Result<(u64, Vec<Vec<u8>>), RedisEditError> {
    let RValue::Array(mut top) = raw else {
        return Err(RedisEditError::other(format!("unexpected SSCAN response: {raw:?}")));
    };
    if top.len() != 2 {
        return Err(RedisEditError::other(format!(
            "unexpected SSCAN array length: {}",
            top.len()
        )));
    }
    let items_val = top.pop().unwrap();
    let cursor = parse_scan_cursor(top.pop().unwrap(), "SSCAN")?;
    let RValue::Array(items) = items_val else {
        return Err(RedisEditError::other(format!("unexpected SSCAN payload: {items_val:?}")));
    };
    let mut members = Vec::with_capacity(items.len());
    for item in items {
        members.push(value_to_bytes(item, "SSCAN")?);
    }
    Ok((cursor, members))
}

/// Optional `MEMORY USAGE key` probe (default sampling).
/// Gracefully ignores `NOPERM`, unsupported command errors, and `Nil`.
/// The sampled estimate only shrinks scan batch size and never hard-refuses a key as `TooLarge`.
async fn probe_scan_batch_size(conn: &mut MultiplexedConnection, key: &[u8]) -> usize {
    let res: Result<RValue, RedisError> = redis::cmd("MEMORY")
        .arg("USAGE")
        .arg(key)
        .query_async(conn)
        .await;
    let estimated = match res {
        Ok(RValue::Int(bytes)) if bytes > 0 => Some(bytes as u64),
        _ => None,
    };
    choose_scan_batch_size(estimated)
}

async fn read_collection_state(
    conn: &mut MultiplexedConnection,
    meta: &mut KeyMeta,
    key: &[u8],
    supports_pexpiretime: bool,
    #[cfg(test)] mut hooks: Option<&mut UpdateHooks>,
) -> Result<Option<CollectionState>, RedisEditError> {
    let key_type = meta.key_type.clone();
    let len_cmd = match key_type.as_str() {
        "hash" => "HLEN",
        "set" => "SCARD",
        "zset" => "ZCARD",
        "list" => "LLEN",
        _ => return Ok(None),
    };

    // O(1) cardinality check FIRST before calling MEMORY USAGE or scanning.
    let count_res: Result<i64, RedisError> = redis::cmd(len_cmd)
        .arg(key)
        .query_async(conn)
        .await;
    let count = match count_res {
        Ok(0) => {
            let meta2 = read_key_meta(conn, key, supports_pexpiretime).await?;
            *meta = meta2;
            return Ok(None);
        }
        Ok(n) if n > 0 => n as usize,
        Ok(_) => return Err(RedisEditError::other(format!("unexpected negative {len_cmd} response"))),
        Err(e) if is_wrongtype_error(&e) => {
            let meta2 = read_key_meta(conn, key, supports_pexpiretime).await?;
            if !meta2.exists() || meta2.key_type != key_type {
                *meta = meta2;
                return Ok(None);
            }
            return Err(map_redis_error(e));
        }
        Err(e) => return Err(map_redis_error(e)),
    };

    if count > MAX_CREATE_ITEMS {
        return Ok(Some(CollectionState::TooLargeCardinality { key_type, count }));
    }

    // Sampled memory estimate only shrinks batch size; actual refusal happens during scan.
    let batch_size = probe_scan_batch_size(conn, key).await;

    #[cfg(test)]
    if let Some(barrier) = hooks.as_mut().and_then(|h| h.after_cardinality.take()) {
        let _ = barrier.reached.send(());
        let _ = barrier.proceed.await;
    }

    match key_type.as_str() {
        "hash" => {
            let mut entries: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
            let mut seen: HashMap<Vec<u8>, usize> = HashMap::new();
            let mut budgeted_bytes: usize = 0;
            let mut cursor: u64 = 0;
            loop {
                let res: Result<RValue, RedisError> = redis::cmd("HSCAN")
                    .arg(key)
                    .arg(cursor)
                    .arg("COUNT")
                    .arg(batch_size)
                    .query_async(conn)
                    .await;
                let raw = match res {
                    Ok(v) => v,
                    Err(e) if is_wrongtype_error(&e) => {
                        let meta2 = read_key_meta(conn, key, supports_pexpiretime).await?;
                        if !meta2.exists() || meta2.key_type != key_type {
                            *meta = meta2;
                            return Ok(None);
                        }
                        return Err(map_redis_error(e));
                    }
                    Err(e) => return Err(map_redis_error(e)),
                };
                let (next_cursor, page) = parse_kv_scan_page(raw, "HSCAN")?;
                for (f, v) in page {
                    if let Some(&idx) = seen.get(&f) {
                        let old_len = entries[idx].1.len();
                        budgeted_bytes = budgeted_bytes
                            .saturating_sub(old_len)
                            .saturating_add(v.len());
                        entries[idx].1 = v;
                    } else {
                        budgeted_bytes = budgeted_bytes
                            .saturating_add(ENTRY_OVERHEAD_BYTES)
                            .saturating_add(f.len())
                            .saturating_add(v.len());
                        let idx = entries.len();
                        seen.insert(f.clone(), idx);
                        entries.push((f, v));
                    }
                    if entries.len() > MAX_CREATE_ITEMS || budgeted_bytes > MAX_EDITABLE_BYTES {
                        drop(entries);
                        drop(seen);
                        return Ok(Some(CollectionState::TooLargeEarly { key_type }));
                    }
                }
                cursor = next_cursor;
                if cursor == 0 {
                    break;
                }
            }
            if entries.is_empty() {
                *meta = read_key_meta(conn, key, supports_pexpiretime).await?;
                return Ok(None);
            }
            let binary = entries
                .iter()
                .any(|(f, v)| std::str::from_utf8(f).is_err() || std::str::from_utf8(v).is_err());
            let digest_hex = canonical_hash_digest_raw(&entries);
            Ok(Some(CollectionState::Loaded(LoadedCollection {
                raw: CollectionRaw::Hash(entries),
                digest_hex,
                too_large: false,
                binary,
                non_finite_score: false,
            })))
        }
        "set" => {
            let mut members: Vec<Vec<u8>> = Vec::new();
            let mut seen: HashSet<Vec<u8>> = HashSet::new();
            let mut budgeted_bytes: usize = 0;
            let mut cursor: u64 = 0;
            loop {
                let res: Result<RValue, RedisError> = redis::cmd("SSCAN")
                    .arg(key)
                    .arg(cursor)
                    .arg("COUNT")
                    .arg(batch_size)
                    .query_async(conn)
                    .await;
                let raw = match res {
                    Ok(v) => v,
                    Err(e) if is_wrongtype_error(&e) => {
                        let meta2 = read_key_meta(conn, key, supports_pexpiretime).await?;
                        if !meta2.exists() || meta2.key_type != key_type {
                            *meta = meta2;
                            return Ok(None);
                        }
                        return Err(map_redis_error(e));
                    }
                    Err(e) => return Err(map_redis_error(e)),
                };
                let (next_cursor, page) = parse_set_scan_page(raw)?;
                for m in page {
                    if seen.insert(m.clone()) {
                        budgeted_bytes = budgeted_bytes
                            .saturating_add(ENTRY_OVERHEAD_BYTES)
                            .saturating_add(m.len());
                        members.push(m);
                        if members.len() > MAX_CREATE_ITEMS || budgeted_bytes > MAX_EDITABLE_BYTES {
                            drop(members);
                            drop(seen);
                            return Ok(Some(CollectionState::TooLargeEarly { key_type }));
                        }
                    }
                }
                cursor = next_cursor;
                if cursor == 0 {
                    break;
                }
            }
            if members.is_empty() {
                *meta = read_key_meta(conn, key, supports_pexpiretime).await?;
                return Ok(None);
            }
            let binary = members.iter().any(|m| std::str::from_utf8(m).is_err());
            let digest_hex = canonical_set_digest_raw(&members);
            Ok(Some(CollectionState::Loaded(LoadedCollection {
                raw: CollectionRaw::Set(members),
                digest_hex,
                too_large: false,
                binary,
                non_finite_score: false,
            })))
        }
        "zset" => {
            let mut entries: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
            let mut seen: HashMap<Vec<u8>, usize> = HashMap::new();
            let mut budgeted_bytes: usize = 0;
            let mut cursor: u64 = 0;
            loop {
                let res: Result<RValue, RedisError> = redis::cmd("ZSCAN")
                    .arg(key)
                    .arg(cursor)
                    .arg("COUNT")
                    .arg(batch_size)
                    .query_async(conn)
                    .await;
                let raw = match res {
                    Ok(v) => v,
                    Err(e) if is_wrongtype_error(&e) => {
                        let meta2 = read_key_meta(conn, key, supports_pexpiretime).await?;
                        if !meta2.exists() || meta2.key_type != key_type {
                            *meta = meta2;
                            return Ok(None);
                        }
                        return Err(map_redis_error(e));
                    }
                    Err(e) => return Err(map_redis_error(e)),
                };
                let (next_cursor, page) = parse_kv_scan_page(raw, "ZSCAN")?;
                for (m, s_bytes) in page {
                    let new_s_budget = zset_score_bytes_budget(&s_bytes);
                    if let Some(&idx) = seen.get(&m) {
                        let old_s_budget = zset_score_bytes_budget(&entries[idx].1);
                        budgeted_bytes = budgeted_bytes
                            .saturating_sub(old_s_budget)
                            .saturating_add(new_s_budget);
                        entries[idx].1 = s_bytes;
                    } else {
                        budgeted_bytes = budgeted_bytes
                            .saturating_add(ENTRY_OVERHEAD_BYTES)
                            .saturating_add(m.len())
                            .saturating_add(new_s_budget);
                        let idx = entries.len();
                        seen.insert(m.clone(), idx);
                        entries.push((m, s_bytes));
                    }
                    if entries.len() > MAX_CREATE_ITEMS || budgeted_bytes > MAX_EDITABLE_BYTES {
                        drop(entries);
                        drop(seen);
                        return Ok(Some(CollectionState::TooLargeEarly { key_type }));
                    }
                }
                cursor = next_cursor;
                if cursor == 0 {
                    break;
                }
            }
            if entries.is_empty() {
                *meta = read_key_meta(conn, key, supports_pexpiretime).await?;
                return Ok(None);
            }
            let binary = entries.iter().any(|(m, _)| std::str::from_utf8(m).is_err());
            let non_finite_score = entries.iter().any(|(_, s_bytes)| {
                std::str::from_utf8(s_bytes)
                    .ok()
                    .is_none_or(|s| parse_finite_zset_score(s).is_err())
            });
            let digest_hex = canonical_zset_digest_raw(&entries);
            Ok(Some(CollectionState::Loaded(LoadedCollection {
                raw: CollectionRaw::Zset(entries),
                digest_hex,
                too_large: false,
                binary,
                non_finite_score,
            })))
        }
        "list" => {
            let mut items: Vec<Vec<u8>> = Vec::new();
            let mut budgeted_bytes: usize = 0;
            let mut offset: isize = 0;
            loop {
                let end = offset + (batch_size as isize) - 1;
                let res: Result<Vec<Vec<u8>>, RedisError> = redis::cmd("LRANGE")
                    .arg(key)
                    .arg(offset)
                    .arg(end)
                    .query_async(conn)
                    .await;
                let batch = match res {
                    Ok(v) => v,
                    Err(e) if is_wrongtype_error(&e) => {
                        let meta2 = read_key_meta(conn, key, supports_pexpiretime).await?;
                        if !meta2.exists() || meta2.key_type != key_type {
                            *meta = meta2;
                            return Ok(None);
                        }
                        return Err(map_redis_error(e));
                    }
                    Err(e) => return Err(map_redis_error(e)),
                };
                let batch_len = batch.len();
                if batch_len == 0 {
                    break;
                }
                for item in batch {
                    budgeted_bytes = budgeted_bytes
                        .saturating_add(ENTRY_OVERHEAD_BYTES)
                        .saturating_add(item.len());
                    items.push(item);
                    if items.len() > MAX_CREATE_ITEMS || budgeted_bytes > MAX_EDITABLE_BYTES {
                        drop(items);
                        return Ok(Some(CollectionState::TooLargeEarly { key_type }));
                    }
                }
                if batch_len < batch_size {
                    break;
                }
                offset += batch_len as isize;
            }
            if items.is_empty() {
                *meta = read_key_meta(conn, key, supports_pexpiretime).await?;
                return Ok(None);
            }
            let binary = items.iter().any(|item| std::str::from_utf8(item).is_err());
            let digest_hex = canonical_list_digest_raw(&items);
            Ok(Some(CollectionState::Loaded(LoadedCollection {
                raw: CollectionRaw::List(items),
                digest_hex,
                too_large: false,
                binary,
                non_finite_score: false,
            })))
        }
        _ => Ok(None),
    }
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
    read_value: bool,
    #[cfg(test)] hooks: Option<&mut UpdateHooks>,
) -> Result<KeyState, RedisEditError> {
    let mut meta = read_key_meta(conn, key, version.supports_pexpiretime()).await?;
    let mut string_bytes = None;
    let mut collection = None;
    if read_value && meta.exists() && meta.key_type == "string" {
        let getrange_res: Result<Vec<u8>, RedisError> = redis::cmd("GETRANGE")
            .arg(key)
            .arg(0isize)
            .arg(MAX_EDITABLE_BYTES as isize)
            .query_async(conn)
            .await;
        match getrange_res {
            Ok(bytes) if bytes.is_empty() => {
                // Re-read metadata to distinguish a genuinely empty string from a
                // key that vanished or changed type between TYPE/PTTL and GETRANGE.
                let meta2 = read_key_meta(conn, key, version.supports_pexpiretime()).await?;
                meta = meta2;
                if meta.exists() && meta.key_type == "string" {
                    string_bytes = Some(bytes);
                }
            }
            Ok(bytes) => {
                string_bytes = Some(bytes);
            }
            Err(e) if is_wrongtype_error(&e) => {
                let meta2 = read_key_meta(conn, key, version.supports_pexpiretime()).await?;
                if !meta2.exists() || meta2.key_type != "string" {
                    meta = meta2;
                } else {
                    return Err(map_redis_error(e));
                }
            }
            Err(e) => return Err(map_redis_error(e)),
        }
    } else if read_value && meta.exists() && is_collection_type(&meta.key_type) {
        collection = read_collection_state(
            conn,
            &mut meta,
            key,
            version.supports_pexpiretime(),
            #[cfg(test)]
            hooks,
        )
        .await?;
    }
    let ttl_mode = TtlTokenMode::from_version(version, meta.ttl_ms, meta.expire_at_ms);
    let value_input = match (&string_bytes, &collection) {
        (Some(bytes), _) => ValueTokenInput::StringBytes {
            bytes,
            too_large: bytes.len() > MAX_EDITABLE_BYTES,
        },
        (None, Some(col)) => col.token_input(),
        (None, None) => ValueTokenInput::None,
    };
    let token = compute_token(db, key_id, &meta.key_type, value_input, ttl_mode);
    Ok(KeyState { meta, string_bytes, collection, token })
}

async fn unwatch_best_effort(conn: &mut MultiplexedConnection) {
    let _: Result<(), RedisError> = redis::cmd("UNWATCH").query_async(conn).await;
}

async fn discard_best_effort(conn: &mut MultiplexedConnection) {
    let _: Result<(), RedisError> = redis::cmd("DISCARD").query_async(conn).await;
}

async fn begin_multi(conn: &mut MultiplexedConnection) -> Result<(), RedisEditError> {
    let reply = match redis::cmd("MULTI").query_async::<RValue>(conn).await {
        Ok(v) => v,
        Err(e) => {
            unwatch_best_effort(conn).await;
            return Err(map_redis_error(e));
        }
    };
    match reply {
        RValue::Okay => Ok(()),
        RValue::SimpleString(s) if s.eq_ignore_ascii_case("OK") => Ok(()),
        other => {
            unwatch_best_effort(conn).await;
            Err(RedisEditError::other(format!(
                "unexpected MULTI response: {other:?}"
            )))
        }
    }
}

async fn queue_tx_cmd(conn: &mut MultiplexedConnection, cmd: &redis::Cmd) -> Result<(), RedisEditError> {
    let reply = match cmd.query_async::<RValue>(conn).await {
        Ok(v) => v,
        Err(e) => {
            discard_best_effort(conn).await;
            return Err(map_redis_error(e));
        }
    };
    match reply {
        RValue::SimpleString(s) if s.eq_ignore_ascii_case("QUEUED") => Ok(()),
        other => {
            discard_best_effort(conn).await;
            Err(RedisEditError::other(format!(
                "unexpected QUEUED response: {other:?}"
            )))
        }
    }
}

fn parse_raw_exec_reply(raw: RValue) -> Result<Option<Vec<RValue>>, RedisEditError> {
    match raw {
        RValue::Nil => Ok(None),
        RValue::Array(items) => Ok(Some(items)),
        RValue::ServerError(err) => Err(map_redis_error(RedisError::from(err))),
        other => Err(RedisEditError::other(format!(
            "unexpected EXEC response: {other:?}"
        ))),
    }
}

/// Sends `EXEC` without `Value::extract_error()` so per-element `ServerError`s
/// inside `Value::Array` are preserved for command-specific handling (B3 P2-1),
/// while top-level `EXEC` errors (e.g. `EXECABORT`, `NOPERM`, `READONLY`) still
/// map via `map_redis_error`.
async fn exec_raw(conn: &mut MultiplexedConnection) -> Result<Option<Vec<RValue>>, RedisEditError> {
    let exec_cmd = redis::cmd("EXEC");
    let raw = conn
        .send_packed_command(&exec_cmd)
        .await
        .map_err(map_redis_error)?;
    parse_raw_exec_reply(raw)
}

fn redis_reply_to_type_string(value: Option<RValue>) -> Result<String, RedisEditError> {
    match value {
        Some(RValue::SimpleString(s)) => Ok(s),
        Some(RValue::BulkString(b)) => String::from_utf8(b)
            .map_err(|e| RedisEditError::other(format!("invalid UTF-8 TYPE response: {e}"))),
        Some(RValue::ServerError(err)) => Err(map_redis_error(RedisError::from(err))),
        other => Err(RedisEditError::other(format!(
            "unexpected TYPE response: {other:?}"
        ))),
    }
}

fn format_server_error_detail(err: &redis::ServerError) -> String {
    match err.details() {
        Some(d) => format!("{} {d}", err.code()),
        None => err.code().to_string(),
    }
}

/// Checks raw `EXEC` reply items for any per-element `ServerError` (partial write
/// during transaction, e.g. mid-window ACL revocation) and returns an explicit
/// operator-facing error including the server error detail.
fn check_no_partial_exec_error(items: &[RValue]) -> Result<(), RedisEditError> {
    for item in items {
        if let RValue::ServerError(err) = item {
            return Err(RedisEditError::other(format!(
                "Partial write occurred during transaction; the key value may be incomplete—please reload: {}",
                format_server_error_detail(err)
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) struct UpdateHookBarrier {
    pub(crate) reached: tokio::sync::oneshot::Sender<()>,
    pub(crate) proceed: tokio::sync::oneshot::Receiver<()>,
}

#[cfg(test)]
#[derive(Default)]
pub(crate) struct UpdateHooks {
    pub(crate) after_cardinality: Option<UpdateHookBarrier>,
    pub(crate) after_watch: Option<UpdateHookBarrier>,
    pub(crate) before_expiry_recheck: Option<UpdateHookBarrier>,
    pub(crate) before_exec: Option<UpdateHookBarrier>,
    pub(crate) after_exec: Option<UpdateHookBarrier>,
    pub(crate) version_override: Option<CachedRedisVersion>,
}

pub(crate) async fn snapshot(
    redis_conn: &RedisConn,
    db: u32,
    key_id: &str,
) -> Result<EditSnapshot, RedisEditError> {
    snapshot_inner(
        redis_conn,
        db,
        key_id,
        #[cfg(test)]
        None,
    )
    .await
}

#[cfg(test)]
pub(crate) async fn snapshot_with_hooks(
    redis_conn: &RedisConn,
    db: u32,
    key_id: &str,
    hooks: UpdateHooks,
) -> Result<EditSnapshot, RedisEditError> {
    snapshot_inner(redis_conn, db, key_id, Some(hooks)).await
}

async fn snapshot_inner(
    redis_conn: &RedisConn,
    db: u32,
    key_id: &str,
    #[cfg(test)] mut hooks: Option<UpdateHooks>,
) -> Result<EditSnapshot, RedisEditError> {
    let key = decode_key_id(key_id)?;
    let mut conn = redis_conn
        .open_dedicated()
        .await
        .map_err(map_anyhow_error)?;
    select_db(&mut conn, db).await?;
    let fetched_version = ensure_server_version(redis_conn, &mut conn).await?;
    #[cfg(test)]
    let version = hooks
        .as_ref()
        .and_then(|h| h.version_override.clone())
        .unwrap_or(fetched_version);
    #[cfg(not(test))]
    let version = fetched_version;

    if !version.is_supported() {
        let state = read_key_state(
            &mut conn,
            db,
            key_id,
            &key,
            &version,
            false,
            #[cfg(test)]
            None,
        )
        .await?;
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

    let state = read_key_state(
        &mut conn,
        db,
        key_id,
        &key,
        &version,
        true,
        #[cfg(test)]
        hooks.as_mut(),
    )
    .await?;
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
    } else if let Some(col_state) = &state.collection {
        match col_state {
            CollectionState::TooLargeCardinality { .. } | CollectionState::TooLargeEarly { .. } => {
                (false, Some(EditBlockedReason::TooLarge), None)
            }
            CollectionState::Loaded(loaded) => collection_to_edit_value(loaded)?,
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

fn parse_create_string_reply(reply: RValue) -> Result<(), RedisEditError> {
    match reply {
        RValue::Okay => Ok(()),
        RValue::SimpleString(s) if s == "OK" => Ok(()),
        RValue::Nil => Err(RedisEditError::already_exists("key already exists")),
        other => Err(RedisEditError::other(format!(
            "unexpected SET response: {other:?}"
        ))),
    }
}

fn validate_create_exec_reply(
    items: Vec<RValue>,
    expected_count: i64,
    has_ttl: bool,
) -> Result<(), RedisEditError> {
    let expected_len = if has_ttl { 2 } else { 1 };
    if items.len() != expected_len {
        return Err(RedisEditError::other(format!(
            "unexpected EXEC response length: expected {expected_len}, got {}",
            items.len()
        )));
    }
    let mut iter = items.into_iter();
    match iter.next() {
        Some(RValue::Int(n)) if n == expected_count => {}
        Some(RValue::ServerError(server_err)) => {
            return Err(map_redis_error(RedisError::from(server_err)));
        }
        other => {
            return Err(RedisEditError::other(format!(
                "unexpected create command response: expected {expected_count}, got {other:?}"
            )));
        }
    }
    if has_ttl {
        match iter.next() {
            Some(RValue::Int(1)) => {}
            Some(RValue::ServerError(server_err)) => {
                let detail = match server_err.details() {
                    Some(d) => format!("{} {d}", server_err.code()),
                    None => server_err.code().to_string(),
                };
                return Err(RedisEditError::other(format!(
                    "Key was created, but setting expiration failed: {detail}"
                )));
            }
            other => {
                return Err(RedisEditError::other(format!(
                    "Key was created, but setting expiration failed: unexpected PEXPIRE response: expected 1, got {other:?}"
                )));
            }
        }
    }
    Ok(())
}

pub(crate) async fn create_key(
    redis_conn: &RedisConn,
    nonces: &NonceStore,
    sid: &str,
    req: RedisCreateKeyRequest,
) -> Result<RedisCreateKeyResult, RedisEditError> {
    create_key_inner(
        redis_conn,
        nonces,
        sid,
        req,
        #[cfg(test)]
        None,
    )
    .await
}

#[cfg(test)]
pub(crate) async fn create_key_with_hooks(
    redis_conn: &RedisConn,
    nonces: &NonceStore,
    sid: &str,
    req: RedisCreateKeyRequest,
    hooks: UpdateHooks,
) -> Result<RedisCreateKeyResult, RedisEditError> {
    create_key_inner(redis_conn, nonces, sid, req, Some(hooks)).await
}

async fn create_key_inner(
    redis_conn: &RedisConn,
    nonces: &NonceStore,
    sid: &str,
    req: RedisCreateKeyRequest,
    #[cfg(test)] mut hooks: Option<UpdateHooks>,
) -> Result<RedisCreateKeyResult, RedisEditError> {
    // 1. Validate key, ttlMs, and value bounds before consuming nonce or touching Redis.
    let ValidatedCreateKey { key_bytes, key_id } = validate_create_request(&req)?;

    // 2. Active session DB must match requested DB before consuming nonce or writing.
    let active_db = redis_conn.db().await;
    if active_db < 0 || active_db != i64::from(req.db) {
        return Err(RedisEditError::db_mismatch(format!(
            "active session db {active_db} does not match requested db {}",
            req.db
        )));
    }

    // 3. Ensure server version is cached and >= 6.0.9. Reuse dedicated connection if opened.
    let (version, mut conn) = if let Some(cached) = redis_conn.cached_edit_version().await {
        (cached, None)
    } else {
        let mut dedicated = redis_conn
            .open_dedicated()
            .await
            .map_err(map_anyhow_error)?;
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
        &key_id,
        RedisWriteOpKind::CreateKey,
    )?;

    // 5. Fresh dedicated connection + explicit SELECT db.
    let mut conn = match conn.take() {
        Some(existing) => existing,
        None => {
            let mut dedicated = redis_conn
                .open_dedicated()
                .await
                .map_err(map_anyhow_error)?;
            select_db(&mut dedicated, req.db).await?;
            dedicated
        }
    };

    let key_raw = key_bytes;
    let key_bytes = key_raw.as_slice();
    let key_type = req.value.key_type().to_string();

    // 6. Atomic NX creation with optional initial TTL (zero retries, zero cluster routing).
    match &req.value {
        RedisCreateValue::String { text } => {
            let mut set_cmd = redis::cmd("SET");
            set_cmd.arg(key_bytes).arg(text.as_bytes());
            if let Some(ms) = req.ttl_ms {
                set_cmd.arg("PX").arg(ms);
            }
            set_cmd.arg("NX");
            let reply: RValue = set_cmd
                .query_async(&mut conn)
                .await
                .map_err(map_redis_error)?;
            parse_create_string_reply(reply)?;
        }
        collection => {
            let _: () = redis::cmd("WATCH")
                .arg(key_bytes)
                .query_async(&mut conn)
                .await
                .map_err(map_redis_error)?;

            let exists: i64 = match redis::cmd("EXISTS")
                .arg(key_bytes)
                .query_async(&mut conn)
                .await
            {
                Ok(n) => n,
                Err(e) => {
                    unwatch_best_effort(&mut conn).await;
                    return Err(map_redis_error(e));
                }
            };
            if exists != 0 {
                unwatch_best_effort(&mut conn).await;
                return Err(RedisEditError::already_exists("key already exists"));
            }

            #[cfg(test)]
            if let Some(barrier) = hooks.as_mut().and_then(|h| h.after_watch.take()) {
                let _ = barrier.reached.send(());
                let _ = barrier.proceed.await;
            }

            let (write_cmd, expected_count) = match collection {
                RedisCreateValue::Hash { entries } => {
                    let mut cmd = redis::cmd("HSET");
                    cmd.arg(key_bytes);
                    for entry in entries {
                        cmd.arg(entry.field.as_bytes()).arg(entry.value.as_bytes());
                    }
                    (cmd, entries.len() as i64)
                }
                RedisCreateValue::Set { members } => {
                    let mut cmd = redis::cmd("SADD");
                    cmd.arg(key_bytes);
                    for member in members {
                        cmd.arg(member.as_bytes());
                    }
                    (cmd, members.len() as i64)
                }
                RedisCreateValue::Zset { entries } => {
                    let mut cmd = redis::cmd("ZADD");
                    cmd.arg(key_bytes);
                    for entry in entries {
                        let (norm_score, _) = parse_finite_zset_score(&entry.score)?;
                        cmd.arg(norm_score.as_bytes()).arg(entry.member.as_bytes());
                    }
                    (cmd, entries.len() as i64)
                }
                RedisCreateValue::List { items } => {
                    let mut cmd = redis::cmd("RPUSH");
                    cmd.arg(key_bytes);
                    for item in items {
                        cmd.arg(item.as_bytes());
                    }
                    (cmd, items.len() as i64)
                }
                RedisCreateValue::String { .. } => unreachable!("handled above"),
            };

            let mut tx_cmds = Vec::with_capacity(if req.ttl_ms.is_some() { 2 } else { 1 });
            tx_cmds.push(write_cmd);
            if let Some(ms) = req.ttl_ms {
                let mut pexpire_cmd = redis::cmd("PEXPIRE");
                pexpire_cmd.arg(key_bytes).arg(ms);
                tx_cmds.push(pexpire_cmd);
            }

            begin_multi(&mut conn).await?;
            for cmd in &tx_cmds {
                queue_tx_cmd(&mut conn, cmd).await?;
            }

            #[cfg(test)]
            if let Some(barrier) = hooks.as_mut().and_then(|h| h.before_exec.take()) {
                let _ = barrier.reached.send(());
                let _ = barrier.proceed.await;
            }

            let exec_result = exec_raw(&mut conn).await?;

            #[cfg(test)]
            if let Some(barrier) = hooks.as_mut().and_then(|h| h.after_exec.take()) {
                let _ = barrier.reached.send(());
                let _ = barrier.proceed.await;
            }

            match exec_result {
                None => {
                    return Err(RedisEditError::already_exists(
                        "key already exists (created concurrently)",
                    ));
                }
                Some(items) => {
                    validate_create_exec_reply(items, expected_count, req.ttl_ms.is_some())?;
                }
            }
        }
    }

    Ok(RedisCreateKeyResult {
        db: req.db,
        key_id,
        key: String::from_utf8_lossy(key_bytes).into_owned(),
        key_type,
    })
}

pub(crate) async fn update(
    redis_conn: &RedisConn,
    nonces: &NonceStore,
    sid: &str,
    req: RedisUpdateRequest,
) -> Result<RedisUpdateResponse, RedisEditError> {
    update_inner(
        redis_conn,
        nonces,
        sid,
        req,
        #[cfg(test)]
        None,
    )
    .await
}

#[cfg(test)]
pub(crate) async fn update_with_hooks(
    redis_conn: &RedisConn,
    nonces: &NonceStore,
    sid: &str,
    req: RedisUpdateRequest,
    hooks: UpdateHooks,
) -> Result<RedisUpdateResponse, RedisEditError> {
    update_inner(redis_conn, nonces, sid, req, Some(hooks)).await
}

async fn update_inner(
    redis_conn: &RedisConn,
    nonces: &NonceStore,
    sid: &str,
    req: RedisUpdateRequest,
    #[cfg(test)] mut hooks: Option<UpdateHooks>,
) -> Result<RedisUpdateResponse, RedisEditError> {
    // 1 & 2. Validate op, bounds, base64 keyId, and token db before touching Redis or nonces.
    let key = validate_update_request(&req)?;

    let expected_collection_type = match &req.op {
        RedisWriteOp::HashSet { .. } => Some("hash"),
        RedisWriteOp::SetAdd { .. } => Some("set"),
        RedisWriteOp::ZsetAdd { .. } => Some("zset"),
        RedisWriteOp::ListSet { .. } => Some("list"),
        _ => None,
    };

    // P2-3: Preserve B1 string/TTL active_db contract; enforce active session DB match
    // strictly for B4 collection updates before touching Redis or nonces.
    if expected_collection_type.is_some() {
        let active_db = redis_conn.db().await;
        if active_db < 0 || active_db != i64::from(req.db) {
            return Err(RedisEditError::db_mismatch(format!(
                "active session db {active_db} does not match requested db {}",
                req.db
            )));
        }
    }

    // 3. Peek production nonce BEFORE opening Redis so missing/wrong nonces fail fast
    // with zero Redis traffic, while deferring consumption until all WATCH checks pass.
    check_production_confirmation_peek(
        redis_conn.is_production(),
        nonces,
        req.confirm_nonce.as_deref(),
        sid,
        req.db,
        &req.key_id,
        req.op.kind(),
    )?;

    // 4. Ensure server version is cached and >= 6.0.9. Reuse the dedicated connection if opened.
    let (fetched_version, mut conn) = if let Some(cached) = redis_conn.cached_edit_version().await {
        (cached, None)
    } else {
        let mut dedicated = redis_conn
            .open_dedicated()
            .await
            .map_err(map_anyhow_error)?;
        select_db(&mut dedicated, req.db).await?;
        let fetched = ensure_server_version(redis_conn, &mut dedicated).await?;
        (fetched, Some(dedicated))
    };

    #[cfg(test)]
    let version = hooks
        .as_ref()
        .and_then(|h| h.version_override.clone())
        .unwrap_or(fetched_version);
    #[cfg(not(test))]
    let version = fetched_version;

    if !version.is_supported() {
        return Err(RedisEditError::server_too_old(format!(
            "Redis {} is older than required 6.0.9 for safe editing",
            version.raw
        )));
    }

    // 5 & 6. Fresh dedicated connection, SELECT db, WATCH key.
    let mut conn = match conn.take() {
        Some(existing) => existing,
        None => {
            let mut dedicated = redis_conn
                .open_dedicated()
                .await
                .map_err(map_anyhow_error)?;
            select_db(&mut dedicated, req.db).await?;
            dedicated
        }
    };

    let _: () = redis::cmd("WATCH")
        .arg(&key)
        .query_async(&mut conn)
        .await
        .map_err(map_redis_error)?;

    // 7. Re-read metadata & bounded value under WATCH.
    let state = match read_key_state(
        &mut conn,
        req.db,
        &req.key_id,
        &key,
        &version,
        true,
        #[cfg(test)]
        hooks.as_mut(),
    )
    .await
    {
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

    // Reject oversized (> 1 MiB) strings and oversized collections (> 10_000 items or > 1 MiB)
    // for ALL write ops (including ttl_set/ttl_persist), matching B1 P1-4.
    if is_oversized_string(&state.meta.key_type, state.string_bytes.as_deref()) {
        unwatch_best_effort(&mut conn).await;
        return Err(RedisEditError::too_large(format!(
            "current string value exceeds {} bytes limit",
            MAX_EDITABLE_BYTES
        )));
    }
    if state.collection.as_ref().is_some_and(CollectionState::is_too_large) {
        unwatch_best_effort(&mut conn).await;
        return Err(RedisEditError::too_large(format!(
            "current {} value exceeds supported limits ({MAX_CREATE_ITEMS} items / {MAX_EDITABLE_BYTES} bytes)",
            state.meta.key_type
        )));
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
        if matches!(classify_string_bytes(bytes), StringClassification::Binary) {
            unwatch_best_effort(&mut conn).await;
            return Err(RedisEditError::binary(
                "current string value is binary (invalid UTF-8)",
            ));
        }
    }

    if let Some(expected_type) = expected_collection_type {
        // P1-1: On Redis versions lacking `isWatchedKeyExpired` in EXEC (redis/redis#9194:
        // 6.0.9..=6.0.14, 6.2.0..=6.2.4), refuse collection edits when TTL < 2s to avoid
        // resurrecting an expired key as permanent.
        if !version.supports_exec_expired_watch_abort()
            && state.meta.ttl_ms >= 0
            && state.meta.ttl_ms < COLLECTION_EXPIRY_SAFETY_MARGIN_MS
        {
            unwatch_best_effort(&mut conn).await;
            return Err(RedisEditError::invalid_input(
                "Key is about to expire and cannot be edited safely on this Redis version",
            ));
        }
        if state.meta.key_type != expected_type {
            unwatch_best_effort(&mut conn).await;
            return Err(RedisEditError::unsupported(format!(
                "{:?} cannot update key of type {}",
                req.op.kind(),
                state.meta.key_type
            )));
        }
        match state.collection.as_ref() {
            Some(CollectionState::Loaded(loaded)) => {
                if loaded.non_finite_score {
                    unwatch_best_effort(&mut conn).await;
                    return Err(RedisEditError::unsupported(
                        "sorted set contains non-finite score and cannot be edited safely",
                    ));
                }
                if loaded.binary {
                    unwatch_best_effort(&mut conn).await;
                    return Err(RedisEditError::binary(format!(
                        "current {expected_type} value contains binary (invalid UTF-8) data"
                    )));
                }
            }
            Some(CollectionState::TooLargeCardinality { .. } | CollectionState::TooLargeEarly { .. }) => {
                unwatch_best_effort(&mut conn).await;
                return Err(RedisEditError::too_large(format!(
                    "current {expected_type} value exceeds {MAX_CREATE_ITEMS} items / {MAX_EDITABLE_BYTES} bytes limit"
                )));
            }
            None => {
                unwatch_best_effort(&mut conn).await;
                return Err(RedisEditError::not_found("key no longer exists"));
            }
        }
    }

    #[cfg(test)]
    if let Some(barrier) = hooks.as_mut().and_then(|h| h.after_watch.take()) {
        let _ = barrier.reached.send(());
        let _ = barrier.proceed.await;
    }

    // P1-1: On Redis versions lacking `isWatchedKeyExpired` in EXEC (redis/redis#9194:
    // 6.0.9..=6.0.14, 6.2.0..=6.2.4, and conservatively 6.3+), re-check a fresh PTTL
    // strictly AFTER collection scanning completes and BEFORE consuming the production
    // nonce or starting MULTI.
    if expected_collection_type.is_some() && !version.supports_exec_expired_watch_abort() {
        #[cfg(test)]
        if let Some(barrier) = hooks.as_mut().and_then(|h| h.before_expiry_recheck.take()) {
            let _ = barrier.reached.send(());
            let _ = barrier.proceed.await;
        }
        let fresh_pttl: i64 = match redis::cmd("PTTL").arg(&key).query_async(&mut conn).await {
            Ok(v) => v,
            Err(e) => {
                unwatch_best_effort(&mut conn).await;
                return Err(map_redis_error(e));
            }
        };
        if fresh_pttl == -2 {
            unwatch_best_effort(&mut conn).await;
            return Err(RedisEditError::not_found("key no longer exists"));
        }
        if (0..COLLECTION_EXPIRY_SAFETY_MARGIN_MS).contains(&fresh_pttl) {
            unwatch_best_effort(&mut conn).await;
            return Err(RedisEditError::invalid_input(
                "Key is about to expire and cannot be edited safely on this Redis version",
            ));
        }
    }

    // P2-3: Atomically consume production nonce ONLY after WATCH + all pre-flight checks
    // succeed and right before MULTI (so conflict/too_large/binary/expiry never burn it).
    if let Err(e) = check_production_confirmation(
        redis_conn.is_production(),
        nonces,
        req.confirm_nonce.as_deref(),
        sid,
        req.db,
        &req.key_id,
        req.op.kind(),
    ) {
        unwatch_best_effort(&mut conn).await;
        return Err(e);
    }

    // 8. Step-by-step MULTI -> queued commands (each verified QUEUED) -> raw EXEC.
    // Never uses Pipeline::atomic() so a rejected MULTI (e.g. ACL -multi) can never
    // send a write command outside a transaction or trigger redis-rs pipeline panics.
    let pre_ttl_mode = TtlTokenMode::from_version(&version, state.meta.ttl_ms, state.meta.expire_at_ms);
    let pre_value_input = match (&state.string_bytes, &state.collection) {
        (Some(bytes), _) => ValueTokenInput::StringBytes {
            bytes,
            too_large: bytes.len() > MAX_EDITABLE_BYTES,
        },
        (None, Some(col)) => col.token_input(),
        (None, None) => ValueTokenInput::None,
    };

    let (tx_cmds, collection_plan): (Vec<redis::Cmd>, Option<CollectionExecPlan>) = match &req.op {
        RedisWriteOp::StringSet { text } => {
            let mut set_cmd = redis::cmd("SET");
            set_cmd.arg(&key).arg(text.as_bytes()).arg("XX").arg("KEEPTTL");
            (vec![set_cmd], None)
        }
        RedisWriteOp::TtlSet { ttl_ms } => {
            let mut cmds = Vec::with_capacity(2);
            let mut pexpire_cmd = redis::cmd("PEXPIRE");
            pexpire_cmd.arg(&key).arg(*ttl_ms);
            cmds.push(pexpire_cmd);
            if version.supports_pexpiretime() {
                let mut pexpiretime_cmd = redis::cmd("PEXPIRETIME");
                pexpiretime_cmd.arg(&key);
                cmds.push(pexpiretime_cmd);
            } else {
                let mut pttl_cmd = redis::cmd("PTTL");
                pttl_cmd.arg(&key);
                cmds.push(pttl_cmd);
            }
            (cmds, None)
        }
        RedisWriteOp::TtlPersist => {
            let mut persist_cmd = redis::cmd("PERSIST");
            persist_cmd.arg(&key);
            let mut type_cmd = redis::cmd("TYPE");
            type_cmd.arg(&key);
            (vec![persist_cmd, type_cmd], None)
        }
        RedisWriteOp::HashSet { .. }
        | RedisWriteOp::SetAdd { .. }
        | RedisWriteOp::ZsetAdd { .. }
        | RedisWriteOp::ListSet { .. } => {
            let Some(CollectionState::Loaded(loaded)) = state.collection.as_ref() else {
                unreachable!("collection presence verified above");
            };
            let (cmds, plan) = build_collection_tx_cmds(&key, &loaded.raw, &req.op);
            (cmds, Some(plan))
        }
        _ => unreachable!("unsupported ops rejected in validate_update_request"),
    };

    begin_multi(&mut conn).await?;
    for cmd in &tx_cmds {
        queue_tx_cmd(&mut conn, cmd).await?;
    }

    #[cfg(test)]
    if let Some(barrier) = hooks.as_mut().and_then(|h| h.before_exec.take()) {
        let _ = barrier.reached.send(());
        let _ = barrier.proceed.await;
    }

    let exec_result = exec_raw(&mut conn).await?;

    #[cfg(test)]
    if let Some(barrier) = hooks.as_mut().and_then(|h| h.after_exec.take()) {
        let _ = barrier.reached.send(());
        let _ = barrier.proceed.await;
    }

    // 9. Derive post-write token strictly from WATCH-protected pre-state and atomic
    // EXEC replies (zero post-EXEC reads on commit).
    let next_token = match exec_result {
        // WATCH conflict: EXEC returned RESP Null Array, which redis-rs maps to Value::Nil.
        None => {
            let meta = read_key_meta(&mut conn, &key, version.supports_pexpiretime()).await?;
            if !meta.exists() {
                return Err(RedisEditError::not_found("key no longer exists"));
            }
            return Err(RedisEditError::conflict(
                "key was modified concurrently",
                Some(meta.to_remote_summary()),
            ));
        }
        Some(items) => match collection_plan {
            Some(plan) => derive_collection_exec_next_token(
                &req.op,
                plan,
                req.db,
                &req.key_id,
                pre_ttl_mode,
                items,
            )?,
            None => derive_exec_next_token(
                &req.op,
                req.db,
                &req.key_id,
                &state.meta.key_type,
                pre_value_input,
                pre_ttl_mode,
                version.supports_pexpiretime(),
                items,
            )?,
        },
    };

    Ok(RedisUpdateResponse { token: next_token })
}

fn check_int_reply(reply: Option<RValue>, expected: i64, cmd_name: &str) -> Result<(), RedisEditError> {
    match reply {
        Some(RValue::Int(n)) if n == expected => Ok(()),
        Some(RValue::ServerError(err)) => Err(map_redis_error(RedisError::from(err))),
        other => Err(RedisEditError::other(format!(
            "unexpected {cmd_name} response: expected {expected}, got {other:?}"
        ))),
    }
}

fn check_ok_reply(reply: Option<RValue>, cmd_name: &str) -> Result<(), RedisEditError> {
    match reply {
        Some(RValue::Okay) => Ok(()),
        Some(RValue::SimpleString(s)) if s == "OK" => Ok(()),
        Some(RValue::ServerError(err)) => Err(map_redis_error(RedisError::from(err))),
        other => Err(RedisEditError::other(format!(
            "unexpected {cmd_name} response: expected OK, got {other:?}"
        ))),
    }
}

fn derive_collection_exec_next_token(
    op: &RedisWriteOp,
    plan: CollectionExecPlan,
    db: u32,
    key_id: &str,
    pre_ttl_mode: TtlTokenMode,
    items: Vec<RValue>,
) -> Result<String, RedisEditError> {
    let expected_len = match plan {
        CollectionExecPlan::NoopVerifyType(_) => 1,
        CollectionExecPlan::Hash { hset_added, hdel_removed } => {
            usize::from(hset_added.is_some()) + usize::from(hdel_removed.is_some())
        }
        CollectionExecPlan::Set { sadd_added, srem_removed } => {
            usize::from(sadd_added.is_some()) + usize::from(srem_removed.is_some())
        }
        CollectionExecPlan::Zset { zadd_added, zrem_removed } => {
            usize::from(zadd_added.is_some()) + usize::from(zrem_removed.is_some())
        }
        CollectionExecPlan::ListReplace { .. } => 2,
    };
    if items.len() != expected_len {
        check_no_partial_exec_error(&items)?;
        return Err(RedisEditError::other(format!(
            "unexpected EXEC response length: expected {expected_len}, got {}",
            items.len()
        )));
    }
    check_no_partial_exec_error(&items)?;
    let mut iter = items.into_iter();
    match plan {
        CollectionExecPlan::NoopVerifyType(expected_type) => {
            let kind = redis_reply_to_type_string(iter.next())?;
            if kind == "none" {
                return Err(RedisEditError::not_found("key no longer exists"));
            }
            if kind != expected_type {
                return Err(RedisEditError::other(format!(
                    "unexpected key type during no-op verification: expected {expected_type}, got {kind}"
                )));
            }
        }
        CollectionExecPlan::Hash { hset_added, hdel_removed } => {
            if let Some(expected) = hset_added {
                check_int_reply(iter.next(), expected, "HSET")?;
            }
            if let Some(expected) = hdel_removed {
                check_int_reply(iter.next(), expected, "HDEL")?;
            }
        }
        CollectionExecPlan::Set { sadd_added, srem_removed } => {
            if let Some(expected) = sadd_added {
                check_int_reply(iter.next(), expected, "SADD")?;
            }
            if let Some(expected) = srem_removed {
                check_int_reply(iter.next(), expected, "SREM")?;
            }
        }
        CollectionExecPlan::Zset { zadd_added, zrem_removed } => {
            if let Some(expected) = zadd_added {
                check_int_reply(iter.next(), expected, "ZADD")?;
            }
            if let Some(expected) = zrem_removed {
                check_int_reply(iter.next(), expected, "ZREM")?;
            }
        }
        CollectionExecPlan::ListReplace { total_after_push } => {
            check_int_reply(iter.next(), total_after_push, "RPUSH")?;
            check_ok_reply(iter.next(), "LTRIM")?;
        }
    }
    let (key_type, digest_hex) = match op {
        RedisWriteOp::HashSet { entries } => ("hash", canonical_hash_digest_entries(entries)),
        RedisWriteOp::SetAdd { members } => ("set", canonical_set_digest_strings(members)),
        RedisWriteOp::ZsetAdd { entries } => ("zset", canonical_zset_digest_entries(entries)),
        RedisWriteOp::ListSet { items } => ("list", canonical_list_digest_strings(items)),
        _ => unreachable!("collection op expected"),
    };
    Ok(compute_token(
        db,
        key_id,
        key_type,
        ValueTokenInput::CollectionHash {
            key_type,
            digest_hex: &digest_hex,
        },
        pre_ttl_mode,
    ))
}

fn derive_exec_next_token(
    op: &RedisWriteOp,
    db: u32,
    key_id: &str,
    key_type: &str,
    pre_value_input: ValueTokenInput<'_>,
    pre_ttl_mode: TtlTokenMode,
    supports_pexpiretime: bool,
    items: Vec<RValue>,
) -> Result<String, RedisEditError> {
    check_no_partial_exec_error(&items)?;
    let expected_len = match op {
        RedisWriteOp::StringSet { .. } => 1,
        RedisWriteOp::TtlSet { .. } | RedisWriteOp::TtlPersist => 2,
        _ => unreachable!("unsupported ops rejected in validate_update_request"),
    };
    if items.len() != expected_len {
        return Err(RedisEditError::other(format!(
            "unexpected EXEC response length: expected {expected_len}, got {}",
            items.len()
        )));
    }

    let mut iter = items.into_iter();
    match op {
        RedisWriteOp::StringSet { text } => match iter.next() {
            Some(RValue::Nil) => Err(RedisEditError::not_found("key no longer exists")),
            Some(RValue::Okay) => Ok(compute_token(
                db,
                key_id,
                "string",
                ValueTokenInput::StringBytes {
                    bytes: text.as_bytes(),
                    too_large: false,
                },
                pre_ttl_mode,
            )),
            Some(RValue::SimpleString(s)) if s == "OK" => Ok(compute_token(
                db,
                key_id,
                "string",
                ValueTokenInput::StringBytes {
                    bytes: text.as_bytes(),
                    too_large: false,
                },
                pre_ttl_mode,
            )),
            Some(RValue::ServerError(err)) => Err(map_redis_error(RedisError::from(err))),
            other => Err(RedisEditError::other(format!(
                "unexpected SET response: {other:?}"
            ))),
        },
        RedisWriteOp::TtlSet { .. } => {
            let pexpire_res = iter.next();
            let follow_res = iter.next();
            match pexpire_res {
                Some(RValue::Int(0)) => Err(RedisEditError::not_found("key no longer exists")),
                Some(RValue::ServerError(err)) => Err(map_redis_error(RedisError::from(err))),
                Some(RValue::Int(1)) => {
                    let new_ttl_mode = if supports_pexpiretime {
                        match follow_res {
                            Some(RValue::Int(-2)) => {
                                return Err(RedisEditError::not_found("key no longer exists"));
                            }
                            Some(RValue::Int(new_expire_at_ms)) if new_expire_at_ms >= -1 => {
                                TtlTokenMode::ExpireAtMs(new_expire_at_ms)
                            }
                            Some(RValue::ServerError(err)) => {
                                return Err(map_redis_error(RedisError::from(err)));
                            }
                            other => {
                                return Err(RedisEditError::other(format!(
                                    "unexpected PEXPIRETIME response: {other:?}"
                                )));
                            }
                        }
                    } else {
                        match follow_res {
                            Some(RValue::Int(-2)) => {
                                return Err(RedisEditError::not_found("key no longer exists"));
                            }
                            Some(RValue::Int(pttl_ms)) if pttl_ms >= -1 => {
                                TtlTokenMode::HasTtl(pttl_ms)
                            }
                            Some(RValue::ServerError(err)) => {
                                return Err(map_redis_error(RedisError::from(err)));
                            }
                            other => {
                                return Err(RedisEditError::other(format!(
                                    "unexpected PTTL response: {other:?}"
                                )));
                            }
                        }
                    };
                    Ok(compute_token(
                        db,
                        key_id,
                        key_type,
                        pre_value_input,
                        new_ttl_mode,
                    ))
                }
                other => Err(RedisEditError::other(format!(
                    "unexpected PEXPIRE response: {other:?}"
                ))),
            }
        }
        RedisWriteOp::TtlPersist => {
            let persist_res = iter.next();
            let type_res = iter.next();
            match persist_res {
                Some(RValue::Int(1)) | Some(RValue::Int(0)) => {
                    let kind = redis_reply_to_type_string(type_res)?;
                    if kind == "none" {
                        return Err(RedisEditError::not_found("key no longer exists"));
                    }
                }
                Some(RValue::ServerError(err)) => {
                    return Err(map_redis_error(RedisError::from(err)));
                }
                other => {
                    return Err(RedisEditError::other(format!(
                        "unexpected PERSIST response: {other:?}"
                    )));
                }
            }
            let new_ttl_mode = if supports_pexpiretime {
                TtlTokenMode::ExpireAtMs(-1)
            } else {
                TtlTokenMode::HasTtl(-1)
            };
            Ok(compute_token(
                db,
                key_id,
                key_type,
                pre_value_input,
                new_ttl_mode,
            ))
        }
        _ => unreachable!("unsupported ops rejected in validate_update_request"),
    }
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

        // Reserved legacy sub-ops still return unsupported.
        for kind in ["hash_del", "set_rem", "zset_rem", "list_push"] {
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

        // ttlMs bounds: 0, -1, i64::MIN, MAX_TTL_MS + 1, i64::MAX -> invalid_input;
        // 1 and MAX_TTL_MS -> accepted.
        for bad_ttl in [0, -1, -1000, i64::MIN, MAX_TTL_MS + 1, i64::MAX] {
            let req = RedisUpdateRequest {
                db: 0,
                key_id: key_id.clone(),
                token: token.clone(),
                op: RedisWriteOp::TtlSet { ttl_ms: bad_ttl },
                confirm_nonce: None,
            };
            assert!(
                matches!(validate_update_request(&req), Err(RedisEditError::InvalidInput { .. })),
                "expected InvalidInput for ttl_ms={bad_ttl}"
            );
        }
        for good_ttl in [1, MAX_TTL_MS] {
            let req = RedisUpdateRequest {
                db: 0,
                key_id: key_id.clone(),
                token: token.clone(),
                op: RedisWriteOp::TtlSet { ttl_ms: good_ttl },
                confirm_nonce: None,
            };
            assert!(validate_update_request(&req).is_ok(), "expected Ok for ttl_ms={good_ttl}");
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
            (RedisEditError::already_exists("m"), "already_exists"),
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

    #[test]
    fn nonce_store_enforces_session_and_global_caps() {
        let store = NonceStore::default();
        let t0 = Instant::now();

        // Per-session cap: issuing MAX_NONCES_PER_SESSION + 1 evicts the oldest entry.
        let mut session_nonces = Vec::with_capacity(MAX_NONCES_PER_SESSION + 1);
        for i in 0..=MAX_NONCES_PER_SESSION {
            let intent = store.issue_at(
                "s-cap".into(),
                0,
                format!("k-{i}"),
                RedisWriteOpKind::StringSet,
                t0,
            );
            session_nonces.push(intent.nonce);
        }
        assert_eq!(store.session_len("s-cap"), MAX_NONCES_PER_SESSION);
        assert!(matches!(
            store.consume_at(Some(&session_nonces[0]), "s-cap", 0, "k-0", RedisWriteOpKind::StringSet, t0),
            Err(RedisEditError::ConfirmationRequired { .. })
        ));
        store
            .consume_at(
                Some(&session_nonces[MAX_NONCES_PER_SESSION]),
                "s-cap",
                0,
                &format!("k-{MAX_NONCES_PER_SESSION}"),
                RedisWriteOpKind::StringSet,
                t0,
            )
            .unwrap();

        // Global cap across many sessions: oldest entry is evicted.
        let global_store = NonceStore::default();
        let mut global_nonces = Vec::with_capacity(MAX_TOTAL_NONCES + 1);
        for i in 0..=MAX_TOTAL_NONCES {
            let intent = global_store.issue_at(
                format!("gs-{i}"),
                0,
                "k".into(),
                RedisWriteOpKind::TtlSet,
                t0,
            );
            global_nonces.push(intent.nonce);
        }
        assert_eq!(global_store.len(), MAX_TOTAL_NONCES);
        assert!(matches!(
            global_store.consume_at(Some(&global_nonces[0]), "gs-0", 0, "k", RedisWriteOpKind::TtlSet, t0),
            Err(RedisEditError::ConfirmationRequired { .. })
        ));
        global_store
            .consume_at(
                Some(&global_nonces[MAX_TOTAL_NONCES]),
                &format!("gs-{MAX_TOTAL_NONCES}"),
                0,
                "k",
                RedisWriteOpKind::TtlSet,
                t0,
            )
            .unwrap();
    }

    #[test]
    fn oversized_string_helper_and_error_downcast() {
        let exact = vec![b'a'; MAX_EDITABLE_BYTES];
        let over = vec![b'a'; MAX_EDITABLE_BYTES + 1];
        assert!(!is_oversized_string("string", Some(&exact)));
        assert!(is_oversized_string("string", Some(&over)));
        assert!(!is_oversized_string("hash", Some(&over)));
        assert!(!is_oversized_string("string", None));

        let noperm = anyhow::Error::from(redis::make_extension_error(
            "NOPERM".into(),
            Some("denied".into()),
        ));
        assert!(matches!(map_anyhow_error(noperm), RedisEditError::AclDenied { ref message } if message.contains("denied")));

        let readonly = anyhow::Error::from(redis::make_extension_error(
            "READONLY".into(),
            Some("replica".into()),
        ));
        assert!(matches!(map_anyhow_error(readonly), RedisEditError::Readonly { ref message } if message.contains("replica")));

        let moved = anyhow::Error::from(redis::make_extension_error(
            "MOVED".into(),
            Some("3999 127.0.0.1:6381".into()),
        ));
        assert!(matches!(map_anyhow_error(moved), RedisEditError::Moved { ref message } if message.contains("3999")));

        let timeout = anyhow::anyhow!("Redis connect timed out");
        assert_eq!(
            map_anyhow_error(timeout),
            RedisEditError::Other { message: "Redis connect timed out".into() }
        );

        let wrongtype = redis::make_extension_error(
            "WRONGTYPE".into(),
            Some("Operation against a key holding the wrong kind of value".into()),
        );
        assert!(is_wrongtype_error(&wrongtype));
        let other = redis::make_extension_error("NOPERM".into(), Some("nope".into()));
        assert!(!is_wrongtype_error(&other));
    }

    #[test]
    fn derive_exec_next_token_strict_parsing_and_1ms_expiry() {
        let key_id = STANDARD.encode("k");
        let val = ValueTokenInput::StringBytes { bytes: b"hello", too_large: false };
        let pre_ttl_7 = TtlTokenMode::ExpireAtMs(-1);
        let pre_ttl_6 = TtlTokenMode::HasTtl(-1);

        // StringSet accepts Okay and exact SimpleString("OK"), rejects others and wrong lengths.
        let set_op = RedisWriteOp::StringSet { text: "next".into() };
        let expected_set_token = compute_token(
            0,
            &key_id,
            "string",
            ValueTokenInput::StringBytes { bytes: b"next", too_large: false },
            pre_ttl_7,
        );
        assert_eq!(
            derive_exec_next_token(&set_op, 0, &key_id, "string", val, pre_ttl_7, true, vec![RValue::Okay]).unwrap(),
            expected_set_token
        );
        assert_eq!(
            derive_exec_next_token(
                &set_op,
                0,
                &key_id,
                "string",
                val,
                pre_ttl_7,
                true,
                vec![RValue::SimpleString("OK".into())],
            )
            .unwrap(),
            expected_set_token
        );
        for bad_reply in [
            RValue::SimpleString("ok".into()),
            RValue::SimpleString("QUEUED".into()),
            RValue::SimpleString("ERR".into()),
            RValue::SimpleString("".into()),
            RValue::Int(1),
        ] {
            assert!(
                matches!(
                    derive_exec_next_token(&set_op, 0, &key_id, "string", val, pre_ttl_7, true, vec![bad_reply]),
                    Err(RedisEditError::Other { .. })
                ),
                "SET must reject non-OK reply"
            );
        }
        assert!(matches!(
            derive_exec_next_token(&set_op, 0, &key_id, "string", val, pre_ttl_7, true, vec![RValue::Nil]),
            Err(RedisEditError::NotFound { .. })
        ));
        for bad_items in [vec![], vec![RValue::Okay, RValue::Okay]] {
            assert!(matches!(
                derive_exec_next_token(&set_op, 0, &key_id, "string", val, pre_ttl_7, true, bad_items),
                Err(RedisEditError::Other { .. })
            ));
        }

        // TtlSet: both 7+ (PEXPIRETIME == -2) and 6.x (PTTL == -2) map to NotFound.
        let ttl_op = RedisWriteOp::TtlSet { ttl_ms: 1 };
        assert!(matches!(
            derive_exec_next_token(
                &ttl_op,
                0,
                &key_id,
                "string",
                val,
                pre_ttl_7,
                true,
                vec![RValue::Int(1), RValue::Int(-2)],
            ),
            Err(RedisEditError::NotFound { .. })
        ));
        assert!(matches!(
            derive_exec_next_token(
                &ttl_op,
                0,
                &key_id,
                "string",
                val,
                pre_ttl_6,
                false,
                vec![RValue::Int(1), RValue::Int(-2)],
            ),
            Err(RedisEditError::NotFound { .. })
        ));
        // Valid 7+ and 6.x TtlSet replies produce expected tokens.
        assert_eq!(
            derive_exec_next_token(
                &ttl_op,
                0,
                &key_id,
                "string",
                val,
                pre_ttl_7,
                true,
                vec![RValue::Int(1), RValue::Int(1_700_000_000_001)],
            )
            .unwrap(),
            compute_token(0, &key_id, "string", val, TtlTokenMode::ExpireAtMs(1_700_000_000_001))
        );
        assert_eq!(
            derive_exec_next_token(
                &ttl_op,
                0,
                &key_id,
                "string",
                val,
                pre_ttl_6,
                false,
                vec![RValue::Int(1), RValue::Int(1)],
            )
            .unwrap(),
            compute_token(0, &key_id, "string", val, TtlTokenMode::HasTtl(1))
        );
        // Wrong lengths & invalid negative integers rejected for TtlSet.
        for bad_items in [
            vec![RValue::Int(1)],
            vec![RValue::Int(1), RValue::Int(10), RValue::Int(20)],
            vec![RValue::Int(1), RValue::Int(-3)],
        ] {
            assert!(matches!(
                derive_exec_next_token(&ttl_op, 0, &key_id, "string", val, pre_ttl_7, true, bad_items),
                Err(RedisEditError::Other { .. })
            ));
        }
        assert!(matches!(
            derive_exec_next_token(
                &ttl_op,
                0,
                &key_id,
                "string",
                val,
                pre_ttl_6,
                false,
                vec![RValue::Int(1), RValue::Int(-3)],
            ),
            Err(RedisEditError::Other { .. })
        ));
        assert!(matches!(
            derive_exec_next_token(
                &ttl_op,
                0,
                &key_id,
                "string",
                val,
                pre_ttl_6,
                false,
                vec![RValue::Int(1), RValue::SimpleString("bad".into())],
            ),
            Err(RedisEditError::Other { .. })
        ));

        // TtlPersist: PERSIST 1 must also validate TYPE (none -> NotFound, non-string -> Other).
        let persist_op = RedisWriteOp::TtlPersist;
        assert!(matches!(
            derive_exec_next_token(
                &persist_op,
                0,
                &key_id,
                "string",
                val,
                pre_ttl_7,
                true,
                vec![RValue::Int(1), RValue::SimpleString("none".into())],
            ),
            Err(RedisEditError::NotFound { .. })
        ));
        assert!(matches!(
            derive_exec_next_token(
                &persist_op,
                0,
                &key_id,
                "string",
                val,
                pre_ttl_7,
                true,
                vec![RValue::Int(1), RValue::Int(42)],
            ),
            Err(RedisEditError::Other { .. })
        ));
        assert!(matches!(
            derive_exec_next_token(
                &persist_op,
                0,
                &key_id,
                "string",
                val,
                pre_ttl_7,
                true,
                vec![RValue::Int(0), RValue::SimpleString("none".into())],
            ),
            Err(RedisEditError::NotFound { .. })
        ));
        assert!(matches!(
            derive_exec_next_token(
                &persist_op,
                0,
                &key_id,
                "string",
                val,
                pre_ttl_7,
                true,
                vec![RValue::Int(1)],
            ),
            Err(RedisEditError::Other { .. })
        ));
        assert_eq!(
            derive_exec_next_token(
                &persist_op,
                0,
                &key_id,
                "string",
                val,
                pre_ttl_7,
                true,
                vec![RValue::Int(1), RValue::SimpleString("string".into())],
            )
            .unwrap(),
            compute_token(0, &key_id, "string", val, TtlTokenMode::ExpireAtMs(-1))
        );
    }

    #[test]
    fn create_key_validation_all_five_types() {
        let mk = |key: &str, value: RedisCreateValue, ttl_ms: Option<u64>| RedisCreateKeyRequest {
            db: 0,
            key: key.to_string(),
            key_id: None,
            value,
            ttl_ms,
            confirm_nonce: None,
        };

        // Empty key or oversized key rejected.
        assert!(matches!(
            validate_create_request(&mk("", RedisCreateValue::String { text: "v".into() }, None)),
            Err(RedisEditError::InvalidInput { .. })
        ));
        assert!(matches!(
            validate_create_request(&mk(&"k".repeat(MAX_KEY_BYTES + 1), RedisCreateValue::String { text: "v".into() }, None)),
            Err(RedisEditError::InvalidInput { .. })
        ));
        // Spaces, colons, UTF-8 allowed.
        let special = validate_create_request(&mk("user profile:1 / 你好", RedisCreateValue::String { text: "".into() }, None)).unwrap();
        assert_eq!(special.key_id, STANDARD.encode("user profile:1 / 你好"));
        assert_eq!(special.key_bytes, "user profile:1 / 你好".as_bytes());

        // P1-1: key_id takes precedence over lossy key and preserves exact raw bytes (e.g. 0xFF).
        let bin_id = STANDARD.encode([0xffu8]);
        let bin_req = RedisCreateKeyRequest {
            db: 0,
            key: "\u{FFFD}".into(),
            key_id: Some(bin_id.clone()),
            value: RedisCreateValue::String { text: "raw".into() },
            ttl_ms: None,
            confirm_nonce: None,
        };
        let validated_bin = validate_create_request(&bin_req).unwrap();
        assert_eq!(validated_bin.key_bytes, vec![0xffu8]);
        assert_eq!(validated_bin.key_id, bin_id);
        for bad_id in ["", "!!!not-base64!!!"] {
            let req = RedisCreateKeyRequest {
                db: 0,
                key: "ignored".into(),
                key_id: Some(bad_id.into()),
                value: RedisCreateValue::String { text: "v".into() },
                ttl_ms: None,
                confirm_nonce: None,
            };
            assert!(
                matches!(validate_create_request(&req), Err(RedisEditError::InvalidInput { .. })),
                "expected InvalidInput for key_id={bad_id:?}"
            );
        }
        let oversized_id = STANDARD.encode(vec![0xffu8; MAX_KEY_BYTES + 1]);
        assert!(matches!(
            validate_create_request(&RedisCreateKeyRequest {
                db: 0,
                key: "ignored".into(),
                key_id: Some(oversized_id),
                value: RedisCreateValue::String { text: "v".into() },
                ttl_ms: None,
                confirm_nonce: None,
            }),
            Err(RedisEditError::InvalidInput { .. })
        ));

        // ttlMs bounds checked (including 0 and MAX_TTL_MS + 1).
        for bad_ttl in [0, (MAX_TTL_MS as u64) + 1, u64::MAX] {
            assert!(matches!(
                validate_create_request(&mk("k", RedisCreateValue::String { text: "v".into() }, Some(bad_ttl))),
                Err(RedisEditError::InvalidInput { .. })
            ));
        }
        assert!(validate_create_request(&mk("k", RedisCreateValue::String { text: "v".into() }, Some(1))).is_ok());
        assert!(validate_create_request(&mk("k", RedisCreateValue::String { text: "v".into() }, Some(MAX_TTL_MS as u64))).is_ok());

        // Validation failure occurs before nonce consumption.
        let store = NonceStore::default();
        let key_id = STANDARD.encode("k");
        let intent = store.issue("s1".into(), 0, key_id.clone(), RedisWriteOpKind::CreateKey);
        let bad_req = RedisCreateKeyRequest {
            db: 0,
            key: "k".into(),
            key_id: None,
            value: RedisCreateValue::String { text: "v".into() },
            ttl_ms: Some(0),
            confirm_nonce: Some(intent.nonce.clone()),
        };
        assert!(matches!(validate_create_request(&bad_req), Err(RedisEditError::InvalidInput { .. })));
        // Valid nonce must still be unconsumed after validation failure.
        store.consume(Some(&intent.nonce), "s1", 0, &key_id, RedisWriteOpKind::CreateKey).unwrap();

        // String boundaries ("" allowed, exact 1 MiB allowed, > 1 MiB too_large).
        assert!(validate_create_request(&mk("k", RedisCreateValue::String { text: "".into() }, None)).is_ok());
        assert!(validate_create_request(&mk("k", RedisCreateValue::String { text: "a".repeat(MAX_EDITABLE_BYTES) }, None)).is_ok());
        assert!(matches!(
            validate_create_request(&mk("k", RedisCreateValue::String { text: "a".repeat(MAX_EDITABLE_BYTES + 1) }, None)),
            Err(RedisEditError::TooLarge { .. })
        ));

        // Hash rules: >= 1 entry, no empty field, no duplicate field, <= 1 MiB total.
        assert!(matches!(
            validate_create_request(&mk("h", RedisCreateValue::Hash { entries: vec![] }, None)),
            Err(RedisEditError::InvalidInput { .. })
        ));
        assert!(matches!(
            validate_create_request(&mk("h", RedisCreateValue::Hash { entries: vec![RedisHashEntry { field: "".into(), value: "v".into() }] }, None)),
            Err(RedisEditError::InvalidInput { .. })
        ));
        assert!(matches!(
            validate_create_request(&mk("h", RedisCreateValue::Hash { entries: vec![
                RedisHashEntry { field: "a".into(), value: "1".into() },
                RedisHashEntry { field: "a".into(), value: "2".into() },
            ] }, None)),
            Err(RedisEditError::InvalidInput { .. })
        ));
        assert!(validate_create_request(&mk("h", RedisCreateValue::Hash { entries: vec![
            RedisHashEntry { field: "a".into(), value: "".into() },
            RedisHashEntry { field: "b".into(), value: "2".into() },
        ] }, None)).is_ok());
        assert!(matches!(
            validate_create_request(&mk("h", RedisCreateValue::Hash { entries: vec![
                RedisHashEntry { field: "f".into(), value: "x".repeat(MAX_EDITABLE_BYTES) },
            ] }, None)),
            Err(RedisEditError::TooLarge { .. })
        ));

        // List rules: >= 1 item, empty string & duplicates allowed, <= 1 MiB total.
        assert!(matches!(
            validate_create_request(&mk("l", RedisCreateValue::List { items: vec![] }, None)),
            Err(RedisEditError::InvalidInput { .. })
        ));
        assert!(validate_create_request(&mk("l", RedisCreateValue::List { items: vec!["".into(), "".into()] }, None)).is_ok());
        assert!(matches!(
            validate_create_request(&mk("l", RedisCreateValue::List { items: vec!["x".repeat(MAX_EDITABLE_BYTES), "y".into()] }, None)),
            Err(RedisEditError::TooLarge { .. })
        ));

        // Set rules: >= 1 member, no duplicates, empty string allowed, <= 1 MiB total.
        assert!(matches!(
            validate_create_request(&mk("s", RedisCreateValue::Set { members: vec![] }, None)),
            Err(RedisEditError::InvalidInput { .. })
        ));
        assert!(matches!(
            validate_create_request(&mk("s", RedisCreateValue::Set { members: vec!["a".into(), "a".into()] }, None)),
            Err(RedisEditError::InvalidInput { .. })
        ));
        assert!(validate_create_request(&mk("s", RedisCreateValue::Set { members: vec!["".into(), "a".into()] }, None)).is_ok());
        assert!(matches!(
            validate_create_request(&mk("s", RedisCreateValue::Set { members: vec!["x".repeat(MAX_EDITABLE_BYTES + 1)] }, None)),
            Err(RedisEditError::TooLarge { .. })
        ));

        // Zset rules: >= 1 entry, no duplicates, finite score only, <= 1 MiB total.
        assert!(matches!(
            validate_create_request(&mk("z", RedisCreateValue::Zset { entries: vec![] }, None)),
            Err(RedisEditError::InvalidInput { .. })
        ));
        assert!(matches!(
            validate_create_request(&mk("z", RedisCreateValue::Zset { entries: vec![
                RedisZsetEntry { member: "m".into(), score: "1.0".into() },
                RedisZsetEntry { member: "m".into(), score: "2.0".into() },
            ] }, None)),
            Err(RedisEditError::InvalidInput { .. })
        ));
        for bad_score in ["NaN", "Infinity", "-Infinity", "", "abc"] {
            assert!(matches!(
                validate_create_request(&mk("z", RedisCreateValue::Zset { entries: vec![
                    RedisZsetEntry { member: "m".into(), score: bad_score.into() },
                ] }, None)),
                Err(RedisEditError::InvalidInput { .. })
            ));
        }
        assert!(validate_create_request(&mk("z", RedisCreateValue::Zset { entries: vec![
            RedisZsetEntry { member: "".into(), score: "-0.5".into() },
            RedisZsetEntry { member: "b".into(), score: "0.0".into() },
        ] }, None)).is_ok());
        assert!(matches!(
            validate_create_request(&mk("z", RedisCreateValue::Zset { entries: vec![
                RedisZsetEntry { member: "x".repeat(MAX_EDITABLE_BYTES + 1), score: "1.0".into() },
            ] }, None)),
            Err(RedisEditError::TooLarge { .. })
        ));

        // P2-4: synchronized MAX_CREATE_ITEMS cap and per-entry/score overhead byte accounting
        // (including raw decimal score string length).
        assert!(matches!(
            validate_create_request(&mk("l", RedisCreateValue::List {
                items: vec!["".into(); MAX_CREATE_ITEMS + 1],
            }, None)),
            Err(RedisEditError::TooLarge { .. })
        ));
        assert!(validate_create_request(&mk("l", RedisCreateValue::List {
            items: vec!["".into(); MAX_CREATE_ITEMS],
        }, None)).is_ok());
        assert!(validate_create_request(&mk("h", RedisCreateValue::Hash {
            entries: vec![RedisHashEntry { field: "f".into(), value: "x".repeat(MAX_EDITABLE_BYTES - ENTRY_OVERHEAD_BYTES - 1) }],
        }, None)).is_ok());
        assert!(matches!(
            validate_create_request(&mk("h", RedisCreateValue::Hash {
                entries: vec![RedisHashEntry { field: "f".into(), value: "x".repeat(MAX_EDITABLE_BYTES - ENTRY_OVERHEAD_BYTES) }],
            }, None)),
            Err(RedisEditError::TooLarge { .. })
        ));
        assert!(validate_create_request(&mk("z", RedisCreateValue::Zset {
            entries: vec![RedisZsetEntry {
                member: "x".repeat(MAX_EDITABLE_BYTES - ENTRY_OVERHEAD_BYTES - SCORE_OVERHEAD_BYTES - 1),
                score: "1".into(),
            }],
        }, None)).is_ok());
        assert!(matches!(
            validate_create_request(&mk("z", RedisCreateValue::Zset {
                entries: vec![RedisZsetEntry {
                    member: "x".repeat(MAX_EDITABLE_BYTES - ENTRY_OVERHEAD_BYTES - SCORE_OVERHEAD_BYTES),
                    score: "1".into(),
                }],
            }, None)),
            Err(RedisEditError::TooLarge { .. })
        ));
    }

    #[test]
    fn create_key_reply_parsing_and_serde() {
        assert!(parse_create_string_reply(RValue::Okay).is_ok());
        assert!(parse_create_string_reply(RValue::SimpleString("OK".into())).is_ok());
        assert!(matches!(
            parse_create_string_reply(RValue::Nil),
            Err(RedisEditError::AlreadyExists { .. })
        ));
        for bad in [RValue::SimpleString("ok".into()), RValue::SimpleString("ERR".into()), RValue::Int(1)] {
            assert!(matches!(parse_create_string_reply(bad), Err(RedisEditError::Other { .. })));
        }

        assert!(validate_create_exec_reply(vec![RValue::Int(2)], 2, false).is_ok());
        assert!(validate_create_exec_reply(vec![RValue::Int(2), RValue::Int(1)], 2, true).is_ok());
        assert!(matches!(
            validate_create_exec_reply(vec![RValue::Int(1)], 2, false),
            Err(RedisEditError::Other { .. })
        ));
        assert!(matches!(
            validate_create_exec_reply(vec![RValue::Int(2)], 2, true),
            Err(RedisEditError::Other { .. })
        ));
        assert!(matches!(
            validate_create_exec_reply(vec![RValue::Int(2), RValue::Int(0)], 2, true),
            Err(RedisEditError::Other { .. })
        ));
        assert!(matches!(
            validate_create_exec_reply(vec![RValue::Int(2), RValue::Int(1)], 2, false),
            Err(RedisEditError::Other { .. })
        ));
        // P2-1: PEXPIRE ServerError after write succeeded returns explicit partial-success message.
        let pexpire_err = redis::ServerError::try_from(redis::make_extension_error(
            "NOPERM".into(),
            Some("no permissions to run 'pexpire'".into()),
        ))
        .unwrap();
        let err = validate_create_exec_reply(
            vec![RValue::Int(2), RValue::ServerError(pexpire_err)],
            2,
            true,
        )
        .unwrap_err();
        match err {
            RedisEditError::Other { message } => {
                assert!(
                    message.starts_with("Key was created, but setting expiration failed: "),
                    "unexpected message: {message}"
                );
                assert!(message.contains("NOPERM"), "missing code in {message}");
                assert!(message.contains("no permissions to run 'pexpire'"), "missing detail in {message}");
            }
            other => panic!("expected Other with explicit expiration failure, got {other:?}"),
        }

        let res = RedisCreateKeyResult {
            db: 2,
            key_id: STANDARD.encode("k"),
            key: "k".into(),
            key_type: "hash".into(),
        };
        assert_eq!(
            serde_json::to_value(&res).unwrap(),
            serde_json::json!({ "db": 2, "keyId": STANDARD.encode("k"), "key": "k", "keyType": "hash" })
        );

        let variants = [
            serde_json::json!({ "kind": "string", "text": "hi" }),
            serde_json::json!({ "kind": "hash", "entries": [{ "field": "f", "value": "v" }] }),
            serde_json::json!({ "kind": "set", "members": ["a", "b"] }),
            serde_json::json!({ "kind": "zset", "entries": [{ "member": "m", "score": "1.5" }] }),
            serde_json::json!({ "kind": "list", "items": ["x", ""] }),
        ];
        for v in variants {
            let parsed: RedisCreateValue = serde_json::from_value(v.clone()).unwrap();
            assert_eq!(serde_json::to_value(&parsed).unwrap(), v);
            let edit_parsed: EditValue = serde_json::from_value(v.clone()).unwrap();
            assert_eq!(serde_json::to_value(&edit_parsed).unwrap(), v);
        }
        // Backward-compat numeric score deserialization on create/edit.
        let num_parsed: RedisCreateValue = serde_json::from_value(
            serde_json::json!({ "kind": "zset", "entries": [{ "member": "m", "score": 1.5 }] }),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(&num_parsed).unwrap(),
            serde_json::json!({ "kind": "zset", "entries": [{ "member": "m", "score": "1.5" }] })
        );
    }

    #[test]
    fn canonical_collection_hashing_properties() {
        // Hash order independence & raw/entry equivalence
        let h_a = vec![(b"b".to_vec(), b"2".to_vec()), (b"a".to_vec(), b"1".to_vec())];
        let h_b = vec![(b"a".to_vec(), b"1".to_vec()), (b"b".to_vec(), b"2".to_vec())];
        let h_e = vec![
            RedisHashEntry { field: "b".into(), value: "2".into() },
            RedisHashEntry { field: "a".into(), value: "1".into() },
        ];
        assert_eq!(canonical_hash_digest_raw(&h_a), canonical_hash_digest_raw(&h_b));
        assert_eq!(canonical_hash_digest_raw(&h_a), canonical_hash_digest_entries(&h_e));

        // Set order independence & raw/string equivalence
        let s_a = vec![b"z".to_vec(), b"a".to_vec()];
        let s_b = vec![b"a".to_vec(), b"z".to_vec()];
        let s_s = vec!["z".to_string(), "a".to_string()];
        assert_eq!(canonical_set_digest_raw(&s_a), canonical_set_digest_raw(&s_b));
        assert_eq!(canonical_set_digest_raw(&s_a), canonical_set_digest_strings(&s_s));

        // Length-prefix collision resistance
        let s_c1 = vec![b"ab".to_vec(), b"c".to_vec()];
        let s_c2 = vec![b"a".to_vec(), b"bc".to_vec()];
        assert_ne!(canonical_set_digest_raw(&s_c1), canonical_set_digest_raw(&s_c2));

        // Domain separation (set vs list with identical elements)
        assert_ne!(canonical_set_digest_raw(&s_b), canonical_list_digest_raw(&s_b));

        // List order sensitivity
        let l_a = vec![b"a".to_vec(), b"b".to_vec()];
        let l_b = vec![b"b".to_vec(), b"a".to_vec()];
        assert_ne!(canonical_list_digest_raw(&l_a), canonical_list_digest_raw(&l_b));
        assert_eq!(
            canonical_list_digest_raw(&l_a),
            canonical_list_digest_strings(&["a".to_string(), "b".to_string()])
        );

        // Zset order independence & -0.0 == 0.0 normalization
        let z_a = vec![(b"m2".to_vec(), b"2.0".to_vec()), (b"m1".to_vec(), b"-0.0".to_vec())];
        let z_b = vec![(b"m1".to_vec(), b"0.0".to_vec()), (b"m2".to_vec(), b"2.0".to_vec())];
        let z_e = vec![
            RedisZsetEntry { member: "m1".into(), score: "-0.0".into() },
            RedisZsetEntry { member: "m2".into(), score: "2.0".into() },
        ];
        assert_eq!(canonical_zset_digest_raw(&z_a), canonical_zset_digest_raw(&z_b));
        assert_eq!(canonical_zset_digest_raw(&z_a), canonical_zset_digest_entries(&z_e));
        let z_diff_score = vec![(b"m1".to_vec(), b"0.5".to_vec()), (b"m2".to_vec(), b"2.0".to_vec())];
        assert_ne!(canonical_zset_digest_raw(&z_a), canonical_zset_digest_raw(&z_diff_score));
    }

    #[test]
    fn collection_diff_planning_and_tx_ordering() {
        let key = b"col:k";

        // Hash: HSET first, HDEL second; updated field excluded from expected_added.
        let h_cur = vec![
            (b"keep".to_vec(), b"1".to_vec()),
            (b"upd".to_vec(), b"old".to_vec()),
            (b"gone".to_vec(), b"x".to_vec()),
        ];
        let h_des = vec![
            RedisHashEntry { field: "keep".into(), value: "1".into() },
            RedisHashEntry { field: "upd".into(), value: "new".into() },
            RedisHashEntry { field: "add".into(), value: "v".into() },
        ];
        let (h_cmds, h_plan) = build_collection_tx_cmds(
            key,
            &CollectionRaw::Hash(h_cur.clone()),
            &RedisWriteOp::HashSet { entries: h_des },
        );
        assert_eq!(h_cmds.len(), 2);
        assert_eq!(
            h_plan,
            CollectionExecPlan::Hash { hset_added: Some(1), hdel_removed: Some(1) }
        );
        let h_noop = vec![
            RedisHashEntry { field: "keep".into(), value: "1".into() },
            RedisHashEntry { field: "upd".into(), value: "old".into() },
            RedisHashEntry { field: "gone".into(), value: "x".into() },
        ];
        let (hn_cmds, hn_plan) = build_collection_tx_cmds(
            key,
            &CollectionRaw::Hash(h_cur),
            &RedisWriteOp::HashSet { entries: h_noop },
        );
        assert_eq!(hn_cmds.len(), 1);
        assert_eq!(hn_plan, CollectionExecPlan::NoopVerifyType("hash"));

        // Set: SADD first, SREM second.
        let s_cur = vec![b"a".to_vec(), b"b".to_vec()];
        let s_des = vec!["b".to_string(), "c".to_string(), "d".to_string()];
        let (s_cmds, s_plan) = build_collection_tx_cmds(
            key,
            &CollectionRaw::Set(s_cur),
            &RedisWriteOp::SetAdd { members: s_des },
        );
        assert_eq!(s_cmds.len(), 2);
        assert_eq!(
            s_plan,
            CollectionExecPlan::Set { sadd_added: Some(2), srem_removed: Some(1) }
        );

        // Zset: ZADD first, ZREM second; -0.0 == 0.0 is no-op; score update excluded from expected_added.
        let z_cur = vec![
            (b"a".to_vec(), b"-0.0".to_vec()),
            (b"b".to_vec(), b"1.0".to_vec()),
            (b"gone".to_vec(), b"2.0".to_vec()),
        ];
        let z_des = vec![
            RedisZsetEntry { member: "a".into(), score: "0.0".into() },
            RedisZsetEntry { member: "b".into(), score: "9.0".into() },
            RedisZsetEntry { member: "c".into(), score: "3.0".into() },
        ];
        let (z_cmds, z_plan) = build_collection_tx_cmds(
            key,
            &CollectionRaw::Zset(z_cur),
            &RedisWriteOp::ZsetAdd { entries: z_des },
        );
        assert_eq!(z_cmds.len(), 2);
        assert_eq!(
            z_plan,
            CollectionExecPlan::Zset { zadd_added: Some(1), zrem_removed: Some(1) }
        );

        // List: RPUSH desired then LTRIM N -1 -> total_after_push == N + M.
        let l_cur = vec![b"old1".to_vec(), b"old2".to_vec()];
        let l_des = vec!["n1".to_string(), "n2".to_string(), "n3".to_string()];
        let (l_cmds, l_plan) = build_collection_tx_cmds(
            key,
            &CollectionRaw::List(l_cur.clone()),
            &RedisWriteOp::ListSet { items: l_des },
        );
        assert_eq!(l_cmds.len(), 2);
        assert_eq!(l_plan, CollectionExecPlan::ListReplace { total_after_push: 5 });
        let (ln_cmds, ln_plan) = build_collection_tx_cmds(
            key,
            &CollectionRaw::List(l_cur),
            &RedisWriteOp::ListSet { items: vec!["old1".to_string(), "old2".to_string()] },
        );
        assert_eq!(ln_cmds.len(), 1);
        assert_eq!(ln_plan, CollectionExecPlan::NoopVerifyType("list"));
    }

    #[test]
    fn raw_exec_parsing_and_collection_exec_errors() {
        // Top-level EXEC errors map cleanly.
        assert!(matches!(parse_raw_exec_reply(RValue::Nil), Ok(None)));
        assert!(matches!(
            parse_raw_exec_reply(RValue::Array(vec![RValue::Int(1)])),
            Ok(Some(items)) if items.len() == 1
        ));
        let top_noperm = redis::ServerError::try_from(redis::make_extension_error(
            "NOPERM".into(),
            Some("no permission to run exec".into()),
        ))
        .unwrap();
        assert!(matches!(
            parse_raw_exec_reply(RValue::ServerError(top_noperm)),
            Err(RedisEditError::AclDenied { .. })
        ));
        let top_ro = redis::ServerError::try_from(redis::make_extension_error(
            "READONLY".into(),
            Some("replica".into()),
        ))
        .unwrap();
        assert!(matches!(
            parse_raw_exec_reply(RValue::ServerError(top_ro)),
            Err(RedisEditError::Readonly { .. })
        ));

        // Per-element ServerError inside Array stays intact for command-level handling.
        let inner_noperm = redis::ServerError::try_from(redis::make_extension_error(
            "NOPERM".into(),
            Some("no permission for pexpire".into()),
        ))
        .unwrap();
        let raw_arr = parse_raw_exec_reply(RValue::Array(vec![
            RValue::Int(1),
            RValue::ServerError(inner_noperm.clone()),
        ]))
        .unwrap()
        .unwrap();
        assert_eq!(raw_arr.len(), 2);
        let create_err = validate_create_exec_reply(raw_arr, 1, true).unwrap_err();
        assert!(create_err.to_string().starts_with("Key was created, but setting expiration failed: "));

        // Collection EXEC derivation rejects wrong length, wrong counts, and surfaces ServerError.
        let key_id = STANDARD.encode("k");
        let list_op = RedisWriteOp::ListSet { items: vec!["a".into(), "b".into()] };
        let list_plan = CollectionExecPlan::ListReplace { total_after_push: 4 };
        let tok = derive_collection_exec_next_token(
            &list_op,
            list_plan,
            0,
            &key_id,
            TtlTokenMode::ExpireAtMs(1234),
            vec![RValue::Int(4), RValue::Okay],
        )
        .unwrap();
        assert!(tok.starts_with("v1:0:"));
        assert!(matches!(
            derive_collection_exec_next_token(
                &list_op,
                list_plan,
                0,
                &key_id,
                TtlTokenMode::ExpireAtMs(1234),
                vec![RValue::Int(3), RValue::Okay],
            ),
            Err(RedisEditError::Other { .. })
        ));
        let partial_err = derive_collection_exec_next_token(
            &list_op,
            list_plan,
            0,
            &key_id,
            TtlTokenMode::ExpireAtMs(1234),
            vec![RValue::Int(4), RValue::ServerError(inner_noperm.clone())],
        )
        .unwrap_err();
        let partial_msg = partial_err.to_string();
        assert!(
            partial_msg.contains("Partial write occurred during transaction; the key value may be incomplete—please reload"),
            "expected explicit partial-write message, got: {partial_msg}"
        );
        assert!(
            partial_msg.contains("NOPERM") && partial_msg.contains("no permission for pexpire"),
            "expected server error detail in: {partial_msg}"
        );

        let partial_first = derive_collection_exec_next_token(
            &list_op,
            list_plan,
            0,
            &key_id,
            TtlTokenMode::ExpireAtMs(1234),
            vec![RValue::ServerError(inner_noperm), RValue::SimpleString("OK".into())],
        )
        .unwrap_err();
        assert!(
            partial_first.to_string().contains("Partial write occurred during transaction; the key value may be incomplete—please reload"),
            "expected explicit partial-write message on first element error, got: {partial_first}"
        );
    }

    #[test]
    fn collection_update_validation_runs_before_nonce_consumption() {
        let store = NonceStore::default();
        let key_id = STANDARD.encode("col");
        let token = compute_token(0, &key_id, "hash", ValueTokenInput::None, TtlTokenMode::HasTtl(-1));
        let intent = store.issue("s1".into(), 0, key_id.clone(), RedisWriteOpKind::HashSet);

        let invalid_req = RedisUpdateRequest {
            db: 0,
            key_id: key_id.clone(),
            token: token.clone(),
            op: RedisWriteOp::HashSet {
                entries: vec![RedisHashEntry { field: "".into(), value: "v".into() }],
            },
            confirm_nonce: Some(intent.nonce.clone()),
        };
        assert!(matches!(
            validate_update_request(&invalid_req),
            Err(RedisEditError::InvalidInput { .. })
        ));
        // Valid nonce must remain unconsumed after validation failure.
        store
            .consume(Some(&intent.nonce), "s1", 0, &key_id, RedisWriteOpKind::HashSet)
            .unwrap();

        // Also validate SetAdd, ZsetAdd, ListSet error rules.
        let dup_set = RedisUpdateRequest {
            db: 0,
            key_id: key_id.clone(),
            token: token.clone(),
            op: RedisWriteOp::SetAdd { members: vec!["x".into(), "x".into()] },
            confirm_nonce: None,
        };
        assert!(matches!(validate_update_request(&dup_set), Err(RedisEditError::InvalidInput { .. })));

        let nan_zset = RedisUpdateRequest {
            db: 0,
            key_id: key_id.clone(),
            token: token.clone(),
            op: RedisWriteOp::ZsetAdd {
                entries: vec![RedisZsetEntry { member: "m".into(), score: "NaN".into() }],
            },
            confirm_nonce: None,
        };
        assert!(matches!(validate_update_request(&nan_zset), Err(RedisEditError::InvalidInput { .. })));

        let empty_list = RedisUpdateRequest {
            db: 0,
            key_id,
            token,
            op: RedisWriteOp::ListSet { items: vec![] },
            confirm_nonce: None,
        };
        assert!(matches!(validate_update_request(&empty_list), Err(RedisEditError::InvalidInput { .. })));
    }

    #[test]
    fn supports_exec_expired_watch_abort_matrix() {
        assert!(!supports_exec_expired_watch_abort((6, 0, 9)));
        assert!(!supports_exec_expired_watch_abort((6, 0, 14)));
        assert!(supports_exec_expired_watch_abort((6, 0, 15)));
        assert!(!supports_exec_expired_watch_abort((6, 2, 4)));
        assert!(supports_exec_expired_watch_abort((6, 2, 5)));
        assert!(!supports_exec_expired_watch_abort((6, 3, 0)));
        assert!(supports_exec_expired_watch_abort((7, 0, 0)));
        assert!(supports_exec_expired_watch_abort((8, 12, 2)));
    }

    #[test]
    fn zset_score_underflow_rejection_and_valid_zeros() {
        for bad in ["1e-400", "-1e-500", "0.0001e-400"] {
            assert!(
                matches!(parse_finite_zset_score(bad), Err(RedisEditError::InvalidInput { .. })),
                "expected underflow rejection for {bad}"
            );
            assert!(
                matches!(
                    validate_zset_entries(&[RedisZsetEntry { member: "m".into(), score: bad.into() }]),
                    Err(RedisEditError::InvalidInput { .. })
                ),
                "expected validate_zset_entries rejection for {bad}"
            );
        }
        // plan_zset_diff must never collapse non-zero underflow to 0.0 bits.
        let current = vec![(b"m".to_vec(), b"0".to_vec())];
        let desired = vec![RedisZsetEntry { member: "m".into(), score: "1e-400".into() }];
        assert_eq!(plan_zset_diff(&current, &desired).to_add_or_update.len(), 1);

        for zero in ["0", "-0", "0.0", "0e-400", "+0.00e10"] {
            let (s, n) = parse_finite_zset_score(zero).unwrap();
            assert_eq!(s, "0", "unexpected normalized string for {zero}");
            assert_eq!(n.to_bits(), 0.0_f64.to_bits(), "unexpected bits for {zero}");
        }
    }

    #[test]
    fn zset_score_canonical_budget_and_length_cap() {
        let (_, f_short) = parse_finite_zset_score("0.1").unwrap();
        let (_, f_long) = parse_finite_zset_score("0.10000000000000001").unwrap();
        assert_eq!(
            canonical_score_budget_bytes(f_short),
            canonical_score_budget_bytes(f_long)
        );
        assert_eq!(
            zset_score_bytes_budget(b"0.1"),
            zset_score_bytes_budget(b"0.10000000000000001")
        );

        let exact_max_member = "x".repeat(MAX_EDITABLE_BYTES - ENTRY_OVERHEAD_BYTES - canonical_score_budget_bytes(f_short));
        assert!(validate_zset_entries(&[RedisZsetEntry {
            member: exact_max_member.clone(),
            score: "0.1".into(),
        }])
        .is_ok());
        assert!(validate_zset_entries(&[RedisZsetEntry {
            member: exact_max_member,
            score: "0.10000000000000001".into(),
        }])
        .is_ok());

        let padded_zero_64 = "0".repeat(MAX_ZSET_SCORE_STR_LEN);
        assert!(parse_finite_zset_score(&padded_zero_64).is_ok());
        assert!(validate_zset_entries(&[RedisZsetEntry {
            member: "m".into(),
            score: padded_zero_64,
        }])
        .is_ok());

        let padded_zero_65 = "0".repeat(MAX_ZSET_SCORE_STR_LEN + 1);
        assert!(matches!(
            parse_finite_zset_score(&padded_zero_65),
            Err(RedisEditError::InvalidInput { .. })
        ));
        assert!(matches!(
            validate_zset_entries(&[RedisZsetEntry { member: "m".into(), score: padded_zero_65 }]),
            Err(RedisEditError::InvalidInput { .. })
        ));

        let padded_zero = "0".repeat(100);
        assert!(matches!(
            parse_finite_zset_score(&padded_zero),
            Err(RedisEditError::InvalidInput { .. })
        ));
        assert!(matches!(
            validate_zset_entries(&[RedisZsetEntry { member: "m".into(), score: padded_zero }]),
            Err(RedisEditError::InvalidInput { .. })
        ));
    }

    #[test]
    fn zset_score_canonical_ecma262_matrix() {
        assert_eq!(canonical_zset_score_str(0.0), "0");
        assert_eq!(canonical_zset_score_str(-0.0), "0");
        assert_eq!(canonical_zset_score_str(1e-7), "1e-7");
        assert_eq!(canonical_zset_score_str(0.0000001), "1e-7");
        assert_eq!(canonical_zset_score_str(0.000001), "0.000001");
        assert_eq!(canonical_zset_score_str(1.0000000000000000), "1");
        assert_eq!(canonical_zset_score_str(0.1), "0.1");
        assert_eq!(canonical_zset_score_str(0.10000000000000001), "0.1");
        assert_eq!(canonical_zset_score_str(1.0000000000000007), "1.0000000000000007");
        assert_eq!(canonical_zset_score_str(1e-300), "1e-300");
        assert_eq!(canonical_zset_score_str(1e300), "1e+300");
        assert_eq!(canonical_zset_score_str(1e20), "100000000000000000000");
        assert_eq!(canonical_zset_score_str(1e21), "1e+21");
        assert_eq!(canonical_zset_score_str(-1e-7), "-1e-7");

        // Exact 1_048_576-byte boundary matrix with 1_048_548-byte ASCII member.
        let m_548 = "a".repeat(1_048_548);
        for score in ["1e-7", "0.0000001", "1.0000000000000000", "1"] {
            assert!(
                validate_zset_entries(&[RedisZsetEntry {
                    member: m_548.clone(),
                    score: score.into(),
                }])
                .is_ok(),
                "expected ALLOW for 1_048_548-byte member with score {score}"
            );
        }
        for score in ["1e-6", "1.0000000000000007"] {
            assert!(
                matches!(
                    validate_zset_entries(&[RedisZsetEntry {
                        member: m_548.clone(),
                        score: score.into(),
                    }]),
                    Err(RedisEditError::TooLarge { .. })
                ),
                "expected REJECT TooLarge for 1_048_548-byte member with score {score}"
            );
        }
        let m_549 = "a".repeat(1_048_549);
        assert!(matches!(
            validate_zset_entries(&[RedisZsetEntry {
                member: m_549,
                score: "1e-7".into(),
            }]),
            Err(RedisEditError::TooLarge { .. })
        ));
    }

    #[test]
    fn choose_scan_batch_size_matrix() {
        assert_eq!(choose_scan_batch_size(None), 256);
        assert_eq!(choose_scan_batch_size(Some(0)), 256);
        assert_eq!(choose_scan_batch_size(Some(1_048_576)), 256);
        assert_eq!(choose_scan_batch_size(Some(1_048_577)), 64);
        assert_eq!(choose_scan_batch_size(Some(4_194_304)), 64);
        assert_eq!(choose_scan_batch_size(Some(4_194_305)), 16);
        assert_eq!(choose_scan_batch_size(Some(44_272_920)), 16);
    }

    #[test]
    fn zset_score_exact_decimal_serde_roundtrip() {
        let key_id = STANDARD.encode("z:exact");
        let token = compute_token(0, &key_id, "zset", ValueTokenInput::None, TtlTokenMode::ExpireAtMs(-1));
        let snap = EditSnapshot {
            db: 0,
            key_id: key_id.clone(),
            key_type: "zset".into(),
            ttl_ms: -1,
            expire_at_ms: Some(-1),
            server_version: "8.12.2".into(),
            editable: true,
            reason: None,
            value: Some(EditValue::Zset {
                entries: vec![
                    RedisZsetEntry { member: "keep".into(), score: "1.0000000000000007".into() },
                    RedisZsetEntry { member: "other".into(), score: "2".into() },
                ],
            }),
            token: token.clone(),
        };
        let snap_json = serde_json::to_string(&snap).unwrap();
        assert!(snap_json.contains("\"1.0000000000000007\""));
        let snap_rt: EditSnapshot = serde_json::from_str(&snap_json).unwrap();
        assert_eq!(snap_rt, snap);

        let req = RedisUpdateRequest {
            db: 0,
            key_id,
            token,
            op: RedisWriteOp::ZsetAdd {
                entries: vec![
                    RedisZsetEntry { member: "keep".into(), score: "1.0000000000000007".into() },
                    RedisZsetEntry { member: "other".into(), score: "3.5".into() },
                ],
            },
            confirm_nonce: None,
        };
        let req_json = serde_json::to_string(&req).unwrap();
        let req_rt: RedisUpdateRequest = serde_json::from_str(&req_json).unwrap();
        assert_eq!(req_rt, req);

        // Untouched member `keep` must NOT be emitted in ZADD.
        let current = vec![
            (b"keep".to_vec(), b"1.0000000000000007".to_vec()),
            (b"other".to_vec(), b"2".to_vec()),
        ];
        let RedisWriteOp::ZsetAdd { entries } = &req_rt.op else { panic!("expected ZsetAdd") };
        let diff = plan_zset_diff(&current, entries);
        assert_eq!(diff.to_add_or_update, vec![("3.5", b"other".as_slice())]);
        assert_eq!(diff.expected_added, 0);
        assert!(diff.to_remove.is_empty());

        // ZSCAN parser preserves raw ASCII decimal score bytes verbatim.
        let zscan_raw = RValue::Array(vec![
            RValue::BulkString(b"0".to_vec()),
            RValue::Array(vec![
                RValue::BulkString(b"keep".to_vec()),
                RValue::BulkString(b"1.0000000000000007".to_vec()),
            ]),
        ]);
        let (cursor, page) = parse_kv_scan_page(zscan_raw, "ZSCAN").unwrap();
        assert_eq!(cursor, 0);
        assert_eq!(page, vec![(b"keep".to_vec(), b"1.0000000000000007".to_vec())]);
    }

    #[test]
    fn nonce_peek_does_not_consume() {
        let store = NonceStore::default();
        let t0 = Instant::now();
        let intent = store.issue_at("s1".into(), 0, "k".into(), RedisWriteOpKind::HashSet, t0);
        assert!(store.peek_at(Some(&intent.nonce), "s1", 0, "k", RedisWriteOpKind::HashSet, t0).is_ok());
        assert!(matches!(
            store.peek_at(Some(&intent.nonce), "s1", 0, "k", RedisWriteOpKind::SetAdd, t0),
            Err(RedisEditError::ConfirmationRequired { .. })
        ));
        // Still intact for final atomic consume.
        store.consume_at(Some(&intent.nonce), "s1", 0, "k", RedisWriteOpKind::HashSet, t0).unwrap();
        assert!(matches!(
            store.peek_at(Some(&intent.nonce), "s1", 0, "k", RedisWriteOpKind::HashSet, t0),
            Err(RedisEditError::ConfirmationRequired { .. })
        ));
    }
}
