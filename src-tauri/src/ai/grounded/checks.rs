//! Local checks for the parts of a request we can verify without reading data.
use super::identifier_key;
use crate::sql_protection::{Token, tokens};
use crate::store::Kind;

pub(super) const COUNT_SUBJECT: &str = r#"Extract the entity to be counted from this question. Return ONLY a JSON array of strings: the original noun, its singular English translation, its plural English translation. Omit verbs, quantities and measure words. Examples: "查有多少辆车" -> ["车","car","cars"], "几本杂志" -> ["杂志","magazine","magazines"]. Return [] if the entity is unspecified. Do not guess a table."#;

pub(super) fn explicit_table(prompt: &str) -> Option<&str> {
    static TABLE: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    let pattern=TABLE.get_or_init(||regex_lite::Regex::new(
        r#"([a-zA-Z_][a-zA-Z_0-9]*)["`]?\s*(?:表|資料表)|(?i:\btable)\s+["`]?([a-zA-Z_][a-zA-Z_0-9]*)"#).unwrap());
    let mut names = pattern.captures_iter(prompt);
    let first = names.next()?;
    if names.next().is_some() {
        return None;
    }
    first.get(1).or_else(|| first.get(2)).map(|v| v.as_str())
}

pub(super) fn refers_to_selection(prompt: &str) -> bool {
    let text = prompt.to_lowercase();
    [
        "这张表",
        "這張表",
        "该表",
        "該表",
        "当前表",
        "目前的表",
        "此表",
        "this table",
        "selected table",
        "this view",
        "このテーブル",
    ]
    .iter()
    .any(|s| text.contains(s))
        || matches!(
            text.trim_end_matches(['?', '？', '。']),
            "统计总行数" | "总行数" | "有多少行" | "how many rows"
        )
}

pub(super) fn singular(key: &str) -> &str {
    if key.len() > 3 && !["ss", "us", "is"].iter().any(|s| key.ends_with(s)) {
        key.strip_suffix('s').unwrap_or(key)
    } else {
        key
    }
}

pub(super) fn ties(task: &str, requested: bool) -> bool {
    let lower = task.to_lowercase();
    if [
        "只要",
        "只取",
        "仅取",
        "只需",
        "仅返回",
        "只返回",
        "只顯示",
        "only ",
        "exactly ",
        "no ties",
        "不含并列",
        "不含並列",
    ]
    .iter()
    .any(|s| lower.contains(s))
    {
        return false;
    }
    if ["并列", "並列", "with ties", "including ties", "同率"]
        .iter()
        .any(|s| lower.contains(s))
    {
        return true;
    }
    requested
        && !["同数按", "同數按", "break ties", "tie-break"]
            .iter()
            .any(|s| lower.contains(s))
}

pub(super) fn wants_totals(prompt: &str) -> bool {
    let lower = prompt.to_lowercase();
    ["合计", "合計", "总和", "總和", "之和", "sum of", "total "]
        .iter()
        .any(|s| lower.contains(s))
}

/// Bind explicit measures before the model can substitute row or order counts.
pub(super) fn sum_field(prompt: &str) -> Option<&str> {
    static SUM: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    let captures=SUM.get_or_init(||regex_lite::Regex::new(
        r"(?i)(?:([a-z_][a-z_0-9]*)\s*(?:的)?(?:合计|合計|之和|总和|總和)|\bsum\s+of\s+([a-z_][a-z_0-9]*)\b)"
    ).unwrap()).captures(prompt)?;
    captures
        .get(1)
        .or_else(|| captures.get(2))
        .map(|m| m.as_str())
}

pub(super) fn sums_field(sql: &str, kind: Kind, field: &str) -> bool {
    let Some(ts) = tokens(sql, kind) else {
        return false;
    };
    ts.iter().enumerate().any(|(i, t)| {
        if !word(t, "SUM") || ts.get(i + 1) != Some(&Token::Symbol(b'(')) {
            return false;
        }
        let mut level = 1;
        for t in &ts[i + 2..] {
            match t {
                Token::Symbol(b'(') => level += 1,
                Token::Symbol(b')') => {
                    level -= 1;
                    if level == 0 {
                        break;
                    }
                }
                _ if name(t).is_some_and(|n| n.eq_ignore_ascii_case(field)) => return true,
                _ => {}
            }
        }
        false
    })
}

fn word(t: &Token<'_>, w: &str) -> bool {
    matches!(t,Token::Word(v) if v.eq_ignore_ascii_case(w))
}

fn name<'a>(t: &Token<'a>) -> Option<&'a str> {
    match t {
        Token::Word(v) => Some(v),
        Token::Quoted(v) if v.starts_with(['"', '`']) => Some(&v[1..v.len() - 1]),
        _ => None,
    }
}

