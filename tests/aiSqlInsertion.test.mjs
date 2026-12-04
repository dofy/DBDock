import test from 'node:test';
import assert from 'node:assert/strict';
import { EditorState } from '@codemirror/state';
import { currentQueryInsertion, standaloneDraft } from '../src/aiSqlInsertion.ts';

const draft = { summary: '统计消息数', sql: 'SELECT count(*) FROM messages' };
const block = '-- 统计消息数\nSELECT count(*) FROM messages;';
function insert(source, generated = draft, kind = 'postgres') {
  const [left, right, suffix] = source.split('|');
  const from = left.length, to = suffix === undefined ? from : from + right.length;
  const state = EditorState.create({ doc: left + right + (suffix ?? '') });
  const plan = currentQueryInsertion(state.doc, kind, { from, to }, generated);
  if (!plan) return null;
  return state.update({ changes: plan.changes, selection: { anchor: plan.cursor } }).state.doc.toString();
}

test('whole AI drafts follow the entire statement and preserve SQL sharing its last line', () => {
  for (const sql of ["SELECT ';'\nFR|OM books; SELECT 2;", "SELECT ';'\nFROM books;| SELECT 2;"]) {
    assert.equal(insert(sql), "SELECT ';'\nFROM books;\n" + block + "\n SELECT 2;");
  }
  assert.equal(insert('WITH q AS (SELECT 1)\nSELECT * |FROM q'), 'WITH q AS (SELECT 1)\nSELECT * FROM q;\n' + block);
  assert.equal(insert('SELECT 1|'), 'SELECT 1;\n' + block);
  assert.equal(insert('SELECT 1;\n' + block + '|'), 'SELECT 1;\n' + block + '\n' + block);
  assert.equal(insert('SELECT 1;|SELECT 2'), 'SELECT 1;\n' + block + '\nSELECT 2');
  assert.equal(insert('|SELECT 1;'), block + '\nSELECT 1;');
  assert.equal(insert('SELECT 1\n\n|'), 'SELECT 1;\n\n' + block);
});

test('inline comments, SQL strings, and dialect-specific bodies keep their boundaries', () => {
  assert.equal(insert('SEL|ECT 1 -- original note\n'), 'SELECT 1; -- original note\n' + block + '\n');
  assert.equal(insert('SEL|ECT 1; /*note\ncontinued*/ SELECT 2;'), 'SELECT 1; /*note\ncontinued*/\n' + block + '\n SELECT 2;');
  assert.equal(insert('SELECT 1; -- no|te'), 'SELECT 1; -- note\n' + block);
  assert.equal(insert('SEL|ECT 1 # note', draft, 'mysql'), 'SELECT 1; # note\n' + block);
  assert.equal(insert('SELECT 1; /*no|te'), null);
  assert.equal(insert('CREATE TRIGGER t AFTER INSERT ON a BEGIN\nUPDATE b SET x=|1; END;', draft, 'sqlite'),
    'CREATE TRIGGER t AFTER INSERT ON a BEGIN\nUPDATE b SET x=1; END;\n' + block);
  assert.equal(standaloneDraft({ ...draft, sql: "SELECT ';' -- keep this" }, 'postgres'), "-- 统计消息数\nSELECT ';'; -- keep this");
});

test('selected fragments keep their lexical context and summaries remain a single comment', () => {
  assert.equal(insert("SELECT 0; SELECT 'a|b|c';", { sql: 'Z', summary: '修改文本\r\n下一行\u2028仍是注释' }),
    "SELECT 0; \n-- 修改文本 下一行 仍是注释\nSELECT 'aZc';");
  assert.equal(insert("  SELECT |price| FROM books;", {sql:'cost', summary:'读取成本'}),
    '  -- 读取成本\n  SELECT cost FROM books;');
});
