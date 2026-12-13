//! Golden results for natural-language queries on the same small dataset.
//! Run the local_ollama_query_scenarios test with DBDOCK_TEST_OLLAMA_MODEL set.
//! SQLite seeds itself. For optional server runs, seed scenarios.sql in a fresh
//! loopback database named dbdock_scenarios and supply its DBDOCK_SCENARIO_PG_PORT
//! or DBDOCK_SCENARIO_MY_PORT. Server tests only open read-only sessions.
use super::*;
use sqlx::{Column, Executor, Statement};

async fn scenario_pool() -> (SqlPool, &'static str) {
    if std::env::var_os("DBDOCK_IT_D1_PORT").is_some() {
        return (super::tests::local_d1("scenarios"), "main");
    }
    if let Ok(port) = std::env::var("DBDOCK_SCENARIO_PG_PORT") {
        let opts = sqlx::postgres::PgConnectOptions::new()
            .host("127.0.0.1")
            .port(port.parse().unwrap())
            .username("postgres")
            .database("dbdock_scenarios")
            .options([("default_transaction_read_only", "on")]);
        return (
            SqlPool::Pg(sqlx::PgPool::connect_with(opts).await.unwrap()),
            "public",
        );
    }
    if let Ok(port) = std::env::var("DBDOCK_SCENARIO_MY_PORT") {
        let opts = sqlx::mysql::MySqlConnectOptions::new()
            .host("127.0.0.1")
            .port(port.parse().unwrap())
            .username("root")
            .database("dbdock_scenarios");
        let pool = sqlx::mysql::MySqlPoolOptions::new()
            .after_connect(|conn, _| {
                Box::pin(async move {
                    conn.execute("SET SESSION TRANSACTION READ ONLY").await?;
                    Ok(())
                })
            })
            .connect_with(opts)
            .await
            .unwrap();
        return (SqlPool::My(pool), "dbdock_scenarios");
    }
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    sqlx::raw_sql(include_str!("scenarios.sql"))
        .execute(&pool)
        .await
        .unwrap();
    pool.execute("PRAGMA query_only = ON").await.unwrap();
    (SqlPool::Lite(pool), "main")
}

#[derive(Debug)]
enum Expected {
    Rows(Value),
    // The fixture has a paid_orders view but no declared status enum. A verified
    // answer or a specific question about its mapping are both sound outcomes.
    RowsOrStatusQuestion(Value),
    Definition(&'static [&'static str]),
    MissingField(&'static str),
    ClarifyMetric,
}

