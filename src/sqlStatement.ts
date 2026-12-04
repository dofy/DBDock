import { MySQL, PostgreSQL, SQLite, SQLDialect } from "@codemirror/lang-sql";
import type { Text } from "@codemirror/state";
import type { Kind } from "./api";

const mysqlEscaped = SQLDialect.define({ ...MySQL.spec, backslashEscapes: true });
const postgresEscaped = SQLDialect.define({ ...PostgreSQL.spec, backslashEscapes: true });

export function sqlDialect(kind: Kind) {
  return kind === "mysql" ? MySQL : kind === "postgres" ? PostgreSQL : SQLite;
}

export type StatementRange = { from: number; to: number };
type Target = StatementRange | "empty" | "ambiguous";

function statements(doc: string, dialect: SQLDialect, kind: Kind): StatementRange[] | null {
  const ranges: StatementRange[] = [];
  const tree = dialect.language.parser.parse(doc);
  let ambiguousComment = false;
  if (kind !== "postgres") {
    tree.iterate({ enter(node) {
      if (node.name !== "BlockComment") return;
      const comment = doc.slice(node.from, node.to);
      // The highlighter accepts nested comments, but SQLite and MySQL end at the first closing marker.
      if (comment.indexOf("/*", 2) >= 0 || (kind === "mysql" && /^\/\*(?:!|M!)/i.test(comment))) ambiguousComment = true;
    } });
  }
  if (ambiguousComment) return null;
  const cursor = tree.cursor();
  for (let more = cursor.firstChild(); more; more = cursor.nextSibling()) {
    const from = cursor.from;
    const to = cursor.to;
    if (cursor.name !== "Statement") continue;

    // The editor grammar highlights these bodies but does not parse their internal boundaries.
    const words: string[] = [];
    let hasSql = false;
    if (cursor.firstChild()) {
      do {
        const token = cursor.type.name;
        if (token === "LineComment" || token === "BlockComment" || token === ";") continue;
        hasSql = true;
        words.push(token === "Keyword" || token === "Identifier" ? doc.slice(cursor.from, cursor.to).toUpperCase() : "");
      } while (cursor.nextSibling());
      cursor.parent();
    }

    const command = words.join(" ");
    if (kind === "mysql" && /^(?:DELIMITER\b|CREATE\b.*\b(?:PROCEDURE|FUNCTION|TRIGGER|EVENT)\b.*\bBEGIN\b|BEGIN\s+NOT\s+ATOMIC\b)/.test(command)) return null;
    if (kind === "postgres" && /^(?:CREATE\b.*\bBEGIN\s+ATOMIC\b|CREATE\s+(?:OR\s+REPLACE\s+)?RULE\b|COPY\b.*\bFROM\s+STDIN\b)/.test(command)) return null;
    if ((kind === "sqlite" || kind === "d1") && /^(?:EXPLAIN (?:QUERY PLAN )?)?CREATE (?:TEMP(?:ORARY)? )?TRIGGER\b/.test(command)) {
      // SQLite ends a trigger body with a standalone END following its last inner semicolon.
      let end = -1;
      while (cursor.nextSibling()) {
        if (cursor.name !== "Statement") continue;
        const tokens = [];
        for (let token = cursor.node.firstChild; token; token = token.nextSibling) {
          if (token.name !== "LineComment" && token.name !== "BlockComment" && token.name !== ";") tokens.push(token);
        }
        if (tokens.length === 1 && /^END$/i.test(doc.slice(tokens[0].from, tokens[0].to))) {
          end = cursor.to;
          break;
        }
      }
      if (end < 0) return null;
      ranges.push({ from, to: end });
      continue;
    }
    if (hasSql) ranges.push({ from, to });
  }
  return ranges;
}

function atCursor(doc: string, ranges: StatementRange[], position: number): StatementRange | undefined {
  let low = 0, high = ranges.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (ranges[middle].to <= position) low = middle + 1;
    else high = middle;
  }
  const next = ranges[low], previous = ranges[low - 1];
  if (next && next.from <= position) return next;
  const inPadding = position === doc.length || /[\t \r\n]/.test(doc[position]);
  if (!inPadding) return undefined;
  // Indentation belongs to the next statement, same-line trailing space to the previous one.
  if (previous && /^[\t ]*$/.test(doc.slice(previous.to, position))) return previous;
  return next && /^[\t ]*$/.test(doc.slice(position, next.from)) ? next : undefined;
}

function indexStatements(doc: string, kind: Kind): (position: number) => Target {
  // MySQL accepts a control character after --, while the editor expects a space.
  if (kind === "mysql" && /--[\x00-\x1f\x7f]/.test(doc)) return () => "ambiguous";
  if (kind === "postgres" && /\$[a-z_0-9\u0080-\uffff]*[\u0080-\uffff][a-z_0-9\u0080-\uffff]*\$/i.test(doc)) {
    // PostgreSQL accepts non-ASCII dollar tags that the editor grammar does not recognize.
    return () => "ambiguous";
  }
  const dialect = sqlDialect(kind);
  const ranges = statements(doc, dialect, kind);
  if (!ranges) return () => "ambiguous";
  const escaped = doc.includes("\\") && (kind === "mysql" || kind === "postgres")
    ? statements(doc, kind === "mysql" ? mysqlEscaped : postgresEscaped, kind) : undefined;
  if (escaped === null) return () => "ambiguous";
  return position => {
    const current = atCursor(doc, ranges, position);
    if (escaped) {
      // The two session escape modes must agree before we infer an execution boundary.
      const alternative = atCursor(doc, escaped, position);
      if (alternative?.from !== current?.from || alternative?.to !== current?.to) return "ambiguous";
    }
    return current ?? "empty";
  };
}

// CodeMirror documents are immutable. Cursor moves and Run share the parsed boundaries.
const indexes = new WeakMap<Text, { kind: Kind; at: (position: number) => Target }>();

export function selectedOrCurrentStatement(doc: Text | string, from: number, to: number, kind: Kind): Target {
  if (from !== to) {
    const selection = typeof doc === "string" ? doc.slice(from, to) : doc.sliceString(from, to);
    const trimmed = selection.trimStart();
    return trimmed.length ? { from: to - trimmed.length, to: from + selection.trimEnd().length } : "empty";
  }
  if (typeof doc === "string") return indexStatements(doc, kind)(from);
  let index = indexes.get(doc);
  if (index?.kind !== kind) {
    index = { kind, at: indexStatements(doc.toString(), kind) };
    indexes.set(doc, index);
  }
  return index.at(from);
}
