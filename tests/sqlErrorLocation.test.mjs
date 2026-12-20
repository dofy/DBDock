import { test } from "node:test";
import assert from "node:assert/strict";
import { lineColumnFromPosition, parseSqlErrorLocation, resolveDocumentErrorLocation } from "../src/sqlErrorLocation.ts";

test("rejects PostgreSQL/SQLx server C source line numbers while preserving SQLx-wrapped MySQL errors", () => {
  const executed = "SELECT id\nFORM users;";
  // SQLx Display appends PostgreSQL server C source line (`at line 1244`), NOT SQL line.
  assert.equal(
    parseSqlErrorLocation('error returned from database: syntax error at or near "FORM" at line 1244', { kind: "postgres", executedSql: executed }),
    undefined,
  );
  assert.equal(
    parseSqlErrorLocation('syntax error at or near "FORM" at line 1244', { kind: "postgres", executedSql: executed }),
    undefined,
  );
  assert.equal(
    parseSqlErrorLocation("postgres/src/backend/parser/scan.l:1244 at line 1244", { executedSql: executed }),
    undefined,
  );
  // Out-of-bounds line on MySQL must return undefined instead of clamping to document end.
  assert.equal(
    parseSqlErrorLocation("You have an error in your SQL syntax near 'x' at line 99", { kind: "mysql", executedSql: executed }),
    undefined,
  );

  // Real SQLx-wrapped MySQL syntax error on a mid-line selection must still resolve accurately.
  const doc = "SELECT 1;   SELECT FORM users;SELECT 3;";
  const from = doc.indexOf("SELECT FORM");
  const to = doc.indexOf("SELECT 3;");
  const slice = doc.slice(from, to);
  const wrappedMysql = "error returned from database: 1064 (42000): You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'FORM users' at line 1";
  const mysqlLoc = parseSqlErrorLocation(wrappedMysql, { kind: "mysql", executedSql: slice });
  assert.deepEqual(mysqlLoc, { line: 1 });
  assert.deepEqual(
    resolveDocumentErrorLocation(doc, mysqlLoc, from, to, doc),
    { line: 1, column: undefined, offset: from },
  );
});

test("rejects out-of-bounds or zero columns instead of clamping into adjacent statements", () => {
  const doc = "SELECT 1;   SELECT FORM users;SELECT 3;";
  const from = doc.indexOf("SELECT FORM"); // 12
  const to = doc.indexOf("SELECT 3;"); // 30
  const slice = doc.slice(from, to);

  // Column 999 must be rejected, NEVER clamped to offset 30 (start of SELECT 3;).
  const hugeCol = parseSqlErrorLocation("syntax error at line 1, column 999", { kind: "sqlite", executedSql: slice });
  assert.equal(resolveDocumentErrorLocation(doc, hugeCol, from, to, doc), undefined);

  // Column 0 is invalid and must be rejected outright rather than downgraded.
  assert.equal(
    parseSqlErrorLocation("syntax error at line 1, column 0", { kind: "sqlite", executedSql: slice }),
    undefined,
  );

  // Column exceeding a short line length must also be rejected at resolution time.
  const fourLines = "SELECT 1\nFROM a\nJOIN b\nWHERE c = 1";
  const parsedOutOfLine = parseSqlErrorLocation("syntax error at line 2, column 15 near token", { kind: "sqlite", executedSql: fourLines });
  assert.equal(resolveDocumentErrorLocation(fourLines, parsedOutOfLine, 0, fourLines.length, fourLines), undefined);

  // Valid in-bounds column resolves accurately.
  const validCol = parseSqlErrorLocation("syntax error at line 1, column 8", { kind: "sqlite", executedSql: slice });
  assert.deepEqual(
    resolveDocumentErrorLocation(doc, validCol, from, to, doc),
    { line: 1, column: 20, offset: from + 7 },
  );
});

