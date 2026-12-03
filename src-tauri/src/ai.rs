//! User-initiated SQL drafting. Secrets stay in Keychain and only travel to their saved endpoint.
use std::{collections::BTreeSet, time::Duration};

use anyhow::{Context, Result, ensure};
use futures::TryStreamExt;
use reqwest::{Client, RequestBuilder, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::debug_log::{RequestLog, safe_text};
use crate::{AppState, CmdResult, commands::sql::browser::browser_pool, err, sql::SqlPool};

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Protocol {
    Ollama,
    Openai,
    Anthropic,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Profile {
    protocol: Protocol,
    base_url: String,
    model: String,
}

impl Profile {
    fn endpoint(&self, models: bool) -> Result<Url> {
        let mut url = Url::parse(self.base_url.trim()).context("Invalid AI service URL")?;
        ensure!(
            matches!(url.scheme(), "https" | "http")
                && url.has_host()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none(),
            "Enter a service URL without credentials or query parameters"
        );
        let chat = match self.protocol {
            Protocol::Openai => "/chat/completions",
            Protocol::Ollama => "/api/chat",
            Protocol::Anthropic => "/messages",
        };
        let path = url.path().trim_end_matches('/');
        let base = path.strip_suffix(chat).unwrap_or(path);
        let suffix = if !models {
            chat
        } else if self.protocol == Protocol::Ollama {
            "/api/tags"
        } else {
            "/models"
        };
        url.set_path(&format!("{base}{suffix}"));
        Ok(url)
    }

    fn request(
        &self,
        client: &Client,
        url: Url,
        models: bool,
        key: &str,
    ) -> Result<RequestBuilder> {
        let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        ensure!(
            key.is_empty() || url.scheme() == "https" || local,
            "Use HTTPS to send a key to a remote AI service"
        );
        let mut request = if models {
            client.get(url)
        } else {
            client.post(url)
        };
        if self.protocol == Protocol::Anthropic {
            request = request.header("anthropic-version", "2023-06-01");
            if !key.is_empty() {
                request = request.header("x-api-key", key);
            }
        } else if !key.is_empty() {
            request = request.bearer_auth(key);
        }
        Ok(request)
    }
}

#[derive(Deserialize, Serialize)]
struct SavedKey {
    endpoint: String,
    key: String,
}
fn entry() -> Result<keyring::Entry> {
    Ok(keyring::Entry::new("xyz.phpz.app.dbdock.ai", "current")?)
}
fn saved_key(profile: &Profile) -> Result<String> {
    let endpoint = profile.endpoint(false)?;
    let data = match entry()?.get_password() {
        Ok(data) => data,
        Err(keyring::Error::NoEntry) => return Ok(String::new()),
        Err(e) => return Err(e.into()),
    };
    let saved: SavedKey =
        serde_json::from_str(&data).context("Could not read saved AI credential")?;
    Ok(if saved.endpoint == endpoint.as_str() {
        saved.key
    } else {
        String::new()
    })
}

#[tauri::command]
pub(crate) async fn save_ai_key(profile: Profile, key: String) -> CmdResult<()> {
    let save = || -> Result<()> {
        let endpoint = profile.endpoint(false)?.to_string();
        let item = entry()?;
        if key.trim().is_empty() {
            if saved_key(&profile)?.is_empty() {
                return Ok(());
            }
            match item.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => (),
                Err(e) => return Err(e.into()),
            }
        } else {
            item.set_password(&serde_json::to_string(&SavedKey {
                endpoint,
                key: key.trim().into(),
            })?)?;
        }
        Ok(())
    };
    save().map_err(err)
}

fn client() -> Result<Client> {
    Ok(Client::builder()
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}

fn safe_ai_text(text: &str, key: &str) -> String {
    if !key.is_empty() && text.contains(key) {
        "[redacted]".into()
    } else {
        safe_text(text)
    }
}

fn request_body(request: &reqwest::Request, key: &str) -> Option<String> {
    let bytes = request.body()?.as_bytes()?;
    // These provider bodies contain only model settings, the system prompt and messages.
    // Sanitize each text independently so a redacted user message leaves the system prompt readable.
    let mut body: Value = serde_json::from_slice(bytes).ok()?;
    for field in ["model", "system"] {
        if let Some(value) = body.get_mut(field) {
            if let Some(s) = value.as_str() {
                *value = Value::String(safe_ai_text(s, key));
            }
        }
    }
    if let Some(messages) = body["messages"].as_array_mut() {
        for message in messages {
            if let Some(content) = message["content"].as_str() {
                message["content"] = Value::String(safe_ai_text(content, key));
            }
        }
    }
    Some(body.to_string())
}

async fn response(
    log: &RequestLog,
    protocol: Protocol,
    builder: RequestBuilder,
    key: &str,
) -> Result<Value> {
    let (client, request) = builder.build_split();
    let request = request?;
    let ticket = log.begin("AI", || {
        let mut url = request.url().clone();
        if url.query().is_some() {
            url.set_query(Some("[redacted]"));
        }
        (
            format!("{} {}", request.method(), safe_ai_text(url.as_str(), key)),
            request_body(&request, key),
        )
    });
    let mut http_status = None;
    let result: Result<Value> = async {
        let mut response = client
            .execute(request)
            .await
            .map_err(|e| e.without_url())
            .context("AI service request failed")?;
        http_status = Some(response.status().as_u16());
        ensure!(
            response.status().is_success(),
            "AI service returned HTTP {}",
            response.status().as_u16()
        );
        let mut data = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| error.without_url())?
        {
            ensure!(
                data.len() + chunk.len() <= 4 * 1024 * 1024,
                "AI response exceeds size limit"
            );
            data.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&data).context("Invalid AI response")
    }
    .await;
    log.finish(ticket, result.is_ok(), http_status, || match &result {
        Ok(value) => reply_text(protocol, value).map(|text| safe_ai_text(&text, key)),
        Err(error) => Some(safe_ai_text(&error.to_string(), key)),
    });
    result
}

#[tauri::command]
pub(crate) async fn ai_models(
    state: tauri::State<'_, AppState>,
    profile: Profile,
) -> CmdResult<Vec<String>> {
    async {
        let client = client()?;
        let key = saved_key(&profile)?;
        let first = profile.endpoint(true)?;
        let mut url = first.clone();
        let mut seen = BTreeSet::new();
        let mut models = BTreeSet::new();
        loop {
            let page = response(
                &state.log,
                profile.protocol,
                profile.request(&client, url, true, &key)?,
                &key,
            )
            .await?;
            let (items, field) = if profile.protocol == Protocol::Ollama {
                (&page["models"], "name")
            } else {
                (&page["data"], "id")
            };
            for item in items.as_array().context("Invalid model list")? {
                if let Some(id) = item[field].as_str().filter(|id| !id.is_empty()) {
                    models.insert(id.to_owned());
                }
            }
            if profile.protocol != Protocol::Anthropic || page["has_more"] != true {
                break;
            }
            let after = page["last_id"].as_str().context("Invalid model cursor")?;
            ensure!(
                seen.len() < 100 && seen.insert(after.to_owned()),
                "Invalid model pagination"
            );
            url = first.clone();
            url.query_pairs_mut().append_pair("after_id", after);
        }
        ensure!(
            !models.is_empty(),
            "No models returned; enter the model ID manually"
        );
        Ok(models.into_iter().collect())
    }
    .await
    .map_err(err)
}

mod grounded;

const TEST_MODEL: &str = "Reply with only the SQL statement SELECT 1, without Markdown.";

fn messages(profile: &Profile, system: &str, content: String) -> Value {
    let user = json!({"role":"user","content":content});
    if profile.protocol == Protocol::Anthropic {
        json!({"model":profile.model,"system":system,"messages":[user],"max_tokens":2048})
    } else {
        let mut body = json!({"model":profile.model,"messages":[{"role":"system","content":system},user],"stream":false});
        if profile.protocol == Protocol::Ollama {
            body["think"] = json!(false);
            // SQL drafting and tool selection both need repeatable output.
            body["options"] = json!({"temperature": 0});
            if matches!(system, grounded::INTERPRET | grounded::SELECT_TOOL) {
                body["format"] = json!("json");
            }
        }
        body
    }
}

fn reply_text(protocol: Protocol, result: &Value) -> Option<String> {
    match protocol {
        Protocol::Anthropic => Some(
            result["content"]
                .as_array()?
                .iter()
                .filter(|v| v["type"] == "text")
                .filter_map(|v| v["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n"),
        ),
        Protocol::Openai => result["choices"][0]["message"]["content"]
            .as_str()
            .map(str::to_owned),
        Protocol::Ollama => result["message"]["content"].as_str().map(str::to_owned),
    }
}

fn draft(protocol: Protocol, result: Value) -> Result<String> {
    let truncated = match protocol {
        Protocol::Anthropic => result["stop_reason"] == "max_tokens",
        Protocol::Openai => result["choices"][0]["finish_reason"] == "length",
        Protocol::Ollama => result["done_reason"] == "length",
    };
    ensure!(!truncated, "AI draft reached the output limit");
    let text = reply_text(protocol, &result).context("Missing text response")?;
    let mut text = text.trim();
    if text.starts_with("```") && text.ends_with("```") {
        if let Some((_, body)) = text.split_once('\n') {
            text = body.strip_suffix("```").unwrap_or(body).trim();
        }
    }
    ensure!(
        !text.is_empty() && text.len() <= 64 * 1024,
        "AI returned an empty or oversized draft"
    );
    Ok(text.into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DraftWorkspace {
    session_id: String,
    schema: String,
}

async fn nonempty_tables_draft(pool: &sqlx::PgPool, schema: &str) -> Result<String> {
    // PostgreSQL quotes the identifier and its display label independently. Only
    // the catalog is read here. The editor runs the EXISTS probes on request.
    let mut rows = sqlx::query_scalar::<_, String>(
        "SELECT pg_catalog.format('SELECT %L::text AS table_name WHERE EXISTS (SELECT 1 FROM %I.%I)', c.relname, n.nspname, c.relname)
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'f')
           AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
           AND pg_catalog.has_any_column_privilege(c.oid, 'SELECT')
         ORDER BY c.relname",
    )
    .bind(schema)
    .fetch(pool);
    let mut entries = Vec::new();
    let mut bytes = 0;
    while let Some(row) = rows.try_next().await? {
        bytes += row.len() + "\nUNION ALL\n".len();
        ensure!(
            bytes <= 1024 * 1024,
            "The generated table list exceeds 1 MiB"
        );
        entries.push(row);
    }
    if entries.is_empty() {
        return Ok("SELECT NULL::text AS table_name WHERE FALSE;".into());
    }
    Ok(format!(
        "{}\nORDER BY table_name;",
        entries.join("\nUNION ALL\n")
    ))
}

#[tauri::command]
pub(crate) async fn sql_draft_shortcut(
    state: tauri::State<'_, AppState>,
    workspace: DraftWorkspace,
    shortcut: DraftShortcut,
) -> CmdResult<String> {
    let session = state.sessions.sql(&workspace.session_id)?;
    let pool = browser_pool(&session);
    let title = match shortcut {
        DraftShortcut::ListTablesAndViews => "List tables and views",
        DraftShortcut::ListNonemptyTables => "List nonempty tables",
    };
    let ticket = state.log.begin("Local", || {
        (title.into(), Some(safe_text(&workspace.schema)))
    });
    let result = match shortcut {
        DraftShortcut::ListTablesAndViews => Ok(pool.tables_sql(&workspace.schema)),
        DraftShortcut::ListNonemptyTables => match pool {
            SqlPool::Pg(pool) | SqlPool::BrowserPg(pool) => {
                nonempty_tables_draft(pool, &workspace.schema)
                    .await
                    .map_err(err)
            }
            _ => Err("This request needs an active PostgreSQL schema".into()),
        },
    };
    state.log.finish(ticket, result.is_ok(), None, || {
        Some(safe_text(match &result {
            Ok(sql) => sql,
            Err(error) => error,
        }))
    });
    result
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum DraftShortcut {
    ListTablesAndViews,
    ListNonemptyTables,
}

struct Model<'a> {
    profile: &'a Profile,
    log: &'a RequestLog,
    client: Client,
    key: String,
}

impl<'a> Model<'a> {
    fn new(profile: &'a Profile, log: &'a RequestLog) -> Result<Self> {
        ensure!(
            !profile.model.trim().is_empty(),
            "Configure an AI model first"
        );
        Ok(Self {
            profile,
            log,
            client: client()?,
            key: saved_key(profile)?,
        })
    }

    async fn ask(&self, body: Value) -> Result<String> {
        let request = self
            .profile
            .request(
                &self.client,
                self.profile.endpoint(false)?,
                false,
                &self.key,
            )?
            .json(&body);
        draft(
            self.profile.protocol,
            response(self.log, self.profile.protocol, request, &self.key).await?,
        )
    }
}

#[tauri::command]
pub(crate) async fn test_ai_model(
    state: tauri::State<'_, AppState>,
    profile: Profile,
) -> CmdResult<()> {
    async {
        let model = Model::new(&profile, &state.log)?;
        model
            .ask(messages(&profile, TEST_MODEL, "Test model".into()))
            .await?;
        Ok(())
    }
    .await
    .map_err(err)
}

#[tauri::command]
pub(crate) async fn generate_sql_draft(
    state: tauri::State<'_, AppState>,
    profile: Profile,
    prompt: String,
    workspace: DraftWorkspace,
    table: Option<String>,
    request_id: String,
) -> CmdResult<grounded::Draft> {
    crate::commands::sql::browser::browser_request(&state, &request_id, async {
        let session = state.sessions.sql(&workspace.session_id)?;
        async {
            ensure!(
                !prompt.trim().is_empty() && prompt.len() <= 16384,
                "Enter a prompt of at most 16384 bytes"
            );
            let model = Model::new(&profile, &state.log)?;
            let draft = grounded::generate(
                browser_pool(&session),
                &workspace.schema,
                table.as_deref(),
                &prompt,
                |system, content| model.ask(messages(&profile, system, content)),
            )
            .await?;
            let ticket = state.log.begin("Local", || {
                (
                    "Verify SQL draft".into(),
                    Some(safe_text(&workspace.schema)),
                )
            });
            state.log.finish(
                ticket,
                matches!(&draft, grounded::Draft::Sql(_)),
                None,
                || {
                    Some(match &draft {
                        grounded::Draft::Sql(sql) => safe_text(sql),
                        grounded::Draft::Issue { issue, detail } => {
                            safe_text(&format!("{issue} {detail}"))
                        }
                    })
                },
            );
            Ok(draft)
        }
        .await
        .map_err(err)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires DBDOCK_MCP_TEST_PG_PORT for a disposable PostgreSQL"]
    async fn postgres_nonempty_draft_checks_visible_rows_in_the_selected_schema() {
        let options = sqlx::postgres::PgConnectOptions::new()
            .host("127.0.0.1")
            .port(
                std::env::var("DBDOCK_MCP_TEST_PG_PORT")
                    .unwrap()
                    .parse()
                    .unwrap(),
            )
            .username("postgres")
            .database("postgres");
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        sqlx::raw_sql(
            r#"CREATE TEMP TABLE empty_fixture (id int);
            CREATE TEMP TABLE "has ' and "" quotes" (id int);
            INSERT INTO "has ' and "" quotes" VALUES (7);
            CREATE TEMP VIEW fixture_view AS SELECT 1;"#,
        )
        .execute(&pool)
        .await
        .unwrap();
        let schema: String = sqlx::query_scalar(
            "SELECT nspname::text FROM pg_catalog.pg_namespace WHERE oid = pg_my_temp_schema()",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let sql = nonempty_tables_draft(&pool, &schema).await.unwrap();
        assert!(crate::sql_protection::mcp_select(
            sql.trim_end_matches(';'),
            crate::store::Kind::Postgres
        ));
        let query = || sqlx::query_scalar::<_, String>(sqlx::AssertSqlSafe(sql.as_str()));
        assert_eq!(
            query().fetch_all(&pool).await.unwrap(),
            [r#"has ' and " quotes"#]
        );
        sqlx::raw_sql(r#"TRUNCATE "has ' and "" quotes"; INSERT INTO empty_fixture VALUES (1)"#)
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(query().fetch_all(&pool).await.unwrap(), ["empty_fixture"]);
        let sql = nonempty_tables_draft(&pool, "fixture_missing_schema")
            .await
            .unwrap();
        assert!(
            sqlx::query_scalar::<_, String>(sqlx::AssertSqlSafe(sql))
                .fetch_all(&pool)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn providers_use_their_own_endpoint_headers_and_text_format() {
        for (protocol, path, body) in [
            (
                Protocol::Openai,
                "/v1/chat/completions",
                json!({"choices":[{"message":{"content":"SELECT 1"}}]}),
            ),
            (
                Protocol::Anthropic,
                "/v1/messages",
                json!({"content":[{"type":"text","text":"SELECT 1"}]}),
            ),
            (
                Protocol::Ollama,
                "/api/chat",
                json!({"message":{"content":"SELECT 1"}}),
            ),
        ] {
            let profile = Profile {
                protocol,
                base_url: format!("https://example.invalid{path}/"),
                model: "test".into(),
            };
            assert_eq!(profile.endpoint(false).unwrap().path(), path);
            assert_eq!(
                profile.endpoint(true).unwrap().path(),
                if protocol == Protocol::Ollama {
                    "/api/tags"
                } else {
                    "/v1/models"
                }
            );
            let body_sent = messages(&profile, TEST_MODEL, "question".into());
            let request = profile
                .request(
                    &client().unwrap(),
                    profile.endpoint(false).unwrap(),
                    false,
                    "fixture",
                )
                .unwrap()
                .json(&body_sent)
                .build()
                .unwrap();
            assert_eq!(
                request.headers().contains_key("authorization"),
                protocol != Protocol::Anthropic
            );
            assert_eq!(
                request.headers().contains_key("x-api-key"),
                protocol == Protocol::Anthropic
            );
            let captured = request_body(&request, "fixture").unwrap();
            assert_eq!(serde_json::from_str::<Value>(&captured).unwrap(), body_sent);
            assert!(!captured.contains("fixture"));
            let redacted = request_body(&request, "question").unwrap();
            assert!(redacted.contains("[redacted]") && !redacted.contains("question"));
            assert_eq!(
                body_sent["system"].is_string(),
                protocol == Protocol::Anthropic
            );
            assert_eq!(draft(protocol, body).unwrap(), "SELECT 1");
        }
        assert!(
            draft(
                Protocol::Openai,
                json!({"choices":[{"finish_reason":"length","message":{"content":"SELECT"}}]})
            )
            .is_err()
        );
    }

    #[tokio::test]
    #[ignore = "requires a running local Ollama and DBDOCK_OLLAMA_TEST_MODEL"]
    async fn local_ollama_generates_a_draft() {
        let log = RequestLog::default();
        log.enable(true);
        let profile = Profile {
            protocol: Protocol::Ollama,
            base_url: "http://127.0.0.1:11434".into(),
            model: std::env::var("DBDOCK_OLLAMA_TEST_MODEL").unwrap(),
        };
        let list = response(
            &log,
            profile.protocol,
            profile
                .request(
                    &client().unwrap(),
                    profile.endpoint(true).unwrap(),
                    true,
                    "",
                )
                .unwrap(),
            "",
        )
        .await
        .unwrap();
        assert!(
            list["models"]
                .as_array()
                .unwrap()
                .iter()
                .any(|m| m["name"] == profile.model)
        );
        let request = profile
            .request(
                &client().unwrap(),
                profile.endpoint(false).unwrap(),
                false,
                "",
            )
            .unwrap()
            .json(&messages(&profile, TEST_MODEL, "Test model".into()));
        let text = draft(
            profile.protocol,
            response(&log, profile.protocol, request, "").await.unwrap(),
        )
        .unwrap();
        assert!(text.to_ascii_uppercase().contains("SELECT 1"));

        let expected_body = messages(
            &profile, grounded::SELECT_TOOL,
            json!({"dialect":"postgres","task":"想看看哪些表有数据","schema":"public","catalog":[{"name":"Book","kind":"table"}]}).to_string(),
        );
        let request = profile
            .request(
                &client().unwrap(),
                profile.endpoint(false).unwrap(),
                false,
                "",
            )
            .unwrap()
            .json(&expected_body);
        let text = draft(
            profile.protocol,
            response(&log, profile.protocol, request, "").await.unwrap(),
        )
        .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap()["action"],
            "nonempty"
        );
        let entry = log.detail(3).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&entry.request.unwrap()).unwrap(),
            expected_body
        );
        assert_eq!(entry.output.unwrap().trim(), text);
    }
}
