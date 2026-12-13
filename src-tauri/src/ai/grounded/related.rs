//! Expand repeated groups of tables such as <product>_events and <product>_visits.
//! Naming matches are suggestions, kept separate from database constraints.
use super::*;
use crate::sql::QueryResult;
use crate::sql_browser::{CompletionForeignKey, ForeignKeyColumn};
use std::collections::BTreeMap;

fn family(name: &str) -> Option<(&str, &str)> {
    let (prefix, entity) = name.rsplit_once('_')?;
    (!prefix.is_empty() && !entity.is_empty()).then_some((prefix, entity))
}

pub(super) fn families(catalog: &[TableInfo]) -> BTreeMap<&str, Vec<&str>> {
    let mut groups = BTreeMap::new();
    for table in catalog.iter().filter(|t| t.kind == "table") {
        if let Some((_, suffix)) = family(&table.name) {
            groups
                .entry(suffix)
                .or_insert_with(Vec::new)
                .push(table.name.as_str());
        }
    }
    groups.retain(|_, tables| tables.len() >= 2);
    groups
}

#[derive(Serialize)]
pub(super) struct JoinPath<'a> {
    source: &'a str,
    target: &'a str,
    columns: Vec<ForeignKeyColumn>,
    basis: &'static str,
}

fn repeated(name: &str, selected: &[&str]) -> bool {
    let Some((_, entity)) = family(name) else {
        return false;
    };
    selected
        .iter()
        .any(|other| *other != name && family(other).is_some_and(|(_, e)| e == entity))
}

pub(super) fn has_family(names: &[&str]) -> bool {
    names.iter().any(|name| repeated(name, names))
}

fn matches_entity(column: &str, entity: &str) -> bool {
    let stem = column
        .strip_suffix("_id")
        .or_else(|| column.strip_suffix("Id"))
        .or_else(|| column.strip_suffix("ID"));
    let Some(stem) = stem.filter(|s| !s.is_empty()) else {
        return false;
    };
    let stem = identifier_key(stem);
    let entity = identifier_key(entity);
    entity == stem
        || entity == format!("{stem}s")
        || stem
            .strip_suffix('y')
            .is_some_and(|s| entity == format!("{s}ies"))
}

fn fields(schema: &QueryResult) -> impl Iterator<Item = (&str, &str, bool)> {
    let index = |name| schema.columns.iter().position(|col| col == name);
    let indices = index("column").zip(index("type")).zip(index("key"));
    schema.rows.iter().filter_map(move |row| {
        let ((name, ty), key) = indices?;
        Some((
            row.get(name)?.as_str()?,
            row.get(ty)?.as_str()?,
            row.get(key).and_then(Value::as_str) == Some("PRI"),
        ))
    })
}

#[derive(Default)]
pub(super) struct Related<'a> {
    pub schemas: BTreeMap<&'a str, QueryResult>,
    pub keys: BTreeMap<&'a str, Vec<CompletionForeignKey>>,
    pub paths: Vec<JoinPath<'a>>,
}

impl<'a> Related<'a> {
    async fn schema(
        &mut self,
        pool: &SqlPool,
        schema: &str,
        name: &'a str,
    ) -> Result<&QueryResult> {
        if !self.schemas.contains_key(name) {
            self.schemas
                .insert(name, pool.structure(schema, name).await?);
        }
        Ok(&self.schemas[name])
    }

