//! Move table data between a database and a user-selected local file.
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use futures::TryStreamExt;
use serde::Deserialize;
use serde_json::Value;
use sqlx::{
    AssertSqlSafe, Column, Connection, Executor, Row, SqlSafeStr, Statement, TypeInfo, ValueRef,
};
use tokio::io::{AsyncWriteExt, BufWriter};

use crate::{
    sql::{BrowserLease, MAX_ROWS, SqlPool, decode_lite, decode_my, decode_pg},
    sql_browser::TableFilter,
    sql_protection::{Token, is_single_read, table_predicate_tokens},
    sql_schema::identifier,
    store::Kind,
};

const MAX_IMPORT_ROWS: usize = 5_000;
const MAX_IMPORT_BYTES: usize = 5 * 1024 * 1024;
const D1_IMPORT_BYTES: usize = 90_000;

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Csv,
    Json,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FilteredExport {
    pub(crate) filter: Option<String>,
    visual_filter: Option<TableFilter>,
    order_by: Option<String>,
    order_desc: bool,
}

struct ExportSelect {
    sql: String,
    required_columns: Vec<String>,
    filtered: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ExportFailure {
    TransactionActive,
    Unsupported,
    FilterRejected,
    ProtectionDenied,
    Cancelled,
    Io,
    Other,
}

impl std::fmt::Display for ExportFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::TransactionActive => "Commit or roll back the transaction in the SQLite editor before exporting matching rows.",
            Self::Unsupported => "Filtered export is unavailable for this database.",
            Self::FilterRejected => "Check the applied filter and sort before exporting matching rows.",
            Self::ProtectionDenied => "Use visual filters on protected connections",
            Self::Cancelled => "Table export cancelled.",
            Self::Io => "Cannot write the export file.",
            Self::Other => "Cannot export matching rows.",
        })
    }
}

impl std::error::Error for ExportFailure {}

async fn check_sqlite_export(conn: &mut sqlx::SqliteConnection) -> Result<()> {
    // SQLx transaction depth misses raw BEGIN and SAVEPOINT in the editor.
    let mut handle = conn.lock_handle().await?;
    let ptr = handle.as_raw_handle().as_ptr();
    // SAFETY: the pool lease and locked handle keep this pointer valid and exclusive.
    let autocommit = unsafe { libsqlite3_sys::sqlite3_get_autocommit(ptr) };
    ensure!(autocommit != 0, ExportFailure::TransactionActive);
    Ok(())
}

fn sqlite_filter_rejected(code: Option<&str>, message: &str) -> bool {
    // SQLITE_ERROR is generic. Only recognize known SQLite parser diagnostics.
    if code != Some("1") {
        return false;
    }
    let detail = |prefix: &str, suffix: &str| {
        message
            .strip_prefix(prefix)
            .and_then(|s| s.strip_suffix(suffix))
            .is_some_and(|s| !s.trim().is_empty())
    };
    message == "syntax error"
        || detail("near \"", "\": syntax error")
        || detail("no such column: ", "")
        || detail("unrecognized token: \"", "\"")
        || detail("no such function: ", "")
        || detail("misuse of aggregate: ", "()")
        || detail("misuse of aggregate function ", "()")
}

fn filtered_prepare_error(error: sqlx::Error) -> anyhow::Error {
    let Some(db) = error.as_database_error() else {
        return error.into();
    };
    let rejected = if db.try_downcast_ref::<sqlx::sqlite::SqliteError>().is_some() {
        sqlite_filter_rejected(db.code().as_deref(), db.message())
    } else if let Some(mysql) = db.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>() {
        // MySQL uses SQLSTATE 42000 for both syntax errors and access denial.
        matches!(mysql.number(), 1052 | 1054 | 1064)
    } else {
        matches!(db.code().as_deref(), Some("42601" | "42702" | "42703"))
    };
    anyhow::Error::new(error).context(if rejected {
        ExportFailure::FilterRejected
    } else {
        ExportFailure::Other
    })
}

