import { Text } from "@codemirror/state";
import type { Kind } from "./api";
import { groupTokens, lexerTokens, word } from "./sqlCompletionScope.ts";
import { sqlDialect } from "./sqlStatement.ts";

// Show the actual outer clauses, independent of the model's description.
// Keep nested expressions, quoted identifiers and strings as a single unit.
export function reviewClauses(sql: string, kind: Kind): string[] {
  const tokens = groupTokens(lexerTokens(Text.of(sql.split("\n")), sqlDialect(kind), kind), sql.length);
  if (tokens[tokens.length - 1]?.text === ";") tokens.pop();
  if (tokens.some(t => t.text === ";") || !["SELECT", "WITH"].includes(word(tokens[0]))) return [];
  const first = tokens.findIndex(t => word(t) === "SELECT");
  if (first < 0) return [];
  const boundaries = new Set(["FROM", "JOIN", "WHERE", "HAVING", "LIMIT", "FETCH", "OFFSET", "WINDOW"]);
  const joins = new Set(["LEFT", "RIGHT", "FULL", "INNER", "OUTER", "CROSS", "NATURAL"]);
  const starts = [first];
  for (let i = first + 1; i < tokens.length; i++) {
    const key = word(tokens[i]);
    if (["SELECT", "UNION", "INTERSECT", "EXCEPT"].includes(key)) return [];
    if (!boundaries.has(key) && !(["GROUP", "ORDER"].includes(key) && word(tokens[i + 1]) === "BY")) continue;
    let start = i;
    if (key === "JOIN") while (joins.has(word(tokens[start - 1]))) start--;
    starts.push(start);
  }
  return starts.map((start, i) => {
    const end = (starts[i + 1] ?? tokens.length) - 1;
    return sql.slice(tokens[start].from, tokens[end].to);
  });
}
