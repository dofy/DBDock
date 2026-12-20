import type { Kind, PlanMode } from "./api";

export interface SqlErrorLocation {
  /** 1-based line number within the executed SQL text. */
  line: number;
  /** Optional 1-based column number (Unicode code points) within that line. */
  column?: number;
  /** Optional 0-based UTF-16 offset within the executed SQL text (when derived from character position). */
  utf16Offset?: number;
}

export interface ParseSqlErrorOptions {
  kind?: Kind;
  executedSql?: string;
  planMode?: PlanMode;
}

/**
 * Exact EXPLAIN prefix length prepended by `src-tauri/src/sql_plan.rs:plan_sql`.
 */
export function planPrefixLength(kind: Kind | undefined, mode: PlanMode | undefined): number {
  if (!kind || !mode) return 0;
  if (kind === "postgres") {
    return mode === "analyze"
      ? "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ".length
      : "EXPLAIN (FORMAT JSON) ".length;
  }
  if (kind === "mysql") {
    return mode === "analyze"
      ? "EXPLAIN ANALYZE FORMAT=TREE ".length
      : "EXPLAIN FORMAT=JSON ".length;
  }
  if ((kind === "sqlite" || kind === "d1") && mode === "explain") {
    return "EXPLAIN QUERY PLAN ".length;
  }
  return 0;
}

