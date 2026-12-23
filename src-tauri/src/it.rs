//! Integration tests against live database servers.
//! From `src-tauri`, run a test with `DBDOCK_IT=1 cargo test it::smoke -- --ignored --nocapture`.

use std::collections::BTreeMap;

use crate::err;
use crate::sessions::{Conn, open_session};
use crate::sql::Change;
use crate::store::{ConnectionConfig, Kind, Secrets, SshAuth, SshConfig};

fn cfg(kind: Kind, host: &str, port: u16, user: &str, db: &str) -> ConnectionConfig {
    ConnectionConfig {
        id: String::new(),
        name: "t".into(),
        kind,
        host: host.into(),
        port,
        user: user.into(),
        database: db.into(),
        file: String::new(),
        redis_db: 0,
        cf_account_id: String::new(),
        options: String::new(),
        color: String::new(),
        env: String::new(),
        sql_protection: Default::default(),
        mcp_access: Default::default(),
        group: String::new(),
        ssh: SshConfig::default(),
    }
}

fn pw(p: &str) -> Secrets {
    Secrets { password: Some(p.into()), ..Default::default() }
}

fn tunnel(mut c: ConnectionConfig, host: &str, auth: SshAuth) -> ConnectionConfig {
    c.host = host.into();
    c.ssh = SshConfig {
        enabled: true,
        host: "127.0.0.1".into(),
        port: 12222,
        user: "tunnel".into(),
        auth,
        key_path: std::env::var("DBDOCK_IT_KEY").unwrap_or_default(),
    };
    c
}

async fn dump_sql(c: &ConnectionConfig, s: Secrets, schema: &str, table: &str) {
    let (sess, v, cur) = open_session(c, s).await.expect("connect");
    let Conn::Sql(c) = &sess.conn else { panic!() };
    let p = &c.pool;
    println!("== {v} current={cur}");
    println!("schemas {:?}", p.schemas().await.unwrap());
    println!("tables {:?}", p.tables(schema).await.unwrap());
    let st = p.structure(schema, table).await.unwrap();
    println!("structure {:?}", st.rows);
    let d = p.table_data(schema, table, 1, 0, Some("id".into()), false, None, None, true).await.unwrap();
    println!("data {} more={} cols={:?}\n  rows={}", d.sql, d.has_more, d.result.columns, serde_json::to_string(&d.result.rows).unwrap());
    let r = p.execute(format!("SELECT 1 AS one; SELECT * FROM {}.{} WHERE 1=0", p.quote_ident(schema), p.quote_ident(table))).await.unwrap();
    println!("multi {}", serde_json::to_string(&r).unwrap());
    if let Err(e) = p.execute("SELEC oops".into()).await { println!("err ok: {e:#}") }
}

#[tokio::test]
#[ignore = "requires throwaway live database servers; set DBDOCK_IT=1"]
async fn smoke() {
    assert!(std::env::var("DBDOCK_IT").is_ok(), "set DBDOCK_IT=1");
    dump_sql(&cfg(Kind::Mysql, "127.0.0.1", 13306, "root", "shop"), pw("rootpw"), "shop", "products").await;
    dump_sql(&cfg(Kind::Postgres, "127.0.0.1", 15432, "postgres", "shop"), pw("pgpw"), "public", "users").await;
    let mut lite = cfg(Kind::Sqlite, "", 0, "", "");
    lite.file = std::env::var("DBDOCK_IT_SQLITE").unwrap_or_else(|_| "/tmp/dbdock-test.sqlite".into());
    dump_sql(&lite, Secrets::default(), "main", "notes").await;

    let (sess, v, _) = open_session(&cfg(Kind::Redis, "127.0.0.1", 16379, "", ""), pw("redispw")).await.unwrap();
    let Conn::Redis(r) = &sess.conn else { panic!() };
    println!("== {v} dbsize={}", r.dbsize().await.unwrap());
    let page = r.scan(0, "*", 100).await.unwrap();
    println!("scan {}", serde_json::to_string(&page).unwrap());
    for k in ["greeting", "q", "user:1", "tags", "board", "ev", "temp"] {
        use base64::Engine;
        let id = base64::engine::general_purpose::STANDARD.encode(k);
        println!("get {}", r.get(&id).await.map(|v| serde_json::to_string(&v).unwrap()).unwrap_or_else(|e| e.to_string()));
    }
    println!("cmd {:?}", r.command("hgetall user:1").await.unwrap());
    println!("cmd err {:?}", r.command("nosuch").await.map_err(|e| e.to_string()));
    r.select(2).await.unwrap();
    println!("db2 {}", serde_json::to_string(&r.scan(0, "", 10).await.unwrap()).unwrap());

    // Through the SSH container to the servers' docker-network hostnames.
    let ssh_pw = Secrets { password: Some("pgpw".into()), ssh_password: Some("sshpw".into()), ..Default::default() };
    let (_, v, _) = open_session(&tunnel(cfg(Kind::Postgres, "", 5432, "postgres", "shop"), "dbdock-test-pg", SshAuth::Password), ssh_pw).await.unwrap();
    println!("ssh(password) pg: {v}");
    let (_, v, _) = open_session(&tunnel(cfg(Kind::Mysql, "", 3306, "root", "shop"), "dbdock-test-mysql", SshAuth::Key), pw("rootpw")).await.unwrap();
    println!("ssh(key) mysql: {v}");
    let (_, v, _) = open_session(&tunnel(cfg(Kind::Redis, "", 6379, "", ""), "dbdock-test-redis", SshAuth::Key), pw("redispw")).await.unwrap();
    println!("ssh(key) redis: {v}");
    let bad = Secrets { password: Some("pgpw".into()), ssh_password: Some("wrong".into()), ..Default::default() };
    let e = open_session(&tunnel(cfg(Kind::Postgres, "", 5432, "postgres", "shop"), "dbdock-test-pg", SshAuth::Password), bad).await.err().unwrap();
    println!("ssh bad pw: {e:#}");

    // Key auth with no key path and an empty HOME: only ssh-agent can succeed.
    let mut c = tunnel(cfg(Kind::Redis, "", 6379, "", ""), "dbdock-test-redis", SshAuth::Key);
    c.ssh.key_path.clear();
    let (_, v, _) = open_session(&c, pw("redispw")).await.expect("agent auth");
    println!("ssh(agent) redis: {v}");
}

async fn edit_and_cancel(c: &ConnectionConfig, s: Secrets, schema: &str, sleep_sql: &str) {
    let (sess, v, _) = open_session(c, s).await.unwrap();
    let Conn::Sql(conn) = &sess.conn else { panic!() };
    let p = &conn.pool;
    let cols = p.columns(schema).await.unwrap();
    println!("== {v} columns: {:?}", cols.iter().map(|(t, c)| format!("{t}({})", c.len())).collect::<Vec<_>>());
    p.execute("DROP TABLE IF EXISTS dbdock_edit; CREATE TABLE dbdock_edit (id INTEGER PRIMARY KEY, name VARCHAR(20), n INTEGER)".into()).await.unwrap();
    let m = |pairs: &[(&str, serde_json::Value)]| pairs.iter().map(|(k, v)| (k.to_string(), v.clone())).collect::<BTreeMap<_, _>>();
    let ch = vec![
        Change::Insert { values: m(&[("id", 1.into()), ("name", "it's".into()), ("n", serde_json::Value::Null)]) },
        Change::Insert { values: m(&[("id", 2.into()), ("name", "b".into())]) },
    ];
    p.apply(schema, "dbdock_edit", &ch).await.unwrap();
    let page = p.table_data(schema, "dbdock_edit", 2, 0, Some("id".into()), false, None, None, true).await.unwrap();
    let ch = vec![
        Change::Update { key: m(&[("id", 1.into())]), set: m(&[("n", "42".into()), ("name", "x\\y".into())]), version: page.row_versions[0].clone() },
        Change::Delete { key: m(&[("id", 2.into())]), version: page.row_versions[1].clone() },
    ];
    println!("sql {:?}", p.change_sql(schema, "dbdock_edit", &ch).await.unwrap());
    p.apply(schema, "dbdock_edit", &ch).await.unwrap();
    let bad = vec![Change::Delete { key: m(&[("id", 99.into())]), version: "missing".into() }];
    println!("missing row: {}", p.apply(schema, "dbdock_edit", &bad).await.unwrap_err());
    let r = p.execute("SELECT * FROM dbdock_edit".into()).await.unwrap();
    println!("after {}", serde_json::to_string(&r[0].rows).unwrap());

    if !sleep_sql.is_empty() {
        let t0 = std::time::Instant::now();
        let fut = p.execute(sleep_sql.into());
        let cancel = async {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            conn.cancel().await
        };
        let (r, c) = tokio::join!(fut, cancel);
        println!("cancel: {:?} -> {:?} after {:?}", c.map_err(|e| e.to_string()), r.map(|_| ()).map_err(|e| format!("{e:#}")), t0.elapsed());
        println!("usable after cancel: {:?}", p.execute("SELECT 1".into()).await.map(|r| r.len()));
    }
    p.execute("DROP TABLE dbdock_edit".into()).await.unwrap();
}

/// DBDOCK_D1_TOKEN, DBDOCK_D1_ACCOUNT, DBDOCK_D1_RO (read-only db), DBDOCK_D1_RW (scratch db).
#[tokio::test]
#[ignore = "requires a scratch Cloudflare D1 database and credentials"]
async fn d1() {
    let token = std::env::var("DBDOCK_D1_TOKEN").expect("set DBDOCK_D1_TOKEN");
    let acct = std::env::var("DBDOCK_D1_ACCOUNT").expect("set DBDOCK_D1_ACCOUNT");
    let mk = |db: &str| {
        let mut c = cfg(Kind::D1, "", 0, "", db);
        c.cf_account_id = acct.clone();
        c
    };
    let tok = Secrets { password: Some(token.clone()), ..Default::default() };
    if let Ok(ro) = std::env::var("DBDOCK_D1_RO") {
        let (sess, v, _) = open_session(&mk(&ro), tok.clone()).await.expect("d1 connect");
        let Conn::Sql(c) = &sess.conn else { panic!() };
        let p = &c.pool;
        let tables = p.tables("main").await.unwrap();
        println!("== {v}: {} tables, first {:?}", tables.len(), tables.iter().take(4).map(|t| &t.name).collect::<Vec<_>>());
        let cols = p.columns("main").await.unwrap();
        println!("columns for {} tables; Book: {:?}", cols.len(), cols.get("Book").map(|c| c.len()));
        let st = p.structure("main", "Book").await.unwrap();
        println!("structure cols={:?} first={:?}", st.columns, st.rows.first());
        let d = p.table_data("main", "Book", 2, 0, Some("id".into()), true, None, None, true).await.unwrap();
        println!("data {} more={} cols={}", d.sql, d.has_more, d.result.columns.len());
    }
    if let Ok(rw) = std::env::var("DBDOCK_D1_RW") {
        let (sess, _, _) = open_session(&mk(&rw), tok.clone()).await.unwrap();
        let Conn::Sql(c) = &sess.conn else { panic!() };
        let p = &c.pool;
        let crate::sql::SqlPool::D1(client) = p else { panic!("expected D1") };
        let plan = client.estimated_plan("EXPLAIN QUERY PLAN SELECT body FROM notes WHERE id = ?", &[1.into()]).await.unwrap();
        assert!(plan.columns.iter().any(|column| column == "detail"));
        assert!(!plan.rows.is_empty());
        println!("rw tables {:?}", p.tables("main").await.unwrap().iter().map(|t| format!("{}:{}", t.name, t.kind)).collect::<Vec<_>>());
        println!("rw rows {}", serde_json::to_string(&p.execute("SELECT * FROM notes ORDER BY id".into()).await.unwrap()[0].rows).unwrap());
        let m = |pairs: &[(&str, serde_json::Value)]| pairs.iter().map(|(k, v)| (k.to_string(), v.clone())).collect::<BTreeMap<_, _>>();
        let page = p.table_data("main", "notes", 2, 0, Some("id".into()), false, None, None, true).await.unwrap();
        let ok = vec![
            Change::Update { key: m(&[("id", 1.into())]), set: m(&[("body", "edited".into())]), version: page.row_versions[0].clone() },
            Change::Insert { values: m(&[("body", "new".into())]) },
            Change::Delete { key: m(&[("id", 2.into())]), version: page.row_versions[1].clone() },
        ];
        p.apply("main", "notes", &ok).await.unwrap();
        let page = p.table_data("main", "notes", 2, 0, Some("id".into()), false, None, None, true).await.unwrap();
        let bad = vec![
            Change::Update { key: m(&[("id", 1.into())]), set: m(&[("body", "SHOULD ROLL BACK".into())]), version: page.row_versions[0].clone() },
            Change::Delete { key: m(&[("id", 999.into())]), version: "missing".into() },
        ];
        println!("bad batch: {}", p.apply("main", "notes", &bad).await.unwrap_err());
        let after = p.execute("SELECT body FROM notes WHERE id = 1".into()).await.unwrap();
        assert_eq!(after[0].rows[0][0], serde_json::json!("edited"));
        println!("cancel: {}", c.cancel().await.unwrap_err());
    }
    let mut bad = mk(&std::env::var("DBDOCK_D1_RO").unwrap_or_default());
    bad.cf_account_id = acct.clone();
    let e = open_session(&bad, Secrets { password: Some("nope".into()), ..Default::default() }).await.err().unwrap();
    println!("bad token: {}", err(e));
}

#[tokio::test]
#[ignore = "requires a throwaway MongoDB server; set DBDOCK_IT=1"]
async fn mongo() {
    assert!(std::env::var("DBDOCK_IT").is_ok(), "set DBDOCK_IT=1");
    // A disposable local mongod needs neither the legacy shared fixtures nor SSH.
    if let Some(port) = std::env::var_os("DBDOCK_IT_MONGO_PORT") {
        let port = port.to_str().unwrap().parse::<u16>().expect("invalid disposable mongod port");
        assert_ne!(port, 0);
        return mongo_dollar_fields(port).await;
    }
    let mut c = cfg(Kind::Mongodb, "127.0.0.1", 17017, "root", "shop");
    c.options = "authSource=admin".into();
    let (sess, v, db) = open_session(&c, pw("mongo p@ss")).await.expect("mongo connect");
    let Conn::Mongo(m) = &sess.conn else { panic!() };
    println!("== {v} default db={db}");
    for line in [
        "db.users.deleteMany({})",
        r#"db.users.insertMany([{name: 'alice', age: 30, at: ISODate("2026-01-02T03:04:05Z")}, {name: "bob", age: 17, tags: ['a','b']}, {name: 'carol', age: 45}])"#,
        "db.users.find({age: {$gt: 18}}, {name: 1}).sort({age: -1}).limit(5)",
        "db.users.countDocuments({})",
        "db.users.distinct('name')",
        "db.users.aggregate([{$group: {_id: null, avg: {$avg: '$age'}}}])",
        "db.users.updateOne({name: 'bob'}, {$set: {age: 18}})",
        "db.runCommand({ping: 1})",
        "show collections",
        "db.users.bogus()",
    ] {
        match m.shell("shop", line).await {
            Ok(r) => println!("{line}\n  -> {} docs={} value={}", r.kind, serde_json::to_string(&r.docs).unwrap(), r.value.map(|v| v.to_string()).unwrap_or_default()),
            Err(e) => println!("{line}\n  -> ERR {e:#}"),
        }
    }
    println!("dbs {:?} colls {:?}", m.databases().await.unwrap(), m.collections("shop").await.unwrap());
    let page = m.find("shop", "users", Some(serde_json::json!("{age: {$gte: 18}}")), Some(serde_json::json!({"name": 1})), None, 0, 2).await.unwrap();
    println!("find page more={} {}", page.has_more, serde_json::to_string(&page.docs).unwrap());
    let first = page.docs[0].clone();
    let id = first["_id"].clone();
    let mut edited = first.clone();
    edited["age"] = serde_json::json!(31);
    m.replace("shop", "users", id.clone(), edited).await.unwrap();
    let mut bad = first.clone();
    bad["_id"] = serde_json::json!({"$oid": "000000000000000000000000"});
    println!("change _id: {}", m.replace("shop", "users", id.clone(), bad).await.unwrap_err());
    println!("count filtered {}", m.count("shop", "users", Some(serde_json::json!("{age: 31}"))).await.unwrap());
    let new_id = m.insert("shop", "users", serde_json::json!({"name": "dave"})).await.unwrap();
    println!("deleted {}", m.delete("shop", "users", vec![new_id]).await.unwrap());
    println!("indexes {}", serde_json::to_string(&m.indexes("shop", "users").await.unwrap()).unwrap());

    // Through the SSH container to mongo's docker-network hostname.
    let mut t = tunnel(cfg(Kind::Mongodb, "", 27017, "root", "shop"), "dbdock-test-mongo", SshAuth::Key);
    t.options = "authSource=admin".into();
    let (_, v, _) = open_session(&t, pw("mongo p@ss")).await.expect("mongo over ssh");
    println!("ssh mongo: {v}");
    // Connection string form.
    let mut u = cfg(Kind::Mongodb, "mongodb://root@127.0.0.1:17017/shop?authSource=admin", 0, "", "");
    u.host = "mongodb://root@127.0.0.1:17017/shop?authSource=admin".into();
    let (_, v, db) = open_session(&u, pw("mongo p@ss")).await.expect("mongo uri");
    println!("uri mongo: {v} db={db}");
    let e = open_session(&c, pw("wrong")).await.err().unwrap();
    println!("bad pw: {}", err(e));
}

async fn mongo_dollar_fields(port: u16) {
    use mongodb::bson::{doc, to_raw_document_buf, RawDocumentBuf};
    use serde_json::json;

    let db = format!("dbdock_it_{}", uuid::Uuid::new_v4().simple());
    let mut c = cfg(Kind::Mongodb, "127.0.0.1", port, "", &db);
    c.options = "directConnection=true".into();
    let (sess, _, _) = open_session(&c, Secrets::default()).await.unwrap();
    let Conn::Mongo(m) = &sess.conn else { panic!() };
    let client = mongodb::Client::with_uri_str(format!("mongodb://127.0.0.1:{port}/?directConnection=true")).await.unwrap();
    let records = client.database(&db).collection::<RawDocumentBuf>("records");
    let originals = [
        doc! { "_id": 7, "x": { "$date": 0, "s": 1 }, "items": [[{ "s": 2, "$date": 0 }]] },
        doc! { "_id": 8, "$date": 0, "s": 1 },
        doc! { "_id": 9, "x": { "$date": { "a": 1 } }, "y": { "$date": {} } },
    ];
    for original in &originals {
        let text = crate::mongo_db::to_json(original.clone()).to_string();
        m.insert(&db, "records", text).await.unwrap();
    }
    let page = m.find(&db, "records", None, Some(json!({"_id":1})), None, 0, 10).await.unwrap();
    assert_eq!(page.docs.len(), originals.len());
    for (original, row) in originals.iter().zip(&page.docs) {
        let id = original.get_i32("_id").unwrap();
        assert_eq!(row, &crate::mongo_db::to_json(original.clone()));
        m.replace(&db, "records", json!(id), row.to_string()).await.unwrap();
        let one = m.shell(&db, &format!("db.records.findOne({{_id:{id}}})")).await.unwrap();
        assert_eq!(one.docs, [row.clone()]);
    }
    for line in ["db.records.find().sort({_id:1})", "db.records.aggregate([{$sort:{_id:1}}])"] {
        assert_eq!(m.shell(&db, line).await.unwrap().docs, page.docs);
    }
    assert!(m.shell(&db, "db.records.findOne({_id:0})").await.unwrap().docs.is_empty());

    // Interpreting this absent literal ID as an operator would target a different row.
    let absent = json!({"$ne":7});
    let err = m.replace(&db, "records", absent.clone(), json!({"note":"wrong target"})).await.unwrap_err();
    assert!(err.to_string().contains("document not found"));
    assert_eq!(m.delete(&db, "records", vec![absent]).await.unwrap(), 0);
    for original in &originals {
        let raw = records.find_one(doc! { "_id": original.get_i32("_id").unwrap() }).await.unwrap().unwrap();
        assert_eq!(raw, to_raw_document_buf(original).unwrap());
    }
    client.database(&db).drop().await.unwrap();
}

