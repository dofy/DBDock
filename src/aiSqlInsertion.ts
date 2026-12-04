import type { Text } from "@codemirror/state";
import type { Kind } from "./api";
import { selectedOrCurrentStatement, sqlDialect, type StatementRange } from "./sqlStatement.ts";

export interface SqlDraft { sql: string; summary: string }
type Edit = { from: number; to?: number; insert: string };

function header(summary: string) {
  // Keep the description inside one SQL line comment in every supported dialect.
  const chars = Array.from(summary.replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim());
  return "-- " + (chars.length > 120 ? chars.slice(0, 119).join("") + "…" : chars.join(""));
}

function isComment(node: { name: string }) {
  return node.name === "LineComment" || node.name === "BlockComment";
}

// Place the delimiter before any trailing comment, including an end-of-line comment.
function missingTerminator(sql: string, kind: Kind) {
  let last = sqlDialect(kind).language.parser.parse(sql).topNode.lastChild;
  while (last && isComment(last)) last = last.prevSibling;
  return last?.name === "Statement" && last.lastChild?.name !== ";" ? last.to : null;
}

export function standaloneDraft(draft: SqlDraft, kind: Kind) {
  const sql = draft.sql.trim();
  const end = missingTerminator(sql, kind);
  return header(draft.summary) + "\n" + (end === null ? sql : sql.slice(0, end) + ";" + sql.slice(end));
}

function afterInlineComments(doc: Text, end: number, kind: Kind) {
  const tail = doc.sliceString(end);
  if (!/^[ \t]*(?:--|\/\*|#)/.test(tail)) return end;
  let offset = 0;
  for (let node = sqlDialect(kind).language.parser.parse(tail).topNode.firstChild; node && isComment(node); node = node.nextSibling) {
    if (!/^[ \t]*$/.test(tail.slice(offset, node.from))) break;
    if (node.name === "BlockComment" && !tail.slice(node.from, node.to).endsWith("*/")) return null;
    offset = node.to;
  }
  return end + offset;
}

export function currentQueryInsertion(doc: Text, kind: Kind, { from, to }: StatementRange, draft: SqlDraft) {
  const statement = selectedOrCurrentStatement(doc, from, from, kind);
  const changes: Edit[] = [];
  if (from !== to) {
    // Put the header before the enclosing statement, even for a selection
    // inside an identifier or literal. Both changes are a single undo step.
    const start = typeof statement === "object" ? Math.min(from, statement.from) : statement === "ambiguous" ? 0 : from;
    const padding = doc.sliceString(doc.lineAt(start).from, start);
    const note = (padding.trim() ? "\n" : "") + header(draft.summary) + "\n" + (padding.trim() ? "" : padding);
    changes.push({ from: start, insert: note }, { from, to, insert: draft.sql });
    return { changes, cursor: from + note.length + draft.sql.length };
  }
  if (statement === "ambiguous") return null;

  let at = from;
  if (typeof statement === "object" && from > statement.from) {
    const end = afterInlineComments(doc, statement.to, kind);
    if (end === null) return null;
    at = end;
  } else if (statement === "empty") {
    const token = sqlDialect(kind).language.parser.parse(doc.toString()).resolveInner(from, -1);
    if (isComment(token) && from > token.from) {
      if (token.name === "BlockComment" && !doc.sliceString(token.from, token.to).endsWith("*/")) return null;
      at = token.to;
    }
  }
  const delimiter = missingTerminator(doc.sliceString(0, at), kind);
  if (delimiter !== null) changes.push({ from: delimiter, insert: ";" });
  const line = doc.lineAt(at);
  const before = doc.sliceString(line.from, at).trim() ? "\n" : "";
  const after = doc.sliceString(at, line.to).trim() ? "\n" : "";
  const block = before + standaloneDraft(draft, kind);
  changes.push({ from: at, insert: block + after });
  return { changes, cursor: at + Number(delimiter !== null) + block.length };
}
