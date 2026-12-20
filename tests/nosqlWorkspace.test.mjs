import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const store = new Map();
globalThis.localStorage = {
  getItem: key => store.get(key) ?? null,
  setItem: (key, value) => store.set(key, value),
  removeItem: key => store.delete(key),
};
globalThis.window = Object.assign(new EventTarget(), {
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { languages: ['en-US'] } });

const vite = await createServer({
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());

const {
  classifyRedisCommand,
  tokenizeRedisCommand,
  parseRedisCommandMeta,
  mergeRedisKeys,
  buildRedisPrefixTree,
  flattenRedisTree,
  collectRedisFolderPaths,
  flattenRedisFlat,
  formatRedisTtl,
  isRedisKeyMissingError,
  extractCompoundRows,
  filterCompoundRows,
} = await vite.ssrLoadModule('/src/redisData.ts');

const {
  computeVirtualWindow,
  computeVisibleRange,
  buildVariableOffsets,
  computeVariableVirtualWindow,
  computeVariableVisibleRange,
  encodeJsonTreePath,
  columnsOf,
  cellText,
  flattenJsonTree,
  validateMongoObjectInput,
  normalizeMongoObjectInput,
  parseAndFormatDocument,
  formatMongoDocumentJson,
  validateMongoDocumentJson,
  isBsonLosslessNumberToken,
  isExtendedJsonNumeric,
  MONGO_TABLE_ROW_HEIGHT,
} = await vite.ssrLoadModule('/src/mongoData.ts');

const { fmtTtl } = await vite.ssrLoadModule('/src/api.ts');
const {
  clampSplitSize,
  computeSplitMax,
  readStoredSplitSize,
  writeStoredSplitSize,
  NOSQL_SPLIT_KEYS,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_HARD_MAX_WIDTH,
  SIDEBAR_MIN_MAIN_WIDTH,
  SIDEBAR_MAX_RATIO,
} = await vite.ssrLoadModule('/src/nosqlSplit.ts');
const { updateSettings } = await vite.ssrLoadModule('/src/settings.ts');
const { t, tf } = await vite.ssrLoadModule('/src/i18n.ts');
const { extraMessages } = await vite.ssrLoadModule('/src/messages-extra.ts');

test('Redis CLI danger commands require confirmation in ALL environments regardless of case or leading whitespace', () => {
  const destructiveCases = [
    ['FLUSHALL', 'FLUSHALL'],
    ['   flushall  ', 'FLUSHALL'],
    ['\tFlUsHdB   ASYNC', 'FLUSHDB'],
    ['shutdown nosave', 'SHUTDOWN'],
    ['  CONFIG   SET  maxmemory 0', 'CONFIG SET'],
    ['\tconfig\trewrite', 'CONFIG REWRITE'],
    ['  script   flush  sync', 'SCRIPT FLUSH'],
    ['   debug  sleep 5', 'DEBUG'],
    ['DEBUG', 'DEBUG'],
    ['  "cluster"   RESET  hard', 'CLUSTER RESET'],
    ['swapdb 0 1', 'SWAPDB'],
  ];

  for (const env of ['local', 'development', 'testing', 'staging', 'production', '', undefined]) {
    for (const [cmd, expectedLabel] of destructiveCases) {
      const res = classifyRedisCommand(cmd, env);
      assert.equal(res.action, 'confirm', `expected confirm for "${cmd}" in env=${String(env)}`);
      assert.equal(res.reason, 'destructive');
      assert.equal(res.command, expectedLabel);
    }
  }
});

test('Redis CLI KEYS * and SMEMBERS confirm ONLY in production and warn inline elsewhere', () => {
  for (const cmd of ['KEYS *', '  keys   *  ', 'KeYs "*"', "keys '*'", '  KEYS   user:*  ', 'smembers myset']) {
    const prod = classifyRedisCommand(cmd, 'production');
    assert.equal(prod.action, 'confirm', `expected confirm in production for "${cmd}"`);
    assert.equal(prod.reason, 'full-scan');

    for (const env of ['local', 'development', 'testing', 'staging', '', undefined]) {
      const nonProd = classifyRedisCommand(cmd, env);
      assert.equal(nonProd.action, 'warn', `expected inline warn in env=${String(env)} for "${cmd}"`);
      assert.equal(nonProd.reason, 'full-scan');
    }
  }
});

test('Redis CLI safe commands and quoted SELECT/FLUSH metadata parsing match shell_words semantics', () => {
  for (const cmd of [
    '',
    '   ',
    'GET user:1',
    'SET greeting "hello world"',
    'CONFIG GET maxmemory',
    'SCRIPT EXISTS sha1',
    'CLUSTER INFO',
    'SCAN 0 MATCH user:* COUNT 100',
    'HGETALL user:1',
    'KEYS exact_key_without_wildcard',
  ]) {
    for (const env of ['local', 'production']) {
      const res = classifyRedisCommand(cmd, env);
      assert.equal(res.action, 'allow', `expected allow for "${cmd}" in ${env}`);
    }
  }
  assert.deepEqual(tokenizeRedisCommand('  CONFIG   "SET"  \'a b\' '), ['CONFIG', 'SET', 'a b']);

  const quotedSelect = parseRedisCommandMeta('  "SELECT"   3 ');
  assert.equal(quotedSelect.isSelect, true);
  assert.equal(quotedSelect.requiresDbRefresh, true);
  assert.equal(quotedSelect.name, 'SELECT');

  const singleQuotedSelect = parseRedisCommandMeta("'select' 2");
  assert.equal(singleQuotedSelect.isSelect, true);

  const quotedFlush = parseRedisCommandMeta('  "flushdb"  ');
  assert.equal(quotedFlush.isFlush, true);
  assert.equal(quotedFlush.requiresDbRefresh, true);
});

test('Redis key merging, iterative prefix tree, deep-key safety, and virtual window clamping', () => {
  const batchA = Array.from({ length: 1500 }, (_, i) => ({
    id: `k:${i}`,
    key: i % 3 === 0 ? `user:${String(i).padStart(4, '0')}` : i % 3 === 1 ? `session:web:${String(i).padStart(4, '0')}` : `standalone_${i}`,
    type: i % 2 === 0 ? 'string' : 'hash',
    ttl: -1,
  }));
  const batchB = [
    { id: 'k:0', key: 'user:0000', type: 'string', ttl: -1 },
    ...Array.from({ length: 1000 }, (_, i) => ({
      id: `k:${1500 + i}`,
      key: `cache:${String(i).padStart(4, '0')}`,
      type: 'string',
      ttl: 60_000,
    })),
    { id: 'edge:leading', key: ':leading', type: 'string', ttl: -1 },
    { id: 'edge:trailing', key: 'trailing:', type: 'string', ttl: -1 },
  ];

  const merged = mergeRedisKeys(batchA, batchB, false);
  assert.equal(merged.length, 2502);
  for (let i = 1; i < merged.length; i++) {
    assert.ok(merged[i - 1].key <= merged[i].key, 'keys must be sorted');
  }

  const tree = buildRedisPrefixTree(merged, ':');
  const collapsedRows = flattenRedisTree(tree, new Set(), ':');
  const folderNames = collapsedRows.filter((r) => r.kind === 'folder').map((r) => r.name);
  assert.deepEqual(folderNames, ['cache', 'session', 'trailing', 'user']);

  const sessionFolder = collapsedRows.find((r) => r.kind === 'folder' && r.path === 'session');
  assert.equal(sessionFolder.keyCount, 500);

  const expandedSession = flattenRedisTree(tree, new Set(['session']), ':');
  assert.ok(expandedSession.some((r) => r.kind === 'folder' && r.path === 'session:web' && r.depth === 1));
  assert.ok(!expandedSession.some((r) => r.kind === 'key' && r.key.key.startsWith('session:web:')));

  const expandedNested = flattenRedisTree(tree, new Set(['session', 'session:web']), ':');
  assert.equal(expandedNested.filter((r) => r.kind === 'key' && r.key.key.startsWith('session:web:')).length, 500);

  assert.ok(collapsedRows.some((r) => r.kind === 'key' && r.key.key === ':leading' && r.label === ':leading'));
  const expandedTrailing = flattenRedisTree(tree, new Set(['trailing']), ':');
  assert.ok(expandedTrailing.some((r) => r.kind === 'key' && r.key.key === 'trailing:' && r.label === 'trailing:'));

  assert.equal(collectRedisFolderPaths(tree).length, 5);
  assert.equal(flattenRedisFlat(merged).length, 2502);

  // Synthetic key with 4000 delimiters must not overflow the stack
  const deepKey = `${Array.from({ length: 4000 }, (_, i) => `p${i}`).join(':')}:leaf`;
  const deepTree = buildRedisPrefixTree([{ id: 'deep', key: deepKey, type: 'string', ttl: -1 }], ':');
  const deepPaths = collectRedisFolderPaths(deepTree);
  assert.ok(deepPaths.length <= 64, 'folder depth should be bounded');
  const expandedDeep = flattenRedisTree(deepTree, new Set(deepPaths), ':');
  assert.ok(expandedDeep.some((r) => r.kind === 'key' && r.key.id === 'deep'));

  // Virtual window invariant at middle and after shrinking from 2400 -> 3 with stale scrollTop
  const win = computeVirtualWindow(2502, 28 * 1000, 420, 28, 10);
  assert.equal(win.start, 990);
  assert.equal(win.end, 1025);
  assert.equal(win.topSpacer + (win.end - win.start) * 28 + win.bottomSpacer, 2502 * 28);

  const shrunk = computeVirtualWindow(3, 66584, 360, 28, 10);
  assert.equal(shrunk.start, 0);
  assert.equal(shrunk.end, 3);
  assert.equal(shrunk.topSpacer, 0);
  assert.equal(shrunk.bottomSpacer, 0);

  // Variable-height virtual window for tall JSON cards (1000 x 540px) never yields empty frame at bottom
  const heights = new Map(Array.from({ length: 1000 }, (_, i) => [i, 540]));
  const metrics = buildVariableOffsets(1000, heights, 180, 6);
  const bottomWin = computeVariableVirtualWindow(1000, metrics.offsets, metrics.totalHeight, metrics.totalHeight + 5000, 400, 4);
  assert.ok(bottomWin.end === 1000 && bottomWin.start < bottomWin.end, 'bottom scroll must keep last cards mounted');

  // Visible range (excluding overscan) accounts for sticky thead and picks an in-viewport entry
  const stickyTableEnd = computeVisibleRange(1000, 27802, 226, 28, 28);
  assert.ok(stickyTableEnd.visibleStart <= 999 && stickyTableEnd.visibleEnd === 1000, 'sticky thead end range must include row 999');
  const midRedis = computeVisibleRange(2400, 38000, 320, 28, 0);
  assert.ok(midRedis.visibleStart * 28 >= 38000, 'visibleStart must not pick offscreen overscan above scrollTop');
  const midJson = computeVariableVisibleRange(1000, metrics.offsets, metrics.totalHeight, 14000, 226, 8);
  assert.ok(metrics.offsets[midJson.visibleStart + 1] > 14000 - 8, 'variable visibleStart must intersect viewport');
});

test('Redis TTL localization preserves api.ts fmtTtl(-2) while localizing Expired in UI helper', () => {
  assert.equal(fmtTtl(-2), 'gone');
  assert.equal(formatRedisTtl(-2, '已过期'), '已过期');
  assert.equal(formatRedisTtl(-1, '已过期'), '∞');
  assert.equal(formatRedisTtl(65_000, '已过期'), '1m 5s');
});

test('isRedisKeyMissingError detects gone/missing key errors including empty and multiline keys while rejecting non-key errors', () => {
  assert.equal(isRedisKeyMissingError('key fixture:hash does not exist'), true);
  assert.equal(isRedisKeyMissingError('key  does not exist'), true);
  assert.equal(isRedisKeyMissingError('key   does not exist'), true);
  assert.equal(isRedisKeyMissingError('key a\nb does not exist'), true);
  assert.equal(isRedisKeyMissingError('key x\ry does not exist'), true);
  assert.equal(isRedisKeyMissingError('key one\u2028two does not exist'), true);
  assert.equal(isRedisKeyMissingError('key one\u2029two does not exist'), true);
  assert.equal(isRedisKeyMissingError('Error: key a:b c does not exist'), true);
  assert.equal(isRedisKeyMissingError(new Error('ERR no such key')), true);
  assert.equal(isRedisKeyMissingError('ERR encryption key not found'), false);
  assert.equal(isRedisKeyMissingError('ERR key not found in keystore'), false);
  assert.equal(isRedisKeyMissingError('ERR user does not exist'), false);
  assert.equal(isRedisKeyMissingError('ERR database does not exist'), false);
  assert.equal(isRedisKeyMissingError('connection reset'), false);
  assert.equal(isRedisKeyMissingError('WRONGTYPE Operation against a key holding the wrong kind of value'), false);
  assert.equal(isRedisKeyMissingError('Command timed out'), false);
});

test('Redis compound type extraction and member filtering work across hash/list/set/zset/stream', () => {
  const hashRows = extractCompoundRows({ id: 'h', key: 'h', type: 'hash', ttl: -1, size: 2, truncated: false, value: [['email', 'alice@example.com'], ['role', 'admin']] });
  assert.equal(filterCompoundRows(hashRows, 'ADMIN').length, 1);
  assert.equal(filterCompoundRows(hashRows, 'missing').length, 0);

  const zsetRows = extractCompoundRows({ id: 'z', key: 'z', type: 'zset', ttl: -1, size: 2, truncated: false, value: [['alice', 100], ['bob', 50]] });
  assert.deepEqual(filterCompoundRows(zsetRows, '100'), [['alice', '100']]);

  const streamRows = extractCompoundRows({ id: 's', key: 's', type: 'stream', ttl: -1, size: 1, truncated: false, value: [['1-0', ['action', 'login', 'user', 'alice']]] });
  assert.deepEqual(streamRows, [['1-0', 'action=login  user=alice']]);
});

test('MongoDB virtual window, unambiguous tree paths, lazy JSON tree, and JSON5 comment filter validation', () => {
  const docs = Array.from({ length: 1000 }, (_, i) => ({
    _id: { $oid: `507f1f77bcf86cd79943${String(i).padStart(4, '0')}` },
    name: `User ${i}`,
    profile: { bio: `Bio ${i}`, deep: { level: 3, tags: ['a', 'b'] } },
    huge: { text: 'x'.repeat(2000) },
  }));

  assert.deepEqual(columnsOf(docs), ['_id', 'name', 'profile', 'huge']);
  assert.equal(cellText(docs[0]._id), 'ObjectId("507f1f77bcf86cd799430000")');
  assert.ok(cellText(docs[0].huge, 160).length <= 161);

  const win = computeVirtualWindow(docs.length, MONGO_TABLE_ROW_HEIGHT * 400, 392, MONGO_TABLE_ROW_HEIGHT, 10);
  assert.equal(win.start, 390);
  assert.equal(win.end, 424);
  assert.equal(win.topSpacer + (win.end - win.start) * MONGO_TABLE_ROW_HEIGHT + win.bottomSpacer, 1000 * MONGO_TABLE_ROW_HEIGHT);

  // Lazy JSON tree with unambiguous segment-encoded paths
  const rootPath = encodeJsonTreePath([0]);
  const profilePath = encodeJsonTreePath([0, 'profile']);
  const bioPath = encodeJsonTreePath([0, 'profile', 'bio']);
  const deepPath = encodeJsonTreePath([0, 'profile', 'deep']);
  const deepLevelPath = encodeJsonTreePath([0, 'profile', 'deep', 'level']);

  const initialRows = flattenJsonTree(docs.slice(0, 2), new Map(), 1, 0);
  assert.ok(initialRows.some((r) => r.path === rootPath && r.expanded === true));
  assert.ok(initialRows.some((r) => r.path === profilePath && r.expandable === true && r.expanded === false));
  assert.ok(!initialRows.some((r) => r.path === bioPath), 'depth 2 must stay collapsed by default');

  const afterExpand = flattenJsonTree(docs.slice(0, 2), new Map([[profilePath, true]]), 1, 0);
  assert.ok(afterExpand.some((r) => r.path === bioPath && r.depth === 2));
  assert.ok(afterExpand.some((r) => r.path === deepPath && r.expanded === false));
  assert.ok(!afterExpand.some((r) => r.path === deepLevelPath));

  // Unambiguous paths: nested { a: { b: [1] } } MUST NOT collide with literal { "a.b": [2] }
  const ambiguousDoc = [{ a: { b: [1] }, 'a.b': [2] }];
  const nestedA = encodeJsonTreePath([0, 'a']);
  const nestedAB = encodeJsonTreePath([0, 'a', 'b']);
  const literalAB = encodeJsonTreePath([0, 'a.b']);
  assert.notEqual(nestedAB, literalAB);
  const expandedNestedOnly = flattenJsonTree(
    ambiguousDoc,
    new Map([[nestedA, true], [nestedAB, true]]),
    1,
    0,
  );
  const uniquePaths = new Set(expandedNestedOnly.map((r) => r.path));
  assert.equal(uniquePaths.size, expandedNestedOnly.length, 'every tree row path must be unique');
  assert.equal(expandedNestedOnly.find((r) => r.path === nestedAB)?.expanded, true);
  assert.equal(expandedNestedOnly.find((r) => r.path === literalAB)?.expanded, false);
  assert.ok(expandedNestedOnly.some((r) => r.path === encodeJsonTreePath([0, 'a', 'b', 0])));
  assert.ok(!expandedNestedOnly.some((r) => r.path === encodeJsonTreePath([0, 'a.b', 0])));

  // JSON5 comment-compatible filter validation
  assert.equal(validateMongoObjectInput(''), null);
  assert.equal(validateMongoObjectInput('/* comment only */'), null);
  assert.equal(validateMongoObjectInput('/* note */ { age: 1 }'), null);
  assert.equal(validateMongoObjectInput('// leading comment\n{ age: { $gt: 18 }, /* trailing */ } // end'), null);
  assert.equal(validateMongoObjectInput('{ url: "https://example.com/*not-a-comment*/", active: true }'), null);
  assert.equal(validateMongoObjectInput("{ _id: ObjectId('507f1f77bcf86cd799439011'), name: 'Alice', }"), null);
  assert.equal(validateMongoObjectInput('age > 18'), 'not-object');
  assert.equal(validateMongoObjectInput('{ "name": "unterminated }'), 'unclosed-string');
  assert.equal(validateMongoObjectInput('{ a: [1, 2 }'), 'unbalanced-brackets');
  assert.equal(validateMongoObjectInput('/* unclosed comment { a: 1 }'), 'unclosed-comment');

  // Comment-only normalization before backend JSON5 parsing
  assert.equal(normalizeMongoObjectInput(''), '');
  assert.equal(normalizeMongoObjectInput('   '), '');
  assert.equal(normalizeMongoObjectInput('// comment only'), '');
  assert.equal(normalizeMongoObjectInput('/* block */ \n // line'), '');
  assert.equal(normalizeMongoObjectInput('  /* note */ { age: 1 }  '), '/* note */ { age: 1 }');

  // Document parser & formatter
  assert.equal(parseAndFormatDocument('[1, 2]').ok, false);
  assert.equal(parseAndFormatDocument('[1, 2]').kind, 'not-object');
  const formatted = parseAndFormatDocument('{"b":2,"a":1}');
  assert.equal(formatted.ok, true);
  assert.equal(formatted.formatted, '{\n  "b": 2,\n  "a": 1\n}');
});

test('All PR-B6 i18n keys exist without duplicates and translate cleanly across en, zh-CN, zh-TW, and ja', () => {
  const src = readFileSync(new URL('../src/messages-extra.ts', import.meta.url), 'utf8');
  const marker = '// Lane B PR-B6';
  const idx = src.indexOf(marker);
  assert.ok(idx !== -1, 'Missing // Lane B PR-B6 section in src/messages-extra.ts');
  const section = src.slice(idx, src.indexOf('};', idx));
  const keys = [...section.matchAll(/^\s*'((?:\\'|[^'])+)'\s*:/gm)].map((m) => m[1].replace(/\\'/g, "'"));
  assert.ok(keys.length >= 38, `Expected PR-B6 i18n keys, found ${keys.length}`);

  // Ensure no duplicate keys exist anywhere inside extraMessages (including trailing Object.assign blocks)
  const extraBlock = src.slice(src.indexOf('export const extraMessages'), src.indexOf('export const backendMessages'));
  const assignBlocks = [...src.matchAll(/Object\.assign\(extraMessages,\s*\{([\s\S]*?)\}\);/g)].map((m) => m[1]).join('\n');
  const allKeys = [...`${extraBlock}\n${assignBlocks}`.matchAll(/^\s*(?:'((?:\\'|[^'])+)'|"((?:\\"|[^"])+)")\s*:/gm)].map((m) =>
    (m[1] ?? m[2]).replace(/\\(['"])/g, '$1'),
  );
  const seen = new Set();
  for (const k of allKeys) {
    assert.ok(!seen.has(k), `Duplicate key in extraMessages: ${k}`);
    seen.add(k);
  }

  const sharedReusedKeys = [
    'a document must be a JSON object',
    'of {count}',
    'gone',
    'Copy failed. Try again.',
    'Retry',
    'Format JSON',
    'Unsaved changes',
  ];
  const placeholders = { command: 'FLUSHALL', from: 1, to: 50, total: 1000, count: 1000, shown: 3, name: 'user:1' };
  for (const key of [...keys, ...sharedReusedKeys]) {
    assert.ok(Array.isArray(extraMessages[key]) && extraMessages[key].length === 3, `Missing 3 translations for "${key}"`);
    for (const locale of ['en', 'zh-CN', 'zh-TW', 'ja']) {
      updateSettings({ language: locale });
      const out = key.includes('{') ? tf(key, placeholders) : t(key);
      assert.ok(out.length > 0, `Empty translation for "${key}" in ${locale}`);
      assert.ok(!/\{[a-z]+\}/.test(out), `Uninterpolated placeholder in "${out}" (${locale})`);
    }
  }
  updateSettings({ language: 'en' });
});

test('PR-B9 Redis CLI confirms EVAL/EVALSHA/FCALL/ACL DELUSER/MODULE UNLOAD in production and warns elsewhere', () => {
  const scriptCases = [
    ['EVAL "return 1" 0', 'EVAL'],
    ['  eval   "return redis.call(\'FLUSHALL\')" 0', 'EVAL'],
    ['"EvAlShA" deadbeef 0', 'EVALSHA'],
    ["  'fcall'  my_func 0", 'FCALL'],
  ];
  const adminCases = [
    ['ACL DELUSER alice', 'ACL DELUSER'],
    ['  "acl"   deluser  bob ', 'ACL DELUSER'],
    ["'MODULE'   UnLoAd  search", 'MODULE UNLOAD'],
    ['  module\tunload  ReJSON', 'MODULE UNLOAD'],
  ];

  const nonProdEnvs = ['local', 'development', 'testing', 'staging', 'none', '', undefined];

  for (const [cmd, expectedLabel] of scriptCases) {
    const prod = classifyRedisCommand(cmd, 'production');
    assert.equal(prod.action, 'confirm', `expected confirm in production for "${cmd}"`);
    assert.equal(prod.reason, 'server-script');
    assert.equal(prod.command, expectedLabel);

    for (const env of nonProdEnvs) {
      const res = classifyRedisCommand(cmd, env);
      assert.equal(res.action, 'warn', `expected inline warn in env=${String(env)} for "${cmd}"`);
      assert.equal(res.reason, 'server-script');
      assert.equal(res.command, expectedLabel);
    }
  }

  for (const [cmd, expectedLabel] of adminCases) {
    const prod = classifyRedisCommand(cmd, 'production');
    assert.equal(prod.action, 'confirm', `expected confirm in production for "${cmd}"`);
    assert.equal(prod.reason, 'admin-mutation');
    assert.equal(prod.command, expectedLabel);

    for (const env of nonProdEnvs) {
      const res = classifyRedisCommand(cmd, env);
      assert.equal(res.action, 'warn', `expected inline warn in env=${String(env)} for "${cmd}"`);
      assert.equal(res.reason, 'admin-mutation');
      assert.equal(res.command, expectedLabel);
    }
  }

  // Safe siblings stay allowed in all environments
  for (const safeCmd of ['ACL LIST', 'ACL WHOAMI', 'MODULE LIST', 'EVAL_RO "return 1" 0', 'FCALL_RO fn 0']) {
    for (const env of ['local', 'production']) {
      assert.equal(classifyRedisCommand(safeCmd, env).action, 'allow', `expected allow for "${safeCmd}" in ${env}`);
    }
  }
});

test('PR-B9 nosqlSplit clamps sizes safely for 1280px and 760px viewports and persists cleanly', () => {
  const max1280 = computeSplitMax(1280, SIDEBAR_MIN_WIDTH, SIDEBAR_MIN_MAIN_WIDTH, SIDEBAR_HARD_MAX_WIDTH, SIDEBAR_MAX_RATIO, 6);
  const max760 = computeSplitMax(760, SIDEBAR_MIN_WIDTH, SIDEBAR_MIN_MAIN_WIDTH, SIDEBAR_HARD_MAX_WIDTH, SIDEBAR_MAX_RATIO, 6);
  assert.equal(max1280, 480);
  assert.equal(max760, 304);
  assert.ok(760 - max760 - 6 >= SIDEBAR_MIN_MAIN_WIDTH, '760px max sidebar must preserve >=440px main width');

  assert.equal(clampSplitSize(999, SIDEBAR_MIN_WIDTH, max760), max760);
  assert.equal(clampSplitSize(50, SIDEBAR_MIN_WIDTH, max760), SIDEBAR_MIN_WIDTH);
  assert.equal(clampSplitSize(Number.NaN, SIDEBAR_MIN_WIDTH, max760), SIDEBAR_MIN_WIDTH);

  writeStoredSplitSize(NOSQL_SPLIT_KEYS.mongoSidebar, 290);
  assert.equal(readStoredSplitSize(NOSQL_SPLIT_KEYS.mongoSidebar), 290);
  writeStoredSplitSize(NOSQL_SPLIT_KEYS.mongoSidebar, null);
  assert.equal(readStoredSplitSize(NOSQL_SPLIT_KEYS.mongoSidebar), null);
});

test('PR-B9 styles.css section has zero hardcoded hex colors, balanced braces, and valid :root CSS variables', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const startMarker = '/* === Lane B PR-B9 === */';
  const endMarker = '/* === End Lane B PR-B9 === */';
  const startIdx = css.indexOf(startMarker);
  assert.ok(startIdx !== -1, 'Missing /* === Lane B PR-B9 === */ section in src/styles.css');
  const endIdx = css.indexOf(endMarker, startIdx);
  assert.ok(endIdx !== -1, 'Missing /* === End Lane B PR-B9 === */ end marker in src/styles.css');
  const prB9Css = css.slice(startIdx, endIdx + endMarker.length);

  // Zero hardcoded hex or rgb/hsl colors strictly within PR-B9 block
  const hexMatches = prB9Css.match(/#[0-9a-fA-F]{3,8}\b/g);
  assert.equal(hexMatches, null, `Found hardcoded hex color(s) in PR-B9 CSS: ${JSON.stringify(hexMatches)}`);
  const funcColorMatches = prB9Css.match(/\b(?:rgb|rgba|hsl|hsla)\s*\(/gi);
  assert.equal(funcColorMatches, null, `Found hardcoded rgb/hsl color(s) in PR-B9 CSS: ${JSON.stringify(funcColorMatches)}`);

  // Balanced braces across full file and PR-B9 block
  const countBraces = (text) => {
    let depth = 0;
    for (const ch of text) {
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        assert.ok(depth >= 0, 'Unbalanced closing brace in CSS');
      }
    }
    assert.equal(depth, 0, `Unclosed CSS brace(s): depth=${depth}`);
  };
  countBraces(css);
  countBraces(prB9Css);

  // Every var(--...) referenced in PR-B9 must be defined in :root
  const rootBlocks = [...css.matchAll(/:root(?:\[data-theme="dark"\])?\s*\{([\s\S]*?)\}/g)].map((m) => m[1]).join('\n');
  const definedVars = new Set([...rootBlocks.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
  const usedVars = [...new Set([...prB9Css.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)].map((m) => m[1]))];
  assert.ok(usedVars.length > 0, 'Expected semantic CSS variables in PR-B9 block');
  for (const v of usedVars) {
    assert.ok(definedVars.has(v), `PR-B9 CSS references undefined :root variable: ${v}`);
  }
});

test('PR-B9 i18n keys exist in all 4 locales with strict placeholder multisets, zero duplicates, and non-past-tense risk notices', () => {
  const src = readFileSync(new URL('../src/messages-extra.ts', import.meta.url), 'utf8');
  const marker = '// Lane B PR-B9';
  const idx = src.indexOf(marker);
  assert.ok(idx !== -1, 'Missing // Lane B PR-B9 section in src/messages-extra.ts');
  const endIdx = src.indexOf('});', idx);
  assert.ok(endIdx !== -1, 'Missing closing }); for PR-B9 Object.assign block');
  const section = src.slice(idx, endIdx);
  const keys = [...section.matchAll(/^\s*(?:'((?:\\'|[^'])+)'|"((?:\\"|[^"])+)")\s*:/gm)].map((m) =>
    (m[1] ?? m[2]).replace(/\\(['"])/g, '$1'),
  );
  assert.ok(keys.length >= 10, `Expected >=10 PR-B9 i18n keys, found ${keys.length}`);

  const extraBlock = src.slice(src.indexOf('export const extraMessages'), src.indexOf('export const backendMessages'));
  const assignBlocks = [...src.matchAll(/Object\.assign\(extraMessages,\s*\{([\s\S]*?)\}\);/g)].map((m) => m[1]).join('\n');
  const allKeys = [...`${extraBlock}\n${assignBlocks}`.matchAll(/^\s*(?:'((?:\\'|[^'])+)'|"((?:\\"|[^"])+)")\s*:/gm)].map((m) =>
    (m[1] ?? m[2]).replace(/\\(['"])/g, '$1'),
  );
  const seen = new Set();
  for (const k of allKeys) {
    assert.ok(!seen.has(k), `Duplicate key in extraMessages: ${k}`);
    seen.add(k);
  }

  const extractPlaceholders = (text) => [...text.matchAll(/\{[a-zA-Z0-9_]+\}/g)].map((m) => m[0]).sort();

  for (const key of keys) {
    const translations = extraMessages[key];
    assert.ok(Array.isArray(translations) && translations.length === 3, `Missing 3 translations for "${key}"`);
    const expectedPlaceholders = extractPlaceholders(key);
    for (const [ti, tr] of translations.entries()) {
      assert.ok(typeof tr === 'string' && tr.trim().length > 0, `Empty translation[${ti}] for "${key}"`);
      assert.deepEqual(
        extractPlaceholders(tr),
        expectedPlaceholders,
        `Placeholder multiset mismatch in translation[${ti}] for "${key}": got "${tr}"`,
      );
    }
    if (key.startsWith('Risk notice:')) {
      for (const text of [key, ...translations]) {
        assert.ok(
          !/\bran\b|\bmodified\b|已执行|已修改|実行しました|変更しました/i.test(text),
          `Risk notice must describe potential risk, not past-tense execution: "${text}"`,
        );
      }
    }
    for (const locale of ['en', 'zh-CN', 'zh-TW', 'ja']) {
      updateSettings({ language: locale });
      const out = key.includes('{command}') ? tf(key, { command: 'EVAL' }) : t(key);
      assert.ok(out.length > 0, `Empty translation for "${key}" in ${locale}`);
      assert.ok(!/\{[a-z]+\}/.test(out), `Uninterpolated placeholder in "${out}" (${locale})`);
    }
  }
  updateSettings({ language: 'en' });
});

test('PR-B9 + PR-B7 integration: zero legacy string CodeMirror themes remain anywhere under src/', () => {
  const srcRoot = fileURLToPath(new URL('../src', import.meta.url));
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry)) files.push(full);
    }
  };
  walk(srcRoot);
  assert.ok(files.length > 20, 'Expected to scan all src/ TS/TSX files');

  const legacyThemePattern = /<CodeMirror\b[^>]*\btheme=\{(?:[^}]*["'](?:dark|light)["'][^}]*)\}|<CodeMirror\b[^>]*\btheme=["'](?:dark|light)["']/gs;
  const offenders = [];
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    if (legacyThemePattern.test(content)) offenders.push(file);
  }
  assert.deepEqual(offenders, [], `Found legacy string CodeMirror theme prop in: ${offenders.join(', ')}`);

  // Confirm MongoWorkspace ShellView uses createEditorTheme(dark)
  const mongoSrc = readFileSync(join(srcRoot, 'components/MongoWorkspace.tsx'), 'utf8');
  assert.ok(mongoSrc.includes('createEditorTheme'), 'MongoWorkspace must import and use createEditorTheme');
});

test('1.5.0 P0: MongoDB lossless JSON formatter/validator preserves P4 tokens and rejects duplicates, non-objects, invalid escapes, and non-Int64/Double bare numbers', () => {
  const p4 = '{"n":9007199254740993,"v":1.2300e+40,"s":"a\\\\b\\"c\\n\\u4e2d"}';
  const res = formatMongoDocumentJson(p4);
  assert.equal(res.ok, true);
  assert.equal(
    res.formatted,
    '{\n  "n": 9007199254740993,\n  "v": 1.2300e+40,\n  "s": "a\\\\b\\"c\\n\\u4e2d"\n}',
  );
  assert.deepEqual(validateMongoDocumentJson(p4), res);
  assert.deepEqual(parseAndFormatDocument(p4), res);

  // Extended Int64, Double, zero variants, and explicit Extended JSON wrappers
  const extended = '{"big":-9007199254740993,"i64Max":9223372036854775807,"i64Min":-9223372036854775808,"d1e30":1e30,"dSmall":1.25e-7,"dMicro":0.000001,"dTrail":0.10,"dSub":5e-324,"negZero":-0,"negZeroF":-0.0,"negZeroE":-0e1,"oid":{"$oid":"0123456789abcdef01234567"},"dt":{"$date":"2026-01-01T00:00:00Z"},"nl":{"$numberLong":"9007199254740993"},"nd":{"$numberDecimal":"1e400"},"dbl":{"$numberDouble":"1e30"},"emoji":"\\ud83d\\ude00"}';
  const extRes = formatMongoDocumentJson(extended);
  assert.equal(extRes.ok, true);
  assert.ok(extRes.formatted.includes('-9007199254740993'));
  assert.ok(extRes.formatted.includes('9223372036854775807'));
  assert.ok(extRes.formatted.includes('-9223372036854775808'));
  assert.ok(extRes.formatted.includes('1e30'));
  assert.ok(extRes.formatted.includes('1.25e-7'));
  assert.ok(extRes.formatted.includes('0.000001'));
  assert.ok(extRes.formatted.includes('0.10'));
  assert.ok(extRes.formatted.includes('5e-324'));
  assert.ok(extRes.formatted.includes('-0'));
  assert.ok(extRes.formatted.includes('"$numberDecimal": "1e400"'));
  assert.ok(extRes.formatted.includes('\\ud83d\\ude00'));

  // Table/Tree readable formatting for $numberDouble and $numberLong wrappers
  assert.equal(cellText({ $numberDouble: '19.99' }), '19.99');
  assert.equal(cellText({ $numberDouble: '1e30' }), '1e30');
  assert.equal(cellText({ $numberLong: '42' }), '42');
  assert.equal(isExtendedJsonNumeric({ $numberDouble: '1e30' }), true);
  assert.equal(isExtendedJsonNumeric({ $numberLong: '42' }), true);
  assert.equal(isExtendedJsonNumeric({ $oid: '507f1f77bcf86cd799430000' }), false);

  // Key order preserved verbatim even for numeric-like keys
  const ordered = formatMongoDocumentJson('{"b":1,"2":2,"1":3,"a":4}');
  assert.equal(ordered.ok, true);
  assert.equal(ordered.formatted, '{\n  "b": 1,\n  "2": 2,\n  "1": 3,\n  "a": 4\n}');

  // Duplicate keys (top-level, nested, escape-equivalent) rejected with offending key name
  assert.deepEqual(formatMongoDocumentJson('{"d":1,"d":2}'), { ok: false, kind: 'duplicate-key', detail: 'd' });
  assert.deepEqual(formatMongoDocumentJson('{"a":{"k":1,"k":2}}'), { ok: false, kind: 'duplicate-key', detail: 'k' });
  assert.deepEqual(formatMongoDocumentJson('{"a":1,"\\u0061":2}'), { ok: false, kind: 'duplicate-key', detail: 'a' });

  // Non-object roots rejected
  for (const nonObj of ['[]', '[1,2]', '123', '"str"', 'null', 'true']) {
    assert.deepEqual(formatMongoDocumentJson(nonObj), { ok: false, kind: 'not-object' }, `Expected not-object for ${nonObj}`);
  }

  // Invalid syntax, invalid escapes, lone surrogates, and >256 nesting rejected
  const deep = `${'{"a":'.repeat(260)}1${'}'.repeat(260)}`;
  for (const bad of ['', '{"s":"\\x"}', '{"s":"raw\nnewline"}', '{"s":"\\ud800"}', '{"s":"\\udc00"}', '{"a":1,}', '{"a":1} extra', deep]) {
    assert.deepEqual(formatMongoDocumentJson(bad), { ok: false, kind: 'syntax' }, `Expected syntax error for ${bad.slice(0, 32)}`);
  }

  // Bare number rules: Int32/Int64 and exact-roundtrip f64 Double accepted; out-of-range bare numbers rejected (must use $numberDecimal)
  for (const okNum of [
    '-0',
    '-0.0',
    '-0e1',
    '9007199254740993',
    '9223372036854775807',
    '-9223372036854775808',
    '1.2300e+40',
    '1e30',
    '1.25e-7',
    '0.000001',
    '0.10',
    '2.50',
    '1e21',
    '1e-7',
    '5e-324',
    '1.7976931348623157e308',
  ]) {
    assert.equal(isBsonLosslessNumberToken(okNum), true, `Expected lossless Int64/Double accept for ${okNum}`);
  }
  for (const lossy of [
    '9223372036854775808',
    '-9223372036854775809',
    '99999999999999999999999999',
    '0.1000000000000000055511151231257827',
    '1.234567890123456789012345',
    '1e400',
    '1e-400',
    '1e99999',
    '12345678901234567890123456789012345',
  ]) {
    assert.equal(isBsonLosslessNumberToken(lossy), false, `Expected bare number reject for ${lossy}`);
    assert.deepEqual(formatMongoDocumentJson(`{"x":${lossy}}`), { ok: false, kind: 'precision', detail: lossy });
  }

  // 4-locale coverage for new Mongo lossless i18n keys
  const newKeys = [
    'Duplicate JSON key "{key}"; kept original document',
    'Duplicate JSON key; kept original document',
    'Number "{value}" cannot be stored losslessly as Int64 or Double; wrap it in {"$numberDecimal": "..."} (kept original document)',
    'Invalid JSON syntax; kept original document',
  ];
  for (const locale of ['en', 'zh-CN', 'zh-TW', 'ja']) {
    updateSettings({ language: locale });
    for (const key of newKeys) {
      const rendered = tf(key, { key: 'd', value: '1e400' });
      assert.ok(rendered.length > 0);
      assert.ok(!/\{[a-z]+\}/.test(rendered));
      if (locale !== 'en') {
        assert.notEqual(rendered, key.replace('{key}', 'd').replace('{value}', '1e400'));
      }
    }
  }
  updateSettings({ language: 'en' });
});
