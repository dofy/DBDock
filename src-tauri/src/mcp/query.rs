use std::time::{Duration, Instant};

use anyhow::{Result, ensure};
use futures::TryStreamExt;
use serde_json::Value;
use sqlx::{AssertSqlSafe, Column, Executor, Row, SqlSafeStr};

use crate::sql::{QueryResult, SqlPool, decode_lite, decode_my, decode_pg};
use crate::sql_protection::mcp_select;
use crate::store::Kind;

pub(super) const MAX_BYTES: usize = 256 * 1024;
pub(super) const QUERY_TIMEOUT: Duration = Duration::from_secs(10);

// Each invocation owns its connection. SQL and bound values travel separately;
// the read-only transaction/file is enforced by the engine.
pub(super) async fn run(
    pool: &SqlPool,
    sql: &str,
    params: &[Value],
    limit: usize,
    explain: bool,
) -> Result<QueryResult> {
    let sql = sql.trim().strip_suffix(';').unwrap_or(sql.trim());
    ensure!(
        sql.len() <= 64 * 1024 && mcp_select(sql, pool.dialect()),
        "Expected one supported read-only SELECT or WITH statement"
    );
    ensure!(
        (1..=1000).contains(&limit) && params.len() <= 128,
        "Invalid row limit or parameter count"
    );
    ensure!(
        params.iter().all(|p| !p.is_object() && !p.is_array()),
        "Parameters must be JSON scalars"
    );
    let sql = if explain {
        let prefix = match pool.dialect() {
            Kind::Sqlite => "EXPLAIN QUERY PLAN",
            Kind::Mysql => "EXPLAIN FORMAT=JSON",
            _ => "EXPLAIN (FORMAT JSON)",
        };
        format!("{prefix} {sql}")
    } else {
        sql.to_owned()
    };
    let started = Instant::now();
    macro_rules! read {
        ($conn:expr, $decode:ident) => {{
            let conn = $conn;
            let mut query = sqlx::query(AssertSqlSafe(sql.clone())).persistent(false);
            for value in params {
                query = match value {
                    Value::Null => query.bind(Option::<String>::None),
                    Value::Bool(v) => query.bind(*v),
                    Value::Number(n) if n.is_i64() => query.bind(n.as_i64().unwrap()),
                    Value::Number(n) if n.is_u64() => {
                        anyhow::bail!("Pass integers outside the signed 64-bit range as strings")
                    }
                    Value::Number(n) => query.bind(
                        n.as_f64()
                            .ok_or_else(|| anyhow::anyhow!("Invalid number"))?,
                    ),
                    Value::String(v) => query.bind(v.clone()),
                    _ => anyhow::bail!("Parameters must be JSON scalars"),
                };
            }
            let mut result = QueryResult::default();
            let mut bytes = 0;
            {
                let mut rows = query.fetch(&mut *conn);
                while let Some(row) = rows.try_next().await? {
                    if result.columns.is_empty() {
                        result.columns =
                            row.columns().iter().map(|c| c.name().to_owned()).collect();
                        bytes = serde_json::to_vec(&result.columns)?.len();
                    }
                    if result.rows.len() >= limit {
                        result.truncated = true;
                        break;
                    }
                    let values: Vec<Value> = (0..row.len()).map(|i| $decode(&row, i)).collect();
                    bytes += serde_json::to_vec(&values)?.len() + 1;
                    if bytes > MAX_BYTES - 1024 {
                        result.truncated = true;
                        break;
                    }
                    result.rows.push(values);
                }
            }
            if result.columns.is_empty() {
                let metadata = conn
                    .describe(AssertSqlSafe(sql.clone()).into_sql_str())
                    .await?;
                result.columns = metadata
                    .columns()
                    .iter()
                    .map(|c| c.name().to_owned())
                    .collect();
            }
            result.elapsed_ms = started.elapsed().as_millis() as u64;
            result
        }};
    }
    Ok(match pool {
        SqlPool::Pg(pool) => {
            let mut tx = pool.begin_with("BEGIN READ ONLY").await?;
            sqlx::query("SET LOCAL statement_timeout = '10s'")
                .execute(&mut *tx)
                .await?;
            let result = read!(&mut *tx, decode_pg);
            tx.rollback().await?;
            result
        }
        SqlPool::My(pool) => {
            let mut conn = pool.acquire().await?;
            if sqlx::query("SET SESSION MAX_EXECUTION_TIME = 10000")
                .execute(&mut *conn)
                .await
                .is_err()
            {
                sqlx::query("SET SESSION max_statement_time = 10")
                    .execute(&mut *conn)
                    .await?;
            }
            use sqlx::Connection;
            let mut tx = conn.begin_with("START TRANSACTION READ ONLY").await?;
            let result = read!(&mut *tx, decode_my);
            tx.rollback().await?;
            result
        }
        SqlPool::Lite(pool) => {
            let mut conn = pool.acquire().await?;
            sqlx::query("PRAGMA query_only = ON")
                .execute(&mut *conn)
                .await?;
            conn.lock_handle()
                .await?
                .set_progress_handler(1000, move || started.elapsed() < QUERY_TIMEOUT);
            read!(&mut *conn, decode_lite)
        }
        SqlPool::D1(client) if explain => {
            let mut result = client.estimated_plan(&sql, params).await?;
            result.truncated |= result.rows.len() > limit;
            result.rows.truncate(limit);
            result
        }
        _ => anyhow::bail!("This database does not support MCP read-only execution"),
    })
}