#[tokio::test]
#[ignore = "requires throwaway live database servers; set DBDOCK_IT=1"]
async fn edit() {
    assert!(std::env::var("DBDOCK_IT").is_ok(), "set DBDOCK_IT=1");
    edit_and_cancel(&cfg(Kind::Mysql, "127.0.0.1", 13306, "root", "shop"), pw("rootpw"), "shop", "SELECT SLEEP(10)").await;
    edit_and_cancel(&cfg(Kind::Postgres, "127.0.0.1", 15432, "postgres", "shop"), pw("pgpw"), "public", "SELECT pg_sleep(10)").await;
    let mut lite = cfg(Kind::Sqlite, "", 0, "", "");
    lite.file = std::env::var("DBDOCK_IT_SQLITE").unwrap_or_else(|_| "/tmp/dbdock-test.sqlite".into());
    edit_and_cancel(&lite, Secrets::default(), "main", "").await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and MySQL on loopback"]
async fn editor_cancellation_ownership() {
    for (kind, var, user, delay) in [
        (
            Kind::Postgres,
            "DBDOCK_SCENARIO_PG_PORT",
            "postgres",
            "pg_sleep",
        ),
        (Kind::Mysql, "DBDOCK_SCENARIO_MY_PORT", "root", "sleep"),
    ] {
        let port = std::env::var(var).unwrap().parse().unwrap();
        let config = cfg(kind, "127.0.0.1", port, user, "dbdock_scenarios");
        let conn = crate::sql::connect(&config, "127.0.0.1", port, None, false)
            .await
            .unwrap();
        let schema = if kind == Kind::Mysql {
            "dbdock_scenarios"
        } else {
            "public"
        };
        let objects = conn
            .pool
            .table_page(schema, "ORD ers", 0, 251)
            .await
            .unwrap();
        assert!(objects.iter().any(|obj| obj.name == "orders"));
        let empty = conn
            .pool
            .editor_results("SELECT id AS named_column FROM orders WHERE 0=1")
            .await
            .unwrap();
        assert_eq!(empty[0].columns, ["named_column"]);
        for (request, seconds) in [("B", 0.6), ("A", 5.0)] {
            let work = conn.editor.run("A".to_owned(), async {
                // A bare MySQL SLEEP reports cancellation as a result value.
                let sql = if kind == Kind::Mysql {
                    format!("SELECT 1 WHERE SLEEP({seconds})=0")
                } else {
                    format!("SELECT {delay}({seconds})")
                };
                conn.pool.editor_results(&sql).await.map_err(err)
            });
            let cancel = async {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                conn.editor.cancel(request, conn.cancel()).await
            };
            let (res, stopped) = tokio::join!(work, cancel);
            println!(
                "{kind:?} cancel {request} accepted={} A succeeded={}",
                stopped.is_ok(),
                res.is_ok()
            );
            assert_eq!(stopped.is_ok(), request == "A");
            assert_eq!(res.is_ok(), request == "B", "{res:?}");
            assert!(conn.editor.cancel("A", conn.cancel()).await.is_err());
            let empty = conn
                .pool
                .editor_results("SELECT 1 AS col WHERE 1=0;")
                .await
                .unwrap();
            assert_eq!(empty[0].columns, ["col"]);
        }
    }
}

struct TempRedisServer {
    port: u16,
    dir: std::path::PathBuf,
    child: std::process::Child,
}

impl TempRedisServer {
    async fn start() -> Self {
        Self::start_with_args(&[]).await
    }

    async fn start_with_args(extra_args: &[&str]) -> Self {
        use std::process::{Command, Stdio};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().expect("local addr").port();
        drop(listener);

        let dir = std::env::temp_dir().join(format!("dbdock-redis-it-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).expect("create temp redis dir");

        let mut cmd = Command::new("redis-server");
        cmd.args([
            "--port",
            &port.to_string(),
            "--bind",
            "127.0.0.1",
            "--save",
            "",
            "--appendonly",
            "no",
            "--dir",
            dir.to_str().expect("utf8 temp dir"),
        ])
        .args(extra_args)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        let child = cmd.spawn().expect("spawn redis-server from PATH");

        let server = Self { port, dir, child };
        let client = redis::Client::open(format!("redis://127.0.0.1:{port}/")).expect("redis client");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            if let Ok(mut conn) = client.get_multiplexed_async_connection().await {
                if redis::cmd("PING").query_async::<String>(&mut conn).await.is_ok() {
                    return server;
                }
            }
            if std::time::Instant::now() >= deadline {
                panic!("redis-server failed to respond to PING on port {port}");
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }

    async fn admin_conn(&self) -> redis::aio::MultiplexedConnection {
        let client = redis::Client::open(format!("redis://127.0.0.1:{}/", self.port)).unwrap();
        client.get_multiplexed_async_connection().await.unwrap()
    }
}

impl Drop for TempRedisServer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test]
#[ignore = "requires redis-server in PATH"]
async fn redis_edit_b1_real_server() {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use crate::redis_edit::{
        self, EditBlockedReason, EditValue, NonceStore, RedisEditError, RedisUpdateRequest,
        RedisVersion, RedisWriteOp, RedisWriteOpKind, UpdateHookBarrier, UpdateHooks,
        MAX_EDITABLE_BYTES,
    };

    let server = TempRedisServer::start().await;
    let mut admin = server.admin_conn().await;
    let mut other = server.admin_conn().await;

    let (sess, _ver, _) = open_session(&cfg(Kind::Redis, "127.0.0.1", server.port, "", ""), Secrets::default())
        .await
        .unwrap();
    let Conn::Redis(r) = &sess.conn else { panic!("expected Redis session") };
    let nonces = NonceStore::default();
    let sid = "it-dev-sid";

    // 1. Two-client race -> conflict with remote summary; second client's value preserved.
    let race_id = STANDARD.encode("race_k");
    let _: () = redis::cmd("SET").arg("race_k").arg("v1").arg("PX").arg(60_000).query_async(&mut admin).await.unwrap();
    let snap = redis_edit::snapshot(r, 0, &race_id).await.unwrap();
    let supports_pexpiretime = redis_edit::parse_redis_version(&snap.server_version)
        .is_some_and(RedisVersion::supports_pexpiretime);
    assert!(snap.editable);
    assert_eq!(snap.value, Some(EditValue::String { text: "v1".into() }));
    assert_eq!(snap.expire_at_ms.is_some(), supports_pexpiretime);

    let _: () = redis::cmd("SET").arg("race_k").arg("v2").arg("PX").arg(50_000).query_async(&mut other).await.unwrap();
    let err = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: race_id.clone(),
        token: snap.token,
        op: RedisWriteOp::StringSet { text: "stale".into() },
        confirm_nonce: None,
    }).await.unwrap_err();
    match err {
        RedisEditError::Conflict { remote: Some(remote), .. } => {
            assert!(remote.exists);
            assert_eq!(remote.key_type, "string");
            assert!(remote.ttl_ms > 0);
            assert_eq!(remote.expire_at_ms.is_some(), supports_pexpiretime);
        }
        other => panic!("expected Conflict with remote summary, got {other:?}"),
    }
    let current: String = redis::cmd("GET").arg("race_k").query_async(&mut other).await.unwrap();
    assert_eq!(current, "v2");

    // 1b. Two-client type replacement (string -> hash) returns conflict with remote hash summary
    // instead of unsupported.
    let retype_id = STANDARD.encode("retype_k");
    let _: () = redis::cmd("SET").arg("retype_k").arg("orig").query_async(&mut admin).await.unwrap();
    let rsnap = redis_edit::snapshot(r, 0, &retype_id).await.unwrap();
    assert!(rsnap.editable);
    let _: i64 = redis::cmd("DEL").arg("retype_k").query_async(&mut other).await.unwrap();
    let _: () = redis::cmd("HSET").arg("retype_k").arg("field").arg("val").query_async(&mut other).await.unwrap();
    let retype_err = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: retype_id,
        token: rsnap.token,
        op: RedisWriteOp::StringSet { text: "stale".into() },
        confirm_nonce: None,
    }).await.unwrap_err();
    match retype_err {
        RedisEditError::Conflict { remote: Some(remote), .. } => {
            assert!(remote.exists);
            assert_eq!(remote.key_type, "hash");
        }
        other => panic!("expected Conflict with remote hash summary, got {other:?}"),
    }
    let hval: String = redis::cmd("HGET").arg("retype_k").arg("field").query_async(&mut other).await.unwrap();
    assert_eq!(hval, "val");

    // 2. string_set preserves TTL (KEEPTTL).
    let keep_id = STANDARD.encode("ttl_keep");
    let _: () = redis::cmd("SET").arg("ttl_keep").arg("old").arg("PX").arg(60_000).query_async(&mut admin).await.unwrap();
    let snap = redis_edit::snapshot(r, 0, &keep_id).await.unwrap();
    let updated = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: keep_id.clone(),
        token: snap.token,
        op: RedisWriteOp::StringSet { text: "new".into() },
        confirm_nonce: None,
    }).await.unwrap();
    let val: String = redis::cmd("GET").arg("ttl_keep").query_async(&mut admin).await.unwrap();
    let pttl: i64 = redis::cmd("PTTL").arg("ttl_keep").query_async(&mut admin).await.unwrap();
    assert_eq!(val, "new");
    assert!(pttl > 30_000 && pttl <= 60_000, "unexpected PTTL after KEEPTTL: {pttl}");
    let after = redis_edit::snapshot(r, 0, &keep_id).await.unwrap();
    assert_eq!(updated.token, after.token);

    // 3. ttl_set and ttl_persist (including non-string hash key metadata + TTL edits).
    let ttl_id = STANDARD.encode("ttl_k");
    let _: () = redis::cmd("SET").arg("ttl_k").arg("v").query_async(&mut admin).await.unwrap();
    let snap = redis_edit::snapshot(r, 0, &ttl_id).await.unwrap();
    assert_eq!(snap.ttl_ms, -1);
    let set_resp = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: ttl_id.clone(),
        token: snap.token,
        op: RedisWriteOp::TtlSet { ttl_ms: 45_000 },
        confirm_nonce: None,
    }).await.unwrap();
    let pttl: i64 = redis::cmd("PTTL").arg("ttl_k").query_async(&mut admin).await.unwrap();
    assert!(pttl > 0 && pttl <= 45_000, "unexpected PTTL after ttl_set: {pttl}");
    let persist_resp = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: ttl_id.clone(),
        token: set_resp.token,
        op: RedisWriteOp::TtlPersist,
        confirm_nonce: None,
    }).await.unwrap();
    let pttl: i64 = redis::cmd("PTTL").arg("ttl_k").query_async(&mut admin).await.unwrap();
    assert_eq!(pttl, -1);
    assert_eq!(persist_resp.token, redis_edit::snapshot(r, 0, &ttl_id).await.unwrap().token);

    let hash_id = STANDARD.encode("hash_k");
    let _: () = redis::cmd("HSET").arg("hash_k").arg("f").arg("v").query_async(&mut admin).await.unwrap();
    let hsnap = redis_edit::snapshot(r, 0, &hash_id).await.unwrap();
    assert!(hsnap.editable);
    assert_eq!(hsnap.reason, None);
    assert_eq!(
        hsnap.value,
        Some(EditValue::Hash {
            entries: vec![crate::redis_edit::RedisHashEntry { field: "f".into(), value: "v".into() }],
        })
    );
    let ht = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: hash_id.clone(),
        token: hsnap.token,
        op: RedisWriteOp::TtlSet { ttl_ms: 30_000 },
        confirm_nonce: None,
    }).await.unwrap();
    let _ = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: hash_id.clone(),
        token: ht.token,
        op: RedisWriteOp::TtlPersist,
        confirm_nonce: None,
    }).await.unwrap();
    assert_eq!(redis::cmd("PTTL").arg("hash_k").query_async::<i64>(&mut admin).await.unwrap(), -1);

    let stream_id = STANDARD.encode("stream_k");
    let _: String = redis::cmd("XADD").arg("stream_k").arg("*").arg("a").arg("1").query_async(&mut admin).await.unwrap();
    let ssnap = redis_edit::snapshot(r, 0, &stream_id).await.unwrap();
    assert!(!ssnap.editable);
    assert_eq!(ssnap.reason, Some(EditBlockedReason::UnsupportedType));
    assert!(ssnap.value.is_none());

    // Verify db selection on dedicated connection leaves session active db unchanged.
    let db1_id = STANDARD.encode("only_in_db1");
    let _: () = redis::cmd("SELECT").arg(1).query_async(&mut other).await.unwrap();
    let _: () = redis::cmd("SET").arg("only_in_db1").arg("hello1").query_async(&mut other).await.unwrap();
    let db1_snap = redis_edit::snapshot(r, 1, &db1_id).await.unwrap();
    assert!(db1_snap.editable);
    assert_eq!(db1_snap.value, Some(EditValue::String { text: "hello1".into() }));
    assert_eq!(r.db().await, 0);
    let _: () = redis::cmd("SELECT").arg(0).query_async(&mut other).await.unwrap();

    // 4. Deleted key -> not_found (never recreates).
    let gone_id = STANDARD.encode("gone_k");
    let _: () = redis::cmd("SET").arg("gone_k").arg("v").query_async(&mut admin).await.unwrap();
    let gsnap = redis_edit::snapshot(r, 0, &gone_id).await.unwrap();
    let _: i64 = redis::cmd("DEL").arg("gone_k").query_async(&mut other).await.unwrap();
    let err = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: gone_id.clone(),
        token: gsnap.token,
        op: RedisWriteOp::StringSet { text: "reborn".into() },
        confirm_nonce: None,
    }).await.unwrap_err();
    assert!(matches!(err, RedisEditError::NotFound { .. }), "expected NotFound, got {err:?}");
    assert_eq!(redis::cmd("EXISTS").arg("gone_k").query_async::<i64>(&mut admin).await.unwrap(), 0);
    let missing_snap = redis_edit::snapshot(r, 0, &gone_id).await.unwrap();
    assert!(!missing_snap.editable);
    assert_eq!(missing_snap.reason, Some(EditBlockedReason::NotFound));
    assert!(missing_snap.value.is_none());

    // 5. Binary & > 1 MiB strings blocked without leaking editable text.
    let bin_id = STANDARD.encode("bin_k");
    let _: () = redis::cmd("SET").arg("bin_k").arg(&[0xffu8, 0xfe, 0x00, 0x80][..]).query_async(&mut admin).await.unwrap();
    let bsnap = redis_edit::snapshot(r, 0, &bin_id).await.unwrap();
    assert!(!bsnap.editable);
    assert_eq!(bsnap.reason, Some(EditBlockedReason::Binary));
    assert!(bsnap.value.is_none());
    assert!(matches!(
        redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
            db: 0,
            key_id: bin_id,
            token: bsnap.token,
            op: RedisWriteOp::StringSet { text: "overwrite".into() },
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::Binary { .. })
    ));

    let big_id = STANDARD.encode("big_k");
    let big_bytes = vec![b'x'; MAX_EDITABLE_BYTES + 1];
    let _: () = redis::cmd("SET").arg("big_k").arg(big_bytes.as_slice()).query_async(&mut admin).await.unwrap();
    let lsnap = redis_edit::snapshot(r, 0, &big_id).await.unwrap();
    assert!(!lsnap.editable);
    assert_eq!(lsnap.reason, Some(EditBlockedReason::TooLarge));
    assert!(lsnap.value.is_none());
    assert!(matches!(
        redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
            db: 0,
            key_id: big_id,
            token: lsnap.token,
            op: RedisWriteOp::StringSet { text: "shrink".into() },
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::TooLarge { .. })
    ));

    let exact_id = STANDARD.encode("exact_k");
    let exact_bytes = vec![b'y'; MAX_EDITABLE_BYTES];
    let _: () = redis::cmd("SET").arg("exact_k").arg(exact_bytes.as_slice()).query_async(&mut admin).await.unwrap();
    let esnap = redis_edit::snapshot(r, 0, &exact_id).await.unwrap();
    assert!(esnap.editable);
    assert_eq!(esnap.reason, None);
    assert!(matches!(esnap.value, Some(EditValue::String { ref text }) if text.len() == MAX_EDITABLE_BYTES));

    // 6. Production connection confirmation nonce enforcement.
    let mut prod_cfg = cfg(Kind::Redis, "127.0.0.1", server.port, "", "");
    prod_cfg.env = "production".into();
    let (prod_sess, _, _) = open_session(&prod_cfg, Secrets::default()).await.unwrap();
    let Conn::Redis(prod_r) = &prod_sess.conn else { panic!("expected Redis session") };
    assert!(prod_r.is_production());

    let prod_id = STANDARD.encode("prod_k");
    let prod_sid = "it-prod-sid";
    let _: () = redis::cmd("SET").arg("prod_k").arg("safe").query_async(&mut admin).await.unwrap();
    let psnap = redis_edit::snapshot(prod_r, 0, &prod_id).await.unwrap();

    // Missing nonce -> confirmation_required.
    assert!(matches!(
        redis_edit::update(prod_r, &nonces, prod_sid, RedisUpdateRequest {
            db: 0, key_id: prod_id.clone(), token: psnap.token.clone(),
            op: RedisWriteOp::StringSet { text: "bad".into() }, confirm_nonce: None,
        }).await,
        Err(RedisEditError::ConfirmationRequired { .. })
    ));
    // Wrong opKind nonce.
    let wrong_op = redis_edit::write_intent(&nonces, prod_sid, 0, &prod_id, RedisWriteOpKind::TtlSet).unwrap();
    assert!(matches!(
        redis_edit::update(prod_r, &nonces, prod_sid, RedisUpdateRequest {
            db: 0, key_id: prod_id.clone(), token: psnap.token.clone(),
            op: RedisWriteOp::StringSet { text: "bad".into() }, confirm_nonce: Some(wrong_op.nonce),
        }).await,
        Err(RedisEditError::ConfirmationRequired { .. })
    ));
    // Wrong db nonce.
    let wrong_db = redis_edit::write_intent(&nonces, prod_sid, 1, &prod_id, RedisWriteOpKind::StringSet).unwrap();
    assert!(matches!(
        redis_edit::update(prod_r, &nonces, prod_sid, RedisUpdateRequest {
            db: 0, key_id: prod_id.clone(), token: psnap.token.clone(),
            op: RedisWriteOp::StringSet { text: "bad".into() }, confirm_nonce: Some(wrong_db.nonce),
        }).await,
        Err(RedisEditError::ConfirmationRequired { .. })
    ));
    // Wrong keyId nonce.
    let wrong_key = redis_edit::write_intent(&nonces, prod_sid, 0, &keep_id, RedisWriteOpKind::StringSet).unwrap();
    assert!(matches!(
        redis_edit::update(prod_r, &nonces, prod_sid, RedisUpdateRequest {
            db: 0, key_id: prod_id.clone(), token: psnap.token.clone(),
            op: RedisWriteOp::StringSet { text: "bad".into() }, confirm_nonce: Some(wrong_key.nonce),
        }).await,
        Err(RedisEditError::ConfirmationRequired { .. })
    ));
    assert_eq!(redis::cmd("GET").arg("prod_k").query_async::<String>(&mut admin).await.unwrap(), "safe");

    // Valid nonce succeeds once, reuse fails.
    let valid = redis_edit::write_intent(&nonces, prod_sid, 0, &prod_id, RedisWriteOpKind::StringSet).unwrap();
    let updated_prod = redis_edit::update(prod_r, &nonces, prod_sid, RedisUpdateRequest {
        db: 0, key_id: prod_id.clone(), token: psnap.token,
        op: RedisWriteOp::StringSet { text: "confirmed".into() },
        confirm_nonce: Some(valid.nonce.clone()),
    }).await.unwrap();
    assert_eq!(redis::cmd("GET").arg("prod_k").query_async::<String>(&mut admin).await.unwrap(), "confirmed");
    assert!(matches!(
        redis_edit::update(prod_r, &nonces, prod_sid, RedisUpdateRequest {
            db: 0, key_id: prod_id, token: updated_prod.token,
            op: RedisWriteOp::StringSet { text: "reused".into() },
            confirm_nonce: Some(valid.nonce),
        }).await,
        Err(RedisEditError::ConfirmationRequired { .. })
    ));
    assert_eq!(redis::cmd("GET").arg("prod_k").query_async::<String>(&mut admin).await.unwrap(), "confirmed");

    // 7. ACL read-only user: snapshot succeeds, update returns acl_denied.
    let mut acl_cmd = redis::cmd("ACL");
    for token in [
        "SETUSER", "ro", "on", ">ropass", "~*",
        "+getrange", "+type", "+pttl", "+info",
        "+select", "+watch", "+unwatch", "+multi", "+exec", "+discard", "+ping", "-@write",
    ] {
        acl_cmd.arg(token);
    }
    if supports_pexpiretime {
        acl_cmd.arg("+pexpiretime");
    }
    let _: () = acl_cmd.query_async(&mut admin).await.unwrap();
    let (ro_sess, _, _) = open_session(&cfg(Kind::Redis, "127.0.0.1", server.port, "ro", ""), pw("ropass"))
        .await
        .unwrap();
    let Conn::Redis(ro_r) = &ro_sess.conn else { panic!("expected Redis session") };
    let ro_id = STANDARD.encode("acl_k");
    let _: () = redis::cmd("SET").arg("acl_k").arg("immutable").query_async(&mut admin).await.unwrap();
    let ro_snap = redis_edit::snapshot(ro_r, 0, &ro_id).await.unwrap();
    assert!(ro_snap.editable);
    let acl_err = redis_edit::update(ro_r, &nonces, "it-ro-sid", RedisUpdateRequest {
        db: 0, key_id: ro_id, token: ro_snap.token,
        op: RedisWriteOp::StringSet { text: "nope".into() },
        confirm_nonce: None,
    }).await.unwrap_err();
    match acl_err {
        RedisEditError::AclDenied { message } => assert!(
            message.to_ascii_lowercase().contains("noperm"),
            "expected NOPERM/NoPerm in {message}"
        ),
        other => panic!("expected AclDenied, got {other:?}"),
    }
    assert_eq!(redis::cmd("GET").arg("acl_k").query_async::<String>(&mut admin).await.unwrap(), "immutable");

    // 8. P0-1: ACL -multi user must return acl_denied without writing value or TTL.
    let mut nomulti_cmd = redis::cmd("ACL");
    for token in [
        "SETUSER", "nomulti", "on", ">nomultipass", "~*",
        "+watch", "+unwatch", "+type", "+pttl", "+getrange",
        "+select", "+info", "+ping", "+set", "+pexpire", "+persist", "-multi",
    ] {
        nomulti_cmd.arg(token);
    }
    if supports_pexpiretime {
        nomulti_cmd.arg("+pexpiretime");
    }
    let _: () = nomulti_cmd.query_async(&mut admin).await.unwrap();
    let (nm_sess, _, _) = open_session(&cfg(Kind::Redis, "127.0.0.1", server.port, "nomulti", ""), pw("nomultipass"))
        .await
        .unwrap();
    let Conn::Redis(nm_r) = &nm_sess.conn else { panic!("expected Redis session") };
    let nm_id = STANDARD.encode("nomulti_k");
    let _: () = redis::cmd("SET").arg("nomulti_k").arg("safe").arg("PX").arg(60_000).query_async(&mut admin).await.unwrap();
    let nm_snap = redis_edit::snapshot(nm_r, 0, &nm_id).await.unwrap();
    let nm_err = redis_edit::update(nm_r, &nonces, "it-nm-sid", RedisUpdateRequest {
        db: 0, key_id: nm_id.clone(), token: nm_snap.token.clone(),
        op: RedisWriteOp::StringSet { text: "escaped".into() },
        confirm_nonce: None,
    }).await.unwrap_err();
    assert!(matches!(nm_err, RedisEditError::AclDenied { .. }), "expected AclDenied for -multi StringSet, got {nm_err:?}");
    let nm_ttl_err = redis_edit::update(nm_r, &nonces, "it-nm-sid", RedisUpdateRequest {
        db: 0, key_id: nm_id, token: nm_snap.token,
        op: RedisWriteOp::TtlSet { ttl_ms: 5_000 },
        confirm_nonce: None,
    }).await.unwrap_err();
    assert!(matches!(nm_ttl_err, RedisEditError::AclDenied { .. }), "expected AclDenied for -multi TtlSet, got {nm_ttl_err:?}");
    assert_eq!(redis::cmd("GET").arg("nomulti_k").query_async::<String>(&mut admin).await.unwrap(), "safe");
    let nm_pttl: i64 = redis::cmd("PTTL").arg("nomulti_k").query_async(&mut admin).await.unwrap();
    assert!(nm_pttl > 30_000 && nm_pttl <= 60_000, "expected TTL unchanged after -multi rejection, got {nm_pttl}");

    // 9. P1-4: oversized (> 1 MiB) string with same GETRANGE prefix (0..=1_048_576)
    // and different tail byte (index 1_048_577) rejects ttl_set & ttl_persist even
    // when KEEPTTL keeps token identical.
    let mut over_a = vec![b'z'; MAX_EDITABLE_BYTES + 2];
    over_a[MAX_EDITABLE_BYTES + 1] = b'A';
    let over_id = STANDARD.encode("over_ttl_k");
    let _: () = redis::cmd("SET").arg("over_ttl_k").arg(over_a.as_slice()).arg("PX").arg(60_000).query_async(&mut admin).await.unwrap();
    let over_snap = redis_edit::snapshot(r, 0, &over_id).await.unwrap();
    assert!(!over_snap.editable);
    assert_eq!(over_snap.reason, Some(EditBlockedReason::TooLarge));
    let mut over_b = over_a;
    over_b[MAX_EDITABLE_BYTES + 1] = b'B';
    let _: () = redis::cmd("SET").arg("over_ttl_k").arg(over_b.as_slice()).arg("KEEPTTL").query_async(&mut other).await.unwrap();
    assert!(matches!(
        redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
            db: 0, key_id: over_id.clone(), token: over_snap.token.clone(),
            op: RedisWriteOp::TtlSet { ttl_ms: 5_000 }, confirm_nonce: None,
        }).await,
        Err(RedisEditError::TooLarge { .. })
    ));
    assert!(matches!(
        redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
            db: 0, key_id: over_id, token: over_snap.token,
            op: RedisWriteOp::TtlPersist, confirm_nonce: None,
        }).await,
        Err(RedisEditError::TooLarge { .. })
    ));
    let over_pttl: i64 = redis::cmd("PTTL").arg("over_ttl_k").query_async(&mut admin).await.unwrap();
    assert!(over_pttl > 30_000 && over_pttl <= 60_000, "expected oversized TTL unchanged, got {over_pttl}");

    // 10. P1-5: mid-WATCH concurrent value write -> real EXEC Nil -> Conflict with remote summary.
    let mid_id = STANDARD.encode("mid_watch_k");
    let _: () = redis::cmd("SET").arg("mid_watch_k").arg("initial").arg("PX").arg(60_000).query_async(&mut admin).await.unwrap();
    let mid_snap = redis_edit::snapshot(r, 0, &mid_id).await.unwrap();
    let (w_reached_tx, w_reached_rx) = tokio::sync::oneshot::channel();
    let (w_proceed_tx, w_proceed_rx) = tokio::sync::oneshot::channel();
    let update_fut = redis_edit::update_with_hooks(
        r,
        &nonces,
        sid,
        RedisUpdateRequest {
            db: 0,
            key_id: mid_id.clone(),
            token: mid_snap.token,
            op: RedisWriteOp::StringSet { text: "client-a".into() },
            confirm_nonce: None,
        },
        UpdateHooks {
            after_cardinality: None,
            after_watch: Some(UpdateHookBarrier { reached: w_reached_tx, proceed: w_proceed_rx }),
            before_expiry_recheck: None,
            before_exec: None,
            after_exec: None,
            version_override: None,
        },
    );
    let race_writer = async {
        w_reached_rx.await.unwrap();
        let _: () = redis::cmd("SET").arg("mid_watch_k").arg("raced-value").arg("PX").arg(40_000).query_async(&mut other).await.unwrap();
        w_proceed_tx.send(()).unwrap();
    };
    let (mid_res, ()) = tokio::join!(update_fut, race_writer);
    match mid_res.unwrap_err() {
        RedisEditError::Conflict { remote: Some(remote), .. } => {
            assert!(remote.exists);
            assert_eq!(remote.key_type, "string");
            assert!(remote.ttl_ms > 0);
            assert_eq!(remote.expire_at_ms.is_some(), supports_pexpiretime);
        }
        other_err => panic!("expected Conflict on EXEC Nil, got {other_err:?}"),
    }
    assert_eq!(redis::cmd("GET").arg("mid_watch_k").query_async::<String>(&mut admin).await.unwrap(), "raced-value");

    // 11. P1-5: mid-WATCH DEL -> real EXEC Nil -> NotFound (key stays deleted).
    let del_id = STANDARD.encode("mid_del_k");
    let _: () = redis::cmd("SET").arg("mid_del_k").arg("temp").query_async(&mut admin).await.unwrap();
    let del_snap = redis_edit::snapshot(r, 0, &del_id).await.unwrap();
    let (d_reached_tx, d_reached_rx) = tokio::sync::oneshot::channel();
    let (d_proceed_tx, d_proceed_rx) = tokio::sync::oneshot::channel();
    let del_update_fut = redis_edit::update_with_hooks(
        r,
        &nonces,
        sid,
        RedisUpdateRequest {
            db: 0,
            key_id: del_id,
            token: del_snap.token,
            op: RedisWriteOp::StringSet { text: "never-reborn".into() },
            confirm_nonce: None,
        },
        UpdateHooks {
            after_cardinality: None,
            after_watch: Some(UpdateHookBarrier { reached: d_reached_tx, proceed: d_proceed_rx }),
            before_expiry_recheck: None,
            before_exec: None,
            after_exec: None,
            version_override: None,
        },
    );
    let race_deleter = async {
        d_reached_rx.await.unwrap();
        let _: i64 = redis::cmd("DEL").arg("mid_del_k").query_async(&mut other).await.unwrap();
        d_proceed_tx.send(()).unwrap();
    };
    let (del_res, ()) = tokio::join!(del_update_fut, race_deleter);
    assert!(matches!(del_res, Err(RedisEditError::NotFound { .. })), "expected NotFound on mid-WATCH DEL, got {del_res:?}");
    assert_eq!(redis::cmd("EXISTS").arg("mid_del_k").query_async::<i64>(&mut admin).await.unwrap(), 0);

    // 12. P1-2: post-EXEC concurrent write must NOT leak client B's token into client A's response.
    let post_id = STANDARD.encode("post_exec_k");
    let _: () = redis::cmd("SET").arg("post_exec_k").arg("orig").query_async(&mut admin).await.unwrap();
    let post_snap = redis_edit::snapshot(r, 0, &post_id).await.unwrap();
    let (e_reached_tx, e_reached_rx) = tokio::sync::oneshot::channel();
    let (e_proceed_tx, e_proceed_rx) = tokio::sync::oneshot::channel();
    let a_update_fut = redis_edit::update_with_hooks(
        r,
        &nonces,
        sid,
        RedisUpdateRequest {
            db: 0,
            key_id: post_id.clone(),
            token: post_snap.token,
            op: RedisWriteOp::StringSet { text: "from-a".into() },
            confirm_nonce: None,
        },
        UpdateHooks {
            after_cardinality: None,
            after_watch: None,
            before_expiry_recheck: None,
            before_exec: None,
            after_exec: Some(UpdateHookBarrier { reached: e_reached_tx, proceed: e_proceed_rx }),
            version_override: None,
        },
    );
    let b_writer = async {
        e_reached_rx.await.unwrap();
        let _: () = redis::cmd("SET").arg("post_exec_k").arg("from-b").query_async(&mut other).await.unwrap();
        e_proceed_tx.send(()).unwrap();
    };
    let (a_res, ()) = tokio::join!(a_update_fut, b_writer);
    let a_token = a_res.unwrap().token;
    let b_snap = redis_edit::snapshot(r, 0, &post_id).await.unwrap();
    assert_ne!(a_token, b_snap.token, "A must receive its own EXEC token, never B's");
    let second_a = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: post_id,
        token: a_token,
        op: RedisWriteOp::StringSet { text: "overwrite-b".into() },
        confirm_nonce: None,
    }).await.unwrap_err();
    assert!(matches!(second_a, RedisEditError::Conflict { .. }), "expected Conflict when A saves again with its pre-B token, got {second_a:?}");
    assert_eq!(redis::cmd("GET").arg("post_exec_k").query_async::<String>(&mut admin).await.unwrap(), "from-b");

    // 13. P2: 1ms PEXPIRE on real Redis either returns NotFound (cross-ms expiry inside MULTI)
    // or a valid token whose key subsequently expires to NotFound.
    let ms1_id = STANDARD.encode("ms1_k");
    let _: () = redis::cmd("SET").arg("ms1_k").arg("ephemeral").query_async(&mut admin).await.unwrap();
    let ms1_snap = redis_edit::snapshot(r, 0, &ms1_id).await.unwrap();
    match redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: ms1_id.clone(),
        token: ms1_snap.token,
        op: RedisWriteOp::TtlSet { ttl_ms: 1 },
        confirm_nonce: None,
    }).await {
        Err(RedisEditError::NotFound { .. }) => {
            assert_eq!(redis::cmd("EXISTS").arg("ms1_k").query_async::<i64>(&mut admin).await.unwrap(), 0);
        }
        Ok(resp) => {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            assert_eq!(redis::cmd("EXISTS").arg("ms1_k").query_async::<i64>(&mut admin).await.unwrap(), 0);
            let after_exp = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
                db: 0,
                key_id: ms1_id,
                token: resp.token,
                op: RedisWriteOp::StringSet { text: "too-late".into() },
                confirm_nonce: None,
            }).await.unwrap_err();
            assert!(matches!(after_exp, RedisEditError::NotFound { .. }), "expected NotFound after 1ms expiry, got {after_exp:?}");
        }
        Err(other_err) => panic!("unexpected error on 1ms PEXPIRE: {other_err:?}"),
    }
}

