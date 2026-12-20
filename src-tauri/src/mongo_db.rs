//! MongoDB: browse databases / collections, find with filter / sort / projection,
//! edit documents by `_id`, and a small mongo-shell-style console.
//!
//! Documents travel to the UI as relaxed Extended JSON (`{"$oid": …}`, `{"$date": …}`)
//! and come back the same way, so ObjectIds and dates survive an edit.

use std::collections::HashSet;
use std::str::FromStr;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use futures::TryStreamExt;
use mongodb::bson::{doc, oid::ObjectId, Bson, Decimal128, Document, JavaScriptCodeWithScope};
use mongodb::options::{ClientOptions, FindOptions};
use mongodb::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::store::ConnectionConfig;

const MAX_DOCS: i64 = 1000;
const MAX_JSON_DEPTH: usize = 256;
const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const DECIMAL128_MAX_SIGNIFICAND_DIGITS: usize = 34;
const DECIMAL128_MAX_SCI_EXP: i64 = 6144;
const DECIMAL128_MIN_QUANTUM: i64 = -6176;
const DECIMAL128_MAX_QUANTUM: i64 = 6111;

/// IPC payload for MongoDB insert/replace: prefers raw lossless JSON text so
/// numbers, escapes, and duplicate keys are never mangled by JS/serde_json::Value.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum MongoDocInput {
    RawJson(String),
    Value(Value),
}

impl From<String> for MongoDocInput {
    fn from(raw: String) -> Self {
        Self::RawJson(raw)
    }
}

impl From<Value> for MongoDocInput {
    fn from(value: Value) -> Self {
        Self::Value(value)
    }
}

pub struct MongoConn {
    client: Client,
    pub default_db: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindPage {
    pub docs: Vec<Value>,
    pub has_more: bool,
    pub elapsed_ms: u64,
}

/// What the console returns: documents for queries, a plain value otherwise.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellResult {
    pub kind: String,
    pub docs: Vec<Value>,
    pub value: Option<Value>,
    pub elapsed_ms: u64,
    /// When the console switched database with `use x`.
    pub db: Option<String>,
}

/// The driver's Display repeats the whole error chain; keep the server's message.
pub fn short_err(e: &mongodb::error::Error) -> String {
    let full = e.to_string();
    let re = regex_lite::Regex::new(r"Error code (\d+) \((\w+)\): ([^,]+)").unwrap();
    if let Some(c) = re.captures(&full) {
        return format!("{} ({} {})", c[3].trim_end_matches('.'), &c[2], &c[1]);
    }
    full.split(", labels:").next().unwrap_or(&full).replace("Kind: ", "")
}

fn enc(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Serialize BSON for the WebView using JS-safe relaxed Extended JSON:
/// Int64 values outside JS safe integer range (`±9007199254740991`) become
/// `{"$numberLong": "..."}` and `-0.0` becomes `{"$numberDouble": "-0.0"}`,
/// while Decimal128 stays `{"$numberDecimal": "..."}` so round-trip edits lose zero precision.
pub fn bson_to_json(b: Bson) -> Value {
    match b {
        Bson::Int64(n) if n.unsigned_abs() > JS_MAX_SAFE_INTEGER => {
            serde_json::json!({ "$numberLong": n.to_string() })
        }
        Bson::Double(f) if f == 0.0 && f.is_sign_negative() => {
            serde_json::json!({ "$numberDouble": "-0.0" })
        }
        Bson::Document(doc) => {
            let mut map = serde_json::Map::with_capacity(doc.len());
            for (k, v) in doc {
                map.insert(k, bson_to_json(v));
            }
            Value::Object(map)
        }
        Bson::Array(arr) => Value::Array(arr.into_iter().map(bson_to_json).collect()),
        Bson::JavaScriptCodeWithScope(js) => serde_json::json!({
            "$code": js.code,
            "$scope": bson_to_json(Bson::Document(js.scope)),
        }),
        other => other.into_relaxed_extjson(),
    }
}

pub fn to_json(d: Document) -> Value {
    bson_to_json(Bson::Document(d))
}

#[derive(Debug, PartialEq, Eq)]
enum CanonicalDecimal {
    Zero { neg: bool },
    NonZero { neg: bool, sig: String, q: i64 },
}

fn parse_canonical_decimal(raw: &str) -> Result<CanonicalDecimal> {
    let bytes = raw.as_bytes();
    if bytes.is_empty() {
        bail!("number exceeds MongoDB Decimal128 lossless range: {raw}");
    }
    let mut i = 0;
    let mut neg = false;
    if bytes[i] == b'-' {
        neg = true;
        i += 1;
    } else if bytes[i] == b'+' {
        i += 1;
    }
    let rest = &raw[i..];
    let (mantissa, exp_str) = match rest.find(['e', 'E']) {
        Some(idx) => (&rest[..idx], Some(&rest[idx + 1..])),
        None => (rest, None),
    };
    let (int_part, frac_part) = match mantissa.find('.') {
        Some(idx) => (&mantissa[..idx], &mantissa[idx + 1..]),
        None => (mantissa, ""),
    };
    if int_part.is_empty() && frac_part.is_empty() {
        bail!("number exceeds MongoDB Decimal128 lossless range: {raw}");
    }
    if !int_part.bytes().all(|b| b.is_ascii_digit()) || !frac_part.bytes().all(|b| b.is_ascii_digit()) {
        bail!("number exceeds MongoDB Decimal128 lossless range: {raw}");
    }

    let exp: i64 = if let Some(es) = exp_str {
        if es.is_empty() {
            bail!("number exceeds MongoDB Decimal128 lossless range: {raw}");
        }
        let (exp_neg, digits) = if let Some(d) = es.strip_prefix('-') {
            (true, d)
        } else if let Some(d) = es.strip_prefix('+') {
            (false, d)
        } else {
            (false, es)
        };
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            bail!("number exceeds MongoDB Decimal128 lossless range: {raw}");
        }
        let trimmed = digits.trim_start_matches('0');
        if trimmed.len() > 6 {
            bail!("number exceeds MongoDB Decimal128 lossless range: {raw}");
        }
        let mag: i64 = if trimmed.is_empty() { 0 } else { trimmed.parse()? };
        if exp_neg { -mag } else { mag }
    } else {
        0
    };

    let mut all_digits = String::with_capacity(int_part.len() + frac_part.len());
    all_digits.push_str(int_part);
    all_digits.push_str(frac_part);

    let Some(first_nz) = all_digits.bytes().position(|b| b != b'0') else {
        let q = exp - frac_part.len() as i64;
        if !(DECIMAL128_MIN_QUANTUM..=DECIMAL128_MAX_QUANTUM).contains(&q) {
            bail!("number exceeds MongoDB Decimal128 lossless range: {raw}");
        }
        return Ok(CanonicalDecimal::Zero { neg });
    };

    let trimmed_leading = &all_digits[first_nz..];
    let sig_min = trimmed_leading.trim_end_matches('0');
    if sig_min.len() > DECIMAL128_MAX_SIGNIFICAND_DIGITS {
        bail!("number exceeds MongoDB Decimal128 lossless range: {raw}");
    }
    let trailing_zeros = (trimmed_leading.len() - sig_min.len()) as i64;
    let q_max = exp - frac_part.len() as i64 + trailing_zeros;
    let sci_exp = q_max + sig_min.len() as i64 - 1;
    if sci_exp > DECIMAL128_MAX_SCI_EXP || q_max < DECIMAL128_MIN_QUANTUM {
        bail!("number exceeds MongoDB Decimal128 lossless range: {raw}");
    }
    Ok(CanonicalDecimal::NonZero {
        neg,
        sig: sig_min.to_string(),
        q: q_max,
    })
}