fn cases() -> Vec<(&'static str, Expected)> {
    use Expected::*;
    vec![
        ("当前有多少张表？", Rows(json!([[7]]))),
        (
            "How many views are in the current schema?",
            Rows(json!([[1]])),
        ),
        (
            "哪些表名包含 message，各有多少条数据？按表名排序。",
            Rows(json!([
                ["inbox_message", 3],
                ["message_archive", 0],
                ["sent_message", 1]
            ])),
        ),
        (
            "列出没有任何记录的表名。",
            Rows(json!([["message_archive"]])),
        ),
        (
            "列出名称包含 message 且有数据的表名，按表名排序。",
            Rows(json!([["inbox_message"], ["sent_message"]])),
        ),
        ("How many rows are in orders?", Rows(json!([[6]]))),
        (
            "按 id 从大到小显示 orders 的前两条，只返回 id。",
            Rows(json!([[15], [14]])),
        ),
        (
            "查订单状态为 paid 且 amount 等于零的订单，只返回 id。",
            Rows(json!([[14]])),
        ),
        (
            "列出 customers 中 email 为 NULL 的 id，按 id 升序。",
            Rows(json!([[4], [5]])),
        ),
        (
            "哪些非空 email 重复了？返回 email 和出现次数。",
            Rows(json!([["a@example.test", 2]])),
        ),
        ("有多少个不同的非空客户邮箱？只要数量。", Rows(json!([[2]]))),
        (
            "统计 2025 年 1 月已支付的订单总金额，只返回总金额。",
            RowsOrStatusQuestion(json!([[130]])),
        ),
        (
            "按订单月份统计 2025 年已支付的订单数，返回 YYYY-MM 和数量，月份升序。",
            RowsOrStatusQuestion(json!([["2025-01", 2], ["2025-02", 1]])),
        ),
        ("visits 中最近 7 天含今天有多少条记录？", Rows(json!([[1]]))),
        (
            "按订单状态统计订单数，只保留数量至少为 2 的组。返回状态和数量。",
            Rows(json!([["paid", 4]])),
        ),
        (
            "列出从未下过订单的客户，只返回 name，按 name 升序。",
            Rows(json!([["Di"], ["Ev"]])),
        ),
        (
            "按客户 id 升序列出 id 和已支付订单数，包括没有已支付订单的客户。",
            RowsOrStatusQuestion(json!([[1, 2], [2, 1], [3, 1], [4, 0], [5, 0]])),
        ),
        (
            "列出已支付订单总金额并列第一的所有客户，只返回客户 id，id 升序。",
            RowsOrStatusQuestion(json!([[1], [3]])),
        ),
        (
            "各客户购买的已支付订单明细数量合计是多少？只返回有匹配明细的客户 name 和 quantity 之和，按 name 排序。",
            RowsOrStatusQuestion(json!([["Ada", 7], ["Cy", 3]])),
        ),
        (
            "从 paid_orders 视图取 amount 大于 90 的订单，只返回 id，升序。",
            Rows(json!([[10], [13]])),
        ),
        ("列出 amount 小于 0 的订单 id。", Rows(json!([]))),
        (
            "订单按 placed_on 降序、id 降序分页，每页两条，给我第二页，只返回 id。",
            Rows(json!([[11], [12]])),
        ),
        (
            "仅返回 orders 表内 amount 高于该表平均金额的订单 id，升序。",
            Rows(json!([[12]])),
        ),
        (
            "每个有订单的客户最近一笔订单的 id 是多少？按 placed_on、id 取最新，只返回订单 id，按 id 升序。",
            Rows(json!([[11], [12], [15]])),
        ),
        (
            "比较 2025 年 2 月和 1 月的 paid 订单数，返回二月笔数减一月笔数的差值。",
            Rows(json!([[-1]])),
        ),
        (
            "全部订单中 paid 订单占百分之几？只返回百分数，四舍五入两位。",
            Rows(json!([[66.67]])),
        ),
        (
            "查询在 orders 出现但从未有 paid 订单的 buyer_ref，只返回这些买家的 id。",
            Rows(json!([])),
        ),
        (
            "每个状态中金额第二高的不同金额是多少？只显示有第二档的状态，返回状态和第二档金额。",
            Rows(json!([["paid", 100]])),
        ),
        (
            "统计 2025 年 1 月 status 为 'paid' 的订单总金额，只返回总金额。",
            Rows(json!([[130]])),
        ),
        (
            "列出每个客户 id 和 status 为 'paid' 的订单数，包括没有匹配的客户，按 id 排序。",
            Rows(json!([[1, 2], [2, 1], [3, 1], [4, 0], [5, 0]])),
        ),
        (
            "按客户 name 升序返回 name 和 quantity 合计，只统计 status = 'paid' 且存在明细的订单。",
            Rows(json!([["Ada", 7], ["Cy", 3]])),
        ),
        (
            "列出 orders 表中 shipping_code 字段的所有值。",
            MissingField("shipping_code"),
        ),
        (
            "按我们公司的内部标准找出高价值客户。这里没有提供这个标准，请先确认口径。",
            ClarifyMetric,
        ),
        (
            "当前 schema 行数最多的前两张表，返回表名和实际行数，同数按表名排序，只要两张。",
            Rows(json!([["orders", 6], ["customers", 5]])),
        ),
        (
            "按实际行数列出最多的前两张表，第 2 名并列的都列出；返回表名和行数，同数按表名升序。",
            Rows(json!([["orders", 6], ["customers", 5], ["order_lines", 5]])),
        ),
        (
            "请描述 orders 的字段定义，包括字段名和类型。",
            Definition(&["id", "buyer_ref", "status", "amount", "placed_on"]),
        ),
    ]
}