#[tokio::test]
#[ignore = "requires redis-server in PATH"]
async fn redis_create_b3_real_server() {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use crate::redis_edit::{
        self, NonceStore, RedisCreateKeyRequest, RedisCreateValue, RedisEditError,
        RedisHashEntry, RedisVersion, RedisWriteOpKind, RedisZsetEntry, UpdateHookBarrier,
        UpdateHooks,
    };

    let server = TempRedisServer::start().await;
    let mut admin = server.admin_conn().await;
    let mut other = server.admin_conn().await;

    let (sess, _ver, _) = open_session(&cfg(Kind::Redis, "127.0.0.1", server.port, "", ""), Secrets::default())
        .await
        .unwrap();
    let Conn::Redis(r) = &sess.conn else { panic!("expected Redis session") };
    let nonces = NonceStore::default();
    let sid = "it-b3-dev";

    // 1. All 5 types without TTL (PTTL == -1).
    let str_res = redis_edit::create_key(r, &nonces, sid, RedisCreateKeyRequest {
        db: 0,
        key: "b3:str space".into(),
        key_id: None,
        value: RedisCreateValue::String { text: "hello\r\nworld".into() },
        ttl_ms: None,
        confirm_nonce: None,
    }).await.unwrap();
    assert_eq!(str_res.key_type, "string");
    assert_eq!(str_res.key_id, STANDARD.encode("b3:str space"));
    assert_eq!(redis::cmd("GET").arg("b3:str space").query_async::<String>(&mut admin).await.unwrap(), "hello\r\nworld");
    assert_eq!(redis::cmd("PTTL").arg("b3:str space").query_async::<i64>(&mut admin).await.unwrap(), -1);

    let empty_str_res = redis_edit::create_key(r, &nonces, sid, RedisCreateKeyRequest {
        db: 0,
        key: "b3:empty".into(),
        key_id: None,
        value: RedisCreateValue::String { text: "".into() },
        ttl_ms: None,
        confirm_nonce: None,
    }).await.unwrap();
    assert_eq!(empty_str_res.key_type, "string");
    assert_eq!(redis::cmd("GET").arg("b3:empty").query_async::<String>(&mut admin).await.unwrap(), "");

    let hash_res = redis_edit::create_key(r, &nonces, sid, RedisCreateKeyRequest {
        db: 0,
        key: "b3:hash".into(),
        key_id: None,
        value: RedisCreateValue::Hash {
            entries: vec![
                RedisHashEntry { field: "a".into(), value: "1".into() },
                RedisHashEntry { field: "b".into(), value: "".into() },
            ],
        },
        ttl_ms: None,
        confirm_nonce: None,
    }).await.unwrap();
    assert_eq!(hash_res.key_type, "hash");
    assert_eq!(redis::cmd("HLEN").arg("b3:hash").query_async::<i64>(&mut admin).await.unwrap(), 2);
    assert_eq!(redis::cmd("PTTL").arg("b3:hash").query_async::<i64>(&mut admin).await.unwrap(), -1);

    let set_res = redis_edit::create_key(r, &nonces, sid, RedisCreateKeyRequest {
        db: 0,
        key: "b3:set".into(),
        key_id: None,
        value: RedisCreateValue::Set { members: vec!["x".into(), "".into()] },
        ttl_ms: None,
        confirm_nonce: None,
    }).await.unwrap();
    assert_eq!(set_res.key_type, "set");
    assert_eq!(redis::cmd("SCARD").arg("b3:set").query_async::<i64>(&mut admin).await.unwrap(), 2);
    assert_eq!(redis::cmd("PTTL").arg("b3:set").query_async::<i64>(&mut admin).await.unwrap(), -1);

    let zset_res = redis_edit::create_key(r, &nonces, sid, RedisCreateKeyRequest {
        db: 0,
        key: "b3:zset".into(),
        key_id: None,
        value: RedisCreateValue::Zset {
            entries: vec![
                RedisZsetEntry { member: "m1".into(), score: "-1.5".into() },
                RedisZsetEntry { member: "m2".into(), score: "42.25".into() },
            ],
        },
        ttl_ms: None,
        confirm_nonce: None,
    }).await.unwrap();
    assert_eq!(zset_res.key_type, "zset");
    assert_eq!(redis::cmd("ZCARD").arg("b3:zset").query_async::<i64>(&mut admin).await.unwrap(), 2);
    assert_eq!(redis::cmd("PTTL").arg("b3:zset").query_async::<i64>(&mut admin).await.unwrap(), -1);

    let list_res = redis_edit::create_key(r, &nonces, sid, RedisCreateKeyRequest {
        db: 0,
        key: "b3:list".into(),
        key_id: None,
        value: RedisCreateValue::List { items: vec!["first".into(), "".into(), "first".into()] },
        ttl_ms: None,
        confirm_nonce: None,
    }).await.unwrap();
    assert_eq!(list_res.key_type, "list");
    assert_eq!(redis::cmd("LRANGE").arg("b3:list").arg(0).arg(-1).query_async::<Vec<String>>(&mut admin).await.unwrap(), vec!["first", "", "first"]);
    assert_eq!(redis::cmd("PTTL").arg("b3:list").query_async::<i64>(&mut admin).await.unwrap(), -1);

    // 2. All 5 types WITH atomic initial TTL.
    for (key, value) in [
        ("b3:ttl:str", RedisCreateValue::String { text: "v".into() }),
        ("b3:ttl:hash", RedisCreateValue::Hash { entries: vec![RedisHashEntry { field: "f".into(), value: "v".into() }] }),
        ("b3:ttl:set", RedisCreateValue::Set { members: vec!["m".into()] }),
        ("b3:ttl:zset", RedisCreateValue::Zset { entries: vec![RedisZsetEntry { member: "m".into(), score: "1.0".into() }] }),
        ("b3:ttl:list", RedisCreateValue::List { items: vec!["i".into()] }),
    ] {
        redis_edit::create_key(r, &nonces, sid, RedisCreateKeyRequest {
            db: 0,
            key: key.into(),
            key_id: None,
            value,
            ttl_ms: Some(60_000),
            confirm_nonce: None,
        }).await.unwrap();
        let pttl: i64 = redis::cmd("PTTL").arg(key).query_async(&mut admin).await.unwrap();
        assert!(pttl > 30_000 && pttl <= 60_000, "expected atomic TTL on {key}, got {pttl}");
    }

    // 2b. P2-2: 1ms TTL for both string and hash (natural expiry OR finite PTTL >= 0; never permanent -1).
    for (key, value) in [
        ("b3:ttl1ms:str", RedisCreateValue::String { text: "ephemeral".into() }),
        ("b3:ttl1ms:hash", RedisCreateValue::Hash { entries: vec![RedisHashEntry { field: "f".into(), value: "v".into() }] }),
    ] {
        redis_edit::create_key(r, &nonces, sid, RedisCreateKeyRequest {
            db: 0,
            key: key.into(),
            key_id: None,
            value,
            ttl_ms: Some(1),
            confirm_nonce: None,
        }).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        let exists: i64 = redis::cmd("EXISTS").arg(key).query_async(&mut admin).await.unwrap();
        let pttl: i64 = redis::cmd("PTTL").arg(key).query_async(&mut admin).await.unwrap();
        assert_ne!(pttl, -1, "1ms TTL key {key} must never be permanent");
        assert!(
            exists == 0 || pttl >= 0,
            "expected {key} to expire or keep finite non-negative PTTL, got exists={exists}, pttl={pttl}"
        );
    }

    // 3. NX guard: existing key of same or different type is NEVER overwritten or merged.
    assert!(matches!(
        redis_edit::create_key(r, &nonces, sid, RedisCreateKeyRequest {
            db: 0,
            key: "b3:str space".into(),
            key_id: None,
            value: RedisCreateValue::String { text: "overwrite".into() },
            ttl_ms: None,
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::AlreadyExists { .. })
    ));
    assert_eq!(redis::cmd("GET").arg("b3:str space").query_async::<String>(&mut admin).await.unwrap(), "hello\r\nworld");

    assert!(matches!(
        redis_edit::create_key(r, &nonces, sid, RedisCreateKeyRequest {
            db: 0,
            key: "b3:hash".into(),
            key_id: None,
            value: RedisCreateValue::Hash { entries: vec![RedisHashEntry { field: "c".into(), value: "3".into() }] },
            ttl_ms: None,
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::AlreadyExists { .. })
    ));
    assert_eq!(redis::cmd("HLEN").arg("b3:hash").query_async::<i64>(&mut admin).await.unwrap(), 2);
    assert!(matches!(
        redis_edit::create_key(r, &nonces, sid, RedisCreateKeyRequest {
            db: 0,
            key: "b3:hash".into(),
            key_id: None,
            value: RedisCreateValue::String { text: "clobber".into() },
            ttl_ms: None,
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::AlreadyExists { .. })
    ));
    assert_eq!(redis::cmd("TYPE").arg("b3:hash").query_async::<String>(&mut admin).await.unwrap(), "hash");

    // 4. Active session DB mismatch rejected before any write.
    assert!(matches!(
        redis_edit::create_key(r, &nonces, sid, RedisCreateKeyRequest {
            db: 1,
            key: "b3:wrongdb".into(),
            key_id: None,
            value: RedisCreateValue::String { text: "nope".into() },
            ttl_ms: None,
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::DbMismatch { .. })
    ));
    assert_eq!(redis::cmd("EXISTS").arg("b3:wrongdb").query_async::<i64>(&mut admin).await.unwrap(), 0);

    // 5. P1-2: Concurrent WATCH race while creating a hash -> EXEC Nil -> AlreadyExists with ZERO merge.
    let (w_reached_tx, w_reached_rx) = tokio::sync::oneshot::channel();
    let (w_proceed_tx, w_proceed_rx) = tokio::sync::oneshot::channel();
    let create_fut = redis_edit::create_key_with_hooks(
        r,
        &nonces,
        sid,
        RedisCreateKeyRequest {
            db: 0,
            key: "b3:race_hash".into(),
            key_id: None,
            value: RedisCreateValue::Hash { entries: vec![RedisHashEntry { field: "ours".into(), value: "1".into() }] },
            ttl_ms: Some(60_000),
            confirm_nonce: None,
        },
        UpdateHooks {
            after_cardinality: None,
            after_watch: Some(UpdateHookBarrier { reached: w_reached_tx, proceed: w_proceed_rx }),
            before_expiry_recheck: None,
            before_exec: None,
            after_exec: None,
            version_override: None,
        },
    );
    let race_writer = async {
        w_reached_rx.await.unwrap();
        let _: () = redis::cmd("HSET").arg("b3:race_hash").arg("theirs").arg("2").query_async(&mut other).await.unwrap();
        w_proceed_tx.send(()).unwrap();
    };
    let (race_res, ()) = tokio::join!(create_fut, race_writer);
    assert!(matches!(race_res, Err(RedisEditError::AlreadyExists { .. })), "expected AlreadyExists on EXEC Nil, got {race_res:?}");
    assert_eq!(redis::cmd("HLEN").arg("b3:race_hash").query_async::<i64>(&mut admin).await.unwrap(), 1);
    assert_eq!(redis::cmd("HGET").arg("b3:race_hash").arg("theirs").query_async::<String>(&mut admin).await.unwrap(), "2");
    assert_eq!(redis::cmd("PTTL").arg("b3:race_hash").query_async::<i64>(&mut admin).await.unwrap(), -1);

    // 6. ACL -multi refusal -> zero partial write.
    let snap = redis_edit::snapshot(r, 0, &str_res.key_id).await.unwrap();
    let supports_pexpiretime = redis_edit::parse_redis_version(&snap.server_version)
        .is_some_and(RedisVersion::supports_pexpiretime);
    let mut nomulti_cmd = redis::cmd("ACL");
    for token in [
        "SETUSER", "b3nomulti", "on", ">b3nmpass", "~*",
        "+watch", "+unwatch", "+exists", "+select", "+info", "+ping",
        "+hset", "+pexpire", "-multi",
    ] {
        nomulti_cmd.arg(token);
    }
    if supports_pexpiretime {
        nomulti_cmd.arg("+pexpiretime");
    }
    let _: () = nomulti_cmd.query_async(&mut admin).await.unwrap();
    let (nm_sess, _, _) = open_session(&cfg(Kind::Redis, "127.0.0.1", server.port, "b3nomulti", ""), pw("b3nmpass"))
        .await
        .unwrap();
    let Conn::Redis(nm_r) = &nm_sess.conn else { panic!("expected Redis session") };
    assert!(matches!(
        redis_edit::create_key(nm_r, &nonces, "it-b3-nm", RedisCreateKeyRequest {
            db: 0,
            key: "b3:nomulti_hash".into(),
            key_id: None,
            value: RedisCreateValue::Hash { entries: vec![RedisHashEntry { field: "f".into(), value: "v".into() }] },
            ttl_ms: Some(30_000),
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::AclDenied { .. })
    ));
    assert_eq!(redis::cmd("EXISTS").arg("b3:nomulti_hash").query_async::<i64>(&mut admin).await.unwrap(), 0);

    // 7. ACL NOPERM read-only user.
    let mut ro_acl_cmd = redis::cmd("ACL");
    for token in [
        "SETUSER", "b3ro", "on", ">b3ropass", "~*",
        "+info", "+select", "+watch", "+unwatch", "+exists",
        "+multi", "+exec", "+discard", "+ping", "-@write",
    ] {
        ro_acl_cmd.arg(token);
    }
    let _: () = ro_acl_cmd.query_async(&mut admin).await.unwrap();
    let (ro_sess, _, _) = open_session(&cfg(Kind::Redis, "127.0.0.1", server.port, "b3ro", ""), pw("b3ropass"))
        .await
        .unwrap();
    let Conn::Redis(ro_r) = &ro_sess.conn else { panic!("expected Redis session") };
    assert!(matches!(
        redis_edit::create_key(ro_r, &nonces, "it-b3-ro", RedisCreateKeyRequest {
            db: 0,
            key: "b3:ro_str".into(),
            key_id: None,
            value: RedisCreateValue::String { text: "nope".into() },
            ttl_ms: None,
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::AclDenied { .. })
    ));
    assert_eq!(redis::cmd("EXISTS").arg("b3:ro_str").query_async::<i64>(&mut admin).await.unwrap(), 0);

    // 8. Production confirmation nonce enforcement (invalid ttlMs does not burn valid nonce).
    let mut prod_cfg = cfg(Kind::Redis, "127.0.0.1", server.port, "", "");
    prod_cfg.env = "production".into();
    let (prod_sess, _, _) = open_session(&prod_cfg, Secrets::default()).await.unwrap();
    let Conn::Redis(prod_r) = &prod_sess.conn else { panic!("expected Redis session") };
    let prod_sid = "it-b3-prod";
    let prod_key_id = STANDARD.encode("b3:prod_k");

    assert!(matches!(
        redis_edit::create_key(prod_r, &nonces, prod_sid, RedisCreateKeyRequest {
            db: 0, key: "b3:prod_k".into(), key_id: None, value: RedisCreateValue::String { text: "no".into() },
            ttl_ms: None, confirm_nonce: None,
        }).await,
        Err(RedisEditError::ConfirmationRequired { .. })
    ));
    let wrong_op = redis_edit::write_intent(&nonces, prod_sid, 0, &prod_key_id, RedisWriteOpKind::StringSet).unwrap();
    assert!(matches!(
        redis_edit::create_key(prod_r, &nonces, prod_sid, RedisCreateKeyRequest {
            db: 0, key: "b3:prod_k".into(), key_id: None, value: RedisCreateValue::String { text: "no".into() },
            ttl_ms: None, confirm_nonce: Some(wrong_op.nonce),
        }).await,
        Err(RedisEditError::ConfirmationRequired { .. })
    ));

    let valid = redis_edit::write_intent(&nonces, prod_sid, 0, &prod_key_id, RedisWriteOpKind::CreateKey).unwrap();
    // Invalid ttlMs rejected BEFORE consuming valid nonce.
    assert!(matches!(
        redis_edit::create_key(prod_r, &nonces, prod_sid, RedisCreateKeyRequest {
            db: 0, key: "b3:prod_k".into(), key_id: None, value: RedisCreateValue::String { text: "ok".into() },
            ttl_ms: Some(0), confirm_nonce: Some(valid.nonce.clone()),
        }).await,
        Err(RedisEditError::InvalidInput { .. })
    ));
    // Now valid nonce still succeeds once.
    redis_edit::create_key(prod_r, &nonces, prod_sid, RedisCreateKeyRequest {
        db: 0, key: "b3:prod_k".into(), key_id: None, value: RedisCreateValue::String { text: "ok".into() },
        ttl_ms: Some(30_000), confirm_nonce: Some(valid.nonce.clone()),
    }).await.unwrap();
    assert_eq!(redis::cmd("GET").arg("b3:prod_k").query_async::<String>(&mut admin).await.unwrap(), "ok");
    // Reuse fails.
    assert!(matches!(
        redis_edit::create_key(prod_r, &nonces, prod_sid, RedisCreateKeyRequest {
            db: 0, key: "b3:prod_k".into(), key_id: None, value: RedisCreateValue::String { text: "again".into() },
            ttl_ms: None, confirm_nonce: Some(valid.nonce),
        }).await,
        Err(RedisEditError::ConfirmationRequired { .. })
    ));

    // 9. P1-1: Binary (0xFF) key Recreate in non-prod and prod preserves exact raw bytes (never EF BF BD).
    let bin_nonprod_bytes = vec![0xffu8, 0x01u8];
    let bin_nonprod_id = STANDARD.encode(&bin_nonprod_bytes);
    let bin_nonprod_res = redis_edit::create_key(r, &nonces, sid, RedisCreateKeyRequest {
        db: 0,
        key: String::from_utf8_lossy(&bin_nonprod_bytes).into_owned(),
        key_id: Some(bin_nonprod_id.clone()),
        value: RedisCreateValue::String { text: "raw-nonprod".into() },
        ttl_ms: None,
        confirm_nonce: None,
    }).await.unwrap();
    assert_eq!(bin_nonprod_res.key_id, bin_nonprod_id);
    assert_eq!(redis::cmd("GET").arg(bin_nonprod_bytes.as_slice()).query_async::<String>(&mut admin).await.unwrap(), "raw-nonprod");
    let lossy_nonprod: Vec<u8> = [0xefu8, 0xbf, 0xbd, 0x01].to_vec();
    assert_eq!(redis::cmd("EXISTS").arg(lossy_nonprod.as_slice()).query_async::<i64>(&mut admin).await.unwrap(), 0);

    let bin_prod_bytes = vec![0xffu8];
    let bin_prod_id = STANDARD.encode(&bin_prod_bytes);
    let lossy_prod_id = STANDARD.encode([0xefu8, 0xbf, 0xbd]);
    // Nonce bound to U+FFFD must NOT match raw 0xFF keyId.
    let wrong_bin_nonce = redis_edit::write_intent(&nonces, prod_sid, 0, &lossy_prod_id, RedisWriteOpKind::CreateKey).unwrap();
    assert!(matches!(
        redis_edit::create_key(prod_r, &nonces, prod_sid, RedisCreateKeyRequest {
            db: 0,
            key: "\u{FFFD}".into(),
            key_id: Some(bin_prod_id.clone()),
            value: RedisCreateValue::String { text: "nope".into() },
            ttl_ms: None,
            confirm_nonce: Some(wrong_bin_nonce.nonce),
        }).await,
        Err(RedisEditError::ConfirmationRequired { .. })
    ));
    let valid_bin_nonce = redis_edit::write_intent(&nonces, prod_sid, 0, &bin_prod_id, RedisWriteOpKind::CreateKey).unwrap();
    let bin_prod_res = redis_edit::create_key(prod_r, &nonces, prod_sid, RedisCreateKeyRequest {
        db: 0,
        key: "\u{FFFD}".into(),
        key_id: Some(bin_prod_id.clone()),
        value: RedisCreateValue::String { text: "raw-prod".into() },
        ttl_ms: None,
        confirm_nonce: Some(valid_bin_nonce.nonce),
    }).await.unwrap();
    assert_eq!(bin_prod_res.key_id, bin_prod_id);
    assert_eq!(redis::cmd("GET").arg(bin_prod_bytes.as_slice()).query_async::<String>(&mut admin).await.unwrap(), "raw-prod");
    assert_eq!(redis::cmd("EXISTS").arg([0xefu8, 0xbf, 0xbd].as_slice()).query_async::<i64>(&mut admin).await.unwrap(), 0);
}

#[tokio::test]
#[ignore = "requires redis-server in PATH"]
async fn redis_edit_b4_real_server() {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use crate::redis_edit::{
        self, EditBlockedReason, EditValue, NonceStore, RedisCreateKeyRequest, RedisCreateValue,
        RedisEditError, RedisHashEntry, RedisUpdateRequest, RedisVersion, RedisWriteOp,
        RedisWriteOpKind, RedisZsetEntry, UpdateHookBarrier, UpdateHooks,
        ENTRY_OVERHEAD_BYTES, MAX_CREATE_ITEMS, MAX_EDITABLE_BYTES,
    };

    let server = TempRedisServer::start().await;
    let mut admin = server.admin_conn().await;
    let mut other = server.admin_conn().await;

    let (sess, _ver, _) = open_session(&cfg(Kind::Redis, "127.0.0.1", server.port, "", ""), Secrets::default())
        .await
        .unwrap();
    let Conn::Redis(r) = &sess.conn else { panic!("expected Redis session") };
    let nonces = NonceStore::default();
    let sid = "it-b4-dev";

    // 1. Hash: snapshot sorted by field, complete replacement preserves exact TTL, no-op succeeds.
    let h_id = STANDARD.encode("b4:hash");
    let _: () = redis::cmd("HSET").arg("b4:hash").arg("z").arg("2").arg("a").arg("1").query_async(&mut admin).await.unwrap();
    let _: i64 = redis::cmd("PEXPIRE").arg("b4:hash").arg(60_000).query_async(&mut admin).await.unwrap();
    let hsnap = redis_edit::snapshot(r, 0, &h_id).await.unwrap();
    let supports_pexpiretime = redis_edit::parse_redis_version(&hsnap.server_version)
        .is_some_and(RedisVersion::supports_pexpiretime);
    assert!(hsnap.editable);
    assert_eq!(hsnap.reason, None);
    assert_eq!(
        hsnap.value,
        Some(EditValue::Hash {
            entries: vec![
                RedisHashEntry { field: "a".into(), value: "1".into() },
                RedisHashEntry { field: "z".into(), value: "2".into() },
            ],
        })
    );
    let h_updated = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: h_id.clone(),
        token: hsnap.token,
        op: RedisWriteOp::HashSet {
            entries: vec![
                RedisHashEntry { field: "new1".into(), value: "v1\r\nline2".into() },
                RedisHashEntry { field: "new2".into(), value: "".into() },
            ],
        },
        confirm_nonce: None,
    }).await.unwrap();
    let h_pttl: i64 = redis::cmd("PTTL").arg("b4:hash").query_async(&mut admin).await.unwrap();
    assert!(h_pttl > 30_000 && h_pttl <= 60_000, "hash TTL must be preserved via zero-DEL HSET+HDEL, got {h_pttl}");
    let h_after = redis_edit::snapshot(r, 0, &h_id).await.unwrap();
    assert_eq!(h_updated.token, h_after.token);
    assert_eq!(
        h_after.value,
        Some(EditValue::Hash {
            entries: vec![
                RedisHashEntry { field: "new1".into(), value: "v1\r\nline2".into() },
                RedisHashEntry { field: "new2".into(), value: "".into() },
            ],
        })
    );
    let h_noop = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: h_id.clone(),
        token: h_after.token.clone(),
        op: RedisWriteOp::HashSet {
            entries: vec![
                RedisHashEntry { field: "new2".into(), value: "".into() },
                RedisHashEntry { field: "new1".into(), value: "v1\r\nline2".into() },
            ],
        },
        confirm_nonce: None,
    }).await.unwrap();
    assert_eq!(h_noop.token, h_after.token);

    // 2. Set: snapshot sorted, complete replacement preserves exact TTL.
    let s_id = STANDARD.encode("b4:set");
    let _: i64 = redis::cmd("SADD").arg("b4:set").arg("b").arg("a").query_async(&mut admin).await.unwrap();
    let _: i64 = redis::cmd("PEXPIRE").arg("b4:set").arg(60_000).query_async(&mut admin).await.unwrap();
    let ssnap = redis_edit::snapshot(r, 0, &s_id).await.unwrap();
    assert!(ssnap.editable);
    assert_eq!(ssnap.value, Some(EditValue::Set { members: vec!["a".into(), "b".into()] }));
    let s_updated = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: s_id.clone(),
        token: ssnap.token,
        op: RedisWriteOp::SetAdd { members: vec!["c".into(), "".into()] },
        confirm_nonce: None,
    }).await.unwrap();
    let s_pttl: i64 = redis::cmd("PTTL").arg("b4:set").query_async(&mut admin).await.unwrap();
    assert!(s_pttl > 30_000 && s_pttl <= 60_000, "set TTL must be preserved via zero-DEL SADD+SREM, got {s_pttl}");
    let s_after = redis_edit::snapshot(r, 0, &s_id).await.unwrap();
    assert_eq!(s_updated.token, s_after.token);
    assert_eq!(s_after.value, Some(EditValue::Set { members: vec!["".into(), "c".into()] }));

    // 3. Zset: snapshot in score+member order, complete replacement preserves exact TTL, -0.0 normalized.
    let z_id = STANDARD.encode("b4:zset");
    let _: i64 = redis::cmd("ZADD").arg("b4:zset").arg(2.5).arg("b").arg(-0.0).arg("a").query_async(&mut admin).await.unwrap();
    let _: i64 = redis::cmd("PEXPIRE").arg("b4:zset").arg(60_000).query_async(&mut admin).await.unwrap();
    let zsnap = redis_edit::snapshot(r, 0, &z_id).await.unwrap();
    assert!(zsnap.editable);
    assert_eq!(
        zsnap.value,
        Some(EditValue::Zset {
            entries: vec![
                RedisZsetEntry { member: "a".into(), score: "0".into() },
                RedisZsetEntry { member: "b".into(), score: "2.5".into() },
            ],
        })
    );
    let z_updated = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: z_id.clone(),
        token: zsnap.token,
        op: RedisWriteOp::ZsetAdd {
            entries: vec![
                RedisZsetEntry { member: "d".into(), score: "-3.25".into() },
                RedisZsetEntry { member: "c".into(), score: "9.5".into() },
            ],
        },
        confirm_nonce: None,
    }).await.unwrap();
    let z_pttl: i64 = redis::cmd("PTTL").arg("b4:zset").query_async(&mut admin).await.unwrap();
    assert!(z_pttl > 30_000 && z_pttl <= 60_000, "zset TTL must be preserved via zero-DEL ZADD+ZREM, got {z_pttl}");
    let z_after = redis_edit::snapshot(r, 0, &z_id).await.unwrap();
    assert_eq!(z_updated.token, z_after.token);
    assert_eq!(
        z_after.value,
        Some(EditValue::Zset {
            entries: vec![
                RedisZsetEntry { member: "d".into(), score: "-3.25".into() },
                RedisZsetEntry { member: "c".into(), score: "9.5".into() },
            ],
        })
    );

    // 4. List: exact LRANGE order, complete replacement via RPUSH + LTRIM N -1 preserves exact TTL.
    let l_id = STANDARD.encode("b4:list");
    let _: i64 = redis::cmd("RPUSH").arg("b4:list").arg("first").arg("second").query_async(&mut admin).await.unwrap();
    let _: i64 = redis::cmd("PEXPIRE").arg("b4:list").arg(60_000).query_async(&mut admin).await.unwrap();
    let lsnap = redis_edit::snapshot(r, 0, &l_id).await.unwrap();
    assert!(lsnap.editable);
    assert_eq!(lsnap.value, Some(EditValue::List { items: vec!["first".into(), "second".into()] }));
    let l_updated = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: l_id.clone(),
        token: lsnap.token,
        op: RedisWriteOp::ListSet { items: vec!["gamma".into(), "".into(), "alpha".into()] },
        confirm_nonce: None,
    }).await.unwrap();
    let l_pttl: i64 = redis::cmd("PTTL").arg("b4:list").query_async(&mut admin).await.unwrap();
    assert!(l_pttl > 30_000 && l_pttl <= 60_000, "list TTL must be preserved via RPUSH+LTRIM, got {l_pttl}");
    let l_after = redis_edit::snapshot(r, 0, &l_id).await.unwrap();
    assert_eq!(l_updated.token, l_after.token);
    assert_eq!(l_after.value, Some(EditValue::List { items: vec!["gamma".into(), "".into(), "alpha".into()] }));

    // 5. Concurrent mutation -> Conflict with remote summary; concurrent deletion -> NotFound.
    let _: i64 = redis::cmd("HSET").arg("b4:hash").arg("other").arg("val").query_async(&mut other).await.unwrap();
    let h_conflict = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0,
        key_id: h_id.clone(),
        token: h_after.token,
        op: RedisWriteOp::HashSet { entries: vec![RedisHashEntry { field: "stale".into(), value: "x".into() }] },
        confirm_nonce: None,
    }).await.unwrap_err();
    match h_conflict {
        RedisEditError::Conflict { remote: Some(remote), .. } => {
            assert!(remote.exists);
            assert_eq!(remote.key_type, "hash");
            assert!(remote.ttl_ms > 0);
            assert_eq!(remote.expire_at_ms.is_some(), supports_pexpiretime);
        }
        other_err => panic!("expected Conflict on hash mutation, got {other_err:?}"),
    }
    let _: i64 = redis::cmd("DEL").arg("b4:set").query_async(&mut other).await.unwrap();
    assert!(matches!(
        redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
            db: 0,
            key_id: s_id,
            token: s_after.token,
            op: RedisWriteOp::SetAdd { members: vec!["never".into()] },
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::NotFound { .. })
    ));

    // 6. Mid-WATCH race (EXEC Nil) on list -> Conflict with remote summary.
    let (w_reached_tx, w_reached_rx) = tokio::sync::oneshot::channel();
    let (w_proceed_tx, w_proceed_rx) = tokio::sync::oneshot::channel();
    let l_race_fut = redis_edit::update_with_hooks(
        r,
        &nonces,
        sid,
        RedisUpdateRequest {
            db: 0,
            key_id: l_id.clone(),
            token: l_after.token,
            op: RedisWriteOp::ListSet { items: vec!["mine".into()] },
            confirm_nonce: None,
        },
        UpdateHooks {
            after_cardinality: None,
            after_watch: Some(UpdateHookBarrier { reached: w_reached_tx, proceed: w_proceed_rx }),
            before_expiry_recheck: None,
            before_exec: None,
            after_exec: None,
            version_override: None,
        },
    );
    let l_race_writer = async {
        w_reached_rx.await.unwrap();
        let _: i64 = redis::cmd("RPUSH").arg("b4:list").arg("raced").query_async(&mut other).await.unwrap();
        w_proceed_tx.send(()).unwrap();
    };
    let (l_race_res, ()) = tokio::join!(l_race_fut, l_race_writer);
    match l_race_res.unwrap_err() {
        RedisEditError::Conflict { remote: Some(remote), .. } => {
            assert!(remote.exists);
            assert_eq!(remote.key_type, "list");
        }
        other_err => panic!("expected Conflict on list WATCH race, got {other_err:?}"),
    }

    // 7. ACL -multi refusal -> AclDenied with zero partial write.
    let mut nomulti_cmd = redis::cmd("ACL");
    for token in [
        "SETUSER", "b4nomulti", "on", ">b4nmpass", "~*",
        "+watch", "+unwatch", "+type", "+pttl", "+hlen", "+hscan",
        "+select", "+info", "+ping", "+hset", "+hdel", "-multi",
    ] {
        nomulti_cmd.arg(token);
    }
    if supports_pexpiretime {
        nomulti_cmd.arg("+pexpiretime");
    }
    let _: () = nomulti_cmd.query_async(&mut admin).await.unwrap();
    let (nm_sess, _, _) = open_session(&cfg(Kind::Redis, "127.0.0.1", server.port, "b4nomulti", ""), pw("b4nmpass"))
        .await
        .unwrap();
    let Conn::Redis(nm_r) = &nm_sess.conn else { panic!("expected Redis session") };
    let nm_hsnap = redis_edit::snapshot(nm_r, 0, &h_id).await.unwrap();
    assert!(matches!(
        redis_edit::update(nm_r, &nonces, "it-b4-nm", RedisUpdateRequest {
            db: 0,
            key_id: h_id.clone(),
            token: nm_hsnap.token,
            op: RedisWriteOp::HashSet { entries: vec![RedisHashEntry { field: "escaped".into(), value: "1".into() }] },
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::AclDenied { .. })
    ));
    assert_eq!(redis::cmd("HEXISTS").arg("b4:hash").arg("escaped").query_async::<i64>(&mut admin).await.unwrap(), 0);

    // 8. Production nonce enforcement for collection edits.
    let mut prod_cfg = cfg(Kind::Redis, "127.0.0.1", server.port, "", "");
    prod_cfg.env = "production".into();
    let (prod_sess, _, _) = open_session(&prod_cfg, Secrets::default()).await.unwrap();
    let Conn::Redis(prod_r) = &prod_sess.conn else { panic!("expected Redis session") };
    let prod_sid = "it-b4-prod";
    let phsnap = redis_edit::snapshot(prod_r, 0, &h_id).await.unwrap();
    assert!(matches!(
        redis_edit::update(prod_r, &nonces, prod_sid, RedisUpdateRequest {
            db: 0, key_id: h_id.clone(), token: phsnap.token.clone(),
            op: RedisWriteOp::HashSet { entries: vec![RedisHashEntry { field: "p".into(), value: "1".into() }] },
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::ConfirmationRequired { .. })
    ));
    let wrong_op = redis_edit::write_intent(&nonces, prod_sid, 0, &h_id, RedisWriteOpKind::StringSet).unwrap();
    assert!(matches!(
        redis_edit::update(prod_r, &nonces, prod_sid, RedisUpdateRequest {
            db: 0, key_id: h_id.clone(), token: phsnap.token.clone(),
            op: RedisWriteOp::HashSet { entries: vec![RedisHashEntry { field: "p".into(), value: "1".into() }] },
            confirm_nonce: Some(wrong_op.nonce),
        }).await,
        Err(RedisEditError::ConfirmationRequired { .. })
    ));
    let valid_h = redis_edit::write_intent(&nonces, prod_sid, 0, &h_id, RedisWriteOpKind::HashSet).unwrap();
    let p_updated = redis_edit::update(prod_r, &nonces, prod_sid, RedisUpdateRequest {
        db: 0, key_id: h_id.clone(), token: phsnap.token,
        op: RedisWriteOp::HashSet { entries: vec![RedisHashEntry { field: "p".into(), value: "ok".into() }] },
        confirm_nonce: Some(valid_h.nonce.clone()),
    }).await.unwrap();
    assert!(matches!(
        redis_edit::update(prod_r, &nonces, prod_sid, RedisUpdateRequest {
            db: 0, key_id: h_id, token: p_updated.token,
            op: RedisWriteOp::HashSet { entries: vec![RedisHashEntry { field: "p".into(), value: "reuse".into() }] },
            confirm_nonce: Some(valid_h.nonce),
        }).await,
        Err(RedisEditError::ConfirmationRequired { .. })
    ));
    assert_eq!(redis::cmd("HGET").arg("b4:hash").arg("p").query_async::<String>(&mut admin).await.unwrap(), "ok");

    // 9. Binary collection: editable=false (reason=binary), value edit blocked, TTL edit allowed!
    let bin_h_id = STANDARD.encode("b4:binhash");
    let _: () = redis::cmd("HSET").arg("b4:binhash").arg("f").arg(&[0xffu8, 0xfe][..]).query_async(&mut admin).await.unwrap();
    let bin_hsnap = redis_edit::snapshot(r, 0, &bin_h_id).await.unwrap();
    assert!(!bin_hsnap.editable);
    assert_eq!(bin_hsnap.reason, Some(EditBlockedReason::Binary));
    assert!(bin_hsnap.value.is_none());
    assert!(matches!(
        redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
            db: 0, key_id: bin_h_id.clone(), token: bin_hsnap.token.clone(),
            op: RedisWriteOp::HashSet { entries: vec![RedisHashEntry { field: "f".into(), value: "text".into() }] },
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::Binary { .. })
    ));
    let bin_ttl_resp = redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
        db: 0, key_id: bin_h_id, token: bin_hsnap.token,
        op: RedisWriteOp::TtlSet { ttl_ms: 30_000 },
        confirm_nonce: None,
    }).await.unwrap();
    assert!(bin_ttl_resp.token.starts_with("v1:0:"));

    // 10. Oversized collections (> MAX_CREATE_ITEMS or > 1 MiB budget) reject value & TTL edits.
    let big_set_id = STANDARD.encode("b4:bigset");
    let mut big_sadd = redis::cmd("SADD");
    big_sadd.arg("b4:bigset");
    for i in 0..=MAX_CREATE_ITEMS {
        big_sadd.arg(format!("m{i}"));
    }
    let _: i64 = big_sadd.query_async(&mut admin).await.unwrap();
    let big_set_snap = redis_edit::snapshot(r, 0, &big_set_id).await.unwrap();
    assert!(!big_set_snap.editable);
    assert_eq!(big_set_snap.reason, Some(EditBlockedReason::TooLarge));
    assert!(matches!(
        redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
            db: 0, key_id: big_set_id, token: big_set_snap.token,
            op: RedisWriteOp::TtlSet { ttl_ms: 10_000 },
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::TooLarge { .. })
    ));

    let big_hash_id = STANDARD.encode("b4:bighash");
    let big_val = "x".repeat(MAX_EDITABLE_BYTES - ENTRY_OVERHEAD_BYTES + 1);
    let _: () = redis::cmd("HSET").arg("b4:bighash").arg("f").arg(big_val).query_async(&mut admin).await.unwrap();
    let big_hash_snap = redis_edit::snapshot(r, 0, &big_hash_id).await.unwrap();
    assert!(!big_hash_snap.editable);
    assert_eq!(big_hash_snap.reason, Some(EditBlockedReason::TooLarge));
    assert!(matches!(
        redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
            db: 0, key_id: big_hash_id, token: big_hash_snap.token,
            op: RedisWriteOp::TtlPersist,
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::TooLarge { .. })
    ));

    // 11. B3 P2-1: real ACL -pexpire revoked between queueing PEXPIRE and running EXEC
    // genuinely reaches "Key was created, but setting expiration failed: ...".
    let mut p21_acl = redis::cmd("ACL");
    for token in [
        "SETUSER", "b3p21", "on", ">b3p21pass", "~*",
        "+watch", "+unwatch", "+exists", "+select", "+info", "+ping",
        "+multi", "+exec", "+discard", "+hset", "+pexpire",
    ] {
        p21_acl.arg(token);
    }
    let _: () = p21_acl.query_async(&mut admin).await.unwrap();
    let (p21_sess, _, _) = open_session(&cfg(Kind::Redis, "127.0.0.1", server.port, "b3p21", ""), pw("b3p21pass"))
        .await
        .unwrap();
    let Conn::Redis(p21_r) = &p21_sess.conn else { panic!("expected Redis session") };
    let (be_reached_tx, be_reached_rx) = tokio::sync::oneshot::channel();
    let (be_proceed_tx, be_proceed_rx) = tokio::sync::oneshot::channel();
    let p21_fut = redis_edit::create_key_with_hooks(
        p21_r,
        &nonces,
        "it-b3-p21",
        RedisCreateKeyRequest {
            db: 0,
            key: "b3:p21_hash".into(),
            key_id: None,
            value: RedisCreateValue::Hash {
                entries: vec![RedisHashEntry { field: "f".into(), value: "v".into() }],
            },
            ttl_ms: Some(60_000),
            confirm_nonce: None,
        },
        UpdateHooks {
            after_cardinality: None,
            after_watch: None,
            before_expiry_recheck: None,
            before_exec: Some(UpdateHookBarrier { reached: be_reached_tx, proceed: be_proceed_rx }),
            after_exec: None,
            version_override: None,
        },
    );
    let p21_revoker = async {
        be_reached_rx.await.unwrap();
        let _: () = redis::cmd("ACL")
            .arg("SETUSER")
            .arg("b3p21")
            .arg("-pexpire")
            .query_async(&mut admin)
            .await
            .unwrap();
        be_proceed_tx.send(()).unwrap();
    };
    let (p21_res, ()) = tokio::join!(p21_fut, p21_revoker);
    let p21_err = p21_res.unwrap_err();
    match p21_err {
        RedisEditError::Other { message } => {
            assert!(
                message.starts_with("Key was created, but setting expiration failed:"),
                "expected partial-success expiration failure, got: {message}"
            );
            assert!(
                message.to_ascii_lowercase().contains("noperm"),
                "expected NOPERM detail in: {message}"
            );
        }
        other_err => panic!("expected Other with expiration failure, got {other_err:?}"),
    }
    assert_eq!(redis::cmd("HGET").arg("b3:p21_hash").arg("f").query_async::<String>(&mut admin).await.unwrap(), "v");
    assert_eq!(redis::cmd("PTTL").arg("b3:p21_hash").query_async::<i64>(&mut admin).await.unwrap(), -1);

    // 12. P1-1 case 1: real Redis 8.12.2 (>= 7.0) aborts EXEC when WATCHed key expires before EXEC
    // (redis/redis#9194) -> NotFound, key stays deleted (NOT resurrected as permanent {b}).
    let exp_id = STANDARD.encode("b4:exp_watch");
    let _: i64 = redis::cmd("SADD").arg("b4:exp_watch").arg("a").query_async(&mut admin).await.unwrap();
    let _: i64 = redis::cmd("PEXPIRE").arg("b4:exp_watch").arg(120).query_async(&mut admin).await.unwrap();
    let exp_snap = redis_edit::snapshot(r, 0, &exp_id).await.unwrap();
    let (ex_reached_tx, ex_reached_rx) = tokio::sync::oneshot::channel();
    let (ex_proceed_tx, ex_proceed_rx) = tokio::sync::oneshot::channel();
    let exp_fut = redis_edit::update_with_hooks(
        r,
        &nonces,
        sid,
        RedisUpdateRequest {
            db: 0,
            key_id: exp_id,
            token: exp_snap.token,
            op: RedisWriteOp::SetAdd { members: vec!["b".into()] },
            confirm_nonce: None,
        },
        UpdateHooks {
            after_cardinality: None,
            after_watch: None,
            before_expiry_recheck: None,
            before_exec: Some(UpdateHookBarrier { reached: ex_reached_tx, proceed: ex_proceed_rx }),
            after_exec: None,
            version_override: None,
        },
    );
    let exp_waiter = async {
        ex_reached_rx.await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(240)).await;
        ex_proceed_tx.send(()).unwrap();
    };
    let (exp_res, ()) = tokio::join!(exp_fut, exp_waiter);
    assert!(matches!(exp_res, Err(RedisEditError::NotFound { .. })), "expected NotFound on expired WATCH key, got {exp_res:?}");
    assert_eq!(redis::cmd("EXISTS").arg("b4:exp_watch").query_async::<i64>(&mut admin).await.unwrap(), 0);

    // 13. P1-1 case 2: simulated Redis 6.0.9 (lacks isWatchedKeyExpired) refuses collection edit
    // when TTL < 2000ms, while allowing permanent (-1) and long-TTL (60_000ms) edits.
    let sim_609 = crate::redis_edit::CachedRedisVersion {
        raw: "6.0.9".into(),
        parsed: Some(RedisVersion { major: 6, minor: 0, patch: 9 }),
    };
    let s609_short_id = STANDARD.encode("b4:s609_short");
    let _: i64 = redis::cmd("SADD").arg("b4:s609_short").arg("a").query_async(&mut admin).await.unwrap();
    let _: i64 = redis::cmd("PEXPIRE").arg("b4:s609_short").arg(400).query_async(&mut admin).await.unwrap();
    let s609_short_snap = redis_edit::snapshot_with_hooks(
        r,
        0,
        &s609_short_id,
        UpdateHooks { version_override: Some(sim_609.clone()), ..Default::default() },
    )
    .await
    .unwrap();
    let s609_err = redis_edit::update_with_hooks(
        r,
        &nonces,
        sid,
        RedisUpdateRequest {
            db: 0,
            key_id: s609_short_id,
            token: s609_short_snap.token,
            op: RedisWriteOp::SetAdd { members: vec!["resurrected".into()] },
            confirm_nonce: None,
        },
        UpdateHooks { version_override: Some(sim_609.clone()), ..Default::default() },
    )
    .await
    .unwrap_err();
    match s609_err {
        RedisEditError::InvalidInput { message } => assert!(
            message.contains("Key is about to expire"),
            "unexpected 6.0.9 expiry guard message: {message}"
        ),
        other_err => panic!("expected InvalidInput expiry guard, got {other_err:?}"),
    }
    assert_eq!(redis::cmd("SISMEMBER").arg("b4:s609_short").arg("a").query_async::<i64>(&mut admin).await.unwrap(), 1);
    tokio::time::sleep(std::time::Duration::from_millis(550)).await;
    assert_eq!(redis::cmd("EXISTS").arg("b4:s609_short").query_async::<i64>(&mut admin).await.unwrap(), 0);

    // Permanent & long-TTL (60s) edits still succeed on simulated 6.0.9.
    let s609_perm_id = STANDARD.encode("b4:s609_perm");
    let _: i64 = redis::cmd("SADD").arg("b4:s609_perm").arg("p1").query_async(&mut admin).await.unwrap();
    let s609_perm_snap = redis_edit::snapshot_with_hooks(
        r,
        0,
        &s609_perm_id,
        UpdateHooks { version_override: Some(sim_609.clone()), ..Default::default() },
    )
    .await
    .unwrap();
    redis_edit::update_with_hooks(
        r,
        &nonces,
        sid,
        RedisUpdateRequest {
            db: 0,
            key_id: s609_perm_id,
            token: s609_perm_snap.token,
            op: RedisWriteOp::SetAdd { members: vec!["p2".into()] },
            confirm_nonce: None,
        },
        UpdateHooks { version_override: Some(sim_609.clone()), ..Default::default() },
    )
    .await
    .unwrap();
    assert_eq!(redis::cmd("PTTL").arg("b4:s609_perm").query_async::<i64>(&mut admin).await.unwrap(), -1);

    let s609_long_id = STANDARD.encode("b4:s609_long");
    let _: i64 = redis::cmd("SADD").arg("b4:s609_long").arg("l1").query_async(&mut admin).await.unwrap();
    let _: i64 = redis::cmd("PEXPIRE").arg("b4:s609_long").arg(60_000).query_async(&mut admin).await.unwrap();
    let s609_long_snap = redis_edit::snapshot_with_hooks(
        r,
        0,
        &s609_long_id,
        UpdateHooks { version_override: Some(sim_609.clone()), ..Default::default() },
    )
    .await
    .unwrap();
    redis_edit::update_with_hooks(
        r,
        &nonces,
        sid,
        RedisUpdateRequest {
            db: 0,
            key_id: s609_long_id,
            token: s609_long_snap.token,
            op: RedisWriteOp::SetAdd { members: vec!["l2".into()] },
            confirm_nonce: None,
        },
        UpdateHooks { version_override: Some(sim_609), ..Default::default() },
    )
    .await
    .unwrap();
    let s609_long_pttl: i64 = redis::cmd("PTTL").arg("b4:s609_long").query_async(&mut admin).await.unwrap();
    assert!(s609_long_pttl > 30_000 && s609_long_pttl <= 60_000, "unexpected 6.0.9 long TTL: {s609_long_pttl}");

    // 14. P1-2: exact decimal-string ZSet score survives serde_json IPC round-trip and untouched
    // member `keep` keeps bit-for-bit "1.0000000000000007" (NOT "1.0000000000000009").
    let zx_id = STANDARD.encode("b4:zexact");
    let _: i64 = redis::cmd("ZADD")
        .arg("b4:zexact")
        .arg("1.0000000000000007")
        .arg("keep")
        .arg("2")
        .arg("other")
        .query_async(&mut admin)
        .await
        .unwrap();
    let zx_snap_raw = redis_edit::snapshot(r, 0, &zx_id).await.unwrap();
    let zx_snap_json = serde_json::to_string(&zx_snap_raw).unwrap();
    let zx_snap: crate::redis_edit::EditSnapshot = serde_json::from_str(&zx_snap_json).unwrap();
    assert_eq!(
        zx_snap.value,
        Some(EditValue::Zset {
            entries: vec![
                RedisZsetEntry { member: "keep".into(), score: "1.0000000000000007".into() },
                RedisZsetEntry { member: "other".into(), score: "2".into() },
            ],
        })
    );
    let zx_req = RedisUpdateRequest {
        db: 0,
        key_id: zx_id,
        token: zx_snap.token,
        op: RedisWriteOp::ZsetAdd {
            entries: vec![
                RedisZsetEntry { member: "keep".into(), score: "1.0000000000000007".into() },
                RedisZsetEntry { member: "other".into(), score: "3.5".into() },
            ],
        },
        confirm_nonce: None,
    };
    let zx_req_rt: RedisUpdateRequest = serde_json::from_str(&serde_json::to_string(&zx_req).unwrap()).unwrap();
    redis_edit::update(r, &nonces, sid, zx_req_rt).await.unwrap();
    let keep_score_raw: Vec<u8> = redis::cmd("ZSCORE")
        .arg("b4:zexact")
        .arg("keep")
        .query_async(&mut admin)
        .await
        .unwrap();
    assert_eq!(
        keep_score_raw,
        b"1.0000000000000007",
        "untouched ZSet score rounded: got {}",
        String::from_utf8_lossy(&keep_score_raw)
    );

    // 15. P1-3 case 1: concurrent growth ("扩容") past 1 MiB after initial cardinality check aborts early.
    let grow_id = STANDARD.encode("b4:grow_list");
    let _: i64 = redis::cmd("RPUSH").arg("b4:grow_list").arg("a").arg("b").query_async(&mut admin).await.unwrap();
    let (gr_reached_tx, gr_reached_rx) = tokio::sync::oneshot::channel();
    let (gr_proceed_tx, gr_proceed_rx) = tokio::sync::oneshot::channel();
    let grow_snap_fut = redis_edit::snapshot_with_hooks(
        r,
        0,
        &grow_id,
        UpdateHooks {
            after_cardinality: Some(UpdateHookBarrier { reached: gr_reached_tx, proceed: gr_proceed_rx }),
            ..Default::default()
        },
    );
    let grower = async {
        gr_reached_rx.await.unwrap();
        let big_elem = vec![b'g'; 1_100_000];
        let _: i64 = redis::cmd("RPUSH").arg("b4:grow_list").arg(big_elem.as_slice()).query_async(&mut other).await.unwrap();
        gr_proceed_tx.send(()).unwrap();
    };
    let (grow_snap_res, ()) = tokio::join!(grow_snap_fut, grower);
    let grow_snap = grow_snap_res.unwrap();
    assert!(!grow_snap.editable);
    assert_eq!(grow_snap.reason, Some(EditBlockedReason::TooLarge));
    assert!(grow_snap.value.is_none());

    // 16. P1-3 case 2: single oversized element ("巨型单项") with tiny cardinality returns too_large
    // for both snapshot AND TTL update.
    let giant_blob = vec![b'x'; 1_100_000];
    let giant_h_id = STANDARD.encode("b4:giant_hash");
    let _: () = redis::cmd("HSET").arg("b4:giant_hash").arg("f").arg(giant_blob.as_slice()).query_async(&mut admin).await.unwrap();
    let giant_h_snap = redis_edit::snapshot(r, 0, &giant_h_id).await.unwrap();
    assert!(!giant_h_snap.editable);
    assert_eq!(giant_h_snap.reason, Some(EditBlockedReason::TooLarge));
    assert!(giant_h_snap.value.is_none());
    assert!(matches!(
        redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
            db: 0, key_id: giant_h_id.clone(), token: giant_h_snap.token,
            op: RedisWriteOp::TtlSet { ttl_ms: 10_000 },
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::TooLarge { .. })
    ));

    let giant_l_id = STANDARD.encode("b4:giant_list");
    let _: i64 = redis::cmd("RPUSH").arg("b4:giant_list").arg("tiny").arg(giant_blob.as_slice()).query_async(&mut admin).await.unwrap();
    let giant_l_snap = redis_edit::snapshot(r, 0, &giant_l_id).await.unwrap();
    assert!(!giant_l_snap.editable);
    assert_eq!(giant_l_snap.reason, Some(EditBlockedReason::TooLarge));
    assert!(matches!(
        redis_edit::update(r, &nonces, sid, RedisUpdateRequest {
            db: 0, key_id: giant_l_id, token: giant_l_snap.token,
            op: RedisWriteOp::TtlPersist,
            confirm_nonce: None,
        }).await,
        Err(RedisEditError::TooLarge { .. })
    ));

    // 17. P2-3: deferred nonce consumption — conflict, too_large, and binary NEVER burn the nonce.
    let retry_h_id = STANDARD.encode("b4:nonce_retry");
    let _: () = redis::cmd("HSET").arg("b4:nonce_retry").arg("k").arg("v1").query_async(&mut admin).await.unwrap();
    let r_snap1 = redis_edit::snapshot(prod_r, 0, &retry_h_id).await.unwrap();
    let r_nonce = redis_edit::write_intent(&nonces, prod_sid, 0, &retry_h_id, RedisWriteOpKind::HashSet).unwrap();
    let _: () = redis::cmd("HSET").arg("b4:nonce_retry").arg("k").arg("v2").query_async(&mut other).await.unwrap();
    assert!(matches!(
        redis_edit::update(prod_r, &nonces, prod_sid, RedisUpdateRequest {
            db: 0, key_id: retry_h_id.clone(), token: r_snap1.token,
            op: RedisWriteOp::HashSet { entries: vec![RedisHashEntry { field: "k".into(), value: "v3".into() }] },
            confirm_nonce: Some(r_nonce.nonce.clone()),
        }).await,
        Err(RedisEditError::Conflict { .. })
    ));
    // Same nonce must still be valid on retry with fresh snapshot!
    let r_snap2 = redis_edit::snapshot(prod_r, 0, &retry_h_id).await.unwrap();
    redis_edit::update(prod_r, &nonces, prod_sid, RedisUpdateRequest {
        db: 0, key_id: retry_h_id, token: r_snap2.token,
        op: RedisWriteOp::HashSet { entries: vec![RedisHashEntry { field: "k".into(), value: "v3".into() }] },
        confirm_nonce: Some(r_nonce.nonce),
    }).await.unwrap();
    assert_eq!(redis::cmd("HGET").arg("b4:nonce_retry").arg("k").query_async::<String>(&mut admin).await.unwrap(), "v3");

    // too_large refusal leaves nonce unconsumed.
    let tl_nonce = redis_edit::write_intent(&nonces, prod_sid, 0, &giant_h_id, RedisWriteOpKind::TtlSet).unwrap();
    let prod_giant_snap = redis_edit::snapshot(prod_r, 0, &giant_h_id).await.unwrap();
    assert!(matches!(
        redis_edit::update(prod_r, &nonces, prod_sid, RedisUpdateRequest {
            db: 0, key_id: giant_h_id.clone(), token: prod_giant_snap.token,
            op: RedisWriteOp::TtlSet { ttl_ms: 10_000 },
            confirm_nonce: Some(tl_nonce.nonce.clone()),
        }).await,
        Err(RedisEditError::TooLarge { .. })
    ));
    nonces.peek(Some(&tl_nonce.nonce), prod_sid, 0, &giant_h_id, RedisWriteOpKind::TtlSet).unwrap();

    // binary refusal leaves nonce unconsumed.
    let bin_h_id2 = STANDARD.encode("b4:binhash");
    let bin_nonce = redis_edit::write_intent(&nonces, prod_sid, 0, &bin_h_id2, RedisWriteOpKind::HashSet).unwrap();
    let prod_bin_snap = redis_edit::snapshot(prod_r, 0, &bin_h_id2).await.unwrap();
    assert!(matches!(
        redis_edit::update(prod_r, &nonces, prod_sid, RedisUpdateRequest {
            db: 0, key_id: bin_h_id2.clone(), token: prod_bin_snap.token,
            op: RedisWriteOp::HashSet { entries: vec![RedisHashEntry { field: "f".into(), value: "text".into() }] },
            confirm_nonce: Some(bin_nonce.nonce.clone()),
        }).await,
        Err(RedisEditError::Binary { .. })
    ));
    nonces.peek(Some(&bin_nonce.nonce), prod_sid, 0, &bin_h_id2, RedisWriteOpKind::HashSet).unwrap();

    // 18. Round 3 P1-1: fresh PTTL re-check strictly AFTER collection scan under WATCH and
    // BEFORE nonce consumption on simulated Redis 6.0.9.
    let sim_609_r3 = crate::redis_edit::CachedRedisVersion {
        raw: "6.0.9".into(),
        parsed: Some(RedisVersion { major: 6, minor: 0, patch: 9 }),
    };
    // 18a. Starts > 2000ms (2500ms), drops into 0..1999ms during post-scan hook -> refused & nonce intact.
    let decay_id = STANDARD.encode("b4:s609_decay");
    let _: i64 = redis::cmd("SADD").arg("b4:s609_decay").arg("a").query_async(&mut admin).await.unwrap();
    let _: i64 = redis::cmd("PEXPIRE").arg("b4:s609_decay").arg(2500).query_async(&mut admin).await.unwrap();
    let decay_snap = redis_edit::snapshot_with_hooks(
        prod_r,
        0,
        &decay_id,
        UpdateHooks { version_override: Some(sim_609_r3.clone()), ..Default::default() },
    )
    .await
    .unwrap();
    let decay_nonce = redis_edit::write_intent(&nonces, prod_sid, 0, &decay_id, RedisWriteOpKind::SetAdd).unwrap();
    let (dc_reached_tx, dc_reached_rx) = tokio::sync::oneshot::channel();
    let (dc_proceed_tx, dc_proceed_rx) = tokio::sync::oneshot::channel();
    let decay_fut = redis_edit::update_with_hooks(
        prod_r,
        &nonces,
        prod_sid,
        RedisUpdateRequest {
            db: 0,
            key_id: decay_id.clone(),
            token: decay_snap.token,
            op: RedisWriteOp::SetAdd { members: vec!["resurrected".into()] },
            confirm_nonce: Some(decay_nonce.nonce.clone()),
        },
        UpdateHooks {
            before_expiry_recheck: Some(UpdateHookBarrier { reached: dc_reached_tx, proceed: dc_proceed_rx }),
            version_override: Some(sim_609_r3.clone()),
            ..Default::default()
        },
    );
    let decay_waiter = async {
        dc_reached_rx.await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
        dc_proceed_tx.send(()).unwrap();
    };
    let (decay_res, ()) = tokio::join!(decay_fut, decay_waiter);
    match decay_res.unwrap_err() {
        RedisEditError::InvalidInput { message } => assert!(
            message.contains("Key is about to expire"),
            "unexpected post-scan expiry guard message: {message}"
        ),
        other_err => panic!("expected InvalidInput post-scan expiry guard, got {other_err:?}"),
    }
    nonces.peek(Some(&decay_nonce.nonce), prod_sid, 0, &decay_id, RedisWriteOpKind::SetAdd).unwrap();
    assert_eq!(redis::cmd("SISMEMBER").arg("b4:s609_decay").arg("a").query_async::<i64>(&mut admin).await.unwrap(), 1);
    assert_eq!(redis::cmd("SISMEMBER").arg("b4:s609_decay").arg("resurrected").query_async::<i64>(&mut admin).await.unwrap(), 0);
    tokio::time::sleep(std::time::Duration::from_millis(1900)).await;
    assert_eq!(redis::cmd("EXISTS").arg("b4:s609_decay").query_async::<i64>(&mut admin).await.unwrap(), 0);

    // 18b. Starts > 2000ms (2300ms), expires (-2) before post-scan re-check -> NotFound & nonce intact.
    let gone_id = STANDARD.encode("b4:s609_gone");
    let _: i64 = redis::cmd("SADD").arg("b4:s609_gone").arg("a").query_async(&mut admin).await.unwrap();
    let _: i64 = redis::cmd("PEXPIRE").arg("b4:s609_gone").arg(2300).query_async(&mut admin).await.unwrap();
    let gone_snap = redis_edit::snapshot_with_hooks(
        prod_r,
        0,
        &gone_id,
        UpdateHooks { version_override: Some(sim_609_r3.clone()), ..Default::default() },
    )
    .await
    .unwrap();
    let gone_nonce = redis_edit::write_intent(&nonces, prod_sid, 0, &gone_id, RedisWriteOpKind::SetAdd).unwrap();
    let (gn_reached_tx, gn_reached_rx) = tokio::sync::oneshot::channel();
    let (gn_proceed_tx, gn_proceed_rx) = tokio::sync::oneshot::channel();
    let gone_fut = redis_edit::update_with_hooks(
        prod_r,
        &nonces,
        prod_sid,
        RedisUpdateRequest {
            db: 0,
            key_id: gone_id.clone(),
            token: gone_snap.token,
            op: RedisWriteOp::SetAdd { members: vec!["resurrected".into()] },
            confirm_nonce: Some(gone_nonce.nonce.clone()),
        },
        UpdateHooks {
            before_expiry_recheck: Some(UpdateHookBarrier { reached: gn_reached_tx, proceed: gn_proceed_rx }),
            version_override: Some(sim_609_r3),
            ..Default::default()
        },
    );
    let gone_waiter = async {
        gn_reached_rx.await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
        gn_proceed_tx.send(()).unwrap();
    };
    let (gone_res, ()) = tokio::join!(gone_fut, gone_waiter);
    assert!(matches!(gone_res, Err(RedisEditError::NotFound { .. })), "expected NotFound on expired post-scan PTTL, got {gone_res:?}");
    assert_eq!(redis::cmd("EXISTS").arg("b4:s609_gone").query_async::<i64>(&mut admin).await.unwrap(), 0);
    nonces.peek(Some(&gone_nonce.nonce), prod_sid, 0, &gone_id, RedisWriteOpKind::SetAdd).unwrap();

    // 19. Round 3 P1-2: > MAX_CREATE_ITEMS fails immediately at O(1) SCARD before MEMORY USAGE or scan.
    let mut bigcard_cmd = redis::cmd("ACL");
    for token in [
        "SETUSER", "b4bigcard", "on", ">b4bcpass", "~*",
        "+select", "+info", "+ping", "+type", "+pttl", "+scard", "-memory", "-sscan",
    ] {
        bigcard_cmd.arg(token);
    }
    if supports_pexpiretime {
        bigcard_cmd.arg("+pexpiretime");
    }
    let _: () = bigcard_cmd.query_async(&mut admin).await.unwrap();
    let (bc_sess, _, _) = open_session(&cfg(Kind::Redis, "127.0.0.1", server.port, "b4bigcard", ""), pw("b4bcpass"))
        .await
        .unwrap();
    let Conn::Redis(bc_r) = &bc_sess.conn else { panic!("expected Redis session") };
    let bc_set_id = STANDARD.encode("b4:bigset");
    let (bc_reached_tx, mut bc_reached_rx) = tokio::sync::oneshot::channel();
    let (_bc_proceed_tx, bc_proceed_rx) = tokio::sync::oneshot::channel();
    let bc_snap = redis_edit::snapshot_with_hooks(
        bc_r,
        0,
        &bc_set_id,
        UpdateHooks {
            after_cardinality: Some(UpdateHookBarrier { reached: bc_reached_tx, proceed: bc_proceed_rx }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!bc_snap.editable);
    assert_eq!(bc_snap.reason, Some(EditBlockedReason::TooLarge));
    assert!(
        matches!(bc_reached_rx.try_recv(), Err(tokio::sync::oneshot::error::TryRecvError::Closed)),
        "after_cardinality must not fire when O(1) SCARD exceeds MAX_CREATE_ITEMS"
    );
}

#[tokio::test]
#[ignore = "requires redis-server in PATH or DBDOCK_TEST_REDIS_ADDR"]
async fn redis_edit_skewed_list_real_server() {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use crate::redis_edit::{
        self, EditValue, NonceStore, RedisUpdateRequest, RedisWriteOp,
    };

    let (host, port, _owned_server) = match std::env::var("DBDOCK_TEST_REDIS_ADDR") {
        Ok(addr) if !addr.trim().is_empty() => {
            let trimmed = addr.trim();
            let (h, p) = trimmed
                .rsplit_once(':')
                .expect("DBDOCK_TEST_REDIS_ADDR must be host:port");
            let h = h.trim_start_matches('[').trim_end_matches(']').to_string();
            let p: u16 = p.parse().expect("valid port in DBDOCK_TEST_REDIS_ADDR");
            (h, p, None)
        }
        _ => {
            let server = TempRedisServer::start_with_args(&["--list-max-listpack-size", "1"]).await;
            let p = server.port;
            ("127.0.0.1".to_string(), p, Some(server))
        }
    };

    let client = redis::Client::open(format!("redis://{host}:{port}/")).expect("redis client");
    let mut admin = client
        .get_multiplexed_async_connection()
        .await
        .expect("admin connection");

    let (sess, _ver, _) = open_session(&cfg(Kind::Redis, &host, port, "", ""), Secrets::default())
        .await
        .unwrap();
    let Conn::Redis(r) = &sess.conn else { panic!("expected Redis session") };

    let key = format!("it:skewed:{}", uuid::Uuid::new_v4().simple());
    let key_id = STANDARD.encode(&key);

    // 5 x 48,000 'x' + 895 x 'b' => 900 items, logical budgeted size 255,295 B.
    let big = "x".repeat(48_000);
    let mut push_cmd = redis::cmd("RPUSH");
    push_cmd.arg(&key);
    for _ in 0..5 {
        push_cmd.arg(&big);
    }
    for _ in 0..895 {
        push_cmd.arg("b");
    }
    let pushed: i64 = push_cmd.query_async(&mut admin).await.unwrap();
    assert_eq!(pushed, 900);
    let _: i64 = redis::cmd("PEXPIRE").arg(&key).arg(120_000).query_async(&mut admin).await.unwrap();

    let mem_default: Option<i64> = redis::cmd("MEMORY")
        .arg("USAGE")
        .arg(&key)
        .query_async(&mut admin)
        .await
        .unwrap();
    let mem_exact: Option<i64> = redis::cmd("MEMORY")
        .arg("USAGE")
        .arg(&key)
        .arg("SAMPLES")
        .arg(0)
        .query_async(&mut admin)
        .await
        .unwrap();
    println!(
        "redis_edit_skewed_list_real_server addr={host}:{port} key={key} memory_usage_default={mem_default:?} memory_usage_samples0={mem_exact:?}"
    );

    let expire_at_before: i64 = redis::cmd("PEXPIRETIME")
        .arg(&key)
        .query_async(&mut admin)
        .await
        .unwrap();
    assert!(expire_at_before > 0, "expected positive PEXPIRETIME before edit, got {expire_at_before}");

    let nonces = NonceStore::default();
    let snap = redis_edit::snapshot(r, 0, &key_id).await.unwrap();
    assert!(snap.editable, "skewed list must remain editable regardless of MEMORY USAGE sample; got reason={:?}", snap.reason);
    assert_eq!(snap.reason, None);
    let Some(EditValue::List { mut items }) = snap.value else {
        panic!("expected EditValue::List");
    };
    assert_eq!(items.len(), 900);

    items[899] = "c".to_string();
    let updated = redis_edit::update(
        r,
        &nonces,
        "it-skewed-dev",
        RedisUpdateRequest {
            db: 0,
            key_id: key_id.clone(),
            token: snap.token,
            op: RedisWriteOp::ListSet { items },
            confirm_nonce: None,
        },
    )
    .await
    .unwrap();

    let expire_at_after: i64 = redis::cmd("PEXPIRETIME")
        .arg(&key)
        .query_async(&mut admin)
        .await
        .unwrap();
    assert_eq!(expire_at_after, expire_at_before, "PEXPIRETIME must be unchanged after list edit");

    let snap_after = redis_edit::snapshot(r, 0, &key_id).await.unwrap();
    assert_eq!(updated.token, snap_after.token);
    let last_item: String = redis::cmd("LINDEX").arg(&key).arg(-1).query_async(&mut admin).await.unwrap();
    assert_eq!(last_item, "c");

    let _: i64 = redis::cmd("DEL").arg(&key).query_async(&mut admin).await.unwrap();
}

// Native verification items (docs/ui-upgrade/regression-1.5.0.md §8). Each test is
// started only by `scripts/native/cli.mjs run` after an owner grant for that item.

const NATIVE_SESSION_FILE: &str = ".dbdock-native-session";
const NATIVE_SSH_TARGET: &str = "native-redis";

/// An active harness run, bound to one item, one test and the named loopback ports it started.
pub(crate) struct NativeRun {
    pub(crate) dir: std::path::PathBuf,
    item: String,
    key: String,
    test: String,
    ports: BTreeMap<String, u16>,
}

impl NativeRun {
    /// The port the harness recorded for this run under `name` (pg, mysql, redis, sshd).
    pub(crate) fn port(&self, name: &str) -> u16 {
        *self.ports.get(name).unwrap_or_else(|| panic!("{name} is not an endpoint of this run"))
    }

    /// Built from fixed fields only: scheme, loopback host, the run's named port and database.
    pub(crate) fn sql_url(&self, scheme: &str, user: &str, password_var: &str) -> String {
        let (name, db) = match scheme {
            "postgres" => ("pg", "postgres"),
            "mysql" => ("mysql", "dbdock_test"),
            _ => panic!("unsupported scheme {scheme}"),
        };
        let mut url = url::Url::parse(&format!("{scheme}://127.0.0.1:{}/{db}", self.port(name))).unwrap();
        url.set_username(user).unwrap();
        url.set_password(Some(&native_env(password_var))).unwrap();
        url.into()
    }

    /// `<run>/<rel>`, which must exist and resolve to itself: no symbolic link or `..` on the way.
    pub(crate) fn exact(&self, rel: &str) -> std::path::PathBuf {
        let expected = self.dir.join(rel);
        let meta = std::fs::symlink_metadata(&expected).unwrap_or_else(|_| panic!("<run>/{rel} is missing"));
        assert!(!meta.file_type().is_symlink(), "<run>/{rel} is a symbolic link");
        assert_eq!(expected.canonicalize().ok().as_deref(), Some(expected.as_path()), "<run>/{rel} leaves the run directory");
        expected
    }

    /// The path in `var` must name exactly `<run>/<rel>`.
    pub(crate) fn path(&self, var: &str, rel: &str) -> std::path::PathBuf {
        let expected = self.exact(rel);
        let given = std::path::PathBuf::from(native_env(var));
        let meta = std::fs::symlink_metadata(&given).unwrap_or_else(|_| panic!("{var} does not exist"));
        assert!(!meta.file_type().is_symlink(), "{var} is a symbolic link");
        assert_eq!(given.canonicalize().ok().as_deref(), Some(expected.as_path()), "{var} must be <run>/{rel}");
        expected
    }

    /// Re-reads the session before a side effect: the step or the grant may have ended meanwhile.
    pub(crate) fn ensure_active(&self) {
        native_session(&self.dir, &self.item, &self.key, &self.test);
    }
}

fn native_session(dir: &std::path::Path, item: &str, key: &str, test: &str) -> BTreeMap<String, u16> {
    let file = dir.join(NATIVE_SESSION_FILE);
    let meta = std::fs::symlink_metadata(&file).unwrap_or_else(|_| panic!("{item} has no active session in this run directory"));
    assert!(meta.file_type().is_file(), "{item} session file is not a regular file");
    let text = std::fs::read_to_string(&file).unwrap_or_default();
    let field = |name: &str| text.lines().find_map(|l| l.strip_prefix(name)?.strip_prefix('=')).unwrap_or("").to_string();
    assert!(field("item") == item && field("key") == key, "{item} has no active session in this run directory");
    assert_eq!(field("test"), test, "{item} session is not running {test}");
    let bound = std::path::PathBuf::from(field("dir")).canonicalize().ok();
    assert_eq!(bound.as_deref(), Some(dir), "{item} session belongs to another run directory");
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
    assert!(field("expires").parse::<u128>().is_ok_and(|expires| now < expires), "{item} session expired");
    text.lines()
        .filter_map(|l| {
            let (name, port) = l.strip_prefix("port.")?.split_once('=')?;
            Some((name.to_string(), port.parse::<u16>().ok().filter(|p| *p != 0)?))
        })
        .collect()
}

/// Panics unless the harness is running exactly `test` of `item` right now. The harness
/// writes the session per step with a short deadline and deletes it when the run ends.
pub(crate) fn native_gate(item: &str, test: &str) -> NativeRun {
    for ci in ["CI", "GITHUB_ACTIONS", "BUILDKITE", "GITLAB_CI", "TF_BUILD", "JENKINS_URL", "CIRCLECI", "TRAVIS"] {
        assert!(std::env::var_os(ci).is_none(), "{item} refuses to run when {ci} is set");
    }
    let session = std::env::var("DBDOCK_NATIVE_SESSION").unwrap_or_default();
    let key = match session.split_once(':') {
        Some((id, key)) if id == item && key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit()) => key.to_string(),
        _ => panic!("{item} is a native verification item; start it with scripts/native/cli.mjs run"),
    };
    let repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().canonicalize().unwrap();
    let dir = std::path::PathBuf::from(std::env::var_os("DBDOCK_NATIVE_RUN_DIR").unwrap_or_default())
        .canonicalize()
        .unwrap_or_else(|_| panic!("{item} needs the run directory created by scripts/native/cli.mjs"));
    assert_eq!(dir.parent(), Some(repo.join("native").join(item).as_path()), "{item} run directory is outside native/{item}");
    let ports = native_session(&dir, item, &key, test);
    let run = NativeRun { dir, item: item.into(), key, test: test.into(), ports };
    run.path("HOME", "work/home");
    let tmp = run.exact("work/tmp");
    assert_eq!(std::env::temp_dir().canonicalize().ok(), Some(tmp), "{item} needs TMPDIR=<run>/work/tmp");
    run
}

