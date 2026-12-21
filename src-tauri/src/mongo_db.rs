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
use mongodb::bson::{doc, oid::ObjectId, Bson, DateTime, Decimal128, Document, JavaScriptCodeWithScope, RawBsonRef, RawDocument, RawDocumentBuf, Timestamp};
use mongodb::options::{ClientOptions, FindOptions};
use mongodb::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::store::ConnectionConfig;

const MAX_DOCS: i64 = 1000;
const MAX_JSON_DEPTH: usize = 256;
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

/// Serialize BSON for the WebView using JS-safe Extended JSON:
/// - All `Bson::Int64` values become `{"$numberLong": "..."}` so safe and unsafe 64-bit
///   integers alike preserve their exact BSON type and value across edit round-trips.
/// - All `Bson::Double` values become `{"$numberDouble": "..."}` using shortest round-trip
///   representation (`ryu`) so IEEE-754 bit patterns (`to_bits()`), scientific/small/integer-valued
///   doubles, `-0.0`, `NaN`, and `±Infinity` never drift through JS `JSON.parse`/`JSON.stringify`.
/// - `Bson::Int32` remains a plain JSON number; `Bson::Decimal128` remains `{"$numberDecimal": "..."}`.
pub fn bson_to_js_safe_json(b: Bson) -> Value {
    match b {
        Bson::Int64(n) => serde_json::json!({ "$numberLong": n.to_string() }),
        Bson::Double(f) => {
            let text = if f.is_nan() {
                "NaN".to_string()
            } else if f.is_infinite() {
                if f.is_sign_negative() {
                    "-Infinity".to_string()
                } else {
                    "Infinity".to_string()
                }
            } else if f == 0.0 && f.is_sign_negative() {
                "-0.0".to_string()
            } else {
                serde_json::to_string(&f).unwrap_or_else(|_| f.to_string())
            };
            serde_json::json!({ "$numberDouble": text })
        }
        Bson::Document(doc) => {
            let mut map = serde_json::Map::with_capacity(doc.len());
            for (k, v) in doc {
                map.insert(k, bson_to_js_safe_json(v));
            }
            Value::Object(map)
        }
        Bson::Array(arr) => Value::Array(arr.into_iter().map(bson_to_js_safe_json).collect()),
        Bson::JavaScriptCodeWithScope(js) => serde_json::json!({
            "$code": js.code,
            "$scope": bson_to_js_safe_json(Bson::Document(js.scope)),
        }),
        other => other.into_relaxed_extjson(),
    }
}

pub fn bson_to_json(b: Bson) -> Value {
    bson_to_js_safe_json(b)
}

pub fn to_json(d: Document) -> Value {
    bson_to_js_safe_json(Bson::Document(d))
}

// The serde Document visitor can return a scalar as soon as it sees e.g. "$date",
// even in BSON. Decode by wire type before exposing the document to the editor.
fn editor_json(raw: &RawDocument) -> Result<Value> {
    raw_json(RawBsonRef::Document(raw), 0)
}

// Bound nesting before materializing any container, including arrays and JS scopes.
fn raw_json(value: RawBsonRef<'_>, depth: usize) -> Result<Value> {
    if depth > MAX_JSON_DEPTH {
        bail!("BSON nesting depth exceeds {MAX_JSON_DEPTH}");
    }
    match value {
        RawBsonRef::Document(doc) => {
            let mut map = serde_json::Map::new();
            for field in doc {
                let (key, value) = field?;
                map.insert(key.to_owned(), raw_json(value, depth + 1)?);
            }
            Ok(Value::Object(map))
        }
        RawBsonRef::Array(array) => {
            let mut items = Vec::new();
            for item in array {
                items.push(raw_json(item?, depth + 1)?);
            }
            Ok(Value::Array(items))
        }
        RawBsonRef::JavaScriptCodeWithScope(js) => {
            let mut map = serde_json::Map::new();
            map.insert("$code".into(), Value::String(js.code.to_owned()));
            map.insert("$scope".into(), raw_json(RawBsonRef::Document(js.scope), depth + 1)?);
            Ok(Value::Object(map))
        }
        scalar => Ok(bson_to_js_safe_json(Bson::try_from(scalar)?)),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum CanonicalDecimal {
    Zero { neg: bool },
    NonZero { neg: bool, sig: String, q: i64 },
}

#[derive(Debug, PartialEq, Eq)]
enum UnboundedCanonicalDecimal {
    Zero { neg: bool },
    NonZero { neg: bool, sig: String, q: i128 },
}

fn is_zero_decimal_text(raw: &str) -> bool {
    let rest = raw
        .strip_prefix('-')
        .or_else(|| raw.strip_prefix('+'))
        .unwrap_or(raw);
    let mantissa = rest.split(['e', 'E']).next().unwrap_or("");
    let (int_part, frac_part) = match mantissa.split_once('.') {
        Some((i, f)) => (i, f),
        None => (mantissa, ""),
    };
    if int_part.is_empty() && frac_part.is_empty() {
        return false;
    }
    int_part.bytes().all(|b| b == b'0') && frac_part.bytes().all(|b| b == b'0')
}

fn parse_unbounded_canonical_decimal(raw: &str) -> Option<UnboundedCanonicalDecimal> {
    if raw.is_empty() {
        return None;
    }
    let (neg, rest) = if let Some(r) = raw.strip_prefix('-') {
        (true, r)
    } else if let Some(r) = raw.strip_prefix('+') {
        (false, r)
    } else {
        (false, raw)
    };
    let (mantissa, exp_str) = match rest.find(['e', 'E']) {
        Some(idx) => (&rest[..idx], Some(&rest[idx + 1..])),
        None => (rest, None),
    };
    let (int_part, frac_part) = match mantissa.split_once('.') {
        Some((i, f)) => (i, f),
        None => (mantissa, ""),
    };
    if int_part.is_empty() && frac_part.is_empty() {
        return None;
    }
    if !int_part.bytes().all(|b| b.is_ascii_digit()) || !frac_part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }

    let mut all_digits = String::with_capacity(int_part.len() + frac_part.len());
    all_digits.push_str(int_part);
    all_digits.push_str(frac_part);

    let Some(first_nz) = all_digits.bytes().position(|b| b != b'0') else {
        return Some(UnboundedCanonicalDecimal::Zero { neg });
    };

    let exp: i128 = if let Some(es) = exp_str {
        if es.is_empty() {
            return None;
        }
        let (exp_neg, digits) = if let Some(d) = es.strip_prefix('-') {
            (true, d)
        } else if let Some(d) = es.strip_prefix('+') {
            (false, d)
        } else {
            (false, es)
        };
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let trimmed = digits.trim_start_matches('0');
        let mag: i128 = if trimmed.is_empty() { 0 } else { trimmed.parse().ok()? };
        if exp_neg { -mag } else { mag }
    } else {
        0
    };

    let trimmed_leading = &all_digits[first_nz..];
    let sig_min = trimmed_leading.trim_end_matches('0');
    let trailing_zeros = (trimmed_leading.len() - sig_min.len()) as i128;
    let q = exp - frac_part.len() as i128 + trailing_zeros;
    Some(UnboundedCanonicalDecimal::NonZero {
        neg,
        sig: sig_min.to_string(),
        q,
    })
}

fn parse_canonical_decimal(raw: &str) -> Result<CanonicalDecimal> {
    if raw.is_empty() {
        bail!("number exceeds MongoDB Decimal128 lossless range: {raw}");
    }
    let (neg, rest) = if let Some(r) = raw.strip_prefix('-') {
        (true, r)
    } else if let Some(r) = raw.strip_prefix('+') {
        (false, r)
    } else {
        (false, raw)
    };
    let (mantissa, exp_str) = match rest.find(['e', 'E']) {
        Some(idx) => (&rest[..idx], Some(&rest[idx + 1..])),
        None => (rest, None),
    };
    let (int_part, frac_part) = match mantissa.split_once('.') {
        Some((i, f)) => (i, f),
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
            return Ok(Bson::Int32(0));
        }
        if let Ok(n) = raw.parse::<i32>() {
            return Ok(Bson::Int32(n));
        }
        if let Ok(n) = raw.parse::<i64>() {
            return Ok(Bson::Int64(n));
        }
        bail!("number {raw} cannot be stored losslessly as Int64 or Double; use {{\"$numberDecimal\": \"{raw}\"}}");
    }

    if is_zero_decimal_text(raw) {
        return Ok(Bson::Double(if raw.starts_with('-') { -0.0 } else { 0.0 }));
    }

    if let Ok(f) = raw.parse::<f64>() {
        if f.is_finite() && f != 0.0 {
            if let Ok(rt) = serde_json::to_string(&f) {
                if let (Some(a), Some(b)) = (
                    parse_unbounded_canonical_decimal(raw),
                    parse_unbounded_canonical_decimal(&rt),
                ) {
                    if a == b {
                        return Ok(Bson::Double(f));
                    }
                }
            }
        }
    }

    bail!("number {raw} cannot be stored losslessly as Int64 or Double; use {{\"$numberDecimal\": \"{raw}\"}}")
}