test("never mistakes numeric SQL snippets after LINE N: for a column number and supports caret lines", () => {
  const doc = "SELECT 0;\nSELECT\n123 + FORM x;";
  const from = doc.indexOf("SELECT\n");
  const to = doc.length;
  const slice = doc.slice(from, to);

  // Without caret: must land at line 2 start (offset 17), never treat `123` as column 123.
  const noCaret = parseSqlErrorLocation('ERROR: syntax error at or near "FORM"\nLINE 2: 123 + FORM x;', { kind: "postgres", executedSql: slice });
  assert.deepEqual(noCaret, { line: 2 });
  assert.deepEqual(
    resolveDocumentErrorLocation(doc, noCaret, from, to, doc),
    { line: 3, column: undefined, offset: doc.indexOf("123 + FORM x;") },
  );

  // With caret beneath FORM: lands cleanly at FORM (column 7, offset 23).
  const withCaret = parseSqlErrorLocation(
    'ERROR: syntax error at or near "FORM"\nLINE 2: 123 + FORM x;\n              ^',
    { kind: "postgres", executedSql: slice },
  );
  assert.deepEqual(withCaret, { line: 2, column: 7 });
  const resolved = resolveDocumentErrorLocation(doc, withCaret, from, to, doc);
  assert.deepEqual(resolved, { line: 3, column: 7, offset: doc.indexOf("FORM x;") });
  assert.equal(doc.slice(resolved.offset, resolved.offset + 4), "FORM");
});

test("parses tight line:col, Unicode PostgreSQL Position, EXPLAIN prefix, and disables stale jump", () => {
  const fourLines = "SELECT 1\nFROM a\nJOIN b\nWHERE c = 1";
  assert.deepEqual(
    parseSqlErrorLocation("parse error on line 4:9", { kind: "sqlite", executedSql: fourLines }),
    { line: 4, column: 9 },
  );
  assert.equal(
    parseSqlErrorLocation("ERROR: duplicate key value violates unique constraint", { kind: "postgres", executedSql: fourLines }),
    undefined,
  );

  // Unicode emoji: 1-based code point 12 -> UTF-16 offset 12 ("FORM").
  const emojiSql = "SELECT '🙂'\nFORM users;";
  const emojiLoc = parseSqlErrorLocation('ERROR: syntax error at or near "FORM"\nPosition: 12', { kind: "postgres", executedSql: emojiSql });
  assert.deepEqual(emojiLoc, { line: 2, column: 1, utf16Offset: 12 });
  assert.deepEqual(
    resolveDocumentErrorLocation(emojiSql, emojiLoc, 0, emojiSql.length, emojiSql),
    { line: 2, column: 1, offset: 12 },
  );

  // EXPLAIN (FORMAT JSON) prefix (22 chars): Position 33 -> SQL offset 10 ("FORM").
  const planSql = "SELECT id\nFORM users;";
  const planLoc = parseSqlErrorLocation("ERROR: syntax error\nPosition: 33", {
    kind: "postgres",
    executedSql: planSql,
    planMode: "explain",
  });
  assert.deepEqual(planLoc, { line: 2, column: 1, utf16Offset: 10 });
  assert.deepEqual(
    resolveDocumentErrorLocation(planSql, planLoc, 0, planSql.length, planSql),
    { line: 2, column: 1, offset: 10 },
  );

  // Edited document disables stale jump.
  assert.equal(resolveDocumentErrorLocation("-- added\n" + planSql, planLoc, 0, planSql.length, planSql), undefined);
  assert.equal(lineColumnFromPosition(planSql, 999), undefined);
});

