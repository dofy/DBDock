import assert from 'node:assert/strict';
import test from 'node:test';
import { CompletionContext } from '@codemirror/autocomplete';
import { sql } from '@codemirror/lang-sql';
import { EditorState } from '@codemirror/state';
import { sqlContextSource } from '../src/sqlCompletionContext.ts';
import { activeSqlCall } from '../src/sqlSignature.ts';
import { sqlDialect } from '../src/sqlStatement.ts';
import { expressionCompletions, sqlFunctions } from '../src/sqlSuggestions.ts';

const session = { schemas: ['public'], searchPath: ['public'] };
const users = [{ name: 'email', dataType: 'text', nullable: false }];
function editor(input, kind) {
  const pos = input.indexOf('|');
  const dialect = sqlDialect(kind);
  const state = EditorState.create({
    doc: input.replace('|', ''), selection: { anchor: pos }, extensions: [sql({ dialect })],
  });
  return { state, pos, dialect };
}

function options(input, kind = 'postgres') {
  const { state, pos, dialect } = editor(input, kind);
  const result = sqlContextSource(dialect, kind)(new CompletionContext(state, pos, false), session, () => ({ users }));
  assert.ok(result, input);
  return expressionCompletions(sqlFunctions(kind))(result, state.sliceDoc(result.to, result.to + 1)).options;
}
const labels = (input, kind) => options(input, kind).map(o => o.label);

test('keyword priorities follow the active statement, query arm and clause', () => {
  for (const kind of ['postgres', 'mysql', 'sqlite', 'd1']) {
    for (const [input, expected] of [
      ['se|', 'statement'], ['SELECT 1; /* UPDATE */ Se|', 'statement'],
      ['SELECT 1 UNION ALL se|', 'statement'], ['WITH t AS (SELECT 1) se|', 'statement'],
      ['WITH t AS (SELECT 1) UPDATE users AS u se|', 'update'],
      ['UPDATE users /* SET */ sE|', 'update'], ['INSERT in|', 'insert'], ['DELETE fr|', 'delete'],
      ['SELECT email fr|', 'projectionEnd'], ['SELECT * FROM users u wh|', 'tableEnd'],
      ['SELECT * FROM users u JOIN orders o o|', 'join'], ['SELECT * FROM users ORDER b|', 'by'],
      ['INSERT INTO users (email) va|', 'values'],
      ['SELECT * FROM se|', undefined], ['UPDATE users SET se|', undefined],
      ['SELECT u.se| FROM users u', undefined], ['SELECT /* se| */ 1', undefined],
      ["SELECT 'se|'", undefined], ['-- se|', undefined], ['SELECT * FROM "se|', undefined],
    ]) {
      const { state, pos, dialect } = editor(input, kind);
      const result = sqlContextSource(dialect, kind)(new CompletionContext(state, pos, false), session, () => ({ users }));
      assert.equal(result?.keywordSlot, expected, kind + ' ' + input);
    }
  }
});

test('SELECT suggests functions, modifiers and fields for each connection dialect', () => {
  for (const [kind, name] of [['postgres', 'DATE_TRUNC'], ['mysql', 'DATE_FORMAT'], ['sqlite', 'STRFTIME'], ['d1', 'STRFTIME']]) {
    for (const input of ['SELECT |', 'SELECT cou|', 'SELECT dis|', 'SELECT | FROM users']) {
      const items = labels(input, kind);
      for (const label of ['COUNT', 'DISTINCT', '*', name]) assert.ok(items.includes(label), kind + ' ' + label);
      assert.equal(items.includes('email'), input.includes('FROM'));
      assert.equal(items.includes('DATE_TRUNC'), kind === 'postgres');
      assert.equal(new Set(items).size, items.length);
    }
    assert.ok(!labels('SELECT DISTINCT |', kind).includes('DISTINCT'));
    assert.ok(!labels('SELECT * FROM users WHERE |', kind).includes('COUNT'));
    assert.deepEqual(labels('SELECT * fr|', kind), ['FROM']);
    assert.ok(labels('SELECT 2 * |', kind).includes('ABS'));
  }
});

test('function arguments retain lexical scope and preserve quoted or non-code contexts', () => {
  assert.deepEqual(labels('SELECT COALESCE(LOWER(u.|), NULL) FROM users u'), ['email']);
  assert.deepEqual(labels('WITH t AS (SELECT email AS contact FROM users) SELECT MAX(t.|) FROM t'), ['contact']);
  assert.deepEqual(labels('SELECT MAX(z.|) FROM users u'), []);
  assert.deepEqual(labels('SELECT "em| FROM users'), []);
  assert.deepEqual(labels('SELECT /* cou| */ 1'), []);
  assert.deepEqual(labels("SELECT COALESCE('cou|', NULL)"), []);
  assert.deepEqual(labels('SELECT * FROM users u WHERE u.|'), ['email']);
  assert.ok(labels('SELECT COUNT(|) FROM users').includes('*'));
  assert.ok(!labels('SELECT COUNT(DISTINCT |) FROM users').includes('*'));
  assert.equal(options('SELECT cou|nt(email) FROM users').find(o => o.label === 'COUNT').apply, 'COUNT');
});

test('signature help tracks only commas in the current call and dismisses at its closing parenthesis', () => {
  const call = (input, kind = 'postgres') => activeSqlCall(editor(input, kind).state, sqlFunctions(kind));
  assert.equal(call("SELECT coalesce('a,b', lower(|))").name, 'LOWER');
  assert.equal(call("SELECT coalesce('a,b', lower(email)|)").index, 1);
  assert.equal(call('SELECT COALESCE(ARRAY[1,2], /* , */ |').index, 1);
  assert.equal(call('SELECT round(10, |)').index, 1);
  assert.equal(call('SELECT ROUND(10, 2)|'), null);
  assert.equal(call('SELECT lower(/* text |*/ name)'), null);
  assert.equal(call("SELECT 'ROUND(|'"), null);
  assert.equal(call('SELECT date_format(|)'), null);
  assert.equal(call('SELECT date_format(|)', 'mysql').name, 'DATE_FORMAT');
});
