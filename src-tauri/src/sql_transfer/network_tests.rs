//! Loopback peers for real SQLx pools. A stalled peer never finishes its rowset,
//! even on ping, so a cancelled stream must discard the connection.
use super::*;
use serde_json::json;
use sqlx::{
    mysql::{MySqlConnectOptions, MySqlPoolOptions, MySqlSslMode},
    postgres::{PgConnectOptions, PgPoolOptions, PgSslMode},
};
use std::time::Duration;
use tokio::{
    io::AsyncReadExt,
    net::{TcpListener, TcpStream},
    task::JoinSet,
};

#[derive(Clone, Copy, PartialEq)]
enum Reply {
    Stall,
    Complete,
    Denied,
    BadColumn,
    Syntax,
}

async fn postgres(mut socket: TcpStream, reply: Reply) -> Result<()> {
    fn packet(out: &mut Vec<u8>, tag: u8, data: &[u8]) {
        out.push(tag);
        out.extend((4 + data.len() as u32).to_be_bytes());
        out.extend(data);
    }
    async fn body(socket: &mut TcpStream) -> Result<Vec<u8>> {
        let len = socket.read_u32().await?;
        ensure!((4..=8192).contains(&len));
        let mut bytes = vec![0; len as usize - 4];
        socket.read_exact(&mut bytes).await?;
        Ok(bytes)
    }
    const ID: &[u8] = b"\0\x01id\0\0\0\0\0\0\0\0\0\0\x17\0\x04\xff\xff\xff\xff\0\0";
    body(&mut socket).await?;
    let mut out = Vec::new();
    packet(&mut out, b'R', &[0; 4]);
    packet(&mut out, b'Z', b"I");
    let mut stalled = false;
    let mut preparing = false;
    loop {
        socket.write_all(&out).await?;
        out.clear();
        let tag = socket.read_u8().await?;
        let _ = body(&mut socket).await?;
        match tag {
            b'X' => return Ok(()),
            b'S' if stalled => (),
            b'S' => {
                if preparing {
                    match reply {
                        Reply::Denied => packet(&mut out, b'E', b"SERROR\0C42501\0Mprivate\0\0"),
                        Reply::BadColumn => packet(&mut out, b'E', b"SERROR\0C42703\0Mprivate\0\0"),
                        Reply::Syntax => packet(&mut out, b'E', b"SERROR\0C42601\0Mprivate\0\0"),
                        _ => {
                            packet(&mut out, b'1', b"");
                            packet(&mut out, b't', &[0; 2]);
                            packet(&mut out, b'T', ID);
                        }
                    }
                    preparing = false;
                }
                packet(&mut out, b'Z', b"I");
            }
            b'C' => packet(&mut out, b'3', b""),
            b'P' => preparing = true,
            b'D' => assert!(preparing),
            b'Q' => {
                stalled = reply == Reply::Stall;
                packet(&mut out, b'T', ID);
                for _ in 0..if stalled { 1000 } else { 1 } {
                    packet(&mut out, b'D', b"\0\x01\0\0\0\x017");
                }
                if !stalled {
                    packet(&mut out, b'C', b"SELECT 1\0");
                    packet(&mut out, b'Z', b"I");
                }
            }
            _ => anyhow::bail!("unexpected PostgreSQL message {tag}"),
        }
    }
}

async fn mysql(mut socket: TcpStream, reply: Reply) -> Result<()> {
    fn packet(out: &mut Vec<u8>, seq: u8, data: &[u8]) {
        out.extend([data.len() as u8, 0, 0, seq]);
        out.extend(data);
    }
    async fn body(socket: &mut TcpStream) -> Result<Vec<u8>> {
        let len = socket.read_u32_le().await? & 0xff_ffff;
        ensure!((1..=8192).contains(&len));
        let mut bytes = vec![0; len as usize];
        socket.read_exact(&mut bytes).await?;
        Ok(bytes)
    }
    const OK: &[u8] = &[0, 0, 0, 2, 0, 0, 0];
    const EOF: &[u8] = &[0xfe, 0, 0, 2, 0];
    const ID: &[u8] = b"\x03def\0\0\0\x02id\x02id\x0c\x3f\0\x0b\0\0\0\x03\0\0\0\0\0";
    let mut hello = b"\x0a8.0.0\0\x01\0\0\0abcdefgh\0\x01\x02\x21\x02\0".to_vec();
    hello.extend([0; 13]);
    let mut out = Vec::new();
    packet(&mut out, 0, &hello);
    socket.write_all(&out).await?;
    body(&mut socket).await?;
    out.clear();
    packet(&mut out, 2, OK);
    loop {
        socket.write_all(&out).await?;
        out.clear();
        match body(&mut socket).await?[0] {
            0x01 => return Ok(()),
            0x0e => packet(&mut out, 1, OK),
            0x19 => (),
            0x16 if reply == Reply::Denied => packet(&mut out, 1, b"\xff\x76\x04#42000private"),
            0x16 if reply == Reply::BadColumn => packet(&mut out, 1, b"\xff\x1e\x04#42S22private"),
            0x16 if reply == Reply::Syntax => packet(&mut out, 1, b"\xff\x28\x04#42000private"),
            cmd @ (0x16 | 0x03) => {
                let prepare = cmd == 0x16;
                let first: &[u8] = if prepare {
                    &[0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]
                } else {
                    &[1]
                };
                packet(&mut out, 1, first);
                packet(&mut out, 2, ID);
                packet(&mut out, 3, EOF);
                if !prepare {
                    for i in 0..if reply == Reply::Stall { 1000 } else { 1 } {
                        packet(&mut out, (4 + i) as u8, b"\x017");
                    }
                    if reply != Reply::Stall {
                        packet(&mut out, 5, EOF);
                    }
                }
            }
            cmd => anyhow::bail!("unexpected MySQL command {cmd}"),
        }
    }
}