fn native_env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("set {name}"))
}

fn native_scratch() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("dbdock-native-gate-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(dir.join("work/tmp")).unwrap();
    dir.canonicalize().unwrap()
}

#[test]
fn native_session_is_bound_to_item_test_dir_and_deadline() {
    let dir = native_scratch();
    let other = native_scratch();
    let key = "a".repeat(64);
    let file = dir.join(NATIVE_SESSION_FILE);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
    let write = |test: &str, bound: &std::path::Path, expires: u128| {
        let _ = std::fs::remove_file(&file);
        let body = format!("item=N4\nkey={key}\ndir={}\ntest={test}\nexpires={expires}\nport.pg=5432\nport.mysql=0\n", bound.display());
        std::fs::write(&file, body).unwrap();
    };
    let refused = |item: &str, test: &str| std::panic::catch_unwind(|| native_session(&dir, item, &key, test)).is_err();

    write("it::native_sql_probe", &dir, now + 60_000);
    let ports = native_session(&dir, "N4", &key, "it::native_sql_probe");
    assert_eq!(ports.get("pg"), Some(&5432));
    assert!(!ports.contains_key("mysql"), "a zero port is not an endpoint");
    assert!(refused("N4", "it::other_test"), "another test");
    assert!(refused("N4W", "it::native_sql_probe"), "another item");

    write("", &dir, now + 60_000);
    assert!(refused("N4", "it::native_sql_probe"), "between steps");
    write("it::native_sql_probe", &dir, now - 1);
    assert!(refused("N4", "it::native_sql_probe"), "expired");
    write("it::native_sql_probe", &other, now + 60_000);
    assert!(refused("N4", "it::native_sql_probe"), "bound to another run directory");

    std::fs::remove_file(&file).unwrap();
    std::fs::write(other.join("copied"), format!("item=N4\nkey={key}\ndir={}\ntest=t\nexpires={}\n", dir.display(), now + 60_000)).unwrap();
    std::os::unix::fs::symlink(other.join("copied"), &file).unwrap();
    assert!(refused("N4", "t"), "a symbolic link is not the session file");

    std::fs::remove_dir_all(&dir).unwrap();
    std::fs::remove_dir_all(&other).unwrap();
}