fn parse_decimal128_lossless(raw: &str) -> Result<Decimal128> {
    let expected = parse_canonical_decimal(raw)?;
    let dec = Decimal128::from_str(raw)
        .map_err(|_| anyhow::anyhow!("number exceeds MongoDB Decimal128 lossless range: {raw}"))?;
    let roundtrip = dec.to_string();
    let actual = parse_canonical_decimal(&roundtrip)
        .map_err(|_| anyhow::anyhow!("number exceeds MongoDB Decimal128 lossless range: {raw}"))?;
    if actual != expected {
        bail!("number exceeds MongoDB Decimal128 lossless range: {raw}");
    }
    Ok(dec)
}

fn parse_lossless_number(raw: &str) -> Result<Bson> {
    let has_dot = raw.contains('.');
    let has_exp = raw.contains(['e', 'E']);
    if !has_dot && !has_exp {
        if raw == "-0" {
            return parse_decimal128_lossless(raw).map(Bson::Decimal128);
        }
        if let Ok(n) = raw.parse::<i32>() {
            return Ok(Bson::Int32(n));
        }
        if let Ok(n) = raw.parse::<i64>() {
            return Ok(Bson::Int64(n));
        }
        return parse_decimal128_lossless(raw).map(Bson::Decimal128);
    }

    if !has_exp {
        if let Ok(f) = raw.parse::<f64>() {
            if f.is_finite() && serde_json::to_string(&f).ok().as_deref() == Some(raw) {
                return Ok(Bson::Double(f));
            }
        }
    }

    parse_decimal128_lossless(raw).map(Bson::Decimal128)
}

fn maybe_convert_extjson(doc: Document) -> Result<Bson> {
    if doc.len() == 1 {
        if let Some((key, val)) = doc.iter().next() {
            match key.as_str() {
                "$oid" => {
                    let s = val.as_str().context("document: invalid $oid")?;
                    return Ok(Bson::ObjectId(ObjectId::parse_str(s).context("document: invalid $oid")?));
                }
                "$numberLong" => {
                    let s = val.as_str().context("document: invalid $numberLong")?;
                    return Ok(Bson::Int64(s.parse::<i64>().context("document: invalid $numberLong")?));
                }
                "$numberInt" => {
                    let s = val.as_str().context("document: invalid $numberInt")?;
                    return Ok(Bson::Int32(s.parse::<i32>().context("document: invalid $numberInt")?));
                }
                "$numberDecimal" => {
                    let s = val.as_str().context("document: invalid $numberDecimal")?;
                    if s.eq_ignore_ascii_case("NaN")
                        || s.eq_ignore_ascii_case("Infinity")
                        || s.eq_ignore_ascii_case("+Infinity")
                        || s.eq_ignore_ascii_case("-Infinity")
                    {
                        return Ok(Bson::Decimal128(
                            Decimal128::from_str(s).context("document: invalid $numberDecimal")?,
                        ));
                    }
                    return Ok(Bson::Decimal128(parse_decimal128_lossless(s)?));
                }
                "$numberDouble" => {
                    let s = val.as_str().context("document: invalid $numberDouble")?;
                    let f = match s {
                        "NaN" => f64::NAN,
                        "Infinity" | "+Infinity" => f64::INFINITY,
                        "-Infinity" => f64::NEG_INFINITY,
                        _ => s.parse::<f64>().context("document: invalid $numberDouble")?,
                    };
                    return Ok(Bson::Double(f));
                }
                "$code" => {
                    let s = val.as_str().context("document: invalid $code")?;
                    return Ok(Bson::JavaScriptCode(s.to_string()));
                }
                "$date"
                | "$binary"
                | "$regularExpression"
                | "$timestamp"
                | "$uuid"
                | "$symbol"
                | "$minKey"
                | "$maxKey"
                | "$undefined"
                | "$dbPointer" => {
                    let v = bson_to_json(Bson::Document(doc));
                    return Bson::try_from(v).context("document: not valid Extended JSON");
                }
                _ => {}
            }
        }
    } else if doc.len() == 2 {
        if doc.contains_key("$code") && doc.contains_key("$scope") {
            let code = doc
                .get_str("$code")
                .context("document: invalid $code")?
                .to_string();
            let scope = doc
                .get_document("$scope")
                .context("document: invalid $scope")?
                .clone();
            return Ok(Bson::JavaScriptCodeWithScope(JavaScriptCodeWithScope { code, scope }));
        }
        if (doc.contains_key("$regex") && doc.contains_key("$options"))
            || (doc.contains_key("$binary") && doc.contains_key("$type"))
        {
            let v = bson_to_json(Bson::Document(doc));
            return Bson::try_from(v).context("document: not valid Extended JSON");
        }
    }
    Ok(Bson::Document(doc))
}

