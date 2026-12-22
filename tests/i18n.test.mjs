import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const store = new Map();
globalThis.localStorage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
globalThis.window = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { languages: ['en-US'] } });
const vite = await createServer({
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { updateSettings, getSettings, clampSqlEditorShare } = await vite.ssrLoadModule('/src/settings.ts');
const { t, tf, localizeError, backendErrorSummary } = await vite.ssrLoadModule('/src/i18n.ts');

test('all English dictionary keys have three translations with the same placeholders', () => {
  const variables = text => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const name of ['i18n.ts', 'messages-extra.ts']) {
    const source = readFileSync(new URL('../src/' + name, import.meta.url), 'utf8');
    const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest);
    let checked = 0;
    function visit(node) {
      if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name) && ts.isArrayLiteralExpression(node.initializer)) {
        const key = node.name.text;
        const translations = node.initializer.elements;
        assert.equal(translations.length, 3, key);
        for (const value of translations) {
          assert.ok(ts.isStringLiteral(value) && value.text.trim(), key);
          assert.deepEqual(variables(value.text), variables(key), key);
        }
        checked++;
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
    assert.ok(checked, name);
  }
});

test('auxiliary windows localize recovery, progress and named actions', () => {
  for (const language of ['en', 'zh-CN', 'zh-TW', 'ja']) {
    updateSettings({ language });
    for (const key of ['Version unavailable', 'Resume auto-follow', 'Copy failed. Try again.',
      'No MCP configurations available.', 'Ready to test', 'Testing…', 'Stopping…', 'Stopped', 'Completed']) {
      if (language !== 'en') assert.notEqual(t(key), key);
    }
    assert.ok(tf('Retry failed ({count})', { count: 7 }).includes('7'));
    assert.ok(tf('Edit connection {name}', { name: 'Example' }).includes('Example'));
  }
});

test('table export localizes scopes, progress and matching-row recovery in all four languages', () => {
  for (const language of ['en', 'zh-CN', 'zh-TW', 'ja']) {
    updateSettings({ language });
    for (const key of [
      'Export scope', 'Entire table', 'All matching rows', 'Apply a filter to export matching rows.',
      'Reads the database again and excludes unsaved grid edits.', 'Matching rows: {count}', 'Rows processed: {count}',
      'Commit or roll back the transaction in the SQLite editor before exporting matching rows.',
      'Filtered export is unavailable for this database.', 'Check the applied filter and sort before exporting matching rows.',
      'Use visual filters on protected connections', 'Table export cancelled.', 'Cannot write the export file.', 'Cannot export matching rows.',
    ]) {
      const text = tf(key, { count: 0 });
      if (language !== 'en') assert.notEqual(text, key.replace('{count}', '0'));
      if (key.includes('{count}')) assert.ok(text.includes('0'));
      if (key.includes('SQLite')) assert.ok(text.includes('SQLite'));
    }
  }
});

test('SQL pane size defaults for older preferences and is bounded before saving', () => {
  assert.equal(getSettings().sqlEditorShare, 38);
  for (const value of [undefined, null, '60', NaN, Infinity]) assert.equal(clampSqlEditorShare(value), 38);
  assert.equal(clampSqlEditorShare(20), 25);
  assert.equal(clampSqlEditorShare(88), 75);
  updateSettings({ sqlEditorShare: clampSqlEditorShare(62.4) });
  assert.equal(JSON.parse(store.get('dbdock.settings')).sqlEditorShare, 62);
});

test('dynamic messages interpolate without modifying user data', () => {
  updateSettings({ language: 'zh-CN' });
  assert.equal(tf('Delete connection "{name}" and its saved passwords?', { name: 'prod {name}' }), '删除连接“prod {name}”及其已保存的密码？');
  assert.equal(t('SSH login OK'), 'SSH 登录成功');
  assert.equal(tf('Release to move to {group}', { group: 'Demo' }), '松开后移动到 Demo');
  assert.equal(t('Hover over a connection card, then drag its handle to a group on the left.'), '将鼠标移到连接卡片上，再将手柄拖到左侧分组。');
  assert.equal(tf('Delete connection "{name}"? The database is not deleted. Legacy Keychain copies may remain.', { name: 'demo' }), '删除连接“demo”？数据库本身不会被删除，旧版钥匙串副本可能仍会保留。');
  updateSettings({ language: 'ja' });
  assert.equal(tf('Saved {name}', { name: '顧客' }), '顧客 を保存しました');
});