fn bson_to_u32(v: &Bson) -> Option<u32> {
    match v {
        Bson::Int32(n) => u32::try_from(*n).ok(),
        Bson::Int64(n) => u32::try_from(*n).ok(),
        _ => None,
    }
}

// Match wrappers before decoding their children. Otherwise, for example, a
// nested $numberInt looks indistinguishable from bare legacy date millis.
fn convert_extjson(value: &mut Bson) -> Result<()> {
    if let Bson::Document(doc) = value {
        *value = maybe_convert_extjson(std::mem::take(doc))?;
    }
    // The scope itself is a document, even when its only key is reserved.
    match value {
        Bson::Document(doc) | Bson::JavaScriptCodeWithScope(JavaScriptCodeWithScope { scope: doc, .. }) => {
            doc.iter_mut().try_for_each(|(_, v)| convert_extjson(v))
        }
        Bson::Array(items) => items.iter_mut().try_for_each(convert_extjson),
        _ => Ok(()),
    }
}

// Use the strict v2 models (deny_unknown_fields, including nested $id) only on
// wrapper candidates. Invalid shapes fall through as ordinary documents.
fn compound_wrapper(value: Value) -> Option<Bson> {
    let wrapper = Bson::try_from(value).ok()?;
    if let Bson::RegularExpression(re) = &wrapper {
        if re.pattern.contains('\0') || !re.options.chars().all(|c| "ilmsux".contains(c)) {
            return None;
        }
    }
    Some(wrapper)
}

fn maybe_convert_extjson(mut doc: Document) -> Result<Bson> {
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
                        _ => {
                            let parsed = s.parse::<f64>().context("document: invalid $numberDouble")?;
                            if !parsed.is_finite() {
                                bail!("document: $numberDouble overflows IEEE-754 double: {s}");
                            }
                            if parsed == 0.0 && !is_zero_decimal_text(s) {
                                bail!("document: $numberDouble underflows non-zero value to zero: {s}");
                            }
                            parsed
                        }
                    };
                    return Ok(Bson::Double(f));
                }
                "$date" => {
                    return match val {
                        Bson::Document(body) if body.len() == 1 && body.contains_key("$numberLong") => {
                            let ms = body.get_str("$numberLong").context("document: invalid $date")?;
                            Ok(Bson::DateTime(DateTime::from_millis(ms.parse().context("document: invalid $date")?)))
                        }
                        Bson::Document(body) if body.len() == 1 && (
                            body.contains_key("$numberInt") || body.contains_key("$numberDecimal") || body.contains_key("$numberDouble")
                        ) => bail!("document: invalid $date"),
                        Bson::Document(_) => Ok(Bson::Document(doc)),
                        Bson::Int32(ms) => Ok(Bson::DateTime(DateTime::from_millis(i64::from(*ms)))),
                        Bson::Int64(ms) => Ok(Bson::DateTime(DateTime::from_millis(*ms))),
                        Bson::String(iso) => DateTime::parse_rfc3339_str(iso)
                            .map(Bson::DateTime).context("document: invalid $date"),
                        _ => bail!("document: invalid $date"),
                    };
                }
                "$timestamp" => {
                    if let Bson::Document(ts) = val {
                        if let (2, Some(time), Some(increment)) = (
                            ts.len(), ts.get("t").and_then(bson_to_u32), ts.get("i").and_then(bson_to_u32),
                        ) {
                            return Ok(Bson::Timestamp(Timestamp { time, increment }));
                        }
                    }
                }
                "$code" => {
                    let s = val.as_str().context("document: invalid $code")?;
                    return Ok(Bson::JavaScriptCode(s.to_string()));
                }
                "$binary" | "$regularExpression" | "$dbPointer" => {
                    // Reject unrelated subtrees before serializing a wrapper candidate.
                    if let Bson::Document(body) = val
                        && body.len() == 2
                        && match key.as_str() {
                            "$binary" => body.get_str("base64").is_ok() && body.get_str("subType").is_ok(),
                            "$regularExpression" => body.get_str("pattern").is_ok() && body.get_str("options").is_ok(),
                            _ => body.get_str("$ref").is_ok() && body.get_document("$id")
                                .is_ok_and(|id| id.len() == 1 && id.get_str("$oid").is_ok()),
                        }
                        && let Some(wrapper) = compound_wrapper(serde_json::to_value(&doc)?)
                    {
                        return Ok(wrapper);
                    }
                }
                "$uuid"
                | "$symbol"
                | "$minKey"
                | "$maxKey"
                | "$undefined" => {
                    let v = bson_to_js_safe_json(Bson::Document(doc));
                    return Bson::try_from(v).context("document: not valid Extended JSON");
                }
                _ => {}
            }
        }
    } else if doc.len() == 2 {
        if let Ok(code) = doc.get_str("$code") {
            let code = code.to_owned();
            if let Ok(scope) = doc.get_document_mut("$scope") {
                return Ok(Bson::JavaScriptCodeWithScope(JavaScriptCodeWithScope {
                    code, scope: std::mem::take(scope),
                }));
            }
        }
        // Normalize only complete legacy pairs to their v2 representation.
        if let (Ok(pattern), Ok(options)) = (doc.get_str("$regex"), doc.get_str("$options")) {
            if let Some(regex) = compound_wrapper(serde_json::json!({
                "$regularExpression": { "pattern": pattern, "options": options }
            })) {
                return Ok(regex);
            }
        }
        if let (Ok(data), Ok(subtype)) = (doc.get_str("$binary"), doc.get_str("$type")) {
            if let Some(binary) = compound_wrapper(serde_json::json!({
                "$binary": { "base64": data, "subType": subtype }
            })) {
                return Ok(binary);
            }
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
        let mut val = self.parse_value(0)?;
        self.skip_ws();
        if self.pos != self.bytes.len() {
            bail!("invalid JSON syntax: trailing characters");
        }
        let was_object = matches!(val, Bson::Document(_));
        convert_extjson(&mut val)?;
        match val {
            Bson::Document(doc) => Ok(doc),
            _ if was_object => bail!("document must be a JSON object. Put the Extended JSON value inside a field."),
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
            Some(b't') if self.bytes.get(self.pos..).is_some_and(|s| s.starts_with(b"true")) => {
                self.pos += 4;
                Ok(Bson::Boolean(true))
            }
            Some(b'f') if self.bytes.get(self.pos..).is_some_and(|s| s.starts_with(b"false")) => {
                self.pos += 5;
                Ok(Bson::Boolean(false))
            }
            Some(b'n') if self.bytes.get(self.pos..).is_some_and(|s| s.starts_with(b"null")) => {
                self.pos += 4;
                Ok(Bson::Null)
            }
            _ => bail!("invalid JSON syntax"),
        }
    }

    fn parse_hex4(&mut self) -> Result<u16> {
        let Some(end) = self.pos.checked_add(4) else {
            bail!("invalid JSON syntax: incomplete unicode escape");
        };
        let Some(chunk) = self.bytes.get(self.pos..end) else {
            bail!("invalid JSON syntax: incomplete unicode escape");
        };
        if !chunk.iter().all(|b| b.is_ascii_hexdigit()) {
            bail!("invalid JSON syntax: invalid unicode escape");
        }
        let hex = std::str::from_utf8(chunk)
            .map_err(|_| anyhow::anyhow!("invalid JSON syntax: invalid unicode escape"))?;
        self.pos = end;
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
                            let Some(pair_end) = self.pos.checked_add(2) else {
                                bail!("invalid JSON syntax: unpaired UTF-16 surrogate");
                            };
                            if self.bytes.get(self.pos..pair_end) != Some(b"\\u") {
                                bail!("invalid JSON syntax: unpaired UTF-16 surrogate");
                            }
                            self.pos = pair_end;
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
                let ch = self
                    .src
                    .get(self.pos..)
                    .and_then(|s| s.chars().next())
                    .context("invalid UTF-8")?;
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
        let raw = self.src.get(start..self.pos).context("invalid JSON syntax: invalid number")?;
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
        Ok(Bson::Document(doc))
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
        MongoDocInput::Value(v @ Value::Object(_)) => parse_lossless_mongo_doc(&v.to_string()),
        MongoDocInput::Value(_) => bail!("document must be a JSON object"),
    }
}