struct LosslessJsonParser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> LosslessJsonParser<'a> {
    fn new(src: &'a str) -> Self {
        Self { src, bytes: src.as_bytes(), pos: 0 }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn skip_ws(&mut self) {
        while let Some(b' ' | b'\t' | b'\n' | b'\r') = self.peek() {
            self.pos += 1;
        }
    }

    fn parse_root_doc(&mut self) -> Result<Document> {
        self.skip_ws();
        let val = self.parse_value(0)?;
        self.skip_ws();
        if self.pos != self.bytes.len() {
            bail!("invalid JSON syntax: trailing characters");
        }
        match val {
            Bson::Document(doc) => Ok(doc),
            _ => bail!("document must be a JSON object"),
        }
    }

    fn parse_value(&mut self, depth: usize) -> Result<Bson> {
        if depth > MAX_JSON_DEPTH {
            bail!("invalid JSON syntax: nesting depth exceeds {MAX_JSON_DEPTH}");
        }
        self.skip_ws();
        match self.peek() {
            Some(b'{') => self.parse_object(depth + 1),
            Some(b'[') => self.parse_array(depth + 1),
            Some(b'"') => self.parse_string().map(Bson::String),
            Some(b'-' | b'0'..=b'9') => self.parse_number(),
            Some(b't') if self.src[self.pos..].starts_with("true") => {
                self.pos += 4;
                Ok(Bson::Boolean(true))
            }
            Some(b'f') if self.src[self.pos..].starts_with("false") => {
                self.pos += 5;
                Ok(Bson::Boolean(false))
            }
            Some(b'n') if self.src[self.pos..].starts_with("null") => {
                self.pos += 4;
                Ok(Bson::Null)
            }
            _ => bail!("invalid JSON syntax"),
        }
    }

    fn parse_hex4(&mut self) -> Result<u16> {
        if self.pos + 4 > self.bytes.len() {
            bail!("invalid JSON syntax: incomplete unicode escape");
        }
        let hex = &self.src[self.pos..self.pos + 4];
        if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            bail!("invalid JSON syntax: invalid unicode escape");
        }
        self.pos += 4;
        u16::from_str_radix(hex, 16).map_err(|_| anyhow::anyhow!("invalid JSON syntax: invalid unicode escape"))
    }

    fn parse_string(&mut self) -> Result<String> {
        if self.peek() != Some(b'"') {
            bail!("invalid JSON syntax: expected string");
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b < 0x20 {
                bail!("invalid JSON syntax: unescaped control character in string");
            }
            if b == b'\\' {
                self.pos += 1;
                let Some(esc) = self.peek() else {
                    bail!("invalid JSON syntax: unterminated escape");
                };
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let u1 = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&u1) {
                            if self.pos + 2 > self.bytes.len()
                                || self.bytes[self.pos] != b'\\'
                                || self.bytes[self.pos + 1] != b'u'
                            {
                                bail!("invalid JSON syntax: unpaired UTF-16 surrogate");
                            }
                            self.pos += 2;
                            let u2 = self.parse_hex4()?;
                            if !(0xDC00..=0xDFFF).contains(&u2) {
                                bail!("invalid JSON syntax: unpaired UTF-16 surrogate");
                            }
                            let cp = 0x10000 + (((u1 as u32 - 0xD800) << 10) | (u2 as u32 - 0xDC00));
                            out.push(char::from_u32(cp).context("invalid unicode scalar")?);
                        } else if (0xDC00..=0xDFFF).contains(&u1) {
                            bail!("invalid JSON syntax: unpaired UTF-16 surrogate");
                        } else {
                            out.push(char::from_u32(u1 as u32).context("invalid unicode scalar")?);
                        }
                    }
                    _ => bail!("invalid JSON syntax: invalid escape sequence"),
                }
            } else {
                let ch = self.src[self.pos..].chars().next().context("invalid UTF-8")?;
                out.push(ch);
                self.pos += ch.len_utf8();
            }
        }
        bail!("invalid JSON syntax: unterminated string")
    }

    fn parse_number(&mut self) -> Result<Bson> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                self.pos += 1;
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => bail!("invalid JSON syntax: invalid number"),
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                bail!("invalid JSON syntax: invalid fractional number");
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                bail!("invalid JSON syntax: invalid exponent");
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        let raw = &self.src[start..self.pos];
        parse_lossless_number(raw)
    }

    fn parse_object(&mut self, depth: usize) -> Result<Bson> {
        self.pos += 1; // '{'
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(Bson::Document(Document::new()));
        }
        let mut doc = Document::new();
        let mut seen = HashSet::new();
        loop {
            self.skip_ws();
            if self.peek() != Some(b'"') {
                bail!("invalid JSON syntax: expected object key");
            }
            let key = self.parse_string()?;
            if !seen.insert(key.clone()) {
                bail!("duplicate JSON key: {key:?}");
            }
            self.skip_ws();
            if self.peek() != Some(b':') {
                bail!("invalid JSON syntax: expected ':'");
            }
            self.pos += 1;
            let val = self.parse_value(depth)?;
            doc.insert(key, val);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    break;
                }
                _ => bail!("invalid JSON syntax: expected ',' or '}}'"),
            }
        }
        maybe_convert_extjson(doc)
    }

    fn parse_array(&mut self, depth: usize) -> Result<Bson> {
        self.pos += 1; // '['
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(Bson::Array(Vec::new()));
        }
        let mut arr = Vec::new();
        loop {
            arr.push(self.parse_value(depth)?);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    break;
                }
                _ => bail!("invalid JSON syntax: expected ',' or ']'"),
            }
        }
        Ok(Bson::Array(arr))
    }
}

/// Strictly parse raw RFC 8259 JSON text into a BSON Document without routing
/// through `serde_json::Value`: rejects duplicate keys (at any depth, including
/// escape-equivalent keys), rejects non-object roots, preserves full Int64 /
/// Decimal128 precision, and converts Extended JSON wrappers accurately.
pub fn parse_lossless_mongo_doc(raw: &str) -> Result<Document> {
    LosslessJsonParser::new(raw).parse_root_doc()
}