    pub async fn expand(
        &mut self,
        pool: &SqlPool,
        schema: &str,
        catalog: &'a [TableInfo],
        names: &mut Vec<&'a str>,
    ) -> Result<()> {
        let selected = names.clone();
        for &source in &selected {
            let Some((prefix, _)) = family(source).filter(|_| repeated(source, &selected)) else {
                continue;
            };
            let cols: Vec<_> = fields(self.schema(pool, schema, source).await?)
                .map(|(name, ty, _)| (name.to_owned(), ty.to_owned()))
                .collect();
            let keys = pool.completion_foreign_keys(schema, source).await?;
            for fk in &keys {
                if fk.referenced_schema != schema {
                    continue;
                }
                let Some(target) = catalog.iter().find(|t| t.name == fk.referenced_table) else {
                    continue;
                };
                if !names.contains(&target.name.as_str()) {
                    names.push(&target.name);
                }
                self.paths.push(JoinPath {
                    source,
                    target: &target.name,
                    columns: fk.columns.clone(),
                    basis: "declared foreign key",
                });
            }
            for (column, ty) in cols {
                if keys
                    .iter()
                    .any(|fk| fk.columns.iter().any(|col| col.column == column))
                {
                    continue;
                }
                let mut candidates = catalog.iter().filter(|t| {
                    t.kind == "table"
                        && family(&t.name)
                            .is_some_and(|(p, e)| p == prefix && matches_entity(&column, e))
                });
                let Some(target) = candidates.next().filter(|_| candidates.next().is_none()) else {
                    continue;
                };
                let mut pk = fields(self.schema(pool, schema, &target.name).await?)
                    .filter(|(_, _, key)| *key);
                let Some((id, key_ty, _)) = pk.next() else {
                    continue;
                };
                if !id.eq_ignore_ascii_case("id")
                    || !ty.eq_ignore_ascii_case(key_ty)
                    || pk.next().is_some()
                {
                    continue;
                }
                let path = JoinPath {
                    source,
                    target: &target.name,
                    columns: vec![ForeignKeyColumn {
                        column,
                        referenced_column: id.to_owned(),
                    }],
                    basis: "inferred from group name, matching ID type and single primary key",
                };
                drop(pk);
                if !names.contains(&target.name.as_str()) {
                    names.push(&target.name);
                }
                self.paths.push(path);
            }
            self.keys.insert(source, keys);
        }
        Ok(())
    }
}