// SQL decimal aggregates may be returned by DBDock as decimal strings. Compare
// numeric expectations numerically; strings (including month keys) stay exact.
fn matches_rows(actual: &[Vec<Value>], expected: &Value) -> bool {
    let rows = expected.as_array().unwrap();
    actual.len() == rows.len()
        && actual.iter().zip(rows).all(|(got, want)| {
            let want = want.as_array().unwrap();
            got.len() == want.len()
                && got.iter().zip(want).all(|(got, want)| {
                    if let Some(n) = want.as_f64() {
                        got.as_f64().or_else(|| got.as_str()?.parse::<f64>().ok()) == Some(n)
                    } else {
                        got == want
                    }
                })
        })
}

#[tokio::test]
#[ignore = "requires a local Ollama model; optional loopback fixture servers"]
async fn local_ollama_query_scenarios() {
    let (pool, schema) = scenario_pool().await;
    let local = crate::ai::tests::LocalOllama::new();
    let model = local.model();
    let mut failures = Vec::new();
    let cases = cases();
    let selection = std::env::var("DBDOCK_SCENARIO_CASES").ok().map(|ids| {
        ids.split(',')
            .map(|id| id.trim().parse::<usize>().unwrap())
            .collect::<Vec<_>>()
    });
    if let Some(ids) = &selection {
        assert!(ids.iter().all(|id| (1..=cases.len()).contains(id)));
    }
    for (i, (task, expected)) in cases.iter().enumerate() {
        if selection
            .as_ref()
            .is_some_and(|ids| !ids.contains(&(i + 1)))
        {
            continue;
        }
        let mut writes = 0;
        let mut context_trace = Vec::new();
        let result = generate(&pool, schema, None, task, None, |stage, input| {
            if stage == WRITE_SQL {
                writes += 1;
                let req: Value = serde_json::from_str(&input).unwrap();
                let names: Vec<_> = req["tables"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|item| &item["table"])
                    .collect();
                context_trace.push(format!(
                    "tables={names:?} outputCount={} revision={}",
                    req["outputColumnCount"], req["revision"]
                ));
            }
            model.ask(stage, input)
        })
        .await;
        let failure = match (result, expected) {
            (
                Ok(Draft::Sql { sql, .. }),
                Expected::Rows(rows) | Expected::RowsOrStatusQuestion(rows),
            ) => match pool.execute(sql.clone()).await {
                Ok(results) if results.len() == 1 && matches_rows(&results[0].rows, rows) => None,
                Ok(results) => Some(format!(
                    "expected {rows}, got {:?} for {sql}",
                    results.first().map(|r| &r.rows)
                )),
                Err(e) => Some(format!("{e} for {sql}")),
            },
            (Ok(Draft::Sql { sql, .. }), Expected::Definition(names)) => {
                let tables = pool.execute(sql).await.unwrap();
                let definition = &tables[0];
                let name = definition
                    .columns
                    .iter()
                    .position(|c| matches!(c.as_str(), "column" | "name"))
                    .unwrap();
                let ty = definition.columns.iter().position(|c| c == "type").unwrap();
                let got: Vec<_> = definition
                    .rows
                    .iter()
                    .map(|r| r[name].as_str().unwrap())
                    .collect();
                (got != *names
                    || definition
                        .rows
                        .iter()
                        .any(|r| r[ty].as_str().unwrap_or_default().is_empty()))
                .then(|| format!("unexpected definition {got:?}"))
            }
            (
                Ok(Draft::Issue {
                    issue: "The requested field was not found in the selected tables.",
                    detail,
                }),
                Expected::MissingField(field),
            ) if detail == *field => None,
            (Ok(Draft::Issue { issue, detail }), Expected::RowsOrStatusQuestion(_))
                if (issue == "Confirm the stored value for this filter."
                    && detail.eq_ignore_ascii_case("status"))
                    || (issue == NO_MATCH
                        && ["status", "状态", "狀態", "支付"]
                            .iter()
                            .any(|k| detail.to_lowercase().contains(k))
                        && ["请", "請", "?", "？", "确认", "提供", "specify", "confirm"]
                            .iter()
                            .any(|k| detail.to_lowercase().contains(k))) =>
            {
                println!("CLARIFIED status · {task}");
                None
            }
            (
                Ok(Draft::Issue {
                    issue: NO_MATCH,
                    detail,
                }),
                Expected::ClarifyMetric,
            ) if [
                "标准",
                "定義",
                "定义",
                "口径",
                "高价值",
                "criteria",
                "threshold",
            ]
            .iter()
            .any(|k| detail.to_lowercase().contains(k)) =>
            {
                println!("CLARIFIED metric · {task}");
                None
            }
            (other, _) => Some(format!("expected {expected:?}, got {other:?}")),
        };
        if let Some(error) = failure {
            println!("FAIL {task}: {error} ({context_trace:?})");
            failures.push(format!("{task}: {error}"));
        }
        println!(
            "case {} / {} · {} · {} draft calls · {}",
            i + 1,
            cases.len(),
            schema,
            writes,
            task
        );
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[tokio::test]
async fn table_reports_handle_literal_names_large_schemas_and_changes_since_drafting() {
    let db = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    let mut ddl =
        String::from("CREATE TABLE \"x_%'Q\" (i INTEGER); CREATE VIEW \"v_%'Q\" AS SELECT 1;");
    for i in 0..501 {
        ddl.push_str(&format!("CREATE TABLE tab{i} (i INTEGER);"));
    }
    ddl.push_str("CREATE TABLE xABCq (i INTEGER);");
    sqlx::raw_sql(sqlx::AssertSqlSafe(ddl.as_str()))
        .execute(&db)
        .await
        .unwrap();
    let pool = SqlPool::Lite(db);
    for (needle, count) in [("", 503), ("_%'q", 1), ("absent", 0)] {
        let result = Report::RowCounts.draft(&pool, "main", needle, needle).await;
        let Draft::Sql { sql, .. } = result else {
            panic!("{result:?}")
        };
        let results = pool.execute(sql.clone()).await.unwrap();
        let SqlPool::Lite(db) = &pool else {
            unreachable!()
        };
        let prepared = db
            .prepare(sqlx::AssertSqlSafe(sql.as_str()).into_sql_str())
            .await
            .unwrap();
        assert_eq!(
            prepared
                .columns()
                .iter()
                .map(|c| c.name())
                .collect::<Vec<_>>(),
            ["table_name", "row_count"]
        );
        assert_eq!(results[0].rows.len(), count);
        if count == 1 {
            assert_eq!(json!(results[0].rows), json!([["x_%'Q", 0]]));
            pool.execute("INSERT INTO \"x_%'Q\" VALUES (9)".into())
                .await
                .unwrap();
            assert_eq!(
                json!(pool.execute(sql).await.unwrap()[0].rows),
                json!([["x_%'Q", 1]])
            );
        }
    }
}

#[tokio::test]
async fn describes_the_requested_table_and_grounds_multi_column_joins() {
    let db = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    sqlx::raw_sql("CREATE TABLE parents (tenant INT, seq INT, PRIMARY KEY(tenant,seq));
        CREATE TABLE children (org INT, pos INT, FOREIGN KEY(org,pos) REFERENCES parents(tenant,seq));").execute(&db).await.unwrap();
    let pool = SqlPool::Lite(db);
    for (name, selected, valid) in [
        ("parents", None, true),
        ("", Some("parents"), true),
        ("unknown", None, false),
        ("", None, false),
    ] {
        let result = generate(&pool, "main", selected, "显示结构", None, |stage, _| {
            assert_eq!(stage, INTERPRET);
            std::future::ready(Ok(
                json!({"action":"describe_table","table":name}).to_string()
            ))
        })
        .await
        .unwrap();
        match result {
            Draft::Sql { sql, .. } if valid => {
                let rows = &pool.execute(sql).await.unwrap()[0].rows;
                assert_eq!(
                    rows.iter()
                        .map(|r| r[0].as_str().unwrap())
                        .collect::<Vec<_>>(),
                    ["tenant", "seq"]
                );
            }
            Draft::Issue { .. } if !valid => (),
            other => panic!("unexpected {other:?}"),
        }
    }
    let result = generate(&pool, "main", None, "关联父子表",None, |stage,input| {
        let reply = match stage {
            INTERPRET => r#"{"action":"draft","fields":[]}"#,
            SELECT_TOOL => r#"{"action":"draft","tables":["parents","children"]}"#,
            WRITE_SQL => {
                let input: Value = serde_json::from_str(&input).unwrap();
                let fk = &input["tables"][1]["foreignKeys"][0];
                assert_eq!(fk["referencedTable"],"parents");
                assert_eq!(fk["columns"],json!([{"column":"org","referencedColumn":"tenant"},{"column":"pos","referencedColumn":"seq"}]));
                "SELECT seq FROM parents JOIN children ON tenant=org AND seq=pos"
            }
            _ => unreachable!(),
        };
        std::future::ready(Ok(reply.into()))
    }).await.unwrap();
    assert!(matches!(result, Draft::Sql { .. }));
}

#[tokio::test]
async fn ambiguous_codes_and_extra_result_columns_get_one_grounded_revision() {
    let db = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    db.execute("CREATE TABLE orders (id INTEGER, status TEXT)")
        .await
        .unwrap();
    let pool = SqlPool::Lite(db);
    for (task, bad, fixed, expected) in [
        (
            "请查已完成的订单，只返回 id。",
            "SELECT id FROM orders WHERE status='DONE'",
            "-- 请确认 status 中表示完成的值。",
            "clarify",
        ),
        (
            "查 status 为 'done' 的订单，只返回 id。",
            "SELECT id,status FROM orders WHERE status='done'",
            "SELECT id FROM orders WHERE status='done'",
            "sql",
        ),
        (
            "查已完成的订单",
            "SELECT id FROM orders WHERE status='DONE'",
            "SELECT id FROM orders WHERE status='complete'",
            "unverified",
        ),
        (
            "查已完成的订单",
            "SELECT id FROM orders WHERE status='DONE'",
            "SELECT id FROM orders WHERE status=?",
            "unverified",
        ),
        (
            "查已完成的订单",
            "SELECT id FROM orders WHERE status='DONE'",
            "SELECT id FROM orders",
            "unverified",
        ),
    ] {
        let mut writes = 0;
        let result = generate(&pool, "main", Some("orders"), task, None, |stage, input| {
            let reply = if stage == INTERPRET {
                r#"{"action":"draft","fields":[],"output_count":1}"#
            } else {
                assert_eq!(stage, WRITE_SQL);
                writes += 1;
                if writes == 1 {
                    bad
                } else {
                    let request: Value = serde_json::from_str(&input).unwrap();
                    assert_eq!(request["previousDraft"], bad);
                    assert!(request["revision"].is_string());
                    fixed
                }
            };
            std::future::ready(Ok(reply.into()))
        })
        .await
        .unwrap();
        assert_eq!(writes, 2);
        match (expected, result) {
            (
                "clarify",
                Draft::Issue {
                    issue: NO_MATCH,
                    detail,
                },
            ) => assert!(detail.contains("status")),
            ("sql", Draft::Sql { sql, .. }) => assert_eq!(sql, fixed),
            (
                "unverified",
                Draft::Issue {
                    issue: "Confirm the stored value for this filter.",
                    detail,
                },
            ) => assert_eq!(detail, "status"),
            other => panic!("{other:?}"),
        }
    }
}

#[tokio::test]
async fn validation_identifies_the_relation_owning_a_missing_view_column() {
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    sqlx::raw_sql(include_str!("scenarios.sql"))
        .execute(&pool)
        .await
        .unwrap();
    let pool = SqlPool::Lite(pool);
    let result = generate(
        &pool,
        "main",
        None,
        "查已支付订单的日期",
        None,
        |stage, request| {
            let request: Value = serde_json::from_str(&request).unwrap();
            let reply = match stage {
                INTERPRET => r#"{"action":"draft","fields":[]}"#,
                SELECT_TOOL => r#"{"action":"draft","tables":["orders","paid_orders"]}"#,
                WRITE_SQL if request.get("revision").is_none() => {
                    "SELECT placed_on FROM paid_orders"
                }
                WRITE_SQL => {
                    assert_eq!(
                        request["columnOwnersInError"],
                        json!({"placed_on":["\"main\".\"orders\""]})
                    );
                    assert!(!request.to_string().contains("a@example.test"));
                    "SELECT o.placed_on FROM orders o JOIN paid_orders p ON p.id=o.id"
                }
                _ => unreachable!(),
            };
            std::future::ready(Ok(reply.into()))
        },
    )
    .await
    .unwrap();
    assert!(matches!(result, Draft::Sql { .. }));
}

#[tokio::test]
async fn scalar_queries_need_no_application_tables() {
    let pool = SqlPool::Lite(
        sqlx::sqlite::SqlitePoolOptions::new()
            .connect("sqlite::memory:")
            .await
            .unwrap(),
    );
    let result = generate(
        &pool,
        "main",
        None,
        "算一下 7 乘以 6",
        None,
        |stage, _| {
            let reply = match stage {
                INTERPRET => r#"{"action":"draft","fields":[],"output_count":1}"#,
                WRITE_SQL => "SELECT 7 * 6",
                _ => panic!("requested an unnecessary discovery"),
            };
            std::future::ready(Ok(reply.into()))
        },
    )
    .await
    .unwrap();
    let Draft::Sql { sql, .. } = result else {
        panic!("{result:?}")
    };
    assert_eq!(pool.execute(sql).await.unwrap()[0].rows[0][0], 42);
}

#[tokio::test]
#[ignore = "requires a local Ollama model"]
async fn local_ollama_book_counts() {
    let local = crate::ai::tests::LocalOllama::new();
    let model = local.model();
    let mut failed = Vec::new();
    for present in [true, false] {
        let db = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql("CREATE TABLE Chapter(id INTEGER PRIMARY KEY,displayTitle TEXT);INSERT INTO Chapter VALUES(1,'a');CREATE TABLE Account(id INTEGER);CREATE TABLE User(id INTEGER);").execute(&db).await.unwrap();
        if present {
            sqlx::raw_sql("CREATE TABLE Book(id INTEGER PRIMARY KEY, displayTitle TEXT); INSERT INTO Book VALUES(1,'A'),(2,'B');").execute(&db).await.unwrap();
        }
        db.execute("PRAGMA query_only=ON").await.unwrap();
        let pool = SqlPool::Lite(db);
        for (task, selected) in [
            ("查询有多少本书", None),
            ("有多少本书？", None),
            ("Book 表有多少条记录？", None),
            ("查询有多少本书", Some("Book")),
            ("查询有多少本书", Some("Chapter")),
            ("列出 Book 表的 ISBN 字段。", None),
            ("列出 Book 表中 ISBN 字段的所有值。", None),
        ] {
            if !present && (selected.is_some() || task.contains("ISBN")) {
                continue;
            }
            let start = std::time::Instant::now();
            let draft = generate(&pool, "main", selected, task, None, |stage, input| {
                model.ask(stage, input)
            })
            .await
            .unwrap();
            let count = present && !task.contains("ISBN") && selected != Some("Chapter");
            let ok = match &draft {
                Draft::Sql { sql, .. } if count => {
                    sql.contains("\"Book\"")
                        && matches_rows(
                            &pool.execute(sql.clone()).await.unwrap()[0].rows,
                            &json!([[2]]),
                        )
                }
                Draft::Issue { detail, .. } if !count => {
                    !task.contains("ISBN") || detail.contains("ISBN")
                }
                _ => false,
            };
            println!(
                "book={present} {selected:?} {task} {draft:?} pass={ok} {:?}",
                start.elapsed()
            );
            if !ok {
                failed.push(task);
            }
        }
    }
    assert!(failed.is_empty(), "{failed:?}");
}

#[tokio::test]
#[ignore = "run pnpm test:ai:d1 mock with local Ollama and Miniflare"]
async fn local_ollama_d1_mock_users() {
    let local = crate::ai::tests::LocalOllama::new();
    let model = local.model();
    let pool = super::tests::local_d1("grounded");
    let task = "mock 5 条用户数据, 注意表结构, 注意外键关联";
    let start = std::time::Instant::now();
    let draft = generate(&pool, "main", None, task, None, |stage, input| {
        model.ask(stage, input)
    })
    .await
    .unwrap();
    println!(
        "{} · {task} · {draft:?} · {:?}",
        model.profile.model,
        start.elapsed()
    );
    let Draft::Sql {
        sql,
        validation: Some(check),
        ..
    } = draft
    else {
        panic!("Expected an INSERT draft");
    };
    assert!(!check.read_query);
    assert_eq!(check.context, ["user"]);
    assert!(sql.starts_with(r#"INSERT INTO "user" "#));
}

/// Uses the real local model, no reference table and no glossary hint.
/// Repeat the multi-table case to catch inconsistent table selection.
#[tokio::test]
#[ignore = "run pnpm test:ai:d1 with local Ollama and Miniflare"]
async fn local_ollama_d1_book_counts() {
    let local = crate::ai::tests::LocalOllama::new();
    let model = local.model();
    let task = "有多少本书";
    for (database, expected, runs) in [
        ("grounded", Some(1), 1),
        ("library", Some(7), 3),
        ("missing", None, 1),
    ] {
        let pool = super::tests::local_d1(database);
        for run in 1..=runs {
            let start = std::time::Instant::now();
            let prompt = glossary::expand(&pool, "main", None, task, &[])
                .await
                .unwrap();
            assert_eq!(prompt, task);
            let mut asked = false;
            let draft = generate(&pool, "main", None, &prompt, None, |stage, input| {
                asked = true;
                let model = &model;
                async move {
                    let reply = model.ask(stage, input).await?;
                    println!("{} · {} · {reply}", model.profile.model, stage_title(stage));
                    Ok(reply)
                }
            })
            .await
            .unwrap();
            assert!(asked, "{database}: no request to Ollama");
            let draft = glossary::verify(&pool, "main", &[], draft);
            println!(
                "{database} {run}/{runs} · {task} · {draft:?} · {:?}",
                start.elapsed()
            );
            match (expected, &draft) {
                (
                    Some(count),
                    Draft::Sql {
                        sql,
                        validation: Some(check),
                        ..
                    },
                ) => {
                    assert!(check.read_query);
                    assert_eq!(check.context, ["Book"]);
                    assert_eq!(sql, r#"SELECT COUNT(*) FROM "Book";"#);
                    let results = pool.execute(sql.clone()).await.unwrap();
                    assert_eq!(results.len(), 1);
                    assert_eq!(results[0].rows, [[json!(count)]], "{database}: {sql}");
                    println!("{database} · {sql} → {count}");
                }
                (
                    None,
                    Draft::Issue {
                        issue: "No table matches the requested count." | NO_MATCH,
                        ..
                    },
                ) => {}
                _ => panic!("{database} {run}/{runs}: expected {expected:?}, got {draft:?}"),
            }
        }
    }
}