impl SqlPool {
    pub async fn import_rows(
        &self,
        schema: &str,
        table: &str,
        columns: Vec<String>,
        rows: Vec<Vec<Value>>,
    ) -> Result<usize> {
        identifier(schema)?;
        identifier(table)?;
        ensure!(
            !columns.is_empty() && (1..=MAX_IMPORT_ROWS).contains(&rows.len()),
            "Map at least one column and import between 1 and 5,000 rows"
        );
        ensure!(
            serde_json::to_vec(&rows)?.len() <= MAX_IMPORT_BYTES,
            "Mapped data exceeds 5 MiB"
        );
        let table_info = self.tables(schema).await?;
        ensure!(
            table_info
                .iter()
                .any(|item| item.name == table && item.kind == "table"),
            "Import destination is not a table"
        );
        let structure = self.structure(schema, table).await?;
        let available: HashMap<&str, &str> = structure
            .rows
            .iter()
            .filter_map(|row| Some((row.first()?.as_str()?, row.get(1)?.as_str()?)))
            .collect();
        let mut unique = HashSet::new();
        let mut binary = Vec::with_capacity(columns.len());
        for col in &columns {
            let ty = available
                .get(col.as_str())
                .with_context(|| format!("Invalid destination column: {col}"))?;
            ensure!(unique.insert(col), "Duplicate destination column: {col}");
            let base = ty
                .split('(')
                .next()
                .unwrap_or(ty)
                .trim()
                .to_ascii_uppercase();
            binary.push(matches!(
                base.as_str(),
                "BLOB" | "TINYBLOB" | "MEDIUMBLOB" | "LONGBLOB" | "BINARY" | "VARBINARY" | "BYTEA"
            ));
        }
        self.ensure_transactional(schema, table).await?;

        let target = self.table_ref(schema, table);
        let columns = columns
            .iter()
            .map(|col| self.quote_ident(col))
            .collect::<Vec<_>>()
            .join(", ");
        let mut statements = Vec::new();
        let prefix = format!("INSERT INTO {target} ({columns}) VALUES ");
        let mut batch = prefix.clone();
        let count = rows.len();
        let mut batch_count = 0;
        for row in rows {
            ensure!(
                row.len() == unique.len()
                    && row
                        .iter()
                        .all(|value| !value.is_object() && !value.is_array()),
                "Invalid mapped row"
            );
            let values = row
                .iter()
                .zip(&binary)
                .map(|(value, binary)| {
                    if !binary || value.is_null() {
                        return Ok(self.value_lit(value));
                    }
                    let hex = value
                        .as_str()
                        .and_then(|text| text.strip_prefix("0x"))
                        .context("Binary values must use 0x followed by hexadecimal bytes")?;
                    ensure!(
                        hex.len().is_multiple_of(2) && hex.bytes().all(|b| b.is_ascii_hexdigit()),
                        "Invalid hexadecimal binary value"
                    );
                    Ok(if self.dialect() == Kind::Postgres {
                        format!("pg_catalog.decode('{hex}', 'hex')")
                    } else {
                        format!("X'{hex}'")
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            let tuple = format!("({})", values.join(", "));
            if batch_count > 0 && batch.len() + tuple.len() + 2 > 64 * 1024 {
                statements.push((std::mem::replace(&mut batch, prefix.clone()), batch_count));
                batch_count = 0;
            }
            if batch_count > 0 {
                batch.push_str(", ");
            }
            batch.push_str(&tuple);
            batch_count += 1;
        }
        statements.push((batch, batch_count));

        macro_rules! insert {
            ($pool:expr) => {{
                let mut tx = $pool.begin().await?;
                for (statement, count) in &statements {
                    let effect = sqlx::raw_sql(AssertSqlSafe(statement.as_str()))
                        .execute(&mut *tx)
                        .await?;
                    ensure!(
                        effect.rows_affected() == *count,
                        "Some imported rows were rejected; the import was rolled back"
                    );
                }
                tx.commit().await?;
            }};
        }
        match self {
            Self::My(p) | Self::BrowserMy(p) => insert!(p),
            Self::Pg(p) | Self::BrowserPg(p) => insert!(p),
            Self::Lite(p) => insert!(p),
            Self::D1(c) => {
                let sql = statements.into_iter().flat_map(|(statement, count)| [
                    statement,
                    format!("SELECT CASE WHEN changes() = {count} THEN 1 ELSE json('dbdock: rows skipped') END"),
                ]).collect::<Vec<_>>().join(";\n");
                ensure!(
                    sql.len() <= D1_IMPORT_BYTES,
                    "D1 import exceeds 90 KB of SQL; split the file into smaller imports"
                );
                c.query(&sql).await?;
            }
        }
        Ok(count)
    }

    fn table_export_select(
        &self,
        schema: &str,
        table: &str,
        scope: Option<FilteredExport>,
    ) -> Result<ExportSelect> {
        identifier(schema)?;
        identifier(table)?;
        let Some(scope) = scope else {
            return Ok(ExportSelect {
                sql: format!("SELECT * FROM {}", self.table_ref(schema, table)),
                required_columns: Vec::new(),
                filtered: false,
            });
        };
        ensure!(!matches!(self, Self::D1(_)), ExportFailure::Unsupported);
        let FilteredExport {
            filter,
            visual_filter,
            order_by,
            order_desc,
        } = scope;
        ensure!(
            filter.is_some() != visual_filter.is_some() && (!order_desc || order_by.is_some()),
            "Invalid table export scope"
        );
        let mut required_columns = Vec::new();
        if let Some(name) = &order_by {
            identifier(name)?;
            required_columns.push(name.clone());
        }
        if let Some(visual) = &visual_filter {
            ensure!(!visual.conditions.is_empty(), "Empty visual filter");
            for condition in &visual.conditions {
                identifier(&condition.column)?;
                required_columns.push(condition.column.clone());
            }
        }
        let predicate = if let Some(raw) = filter.as_deref().map(str::trim) {
            let tokens = table_predicate_tokens(raw, self.dialect())
                .context("Cannot export this SQL filter")?;
            // SQLite can interpret a missing double-quoted column as a string.
            if matches!(self, Self::Lite(_)) {
                for (i, token) in tokens.iter().enumerate() {
                    if let Token::Quoted(name) = token
                        && name.starts_with('"')
                        && tokens.get(i + 1) != Some(&Token::Symbol(b'.'))
                    {
                        required_columns.push(name[1..name.len() - 1].replace("\"\"", "\""));
                    }
                }
            }
            Some(format!("({raw})"))
        } else {
            None
        };
        let source = self.ordered_table_source(
            schema,
            table,
            predicate.as_deref(),
            visual_filter,
            order_by.as_deref(),
            order_desc,
        )?;
        let sql = format!("SELECT *{source}");
        if predicate.is_some() {
            ensure!(
                is_single_read(&sql, self.dialect()),
                "Cannot export this SQL filter"
            );
        }
        Ok(ExportSelect {
            sql,
            required_columns,
            filtered: true,
        })
    }

    pub(crate) async fn stage_table_export(
        &self,
        schema: &str,
        table: &str,
        path: &Path,
        format: ExportFormat,
        scope: Option<FilteredExport>,
        progress: impl FnMut(u64),
    ) -> Result<PendingExport> {
        let filtered = scope.is_some();
        let select = self
            .table_export_select(schema, table, scope)
            .map_err(|error| {
                if filtered && !error.is::<ExportFailure>() {
                    error.context(ExportFailure::FilterRejected)
                } else {
                    error
                }
            })?;
        self.export_rows(select, path, format, Some((schema, table)), progress)
            .await
    }

    pub(crate) async fn export_query(
        &self,
        sql: String,
        path: &Path,
        format: ExportFormat,
        progress: impl FnMut(u64),
    ) -> Result<u64> {
        ensure!(
            self.exportable(&sql),
            "Only a single ordinary read can be exported."
        );
        let select = ExportSelect {
            sql,
            required_columns: Vec::new(),
            filtered: false,
        };
        self.export_rows(select, path, format, None, progress)
            .await?
            .publish()
            .await
    }

    async fn export_rows(
        &self,
        select: ExportSelect,
        path: &Path,
        format: ExportFormat,
        table: Option<(&str, &str)>,
        mut progress: impl FnMut(u64),
    ) -> Result<PendingExport> {
        let ExportSelect {
            sql,
            required_columns,
            filtered,
        } = select;
        let mut output = TableWriter::new(path, format).await?;
        macro_rules! stream {
            ($conn:ident, $decode:ident) => {{
                // Cached prepare metadata can predate DDL, even when the stream is empty.
                $conn.clear_cached_statements().await?;
                let statement = match (&mut *$conn)
                    .prepare(AssertSqlSafe(sql.as_str()).into_sql_str())
                    .await
                {
                    Ok(statement) => statement,
                    Err(e) if filtered => return Err(filtered_prepare_error(e)),
                    Err(e) => return Err(e.into()),
                };
                let columns = statement
                    .columns()
                    .iter()
                    .map(|col| col.name().to_string())
                    .collect::<Vec<_>>();
                ensure!(
                    required_columns
                        .iter()
                        .all(|name| columns.iter().any(|col| {
                            col == name
                                || (matches!(self, Self::Lite(_)) && col.eq_ignore_ascii_case(name))
                        })),
                    ExportFailure::FilterRejected
                );
                output.header(&columns).await?;
                let mut rows = sqlx::raw_sql(AssertSqlSafe(sql.as_str())).fetch(&mut *$conn);
                while let Some(row) = rows.try_next().await? {
                    if output.rows == 0 {
                        ensure!(
                            row.columns()
                                .iter()
                                .map(|c| c.name())
                                .eq(columns.iter().map(String::as_str)),
                            "Export columns have changed. Reload the table."
                        );
                    }
                    let values = (0..row.len())
                        .map(|i| {
                            let raw = row.try_get_raw(i)?;
                            let kind = raw.type_info();
                            let name = kind.name();
                            if !raw.is_null()
                                && matches!(
                                    name,
                                    "BLOB"
                                        | "TINYBLOB"
                                        | "MEDIUMBLOB"
                                        | "LONGBLOB"
                                        | "BINARY"
                                        | "VARBINARY"
                                        | "BYTEA"
                                )
                            {
                                let bytes = row.try_get_unchecked::<Vec<u8>, _>(i)?;
                                Ok(Value::String(blob_hex(bytes)))
                            } else {
                                Ok($decode(&row, i))
                            }
                        })
                        .collect::<Result<Vec<_>>>()?;
                    output.row(&values).await?;
                    if output.rows.is_multiple_of(1000) {
                        progress(output.rows);
                    }
                }
            }};
        }
        macro_rules! browse {
            ($pool:expr, $decode:ident) => {{
                let mut lease = BrowserLease::new($pool.acquire().await?);
                let conn = &mut *lease.conn;
                stream!(conn, $decode);
                lease.finish();
            }};
        }
        match self {
            Self::BrowserMy(p) => browse!(p, decode_my),
            Self::BrowserPg(p) => browse!(p, decode_pg),
            // Query exports use the editor session, which may own an open transaction.
            Self::My(p) => {
                let mut conn = p.acquire().await?;
                stream!(conn, decode_my);
            }
            Self::Pg(p) => {
                let mut conn = p.acquire().await?;
                stream!(conn, decode_pg);
            }
            Self::Lite(p) => {
                let mut conn = if filtered {
                    // Cancelling SQLx acquire mid-ping can discard the editor's only connection.
                    let mut conn = tokio::spawn(p.acquire()).await??;
                    check_sqlite_export(&mut conn).await?;
                    conn
                } else {
                    p.acquire().await?
                };
                if let Some((schema, table)) = table {
                    // Step a metadata read so SQLite checks the schema cookie after external DDL.
                    let pragma = format!(
                        "PRAGMA {}.table_xinfo({})",
                        self.quote_ident(schema),
                        self.quote_lit(table)
                    );
                    sqlx::raw_sql(AssertSqlSafe(pragma))
                        .fetch_optional(&mut *conn)
                        .await?;
                }
                stream!(conn, decode_lite);
            }
            Self::D1(c) => {
                let (schema, table) = table.context("Streaming export is unavailable for D1")?;
                let result = c
                    .export_data(&format!("{sql} LIMIT {}", MAX_ROWS + 1))
                    .await?
                    .into_iter()
                    .next()
                    .context("No result from D1")?;
                ensure!(
                    !result.truncated,
                    "D1 export exceeds 5,000 rows; use a filtered SQL query instead"
                );
                let columns = if result.columns.is_empty() {
                    self.structure(schema, table)
                        .await?
                        .rows
                        .iter()
                        .filter_map(|row| row.first()?.as_str().map(str::to_owned))
                        .collect()
                } else {
                    result.columns
                };
                output.header(&columns).await?;
                for row in &result.rows {
                    output.row(row).await?;
                }
            }
        }
        progress(output.rows);
        output.finish(path).await
    }
}

struct TemporaryExport(PathBuf);

impl Drop for TemporaryExport {
    fn drop(&mut self) {
        // The destination is replaced only after the complete export is flushed.
        let _ = std::fs::remove_file(&self.0);
    }
}

pub(crate) struct PendingExport {
    temp: TemporaryExport,
    destination: PathBuf,
    rows: u64,
}

impl PendingExport {
    pub(crate) async fn publish(self) -> Result<u64> {
        tokio::fs::rename(&self.temp.0, &self.destination).await?;
        Ok(self.rows)
    }
}

struct TableWriter {
    file: BufWriter<tokio::fs::File>,
    temp: TemporaryExport,
    format: ExportFormat,
    rows: u64,
}

impl TableWriter {
    async fn new(destination: &Path, format: ExportFormat) -> Result<Self> {
        let parent = destination.parent().ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, "Invalid export path")
        })?;
        let path = parent.join(format!(".dbdock-export-{}.tmp", uuid::Uuid::new_v4()));
        // Keep creation and guard ownership together even if the await is cancelled.
        let (file, temp) = tokio::task::spawn_blocking(move || {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            options
                .open(&path)
                .map(|file| (file, TemporaryExport(path)))
        })
        .await??;
        Ok(Self {
            file: BufWriter::new(tokio::fs::File::from_std(file)),
            temp,
            format,
            rows: 0,
        })
    }

    async fn header(&mut self, columns: &[String]) -> Result<()> {
        match self.format {
            ExportFormat::Csv => {
                self.record(
                    &columns
                        .iter()
                        .cloned()
                        .map(Value::String)
                        .collect::<Vec<_>>(),
                )
                .await?
            }
            ExportFormat::Json => {
                self.file.write_all(b"{\"columns\":").await?;
                self.file.write_all(&serde_json::to_vec(columns)?).await?;
                self.file.write_all(b",\"rows\":[\n").await?;
            }
        }
        Ok(())
    }

    async fn row(&mut self, values: &[Value]) -> Result<()> {
        if matches!(self.format, ExportFormat::Json) && self.rows > 0 {
            self.file.write_all(b",\n").await?;
        }
        self.record(values).await?;
        self.rows += 1;
        Ok(())
    }

    async fn record(&mut self, values: &[Value]) -> Result<()> {
        let bytes = match self.format {
            ExportFormat::Json => serde_json::to_vec(values)?,
            ExportFormat::Csv => {
                let cells = values.iter().map(csv_cell).collect::<Vec<_>>();
                (cells.join(",") + "\r\n").into_bytes()
            }
        };
        self.file.write_all(&bytes).await?;
        Ok(())
    }

    async fn finish(mut self, destination: &Path) -> Result<PendingExport> {
        if matches!(self.format, ExportFormat::Json) {
            self.file.write_all(b"\n]}\n").await?;
        }
        self.file.flush().await?;
        self.file.get_ref().sync_all().await?;
        Ok(PendingExport {
            temp: self.temp,
            destination: destination.to_owned(),
            rows: self.rows,
        })
    }
}

pub(crate) fn blob_hex(bytes: Vec<u8>) -> String {
    use std::fmt::Write;
    let mut hex = String::with_capacity(2 + bytes.len() * 2);
    hex.push_str("0x");
    for byte in bytes {
        write!(hex, "{byte:02x}").expect("writing to String");
    }
    hex
}

fn csv_cell(value: &Value) -> String {
    if value.is_null() {
        return String::new();
    }
    let text = value
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| value.to_string());
    let formula = value.is_string()
        && (text.starts_with(['\t', '\r', '\n'])
            || text.trim_start().starts_with(['=', '+', '-', '@']));
    let prefix = if formula { "'" } else { "" };
    format!("\"{prefix}{}\"", text.replace('"', "\"\""))
}