pub fn parse_mongo_doc_input(input: MongoDocInput) -> Result<Document> {
    match input {
        MongoDocInput::RawJson(raw) => parse_lossless_mongo_doc(&raw),
        MongoDocInput::Value(Value::Object(map)) => to_doc(Value::Object(map), "document"),
        MongoDocInput::Value(_) => bail!("document must be a JSON object"),
    }
}

fn same_bson_id(a: &Bson, b: &Bson) -> bool {
    if a == b {
        return true;
    }
    match (a, b) {
        (Bson::Int32(x), Bson::Int64(y)) | (Bson::Int64(y), Bson::Int32(x)) => i64::from(*x) == *y,
        _ => false,
    }
}

/// Parse Extended JSON into a document; `what` names the field in errors.
pub fn to_doc(v: Value, what: &str) -> Result<Document> {
    match Bson::try_from(v).with_context(|| format!("{what}: not valid Extended JSON"))? {
        Bson::Document(d) => Ok(d),
        Bson::Null => Ok(Document::new()),
        other => bail!("{what} must be an object, got {other}"),
    }
}

fn opt_doc(v: Option<Value>, what: &str) -> Result<Option<Document>> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.trim().is_empty() => Ok(None),
        Some(Value::String(s)) => Ok(Some(to_doc(parse_shell_value(&s)?, what)?)),
        Some(v) => Ok(Some(to_doc(v, what)?)).map(|d| d.filter(|d: &Document| !d.is_empty())),
    }
}

fn id_filter(id: Value) -> Result<Document> {
    let id = Bson::try_from(id).context("bad _id")?;
    Ok(doc! { "_id": id })
}