#[test]
fn native_paths_must_resolve_inside_the_run() {
    let dir = native_scratch();
    let outside = native_scratch();
    std::fs::create_dir_all(dir.join("work/ssh")).unwrap();
    std::fs::write(dir.join("work/ssh/known_hosts_pinned"), "").unwrap();
    std::os::unix::fs::symlink(outside.join("work/tmp"), dir.join("work/transfer")).unwrap();
    std::os::unix::fs::symlink(outside.join("work"), dir.join("linked")).unwrap();
    let run = NativeRun { dir: dir.clone(), item: "N6".into(), key: String::new(), test: String::new(), ports: BTreeMap::new() };

    assert_eq!(run.exact("work/ssh/known_hosts_pinned"), dir.join("work/ssh/known_hosts_pinned"));
    let escapes = |rel: &str| std::panic::catch_unwind(|| run.exact(rel)).is_err();
    assert!(escapes("work/transfer"), "a symbolic link to another directory");
    assert!(escapes("linked/tmp"), "a symbolic link on the way");
    assert!(escapes("work/ssh/../tmp"), "a parent component");
    assert!(escapes("work/missing"), "a missing path");
    assert!(std::panic::catch_unwind(|| run.port("redis")).is_err(), "an endpoint the run did not record");

    std::fs::remove_dir_all(&dir).unwrap();
    std::fs::remove_dir_all(&outside).unwrap();
}