fn same_bson_id(a: &Bson, b: &Bson) -> bool {
    match (a, b) {
        (Bson::Double(x), Bson::Double(y)) => x.to_bits() == y.to_bits(),
        (Bson::Int32(x), Bson::Int64(y)) | (Bson::Int64(y), Bson::Int32(x)) => i64::from(*x) == *y,
        _ => a == b,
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

fn parse_id_value(id: Value) -> Result<Bson> {
    // Parse in field position so scalars and wrappers follow the editor's rules.
    let mut doc = parse_lossless_mongo_doc(&format!(r#"{{"_id":{id}}}"#)).context("bad _id")?;
    doc.remove("_id").context("bad _id")
}

fn needs_explicit_eq(id: &Bson) -> bool {
    matches!(id, Bson::RegularExpression(_))
        || id.as_document().is_some_and(|d| d.keys().any(|key| key.starts_with('$')))
}

fn id_filter(id: Bson) -> Document {
    if needs_explicit_eq(&id) {
        doc! { "_id": { "$eq": id } }
    } else {
        doc! { "_id": id }
    }
}

fn delete_filter(ids: Vec<Value>) -> Result<Document> {
    let ids = ids.into_iter().map(parse_id_value).collect::<Result<Vec<_>>>()?;
    // $in rejects operator-shaped documents and treats regexes as patterns.
    if ids.iter().any(needs_explicit_eq) {
        Ok(doc! { "$or": ids.into_iter().map(id_filter).collect::<Vec<_>>() })
    } else {
        Ok(doc! { "_id": { "$in": ids } })
    }
}

fn prepare_replacement(id: Value, input: MongoDocInput) -> Result<(Document, Document)> {
    let mut d = parse_mongo_doc_input(input)?;
    let expected = parse_id_value(id)?;
    if let Some(new) = d.remove("_id") {
        if !same_bson_id(&new, &expected) {
            bail!("_id cannot be changed; insert a new document instead")
        }
    }
    // replace_one rejects a leading '$' as an update modifier. Keep the matched
    // _id first in this case so the user fields can stay in their original order.
    if d.keys().next().is_some_and(|key| key.starts_with('$')) {
        let mut replacement = doc! { "_id": expected.clone() };
        replacement.extend(d);
        d = replacement;
    }
    Ok((id_filter(expected), d))
}

fn ensure_replace_matched_one(matched_count: u64) -> Result<()> {
    if matched_count != 1 {
        bail!("document not found (deleted elsewhere?)");
    }
    Ok(())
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
        while cur.advance().await? {
            docs.push(editor_json(cur.current())?);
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
        let (filter, d) = prepare_replacement(id, doc.into())?;
        let r = self.client.database(db).collection::<Document>(coll).replace_one(filter, d).await?;
        ensure_replace_matched_one(r.matched_count)?;
        Ok(())
    }

    pub async fn delete(&self, db: &str, coll: &str, ids: Vec<Value>) -> Result<u64> {
        let filter = delete_filter(ids)?;
        let r = self.client.database(db).collection::<Document>(coll).delete_many(filter).await?;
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

    async fn collect(
        mut cur: impl futures::Stream<Item = mongodb::error::Result<RawDocumentBuf>> + Unpin,
        limit: usize,
    ) -> Result<Vec<Value>> {
        let mut docs = Vec::new();
        while docs.len() < limit {
            let Some(raw) = cur.try_next().await? else { break };
            docs.push(editor_json(&raw)?);
        }
        Ok(docs)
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
                done("docs", Self::collect(cur.with_type(), MAX_DOCS as usize).await?, None, None)
            }
            "findOne" => {
                // Same single-batch limit as the driver's find_one, but keep the raw bytes.
                let cur = c.find(arg_doc(&a, 0, "filter")?).limit(-1).await?;
                done("docs", Self::collect(cur.with_type(), 1).await?, None, None)
            }
            "aggregate" => {
                let pipeline: Vec<Document> = match a.first() {
                    Some(Value::Array(stages)) => stages.iter().cloned().map(|s| to_doc(s, "stage")).collect::<Result<_>>()?,
                    _ => bail!("aggregate expects an array of stages"),
                };
                let cur = c.aggregate(pipeline).await?;
                done("docs", Self::collect(cur.with_type(), MAX_DOCS as usize).await?, None, None)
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
            Some(Bson::Double(f)) => assert_eq!(f.to_bits(), (1.23e40_f64).to_bits()),
            other => panic!("expected Double(1.23e40) for 1.2300e+40, got {other:?}"),
        }
        assert_eq!(doc.get("s"), Some(&Bson::String("a\\b\"c\n中".to_string())));

        let bounds = r#"{
            "i32": 42,
            "i32Min": -2147483648,
            "i32Max": 2147483647,
            "negZeroInt": -0,
            "negZeroFloat": -0.0,
            "negZeroExp": -0e1,
            "negZeroFrac": -0.00,
            "posZeroFloat": 0.0,
            "two53": 9007199254740992,
            "negTwo53": -9007199254740992,
            "negBig": -9007199254740993,
            "i64Max": 9223372036854775807,
            "i64Min": -9223372036854775808,
            "d1e30": 1e30,
            "d125e_7": 1.25e-7,
            "dMicro": 0.000001,
            "dTrail1": 0.10,
            "dTrail2": 2.50,
            "d1e21": 1e21,
            "d1e_7": 1e-7,
            "dMinSub": 5e-324,
            "dMax": 1.7976931348623157e308,
            "exactFloat": 1.5,
            "quarter": 0.25,
            "emoji": "\ud83d\ude00",
            "nested": [1, [9007199254740993, {"d": 1.2300e+40}]]
        }"#;
        let bdoc = parse_lossless_mongo_doc(bounds).unwrap();
        assert_eq!(bdoc.get("i32"), Some(&Bson::Int32(42)));
        assert_eq!(bdoc.get("i32Min"), Some(&Bson::Int32(i32::MIN)));
        assert_eq!(bdoc.get("i32Max"), Some(&Bson::Int32(i32::MAX)));
        assert_eq!(bdoc.get("negZeroInt"), Some(&Bson::Int32(0)));
        for k in ["negZeroFloat", "negZeroExp", "negZeroFrac"] {
            match bdoc.get(k) {
                Some(Bson::Double(f)) => assert_eq!(f.to_bits(), (-0.0_f64).to_bits(), "{k}"),
                other => panic!("expected Double(-0.0) for {k}, got {other:?}"),
            }
        }
        match bdoc.get("posZeroFloat") {
            Some(Bson::Double(f)) => assert_eq!(f.to_bits(), (0.0_f64).to_bits()),
            other => panic!("expected Double(0.0), got {other:?}"),
        }
        assert_eq!(bdoc.get("two53"), Some(&Bson::Int64(9_007_199_254_740_992)));
        assert_eq!(bdoc.get("negTwo53"), Some(&Bson::Int64(-9_007_199_254_740_992)));
        assert_eq!(bdoc.get("negBig"), Some(&Bson::Int64(-9_007_199_254_740_993)));
        assert_eq!(bdoc.get("i64Max"), Some(&Bson::Int64(i64::MAX)));
        assert_eq!(bdoc.get("i64Min"), Some(&Bson::Int64(i64::MIN)));
        for (k, expected) in [
            ("d1e30", 1e30_f64),
            ("d125e_7", 1.25e-7_f64),
            ("dMicro", 0.000001_f64),
            ("dTrail1", 0.1_f64),
            ("dTrail2", 2.5_f64),
            ("d1e21", 1e21_f64),
            ("d1e_7", 1e-7_f64),
            ("dMinSub", 5e-324_f64),
            ("dMax", f64::MAX),
            ("exactFloat", 1.5_f64),
            ("quarter", 0.25_f64),
        ] {
            match bdoc.get(k) {
                Some(Bson::Double(f)) => assert_eq!(f.to_bits(), expected.to_bits(), "bit mismatch for {k}"),
                other => panic!("expected Double for {k}, got {other:?}"),
            }
        }
        assert_eq!(bdoc.get("emoji"), Some(&Bson::String("😀".to_string())));
        let arr = bdoc.get_array("nested").unwrap();
        let inner = arr[1].as_array().unwrap();
        assert_eq!(inner[0], Bson::Int64(9_007_199_254_740_993));
        match inner[1].as_document().unwrap().get("d") {
            Some(Bson::Double(f)) => assert_eq!(f.to_bits(), (1.23e40_f64).to_bits()),
            other => panic!("expected Double in nested object, got {other:?}"),
        }
    }

    fn assert_editor_round_trip(mut original: Document) {
        use mongodb::bson::to_raw_document_buf;

        let wire = to_raw_document_buf(&original).unwrap();
        let editor = editor_json(&wire).unwrap();
        assert_eq!(editor, to_json(original.clone()));
        let id = editor["_id"].clone();
        let text = Value::String(serde_json::to_string_pretty(&editor).unwrap());
        // Compare driver bytes, including order, numeric widths and negative zero.
        let inserted = parse_mongo_doc_input(serde_json::from_value(editor).unwrap()).unwrap();
        assert_eq!(to_raw_document_buf(&inserted).unwrap(), wire);
        let (filter, replacement) = prepare_replacement(id, serde_json::from_value(text).unwrap()).unwrap();
        assert_eq!(filter.get("_id"), original.get("_id"));
        assert!(!replacement.keys().next().unwrap().starts_with('$'));
        if !replacement.contains_key("_id") {
            original.remove("_id");
        }
        assert_eq!(to_raw_document_buf(&replacement).unwrap(), to_raw_document_buf(&original).unwrap());
    }

    #[test]
    fn dollar_fields_survive_find_and_unedited_save() {
        assert_editor_round_trip(doc! {
            "_id": 7, "x": { "$date": 0, "s": 1 },
            "items": [[{ "s": 2, "$date": 0 }]],
            "at": DateTime::from_millis(0), "long": 9_007_199_254_740_993_i64, "dbl": -0.0,
        });
        assert_editor_round_trip(doc! {
            "_id": 8, "$date": 0, "s": 1, "nested": [
                { "$oid": "0123456789abcdef01234567", "s": 1 },
                { "s": 2, "$numberLong": "42" },
                { "$numberDouble": "3.14", "$unknown": 42_i64 },
                { "$date": { "$numberLong": "42", "s": 1 } },
                { "$timestamp": { "t": 2, "i": 1, "extra": true } },
                { "$regularExpression": { "options": "", "pattern": "x", "more": 0 } },
                { "$binary": { "subType": "00", "base64": "AQ==", "more": 0 } },
                { "$dbPointer": { "$ref": "r", "$id": { "$oid": "0123456789abcdef01234567", "s": 1 } } },
                { "$code": "f", "$scope": {}, "s": true },
                { "$regex": "x", "$options": "i", "s": 2 },
                { "$type": "00", "s": 3, "$binary": "AQ==" },
                { "$scope": 1, "$code": "f" },
                { "$regex": "x", "$options": 1 },
                { "$regex": "x", "$options": "invalid" },
                { "$binary": "AQ==", "$type": 0 },
                { "$binary": "???", "$type": "00" },
                { "$timestamp": { "i": 1, "t": 2.0 } },
                { "$timestamp": { "i": 1, "t": 2_i64 } },
                { "$minKey": 1, "s": 1 }, { "$maxKey": 1, "s": 1 },
                { "$symbol": "a", "s": 1 }, { "$undefined": true, "s": 1 },
                { "$uuid": "00112233-4455-6677-8899-aabbccddeeff", "s": 1 },
                { "$numberInt": "7", "s": 1 }, { "$numberDecimal": "1.00", "s": 1 },
                { "$code": "f", "s": 1 },
            ],
            "real": [DateTime::from_millis(-1), DateTime::MAX, Timestamp { time: u32::MAX, increment: 1 }],
            "js": JavaScriptCodeWithScope { code: "f".into(), scope: doc! { "$date": 0, "s": 1 } },
        });
    }

    #[test]
    fn non_wrapper_date_documents_survive_unedited_save() {
        assert_editor_round_trip(doc! { "_id": 9, "x": { "$date": { "a": 1 } } });
        assert_editor_round_trip(doc! { "_id": 9, "x": { "$date": {} } });
        assert_editor_round_trip(doc! { "_id": { "x": { "$date": { "a": 1 } } }, "x": { "$date": { "$custom": 1 } } });
        for invalid in [
            r#"{"x":{"$date":{"$numberLong":0}}}"#,
            r#"{"x":{"$date":{"$numberInt":"0"}}}"#,
            r#"{"x":{"$date":{"$numberDouble":"0.0"}}}"#,
            r#"{"x":{"$date":{"$numberDecimal":"0"}}}"#,
        ] {
            assert!(parse_lossless_mongo_doc(invalid).unwrap_err().to_string().contains("invalid $date"));
        }
        let err = parse_lossless_mongo_doc(r#"{"$oid":"507f1f77bcf86cd799439011"}"#).unwrap_err();
        assert!(err.to_string().contains("inside a field"));
    }

    #[test]
    fn replacement_and_delete_preserve_literal_ids() {
        use mongodb::bson::{to_raw_document_buf, to_vec};
        for id in [
            Bson::Document(doc! { "x": { "$date": 0, "s": 1 } }),
            Bson::Document(doc! { "x": { "s": 1, "$oid": "0123456789abcdef01234567" } }),
            Bson::Document(doc! { "x": { "$date": { "$numberLong": "0", "s": 1 } } }),
            Bson::Document(doc! { "x": { "$timestamp": { "t": 2, "i": 1, "extra": true } } }),
            Bson::Document(doc! { "x": { "$code": "f", "$scope": {}, "s": 1 } }),
            Bson::Document(doc! { "x": JavaScriptCodeWithScope { code: "f".into(), scope: doc! { "$date": 0, "s": 1 } } }),
            Bson::String("A".into()), Bson::Int32(7), Bson::Int64(42), Bson::Double(-0.0),
            Bson::ObjectId(ObjectId::parse_str("0123456789abcdef01234567").unwrap()),
            Bson::DateTime(DateTime::from_millis(0)),
            Bson::Timestamp(Timestamp { time: 2, increment: 1 }),
        ] {
            let wire = to_raw_document_buf(&doc! { "_id": &id, "note": "A" }).unwrap();
            let editor = editor_json(&wire).unwrap();
            let key = editor["_id"].clone();
            let (filter, replacement) = prepare_replacement(key.clone(), editor.to_string().into()).unwrap();
            assert_eq!(replacement, doc! { "note": "A" });
            assert_eq!(to_vec(&filter).unwrap(), to_vec(&doc! { "_id": &id }).unwrap());
            let delete = delete_filter(vec![key]).unwrap();
            assert_eq!(to_vec(&delete).unwrap(), to_vec(&doc! { "_id": { "$in": [id] } }).unwrap());
        }
    }

    #[test]
    fn operator_shaped_ids_are_values_not_predicates() {
        for id in [
            doc! { "$date": 0, "s": 1 }, doc! { "s": 1, "$date": 0 },
            doc! { "$date": { "a": 1 } }, doc! { "$oid": "0123456789abcdef01234567", "s": 1 },
            doc! { "$timestamp": { "t": 2, "i": 1 }, "s": 1 },
            doc! { "$code": "f", "$scope": {}, "s": 1 },
            doc! { "$ne": 7 }, doc! { "$eq": 7 }, doc! { "$in": [1, 2] },
            doc! { "$regex": ".*", "$options": "i", "s": 1 },
        ] {
            let editor = editor_json(&mongodb::bson::to_raw_document_buf(&doc! { "_id": &id, "$date": 0, "s": 1 }).unwrap()).unwrap();
            let key = editor["_id"].clone();
            let (filter, replacement) = prepare_replacement(key.clone(), editor.to_string().into()).unwrap();
            let expected = doc! { "_id": { "$eq": &id } };
            assert_eq!(mongodb::bson::to_vec(&filter).unwrap(), mongodb::bson::to_vec(&expected).unwrap());
            assert_eq!(replacement.get_document("_id").unwrap(), &id);
            assert_eq!(delete_filter(vec![key.clone(), 7.into()]).unwrap(), doc! { "$or": [expected, { "_id": 7 }] });
            let err = prepare_replacement(key, r#"{"_id":7,"note":"B"}"#.to_string().into()).unwrap_err();
            assert!(err.to_string().contains("_id cannot be changed"));
        }
        let bad = serde_json::json!({ "$oid": "oops" });
        assert!(prepare_replacement(bad.clone(), serde_json::json!({ "note": "A" }).into()).is_err());
        assert!(delete_filter(vec![7.into(), bad]).is_err());
        assert_eq!(delete_filter(vec![]).unwrap(), doc! { "_id": { "$in": [] } });
    }

    #[test]
    fn legacy_regex_id_uses_literal_equality() {
        let regex = mongodb::bson::Regex { pattern: "a".into(), options: "i".into() };
        let key = serde_json::json!({ "$regex": "a", "$options": "i" });
        let nested = serde_json::json!({ "x": key });
        let (filter, _) = prepare_replacement(nested.clone(), serde_json::json!({ "_id": nested }).into()).unwrap();
        assert_eq!(filter, doc! { "_id": { "x": &regex } });
        assert_eq!(delete_filter(vec![nested]).unwrap(), doc! { "_id": { "$in": [{ "x": &regex }] } });
        assert_eq!(delete_filter(vec![key]).unwrap(), doc! { "$or": [{ "_id": { "$eq": regex } }] });
    }

    #[tokio::test]
    async fn shell_raw_results_preserve_fields_limits_and_errors() {
        use futures::stream;
        use mongodb::bson::{from_slice, to_vec};
        let rows = [
            doc! { "_id": 7, "x": { "$date": 0, "s": 1 }, "items": [[{ "s": 2, "$date": 0 }]] },
            doc! { "_id": 8, "$date": 0, "s": 1 },
        ];
        // Exercise the cursor's RawDocumentBuf deserializer, not just an in-memory Document.
        let raw = |d: &Document| from_slice::<RawDocumentBuf>(&to_vec(d).unwrap()).unwrap();
        let batch = || stream::iter(rows.iter().map(|d| Ok(raw(d))));
        let all = MongoConn::collect(batch(), MAX_DOCS as usize).await.unwrap();
        assert_eq!(serde_json::to_string(&all).unwrap(),
            r#"[{"_id":7,"x":{"$date":0,"s":1},"items":[[{"s":2,"$date":0}]]},{"_id":8,"$date":0,"s":1}]"#);
        assert_eq!(MongoConn::collect(batch(), 1).await.unwrap(), all[..1]);
        assert!(MongoConn::collect(stream::empty(), 1).await.unwrap().is_empty());
        let capped = stream::iter((0..).map(|i| {
            assert!(i < MAX_DOCS, "polled past the result limit");
            Ok(raw(&rows[1]))
        }));
        assert_eq!(MongoConn::collect(capped, MAX_DOCS as usize).await.unwrap().len(), MAX_DOCS as usize);
        let failure = mongodb::error::Error::custom("cursor failed");
        let err = MongoConn::collect(stream::iter([Ok(raw(&rows[0])), Err(failure)]), 2).await.unwrap_err();
        assert!(err.is::<mongodb::error::Error>());
        let bad = RawDocumentBuf::from_bytes(vec![8, 0, 0, 0, 10, 255, 0, 0]).unwrap();
        assert!(MongoConn::collect(stream::iter([Ok(bad)]), 1).await.is_err());
    }

    #[test]
    fn raw_bson_rejects_invalid_data_and_bounds_depth_before_conversion() {
        let read = |bytes: &[u8]| -> Result<Value> { editor_json(RawDocument::from_bytes(bytes)?) };
        assert!(read(&[8, 0, 0, 0, 10, b'x', 0]).is_err()); // truncated
        assert!(read(&[8, 0, 0, 0, 16, b'x', 0, 0]).is_err()); // missing Int32
        assert!(read(&[14, 0, 0, 0, 2, b'x', 0, 2, 0, 0, 0, 255, 0, 0]).is_err()); // invalid UTF-8
        // Build nested wire bytes iteratively so the fixture itself never recurses.
        let mut bytes = vec![8, 0, 0, 0, 10, b'0', 0, 0];
        for depth in 2..=MAX_JSON_DEPTH + 1 {
            let mut outer = ((bytes.len() + 8) as i32).to_le_bytes().to_vec();
            outer.extend([if depth % 2 == 0 { 4 } else { 3 }, b'0', 0]);
            outer.extend(bytes);
            outer.push(0);
            bytes = outer;
            if depth == MAX_JSON_DEPTH {
                assert!(read(&bytes).is_ok());
            }
        }
        assert!(read(&bytes).unwrap_err().to_string().contains("nesting depth"));
    }

    #[test]
    fn dollar_fields_only_convert_complete_wrappers() {
        let parsed = parse_lossless_mongo_doc(r#"{
            "js": {"$scope":{"$date":0},"$code":"f"},
            "bin": {"$type":"00","$binary":"AQ=="},
            "re": {"$options":"i","$regex":"x"}
        }"#).unwrap();
        assert!(matches!(&parsed["js"], Bson::JavaScriptCodeWithScope(js) if js.scope == doc! { "$date": 0 }));
        assert!(matches!(&parsed["bin"], Bson::Binary(bin) if bin.bytes == [1]));
        assert!(matches!(&parsed["re"], Bson::RegularExpression(re) if re.pattern == "x" && re.options == "i"));
        assert!(parse_lossless_mongo_doc(r#"{"x":{"$date":{"$numberInt":"0"}}}"#).is_err());
        assert!(prepare_replacement(7.into(), serde_json::json!({"_id":8,"$date":0,"s":1}).into()).is_err());
        let dup = r#"{"x":[{"$date":0,"s":1,"\u0024date":2}]}"#;
        assert!(parse_lossless_mongo_doc(dup).unwrap_err().to_string().contains("duplicate JSON key"));
    }

    #[test]
    fn lossless_extended_json_types() {
        let raw = r#"{
            "_id": {"$oid": "0123456789abcdef01234567"},
            "at": {"$date": "2026-01-01T00:00:00Z"},
            "atNeg": {"$date": {"$numberLong": "-1"}},
            "atZero": {"$date": {"$numberLong": "0"}},
            "big": {"$numberLong": "9007199254740993"},
            "safeLong": {"$numberLong": "42"},
            "dec": {"$numberDecimal": "1.2300e+40"},
            "decHuge": {"$numberDecimal": "1e400"},
            "decInt": {"$numberDecimal": "99999999999999999999999999"},
            "i": {"$numberInt": "7"},
            "d": {"$numberDouble": "3.14"},
            "dBit": {"$numberDouble": "1000000000000000128"},
            "dInf": {"$numberDouble": "Infinity"},
            "dNegInf": {"$numberDouble": "-Infinity"},
            "dNan": {"$numberDouble": "NaN"},
            "dNegZero": {"$numberDouble": "-0.0"},
            "re": {"$regularExpression": {"pattern": "^abc$", "options": "i"}},
            "ts": {"$timestamp": {"t": 3000000000, "i": 2}},
            "bin": {"$binary": {"base64": "AQID", "subType": "00"}}
        }"#;
        let doc = parse_lossless_mongo_doc(raw).unwrap();
        assert_eq!(doc.get("_id"), Some(&Bson::ObjectId(ObjectId::parse_str("0123456789abcdef01234567").unwrap())));
        assert!(matches!(doc.get("at"), Some(Bson::DateTime(_))));
        assert_eq!(doc.get("atNeg"), Some(&Bson::DateTime(DateTime::from_millis(-1))));
        assert_eq!(doc.get("atZero"), Some(&Bson::DateTime(DateTime::from_millis(0))));
        assert_eq!(doc.get("big"), Some(&Bson::Int64(9_007_199_254_740_993)));
        assert_eq!(doc.get("safeLong"), Some(&Bson::Int64(42)));
        match doc.get("dec") {
            Some(Bson::Decimal128(d)) => assert_eq!(d.to_string(), "1.2300E+40"),
            other => panic!("expected Decimal128, got {other:?}"),
        }
        match doc.get("decHuge") {
            Some(Bson::Decimal128(d)) => assert_eq!(d.to_string(), "1E+400"),
            other => panic!("expected Decimal128(1E+400), got {other:?}"),
        }
        match doc.get("decInt") {
            Some(Bson::Decimal128(d)) => assert_eq!(d.to_string(), "99999999999999999999999999"),
            other => panic!("expected Decimal128, got {other:?}"),
        }
        assert_eq!(doc.get("i"), Some(&Bson::Int32(7)));
        assert_eq!(doc.get("d"), Some(&Bson::Double(3.14)));
        match doc.get("dBit") {
            Some(Bson::Double(f)) => assert_eq!(f.to_bits(), 0x43abc16d674ec801_u64),
            other => panic!("expected Double(0x43abc16d674ec801), got {other:?}"),
        }
        assert_eq!(doc.get("dInf"), Some(&Bson::Double(f64::INFINITY)));
        assert_eq!(doc.get("dNegInf"), Some(&Bson::Double(f64::NEG_INFINITY)));
        assert!(matches!(doc.get("dNan"), Some(Bson::Double(f)) if f.is_nan()));
        assert!(matches!(doc.get("dNegZero"), Some(Bson::Double(f)) if f.to_bits() == (-0.0_f64).to_bits()));
        assert!(matches!(doc.get("re"), Some(Bson::RegularExpression(_))));
        assert_eq!(doc.get("ts"), Some(&Bson::Timestamp(Timestamp { time: 3_000_000_000, increment: 2 })));
        assert!(matches!(doc.get("bin"), Some(Bson::Binary(_))));
    }

    #[test]
    fn lossless_rejects_duplicates_non_objects_invalid_json_bare_overflow_and_multibyte_escapes() {
        // Duplicate keys (top-level, nested, array-nested, escape-equivalent, multibyte)
        for dup in [
            r#"{"d":1,"d":2}"#,
            r#"{"a":{"k":1,"k":2}}"#,
            r#"{"arr":[{"k":1,"k":2}]}"#,
            r#"{"a":1,"\u0061":2}"#,
            r#"{"中":1,"中":2}"#,
        ] {
            let err = parse_lossless_mongo_doc(dup).unwrap_err().to_string();
            assert!(err.contains("duplicate JSON key"), "expected duplicate key error for {dup}, got {err}");
        }

        // Non-object roots
        for non_obj in ["[]", "[1,2]", "123", r#""str""#, "null", "true", r#"{"$oid":"0123456789abcdef01234567"}"#] {
            let err = parse_lossless_mongo_doc(non_obj).unwrap_err().to_string();
            assert!(err.contains("document must be a JSON object"), "expected non-object error for {non_obj}, got {err}");
        }

        // Out-of-i64 bare integers & non-f64-roundtrip bare decimals must NOT silently coerce to Decimal128
        for bare_reject in [
            r#"{"x":9223372036854775808}"#,
            r#"{"x":-9223372036854775809}"#,
            r#"{"x":99999999999999999999999999}"#,
            r#"{"x":0.1000000000000000055511151231257827}"#,
            r#"{"x":1.234567890123456789012345}"#,
            r#"{"x":1e400}"#,
            r#"{"x":1e-400}"#,
            r#"{"x":1e99999}"#,
            r#"{"x":12345678901234567890123456789012345}"#,
        ] {
            let err = parse_lossless_mongo_doc(bare_reject).unwrap_err().to_string();
            assert!(err.contains("$numberDecimal"), "expected $numberDecimal guidance for {bare_reject}, got {err}");
        }

        // Explicit $numberDecimal overflow / precision rejection
        for bad_dec in [
            r#"{"x":{"$numberDecimal":"1e6145"}}"#,
            r#"{"x":{"$numberDecimal":"1e-6177"}}"#,
            r#"{"x":{"$numberDecimal":"0e6112"}}"#,
            r#"{"x":{"$numberDecimal":"12345678901234567890123456789012345"}}"#,
        ] {
            let err = parse_lossless_mongo_doc(bad_dec).unwrap_err().to_string();
            assert!(err.contains("Decimal128"), "expected Decimal128 error for {bad_dec}, got {err}");
        }

        // Explicit $numberDouble overflow / non-zero underflow rejection
        for bad_dbl in [
            r#"{"x":{"$numberDouble":"1e400"}}"#,
            r#"{"x":{"$numberDouble":"-1e400"}}"#,
            r#"{"x":{"$numberDouble":"1e-400"}}"#,
            r#"{"x":{"$numberDouble":"-1e-400"}}"#,
        ] {
            let err = parse_lossless_mongo_doc(bad_dbl).unwrap_err().to_string();
            assert!(err.contains("$numberDouble"), "expected $numberDouble error for {bad_dbl}, got {err}");
        }

        // Invalid syntax / escapes / surrogates / multibyte UTF-8 escapes (must return Err, never panic) / depth
        let deep = format!("{}{}{}", r#"{"a":"#.repeat(260), "1", "}".repeat(260));
        for bad in [
            r#"{"s":"\u00中"}"#,
            r#"{"s":"\u00"}"#,
            r#"{"s":"\uD800\u00中"}"#,
            r#"{"s":"\中"}"#,
            r#"{"s":"\x"}"#,
            "{\"s\":\"raw\nnewline\"}",
            r#"{"s":"\ud800"}"#,
            r#"{"s":"\udc00"}"#,
            r#"{"a":1,} "#,
            r#"{"a":1} trailing"#,
            deep.as_str(),
        ] {
            assert!(parse_lossless_mongo_doc(bad).is_err(), "expected syntax error without panic for {bad}");
        }
    }

    #[test]
    fn read_path_preserves_all_doubles_int64s_ids_and_scopes_bit_exactly() {
        let d_1e30 = 1e30_f64;
        assert_eq!(d_1e30.to_bits(), 0x46293e5939a08cea_u64);
        let d_sensitive = f64::from_bits(0x43abc16d674ec801_u64);

        let scope = doc! {
            "bigLong": Bson::Int64(9_007_199_254_740_993),
            "safeLong": Bson::Int64(42),
            "dbl": Bson::Double(d_1e30),
            "sensitive": Bson::Double(d_sensitive),
        };
        let original = doc! {
            "_id": Bson::Double(d_1e30),
            "note": "A",
            "i32": Bson::Int32(7),
            "safeLong": Bson::Int64(42),
            "bigLong": Bson::Int64(9_007_199_254_740_993),
            "bigNeg": Bson::Int64(-9_007_199_254_740_993),
            "minI64": Bson::Int64(i64::MIN),
            "dPlain": Bson::Double(3.14),
            "d1e30": Bson::Double(d_1e30),
            "dMax": Bson::Double(f64::MAX),
            "dMinSub": Bson::Double(5e-324),
            "dSmall": Bson::Double(1.25e-7),
            "dMicro": Bson::Double(0.000001),
            "dOne": Bson::Double(1.0),
            "dZero": Bson::Double(0.0),
            "dNegZero": Bson::Double(-0.0),
            "dSensitive": Bson::Double(d_sensitive),
            "dInf": Bson::Double(f64::INFINITY),
            "dNegInf": Bson::Double(f64::NEG_INFINITY),
            "dNan": Bson::Double(f64::NAN),
            "dec": Bson::Decimal128(Decimal128::from_str("1.2300e+40").unwrap()),
            "arr": [
                Bson::Double(d_1e30),
                Bson::Double(d_sensitive),
                Bson::Int64(42),
                Bson::Int64(9_007_199_254_740_993),
            ],
            "nested": doc! {
                "d": Bson::Double(1.25e-7),
                "l": Bson::Int64(42),
            },
            "js": Bson::JavaScriptCodeWithScope(JavaScriptCodeWithScope {
                code: "function() { return 1; }".to_string(),
                scope,
            }),
            "text": "a\\b\"c\n中",
        };

        // Verify wire format wraps ALL Int64 as $numberLong and ALL Double as $numberDouble while keeping Int32 bare
        let wire = to_json(original.clone());
        assert_eq!(wire["i32"], serde_json::json!(7));
        assert_eq!(wire["safeLong"], serde_json::json!({ "$numberLong": "42" }));
        assert_eq!(wire["bigLong"], serde_json::json!({ "$numberLong": "9007199254740993" }));
        assert_eq!(wire["bigNeg"], serde_json::json!({ "$numberLong": "-9007199254740993" }));
        assert_eq!(wire["minI64"], serde_json::json!({ "$numberLong": "-9223372036854775808" }));
        assert_eq!(wire["dNegZero"], serde_json::json!({ "$numberDouble": "-0.0" }));
        assert_eq!(wire["dInf"], serde_json::json!({ "$numberDouble": "Infinity" }));
        assert_eq!(wire["dNegInf"], serde_json::json!({ "$numberDouble": "-Infinity" }));
        assert_eq!(wire["dNan"], serde_json::json!({ "$numberDouble": "NaN" }));
        assert!(wire["d1e30"].get("$numberDouble").is_some());
        assert!(wire["dSensitive"].get("$numberDouble").is_some());
        assert!(wire["_id"].get("$numberDouble").is_some());

        // Simulate editing only `note` from "A" to "B", both compact (direct save) and pretty (formatted save)
        let mut edited_wire = wire.clone();
        edited_wire["note"] = Value::String("B".to_string());
        for wire_text in [
            serde_json::to_string(&edited_wire).unwrap(),
            serde_json::to_string_pretty(&edited_wire).unwrap(),
        ] {
            let input: MongoDocInput = serde_json::from_value(Value::String(wire_text)).unwrap();
            let reparsed = parse_mongo_doc_input(input).unwrap();
            assert_eq!(reparsed.get("note"), Some(&Bson::String("B".to_string())));
            assert_eq!(reparsed.get("i32"), Some(&Bson::Int32(7)));
            assert_eq!(reparsed.get("safeLong"), Some(&Bson::Int64(42)));
            assert_eq!(reparsed.get("bigLong"), Some(&Bson::Int64(9_007_199_254_740_993)));
            assert_eq!(reparsed.get("bigNeg"), Some(&Bson::Int64(-9_007_199_254_740_993)));
            assert_eq!(reparsed.get("minI64"), Some(&Bson::Int64(i64::MIN)));
            assert_eq!(reparsed.get("dec"), original.get("dec"));
            assert_eq!(reparsed.get("text"), original.get("text"));

            for (field, expected_bits) in [
                ("_id", d_1e30.to_bits()),
                ("dPlain", 3.14_f64.to_bits()),
                ("d1e30", 0x46293e5939a08cea_u64),
                ("dMax", f64::MAX.to_bits()),
                ("dMinSub", 5e-324_f64.to_bits()),
                ("dSmall", 1.25e-7_f64.to_bits()),
                ("dMicro", 0.000001_f64.to_bits()),
                ("dOne", 1.0_f64.to_bits()),
                ("dZero", 0.0_f64.to_bits()),
                ("dNegZero", (-0.0_f64).to_bits()),
                ("dSensitive", 0x43abc16d674ec801_u64),
                ("dInf", f64::INFINITY.to_bits()),
                ("dNegInf", f64::NEG_INFINITY.to_bits()),
            ] {
                match reparsed.get(field) {
                    Some(Bson::Double(f)) => assert_eq!(f.to_bits(), expected_bits, "bit drift on {field}"),
                    other => panic!("expected Double for {field}, got {other:?}"),
                }
            }
            assert!(matches!(reparsed.get("dNan"), Some(Bson::Double(f)) if f.is_nan()));

            // Nested array, nested doc, and JavaScriptCodeWithScope.scope all preserve exact types & bits
            let arr = reparsed.get_array("arr").unwrap();
            assert_eq!(arr[0].as_f64().unwrap().to_bits(), 0x46293e5939a08cea_u64);
            assert_eq!(arr[1].as_f64().unwrap().to_bits(), 0x43abc16d674ec801_u64);
            assert_eq!(arr[2], Bson::Int64(42));
            assert_eq!(arr[3], Bson::Int64(9_007_199_254_740_993));
            let nested = reparsed.get_document("nested").unwrap();
            assert_eq!(nested.get_f64("d").unwrap().to_bits(), 1.25e-7_f64.to_bits());
            assert_eq!(nested.get("l"), Some(&Bson::Int64(42)));
            match reparsed.get("js") {
                Some(Bson::JavaScriptCodeWithScope(js)) => {
                    assert_eq!(js.scope.get("bigLong"), Some(&Bson::Int64(9_007_199_254_740_993)));
                    assert_eq!(js.scope.get("safeLong"), Some(&Bson::Int64(42)));
                    assert_eq!(js.scope.get_f64("dbl").unwrap().to_bits(), 0x46293e5939a08cea_u64);
                    assert_eq!(js.scope.get_f64("sensitive").unwrap().to_bits(), 0x43abc16d674ec801_u64);
                }
                other => panic!("expected JavaScriptCodeWithScope, got {other:?}"),
            }
        }

        // Primary key (_id / insertedId) round-trip identity check across Double and Int64 _ids
        for id_bson in [
            Bson::Double(1.25e-7),
            Bson::Double(0.000001),
            Bson::Double(d_1e30),
            Bson::Double(d_sensitive),
            Bson::Double(-0.0),
            Bson::Int64(42),
            Bson::Int64(9_007_199_254_740_993),
        ] {
            let wire_id = bson_to_js_safe_json(id_bson.clone());
            let doc_wire = to_json(doc! { "_id": id_bson.clone(), "note": "B" });
            let parsed_doc = parse_lossless_mongo_doc(&serde_json::to_string(&doc_wire).unwrap()).unwrap();
            let filter = id_filter(parse_id_value(wire_id).unwrap());
            assert!(
                same_bson_id(parsed_doc.get("_id").unwrap(), filter.get("_id").unwrap()),
                "id_filter/same_bson_id failed for {id_bson:?}"
            );
        }
        assert!(same_bson_id(&Bson::Int32(1), &Bson::Int64(1)));
        assert!(!same_bson_id(&Bson::Int64(9_007_199_254_740_993), &Bson::Int64(9_007_199_254_740_992)));
    }

    #[test]
    fn lossless_date_accepts_int32_and_int64_millis_and_rejects_non_integers() {
        for (raw, expected_ms) in [
            (r#"{"x":{"$date":-2147483648}}"#, -2_147_483_648_i64),
            (r#"{"x":{"$date":-1}}"#, -1_i64),
            (r#"{"x":{"$date":0}}"#, 0_i64),
            (r#"{"x":{"$date":1}}"#, 1_i64),
            (r#"{"x":{"$date":2147483647}}"#, 2_147_483_647_i64),
            (r#"{"x":{"$date":-2147483649}}"#, -2_147_483_649_i64),
            (r#"{"x":{"$date":2147483648}}"#, 2_147_483_648_i64),
            (r#"{"x":{"$date":9223372036854775807}}"#, i64::MAX),
        ] {
            let doc = parse_lossless_mongo_doc(raw).unwrap();
            assert_eq!(
                doc.get("x"),
                Some(&Bson::DateTime(DateTime::from_millis(expected_ms))),
                "unexpected DateTime for {raw}"
            );
        }

        let bare_zero = parse_lossless_mongo_doc(r#"{"x":{"$date":0}}"#).unwrap();
        let long_zero = parse_lossless_mongo_doc(r#"{"x":{"$date":{"$numberLong":"0"}}}"#).unwrap();
        assert_eq!(bare_zero.get("x"), long_zero.get("x"));

        for invalid in [
            r#"{"x":{"$date":1.5}}"#,
            r#"{"x":{"$date":0.0}}"#,
            r#"{"x":{"$date":true}}"#,
            r#"{"x":{"$date":null}}"#,
            r#"{"x":{"$date":{"$numberDecimal":"0"}}}"#,
        ] {
            let err = parse_lossless_mongo_doc(invalid).unwrap_err().to_string();
            assert!(err.contains("invalid $date"), "expected invalid $date error for {invalid}, got {err}");
        }
    }

    #[test]
    fn compound_id_reordered_integer_keys_diverge_in_bson_bytes_and_replace_rejects_unmatched() {
        // Original BSON document has compound _id with non-ascending integer-like keys after a string key.
        let original_doc =
            parse_lossless_mongo_doc(r#"{"_id":{"b":1,"2":2,"1":3},"note":"A"}"#).unwrap();
        let original_id = original_doc.get_document("_id").unwrap().clone();
        let original_keys: Vec<&str> = original_id.keys().map(String::as_str).collect();
        assert_eq!(original_keys, vec!["b", "2", "1"]);

        // After round-tripping through JS object property order, integer-like keys ("1", "2")
        // are enumerated before non-integer keys ("b"), producing {"1": 3, "2": 2, "b": 1}.
        let js_reordered_id: Value = serde_json::from_str(r#"{"1":3,"2":2,"b":1}"#).unwrap();
        let reordered_filter = id_filter(parse_id_value(js_reordered_id).unwrap());
        let reordered_id = reordered_filter.get_document("_id").unwrap();
        let reordered_keys: Vec<&str> = reordered_id.keys().map(String::as_str).collect();
        assert_eq!(reordered_keys, vec!["1", "2", "b"]);

        let original_filter = doc! { "_id": original_id };
        let original_bytes = mongodb::bson::to_vec(&original_filter).unwrap();
        let reordered_bytes = mongodb::bson::to_vec(&reordered_filter).unwrap();
        assert_ne!(
            original_bytes, reordered_bytes,
            "reordered compound _id filter must produce distinct BSON bytes so it cannot falsely match the original document"
        );

        // When replace_one matches 0 documents (e.g. due to compound _id BSON byte mismatch),
        // ensure_replace_matched_one explicitly errors instead of succeeding silently.
        let zero_err = ensure_replace_matched_one(0).unwrap_err().to_string();
        assert!(
            zero_err.contains("document not found"),
            "expected 'document not found' error for matched_count=0, got {zero_err}"
        );
        let multi_err = ensure_replace_matched_one(2).unwrap_err().to_string();
        assert!(
            multi_err.contains("document not found"),
            "expected 'document not found' error for matched_count=2, got {multi_err}"
        );
        assert!(ensure_replace_matched_one(1).is_ok());
    }
}