#[cfg(test)]
mod network_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_schema::SchemaChange;
    use serde_json::json;
    use sqlx::{mysql::MySqlPoolOptions, postgres::PgPoolOptions, sqlite::SqlitePoolOptions};

    pub(super) fn temp_dir() -> PathBuf {
        let path = std::env::temp_dir().join(format!("dbdock-transfer-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path).unwrap();
        path
    }

    async fn entire_table(
        db: &SqlPool,
        schema: &str,
        table: &str,
        path: &Path,
        format: ExportFormat,
    ) -> Result<u64> {
        db.stage_table_export(schema, table, path, format, None, |_| {})
            .await?
            .publish()
            .await
    }

    async fn change(db: &SqlPool, schema: &str, table: &str, draft: Value) {
        let change: SchemaChange = serde_json::from_value(draft).unwrap();
        let sql = db.schema_sql(schema, table, &change).unwrap();
        db.apply_schema(sql).await.unwrap();
    }

    async fn exercise(db: SqlPool, schema: &str) {
        let table = "transfer qa";
        change(&db, schema, table, json!({"op":"create","columns":[
            {"name":"id", "dataType":"integer", "notNull":false, "primaryKey":true, "defaultValue":null},
            {"name":"label", "dataType":"text", "notNull":false, "primaryKey":false, "defaultValue":null},
            {"name":"bytes", "dataType":"binary", "notNull":false, "primaryKey":false, "defaultValue":null}
        ]})).await;
        change(&db, schema, table, json!({"op":"add","column":{
            "name":"status", "dataType":"varchar", "notNull":true, "primaryKey":false, "defaultValue":"it's new"
        }})).await;
        change(
            &db,
            schema,
            table,
            json!({"op":"rename","column":"status","newName":"state"}),
        )
        .await;
        if db.dialect() != Kind::Sqlite {
            change(
                &db,
                schema,
                table,
                json!({"op":"default","column":"state","value":"it's new"}),
            )
            .await;
        }
        if db.dialect() == Kind::Postgres {
            change(
                &db,
                schema,
                table,
                json!({"op":"type","column":"id","dataType":"bigint"}),
            )
            .await;
            change(
                &db,
                schema,
                table,
                json!({"op":"nullability","column":"state","notNull":false}),
            )
            .await;
        }
        let names = ["id", "label", "bytes"].map(str::to_owned).to_vec();
        let hex = format!("0x{}", "ff".repeat(4200));
        assert_eq!(
            db.import_rows(
                schema,
                table,
                names.clone(),
                vec![vec![
                    json!(1),
                    json!("quote '\" and backslash \\"),
                    json!(hex)
                ]]
            )
            .await
            .unwrap(),
            1
        );

        // Force more than one INSERT, then fail in a later batch.
        let failure = vec![
            vec![json!(2), json!("x".repeat(65_536)), Value::Null],
            vec![json!(1), json!("duplicate"), Value::Null],
        ];
        assert!(db.import_rows(schema, table, names, failure).await.is_err());
        let dir = temp_dir();
        let path = dir.join("result.json");
        assert_eq!(
            entire_table(&db, schema, table, &path, ExportFormat::Json)
                .await
                .unwrap(),
            1
        );
        let result: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(result["columns"], json!(["id", "label", "bytes", "state"]));
        assert_eq!(
            result["rows"],
            json!([[1, "quote '\" and backslash \\", hex, "it's new"]])
        );
        change(&db, schema, table, json!({"op":"drop","column":"state"})).await;
        assert!(
            entire_table(&db, schema, "no such table", &path, ExportFormat::Json)
                .await
                .is_err()
        );
        let after: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(after, result);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
        db.execute(format!("DROP TABLE {}", db.table_ref(schema, table)))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn sqlite_schema_import_and_export() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        exercise(SqlPool::Lite(pool), "main").await;
    }

    #[tokio::test]
    async fn sqlite_entire_table_preserves_missing_table_error() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let legacy = pool
            .describe(r#"SELECT * FROM "main"."missing""#.into_sql_str())
            .await
            .unwrap_err()
            .to_string();
        assert_eq!(
            legacy,
            "error returned from database: (code: 1) no such table: main.missing"
        );
        let dir = temp_dir();
        let path = dir.join("rows.json");
        let db = SqlPool::Lite(pool);
        let error = entire_table(&db, "main", "missing", &path, ExportFormat::Json)
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), legacy);
        std::fs::remove_dir(dir).unwrap();
    }

    pub(super) fn filtered(scope: Value) -> Option<FilteredExport> {
        Some(serde_json::from_value(scope).unwrap())
    }

    #[test]
    fn sqlite_filter_rejection_requires_a_known_parser_diagnostic_and_code() {
        for message in [
            "syntax error",
            "near \")\": syntax error",
            "no such column: missing",
            "unrecognized token: \"@\"",
            "no such function: missing",
            "misuse of aggregate: sum()",
            "misuse of aggregate function count()",
        ] {
            assert!(sqlite_filter_rejected(Some("1"), message), "{message}");
            for code in [None, Some("5"), Some("6"), Some("23"), Some("257")] {
                assert!(
                    !sqlite_filter_rejected(code, message),
                    "{code:?}: {message}"
                );
            }
        }
        for message in [
            "incomplete input",
            "no such table: sample",
            "database is locked",
            "database table is locked",
            "not authorized",
            "access to sample.id is prohibited",
            "unknown diagnostic",
            "(code: 1) no such column: missing",
            "no such table: near \"x\": syntax error",
            "prefix no such function: missing",
            "near \"x\": syntax error in trigger",
            "near x: syntax error",
            "near \"\": syntax error",
            "unrecognized token: @",
            "unrecognized token: \"@\" trailing",
            "no such column: ",
            "no such function: ",
            "misuse of aggregate: ()",
            "misuse of aggregate function",
        ] {
            assert!(!sqlite_filter_rejected(Some("1"), message), "{message}");
        }
    }

    async fn check_export_after_alter(matches: bool) {
        for use_filter in [true, false] {
            let pool = SqlitePoolOptions::new()
                .max_connections(1)
                .connect("sqlite::memory:")
                .await
                .unwrap();
            let db = SqlPool::Lite(pool.clone());
            let dir = temp_dir();
            let path = dir.join("rows.json");
            let scope = || {
                use_filter.then(|| {
                    serde_json::from_value(json!({"filter":"id > 0","orderDesc":false})).unwrap()
                })
            };
            let mut conn = pool.acquire().await.unwrap();
            sqlx::raw_sql("CREATE TABLE sample(id INTEGER)")
                .execute(&mut *conn)
                .await
                .unwrap();
            if matches {
                sqlx::raw_sql("INSERT INTO sample VALUES (7)")
                    .execute(&mut *conn)
                    .await
                    .unwrap();
            }
            if use_filter {
                sqlx::raw_sql("INSERT INTO sample VALUES (-1)")
                    .execute(&mut *conn)
                    .await
                    .unwrap();
            }
            let sql = db
                .table_export_select("main", "sample", scope())
                .unwrap()
                .sql;
            let old = (&mut *conn)
                .prepare(AssertSqlSafe(sql).into_sql_str())
                .await
                .unwrap();
            assert_eq!(old.columns().len(), 1);
            sqlx::raw_sql("ALTER TABLE sample ADD COLUMN label TEXT DEFAULT 'new'")
                .execute(&mut *conn)
                .await
                .unwrap();
            drop(conn);
            let result = db
                .stage_table_export("main", "sample", &path, ExportFormat::Json, scope(), |_| {})
                .await
                .unwrap();
            assert_eq!(result.publish().await.unwrap(), u64::from(matches));
            let data: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
            assert_eq!(data["columns"], json!(["id", "label"]));
            assert_eq!(
                data["rows"],
                if matches {
                    json!([[7, "new"]])
                } else {
                    json!([])
                }
            );
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[tokio::test]
    async fn sqlite_export_refreshes_cached_columns_after_alter_with_rows() {
        check_export_after_alter(true).await;
    }

    #[tokio::test]
    async fn sqlite_export_refreshes_cached_columns_after_alter_without_rows() {
        check_export_after_alter(false).await;
    }

    async fn check_export_after_external_rename(use_filter: bool, matches: bool) {
        let dir = temp_dir();
        let file = dir.join("fixture.db");
        let path = dir.join("export.json");
        let mut writer = sqlx::SqliteConnection::connect_with(
            &sqlx::sqlite::SqliteConnectOptions::new()
                .filename(&file)
                .create_if_missing(true),
        )
        .await
        .unwrap();
        let cfg = serde_json::from_value(json!({"name":"fixture", "kind":"sqlite", "file":file}))
            .unwrap();
        let db = crate::sql::connect(&cfg, "", 0, None, false)
            .await
            .unwrap()
            .pool;
        let SqlPool::Lite(pool) = &db else {
            panic!("expected SQLite")
        };
        assert_eq!(pool.options().get_max_connections(), 1);
        let table = "sam\"ple's";
        let target = db.table_ref("main", table);
        db.editor_results(&format!(
            "CREATE TEMP TABLE marker AS SELECT 42 AS value; \
             CREATE TABLE {target}(id INTEGER, old_label TEXT)"
        ))
        .await
        .unwrap();
        if matches {
            db.editor_results(&format!("INSERT INTO {target} VALUES (7, 'keep')"))
                .await
                .unwrap();
        }
        if use_filter {
            db.editor_results(&format!("INSERT INTO {target} VALUES (-1, 'skip')"))
                .await
                .unwrap();
        }

        let export = || {
            let scope = if use_filter {
                filtered(json!({"filter":"id > 0","orderDesc":false}))
            } else {
                None
            };
            db.stage_table_export("main", table, &path, ExportFormat::Json, scope, |_| {})
        };
        let expected = if matches {
            json!([[7, "keep"]])
        } else {
            json!([])
        };
        for label in ["old_label", "new_label"] {
            if label == "new_label" {
                // No intervening SQL on the reader after the independent DDL commits.
                sqlx::raw_sql(AssertSqlSafe(format!(
                    "BEGIN; ALTER TABLE {target} RENAME COLUMN old_label TO new_label; COMMIT"
                )))
                .execute(&mut writer)
                .await
                .unwrap();
            }
            let count = export().await.unwrap().publish().await.unwrap();
            let data: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            assert_eq!(count, u64::from(matches));
            assert_eq!(data["columns"], json!(["id", label]));
            assert_eq!(data["rows"], expected);
        }
        // Only the original physical connection has this TEMP table.
        let marker = db
            .editor_results("SELECT value FROM temp.marker")
            .await
            .unwrap();
        assert_eq!(marker[0].rows[0][0], 42);
        writer.close().await.unwrap();
        pool.close().await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn sqlite_table_export_after_external_rename_with_rows() {
        check_export_after_external_rename(false, true).await;
    }

    #[tokio::test]
    async fn sqlite_table_export_after_external_rename_without_rows() {
        check_export_after_external_rename(false, false).await;
    }

    #[tokio::test]
    async fn sqlite_filtered_export_after_external_rename_with_rows() {
        check_export_after_external_rename(true, true).await;
    }

    #[tokio::test]
    async fn sqlite_filtered_export_after_external_rename_without_rows() {
        check_export_after_external_rename(true, false).await;
    }

    #[tokio::test]
    async fn sqlite_editor_pool_keeps_its_only_connection_until_disconnect() {
        let dir = temp_dir();
        let path = dir.join("editor.sqlite");
        std::fs::File::create(&path).unwrap();
        let cfg =
            serde_json::from_value(json!({"name":"fixture", "kind":"sqlite","file":path})).unwrap();
        let session = crate::sql::connect(&cfg, "", 0, None, false).await.unwrap();
        assert!(session.browser.is_none());
        let SqlPool::Lite(pool) = session.pool else {
            panic!("expected SQLite")
        };
        assert_eq!(pool.options().get_max_connections(), 1);
        assert_eq!(pool.options().get_idle_timeout(), None);
        assert_eq!(pool.options().get_max_lifetime(), None);
        pool.close().await;
        assert!(pool.is_closed());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn filtered_select_matches_the_browser_without_paging_or_versions() {
        let mysql = SqlPool::BrowserMy(
            MySqlPoolOptions::new().connect_lazy_with(sqlx::mysql::MySqlConnectOptions::new()),
        );
        let postgres = SqlPool::BrowserPg(
            PgPoolOptions::new()
                .connect_lazy_with(sqlx::postgres::PgConnectOptions::new_without_pgpass()),
        );
        let sqlite = SqlPool::Lite(
            SqlitePoolOptions::new()
                .connect_lazy("sqlite::memory:")
                .unwrap(),
        );
        let name = "a`b\"c";
        for (db, table, column, cast) in [
            (mysql, "`s`.`t`", "`a``b\"c`", "CHAR"),
            (postgres, "\"s\".\"t\"", "\"a`b\"\"c\"", "TEXT"),
            (sqlite, "\"s\".\"t\"", "\"a`b\"\"c\"", "TEXT"),
        ] {
            let visual = json!({"matchAny":true,"conditions":[
                {"column":name,"operator":"contains","value":"o'%_!"},
                {"column":name,"operator":"isNull","value":""}
            ]});
            let scope = filtered(json!({"visualFilter":visual,"orderBy":name,"orderDesc":false}));
            let select = db.table_export_select("s", "t", scope).unwrap();
            let source = db
                .ordered_table_source(
                    "s",
                    "t",
                    None,
                    Some(serde_json::from_value(visual).unwrap()),
                    Some(name),
                    false,
                )
                .unwrap();
            assert_eq!(select.sql, format!("SELECT *{source}"));
            assert_eq!(
                select.sql,
                format!(
                    "SELECT * FROM {table} WHERE CAST({column} AS {cast}) LIKE '%o''!%!_!!%' ESCAPE '!' OR {column} IS NULL ORDER BY {column} ASC"
                )
            );
            let literal = "o'\\%";
            let scope = filtered(json!({"orderDesc":false,"visualFilter":{"matchAny":false,
                "conditions":[{"column":name,"operator":"equals","value":literal}]
            }}));
            assert_eq!(
                db.table_export_select("s", "t", scope).unwrap().sql,
                format!(
                    "SELECT * FROM {table} WHERE {column} = {}",
                    db.quote_lit(literal)
                )
            );
            let raw = "id IN (1, 2) AND (id > 0 OR label = 'LIMIT; --')";
            let scope = filtered(json!({"filter":raw,"orderBy":name,"orderDesc":true}));
            let select = db.table_export_select("s", "t", scope).unwrap();
            assert_eq!(
                select.sql,
                format!("SELECT * FROM {table} WHERE ({raw}) ORDER BY {column} DESC")
            );
            assert!(is_single_read(&select.sql, db.dialect()));
            let all = db.table_export_select("s", "t", None).unwrap();
            assert_eq!(all.sql, format!("SELECT * FROM {table}"));
            for raw in [
                " ",
                "-- only a comment",
                "id = 1 /* hidden */",
                "id > 0 -- hidden",
                "id > 0 # hidden",
                "id=1) OR (id=2",
                "id=1) ORDER BY (id",
                "id > 0) LIMIT 1 --",
                "id IN (1, 2",
                "id=1; SELECT 2",
                "id=1 UNION SELECT * FROM t",
                "id=1 ORDER BY id",
                "id=1 LIMIT 2",
                "id=1 OFFSET 2",
                "id=1 GROUP BY id",
                "id=1 FOR UPDATE",
                "id IN (SELECT id FROM t)",
                "id = ?",
                "SELECT 1",
                "custom_function(id)",
                "id = 'bad",
                "id=1 /*! LIMIT 1 */",
            ] {
                let scope = filtered(json!({"filter":raw,"orderBy":name,"orderDesc":true}));
                assert!(db.table_export_select("s", "t", scope).is_err(), "{raw}");
            }
        }
        let d1 =
            SqlPool::D1(crate::d1::D1Client::new("fixture", "db", Some("fixture".into())).unwrap());
        let scope = filtered(json!({"filter":"id=1","orderBy":"id","orderDesc":true}));
        assert!(d1.table_export_select("main", "sample", scope).is_err());
        assert_eq!(
            d1.table_export_select("main", "sample", None).unwrap().sql,
            "SELECT * FROM \"sample\""
        );
    }

    async fn sample_db() -> SqlPool {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let db = SqlPool::Lite(pool);
        db.execute(
            "CREATE TABLE sample(id INTEGER, label TEXT); \
             WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<5003) \
             INSERT INTO sample SELECT n, CASE WHEN n>2 THEN 'a%_!' ELSE 'axb' END FROM nums"
                .into(),
        )
        .await
        .unwrap();
        db
    }

    #[tokio::test]
    async fn sqlite_filtered_csv_and_json_stream_zero_and_5001_matches_with_progress() {
        let db = sample_db().await;
        let dir = temp_dir();
        let path = dir.join("result");
        let visual = json!({"matchAny":false,"conditions":[
            {"column":"label","operator":"contains","value":"%_!"},
            {"column":"id","operator":"isNotNull","value":""}
        ]});
        let mut pages = Vec::new();
        loop {
            let page = db
                .table_data(
                    "main",
                    "sample",
                    1000,
                    pages.len() as u64,
                    Some("id".into()),
                    true,
                    None,
                    Some(serde_json::from_value(visual.clone()).unwrap()),
                    true,
                )
                .await
                .unwrap();
            assert_eq!(page.row_versions.len(), page.result.rows.len());
            pages.extend(page.result.rows);
            if !page.has_more {
                break;
            }
        }
        assert_eq!(pages.len(), 5001);
        assert_eq!(pages[0], [json!(5003), json!("a%_!")]);
        assert_eq!(pages[5000], [json!(3), json!("a%_!")]);
        let empty = db
            .table_data(
                "main",
                "sample",
                1000,
                0,
                None,
                false,
                Some("id < 0".into()),
                None,
                false,
            )
            .await
            .unwrap();
        assert!(empty.result.rows.is_empty());
        for format in [ExportFormat::Csv, ExportFormat::Json] {
            for (scope, expected) in [
                (
                    json!({"filter":"id < 0","orderDesc":false}),
                    &empty.result.rows,
                ),
                (
                    json!({"visualFilter":visual,"orderBy":"id","orderDesc":true}),
                    &pages,
                ),
            ] {
                std::fs::write(&path, "previous").unwrap();
                let mut progress = Vec::new();
                let pending = db
                    .stage_table_export("main", "sample", &path, format, filtered(scope), |n| {
                        progress.push(n)
                    })
                    .await
                    .unwrap();
                assert_eq!(std::fs::read_to_string(&path).unwrap(), "previous");
                assert_eq!(pending.publish().await.unwrap(), expected.len() as u64);
                assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
                if expected.is_empty() {
                    assert_eq!(progress, [0]);
                } else {
                    assert_eq!(progress, [1000, 2000, 3000, 4000, 5000, 5001]);
                }
                let data = std::fs::read_to_string(&path).unwrap();
                match format {
                    ExportFormat::Csv => {
                        let mut lines = data.lines();
                        assert_eq!(lines.next(), Some("\"id\",\"label\""));
                        for row in expected {
                            assert_eq!(lines.next().unwrap(), format!("\"{}\",{}", row[0], row[1]));
                        }
                        assert_eq!(lines.next(), None);
                    }
                    ExportFormat::Json => {
                        let value: Value = serde_json::from_str(&data).unwrap();
                        assert_eq!(value["columns"], json!(["id", "label"]));
                        assert_eq!(value["rows"], json!(expected));
                    }
                }
            }
        }
        for (scope, count, first) in [
            (
                json!({"filter":"\"id\" <= 2","orderBy":"id","orderDesc":false}),
                2,
                1,
            ),
            (
                json!({"filter":"id>=2","orderBy":"id","orderDesc":true}),
                5002,
                5003,
            ),
        ] {
            let pending = db
                .stage_table_export(
                    "main",
                    "sample",
                    &path,
                    ExportFormat::Json,
                    filtered(scope),
                    |_| {},
                )
                .await
                .unwrap();
            assert_eq!(pending.publish().await.unwrap(), count);
            let result: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            assert_eq!(result["rows"][0][0], first);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn sqlite_filtered_export_refuses_raw_editor_transactions_without_ending_them() {
        for in_memory in [false, true] {
            let dir = temp_dir();
            let output_dir = dir.join("exports");
            std::fs::create_dir(&output_dir).unwrap();
            let path = output_dir.join("result.json");
            let options = SqlitePoolOptions::new().max_connections(1);
            let pool = if in_memory {
                options.connect("sqlite::memory:").await.unwrap()
            } else {
                options
                    .connect_with(
                        sqlx::sqlite::SqliteConnectOptions::new()
                            .filename(dir.join("fixture.db"))
                            .create_if_missing(true),
                    )
                    .await
                    .unwrap()
            };
            let db = SqlPool::Lite(pool.clone());
            db.editor_results(
                "ATTACH DATABASE ':memory:' AS aux; \
                 CREATE TABLE main.sample(id INTEGER); INSERT INTO main.sample VALUES (1); \
                 CREATE TEMP TABLE sample(id INTEGER); INSERT INTO temp.sample VALUES (2); \
                 CREATE TABLE aux.sample(id INTEGER); INSERT INTO aux.sample VALUES (3)",
            )
            .await
            .unwrap();
            let scope = || filtered(json!({"filter":"id > 0","orderDesc":false}));
            for (begin, finish, committed_delta) in [
                ("BEGIN", "ROLLBACK", 0),
                ("SAVEPOINT edit", "ROLLBACK TO edit; RELEASE edit", 0),
                ("SAVEPOINT edit", "RELEASE edit", 10),
            ] {
                db.editor_results(begin).await.unwrap();
                db.editor_results(
                    "UPDATE main.sample SET id=id+10; UPDATE temp.sample SET id=id+10; \
                     UPDATE aux.sample SET id=id+10",
                )
                .await
                .unwrap();
                std::fs::write(&path, "previous").unwrap();
                for (schema, original) in [("main", 1), ("temp", 2), ("aux", 3)] {
                    let page = db
                        .table_data(
                            schema,
                            "sample",
                            10,
                            0,
                            None,
                            false,
                            Some("id > 0".into()),
                            None,
                            false,
                        )
                        .await
                        .unwrap();
                    assert_eq!(page.result.rows[0][0], original + 10);
                    let error = db
                        .stage_table_export(
                            schema,
                            "sample",
                            &path,
                            ExportFormat::Json,
                            scope(),
                            |_| panic!("uncommitted data reached the writer"),
                        )
                        .await
                        .err()
                        .expect("active transaction must block export");
                    assert_eq!(
                        error.downcast_ref::<ExportFailure>(),
                        Some(&ExportFailure::TransactionActive)
                    );
                    assert_eq!(std::fs::read_to_string(&path).unwrap(), "previous");
                    assert_eq!(std::fs::read_dir(&output_dir).unwrap().count(), 1);
                }
                // Only the editor decides whether to discard or publish its writes.
                let visible = db
                    .editor_results("SELECT id FROM main.sample")
                    .await
                    .unwrap();
                assert_eq!(visible[0].rows[0][0], 11);
                db.editor_results(finish).await.unwrap();
                for (schema, original) in [("main", 1), ("temp", 2), ("aux", 3)] {
                    let pending = db
                        .stage_table_export(
                            schema,
                            "sample",
                            &path,
                            ExportFormat::Json,
                            scope(),
                            |_| {},
                        )
                        .await
                        .unwrap();
                    assert_eq!(pending.publish().await.unwrap(), 1);
                    let data: Value =
                        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
                    assert_eq!(data["rows"], json!([[original + committed_delta]]));
                }
            }
            pool.close().await;
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[tokio::test]
    async fn cancelling_filtered_acquire_preserves_the_sqlite_editor_connection() {
        use std::sync::{Arc, Mutex};
        use tokio::sync::oneshot;

        let pause = Arc::new(Mutex::new(
            None::<(oneshot::Sender<()>, oneshot::Receiver<()>)>,
        ));
        let hook = pause.clone();
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .before_acquire(move |_, _| {
                let gate = hook.lock().unwrap().take();
                Box::pin(async move {
                    if let Some((started, resume)) = gate {
                        started.send(()).unwrap();
                        resume.await.unwrap();
                    }
                    Ok(true)
                })
            })
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let db = SqlPool::Lite(pool);
        db.editor_results("CREATE TABLE sample(id INTEGER); BEGIN; INSERT INTO sample VALUES (1)")
            .await
            .unwrap();
        let dir = temp_dir();
        let path = dir.join("result.json");
        std::fs::write(&path, "previous").unwrap();
        let (started, acquiring) = oneshot::channel();
        let (release, resume) = oneshot::channel();
        *pause.lock().unwrap() = Some((started, resume));
        let scope = filtered(json!({"filter":"id > 0","orderDesc":false}));
        tokio::select! {
            _ = acquiring => {}
            _ = db.stage_table_export("main", "sample", &path, ExportFormat::Json, scope, |_| {}) =>
                panic!("export finished before acquisition"),
        }
        release.send(()).unwrap();
        let read = db.editor_results("SELECT id FROM sample").await.unwrap();
        assert_eq!(read[0].rows[0][0], 1);
        db.editor_results("ROLLBACK").await.unwrap();
        let read = db.editor_results("SELECT id FROM sample").await.unwrap();
        assert!(read[0].rows.is_empty());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "previous");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn invalid_scopes_query_and_write_failures_preserve_the_destination() {
        let db = sample_db().await;
        let dir = temp_dir();
        let path = dir.join("result");
        std::fs::write(&path, "previous").unwrap();
        let unchanged = || {
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "previous");
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        };
        let condition = json!({"column":"id","operator":"equals","value":"1"});
        let visual = json!({"matchAny":false,"conditions":[condition]});
        for scope in [
            json!({"orderDesc":false}),
            json!({"filter":"id>0","orderDesc":true}),
            json!({"filter":"  ","orderBy":"id","orderDesc":false}),
            json!({"filter":"id=1","visualFilter":visual,"orderDesc":false}),
            json!({"filter":"","visualFilter":visual,"orderDesc":false}),
            json!({"orderBy":"id","orderDesc":true}),
            json!({"orderBy":"id","orderDesc":false}),
            json!({"filter":"id=1","orderBy":" ","orderDesc":false}),
            json!({"filter":"id=1","orderBy":"bad\n","orderDesc":false}),
            json!({"filter":"id=1","orderBy":"gone","orderDesc":false}),
            json!({"filter":"id=1","orderBy":"id DESC","orderDesc":false}),
            json!({"orderBy":"id","orderDesc":true,"visualFilter":{"matchAny":true,"conditions":[]}}),
            json!({"orderDesc":false,"visualFilter":{"matchAny":false,"conditions":vec![condition;21]}}),
            json!({"orderDesc":false,"visualFilter":{"matchAny":false,"conditions":[
                {"column":"  ","operator":"equals","value":"1"}
            ]}}),
            json!({"orderDesc":false,"visualFilter":{"matchAny":false,"conditions":[
                {"column":"gone","operator":"isNotNull","value":""}
            ]}}),
            json!({"orderDesc":false,"visualFilter":{"matchAny":false,"conditions":[
                {"column":"label","operator":"contains","value":"\0"}
            ]}}),
            json!({"filter":"id=1) UNION SELECT * FROM sample --","orderDesc":false}),
            json!({"filter":"id >","orderDesc":false}),
            json!({"filter":"\"gone\" IS NOT NULL","orderDesc":false}),
            json!({"filter":"gone = 1","orderDesc":false}),
            json!({"filter":"id < 3000 OR abs(-9223372036854775808) > 0","orderDesc":false}),
        ] {
            let result = db
                .stage_table_export(
                    "main",
                    "sample",
                    &path,
                    ExportFormat::Csv,
                    filtered(scope.clone()),
                    |_| {},
                )
                .await;
            assert!(result.is_err(), "{scope}");
            unchanged();
        }
        let mut output = TableWriter::new(&path, ExportFormat::Csv).await.unwrap();
        output.file = BufWriter::new(tokio::fs::File::open(&output.temp.0).await.unwrap());
        output.row(&[json!("buffered")]).await.unwrap();
        assert!(output.finish(&path).await.is_err());
        unchanged();
        let target_dir = dir.join("target");
        std::fs::create_dir(&target_dir).unwrap();
        let scope = filtered(json!({"filter":"id=1","orderDesc":false}));
        let pending = db
            .stage_table_export(
                "main",
                "sample",
                &target_dir,
                ExportFormat::Json,
                scope,
                |_| {},
            )
            .await
            .unwrap();
        assert!(pending.publish().await.is_err());
        std::fs::remove_dir(target_dir).unwrap();
        unchanged();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn cancelling_a_query_export_preserves_the_destination_and_removes_partial_data() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let db = SqlPool::Lite(pool);
        let dir = temp_dir();
        let path = dir.join("result.json");
        std::fs::write(&path, "previous result").unwrap();
        db.execute(
            "CREATE TABLE amounts(n INTEGER); \
             WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM nums WHERE n<5001) \
             INSERT INTO amounts SELECT n FROM nums"
                .into(),
        )
        .await
        .unwrap();
        let sql = "SELECT n FROM amounts ORDER BY n";
        // Like cancel_browser_request, drop the export future after it has
        // produced data, before the completed file replaces the destination.
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        tokio::select! {
            biased;
            progress = rx.recv() => assert_eq!(progress, Some(1000)),
            result = db.export_query(sql.into(), &path, ExportFormat::Json, |n| {
                tx.send(n).unwrap();
            }) => panic!("export finished before cancellation: {result:?}"),
        }
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "previous result");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        let rows = db
            .export_query(sql.into(), &path, ExportFormat::Json, |_| {})
            .await
            .unwrap();
        assert_eq!(rows, 5001);
        let output: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(output["columns"], serde_json::json!(["n"]));
        assert_eq!(output["rows"].as_array().unwrap().len(), 5001);
        assert_eq!(output["rows"][5000][0], 5001);
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[tokio::test]
    async fn sqlite_csv_export_has_headers_and_does_not_truncate() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let db = SqlPool::Lite(pool);
        db.execute("CREATE TABLE sample (id INTEGER, value TEXT)".into())
            .await
            .unwrap();
        let dir = temp_dir();
        let path = dir.join("table.csv");
        assert_eq!(
            entire_table(&db, "main", "sample", &path, ExportFormat::Csv)
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "\"id\",\"value\"\r\n"
        );
        db.execute("WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM rows WHERE n<5001) INSERT INTO sample SELECT n, '=formula' FROM rows".into()).await.unwrap();
        assert_eq!(
            entire_table(&db, "main", "sample", &path, ExportFormat::Csv)
                .await
                .unwrap(),
            5001
        );
        let csv = std::fs::read_to_string(path).unwrap();
        assert_eq!(csv.lines().count(), 5002);
        assert!(csv.contains("\"5001\",\"'=formula\""));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    #[ignore = "requires an isolated PostgreSQL test database"]
    async fn postgres_schema_import_and_export() {
        let url = std::env::var("DBDOCK_TEST_POSTGRES_URL").unwrap();
        let db = PgPoolOptions::new()
            .max_connections(2)
            .connect(&url)
            .await
            .unwrap();
        exercise(SqlPool::BrowserPg(db), "public").await;
    }

    #[tokio::test]
    #[ignore = "requires an isolated MySQL test database"]
    async fn mysql_schema_import_and_export() {
        let url = std::env::var("DBDOCK_TEST_MYSQL_URL").unwrap();
        let db = MySqlPoolOptions::new()
            .max_connections(2)
            .connect(&url)
            .await
            .unwrap();
        exercise(SqlPool::BrowserMy(db), "dbdock_test").await;
    }

    /// Native item N7: filtered export, abort and residue checks on a real server.
    /// The table and directory are removed even when a check fails.
    async fn filtered_export_real_server(run: &crate::it::NativeRun, db: SqlPool, schema: &str) {
        use futures::FutureExt;
        let table = format!("dbdock_native_{}", uuid::Uuid::new_v4().simple());
        let target = db.table_ref(schema, &table);
        // Not temp_dir(): the output stays in the run's own work/tmp, whatever TMPDIR says.
        let dir = run.exact("work/tmp").join(format!("dbdock-transfer-{}", uuid::Uuid::new_v4()));
        run.ensure_active();
        std::fs::create_dir(&dir).unwrap();
        let outcome = std::panic::AssertUnwindSafe(filtered_export_checks(run, &db, schema, &table, &target, &dir))
            .catch_unwind()
            .await;
        let dropped = db.execute(format!("DROP TABLE IF EXISTS {target}")).await;
        let _ = std::fs::remove_dir_all(&dir);
        if let Err(panic) = outcome {
            std::panic::resume_unwind(panic);
        }
        dropped.unwrap();
    }

    async fn filtered_export_checks(run: &crate::it::NativeRun, db: &SqlPool, schema: &str, table: &str, target: &str, dir: &std::path::Path) {
        run.ensure_active();
        db.execute(format!("CREATE TABLE {target} (id INTEGER PRIMARY KEY, label VARCHAR(40))"))
            .await
            .unwrap();
        let label = |n: i64| if n > 2 { "a%_!" } else { "axb" };
        for chunk in (1..=5003i64).collect::<Vec<_>>().chunks(500) {
            run.ensure_active();
            let values: Vec<String> = chunk.iter().map(|n| format!("({n}, '{}')", label(*n))).collect();
            db.execute(format!("INSERT INTO {target} (id, label) VALUES {}", values.join(",")))
                .await
                .unwrap();
        }
        let visual = json!({"matchAny":false,"conditions":[
            {"column":"label","operator":"contains","value":"%_!"},
            {"column":"id","operator":"isNotNull","value":""}
        ]});
        let matching: Vec<Value> = (3..=5003i64).rev().map(|n| json!([n, "a%_!"])).collect();
        let none: Vec<Value> = Vec::new();
        let path = dir.join("result");

        for format in [ExportFormat::Csv, ExportFormat::Json] {
            for (scope, expected) in [
                (json!({"filter":"id < 0","orderDesc":false}), &none),
                (json!({"visualFilter":visual,"orderBy":"id","orderDesc":true}), &matching),
            ] {
                run.ensure_active();
                std::fs::write(&path, "previous").unwrap();
                let mut progress = Vec::new();
                let pending = db
                    .stage_table_export(schema, table, &path, format, filtered(scope), |n| progress.push(n))
                    .await
                    .unwrap();
                assert_eq!(std::fs::read_to_string(&path).unwrap(), "previous");
                assert_eq!(pending.publish().await.unwrap(), expected.len() as u64);
                assert_eq!(std::fs::read_dir(dir).unwrap().count(), 1);
                assert_eq!(progress.last().copied(), Some(expected.len() as u64));
                let data = std::fs::read_to_string(&path).unwrap();
                match format {
                    ExportFormat::Csv => {
                        let mut lines = data.lines();
                        assert_eq!(lines.next(), Some("\"id\",\"label\""));
                        for row in expected {
                            assert_eq!(lines.next().unwrap(), format!("\"{}\",{}", row[0], row[1]));
                        }
                        assert_eq!(lines.next(), None);
                    }
                    ExportFormat::Json => {
                        let value: Value = serde_json::from_str(&data).unwrap();
                        assert_eq!(value["columns"], json!(["id", "label"]));
                        assert_eq!(&value["rows"], &json!(expected));
                    }
                }
            }
        }

        // Abort after the first progress report: the destination and directory stay unchanged.
        run.ensure_active();
        std::fs::write(&path, "previous").unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        tokio::select! {
            biased;
            progress = rx.recv() => assert_eq!(progress, Some(1000)),
            result = async {
                db.stage_table_export(schema, table, &path, ExportFormat::Json,
                    filtered(json!({"visualFilter":visual,"orderBy":"id","orderDesc":true})),
                    |n| { tx.send(n).unwrap(); })
                    .await?
                    .publish()
                    .await
            } => panic!("export finished before the abort: {result:?}"),
        }
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "previous");
        assert_eq!(std::fs::read_dir(dir).unwrap().count(), 1);

        // An invalid filter is rejected instead of exporting the whole table.
        run.ensure_active();
        let rejected = db
            .stage_table_export(schema, table, &path, ExportFormat::Json,
                filtered(json!({"filter":"no_such_column > 0","orderDesc":false})), |_| {})
            .await
            .err()
            .expect("an invalid filter must be rejected");
        assert_eq!(rejected.downcast_ref::<ExportFailure>(), Some(&ExportFailure::FilterRejected), "{rejected:#}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "previous");
        assert_eq!(std::fs::read_dir(dir).unwrap().count(), 1);
    }

    #[tokio::test]
    #[ignore = "native item N7; run through scripts/native/cli.mjs"]
    async fn postgres_filtered_export_real_server() {
        let run = crate::it::native_gate("N7", "sql_transfer::tests::postgres_filtered_export_real_server");
        let url = run.sql_url("postgres", "postgres", "DBDOCK_NATIVE_ADMIN_PASSWORD");
        let db = PgPoolOptions::new().max_connections(2).connect(&url).await.unwrap();
        filtered_export_real_server(&run, SqlPool::BrowserPg(db), "public").await;
    }

    #[tokio::test]
    #[ignore = "native item N7; run through scripts/native/cli.mjs"]
    async fn mysql_filtered_export_real_server() {
        let run = crate::it::native_gate("N7", "sql_transfer::tests::mysql_filtered_export_real_server");
        let url = run.sql_url("mysql", "root", "DBDOCK_NATIVE_ADMIN_PASSWORD");
        let db = MySqlPoolOptions::new().max_connections(2).connect(&url).await.unwrap();
        filtered_export_real_server(&run, SqlPool::BrowserMy(db), "dbdock_test").await;
    }
}