/// Loopback forwarder whose links can be cut to simulate a dropped connection.
struct LoopbackProxy {
    port: u16,
    online: tokio::sync::watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

impl LoopbackProxy {
    async fn start(upstream: u16) -> Self {
        use tokio::net::{TcpListener, TcpStream};
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (online, availability) = tokio::sync::watch::channel(true);
        let task = tokio::spawn(async move {
            while let Ok((mut client, _)) = listener.accept().await {
                let mut availability = availability.clone();
                tokio::spawn(async move {
                    if !*availability.borrow_and_update() {
                        return;
                    }
                    let Ok(mut server) = TcpStream::connect(("127.0.0.1", upstream)).await else { return };
                    tokio::select! {
                        _ = availability.changed() => {}
                        _ = tokio::io::copy_bidirectional(&mut client, &mut server) => {}
                    }
                });
            }
        });
        Self { port, online, task }
    }
}

impl Drop for LoopbackProxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[tokio::test]
#[ignore = "native item N4; run through scripts/native/cli.mjs"]
async fn native_sql_probe() {
    use std::time::{Duration, Instant};
    let run = native_gate("N4", "it::native_sql_probe");
    let user = "native_ro";
    let password = native_env("DBDOCK_NATIVE_DB_PASSWORD");
    for (kind, name, db, sleep) in [
        (Kind::Postgres, "pg", "postgres", "SELECT pg_sleep(30)"),
        (Kind::Mysql, "mysql", "dbdock_test", "SELECT SLEEP(30)"),
    ] {
        run.ensure_active();
        let proxy = LoopbackProxy::start(run.port(name)).await;
        let config = cfg(kind, "127.0.0.1", proxy.port, user, db);
        let (sess, version, _) = open_session(&config, pw(&password)).await.expect("connect");
        assert!(!version.is_empty(), "{kind:?} reported no server version");
        let Conn::Sql(conn) = &sess.conn else { panic!("expected SQL session") };
        let p = &conn.pool;
        // Privileges are read, never exercised: N4 issues no writes.
        if kind == Kind::Postgres {
            let mode = p.execute("SELECT current_setting('transaction_read_only') AS ro".into()).await.unwrap();
            assert_eq!(mode[0].rows[0][0], serde_json::Value::from("on"), "the N4 role must default to read-only transactions");
        } else {
            let grants = p.execute("SHOW GRANTS".into()).await.unwrap();
            for row in &grants[0].rows {
                let grant = row[0].as_str().unwrap_or_default();
                assert!(grant.starts_with("GRANT USAGE ON") || grant.starts_with("GRANT SELECT ON"), "unexpected grant {grant}");
            }
        }
        assert_eq!(p.execute("SELECT 1 AS one".into()).await.unwrap()[0].rows.len(), 1);
        assert!(conn.can_cancel_query(), "{kind:?} must support query cancellation");

        let started = Instant::now();
        let (result, cancelled) = tokio::join!(p.execute(sleep.into()), async {
            tokio::time::sleep(Duration::from_millis(500)).await;
            conn.cancel().await
        });
        cancelled.expect("cancel request");
        assert!(started.elapsed() < Duration::from_secs(15), "{kind:?} cancel did not stop the query");
        if kind == Kind::Postgres {
            assert!(result.is_err(), "cancelled PostgreSQL query must fail");
        } else {
            // An interrupted MySQL SLEEP returns 1 instead of an error.
            let value = &result.expect("interrupted MySQL SLEEP returns a row")[0].rows[0][0];
            assert!(value == &serde_json::Value::from(1) || value == &serde_json::Value::from("1"), "interrupted SLEEP returned {value}");
        }
        assert_eq!(p.execute("SELECT 2 AS two".into()).await.unwrap().len(), 1);

        proxy.online.send_replace(false);
        let cut = tokio::time::timeout(Duration::from_secs(90), p.execute("SELECT 3 AS three".into())).await;
        assert!(matches!(cut, Ok(Err(_))), "{kind:?} must report a dropped link instead of hanging or succeeding");
        drop(sess);
        proxy.online.send_replace(true);
        run.ensure_active();
        let (again, _, _) = open_session(&config, pw(&password)).await.expect("reconnect after restore");
        let Conn::Sql(conn) = &again.conn else { panic!("expected SQL session") };
        assert_eq!(conn.pool.execute("SELECT 4 AS four".into()).await.unwrap().len(), 1);
    }
}

#[tokio::test]
#[ignore = "native item N4W; run through scripts/native/cli.mjs"]
async fn native_redis_edit() {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use crate::redis_edit::{self, EditValue, NonceStore, RedisEditError, RedisUpdateRequest, RedisWriteOp};

    let run = native_gate("N4W", "it::native_redis_edit");
    let port = run.port("redis");
    let client = redis::Client::open(format!("redis://127.0.0.1:{port}/")).unwrap();
    run.ensure_active();
    let mut admin = client.get_multiplexed_async_connection().await.unwrap();
    run.ensure_active();
    let (sess, _, _) = open_session(&cfg(Kind::Redis, "127.0.0.1", port, "", ""), Secrets::default()).await.unwrap();
    let Conn::Redis(r) = &sess.conn else { panic!("expected Redis session") };
    let nonces = NonceStore::default();
    let key = format!("native:edit:{}", uuid::Uuid::new_v4().simple());
    let key_id = STANDARD.encode(&key);
    run.ensure_active();
    let _: () = redis::cmd("SET").arg(&key).arg("line1\r\nline2").arg("PX").arg(600_000).query_async(&mut admin).await.unwrap();

    let snap = redis_edit::snapshot(r, 0, &key_id).await.unwrap();
    assert!(snap.editable, "reason={:?}", snap.reason);
    assert_eq!(snap.value, Some(EditValue::String { text: "line1\r\nline2".into() }));
    let request = |token: String, op| RedisUpdateRequest { db: 0, key_id: key_id.clone(), token, op, confirm_nonce: None };
    run.ensure_active();
    let updated = redis_edit::update(r, &nonces, "native-dev", request(snap.token, RedisWriteOp::StringSet { text: "edited\r\n".into() }))
        .await
        .unwrap();
    let value: String = redis::cmd("GET").arg(&key).query_async(&mut admin).await.unwrap();
    assert_eq!(value, "edited\r\n");
    let ttl: i64 = redis::cmd("PTTL").arg(&key).query_async(&mut admin).await.unwrap();
    assert!(ttl > 0 && ttl <= 600_000, "a value edit must keep the TTL, got {ttl}");

    run.ensure_active();
    let _: () = redis::cmd("SET").arg(&key).arg("remote").arg("KEEPTTL").query_async(&mut admin).await.unwrap();
    let err = redis_edit::update(r, &nonces, "native-dev", request(updated.token, RedisWriteOp::StringSet { text: "stale".into() }))
        .await
        .unwrap_err();
    assert!(matches!(err, RedisEditError::Conflict { .. }), "expected a conflict, got {err:?}");
    let value: String = redis::cmd("GET").arg(&key).query_async(&mut admin).await.unwrap();
    assert_eq!(value, "remote", "a conflict must keep the concurrent value");

    let snap = redis_edit::snapshot(r, 0, &key_id).await.unwrap();
    run.ensure_active();
    redis_edit::update(r, &nonces, "native-dev", request(snap.token, RedisWriteOp::TtlPersist)).await.unwrap();
    let ttl: i64 = redis::cmd("PTTL").arg(&key).query_async(&mut admin).await.unwrap();
    assert_eq!(ttl, -1);
    let _: i64 = redis::cmd("DEL").arg(&key).query_async(&mut admin).await.unwrap();
}

/// `redis_update` input, deserialized in full from the JSON `api.redisUpdate` sends over IPC.
fn native_update(key_id: &str, token: &str, op: serde_json::Value) -> crate::redis_edit::RedisUpdateRequest {
    native_confirmed_update(key_id, token, op, None)
}

fn native_confirmed_update(key_id: &str, token: &str, op: serde_json::Value, confirm: Option<String>) -> crate::redis_edit::RedisUpdateRequest {
    serde_json::from_value(serde_json::json!({ "db": 0, "keyId": key_id, "token": token, "op": op, "confirmNonce": confirm }))
        .expect("api.redisUpdate payload")
}

/// `redis_create_key` arguments: only `value` goes through serde in the shape `api.redisCreateKey` sends;
/// the top-level arguments are set directly, as the command receives them. Only Recreate passes a key id.
fn native_create(key: &str, key_id: Option<&str>, value: serde_json::Value, ttl_ms: Option<u64>) -> crate::redis_edit::RedisCreateKeyRequest {
    crate::redis_edit::RedisCreateKeyRequest {
        db: 0,
        key: key.into(),
        key_id: key_id.map(Into::into),
        value: serde_json::from_value(value).expect("api.redisCreateKey value"),
        ttl_ms,
        confirm_nonce: None,
    }
}

/// TYPE and the complete value read straight from the server: sets sorted, hashes by field, zsets with scores.
async fn native_value(admin: &mut redis::aio::MultiplexedConnection, key: &str) -> (String, Vec<String>) {
    let kind: String = redis::cmd("TYPE").arg(key).query_async(admin).await.unwrap();
    let items = match kind.as_str() {
        "none" => Vec::new(),
        "string" => vec![redis::cmd("GET").arg(key).query_async(admin).await.unwrap()],
        "hash" => {
            let all: BTreeMap<String, String> = redis::cmd("HGETALL").arg(key).query_async(admin).await.unwrap();
            all.into_iter().flat_map(|(f, v)| [f, v]).collect()
        }
        "set" => {
            let mut members: Vec<String> = redis::cmd("SMEMBERS").arg(key).query_async(admin).await.unwrap();
            members.sort();
            members
        }
        "zset" => redis::cmd("ZRANGE").arg(key).arg(0).arg(-1).arg("WITHSCORES").query_async(admin).await.unwrap(),
        "list" => redis::cmd("LRANGE").arg(key).arg(0).arg(-1).query_async(admin).await.unwrap(),
        other => panic!("unexpected type {other} for {key}"),
    };
    (kind, items)
}

async fn native_expire_at(admin: &mut redis::aio::MultiplexedConnection, key: &str) -> i64 {
    redis::cmd("PEXPIRETIME").arg(key).query_async(admin).await.unwrap()
}

fn native_typed(kind: &str, items: &[&str]) -> (String, Vec<String>) {
    (kind.into(), items.iter().map(|s| (*s).to_string()).collect())
}

/// The refusal must be the confirmation check, for the expected reason; never print the nonce.
fn native_refused<T>(label: &str, res: Result<T, crate::redis_edit::RedisEditError>, why: &str) {
    match res {
        Err(crate::redis_edit::RedisEditError::ConfirmationRequired { message }) => {
            assert!(message.contains(why), "{label}: refused for another reason: {message}")
        }
        Err(other) => panic!("{label}: expected ConfirmationRequired, got {other:?}"),
        Ok(_) => panic!("{label}: expected ConfirmationRequired, but the write went through"),
    }
}

fn native_prod_create(key: &str, confirm: Option<String>) -> crate::redis_edit::RedisCreateKeyRequest {
    let mut req = native_create(key, None, serde_json::json!({ "kind": "string", "text": "prod\r\nnew" }), Some(600_000));
    req.confirm_nonce = confirm;
    req
}

#[tokio::test]
#[ignore = "native item N4W; run through scripts/native/cli.mjs"]
async fn native_redis_types() {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use crate::redis_edit::{self, EditValue, NonceStore, RedisEditError, RedisVersion, RedisWriteOpKind};
    use serde_json::json;

    let run = native_gate("N4W", "it::native_redis_types");
    let port = run.port("redis");
    let client = redis::Client::open(format!("redis://127.0.0.1:{port}/")).unwrap();
    run.ensure_active();
    let mut admin = client.get_multiplexed_async_connection().await.unwrap();
    run.ensure_active();
    let (sess, _, _) = open_session(&cfg(Kind::Redis, "127.0.0.1", port, "", ""), Secrets::default()).await.unwrap();
    let Conn::Redis(r) = &sess.conn else { panic!("expected Redis session") };
    let nonces = NonceStore::default();
    let sid = "native-types";
    let prefix = format!("native:types:{}", uuid::Uuid::new_v4().simple());
    let [bystander, s, h, st, z, l] = ["bystander", "string", "hash", "set", "zset", "list"].map(|name| format!("{prefix}:{name}"));
    let id = |key: &str| STANDARD.encode(key);

    // A key no step touches; its value and absolute expiry are compared at the end.
    run.ensure_active();
    let _: () = redis::cmd("SET").arg(&bystander).arg("keep\r\n").arg("PX").arg(600_000).query_async(&mut admin).await.unwrap();
    let bystander_expiry = native_expire_at(&mut admin, &bystander).await;

    // String: new key with TTL, value edit with CRLF keeps the absolute expiry, then TTL set and removal.
    run.ensure_active();
    let created = redis_edit::create_key(r, &nonces, sid, native_create(&s, None, json!({ "kind": "string", "text": "one\r\ntwo" }), Some(600_000)))
        .await
        .unwrap();
    assert_eq!((created.key_type.as_str(), created.key_id.as_str()), ("string", id(&s).as_str()));
    assert_eq!(native_value(&mut admin, &s).await, native_typed("string", &["one\r\ntwo"]));
    let s_expiry = native_expire_at(&mut admin, &s).await;
    assert!(s_expiry > 0, "a key created with ttlMs must expire, got {s_expiry}");
    let snap = redis_edit::snapshot(r, 0, &id(&s)).await.unwrap();
    assert!(
        redis_edit::parse_redis_version(&snap.server_version).is_some_and(RedisVersion::supports_pexpiretime),
        "N4W runs Redis 7.4, which reports PEXPIRETIME"
    );
    assert_eq!(snap.value, Some(EditValue::String { text: "one\r\ntwo".into() }));
    run.ensure_active();
    redis_edit::update(r, &nonces, sid, native_update(&id(&s), &snap.token, json!({ "kind": "string_set", "text": "three\r\n\r\nfour\r\n" })))
        .await
        .unwrap();
    assert_eq!(native_value(&mut admin, &s).await, native_typed("string", &["three\r\n\r\nfour\r\n"]));
    assert_eq!(native_expire_at(&mut admin, &s).await, s_expiry, "a value edit keeps the absolute expiry");

    let snap = redis_edit::snapshot(r, 0, &id(&s)).await.unwrap();
    run.ensure_active();
    redis_edit::update(r, &nonces, sid, native_update(&id(&s), &snap.token, json!({ "kind": "ttl_set", "ttlMs": 120_000 }))).await.unwrap();
    let pttl: i64 = redis::cmd("PTTL").arg(&s).query_async(&mut admin).await.unwrap();
    assert!(pttl > 0 && pttl <= 120_000, "ttl_set must set the new TTL, got {pttl}");
    assert_eq!(native_value(&mut admin, &s).await, native_typed("string", &["three\r\n\r\nfour\r\n"]), "ttl_set keeps the value");
    let snap = redis_edit::snapshot(r, 0, &id(&s)).await.unwrap();
    run.ensure_active();
    redis_edit::update(r, &nonces, sid, native_update(&id(&s), &snap.token, json!({ "kind": "ttl_persist" }))).await.unwrap();
    assert_eq!(native_expire_at(&mut admin, &s).await, -1, "ttl_persist removes the expiry");
    assert_eq!(native_value(&mut admin, &s).await, native_typed("string", &["three\r\n\r\nfour\r\n"]), "ttl_persist keeps the value");

    // Hash: edit one field, drop one, add one; the untouched field, the type and the expiry stay.
    run.ensure_active();
    redis_edit::create_key(r, &nonces, sid, native_create(&h, None, json!({ "kind": "hash", "entries": [
        { "field": "keep", "value": "1" }, { "field": "edit", "value": "old\r\nline" }, { "field": "drop", "value": "x" },
    ] }), Some(600_000)))
    .await
    .unwrap();
    assert_eq!(native_value(&mut admin, &h).await, native_typed("hash", &["drop", "x", "edit", "old\r\nline", "keep", "1"]));
    let h_expiry = native_expire_at(&mut admin, &h).await;
    let snap = redis_edit::snapshot(r, 0, &id(&h)).await.unwrap();
    assert!(matches!(&snap.value, Some(EditValue::Hash { entries }) if entries.len() == 3));
    run.ensure_active();
    redis_edit::update(r, &nonces, sid, native_update(&id(&h), &snap.token, json!({ "kind": "hash_set", "entries": [
        { "field": "keep", "value": "1" }, { "field": "edit", "value": "new\r\n" }, { "field": "add", "value": "" },
    ] })))
    .await
    .unwrap();
    let h_edited = native_typed("hash", &["add", "", "edit", "new\r\n", "keep", "1"]);
    assert_eq!(native_value(&mut admin, &h).await, h_edited);
    assert_eq!(native_expire_at(&mut admin, &h).await, h_expiry, "a hash edit keeps the absolute expiry");

    // A concurrent change after the snapshot is a conflict, and the remote value survives untouched.
    let snap = redis_edit::snapshot(r, 0, &id(&h)).await.unwrap();
    run.ensure_active();
    let _: i64 = redis::cmd("HSET").arg(&h).arg("remote").arg("theirs").query_async(&mut admin).await.unwrap();
    let err = redis_edit::update(r, &nonces, sid, native_update(&id(&h), &snap.token, json!({ "kind": "hash_set", "entries": [
        { "field": "keep", "value": "mine" },
    ] })))
    .await
    .unwrap_err();
    match err {
        RedisEditError::Conflict { remote: Some(remote), .. } => assert_eq!(remote.key_type, "hash"),
        other => panic!("expected a conflict with a remote summary, got {other:?}"),
    }
    assert_eq!(native_value(&mut admin, &h).await, native_typed("hash", &["add", "", "edit", "new\r\n", "keep", "1", "remote", "theirs"]));
    assert_eq!(native_expire_at(&mut admin, &h).await, h_expiry);

    // Set: drop one member, add one; empty and CRLF members are kept byte for byte.
    run.ensure_active();
    redis_edit::create_key(r, &nonces, sid, native_create(&st, None, json!({ "kind": "set", "members": ["keep", "drop", "", "crlf\r\n"] }), Some(600_000)))
        .await
        .unwrap();
    assert_eq!(native_value(&mut admin, &st).await, native_typed("set", &["", "crlf\r\n", "drop", "keep"]));
    let st_expiry = native_expire_at(&mut admin, &st).await;
    let snap = redis_edit::snapshot(r, 0, &id(&st)).await.unwrap();
    run.ensure_active();
    redis_edit::update(r, &nonces, sid, native_update(&id(&st), &snap.token, json!({ "kind": "set_add", "members": ["keep", "", "crlf\r\n", "add"] })))
        .await
        .unwrap();
    assert_eq!(native_value(&mut admin, &st).await, native_typed("set", &["", "add", "crlf\r\n", "keep"]));
    assert_eq!(native_expire_at(&mut admin, &st).await, st_expiry, "a set edit keeps the absolute expiry");

    // ZSet: change one score, drop one member, add one; the untouched member keeps its score.
    run.ensure_active();
    redis_edit::create_key(r, &nonces, sid, native_create(&z, None, json!({ "kind": "zset", "entries": [
        { "member": "keep", "score": "1" }, { "member": "edit", "score": "2.5" }, { "member": "drop", "score": "-3" },
    ] }), Some(600_000)))
    .await
    .unwrap();
    assert_eq!(native_value(&mut admin, &z).await, native_typed("zset", &["drop", "-3", "keep", "1", "edit", "2.5"]));
    let z_expiry = native_expire_at(&mut admin, &z).await;
    let snap = redis_edit::snapshot(r, 0, &id(&z)).await.unwrap();
    run.ensure_active();
    redis_edit::update(r, &nonces, sid, native_update(&id(&z), &snap.token, json!({ "kind": "zset_add", "entries": [
        { "member": "keep", "score": "1" }, { "member": "edit", "score": "10.25" }, { "member": "add", "score": "4" },
    ] })))
    .await
    .unwrap();
    assert_eq!(native_value(&mut admin, &z).await, native_typed("zset", &["keep", "1", "add", "4", "edit", "10.25"]));
    assert_eq!(native_expire_at(&mut admin, &z).await, z_expiry, "a zset edit keeps the absolute expiry");

    // List: change one element, append one; duplicates, order and CRLF are kept.
    run.ensure_active();
    redis_edit::create_key(r, &nonces, sid, native_create(&l, None, json!({ "kind": "list", "items": ["a", "", "a", "crlf\r\n"] }), Some(600_000)))
        .await
        .unwrap();
    assert_eq!(native_value(&mut admin, &l).await, native_typed("list", &["a", "", "a", "crlf\r\n"]));
    let l_expiry = native_expire_at(&mut admin, &l).await;
    let snap = redis_edit::snapshot(r, 0, &id(&l)).await.unwrap();
    run.ensure_active();
    redis_edit::update(r, &nonces, sid, native_update(&id(&l), &snap.token, json!({ "kind": "list_set", "items": ["a", "mid", "a", "crlf\r\n", "tail"] })))
        .await
        .unwrap();
    assert_eq!(native_value(&mut admin, &l).await, native_typed("list", &["a", "mid", "a", "crlf\r\n", "tail"]));
    assert_eq!(native_expire_at(&mut admin, &l).await, l_expiry, "a list edit keeps the absolute expiry");

    // Delete through the key list, then save the open draft: NotFound and nothing is recreated.
    // Recreate writes the draft without the old TTL; creating again is refused and merges nothing.
    let drafts = [
        (&s, "string_set", json!({ "kind": "string", "text": "draft\r\n" }), native_typed("string", &["draft\r\n"])),
        (&h, "hash_set", json!({ "kind": "hash", "entries": [{ "field": "f", "value": "v\r\n" }] }), native_typed("hash", &["f", "v\r\n"])),
        (&st, "set_add", json!({ "kind": "set", "members": ["m", ""] }), native_typed("set", &["", "m"])),
        (&z, "zset_add", json!({ "kind": "zset", "entries": [{ "member": "m", "score": "-1.5" }] }), native_typed("zset", &["m", "-1.5"])),
        (&l, "list_set", json!({ "kind": "list", "items": ["x", "x"] }), native_typed("list", &["x", "x"])),
    ];
    for (key, op_kind, draft, expected) in drafts {
        let kind = expected.0.clone();
        let stale = redis_edit::snapshot(r, 0, &id(key)).await.unwrap();
        run.ensure_active();
        assert_eq!(r.delete(&id(key)).await.unwrap(), 1, "{kind}: the key list deletes exactly this key");
        assert_eq!(native_value(&mut admin, key).await.0, "none");
        let mut op = draft.clone();
        op["kind"] = json!(op_kind);
        let err = redis_edit::update(r, &nonces, sid, native_update(&id(key), &stale.token, op)).await.unwrap_err();
        assert!(matches!(err, RedisEditError::NotFound { .. }), "{kind}: saving a deleted key must report NotFound, got {err:?}");
        assert_eq!(native_value(&mut admin, key).await.0, "none", "{kind}: a failed save never recreates the key");

        run.ensure_active();
        let res = redis_edit::create_key(r, &nonces, sid, native_create(key, Some(id(key).as_str()), draft, None)).await.unwrap();
        assert_eq!((res.key_type.as_str(), res.key_id.as_str()), (kind.as_str(), id(key).as_str()));
        assert_eq!(native_value(&mut admin, key).await, expected, "{kind}: Recreate writes the draft");
        assert_eq!(native_expire_at(&mut admin, key).await, -1, "{kind}: Recreate does not restore the old TTL");
        let again = redis_edit::create_key(r, &nonces, sid, native_create(key, Some(id(key).as_str()), json!({ "kind": "string", "text": "clobber" }), None))
            .await
            .unwrap_err();
        assert!(matches!(again, RedisEditError::AlreadyExists { .. }), "{kind}: creating an existing key must be refused, got {again:?}");
        assert_eq!(native_value(&mut admin, key).await, expected, "{kind}: a refused create leaves the key as it was");
    }

    // Production confirmation: the same loopback container, with only the session marked production so the
    // product's confirmation check applies; no production config is read and the target does not change.
    // Each refusal sends the request that later succeeds, so it cannot come from a stale token, an existing
    // key or invalid input.
    let mut prod_cfg = cfg(Kind::Redis, "127.0.0.1", port, "", "");
    prod_cfg.env = "production".into();
    run.ensure_active();
    let (prod_sess, _, _) = open_session(&prod_cfg, Secrets::default()).await.unwrap();
    let Conn::Redis(pr) = &prod_sess.conn else { panic!("expected Redis session") };
    assert!(pr.is_production() && !r.is_production(), "only the production marker differs");
    let psid = "native-types-prod";
    let [pc, pu] = ["prod-create", "prod-update"].map(|name| format!("{prefix}:{name}"));
    let intent = |db: u32, key: &str, kind: RedisWriteOpKind| redis_edit::write_intent(&nonces, psid, db, &id(key), kind).unwrap().nonce;

    let create_refusals = [
        ("create without confirmation", None, "requires confirmation"),
        ("create confirmed for another operation", Some(intent(0, &pc, RedisWriteOpKind::StringSet)), "does not match"),
        ("create confirmed for another key", Some(intent(0, &pu, RedisWriteOpKind::CreateKey)), "does not match"),
        ("create confirmed for another db", Some(intent(1, &pc, RedisWriteOpKind::CreateKey)), "does not match"),
    ];
    for (label, confirm, why) in create_refusals {
        run.ensure_active();
        native_refused(label, redis_edit::create_key(pr, &nonces, psid, native_prod_create(&pc, confirm)).await, why);
        assert_eq!(native_value(&mut admin, &pc).await.0, "none", "{label}: nothing is created");
    }
    let confirmed = intent(0, &pc, RedisWriteOpKind::CreateKey);
    run.ensure_active();
    let res = redis_edit::create_key(pr, &nonces, psid, native_prod_create(&pc, Some(confirmed.clone()))).await.unwrap();
    assert_eq!((res.key_type.as_str(), res.key_id.as_str()), ("string", id(&pc).as_str()));
    assert_eq!(native_value(&mut admin, &pc).await, native_typed("string", &["prod\r\nnew"]));
    assert!(native_expire_at(&mut admin, &pc).await > 0, "the confirmed create applies its TTL");
    // Deleted first, so reusing the confirmation can only be refused by the check, never meet AlreadyExists.
    run.ensure_active();
    assert_eq!(r.delete(&id(&pc)).await.unwrap(), 1);
    native_refused("create with a used confirmation", redis_edit::create_key(pr, &nonces, psid, native_prod_create(&pc, Some(confirmed))).await, "already used");
    assert_eq!(native_value(&mut admin, &pc).await.0, "none", "a used confirmation creates nothing");

    run.ensure_active();
    redis_edit::create_key(r, &nonces, sid, native_create(&pu, None, json!({ "kind": "string", "text": "before\r\n" }), Some(600_000)))
        .await
        .unwrap();
    let before = native_typed("string", &["before\r\n"]);
    let pu_expiry = native_expire_at(&mut admin, &pu).await;
    let snap = redis_edit::snapshot(pr, 0, &id(&pu)).await.unwrap();
    let set_after = json!({ "kind": "string_set", "text": "after\r\n" });
    let update_refusals = [
        ("update without confirmation", None, "requires confirmation"),
        ("update confirmed for another operation", Some(intent(0, &pu, RedisWriteOpKind::TtlSet)), "does not match"),
        ("update confirmed for another key", Some(intent(0, &pc, RedisWriteOpKind::StringSet)), "does not match"),
        ("update confirmed for another db", Some(intent(1, &pu, RedisWriteOpKind::StringSet)), "does not match"),
    ];
    for (label, confirm, why) in update_refusals {
        run.ensure_active();
        native_refused(label, redis_edit::update(pr, &nonces, psid, native_confirmed_update(&id(&pu), &snap.token, set_after.clone(), confirm)).await, why);
        assert_eq!(native_value(&mut admin, &pu).await, before, "{label}: the value is unchanged");
        assert_eq!(native_expire_at(&mut admin, &pu).await, pu_expiry, "{label}: the expiry is unchanged");
    }
    // The same snapshot token succeeds here, so none of the refusals above was a stale-token conflict.
    let confirmed = intent(0, &pu, RedisWriteOpKind::StringSet);
    run.ensure_active();
    redis_edit::update(pr, &nonces, psid, native_confirmed_update(&id(&pu), &snap.token, set_after, Some(confirmed.clone()))).await.unwrap();
    let after = native_typed("string", &["after\r\n"]);
    assert_eq!(native_value(&mut admin, &pu).await, after);
    assert_eq!(native_expire_at(&mut admin, &pu).await, pu_expiry, "the confirmed edit keeps the expiry");
    let fresh = redis_edit::snapshot(pr, 0, &id(&pu)).await.unwrap();
    run.ensure_active();
    native_refused(
        "update with a used confirmation",
        redis_edit::update(pr, &nonces, psid, native_confirmed_update(&id(&pu), &fresh.token, json!({ "kind": "string_set", "text": "again" }), Some(confirmed))).await,
        "already used",
    );
    assert_eq!(native_value(&mut admin, &pu).await, after, "a used confirmation writes nothing");

    assert_eq!(native_value(&mut admin, &bystander).await, native_typed("string", &["keep\r\n"]));
    assert_eq!(native_expire_at(&mut admin, &bystander).await, bystander_expiry, "an untouched key keeps its expiry");
    run.ensure_active();
    for key in [&bystander, &s, &h, &st, &z, &l, &pc, &pu] {
        let _: i64 = redis::cmd("DEL").arg(key).query_async(&mut admin).await.unwrap();
        assert_eq!(native_value(&mut admin, key).await.0, "none");
    }
}

/// The SSH items must never reach ~/.ssh, an agent or a user config. Returns the
/// known_hosts file the production code will read, which must be one of the run's own.
fn native_ssh_isolation(run: &NativeRun) -> (std::path::PathBuf, &'static str) {
    assert!(std::env::var_os("SSH_AUTH_SOCK").is_none(), "N6 refuses to run with SSH_AUTH_SOCK set");
    assert!(std::fs::symlink_metadata(run.exact("work/home").join(".ssh")).is_err(), "N6 needs a HOME without .ssh");
    run.path("DBDOCK_IT_KEY", "work/ssh/id_ed25519");
    let given = native_env("DBDOCK_IT_KNOWN_HOSTS");
    let mode = ["pinned", "mismatch", "empty"]
        .into_iter()
        .find(|mode| given.ends_with(&format!("/known_hosts_{mode}")))
        .expect("DBDOCK_IT_KNOWN_HOSTS must name one of the run's known_hosts files");
    (run.path("DBDOCK_IT_KNOWN_HOSTS", &format!("work/ssh/known_hosts_{mode}")), mode)
}

fn native_ssh(run: &NativeRun, auth: SshAuth) -> SshConfig {
    SshConfig {
        enabled: true,
        host: "127.0.0.1".into(),
        port: run.port("sshd"),
        user: "tunnel".into(),
        auth,
        key_path: run.exact("work/ssh/id_ed25519").to_string_lossy().into_owned(),
    }
}

/// Reads a harness-written known_hosts file: 0600, and either empty or exactly one
/// `[127.0.0.1]:<port> ssh-ed25519 <key>` line.
fn native_known_host(path: &std::path::Path, port: u16) -> Option<String> {
    use std::os::unix::fs::PermissionsExt;
    let meta = std::fs::symlink_metadata(path).unwrap();
    assert!(meta.file_type().is_file() && meta.permissions().mode() & 0o777 == 0o600, "{path:?} must be a 0600 file");
    let text = std::fs::read_to_string(path).unwrap();
    if text.is_empty() {
        return None;
    }
    let line = text.strip_suffix('\n').filter(|l| !l.contains('\n')).expect("one known_hosts line");
    let fields: Vec<&str> = line.split(' ').collect();
    assert_eq!(fields[..2], [format!("[127.0.0.1]:{port}").as_str(), "ssh-ed25519"], "unexpected known_hosts entry");
    assert_eq!(fields.len(), 3);
    Some(fields[2].to_string())
}

#[tokio::test]
#[ignore = "native item N6; run through scripts/native/cli.mjs"]
async fn native_ssh_tunnel() {
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let run = native_gate("N6", "it::native_ssh_tunnel");
    assert_eq!(native_ssh_isolation(&run).1, "pinned");
    let target = NATIVE_SSH_TARGET.to_string();
    let ssh_password = native_env("DBDOCK_NATIVE_SSH_PASSWORD");
    for (auth, secrets) in [
        (SshAuth::Key, Secrets::default()),
        (SshAuth::Password, Secrets { ssh_password: Some(ssh_password.clone()), ..Default::default() }),
    ] {
        let mut c = cfg(Kind::Redis, &target, 6379, "", "");
        c.ssh = native_ssh(&run, auth);
        run.ensure_active();
        let (sess, version, _) = open_session(&c, secrets).await.expect("Redis through the SSH tunnel");
        assert!(!version.is_empty());
        let Conn::Redis(r) = &sess.conn else { panic!("expected Redis session") };
        r.dbsize().await.unwrap();
    }

    let mut c = cfg(Kind::Redis, &target, 6379, "", "");
    c.ssh = native_ssh(&run, SshAuth::Password);
    let bad = Secrets { ssh_password: Some(format!("{ssh_password}-wrong")), ..Default::default() };
    run.ensure_active();
    let e = open_session(&c, bad).await.err().expect("wrong SSH password must fail");
    assert!(format!("{e:#}").contains("SSH authentication failed"), "{e:#}");

    run.ensure_active();
    let tunnel = crate::ssh::open(&native_ssh(&run, SshAuth::Key), None, None, target.clone(), 6379).await.unwrap();
    let local = tunnel.local_port;
    let mut link = tokio::net::TcpStream::connect(("127.0.0.1", local)).await.unwrap();
    link.write_all(b"PING\r\n").await.unwrap();
    let mut reply = [0u8; 7];
    tokio::time::timeout(Duration::from_secs(5), link.read_exact(&mut reply)).await.unwrap().unwrap();
    assert_eq!(&reply, b"+PONG\r\n");
    drop(link);
    drop(tunnel);
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while tokio::net::TcpStream::connect(("127.0.0.1", local)).await.is_ok() {
        assert!(std::time::Instant::now() < deadline, "a dropped tunnel must release its local port");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test]
#[ignore = "native item N6; run through scripts/native/cli.mjs"]
async fn native_ssh_rejects_unpinned_host() {
    use russh::keys::{Error as KeyError, check_known_hosts_path, parse_public_key_base64};

    let run = native_gate("N6", "it::native_ssh_rejects_unpinned_host");
    let (unpinned, mode) = native_ssh_isolation(&run);
    let port = run.port("sshd");
    let pinned = run.exact("work/ssh/known_hosts_pinned");
    let server = parse_public_key_base64(&native_known_host(&pinned, port).expect("pinned entry")).unwrap();
    let classify = |path: &std::path::Path| check_known_hosts_path("127.0.0.1", port, &server, path);
    assert!(matches!(classify(&pinned), Ok(true)), "the pinned file must trust the server key");

    // Each refusal cause is established on its own before the production path is exercised.
    match mode {
        "mismatch" => {
            let other = parse_public_key_base64(&native_known_host(&unpinned, port).expect("mismatch entry")).unwrap();
            assert!(other != server, "the mismatch file must record a different key");
            assert!(matches!(classify(&unpinned), Err(KeyError::KeyChanged { line: 1 })), "expected KeyChanged");
        }
        "empty" => {
            assert_eq!(native_known_host(&unpinned, port), None);
            assert!(matches!(classify(&unpinned), Ok(false)), "an empty file must have no record");
        }
        _ => panic!("N6 rejects only the mismatch and empty files, not {mode}"),
    }
    // A directory in place of the file is a read error, a third cause distinct from both.
    let unreadable = run.exact("work/tmp").join(format!("known_hosts_dir_{}", uuid::Uuid::new_v4().simple()));
    run.ensure_active();
    std::fs::create_dir(&unreadable).unwrap();
    let read_error = classify(&unreadable);
    assert!(matches!(read_error, Err(ref e) if !matches!(e, KeyError::KeyChanged { .. })), "expected a read error, got {read_error:?}");

    let open = |known_hosts: &std::path::Path| {
        run.ensure_active();
        // SAFETY: the harness runs one test per process with --test-threads=1 on a
        // current-thread runtime, so nothing reads the environment concurrently.
        unsafe { std::env::set_var("DBDOCK_IT_KNOWN_HOSTS", known_hosts) };
        let ssh = native_ssh(&run, SshAuth::Key);
        async move { crate::ssh::open(&ssh, None, None, NATIVE_SSH_TARGET.into(), 6379).await }
    };
    // The same endpoint accepts the pinned key before and after, so the refusal
    // comes from the host key check rather than an unreachable server.
    drop(open(&pinned).await.expect("the pinned host key must connect"));
    for refused in [&unpinned, &unreadable] {
        let e = open(refused).await.err().expect("a host key that is not pinned must be refused");
        let chain = format!("{e:#}");
        assert!(chain.contains("Unknown server key") && !chain.contains("authentication"), "{chain}");
    }
    drop(open(&pinned).await.expect("the pinned host key must still connect"));
    unsafe { std::env::set_var("DBDOCK_IT_KNOWN_HOSTS", &unpinned) };
    std::fs::remove_dir(&unreadable).unwrap();
}

#[tokio::test]
#[ignore = "native item N6; run through scripts/native/cli.mjs"]
async fn native_ssh_timeout_and_cancel() {
    use std::time::{Duration, Instant};
    use tokio::io::AsyncReadExt;

    let run = native_gate("N6", "it::native_ssh_timeout_and_cancel");
    native_ssh_isolation(&run);
    // A loopback peer that accepts but never sends an SSH banner.
    let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut ssh = native_ssh(&run, SshAuth::Key);
    ssh.port = silent.local_addr().unwrap().port();

    run.ensure_active();
    let started = Instant::now();
    let open = crate::ssh::open(&ssh, None, None, "127.0.0.1".into(), 9);
    let (result, accepted) = tokio::join!(open, silent.accept());
    let e = result.err().expect("a silent peer must time out");
    assert!(format!("{e:#}").contains("timed out"), "{e:#}");
    assert!((14..=30).contains(&started.elapsed().as_secs()), "timeout took {:?}", started.elapsed());
    drop(accepted);

    run.ensure_active();
    let pending = tokio::spawn({
        let ssh = ssh.clone();
        async move { crate::ssh::open(&ssh, None, None, "127.0.0.1".into(), 9).await.map(|_| ()) }
    });
    let (mut peer, _) = silent.accept().await.unwrap();
    pending.abort();
    let mut buf = [0u8; 256];
    let closed = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match peer.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
        }
    }).await;
    assert!(closed.is_ok(), "a cancelled SSH connect must close its socket");
}
