use super::{CATALOG_ERROR, Draft, SqlPool, issue};
use crate::sql_protection::{reads_named_relation, text_filter_literals};
use serde::Deserialize;

#[derive(Deserialize)]
pub(crate) struct Term {
    phrase: String,
    table: String,
    column: Option<String>,
    value: Option<String>,
}

const STALE: &str = "Check the table and column in the business glossary.";
const CONFLICT: &str = "The query conflicts with the business glossary.";

pub(crate) async fn expand(
    pool: &SqlPool,
    schema: &str,
    selected: Option<&str>,
    task: &str,
    terms: &[Term],
) -> Result<String, Draft> {
    if terms.is_empty() {
        return Ok(task.to_string());
    }
    if terms.len() > 50 {
        return Err(issue(STALE, ""));
    }
    let tables = pool
        .tables(schema)
        .await
        .map_err(|e| issue(CATALOG_ERROR, e.to_string()))?;
    let mut prompt = task.to_owned();
    for term in terms {
        if term.phrase.trim().is_empty()
            || !task.to_lowercase().contains(&term.phrase.to_lowercase())
            || !tables.iter().any(|t| t.name == term.table)
        {
            return Err(issue(STALE, &term.phrase));
        }
        if selected.is_some_and(|t| t != term.table) {
            return Err(issue(CONFLICT, &term.table));
        }
        let mut mapping = pool.quote_ident(&term.table);
        match (&term.column, &term.value) {
            (Some(field), Some(value)) if !value.is_empty() => {
                let structure = pool
                    .structure(schema, &term.table)
                    .await
                    .map_err(|e| issue(CATALOG_ERROR, e.to_string()))?;
                let exists = structure
                    .columns
                    .iter()
                    .position(|c| c == "column")
                    .is_some_and(|i| {
                        structure
                            .rows
                            .iter()
                            .any(|row| row.get(i).and_then(|v| v.as_str()) == Some(field))
                    });
                if !exists {
                    return Err(issue(STALE, field));
                }
                mapping.push_str(&format!(
                    ".{} = {}",
                    pool.quote_ident(field),
                    pool.quote_lit(value)
                ));
            }
            (None, None) => {}
            _ => return Err(issue(STALE, &term.phrase)),
        }
        prompt.push_str(&format!("\n{} → {}", term.phrase, mapping));
    }
    Ok(prompt)
}

pub(crate) fn verify(pool: &SqlPool, schema: &str, terms: &[Term], draft: Draft) -> Draft {
    if let Draft::Sql { sql, .. } = &draft {
        for term in terms {
            // A mock INSERT has a destination and no FROM clause. Match only
            // the exact quoted target. Filter mappings still need verification.
            let target = format!("INSERT INTO {} (", pool.table_ref(schema, &term.table));
            if !sql.starts_with(&target) && !reads_named_relation(sql, pool.dialect(), &term.table)
            {
                return issue(CONFLICT, &term.table);
            }
            if let (Some(field), Some(value)) = (&term.column, &term.value)
                && !text_filter_literals(sql, pool.dialect())
                    .iter()
                    .any(|(name, literal)| name.eq_ignore_ascii_case(field) && literal == value)
            {
                return issue(CONFLICT, field);
            }
        }
    }
    draft
}

#[tokio::test]
async fn glossary_uses_current_schema_and_cannot_drop_a_stored_value() {
    let db = super::tests::books().await;
    let mut terms = vec![Term {
        phrase: "书名".into(),
        table: "Book".into(),
        column: Some("displayTitle".into()),
        value: Some("test".into()),
    }];
    assert!(
        expand(&db, "main", None, "看书名", &terms)
            .await
            .unwrap()
            .contains("'test'")
    );
    for (sql, ok) in [
        ("SELECT * FROM Book", false),
        ("SELECT * FROM Book WHERE displayTitle='test'", true),
    ] {
        assert_eq!(
            matches!(
                verify(&db, "main", &terms, super::sql_draft(sql.into(), "")),
                Draft::Sql { .. }
            ),
            ok
        );
    }
    terms[0].column = Some("ISBN".into());
    assert!(expand(&db, "main", None, "看书名", &terms).await.is_err());
    let mock = || {
        super::sql_draft(
            r#"INSERT INTO "main"."Book" ("displayTitle") VALUES ('A')"#.into(),
            "",
        )
    };
    assert!(matches!(
        verify(&db, "main", &terms, mock()),
        Draft::Issue { .. }
    ));
    terms[0].column = None;
    terms[0].value = None;
    assert!(matches!(
        verify(&db, "main", &terms, mock()),
        Draft::Sql { .. }
    ));
    assert!(matches!(
        verify(&db, "other", &terms, mock()),
        Draft::Issue { .. }
    ));
}

#[tokio::test]
#[ignore = "requires a local Ollama model"]
async fn local_ollama_glossary_counts() {
    let local = crate::ai::tests::LocalOllama::new();
    let model = local.model();
    let pool = super::tests::books().await;
    pool.execute("CREATE TABLE orders(id INTEGER PRIMARY KEY,status TEXT); INSERT INTO orders VALUES (1,'paid'),(2,'paid'),(3,'pending'); PRAGMA query_only=ON;".into()).await.unwrap();
    for (task, phrase, table, column, value, expected) in [
        ("图书一共有多少条记录？", "图书", "Book", None, None, 1),
        (
            "已支付的订单有多少笔？",
            "已支付",
            "orders",
            Some("status"),
            Some("paid"),
            2,
        ),
    ] {
        let terms = vec![Term {
            phrase: phrase.into(),
            table: table.into(),
            column: column.map(str::to_string),
            value: value.map(str::to_string),
        }];
        let expanded = expand(&pool, "main", None, task, &terms).await.unwrap();
        let draft = super::generate(&pool, "main", None, &expanded, None, |stage, input| {
            model.ask(stage, input)
        })
        .await
        .unwrap();
        let draft = verify(&pool, "main", &terms, draft);
        println!("{task} -> {draft:?}");
        let Draft::Sql { sql, .. } = draft else {
            panic!("expected a verified count")
        };
        assert_eq!(pool.execute(sql).await.unwrap()[0].rows[0][0], expected);
    }
}