test("ignores quoted pseudo-locations in MySQL near/1054 and PostgreSQL identifiers", () => {
  const doc = "SELECT '前'; SELECT 1\nFROM line 1;";
  const from = doc.indexOf("SELECT 1");
  const to = doc.length;
  const slice = doc.slice(from, to);
  const line2Offset = doc.indexOf("FROM line 1;");

  // MySQL 1064: near 'line 1' at line 2 -> must resolve to line 2 (offset 21), NOT line 1 (offset 12).
  const mysqlNearLine = "error returned from database: 1064 (42000): You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'line 1' at line 2";
  const locNearLine = parseSqlErrorLocation(mysqlNearLine, { kind: "mysql", executedSql: slice });
  assert.deepEqual(locNearLine, { line: 2 });
  assert.deepEqual(
    resolveDocumentErrorLocation(doc, locNearLine, from, to, doc),
    { line: 2, column: undefined, offset: line2Offset },
  );

  // MySQL 1064: near 'position 1' at line 2 -> must resolve to line 2, NOT position 1.
  const mysqlNearPos = "error returned from database: 1064 (42000): You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'position 1' at line 2";
  const locNearPos = parseSqlErrorLocation(mysqlNearPos, { kind: "mysql", executedSql: slice });
  assert.deepEqual(locNearPos, { line: 2 });
  assert.deepEqual(
    resolveDocumentErrorLocation(doc, locNearPos, from, to, doc),
    { line: 2, column: undefined, offset: line2Offset },
  );

  // MySQL 1054: Unknown column 'line 1' in 'field list' has NO SQL location -> must return undefined.
  assert.equal(
    parseSqlErrorLocation("error returned from database: 1054 (42S22): Unknown column 'line 1' in 'field list'", { kind: "mysql", executedSql: slice }),
    undefined,
  );

  // PostgreSQL quoted identifier "position 2" + server source line -> must return undefined.
  assert.equal(
    parseSqlErrorLocation('error returned from database: column "position 2" does not exist at line 3722', { kind: "postgres", executedSql: slice }),
    undefined,
  );

  // PostgreSQL quoted identifier "position 2" alongside real Position: 10 -> uses real Position: 10.
  const pgRealPos = parseSqlErrorLocation(
    'ERROR: column "position 2" does not exist\nPosition: 10',
    { kind: "postgres", executedSql: slice },
  );
  assert.deepEqual(pgRealPos, { line: 2, column: 1, utf16Offset: 9 });

  // Multiline quoted snippet containing \nLINE 1: inside MySQL near '...' at line 2 -> still line 2.
  const mysqlMultilineNear = "error returned from database: 1064 (42000): You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'foo\nLINE 1: bar' at line 2";
  assert.deepEqual(
    parseSqlErrorLocation(mysqlMultilineNear, { kind: "mysql", executedSql: slice }),
    { line: 2 },
  );
});