pub(super) fn mismatch(
    sql: &str,
    kind: Kind,
    field: Option<&str>,
    table: Option<&str>,
    totals: bool,
) -> Option<&'static str> {
    use Token::Symbol as S;
    let ts = tokens(sql, kind)?;
    if !ts.first().is_some_and(|t| word(t, "SELECT")) {
        return None;
    }
    let mut level = 0;
    let top: Vec<_> = ts
        .into_iter()
        .filter(|t| {
            if *t == S(b')') {
                level -= 1;
            }
            let outer = level == 0;
            if *t == S(b'(') {
                level += 1;
            }
            outer
        })
        .collect();
    let from = top
        .iter()
        .position(|t| word(t, "FROM"))
        .unwrap_or(top.len());
    let mut projection = &top[1..from];
    if projection
        .first()
        .is_some_and(|t| word(t, "DISTINCT") || word(t, "ALL"))
    {
        projection = &projection[1..];
    }
    if let Some(requested) = field {
        // Ignore aliases. A column mentioned only in a predicate or AS label doesn't qualify.
        let mut i = 0;
        while projection.get(i + 1) == Some(&S(b'.')) {
            i += 2;
        }
        if !projection
            .get(i)
            .and_then(name)
            .is_some_and(|v| v.eq_ignore_ascii_case(requested))
        {
            return Some(
                "Project the requested column itself, not a different column or an alias.",
            );
        }
    }
    if let Some(expected) = table {
        let mut i = from + 1;
        while top.get(i + 1) == Some(&S(b'.')) {
            i += 2;
        }
        if !top
            .get(i)
            .and_then(name)
            .is_some_and(|t| t.eq_ignore_ascii_case(expected))
        {
            return Some("Use the requested source table for this single-table query.");
        }
    }
    if totals && projection.iter().any(|t| word(t, "SUM")) && top.iter().any(|t| word(t, "JOIN")) {
        // A single dimension plus an aggregate should not be split by another
        // relation's key (e.g. one row per customer split again per order).
        let group = top
            .windows(2)
            .position(|w| word(&w[0], "GROUP") && word(&w[1], "BY"))?;
        let keys: Vec<_> = top[group + 2..]
            .iter()
            .take_while(|t| {
                !["ORDER", "HAVING", "LIMIT", "OFFSET", "UNION"]
                    .iter()
                    .any(|v| word(t, v))
            })
            .collect();
        if projection.iter().filter(|t| **t == S(b',')).count() == 1 && keys.contains(&&S(b',')) {
            let [owner, S(b'.'), _, ..] = projection else {
                return None;
            };
            let owner = name(owner)?;
            if keys.windows(3).any(|w| {
                *w[1] == S(b'.') && name(w[0]).is_some_and(|v| !v.eq_ignore_ascii_case(owner))
            }) {
                return Some(
                    "Return one total per projected entity. Group by its primary key and displayed column only. Do not group by child or intermediate order keys. Use INNER JOIN for required detail rows.",
                );
            }
        }
    }
    None
}

pub(super) fn count_match(key: &str, name: &str) -> bool {
    singular(key) == singular(&identifier_key(name))
}

#[test]
fn ranks_and_aggregation() {
    assert_eq!(
        explicit_table("只返回 Book 表的 displayTitle 字段"),
        Some("Book")
    );
    assert_eq!(sum_field("按客户返回 quantity 合计"), Some("quantity"));
    assert_eq!(sum_field("sum of unit_cost"), Some("unit_cost"));
    assert!(sums_field(
        "SELECT SUM(l.quantity) FROM lines l",
        Kind::Postgres,
        "quantity"
    ));
    assert!(!sums_field(
        "SELECT COUNT(DISTINCT o.id) AS quantity FROM orders o",
        Kind::Mysql,
        "quantity"
    ));
    assert!(!sums_field(
        "SELECT SUM(o.id) AS quantity FROM orders o",
        Kind::Mysql,
        "quantity"
    ));
    assert!(!ties("同数按表名排序，只要两张。", true));
    assert!(ties("第 2 名并列的都列出", false));
    for (group, ok) in [("c.name, o.id", false), ("c.name, c.id", true)] {
        let sql = format!(
            "SELECT c.name,SUM(o.qty) FROM customers c JOIN orders o ON c.id=o.buyer GROUP BY {group} ORDER BY c.name"
        );
        assert_eq!(mismatch(&sql, Kind::Sqlite, None, None, true).is_none(), ok);
    }
}