/// mongo-shell helpers → Extended JSON, so json5 can parse the rest.
fn rewrite_helpers(s: &str) -> String {
    let re_oid = regex_lite::Regex::new(r#"ObjectId\(\s*["']([0-9a-fA-F]{24})["']\s*\)"#).unwrap();
    let re_date = regex_lite::Regex::new(r#"(?:ISODate|new Date)\(\s*["']([^"']+)["']\s*\)"#).unwrap();
    let re_num = regex_lite::Regex::new(r#"NumberLong\(\s*["']?(-?\d+)["']?\s*\)"#).unwrap();
    // `$$` is a literal `$` in the replacement; `${1}` is the capture.
    let s = re_oid.replace_all(s, r#"{"$$oid":"${1}"}"#);
    let s = re_date.replace_all(&s, r#"{"$$date":"${1}"}"#);
    re_num.replace_all(&s, r#"{"$$numberLong":"${1}"}"#).into_owned()
}

/// Relaxed JSON (unquoted keys, single quotes, trailing commas) plus shell helpers.
pub fn parse_shell_value(s: &str) -> Result<Value> {
    json5::from_str::<Value>(&rewrite_helpers(s)).map_err(|e| anyhow::anyhow!("cannot parse {s:?}: {e}"))
}

async fn connection_options(cfg: &ConnectionConfig, host: &str, port: u16, password: Option<String>, tunnelled: bool) -> Result<ClientOptions> {
        let raw = cfg.host.trim();
        let is_uri = raw.starts_with("mongodb://") || raw.starts_with("mongodb+srv://");
        let uri = if is_uri && !tunnelled {
            raw.to_string()
        } else {
            let auth = match (cfg.user.trim(), password.as_deref().filter(|p| !p.is_empty())) {
                ("", _) => String::new(),
                (u, Some(p)) => format!("{}:{}@", enc(u), enc(p)),
                (u, None) => format!("{}@", enc(u)),
            };
            let mut opts = cfg.options.trim().trim_start_matches('?').to_string();
            // A tunnel exposes one member; do not follow replica-set discovery to hosts we cannot reach.
            if tunnelled && !opts.to_lowercase().contains("directconnection=") {
                opts = if opts.is_empty() { "directConnection=true".into() } else { format!("{opts}&directConnection=true") };
            }
            format!("mongodb://{auth}{host}:{}/{}?{opts}", if port == 0 { 27017 } else { port }, enc(cfg.database.trim()))
        };
        let mut options = ClientOptions::parse(&uri).await.context("invalid MongoDB connection settings")?;
        if is_uri && !tunnelled {
            if !cfg.user.trim().is_empty() || password.as_ref().is_some_and(|p| !p.is_empty()) {
                let cred = options.credential.get_or_insert_with(Default::default);
                if !cfg.user.trim().is_empty() { cred.username = Some(cfg.user.trim().to_string()); }
                if let Some(p) = password.filter(|p| !p.is_empty()) { cred.password = Some(p); }
            }
        }
        options.app_name = Some("DBDock".into());
        options.server_selection_timeout = Some(Duration::from_secs(12));
        options.connect_timeout = Some(Duration::from_secs(12));
        Ok(options)
}

impl MongoConn {
    pub async fn connect(cfg: &ConnectionConfig, host: &str, port: u16, password: Option<String>, tunnelled: bool) -> Result<Self> {
        let options = connection_options(cfg, host, port, password, tunnelled).await?;
        let default_db = options.default_database.clone().filter(|d| !d.is_empty()).unwrap_or_else(|| "admin".into());
        let client = Client::with_options(options)?;
        client
            .database("admin")
            .run_command(doc! { "ping": 1 })
            .await
            .map_err(|e| anyhow::anyhow!("MongoDB: {}", short_err(&e)))?;
        Ok(Self { client, default_db })
    }

    pub async fn version(&self) -> Result<String> {
        let info = self.client.database("admin").run_command(doc! { "buildInfo": 1 }).await?;
        Ok(format!("MongoDB {}", info.get_str("version").unwrap_or("?")))
    }

    /// All databases when allowed; otherwise just the one from the connection.
    pub async fn databases(&self) -> Result<Vec<String>> {
        match self.client.list_database_names().await {
            Ok(mut v) => {
                if !v.contains(&self.default_db) && self.default_db != "admin" {
                    v.push(self.default_db.clone());
                }
                v.sort();
                Ok(v)
            }
            Err(_) => Ok(vec![self.default_db.clone()]),
        }
    }

    pub async fn collections(&self, db: &str) -> Result<Vec<String>> {
        let mut v = self.client.database(db).list_collection_names().await?;
        v.sort();
        Ok(v)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn find(
        &self,
        db: &str,
        coll: &str,
        filter: Option<Value>,
        sort: Option<Value>,
        projection: Option<Value>,
        skip: u64,
        limit: i64,
    ) -> Result<FindPage> {
        let started = std::time::Instant::now();
        let limit = limit.clamp(1, MAX_DOCS);
        let opts = FindOptions::builder()
            .sort(opt_doc(sort, "sort")?)
            .projection(opt_doc(projection, "projection")?)
            .skip(skip)
            .limit(limit + 1)
            .build();
        let mut cur = self
            .client
            .database(db)
            .collection::<Document>(coll)
            .find(opt_doc(filter, "filter")?.unwrap_or_default())
            .with_options(opts)
            .await?;
        let mut docs = Vec::new();
        while let Some(d) = cur.try_next().await? {
            docs.push(to_json(d));
        }
        let has_more = docs.len() as i64 > limit;
        docs.truncate(limit as usize);
        Ok(FindPage { docs, has_more, elapsed_ms: started.elapsed().as_millis() as u64 })
    }

    pub async fn count(&self, db: &str, coll: &str, filter: Option<Value>) -> Result<u64> {
        let c = self.client.database(db).collection::<Document>(coll);
        Ok(match opt_doc(filter, "filter")? {
            None => c.estimated_document_count().await?,
            Some(f) => c.count_documents(f).await?,
        })
    }

    pub async fn insert(&self, db: &str, coll: &str, doc: impl Into<MongoDocInput>) -> Result<Value> {
        let parsed = parse_mongo_doc_input(doc.into())?;
        let r = self.client.database(db).collection::<Document>(coll).insert_one(parsed).await?;
        Ok(bson_to_json(r.inserted_id))
    }

    /// Replace one document by `_id`; fails unless exactly one matched.
    pub async fn replace(&self, db: &str, coll: &str, id: Value, doc: impl Into<MongoDocInput>) -> Result<()> {
        let mut d = parse_mongo_doc_input(doc.into())?;
        let filter = id_filter(id)?;
        match (d.get("_id"), filter.get("_id")) {
            (Some(new), Some(expected)) if !same_bson_id(new, expected) => {
                bail!("_id cannot be changed; insert a new document instead")
            }
            _ => {
                d.remove("_id");
            }
        }
        let r = self.client.database(db).collection::<Document>(coll).replace_one(filter, d).await?;
        if r.matched_count != 1 {
            bail!("document not found (deleted elsewhere?)");
        }
        Ok(())
    }

    pub async fn delete(&self, db: &str, coll: &str, ids: Vec<Value>) -> Result<u64> {
        let ids: Vec<Bson> = ids.into_iter().map(Bson::try_from).collect::<Result<_, _>>().context("bad _id")?;
        let r = self.client.database(db).collection::<Document>(coll).delete_many(doc! { "_id": { "$in": ids } }).await?;
        Ok(r.deleted_count)
    }

    pub async fn indexes(&self, db: &str, coll: &str) -> Result<Vec<Value>> {
        let mut cur = self.client.database(db).collection::<Document>(coll).list_indexes().await?;
        let mut out = Vec::new();
        while let Some(ix) = cur.try_next().await? {
            out.push(serde_json::to_value(&ix).unwrap_or(Value::Null));
        }
        Ok(out)
    }

    async fn collect(cur: mongodb::Cursor<Document>) -> Result<Vec<Value>> {
        let docs: Vec<Document> = cur.try_collect().await?;
        Ok(docs.into_iter().take(MAX_DOCS as usize).map(to_json).collect())
    }

    /// A subset of mongo-shell syntax: `show dbs|collections`, `use x`,
    /// `db.runCommand({...})`, and `db.coll.method(args)` for find (with chained
    /// sort / limit / skip), findOne, aggregate, countDocuments, distinct,
    /// insertOne/Many, updateOne/Many, replaceOne, deleteOne/Many.
    pub async fn shell(&self, db: &str, line: &str) -> Result<ShellResult> {
        let started = std::time::Instant::now();
        let line = line.trim().trim_end_matches(';').trim();
        let done = |kind: &str, docs: Vec<Value>, value: Option<Value>, db: Option<String>| ShellResult {
            kind: kind.into(),
            docs,
            value,
            elapsed_ms: started.elapsed().as_millis() as u64,
            db,
        };
        let lower = line.to_ascii_lowercase();
        if lower == "show dbs" || lower == "show databases" {
            return Ok(done("value", vec![], Some(serde_json::json!(self.databases().await?)), None));
        }
        if lower == "show collections" || lower == "show tables" {
            return Ok(done("value", vec![], Some(serde_json::json!(self.collections(db).await?)), None));
        }
        if let Some(name) = line.strip_prefix("use ") {
            return Ok(done("value", vec![], Some(Value::String(format!("switched to db {}", name.trim()))), Some(name.trim().to_string())));
        }
        let database = self.client.database(db);
        if let Some(rest) = line.strip_prefix("db.runCommand(").and_then(|r| r.strip_suffix(')')) {
            let cmd = to_doc(parse_shell_value(rest)?, "command")?;
            let r = database.run_command(cmd).await?;
            return Ok(done("value", vec![], Some(to_json(r)), None));
        }
        let Some(rest) = line.strip_prefix("db.") else {
            bail!("expected db.<collection>.<method>(...), db.runCommand({{...}}), show dbs, show collections or use <db>");
        };
        let calls = split_calls(rest)?;
        let Some((coll, first)) = calls.first().and_then(|(head, args)| {
            let (c, m) = head.rsplit_once('.')?;
            Some((c.to_string(), (m.to_string(), args.clone())))
        }) else {
            bail!("expected db.<collection>.<method>(...)");
        };
        let coll = coll.trim_start_matches("getCollection(").trim_matches(|c| c == '"' || c == '\'' || c == ')').to_string();
        let c = database.collection::<Document>(&coll);
        let args = |a: &str| -> Result<Vec<Value>> {
            if a.trim().is_empty() {
                return Ok(vec![]);
            }
            match parse_shell_value(&format!("[{a}]"))? {
                Value::Array(v) => Ok(v),
                v => Ok(vec![v]),
            }
        };
        let arg_doc = |v: &[Value], i: usize, what: &str| -> Result<Document> { v.get(i).cloned().map(|x| to_doc(x, what)).transpose().map(|d| d.unwrap_or_default()) };
        let (method, a) = first;
        let a = args(&a)?;
        Ok(match method.as_str() {
            "find" => {
                let mut opts = FindOptions::builder().limit(Some(200)).build();
                if let Some(p) = a.get(1) {
                    opts.projection = Some(to_doc(p.clone(), "projection")?);
                }
                for (m, ca) in calls.iter().skip(1) {
                    let ca = args(ca)?;
                    match m.as_str() {
                        "sort" => opts.sort = Some(arg_doc(&ca, 0, "sort")?),
                        "limit" => opts.limit = ca.first().and_then(Value::as_i64).map(|n| n.min(MAX_DOCS)),
                        "skip" => opts.skip = ca.first().and_then(Value::as_u64),
                        "pretty" | "toArray" => {}
                        other => bail!("unsupported cursor method .{other}()"),
                    }
                }
                let cur = c.find(arg_doc(&a, 0, "filter")?).with_options(opts).await?;
                done("docs", Self::collect(cur).await?, None, None)
            }
            "findOne" => {
                let d = c.find_one(arg_doc(&a, 0, "filter")?).await?;
                done("docs", d.into_iter().map(to_json).collect(), None, None)
            }
            "aggregate" => {
                let pipeline: Vec<Document> = match a.first() {
                    Some(Value::Array(stages)) => stages.iter().cloned().map(|s| to_doc(s, "stage")).collect::<Result<_>>()?,
                    _ => bail!("aggregate expects an array of stages"),
                };
                let cur = c.aggregate(pipeline).await?;
                done("docs", Self::collect(cur).await?, None, None)
            }
            "countDocuments" | "count" => done("value", vec![], Some(serde_json::json!(c.count_documents(arg_doc(&a, 0, "filter")?).await?)), None),
            "estimatedDocumentCount" => done("value", vec![], Some(serde_json::json!(c.estimated_document_count().await?)), None),
            "distinct" => {
                let field = a.first().and_then(Value::as_str).context("distinct expects a field name")?;
                let v = c.distinct(field, arg_doc(&a, 1, "filter")?).await?;
                done("value", vec![], Some(Value::Array(v.into_iter().map(bson_to_json).collect())), None)
            }
            "insertOne" => {
                let r = c.insert_one(arg_doc(&a, 0, "document")?).await?;
                done("value", vec![], Some(serde_json::json!({ "insertedId": bson_to_json(r.inserted_id) })), None)
            }
            "insertMany" => {
                let docs: Vec<Document> = match a.first() {
                    Some(Value::Array(v)) => v.iter().cloned().map(|d| to_doc(d, "document")).collect::<Result<_>>()?,
                    _ => bail!("insertMany expects an array"),
                };
                let r = c.insert_many(docs).await?;
                done("value", vec![], Some(serde_json::json!({ "insertedCount": r.inserted_ids.len() })), None)
            }
            "updateOne" | "updateMany" => {
                let (f, u) = (arg_doc(&a, 0, "filter")?, arg_doc(&a, 1, "update")?);
                let r = if method == "updateOne" { c.update_one(f, u).await? } else { c.update_many(f, u).await? };
                done("value", vec![], Some(serde_json::json!({ "matchedCount": r.matched_count, "modifiedCount": r.modified_count })), None)
            }
            "replaceOne" => {
                let r = c.replace_one(arg_doc(&a, 0, "filter")?, arg_doc(&a, 1, "replacement")?).await?;
                done("value", vec![], Some(serde_json::json!({ "matchedCount": r.matched_count, "modifiedCount": r.modified_count })), None)
            }
            "deleteOne" | "deleteMany" => {
                let f = arg_doc(&a, 0, "filter")?;
                let r = if method == "deleteOne" { c.delete_one(f).await? } else { c.delete_many(f).await? };
                done("value", vec![], Some(serde_json::json!({ "deletedCount": r.deleted_count })), None)
            }
            "getIndexes" => done("docs", self.indexes(db, &coll).await?, None, None),
            other => bail!("unsupported method .{other}()"),
        })
    }
}

/// `users.find({a: 1}).sort({b: -1}).limit(5)` → [("users.find", "{a: 1}"), ("sort", "{b: -1}"), ("limit", "5")],
/// respecting nested brackets and quoted strings.
fn split_calls(s: &str) -> Result<Vec<(String, String)>> {
    let mut out = Vec::new();
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let start = i;
        while i < chars.len() && chars[i] != '(' {
            i += 1;
        }
        if i >= chars.len() {
            bail!("missing '(' after {:?}", chars[start..].iter().collect::<String>());
        }
        let name: String = chars[start..i].iter().collect::<String>().trim().trim_start_matches('.').to_string();
        i += 1;
        let arg_start = i;
        let (mut depth, mut quote) = (1, None::<char>);
        while i < chars.len() {
            let ch = chars[i];
            match quote {
                Some(_) if ch == '\\' => i += 1,
                Some(q) if ch == q => quote = None,
                Some(_) => {}
                None => match ch {
                    '"' | '\'' => quote = Some(ch),
                    '(' | '{' | '[' => depth += 1,
                    ')' | '}' | ']' => {
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    _ => {}
                },
            }
            i += 1;
        }
        if depth != 0 {
            bail!("unbalanced brackets");
        }
        out.push((name, chars[arg_start..i].iter().collect()));
        i += 1;
        while i < chars.len() && (chars[i].is_whitespace() || chars[i] == '.') {
            i += 1;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn connection_options_preserve_discovery_and_override_uri_credentials() {
        let mut cfg: ConnectionConfig = serde_json::from_value(serde_json::json!({"name":"mongo", "kind":"mongodb", "host":"localhost", "user":"new"})).unwrap();
        let normal = connection_options(&cfg, "localhost", 27017, Some("pass".into()), false).await.unwrap();
        assert_ne!(normal.direct_connection, Some(true));
        let tunnel = connection_options(&cfg, "localhost", 27017, Some("pass".into()), true).await.unwrap();
        assert_eq!(tunnel.direct_connection, Some(true));
        cfg.host = "mongodb://old:oldpass@localhost/db".into();
        let uri = connection_options(&cfg, "localhost", 27017, Some("newpass".into()), false).await.unwrap();
        let cred = uri.credential.unwrap();
        assert_eq!(cred.username.as_deref(), Some("new"));
        assert_eq!(cred.password.as_deref(), Some("newpass"));
    }

    #[test]
    fn shell_parsing() {
        let c = split_calls(r#"users.find({name: "a(b)", age: {$gt: 1}}, {name: 1}).sort({_id: -1}).limit(5)"#).unwrap();
        assert_eq!(c[0].0, "users.find");
        assert_eq!(c[0].1, r#"{name: "a(b)", age: {$gt: 1}}, {name: 1}"#);
        assert_eq!((c[1].0.as_str(), c[2].0.as_str(), c[2].1.as_str()), ("sort", "limit", "5"));
        let v = parse_shell_value(r#"{_id: ObjectId("65a1b2c3d4e5f60718293a4b"), at: ISODate("2026-01-02T00:00:00Z"), n: 1,}"#).unwrap();
        let d = to_doc(v, "x").unwrap();
        assert!(matches!(d.get("_id"), Some(Bson::ObjectId(_))));
        assert!(matches!(d.get("at"), Some(Bson::DateTime(_))));
    }

    #[test]
    fn lossless_p4_sample_and_numeric_boundaries() {
        let p4 = r#"{"n":9007199254740993,"v":1.2300e+40,"s":"a\\b\"c\n\u4e2d"}"#;
        let doc = parse_lossless_mongo_doc(p4).unwrap();
        assert_eq!(doc.get("n"), Some(&Bson::Int64(9_007_199_254_740_993)));
        match doc.get("v") {
            Some(Bson::Decimal128(d)) => assert_eq!(d.to_string(), "1.2300E+40"),
            other => panic!("expected Decimal128 for 1.2300e+40, got {other:?}"),
        }
        assert_eq!(doc.get("s"), Some(&Bson::String("a\\b\"c\n中".to_string())));

        let bounds = r#"{
            "i32": 42,
            "negBig": -9007199254740993,
            "i64Max": 9223372036854775807,
            "i64Min": -9223372036854775808,
            "overI64": 99999999999999999999999999,
            "hugeExp": 1e400,
            "negZero": -0,
            "negZeroFloat": -0.0,
            "exactFloat": 1.5,
            "quarter": 0.25,
            "highPrec": 0.123456789012345678901234567890,
            "maxExp": 1e6144,
            "minSub": 1e-6176,
            "emoji": "\ud83d\ude00",
            "nested": [1, [9007199254740993, {"dec": 1.2300e+40}]]
        }"#;
        let bdoc = parse_lossless_mongo_doc(bounds).unwrap();
        assert_eq!(bdoc.get("i32"), Some(&Bson::Int32(42)));
        assert_eq!(bdoc.get("negBig"), Some(&Bson::Int64(-9_007_199_254_740_993)));
        assert_eq!(bdoc.get("i64Max"), Some(&Bson::Int64(i64::MAX)));
        assert_eq!(bdoc.get("i64Min"), Some(&Bson::Int64(i64::MIN)));
        assert_eq!(
            bdoc.get("overI64").and_then(|v| match v { Bson::Decimal128(d) => Some(d.to_string()), _ => None }).as_deref(),
            Some("99999999999999999999999999")
        );
        assert_eq!(
            bdoc.get("hugeExp").and_then(|v| match v { Bson::Decimal128(d) => Some(d.to_string()), _ => None }).as_deref(),
            Some("1E+400")
        );
        assert_eq!(
            bdoc.get("negZero").and_then(|v| match v { Bson::Decimal128(d) => Some(d.to_string()), _ => None }).as_deref(),
            Some("-0")
        );
        match bdoc.get("negZeroFloat") {
            Some(Bson::Double(f)) => assert!(*f == 0.0 && f.is_sign_negative()),
            other => panic!("expected Double(-0.0), got {other:?}"),
        }
        assert_eq!(bdoc.get("exactFloat"), Some(&Bson::Double(1.5)));
        assert_eq!(bdoc.get("quarter"), Some(&Bson::Double(0.25)));
        assert_eq!(
            bdoc.get("highPrec").and_then(|v| match v { Bson::Decimal128(d) => Some(d.to_string()), _ => None }).as_deref(),
            Some("0.123456789012345678901234567890")
        );
        assert!(matches!(bdoc.get("maxExp"), Some(Bson::Decimal128(_))));
        assert!(matches!(bdoc.get("minSub"), Some(Bson::Decimal128(_))));
        assert_eq!(bdoc.get("emoji"), Some(&Bson::String("😀".to_string())));
        let arr = bdoc.get_array("nested").unwrap();
        let inner = arr[1].as_array().unwrap();
        assert_eq!(inner[0], Bson::Int64(9_007_199_254_740_993));
        assert!(matches!(inner[1].as_document().unwrap().get("dec"), Some(Bson::Decimal128(_))));
    }

    #[test]
    fn lossless_extended_json_types() {
        let raw = r#"{
            "_id": {"$oid": "0123456789abcdef01234567"},
            "at": {"$date": "2026-01-01T00:00:00Z"},
            "big": {"$numberLong": "9007199254740993"},
            "dec": {"$numberDecimal": "1.2300e+40"},
            "i": {"$numberInt": "7"},
            "d": {"$numberDouble": "3.14"},
            "re": {"$regularExpression": {"pattern": "^abc$", "options": "i"}},
            "ts": {"$timestamp": {"t": 100, "i": 2}},
            "bin": {"$binary": {"base64": "AQID", "subType": "00"}}
        }"#;
        let doc = parse_lossless_mongo_doc(raw).unwrap();
        assert_eq!(doc.get("_id"), Some(&Bson::ObjectId(ObjectId::parse_str("0123456789abcdef01234567").unwrap())));
        assert!(matches!(doc.get("at"), Some(Bson::DateTime(_))));
        assert_eq!(doc.get("big"), Some(&Bson::Int64(9_007_199_254_740_993)));
        match doc.get("dec") {
            Some(Bson::Decimal128(d)) => assert_eq!(d.to_string(), "1.2300E+40"),
            other => panic!("expected Decimal128, got {other:?}"),
        }
        assert_eq!(doc.get("i"), Some(&Bson::Int32(7)));
        assert_eq!(doc.get("d"), Some(&Bson::Double(3.14)));
        assert!(matches!(doc.get("re"), Some(Bson::RegularExpression(_))));
        assert!(matches!(doc.get("ts"), Some(Bson::Timestamp(_))));
        assert!(matches!(doc.get("bin"), Some(Bson::Binary(_))));
    }

    #[test]
    fn lossless_rejects_duplicates_non_objects_invalid_json_and_precision_overflow() {
        // Duplicate keys (top-level, nested, array-nested, escape-equivalent)
        for dup in [
            r#"{"d":1,"d":2}"#,
            r#"{"a":{"k":1,"k":2}}"#,
            r#"{"arr":[{"k":1,"k":2}]}"#,
            r#"{"a":1,"\u0061":2}"#,
        ] {
            let err = parse_lossless_mongo_doc(dup).unwrap_err().to_string();
            assert!(err.contains("duplicate JSON key"), "expected duplicate key error for {dup}, got {err}");
        }

        // Non-object roots
        for non_obj in ["[]", "[1,2]", "123", r#""str""#, "null", "true", r#"{"$oid":"0123456789abcdef01234567"}"#] {
            let err = parse_lossless_mongo_doc(non_obj).unwrap_err().to_string();
            assert!(err.contains("document must be a JSON object"), "expected non-object error for {non_obj}, got {err}");
        }

        // Precision / exponent overflow
        for lossy in [
            r#"{"x":12345678901234567890123456789012345}"#,
            r#"{"x":0.12345678901234567890123456789012345}"#,
            r#"{"x":1e99999}"#,
            r#"{"x":1e6145}"#,
            r#"{"x":1e-6177}"#,
            r#"{"x":1.23e-6175}"#,
            r#"{"x":{"$numberDecimal":"1e99999"}}"#,
        ] {
            let err = parse_lossless_mongo_doc(lossy).unwrap_err().to_string();
            assert!(err.contains("Decimal128"), "expected Decimal128 error for {lossy}, got {err}");
        }

        // Invalid syntax / escapes / surrogates / depth
        let deep = format!("{}{}{}", r#"{"a":"#.repeat(260), "1", "}".repeat(260));
        for bad in [
            r#"{"s":"\x"}"#,
            "{\"s\":\"raw\nnewline\"}",
            r#"{"s":"\ud800"}"#,
            r#"{"s":"\udc00"}"#,
            r#"{"a":1,} "#,
            r#"{"a":1} trailing"#,
            deep.as_str(),
        ] {
            assert!(parse_lossless_mongo_doc(bad).is_err(), "expected syntax error for {bad}");
        }
    }

    #[test]
    fn read_path_preserves_unsafe_int64_decimal128_and_roundtrips_losslessly() {
        let original = doc! {
            "_id": Bson::Int64(9_007_199_254_740_993),
            "safe": Bson::Int64(42),
            "bigNeg": Bson::Int64(-9_007_199_254_740_993),
            "minI64": Bson::Int64(i64::MIN),
            "dec": Bson::Decimal128(Decimal128::from_str("1.2300e+40").unwrap()),
            "negZero": Bson::Double(-0.0),
            "nested": [Bson::Int64(9_007_199_254_740_993)],
            "text": "a\\b\"c\n中",
        };
        let wire = to_json(original.clone());
        assert_eq!(wire["_id"], serde_json::json!({ "$numberLong": "9007199254740993" }));
        assert_eq!(wire["safe"], serde_json::json!(42));
        assert_eq!(wire["bigNeg"], serde_json::json!({ "$numberLong": "-9007199254740993" }));
        assert_eq!(wire["minI64"], serde_json::json!({ "$numberLong": "-9223372036854775808" }));
        assert_eq!(wire["dec"], serde_json::json!({ "$numberDecimal": "1.2300E+40" }));
        assert_eq!(wire["negZero"], serde_json::json!({ "$numberDouble": "-0.0" }));
        assert_eq!(wire["nested"][0], serde_json::json!({ "$numberLong": "9007199254740993" }));

        // Simulate IPC string round-trip back through DocEditor -> mongo_replace
        let wire_text = serde_json::to_string_pretty(&wire).unwrap();
        let input: MongoDocInput = serde_json::from_value(Value::String(wire_text)).unwrap();
        let reparsed = parse_mongo_doc_input(input).unwrap();
        assert_eq!(reparsed.get("_id"), Some(&Bson::Int64(9_007_199_254_740_993)));
        assert_eq!(reparsed.get("bigNeg"), Some(&Bson::Int64(-9_007_199_254_740_993)));
        assert_eq!(reparsed.get("minI64"), Some(&Bson::Int64(i64::MIN)));
        assert_eq!(reparsed.get("dec"), original.get("dec"));
        match reparsed.get("negZero") {
            Some(Bson::Double(f)) => assert!(*f == 0.0 && f.is_sign_negative()),
            other => panic!("expected Double(-0.0) after roundtrip, got {other:?}"),
        }
        assert_eq!(reparsed.get("text"), original.get("text"));
        assert!(same_bson_id(&Bson::Int32(1), &Bson::Int64(1)));
        assert!(!same_bson_id(&Bson::Int64(9_007_199_254_740_993), &Bson::Int64(9_007_199_254_740_992)));
    }
}