async fn fixture(kind: Kind, replies: Vec<Reply>) -> (SqlPool, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let mut tasks = JoinSet::new();
        for reply in replies {
            let (socket, _) = listener.accept().await.unwrap();
            tasks.spawn(async move {
                match kind {
                    Kind::Postgres => postgres(socket, reply).await,
                    _ => mysql(socket, reply).await,
                }
            });
        }
        drop(listener);
        while let Some(result) = tasks.join_next().await {
            result.unwrap().unwrap();
        }
    });
    let wait = Duration::from_secs(3);
    let db = match kind {
        Kind::Postgres => SqlPool::BrowserPg(
            PgPoolOptions::new()
                .max_connections(2)
                .acquire_timeout(wait)
                .connect_lazy_with(
                    PgConnectOptions::new_without_pgpass()
                        .host("127.0.0.1")
                        .port(port)
                        .username("fixture")
                        .database("fixture")
                        .password("")
                        .ssl_mode(PgSslMode::Disable),
                ),
        ),
        _ => SqlPool::BrowserMy(
            MySqlPoolOptions::new()
                .max_connections(2)
                .acquire_timeout(wait)
                .connect_lazy_with(
                    MySqlConnectOptions::new()
                        .host("127.0.0.1")
                        .port(port)
                        .username("fixture")
                        .ssl_mode(MySqlSslMode::Disabled)
                        .pipes_as_concat(false)
                        .no_engine_substitution(false)
                        .timezone(None)
                        .set_names(false),
                ),
        ),
    };
    (db, server)
}

async fn check_cancel(kind: Kind) {
    use Reply::*;
    let (db, server) = fixture(kind, vec![Stall, Stall, Complete, Complete]).await;
    let dir = super::tests::temp_dir();
    let path = dir.join("result.csv");
    std::fs::write(&path, "previous").unwrap();
    for _ in 0..2 {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let filter = super::tests::filtered(json!({"filter":"id > 0","orderDesc":false}));
        tokio::select! {
            n = rx.recv() => assert_eq!(n, Some(1000)),
            _ = db.stage_table_export("s","t",&path,ExportFormat::Csv,filter,|n| tx.send(n).unwrap()) =>
                panic!("expected an unfinished stream"),
        }
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "previous");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    }
    let page = || db.table_data("s", "t", 10, 0, None, false, None, None, false);
    assert_eq!(page().await.unwrap().result.rows, vec![vec![json!(7)]]);
    // Hold one slot: a completed export and the next page must reuse the other.
    macro_rules! reuse {
        ($pool:expr) => {{
            let held = $pool.acquire().await.unwrap();
            let pending = db
                .stage_table_export("s", "t", &path, ExportFormat::Csv, None, |_| {})
                .await
                .unwrap();
            assert_eq!(pending.publish().await.unwrap(), 1);
            assert_eq!(page().await.unwrap().result.rows, vec![vec![json!(7)]]);
            drop(held);
            $pool.close().await;
        }};
    }
    match &db {
        SqlPool::BrowserPg(p) => reuse!(p),
        SqlPool::BrowserMy(p) => reuse!(p),
        _ => unreachable!(),
    }
    server.await.unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn postgres_cancelled_exports_release_both_slots_for_paging() {
    tokio::time::timeout(Duration::from_secs(10), check_cancel(Kind::Postgres))
        .await
        .unwrap();
}

#[tokio::test]
async fn mysql_cancelled_exports_release_both_slots_for_paging() {
    tokio::time::timeout(Duration::from_secs(10), check_cancel(Kind::Mysql))
        .await
        .unwrap();
}

#[tokio::test]
async fn network_prepare_distinguishes_denied_from_bad_column() {
    let dir = super::tests::temp_dir();
    let path = dir.join("result.csv");
    for kind in [Kind::Postgres, Kind::Mysql] {
        for reply in [Reply::BadColumn, Reply::Denied, Reply::Syntax] {
            let (db, server) = fixture(kind, vec![reply]).await;
            let filter = super::tests::filtered(json!({"filter":"id > 0","orderDesc":false}));
            let error = db
                .stage_table_export("s", "t", &path, ExportFormat::Csv, filter, |_| {})
                .await
                .err()
                .unwrap();
            assert!(
                error
                    .downcast_ref::<sqlx::Error>()
                    .unwrap()
                    .as_database_error()
                    .is_some()
            );
            let expected = if reply == Reply::Denied {
                ExportFailure::Other
            } else {
                ExportFailure::FilterRejected
            };
            assert_eq!(error.downcast_ref::<ExportFailure>(), Some(&expected));
            assert!(!error.to_string().contains("private"));
            match db {
                SqlPool::BrowserPg(p) => p.close().await,
                SqlPool::BrowserMy(p) => p.close().await,
                _ => unreachable!(),
            }
            server.await.unwrap();
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
}
