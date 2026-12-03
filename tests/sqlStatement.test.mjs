import test from 'node:test';
import assert from 'node:assert/strict';
import { Text } from '@codemirror/state';
import { selectedOrCurrentStatement } from '../src/sqlStatement.ts';

const at = (sql, marker, kind = 'postgres') => {
  const offset = typeof marker === 'number' ? marker : sql.indexOf(marker);
  assert.ok(offset >= 0);
  const range = selectedOrCurrentStatement(sql, offset, offset, kind);
  return typeof range === 'string' ? range : sql.slice(range.from, range.to);
};

test('select the complete multiline statement, including CTEs, without adjacent SQL', () => {
  const current = 'WITH x AS (SELECT 1)\nSELECT *\nFROM x;';
  const sql = `  SELECT 0;\n\n   ${current} SELECT 2;`;
  assert.equal(at(sql, 0), 'SELECT 0;');
  assert.equal(at(sql, 'FROM x'), current);
  assert.equal(at(sql, 'SELECT 2'), 'SELECT 2;');
  assert.equal(at(sql, sql.length), 'SELECT 2;');
  assert.equal(at(sql, sql.indexOf('\n\n') + 1), 'empty');
  assert.equal(at('SELECT 1;SELECT 2;', 9), 'SELECT 2;');
  assert.equal(at('SELECT\n   1', 7), 'SELECT\n   1');
});

test('use explicit selections and ignore comment-only or delimiter-only positions', () => {
  const sql = "SELECT 1; SELECT 2; -- ignore;\n;\n/* empty */";
  assert.deepEqual(selectedOrCurrentStatement(sql, 3, 8, 'postgres'), { from: 3, to: 8 });
  assert.equal(at(sql, '-- ignore'), 'empty');
  assert.equal(at(sql, '/* empty'), 'empty');
  assert.equal(at(';  ;\n', 3), 'empty');
  assert.equal(at('SELECT 1;\n\n', 11), 'empty');
});

test('identical statements and padded selections highlight their exact document offsets', () => {
  const doc = Text.of(['SELECT 1;  SELECT 1;  ']);
  assert.deepEqual(selectedOrCurrentStatement(doc, 2, 2, 'postgres'), { from: 0, to: 9 });
  assert.deepEqual(selectedOrCurrentStatement(doc, 13, 13, 'postgres'), { from: 11, to: 20 });
  assert.deepEqual(selectedOrCurrentStatement(doc, 9, doc.length, 'postgres'), { from: 11, to: 20 });
  assert.equal(selectedOrCurrentStatement(doc, 9, 11, 'postgres'), 'empty');
});

test('semicolons in strings, identifiers, comments and PostgreSQL dollar quotes stay inside the statement', () => {
  const pg = "SELECT 'one'';two', \"field;name\", E'quo\\';ted', $body$x;y$body$ /* c; /* d; */ e */;";
  const mysql = "SELECT 'one'';two', `field;name`, 1--2;";
  const sqlite = "SELECT [field;name], 'x;y';";
  for (const [kind, sql] of [['postgres', pg], ['mysql', mysql], ['sqlite', sqlite], ['d1', sqlite]]) {
    assert.equal(at(`${sql}\nSELECT 2;`, ';', kind), sql);
  }
  const body = 'DO $body$ BEGIN PERFORM 1; PERFORM 2; END; $body$;';
  assert.equal(at(`${body} SELECT 3;`, 'PERFORM 2'), body);
});

test('SQLite trigger bodies stay together and never run their inner write alone', () => {
  const trigger = 'CREATE TEMP TRIGGER audit AFTER UPDATE ON t BEGIN\nINSERT INTO log VALUES (1);\nUPDATE t SET x=CASE WHEN x=1 THEN 2 END;\nEND /* keep */;';
  const sql = `${trigger}\nSELECT 2;`;
  assert.equal(at(sql, 'INSERT', 'sqlite'), trigger);
  assert.equal(at(sql, 'SELECT', 'sqlite'), 'SELECT 2;');
  assert.equal(at(trigger.slice(0, trigger.lastIndexOf('\n')), 'INSERT', 'sqlite'), 'ambiguous');
});

test('require an explicit selection when a dialect feature could change the execution boundary', () => {
  const cases = [
    ['mysql', "SELECT 'a\\';b'; SELECT 2;", 0],
    ['mysql', '--\tDELETE FROM t;', 'DELETE'],
    ['mysql', '/*! SET @x=1 */; SELECT 2;', 'SET'],
    ['mysql', 'SELECT 1 /* outer /* inner */; DROP TABLE t; */;', 0],
    ['mysql', 'DELIMITER //\nCREATE PROCEDURE p() BEGIN DELETE FROM t; END//', 'DELETE'],
    ['mysql', 'CREATE PROCEDURE p() BEGIN SELECT 1; DELETE FROM t; END;', 'DELETE'],
    ['postgres', 'CREATE FUNCTION f() RETURNS void LANGUAGE SQL BEGIN ATOMIC SELECT 1; DELETE FROM t; END;', 'DELETE'],
    ['postgres', 'DO $日本$ BEGIN SELECT 1; DELETE FROM t; END; $日本$;', 'DELETE'],
    ['postgres', 'CREATE RULE r AS ON UPDATE TO t DO ALSO (SELECT 1; DELETE FROM t;); SELECT 3;', 'DELETE'],
    ['postgres', 'COPY t FROM STDIN;\nDELETE FROM t;\n\\.', 'DELETE'],
    ['sqlite', 'SELECT 1 /* outer /* inner */; DROP TABLE t; */;', 0],
  ];
  for (const [kind, sql, cursor] of cases) assert.equal(at(sql, cursor, kind), 'ambiguous', sql);
});