function codePointLength(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

/**
 * Compute 1-based line, 1-based column, and 0-based UTF-16 offset from a
 * 1-based Unicode character (code point) position in `text`.
 * Returns `undefined` when `position` falls outside `[1, codePointCount + 1]`.
 */
export function lineColumnFromPosition(text: string, position: number): SqlErrorLocation | undefined {
  if (!Number.isFinite(position) || position < 1) return undefined;
  const targetIndex = Math.floor(position) - 1;
  let codePoints = 0;
  let utf16Offset = 0;
  let line = 1;
  let column = 1;

  for (const ch of text) {
    if (codePoints === targetIndex) {
      return { line, column, utf16Offset };
    }
    codePoints++;
    utf16Offset += ch.length;
    if (ch === "\n") {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  if (codePoints === targetIndex) {
    return { line, column, utf16Offset };
  }
  return undefined;
}

function lineColumnAtUtf16Offset(text: string, targetUtf16: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(targetUtf16, text.length));
  let line = 1;
  let column = 1;
  let idx = 0;
  for (const ch of text) {
    if (idx >= clamped) break;
    idx += ch.length;
    if (ch === "\n") {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return { line, column };
}

/**
 * Replace the contents of quoted literals/identifiers ('...', "...", `...`)
 * with spaces while preserving string length and newline positions so user SQL
 * snippets or column names (e.g. `near 'line 1'`, `column "position 2"`) can
 * never spoof driver diagnostic locations.
 *
 * Escaping follows SQL dialect rules:
 * - Double-quoted identifiers (`"..."`) and backtick identifiers (`` `...` ``)
 *   NEVER treat backslash `\` as an escape (only doubled quotes `""` / `` `` ``),
 *   so PostgreSQL identifiers ending with `\` (e.g. `"foo\"`) close accurately
 *   and never swallow subsequent diagnostic lines like `Position: 8`.
 * - Single-quoted strings (`'...'`) allow `\'` only for MySQL/unknown dialects;
 *   PostgreSQL/SQLite/D1 use SQL-standard doubled `''`.
 */
function stripQuotedLiterals(text: string, kind?: Kind): string {
  let out = "";
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    const isContraction = ch === "'"
      && i > 0 && /[A-Za-z]/.test(text[i - 1])
      && i + 1 < len && /[A-Za-z]/.test(text[i + 1]);
    if ((ch === "'" || ch === '"' || ch === "`") && !isContraction) {
      const quote = ch;
      const allowBackslash = quote === "'" && (kind === "mysql" || kind === undefined);
      out += " ";
      i++;
      while (i < len) {
        const cur = text[i];
        if (allowBackslash && cur === "\\" && i + 1 < len) {
          out += text[i + 1] === "\n" ? " \n" : "  ";
          i += 2;
          continue;
        }
        if (cur === quote) {
          if (i + 1 < len && text[i + 1] === quote) {
            out += "  ";
            i += 2;
            continue;
          }
          out += " ";
          i++;
          break;
        }
        out += cur === "\n" ? "\n" : " ";
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Extract the leading MySQL / MariaDB / SQLx error number and/or SQLSTATE header
 * (e.g. `error returned from database: 1054 (42S22): ...`, `ERROR 1064 (42000): ...`,
 * `Error Code: 1054. ...`) so the authoritative leading error code takes precedence
 * over any numbers or SQLSTATE strings embedded later inside user identifiers.
 */
function extractLeadingMysqlHeader(errorText: string): { errno?: string; sqlstate?: string } | null {
  const match = errorText.match(
    /^\s*(?:(?:error\s+returned\s+from\s+database|database\s+error|mysql\s+error|mariadb\s+error|error\s+code|error)\s*:?\s*)*(?:(\d{4})\s*(?:\(([0-9A-Z]{5})\))?|\(([0-9A-Z]{5})\))(?:\s*[:.\-]|(?=\s|$))/i,
  );
  if (!match) return null;
  const errno = match[1];
  const sqlstate = (match[2] ?? match[3])?.toUpperCase();
  if (!errno && !sqlstate) return null;
  return { errno, sqlstate };
}

function looksLikeMysqlSyntaxError(errorText: string): boolean {
  const header = extractLeadingMysqlHeader(errorText);
  if (header) {
    if (header.errno === "1064" || header.sqlstate === "42000") return true;
    if (header.errno && header.errno !== "1064") return false;
    if (header.sqlstate && header.sqlstate !== "42000") return false;
  }
  return /\b1064\b|\b42000\b|your (?:MySQL|MariaDB) server version|error in your SQL syntax/i.test(errorText);
}

function isMysqlUnknownColumnError(errorText: string, kind?: Kind): boolean {
  if (kind !== undefined && kind !== "mysql") return false;
  const header = extractLeadingMysqlHeader(errorText);
  if (header) {
    if (header.errno === "1054" || header.sqlstate === "42S22") return true;
    if (header.errno === "1064" || header.sqlstate === "42000") return false;
  }
  if (/^\s*(?:(?:error\s+returned\s+from\s+database|database\s+error|mysql\s+error|mariadb\s+error|error)\s*:?\s*)*Unknown column\b/i.test(errorText)) {
    return true;
  }
  return (/\b1054\b|\b42S22\b/i.test(errorText) || /\bUnknown column\b/i.test(errorText))
    && !looksLikeMysqlSyntaxError(errorText);
}

/**
 * True when a generic `at line N` in `errorText` is likely a PostgreSQL C server
 * source line (from `sqlx-postgres` Display formatting) rather than a SQL line.
 * Never misclassifies MySQL/SQLite/D1 errors wrapped by SQLx's common
 * `error returned from database: 1064 (42000): ... at line N` prefix.
 */
function shouldRejectBareLineForDialect(errorText: string, kind?: Kind): boolean {
  if (/postgres\/src\/|\.[chl]:\d+/i.test(errorText)) return true;
  if (kind === "postgres") return true;
  if (kind === "mysql" || kind === "sqlite" || kind === "d1") return false;
  // Unknown dialect: reject generic SQLx `error returned from database:` only when it
  // does not look like a MySQL/MariaDB SQL syntax error.
  if (/error returned from database:/i.test(errorText)) {
    return !looksLikeMysqlSyntaxError(errorText);
  }
  return false;
}

/**
 * Parse a reliable 1-based SQL error location from database driver diagnostics.
 * - Rejects known location-less MySQL 1054 (`Unknown column '...' in '...'`) errors
 *   outright regardless of apostrophes, newlines, or SQL-like text inside column names.
 * - Isolates PostgreSQL echoed SQL lines (`LINE N: <sql>` + optional `^` caret line)
 *   before running generic `character`/`line` metadata scans so comments or unquoted
 *   words inside echoed SQL (e.g. `-- character 2`) never spoof error positions.
 * - Masks quoted SQL snippets/identifiers using SQL dialect quote rules so `"foo\"`
 *   in PostgreSQL never swallows a following `Position: N` line.
 * - Rejects PostgreSQL/SQLx server C source lines (`at line 1244`) while preserving
 *   SQLx-wrapped MySQL syntax errors (`error returned from database: 1064 (42000): ... at line N`).
 * - Rejects invalid (`< 1`) or out-of-range lines/columns instead of clamping.
 */
export function parseSqlErrorLocation(
  errorText: string,
  options?: string | ParseSqlErrorOptions,
): SqlErrorLocation | undefined {
  if (!errorText) return undefined;
  const opts: ParseSqlErrorOptions = typeof options === "string" ? { executedSql: options } : (options ?? {});
  const { kind, executedSql, planMode } = opts;
  const executedLines = executedSql !== undefined ? executedSql.split("\n") : undefined;
  const inLineRange = (line: number) => line >= 1 && (executedLines === undefined || line <= executedLines.length);

  // 0a. MySQL 1054 / Unknown column errors never carry a SQL line or position.
  if (isMysqlUnknownColumnError(errorText, kind)) {
    return undefined;
  }

  const sanitizedFull = stripQuotedLiterals(errorText, kind);
  const rawLines = errorText.split("\n");
  const sanitizedLines = sanitizedFull.split("\n");

  // Partition raw lines into:
  // - echoed PG SQL snippets (`LINE N: <echoed sql>` + optional `^` caret line)
  // - diagnostic metadata lines (everything outside echoed SQL snippets)
  // Re-sanitize `metaRawLines` independently so an unterminated quote inside an
  // echoed `LINE N:` snippet can never leak into a following `Position: N` line.
  const pgSnippets: Array<{ prefix: string; line: number; caretLine?: string }> = [];
  const metaRawLines: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];
    const sanLine = sanitizedLines[i] ?? "";
    const rawMatch = rawLine.match(/^([ \t]*LINE[ \t]+(\d+):[ \t]?)/);
    const sanMatch = sanLine.match(/^([ \t]*LINE[ \t]+(\d+):[ \t]?)/);
    if (rawMatch && sanMatch) {
      let caretLine: string | undefined;
      if (i + 1 < rawLines.length && /^[ \t]*\^[ \t]*$/.test(rawLines[i + 1])) {
        caretLine = rawLines[i + 1];
        i++;
      }
      pgSnippets.push({ prefix: rawMatch[1], line: Number(rawMatch[2]), caretLine });
      continue;
    }
    metaRawLines.push(rawLine);
  }

  const metaSanitized = stripQuotedLiterals(metaRawLines.join("\n"), kind);
  const metaSanitizedLines = metaSanitized.split("\n");

  // 0b. Trusted MySQL/MariaDB trailing syntax error location ("... near '...' at line N").
  // Prioritize this before generic patterns so quoted fragments like `near 'line 1'`
  // or `near 'position 1'` can never steal or distort the real trailing line number.
  if ((kind === "mysql" || kind === undefined) && looksLikeMysqlSyntaxError(metaSanitized)) {
    const mysqlEndLine = errorText.match(/\bat\s+line\s+(\d+)\s*$/i);
    if (mysqlEndLine) {
      const line = Number(mysqlEndLine[1]);
      return inLineRange(line) ? { line } : undefined;
    }
  }

  // 1. Standalone metadata line `Position: N` (highest trust; outside echoed SQL & quotes).
  if (executedSql !== undefined) {
    for (const sanLine of metaSanitizedLines) {
      const standalonePos = sanLine.match(/^[ \t]*position[ \t]*:[ \t]*(\d+)[ \t]*$/i);
      if (standalonePos) {
        const rawPos = Number(standalonePos[1]);
        const adjustedPos = rawPos - planPrefixLength(kind, planMode);
        return lineColumnFromPosition(executedSql, adjustedPos);
      }
    }
  }

  // 2. Explicit character/position offset in diagnostic metadata lines ONLY
  // (echoed SQL lines like `LINE 2: ... -- character 2` are already excluded).
  if (executedSql !== undefined) {
    const posMatch = metaSanitized.match(/(?:\bposition\s*:\s*(\d+)|\bat\s+(?:character|position)\s+(\d+)|\bcharacter\s*[: ]\s*(\d+))\b/i);
    if (posMatch) {
      const rawPos = Number(posMatch[1] ?? posMatch[2] ?? posMatch[3]);
      const adjustedPos = rawPos - planPrefixLength(kind, planMode);
      return lineColumnFromPosition(executedSql, adjustedPos);
    }
  }

  // 3. Explicit psql/PostgreSQL SQL line snippet (`LINE N: <sql>` + optional `^` caret line).
  for (const snippet of pgSnippets) {
    if (!inLineRange(snippet.line)) return undefined;
    if (snippet.caretLine) {
      const caretCol = codePointLength(snippet.caretLine) - codePointLength(snippet.prefix);
      if (caretCol >= 1) {
        const targetLineText = executedLines?.[snippet.line - 1];
        if (targetLineText === undefined || caretCol <= codePointLength(targetLineText)) {
          return { line: snippet.line, column: caretCol };
        }
      }
    }
    return { line: snippet.line };
  }

  // 4. Explicit "line N, column M" / "line N, col M" (diagnostic metadata outside quotes)
  const explicitLineCol = metaSanitized.match(/\bline\s+(\d+)\s*,\s*col(?:umn)?\s+(\d+)\b/i);
  if (explicitLineCol) {
    const line = Number(explicitLineCol[1]);
    const column = Number(explicitLineCol[2]);
    if (!inLineRange(line) || column < 1) return undefined;
    return { line, column };
  }

  // 5. Tight "line N:M" (diagnostic metadata outside quotes)
  const tightLineCol = metaSanitized.match(/\bline\s+(\d+):(\d+)\b/i);
  if (tightLineCol) {
    const line = Number(tightLineCol[1]);
    const column = Number(tightLineCol[2]);
    if (!inLineRange(line) || column < 1) return undefined;
    return { line, column };
  }

  // 6. Reject PostgreSQL / SQLx server C source lines ("... at line 1244")
  if (shouldRejectBareLineForDialect(metaSanitized, kind)) {
    return undefined;
  }

  // 7. MySQL / SQLite / generic "at line N" / "on line N" (diagnostic metadata outside quotes; prefer trailing)
  const lineMatches = Array.from(metaSanitized.matchAll(/\b(?:at|on)\s+line\s+(\d+)\b/gi));
  if (lineMatches.length) {
    const line = Number(lineMatches[lineMatches.length - 1][1]);
    return inLineRange(line) ? { line } : undefined;
  }

  return undefined;
}

/**
 * Map a relative SQL error location (within an executed statement `[rangeFrom, rangeTo]`
 * in `docText`) to an absolute 1-based line, optional column, and 0-based UTF-16 offset.
 * Returns `undefined` if the document has changed since execution or the target line/column
 * falls outside the executed slice (never clamping into an adjacent statement).
 */
export function resolveDocumentErrorLocation(
  docText: string,
  location: SqlErrorLocation,
  rangeFrom = 0,
  rangeTo = docText.length,
  executedDocSnapshot?: string,
): { line: number; column?: number; offset: number } | undefined {
  if (executedDocSnapshot !== undefined && docText !== executedDocSnapshot) return undefined;
  if (rangeFrom < 0 || rangeTo < rangeFrom || rangeTo > docText.length) return undefined;

  if (location.utf16Offset !== undefined) {
    const offset = rangeFrom + location.utf16Offset;
    // Allow offset === rangeTo only when pointing at true document EOF (never start of an adjacent statement).
    const maxOffset = rangeTo === docText.length ? rangeTo : Math.max(rangeFrom, rangeTo - 1);
    if (offset < rangeFrom || offset > maxOffset) return undefined;
    const abs = lineColumnAtUtf16Offset(docText, offset);
    return {
      line: abs.line,
      column: location.column !== undefined ? abs.column : undefined,
      offset,
    };
  }

  const slice = docText.slice(rangeFrom, rangeTo);
  const sliceLines = slice.split("\n");
  if (location.line < 1 || location.line > sliceLines.length) return undefined;

  let sliceUtf16Offset = 0;
  for (let i = 0; i < location.line - 1; i++) {
    sliceUtf16Offset += sliceLines[i].length + 1;
  }

  if (location.column !== undefined) {
    if (!Number.isFinite(location.column) || location.column < 1) return undefined;
    const lineText = sliceLines[location.line - 1];
    const lineCpLen = codePointLength(lineText);
    const atTrueDocEof = location.line === sliceLines.length && rangeTo === docText.length;
    const maxValidCol = atTrueDocEof ? lineCpLen + 1 : lineCpLen;
    if (location.column > maxValidCol) return undefined;

    let col = 1;
    let extraUtf16 = 0;
    for (const ch of lineText) {
      if (col >= location.column) break;
      col++;
      extraUtf16 += ch.length;
    }
    sliceUtf16Offset += extraUtf16;
  }

  const offset = rangeFrom + sliceUtf16Offset;
  const maxOffset = rangeTo === docText.length ? rangeTo : Math.max(rangeFrom, rangeTo - 1);
  if (offset < rangeFrom || offset > maxOffset) return undefined;

  const abs = lineColumnAtUtf16Offset(docText, offset);
  return {
    line: abs.line,
    column: location.column !== undefined ? abs.column : undefined,
    offset,
  };
}