/// The model chooses the metric. Resolve the identifiers and cover every base table
/// in the chosen family locally, including groups with zero matching rows.
pub(super) async fn distinct(
    pool: &SqlPool,
    schema: &str,
    catalog: &[TableInfo],
    sources: &[&str],
    metric: &str,
) -> Result<Draft> {
    let key = identifier_key(metric);
    if key == "id" || !key.ends_with("id") {
        return Ok(issue(NO_MATCH, metric));
    }
    let mut related = Related::default();
    let mut names = sources.to_vec();
    related.expand(pool, schema, catalog, &mut names).await?;
    for name in names {
        related.schema(pool, schema, name).await?;
    }
    let mut branches = Vec::new();
    for &source in sources {
        let metric_fields = |table: &str| {
            fields(&related.schemas[table])
                .filter_map(|(col, _, _)| (identifier_key(col) == key).then_some(col))
                .collect::<Vec<_>>()
        };
        let mut choices = Vec::new();
        for col in metric_fields(source) {
            choices.push((col, None));
        }
        for path in related.paths.iter().filter(|p| p.source == source) {
            for col in metric_fields(path.target) {
                choices.push((col, Some(path)));
            }
        }
        let [(col, path)] = choices.as_slice() else {
            return Ok(issue(
                "Confirm which column identifies the requested entity for this table.",
                format!("{source} · {metric}"),
            ));
        };
        let (prefix, _) = family(source).context("Missing table group")?;
        let label = pool.quote_lit(prefix);
        let from = pool.table_ref(schema, source);
        let id = pool.quote_ident(col);
        let sql = if let Some(path) = path {
            let join = path
                .columns
                .iter()
                .map(|c| {
                    format!(
                        "activity.{} = entity.{}",
                        pool.quote_ident(&c.column),
                        pool.quote_ident(&c.referenced_column)
                    )
                })
                .collect::<Vec<_>>()
                .join(" AND ");
            format!(
                "SELECT {label} AS group_name, COUNT(DISTINCT entity.{id}) AS distinct_count\nFROM {from} AS activity JOIN {} AS entity ON {join}",
                pool.table_ref(schema, path.target)
            )
        } else {
            format!(
                "SELECT {label} AS group_name, COUNT(DISTINCT activity.{id}) AS distinct_count\nFROM {from} AS activity"
            )
        };
        branches.push(sql);
    }
    let sql = format!(
        "{}\nORDER BY group_name;",
        super::table_report::combined_selects(&branches)
    );
    Ok(match validate(pool, &sql).await {
        Ok(_) => validated_draft(
            pool,
            sql,
            None,
            "Count distinct entity IDs linked to at least one activity row in each table group.",
            &[],
        ),
        Err(e) => issue(INVALID, e.to_string()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn database() -> sqlx::SqlitePool {
        sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn ordinary_drafts_and_selection_edits_accept_all_needed_tables() {
        let db = database().await;
        let names: Vec<_> = (0..12).map(|i| format!("source{i}")).collect();
        for name in &names {
            let ddl = format!("CREATE TABLE {name}(id INTEGER)");
            sqlx::query(AssertSqlSafe(ddl.as_str()))
                .execute(&db)
                .await
                .unwrap();
        }
        let pool = SqlPool::Lite(db);
        let sql = names
            .iter()
            .map(|name| format!("SELECT COUNT(*) FROM {name}"))
            .collect::<Vec<_>>()
            .join(" UNION ALL ");
        let selected = SqlEdit {
            sql: sql.clone(),
            before: String::new(),
            after: String::new(),
        };
        for edit in [None, Some(&selected)] {
            let draft = generate(
                &pool,
                "main",
                None,
                "统计这些来源",
                edit,
                |stage, input| {
                    let reply = match stage {
                        INTERPRET if edit.is_some() => json!({"action":"edit_sql"}).to_string(),
                        INTERPRET => json!({"action":"draft","fields":[]}).to_string(),
                        SELECT_TOOL | SELECT_EDIT_TABLES => {
                            json!({"action":"draft","tables":names}).to_string()
                        }
                        WRITE_SQL | EDIT_SQL => {
                            let data: Value = serde_json::from_str(&input).unwrap();
                            assert_eq!(data["tables"].as_array().unwrap().len(), names.len());
                            sql.clone()
                        }
                        _ => unreachable!(),
                    };
                    std::future::ready(Ok(reply))
                },
            )
            .await
            .unwrap();
            assert!(matches!(draft, Draft::Sql { .. }));
        }
    }

    #[tokio::test]
    async fn report_follows_each_groups_own_keys_and_counts_only_active_distinct_users() {
        let db = database().await;
        for i in 0..18 {
            let ddl = format!("CREATE TABLE cat{i}_visits(id INTEGER PRIMARY KEY, user_id TEXT);
                CREATE TABLE cat{i}_events(visit_id INTEGER {});
                INSERT INTO cat{i}_visits VALUES(1,'Alice'),(2,'Alice'),(3,'Bob'),(4,NULL),(5,'Never active');",
                if i % 2 == 0 {format!("REFERENCES cat{i}_visits(id)")} else {String::new()});
            sqlx::raw_sql(AssertSqlSafe(ddl.as_str()))
                .execute(&db)
                .await
                .unwrap();
            if i > 0 {
                let data = format!("INSERT INTO cat{i}_events VALUES (1),(1),(2),(3),(4);");
                sqlx::raw_sql(AssertSqlSafe(data.as_str()))
                    .execute(&db)
                    .await
                    .unwrap();
            }
        }
        db.execute("CREATE VIEW extra_events AS SELECT 1 AS user_id")
            .await
            .unwrap();
        let pool = SqlPool::Lite(db);
        let draft = generate(
            &pool,
            "main",
            None,
            "统计每类 events 的独立用户数",
            None,
            |stage, input| {
                let req: Value = serde_json::from_str(&input).unwrap();
                let answer = match stage {
                    INTERPRET => r#"{"action":"draft","fields":[]}"#,
                    SELECT_FAMILY => {
                        assert_eq!(req["families"]["events"].as_array().unwrap().len(), 18);
                        assert!(!input.contains("Never active"));
                        r#"{"action":"family_distinct","family":"events","metric":"userId"}"#
                    }
                    _ => panic!("expected a catalog-verified family report"),
                };
                std::future::ready(Ok(answer.into()))
            },
        )
        .await
        .unwrap();
        let Draft::Sql { sql, .. } = draft else {
            panic!("{draft:?}")
        };
        let result = pool.execute(sql).await.unwrap().remove(0);
        assert_eq!(result.rows.len(), 18);
        for row in result.rows {
            assert_eq!(row[1], if row[0] == "cat0" { 0 } else { 2 });
        }
    }

    #[tokio::test]
    async fn inferred_join_requires_compatible_types_one_primary_key_and_an_unambiguous_metric() {
        for (visits, events) in [
            ("id TEXT PRIMARY KEY, user_id TEXT", "visit_id INTEGER"),
            (
                "id INTEGER, other INTEGER, user_id TEXT, PRIMARY KEY(id,other)",
                "visit_id INTEGER",
            ),
            (
                "id INTEGER PRIMARY KEY, user_id TEXT",
                "visit_id INTEGER, userId TEXT",
            ),
        ] {
            let db = database().await;
            for prefix in ["aa", "bb"] {
                let ddl = format!(
                    "CREATE TABLE {prefix}_visits({visits}); CREATE TABLE {prefix}_events({events});"
                );
                sqlx::raw_sql(AssertSqlSafe(ddl.as_str()))
                    .execute(&db)
                    .await
                    .unwrap();
            }
            let pool = SqlPool::Lite(db);
            let catalog = pool.tables("main").await.unwrap();
            let draft = distinct(
                &pool,
                "main",
                &catalog,
                &["aa_events", "bb_events"],
                "user_id",
            )
            .await
            .unwrap();
            assert!(matches!(draft, Draft::Issue { detail, .. } if detail.contains("aa_events")));
        }
    }

    #[tokio::test]
    #[ignore = "requires a local Ollama model"]
    async fn local_ollama_distinguishes_family_activity_from_filtered_participation() {
        use crate::ai::{Model, client};
        let db = database().await;
        for prefix in ["one", "two"] {
            let ddl = format!(
                "CREATE TABLE {prefix}_sessions(id INTEGER PRIMARY KEY, userId TEXT);
                CREATE TABLE {prefix}_messages(sessionId INTEGER,role TEXT);
                INSERT INTO {prefix}_sessions VALUES(1,'u1'),(2,'u1'),(3,'u2'),(4,'u3');
                INSERT INTO {prefix}_messages VALUES(1,'user'),(2,'assistant'),(3,'assistant');"
            );
            sqlx::raw_sql(AssertSqlSafe(ddl.as_str()))
                .execute(&db)
                .await
                .unwrap();
        }
        let pool = SqlPool::Lite(db);
        let profile = super::super::tests::local_model_profile();
        let log = crate::debug_log::RequestLog::default();
        let model = Model {
            profile: &profile,
            log: &log,
            client: client().unwrap(),
            key: String::new(),
        };
        for (task, expected) in [
            (
                "数据库中 message 表对应聊天内容，不同的 message 表对应不同的玩法，统计一下每个玩法的独立用户数",
                2,
            ),
            (
                "不同的 message 表代表不同玩法。分别统计每个玩法中至少发送过一条 role = 'user' 消息的不同 userId 数量。",
                1,
            ),
        ] {
            let result = generate(&pool, "main", None, task, None, |stage, input| {
                model.ask(stage, input)
            })
            .await
            .unwrap();
            let Draft::Sql { sql, .. } = result else {
                panic!("{task}: {result:?}")
            };
            let rows = pool.execute(sql).await.unwrap().remove(0).rows;
            assert_eq!(rows.len(), 2, "{task}");
            for row in &rows {
                assert_eq!(row.len(), 2, "{task}: {rows:?}");
                assert!(row.contains(&json!(expected)), "{task}: {rows:?}");
            }
            assert_ne!(rows[0], rows[1], "{task}");
        }
    }

    #[tokio::test]
    async fn filtered_families_keep_the_filter_and_all_requested_groups_in_the_writer() {
        let db = database().await;
        for prefix in ["a", "b", "c"] {
            let ddl = format!(
                "CREATE TABLE {prefix}_visits(id INTEGER PRIMARY KEY,user_id INTEGER);
                CREATE TABLE {prefix}_events(visit_id INTEGER,active INTEGER);"
            );
            sqlx::raw_sql(AssertSqlSafe(ddl.as_str()))
                .execute(&db)
                .await
                .unwrap();
        }
        let pool = SqlPool::Lite(db);
        let draft=generate(&pool,"main",None,"各类 events 中仅统计 active=1 的用户",None,|stage,input| {
            let answer=match stage {
                INTERPRET => r#"{"action":"draft","fields":[]}"#,
                SELECT_FAMILY => r#"{"action":"draft","tables":["a_events"],"include_family":"events"}"#,
                WRITE_SQL => {
                    let data:Value=serde_json::from_str(&input).unwrap();
                    assert_eq!(data["tables"].as_array().unwrap().len(),6);
                    assert_eq!(data["relatedTableJoins"].as_array().unwrap().len(),3);
                    assert!(data["task"].as_str().unwrap().contains("active=1"));
                    return std::future::ready(Ok(["a","b","c"].map(|p|
                        format!("SELECT '{p}',COUNT(DISTINCT v.user_id) FROM {p}_events e JOIN {p}_visits v ON e.visit_id=v.id WHERE e.active=1")
                    ).join(" UNION ALL ")));
                }
                _ => unreachable!(),
            };
            std::future::ready(Ok(answer.into()))
        }).await.unwrap();
        assert!(matches!(draft, Draft::Sql { .. }));
    }
}
