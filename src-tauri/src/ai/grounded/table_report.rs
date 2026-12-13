use super::{CATALOG_ERROR, Draft, INVALID, TOO_LARGE, issue, validate, validated_draft};
use crate::sql::{MAX_ROWS, SqlPool};

#[derive(Clone, Copy)]
pub(super) enum Report {
    RowCounts,
    Largest { limit: u32, include_ties: bool },
    Empty,
    Nonempty,
}

impl Report {
    pub(super) async fn draft(
        self,
        pool: &SqlPool,
        schema: &str,
        contains: &str,
        task: &str,
    ) -> Draft {
        if !task.to_lowercase().contains(&contains.to_lowercase()) {
            return issue(super::NO_MATCH, contains);
        }
        // Enumerate metadata now. The editor evaluates COUNT / EXISTS only when the user runs the SQL.
        let needle = pool.quote_lit(contains);
        let catalog = match pool {
            SqlPool::Pg(_) | SqlPool::BrowserPg(_) => format!(
                "SELECT c.relname::text AS name FROM pg_catalog.pg_class c
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = {} AND c.relkind IN ('r','p','f')
                   AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
                   AND pg_catalog.has_any_column_privilege(c.oid, 'SELECT')
                   AND strpos(lower(c.relname::text), lower({needle})) > 0",
                pool.quote_lit(schema)
            ),
            _ => format!(
                "SELECT name FROM ({}) AS objects WHERE LOWER(kind) NOT LIKE '%view%' AND INSTR(LOWER(name), LOWER({needle})) > 0",
                pool.tables_sql(schema)
            ),
        };
        let catalog = format!("{catalog} ORDER BY name LIMIT {}", MAX_ROWS + 1);
        let result = match pool.execute(catalog).await {
            Ok(mut results) if results.len() == 1 => results.remove(0),
            Ok(_) => return issue(CATALOG_ERROR, ""),
            Err(e) => return issue(CATALOG_ERROR, e.to_string()),
        };
        if result.truncated || result.rows.len() > MAX_ROWS {
            return issue(TOO_LARGE, "");
        }
        let mut probes = Vec::new();
        let mut bytes = 0;
        for row in result.rows {
            let Some(name) = row.first().and_then(|value| value.as_str()) else {
                return issue(CATALOG_ERROR, "");
            };
            let label = pool.quote_lit(name);
            let table = pool.table_ref(schema, name);
            let probe = match self {
                Self::RowCounts | Self::Largest { .. } => {
                    format!("SELECT {label} AS table_name, COUNT(*) AS row_count FROM {table}")
                }
                Self::Empty | Self::Nonempty => {
                    let predicate = if matches!(self, Self::Empty) {
                        "NOT EXISTS"
                    } else {
                        "EXISTS"
                    };
                    format!(
                        "SELECT {label} AS table_name WHERE {predicate} (SELECT 1 FROM {table})"
                    )
                }
            };
            bytes += probe.len() + 11;
            if bytes > 1024 * 1024 {
                return issue(TOO_LARGE, "");
            }
            probes.push(probe);
        }
        let sql = if probes.is_empty() {
            let count = if matches!(self, Self::RowCounts | Self::Largest { .. }) {
                ", 0 AS row_count"
            } else {
                ""
            };
            format!("SELECT NULL AS table_name{count} WHERE 1 = 0;")
        } else {
            let union = combined_selects(&probes);
            match self {
                Self::Largest {
                    limit,
                    include_ties: true,
                } => format!(
                    "SELECT table_name, row_count FROM (\nSELECT counts.*, RANK() OVER (ORDER BY row_count DESC) AS position_by_size FROM (\n{union}\n) AS counts\n) AS ranked WHERE position_by_size <= {limit} ORDER BY row_count DESC, table_name;"
                ),
                Self::Largest {
                    limit,
                    include_ties: false,
                } => format!("{union}\nORDER BY row_count DESC, table_name LIMIT {limit};"),
                _ => format!("{union}\nORDER BY table_name;"),
            }
        };
        let summary = match self {
            Self::RowCounts => "List matching tables and their exact row counts.",
            Self::Largest { .. } => "Rank tables by exact row count.",
            Self::Empty => "List matching empty tables.",
            Self::Nonempty if contains.is_empty() => {
                "List tables containing data in the current schema."
            }
            Self::Nonempty => "List matching tables containing data.",
        };
        match validate(pool, &sql).await {
            Ok(_) => validated_draft(pool, sql, None, summary, &[]),
            Err(e) => issue(INVALID, e.to_string()),
        }
    }
}

pub(super) fn combined_selects(probes: &[String]) -> String {
    // A SQLite SELECT can have at most 500 compound terms. Nest batches so
    // a schema with more tables still produces one sortable result.
    if probes.len() <= 500 {
        probes.join("\nUNION ALL\n")
    } else {
        probes
            .chunks(500)
            .map(|chunk| {
                format!(
                    "SELECT * FROM (\n{}\n) AS batch",
                    chunk.join("\nUNION ALL\n")
                )
            })
            .collect::<Vec<_>>()
            .join("\nUNION ALL\n")
    }
}
