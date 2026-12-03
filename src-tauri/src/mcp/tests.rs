use super::*;
use crate::store::{ConnectionConfig, McpAccess, SecretsInput, SqlProtection};
use rmcp::ServiceExt;
use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[tokio::test]
async fn stdio_protocol_and_sqlite_permissions() {
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir(&dir).unwrap();
    let file = dir.join("fixture.sqlite");
    let mut db = SqliteConnection::connect_with(
        &SqliteConnectOptions::new()
            .filename(&file)
            .create_if_missing(true),
    )
    .await
    .unwrap();
    sqlx::raw_sql("CREATE TABLE fixtures (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO fixtures VALUES(1,'one'),(2,'two'); CREATE VIEW example_view AS SELECT id FROM fixtures").execute(&mut db).await.unwrap();
    db.close().await.unwrap();
    let store = Arc::new(Store::new(dir.clone()));
    let mut profile: ConnectionConfig =
        serde_json::from_value(json!({"id":"demo","kind":"sqlite","name":"Demo","file":file}))
            .unwrap();
    store
        .save(profile.clone(), &SecretsInput::default())
        .unwrap();
    let (client, server) = tokio::io::duplex(512 * 1024);
    let service = Server::new(store.clone(), None);
    let task = tokio::spawn(async move {
        service
            .serve(tokio::io::split(server))
            .await
            .unwrap()
            .waiting()
            .await
            .unwrap()
    });
    let (rx, mut tx) = tokio::io::split(client);
    let mut lines = BufReader::new(rx).lines();
    macro_rules! send {
        ($msg:expr) => {
            tx.write_all(format!("{}\n", $msg).as_bytes())
                .await
                .unwrap()
        };
    }
    macro_rules! request {
        ($method:literal, $params:expr) => {{
            send!(json!({"jsonrpc":"2.0","id":1,"method":$method,"params":$params}));
            let message: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert!(message["error"].is_null(), "{message}");
            message["result"].clone()
        }}
    }
    macro_rules! call {
        ($name:literal, $args:expr) => { request!("tools/call", json!({"name":$name,"arguments":$args})) }
    }
    let info = request!(
        "initialize",
        json!({"protocolVersion":"2025-11-25","clientInfo":{"name":"test","version":"1"},"capabilities":{}})
    );
    assert_eq!(info["serverInfo"]["name"], "DBDock");
    send!(json!({"jsonrpc":"2.0","method":"notifications/initialized"}));
    let tools = request!("tools/list", json!({}));
    assert_eq!(tools["tools"].as_array().unwrap().len(), 6);
    assert_eq!(
        call!("list_connections", json!({}))["structuredContent"]["connections"],
        json!([])
    );
    profile.mcp_access = McpAccess::Schema;
    store
        .save(profile.clone(), &SecretsInput::default())
        .unwrap();
    let objects = call!(
        "list_objects",
        json!({"connectionId":"demo","kind":"tables","search":"fix","limit":1})
    );
    assert_eq!(
        objects["structuredContent"]["objects"][0]["name"], "fixtures",
        "{objects}"
    );
    let first = call!(
        "list_objects",
        json!({"connectionId":"demo","kind":"tables","limit":1})
    );
    assert_eq!(first["structuredContent"]["nextOffset"], 1);
    assert_eq!(first["structuredContent"]["objects"][0]["kind"], "view");
    let last = call!(
        "list_objects",
        json!({"connectionId":"demo","kind":"tables","limit":1,"offset":1})
    );
    assert_eq!(last["structuredContent"]["objects"][0]["name"], "fixtures");
    let literal = call!(
        "list_objects",
        json!({"connectionId":"demo","kind":"tables","search":"%"})
    );
    assert_eq!(literal["structuredContent"]["objects"], json!([]));
    let table = call!(
        "describe_table",
        json!({"connectionId":"demo","table":"fixtures"})
    );
    assert_eq!(
        table["structuredContent"]["columns"]["rows"][0][0], "id",
        "{table}"
    );
    let args = json!({"connectionId":"demo","sql":"SELECT id, value FROM fixtures WHERE id >= ? ORDER BY id","params":[1],"limit":1});
    assert_eq!(call!("query_sql", &args)["isError"], true);
    profile.mcp_access = McpAccess::Read;
    store
        .save(profile.clone(), &SecretsInput::default())
        .unwrap();
    let read = call!("query_sql", &args);
    assert_eq!(
        read["structuredContent"]["rows"],
        json!([[1, "one"]]),
        "{read}"
    );
    assert_eq!(read["structuredContent"]["truncated"], true);
    let empty = call!(
        "query_sql",
        json!({"connectionId":"demo","sql":"SELECT id FROM fixtures WHERE id < ?","params":[0]})
    );
    assert_eq!(
        empty["structuredContent"]["columns"],
        json!(["id"]),
        "{empty}"
    );
    assert_eq!(
        call!("explain_sql", &args)["structuredContent"]["columns"][3],
        "detail"
    );
    for sql in [
        "DELETE FROM fixtures",
        "SELECT 1; DELETE FROM fixtures",
        "PRAGMA query_only=OFF",
        "EXPLAIN ANALYZE SELECT 1",
    ] {
        assert_eq!(
            call!("query_sql", json!({"connectionId":"demo","sql":sql}))["isError"],
            true
        );
    }
    profile.sql_protection = SqlProtection::BrowseOnly;
    store
        .save(profile.clone(), &SecretsInput::default())
        .unwrap();
    assert_eq!(call!("query_sql", &args)["isError"], true);
    assert_eq!(call!("explain_sql", &args)["isError"], true);
    profile.mcp_access = McpAccess::Off;
    store
        .save(profile.clone(), &SecretsInput::default())
        .unwrap();
    assert_eq!(
        call!(
            "open_sql_draft",
            json!({"connectionId":"demo","sql":"SELECT 1"})
        )["isError"],
        true
    );
    profile.mcp_access = McpAccess::Read;
    store.upsert_many(vec![profile]).unwrap();
    assert_eq!(
        call!("list_connections", json!({}))["structuredContent"]["connections"],
        json!([])
    );
    drop(tx);
    drop(lines);
    task.await.unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
#[ignore = "set DBDOCK_MCP_TEST_PG_PORT to a disposable PostgreSQL instance"]
async fn postgres_read_and_plan() {
    let port = std::env::var("DBDOCK_MCP_TEST_PG_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let options = sqlx::postgres::PgConnectOptions::new()
        .host("127.0.0.1")
        .port(port)
        .username("postgres")
        .database("postgres");
    let pool = crate::sql::SqlPool::Pg(sqlx::PgPool::connect_with(options).await.unwrap());
    let read = query::run(
        &pool,
        "SELECT $1::bigint + 1 AS value",
        &[json!(41)],
        1,
        false,
    )
    .await
    .unwrap();
    assert_eq!(read.rows, vec![vec![json!(42)]]);
    let plan = query::run(&pool, "SELECT $1::bigint", &[json!(1)], 1, true)
        .await
        .unwrap();
    assert!(!plan.rows.is_empty());
}

#[test]
fn d1_grants_estimates_without_freeform_queries() {
    let mut profile: ConnectionConfig =
        serde_json::from_value(json!({"id":"cloud","name":"Cloud","kind":"d1","mcpAccess":"read"}))
            .unwrap();
    assert!(profile.mcp_plans());
    assert!(!profile.mcp_queries());
    profile.sql_protection = SqlProtection::BrowseOnly;
    assert!(!profile.mcp_plans());
}