test("isolates PG echoed SQL lines, handles SQL dialect quotes, and rejects MySQL 1054 with apostrophes/newlines", () => {
  const doc = "SELECT '前'; SELECT 1\n123 + FORM x; -- character 2\nSELECT 9;";
  const from = doc.indexOf("SELECT 1"); // 12
  const to = doc.indexOf("\nSELECT 9;");
  const slice = doc.slice(from, to);
  const line2Offset = doc.indexOf("123 + FORM x;"); // 21

  // PG echoed SQL comment `-- character 2` must NOT hijack caret location (must land at 21, not 13).
  const pgCommentOnly = 'ERROR: syntax error at or near "123"\nLINE 2: 123 + FORM x; -- character 2\n        ^';
  const locCommentOnly = parseSqlErrorLocation(pgCommentOnly, { kind: "postgres", executedSql: slice });
  assert.deepEqual(locCommentOnly, { line: 2, column: 1 });
  assert.deepEqual(
    resolveDocumentErrorLocation(doc, locCommentOnly, from, to, doc),
    { line: 2, column: 1, offset: line2Offset },
  );

  // PG echoed SQL comment `-- character 2` alongside explicit `Position: 10` -> uses Position: 10 (offset 21).
  const pgCommentWithPos = `${pgCommentOnly}\nPosition: 10`;
  const locCommentWithPos = parseSqlErrorLocation(pgCommentWithPos, { kind: "postgres", executedSql: slice });
  assert.deepEqual(locCommentWithPos, { line: 2, column: 1, utf16Offset: 9 });
  assert.deepEqual(
    resolveDocumentErrorLocation(doc, locCommentWithPos, from, to, doc),
    { line: 2, column: 1, offset: line2Offset },
  );

  // PG echoed SQL containing unquoted `line 1` phrase + caret -> uses caret, never `line 1`.
  const pgUnquotedSlice = "SELECT 1\nSELECT line 1 FROM bad";
  const pgUnquoted = 'ERROR: syntax error at or near "bad"\nLINE 2: SELECT line 1 FROM bad\n                           ^';
  assert.deepEqual(
    parseSqlErrorLocation(pgUnquoted, { kind: "postgres", executedSql: pgUnquotedSlice }),
    { line: 2, column: 20 },
  );

  // PG double-quoted identifier ending in a single backslash must NOT swallow following `Position: 8`.
  const pgTrailingBackslash = 'ERROR: column "foo\\" does not exist\nPosition: 8';
  const locBackslash = parseSqlErrorLocation(pgTrailingBackslash, { kind: "postgres", executedSql: slice });
  assert.deepEqual(locBackslash, { line: 1, column: 8, utf16Offset: 7 });
  assert.deepEqual(
    resolveDocumentErrorLocation(doc, locBackslash, from, to, doc),
    { line: 1, column: 20, offset: from + 7 }, // 19
  );

  // PG unterminated single quote inside echoed LINE 2: must NOT swallow following `Position: 10`.
  const pgUnterminatedEcho = "ERROR: unterminated quoted string\nLINE 2: 123 + 'unterminated\n              ^\nPosition: 10";
  const locUnterminated = parseSqlErrorLocation(pgUnterminatedEcho, { kind: "postgres", executedSql: slice });
  assert.deepEqual(locUnterminated, { line: 2, column: 1, utf16Offset: 9 });

  // MySQL 1054 Unknown column with unescaped apostrophe + `at line 1` -> undefined (hide jump).
  assert.equal(
    parseSqlErrorLocation(
      "error returned from database: 1054 (42S22): Unknown column 'O'Reilly at line 1' in 'field list'",
      { kind: "mysql", executedSql: slice },
    ),
    undefined,
  );

  // MySQL 1054 Unknown column with apostrophe + newline `LINE 1: bad` -> undefined (hide jump).
  assert.equal(
    parseSqlErrorLocation(
      "error returned from database: 1054 (42S22): Unknown column 'O'Reilly\nLINE 1: bad' in 'field list'",
      { kind: "mysql", executedSql: slice },
    ),
    undefined,
  );
});

test("prioritizes leading MySQL errno/SQLSTATE over embedded 1064/42000 tokens in body", () => {
  const slice = "SELECT 1\nFROM users";

  // Extreme counterexample: leading 1054 (42S22) whose column name contains unescaped apostrophe,
  // `1064`, `42000`, syntax phrase, and `at line 1` -> MUST stay undefined (no false syntax jump).
  for (const kind of ["mysql", undefined]) {
    assert.equal(
      parseSqlErrorLocation(
        "error returned from database: 1054 (42S22): Unknown column 'O'Reilly 1064 (42000) at line 1' in 'field list'",
        { kind, executedSql: slice },
      ),
      undefined,
    );
    assert.equal(
      parseSqlErrorLocation(
        "ERROR 1054 (42S22): Unknown column 'bad' 1064 error in your SQL syntax at line 1' in 'field list'",
        { kind, executedSql: slice },
      ),
      undefined,
    );
    assert.equal(
      parseSqlErrorLocation(
        "Error Code: 1054. Unknown column 'O'Reilly 1064 at line 1' in 'field list'",
        { kind, executedSql: slice },
      ),
      undefined,
    );
    assert.equal(
      parseSqlErrorLocation(
        "Unknown column 'O'Reilly 1064 at line 1' in 'field list'",
        { kind, executedSql: slice },
      ),
      undefined,
    );
  }

  // Opposite case: leading 1064 (42000) syntax error whose near snippet mentions `Unknown column 1054 (42S22)`
  // MUST still resolve to trailing `at line 2`.
  assert.deepEqual(
    parseSqlErrorLocation(
      "error returned from database: 1064 (42000): You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'Unknown column 1054 (42S22)' at line 2",
      { kind: "mysql", executedSql: slice },
    ),
    { line: 2 },
  );
});
