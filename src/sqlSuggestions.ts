import { insertCompletionText, pickedCompletion, snippetCompletion, type Completion, type CompletionResult } from "@codemirror/autocomplete";
import type { EditorView } from "@codemirror/view";
import type { Kind } from "./api";
import type { KeywordSlot, SqlContextResult } from "./sqlCompletionContext";

// One source for the menu detail and the active argument hint. Keep these
// common call forms deliberately small, with dialect-specific additions.
const scalar = {
  COALESCE: ["value", "fallback", "…"], NULLIF: ["value", "other"],
  LOWER: ["text"], UPPER: ["text"], LENGTH: ["text"], TRIM: ["text"],
  REPLACE: ["text", "from", "to"], SUBSTR: ["text", "start", "[length]"],
  ABS: ["number"], ROUND: ["number", "[digits]"],
};
const aggregate = {
  COUNT: ["* | expression"], SUM: ["expression"], AVG: ["expression"],
  MIN: ["expression"], MAX: ["expression"],
};
const postgres = {
  DATE_TRUNC: ["unit", "timestamp"], TO_CHAR: ["value", "format"],
  SPLIT_PART: ["text", "delimiter", "index"], CONCAT: ["value", "…"],
};
const mysql = {
  IFNULL: ["value", "fallback"], DATE_FORMAT: ["date", "format"],
  IF: ["condition", "then", "else"], CONCAT: ["value", "…"],
};
const sqlite = {
  IFNULL: ["value", "fallback"], STRFTIME: ["format", "time", "…"],
  DATETIME: ["time", "…"], JULIANDAY: ["time", "…"],
};

export function sqlFunctions(kind: Kind): ReadonlyMap<string, string[]> {
  const specific = kind === "postgres" ? postgres : kind === "mysql" ? mysql : sqlite;
  const aggregates = kind === "postgres" ? { STRING_AGG: ["value", "delimiter"] }
    : kind === "mysql" ? { GROUP_CONCAT: ["expression"] } : { GROUP_CONCAT: ["value", "[separator]"] };
  return new Map(Object.entries({ ...scalar, ...specific, ...aggregate, ...aggregates }));
}

const chain = new Set(["SELECT", "FROM", "JOIN", "WHERE", "HAVING", "INTO", "UPDATE", "ON", "DISTINCT", "ALL", "AND", "OR",
  "INSERT", "DELETE", "GROUP", "ORDER", "BY"]);
function insertKeyword(view: EditorView, item: Completion, from: number, to: number) {
  const next = view.state.sliceDoc(to, to + 1);
  const prefix = item.label === "FROM" && from > 0 && view.state.sliceDoc(from - 1, from) === "*" ? " " : "";
  const space = next === "\n" ? "" : next === "\t" ? "\t" : " ";
  view.dispatch({
    ...insertCompletionText(view.state, prefix + item.label + space, from, /[ \t]/.test(next) ? to + 1 : to),
    annotations: pickedCompletion.of(item),
  });
}

export function sqlKeyword(label: string, type: string): Completion {
  return { label, type, boost: -1, apply: chain.has(label) ? insertKeyword : label };
}

const preferred: Record<KeywordSlot, readonly string[]> = {
  statement: ["SELECT", "INSERT", "UPDATE", "DELETE", "WITH", "CREATE", "ALTER", "EXPLAIN", "BEGIN", "ROLLBACK", "TRUNCATE", "DROP", "COMMIT", "SHOW", "SET"],
  insert: ["INTO"],
  delete: ["FROM"],
  update: ["SET"],
  projectionEnd: ["FROM", "AS"],
  tableEnd: ["WHERE", "JOIN", "LEFT", "ORDER", "GROUP", "LIMIT", "INNER", "RIGHT", "CROSS", "AS", "OFFSET"],
  join: ["ON", "USING", "WHERE", "JOIN"],
  by: ["BY"],
  values: ["VALUES", "SELECT"],
};

// Prioritize SQL in keyword slots only. CodeMirror gives an exact match a
// 100-point advantage, so lower competing prefixes (IN vs INSERT/INTO,
// OR vs ORDER) as well. Leave other dialect words and fuzzy matches intact.
export function rankKeywords(options: readonly Completion[], slot: KeywordSlot): Completion[] {
  const words = preferred[slot];
  const ranked = options.map((item) => {
    const index = words.indexOf(item.label);
    if (index < 0) return words.some(word => word.startsWith(item.label)) ? { ...item, boost: -60 } : item;
    const apply = slot === "update" && item.label === "SET" ? insertKeyword : item.apply;
    return { ...item, boost: 90 - index * 3, apply };
  });
  return slot === "statement" ? [...ranked, ...statementSnippets] : ranked;
}

const selectFrom = snippetCompletion("SELECT * FROM ${0}", { label: "SELECT * FROM", type: "snippet", boost: -2 });
const countFrom = snippetCompletion("SELECT COUNT(*) FROM ${0}", { label: "SELECT COUNT(*) FROM", type: "snippet", boost: -2 });
export const statementSnippets = [
  selectFrom, countFrom,
  snippetCompletion("SELECT ${1:*} FROM ${2:table_name} WHERE ${3:condition}${0}",
    { label: "SELECT … FROM … WHERE", type: "snippet", boost: -2 }),
  snippetCompletion("WITH ${1:cte} AS (\n\tSELECT ${2:*} FROM ${3:table_name}\n)\nSELECT * FROM ${1:cte}${0}",
    { label: "WITH … AS", type: "snippet", boost: -2 }),
];
const caseWhen = snippetCompletion("CASE WHEN ${1:condition} THEN ${2:value} ELSE ${3:NULL} END${0}",
  { label: "CASE WHEN … END", type: "snippet", boost: -4 });

export function continueSqlCompletion(item: Completion) {
  return item.type === "operator" || item.type === "namespace" ||
    (item.type === "function" && typeof item.apply === "function") ||
    item === selectFrom || item === countFrom || item.apply === insertKeyword;
}

export function expressionCompletions(functions: ReadonlyMap<string, string[]>) {
  const calls: Completion[] = [];
  const aggregates: Completion[] = [];
  for (const [label, params] of functions) {
    const item = snippetCompletion(label + "(${0})", {
      label, detail: "(" + params.join(", ") + ")", type: "function", boost: label === "COUNT" ? -1 : -3,
    });
    if (label in aggregate || label === "STRING_AGG" || label === "GROUP_CONCAT") aggregates.push(item);
    else calls.push(item);
  }
  const values = ["NULL", "TRUE", "FALSE", "CURRENT_DATE", "CURRENT_TIMESTAMP"].map((label) => sqlKeyword(label, "keyword"));
  const modifiers = ["DISTINCT", "ALL"].map((label) => sqlKeyword(label, "keyword"));
  return (result: SqlContextResult, following: string): CompletionResult => {
    const { expression } = result;
    if (!expression) return result;
    if (expression === "wildcard") return { ...result, options: [sqlKeyword("FROM", "keyword")] };
    const options = [...result.options];
    if (expression === "select" || expression === "count") {
      options.push({ label: "*", type: "text", boost: expression === "count" ? 4 : -1 }, ...modifiers);
    }
    const projection = expression === "select" || expression === "projection";
    options.push(...values, caseWhen, ...calls);
    if (projection) options.push(...aggregates);
    // Editing the name of an existing call must preserve the argument list.
    return { ...result, options: following === "("
      ? options.map((item) => item.type === "function" ? { ...item, apply: item.label } : item)
      : options };
  };
}