test('backend error gets a localized explanation while original diagnostics stay intact', () => {
  updateSettings({ language: 'zh-TW' });
  const raw = 'Redis connect timed out: server 10.0.0.1';
  const message = localizeError(raw);
  assert.match(message, /Redis 連線逾時/);
  assert.ok(message.includes(raw));
  const dbError = 'ERROR: duplicate key value violates unique constraint';
  assert.ok(localizeError(dbError).includes(dbError));
  updateSettings({ language: 'en' });
  assert.equal(localizeError(raw), raw);
});

test('query error summaries do not include raw database diagnostics', () => {
  const raw = 'Database connection wait timed out: specific server details';
  updateSettings({ language: 'en' });
  assert.equal(backendErrorSummary(raw), 'Database connection wait timed out');
  assert.equal(backendErrorSummary('ERROR: duplicate key value violates unique constraint'), undefined);
  updateSettings({ language: 'zh-CN' });
  assert.match(backendErrorSummary(raw), /^等待数据库连接超时/);
  assert.ok(!backendErrorSummary(raw).includes('specific server details'));
  assert.ok(localizeError(raw).endsWith(raw));
});

test('missing SQLite file and batch actions are localized for every supported language', () => {
  const cases = [
    ['en', 'SQLite database file does not exist', 'Batch test 3 connection(s)'],
    ['zh-CN', 'SQLite 数据库文件不存在', '批量测试 3 个连接'],
    ['zh-TW', 'SQLite 資料庫檔案不存在', '批次測試 3 個連線'],
    ['ja', 'SQLite データベースファイルが存在しません', '3 件の接続を一括テスト'],
  ];
  for (const [language, expectedError, expectedButton] of cases) {
    updateSettings({ language });
    assert.ok(localizeError('SQLite database file does not exist').includes(expectedError));
    assert.equal(tf('Batch test {count} connection(s)', { count: 3 }), expectedButton);
  }
});

test('parallel health check guidance includes the limit in each language', () => {
  const message = 'Required fields are checked locally; credentials are checked only during a connection test. Up to {count} tests run at once and may request Keychain access. Stopping waits for running checks to finish.';
  for (const language of ['en', 'zh-CN', 'zh-TW', 'ja']) {
    updateSettings({ language });
    const translated = tf(message, { count: 4 });
    assert.ok(translated.includes('4'));
    assert.ok(!translated.includes('{count}'));
    if (language !== 'en') assert.notEqual(translated, message.replace('{count}', '4'));
  }
});


test('database wait and browsing timeouts have distinct localized explanations', () => {
  for (const language of ['zh-CN', 'zh-TW', 'ja']) {
    updateSettings({ language });
    for (const raw of [
      'Database connection wait timed out: connections are busy or a new connection could not be established',
      'Database browsing query timed out after 30 seconds',
      'pool timed out while waiting for an open connection',
    ]) {
      const message = localizeError(raw);
      assert.ok(message.includes(raw));
      assert.ok(!message.startsWith('Operation failed'));
      assert.notEqual(message.split('\n')[0], raw);
    }
  }
});

test('session actions name their target and the discard guard is localized', () => {
  for (const language of ['en', 'zh-CN', 'zh-TW', 'ja']) {
    updateSettings({ language });
    for (const key of ['Cancel connection to {name}', 'Close connection {name}', 'Discard unsaved changes?']) {
      const result = tf(key, { name: 'Ops / QA' });
      if (key.includes('{name}')) assert.ok(result.includes('Ops / QA'));
      if (language !== 'en') assert.notEqual(result, key.replace('{name}', 'Ops / QA'));
    }
  }
});

test('session-close confirmation names the connection in each language', () => {
  for (const language of ['en', 'zh-CN', 'zh-TW', 'ja']) {
    updateSettings({ language });
    assert.ok(tf('Close connection "{name}"?', { name: 'Example DB' }).includes('Example DB'));
    assert.ok(tf('Close connection "{name}" and discard its uncommitted changes?', { name: 'Example DB' }).includes('Example DB'));
    assert.notEqual(t('Close connection'), language === 'en' ? '' : 'Close connection');
  }
});
