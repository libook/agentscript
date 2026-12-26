import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findScripts, FIND_LIMITS } from '../src/find.js';
import { ScriptStore } from '../src/store.js';
import { memoryStorage } from '../src/channel.js';

// 只读检索（议题 #22 / P0.5）：纯函数匹配 + 存储层封装。
const record = (over = {}) => ({
  id: '/notes',
  namespace: null,
  name: 'notes',
  description: '读取订单备注',
  enabled: true,
  matches: ['https://example.com/orders/*'],
  excludes: [],
  methods: ['GET', 'HEAD'],
  source: 'line one\nconst price = 1\nline three\n',
  ...over,
});

test('find --text：在标识、描述与源码里做不区分大小写的字面搜索（带行号片段）', () => {
  const records = [
    record({
      id: 'alice/todos',
      namespace: 'alice',
      name: 'todos',
      description: '读取 todo 列表',
      source: '// @name todos\nasync () => {\n  const Price = document.querySelector(".price");\n  return Price;\n}\n',
    }),
    record(),
    record({ id: 'bob/orders', namespace: 'bob', name: 'orders', description: '导出订单', source: 'async () => ({ price: 1 });\n' }),
  ];

  const r = findScripts(records, { mode: 'text', value: 'PRICE' });
  assert.equal(r.truncated, false);
  // 按标识排序：/notes、alice/todos、bob/orders
  assert.deepEqual(r.matches.map((m) => m.id), ['/notes', 'alice/todos', 'bob/orders']);

  const todos = r.matches.find((m) => m.id === 'alice/todos');
  assert.equal(todos.enabled, true);
  assert.equal(todos.description, '读取 todo 列表');
  assert.equal(todos.source, undefined, '检索结果不回显完整源码');
  assert.deepEqual(todos.hits.map((h) => [h.field, h.line]), [['source', 3], ['source', 4]], '命中带 1-based 行号');
  assert.match(todos.hits[0].snippet, /Price = document\.querySelector\("\.price"\)/);
  assert.match(todos.hits[1].snippet, /return Price/);
});

test('find --text：覆盖空源码、默认方法与停用脚本（停用仍可检索，带 enabled:false）', () => {
  const r = findScripts(
    [
      record({ id: 'a/one', namespace: 'a', name: 'one', description: 'about needle', enabled: false, source: '' }),
      record({ id: 'b/two', namespace: 'b', name: 'two', description: '别的', source: 'const needle = 1;' }),
      record({ id: 'c/three', namespace: 'c', name: 'three', description: '无命中', source: 'const other = 1;' }),
    ],
    { mode: 'text', value: 'needle' },
  );
  assert.deepEqual(r.matches.map((m) => m.id), ['a/one', 'b/two']);
  assert.equal(r.matches[0].enabled, false);
  assert.deepEqual(r.matches[0].hits.map((h) => h.field), ['description']);
  assert.equal(r.matches[0].hits[0].line, undefined, '描述命中不带行号');
  assert.equal(r.matches[1].hits[0].line, 1);
  assert.equal(r.matches.some((m) => m.id === 'c/three'), false);
});

test('find --text：条数、命中数与片段长度都有上限并标记 truncated', () => {
  const manyLines = Array.from({ length: 12 }, (_, i) => `const needle_${i} = ${i};`).join('\n');
  const single = findScripts([record({ source: manyLines })], { mode: 'text', value: 'needle' });
  assert.equal(single.matches[0].hits.length, FIND_LIMITS.maxHitsPerScript);
  assert.equal(single.matches[0].truncated, true, '单个脚本命中超限时标注');
  assert.equal(single.truncated, true, '顶层也要标注结果不完整');
  assert.deepEqual(single.matches[0].hits.map((h) => h.line), [1, 2, 3, 4, 5]);

  const longLine = `prefix ${'x'.repeat(300)} needle ${'y'.repeat(300)} suffix`;
  const clipped = findScripts([record({ source: longLine })], { mode: 'text', value: 'needle' });
  const snippet = clipped.matches[0].hits[0].snippet;
  assert.ok(snippet.length <= FIND_LIMITS.snippetMax, `片段长度 ${snippet.length} 超限`);
  assert.match(snippet, /….*needle.*…/, '裁剪后的片段保留命中词与省略号');
  assert.equal(clipped.truncated, false, '只是片段裁剪、命中条数未超限时不标 truncated');

  const clippedWithCustomMax = findScripts(
    [record({ source: longLine })],
    { mode: 'text', value: 'needle' },
    { ...FIND_LIMITS, snippetMax: 60 },
  );
  assert.ok(clippedWithCustomMax.matches[0].hits[0].snippet.length <= 60);

  const three = [
    record({ id: 'a/1', namespace: 'a', name: '1', description: 'needle' }),
    record({ id: 'b/2', namespace: 'b', name: '2', description: 'needle' }),
    record({ id: 'c/3', namespace: 'c', name: '3', description: 'needle' }),
  ];
  const limited = findScripts(three, { mode: 'text', value: 'needle' }, { ...FIND_LIMITS, maxScripts: 2 });
  assert.equal(limited.matches.length, 2);
  assert.equal(limited.truncated, true, '脚本条数超限时标注');
});

test('find --url：只列 @match 命中且未被 @exclude 排除的脚本，并给出命中模式', () => {
  const records = [
    record({ id: '/notes', matches: ['https://example.com/orders/*', 'https://example.com/*'] }),
    record({ id: '/excluded', matches: ['https://example.com/*'], excludes: ['https://example.com/orders/private/*'] }),
    record({ id: '/other', matches: ['https://other.test/*'] }),
  ];
  const hit = findScripts(records, { mode: 'url', value: 'https://example.com/orders/42' });
  assert.deepEqual(hit.matches.map((m) => m.id), ['/excluded', '/notes']);
  assert.equal(
    hit.matches.find((m) => m.id === '/notes').matchedPattern,
    'https://example.com/orders/*',
    '返回第一条命中的 @match 模式',
  );
  assert.equal(hit.matches.find((m) => m.id === '/excluded').matchedPattern, 'https://example.com/*');
  assert.equal(hit.truncated, false);

  const excluded = findScripts(records, { mode: 'url', value: 'https://example.com/orders/private/1' });
  assert.equal(excluded.matches.some((m) => m.id === '/excluded'), false, '被 @exclude 排除的不出现');
  assert.equal(excluded.matches.some((m) => m.id === '/notes'), true, '/notes 仍命中 @match 且未被排除');

  const none = findScripts(records, { mode: 'url', value: 'https://nobody.test/' });
  assert.deepEqual(none, { matches: [], truncated: false });
});

test('find --method：按声明的 HTTP 方法过滤，未声明时按默认 GET/HEAD', () => {
  const records = [
    record({ id: '/read', methods: ['GET', 'HEAD'] }),
    record({ id: '/write', methods: ['GET', 'POST'] }),
    record({ id: '/legacy', methods: undefined }),
  ];
  const post = findScripts(records, { mode: 'method', value: 'post' });
  assert.deepEqual(post.matches.map((m) => m.id), ['/write']);
  assert.deepEqual(post.matches[0].methods, ['GET', 'POST']);

  const get = findScripts(records, { mode: 'method', value: 'GET' });
  assert.deepEqual(get.matches.map((m) => m.id), ['/legacy', '/read', '/write'].sort());
  assert.deepEqual(get.matches.find((m) => m.id === '/legacy').methods, ['GET', 'HEAD']);

  const del = findScripts(records, { mode: 'method', value: 'DELETE' });
  assert.deepEqual(del, { matches: [], truncated: false });
});

test('store.find：只读返回匹配，参数非法返回 INVALID_PARAMS，且不改动存储', async () => {
  const storage = memoryStorage();
  const store = new ScriptStore(storage);
  const script = (name, ns, desc, extra = '') => `// ==AgentScript==
// @name ${name}
// @namespace ${ns}
// @description ${desc}
// @match https://example.com/*
// @entry https://example.com/x
// ==/AgentScript==
/* @schema
{ "params": { "type": "object", "properties": {}, "additionalProperties": false } }
*/
async () => { const marker = 1; return marker; };
${extra}`;
  await store.install(store.prepare(script('alpha', 'team', '读取订单列表')));
  await store.install(store.prepare(script('beta', 'team', '提交订单表单', '// tail')));
  const before = structuredClone(await storage.get(['scripts']));

  const r = await store.find({ mode: 'text', value: 'marker' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.matches.map((m) => m.id), ['team/alpha', 'team/beta']);
  assert.equal(r.matches[0].hits[0].field, 'source');

  const byUrl = await store.find({ mode: 'url', value: 'https://example.com/page' });
  assert.deepEqual(byUrl.matches.map((m) => m.id), ['team/alpha', 'team/beta']);

  const invalid = [
    await store.find({ mode: 'regex', value: 'x' }),
    await store.find({ mode: 'text', value: '   ' }),
    await store.find({ mode: 'text' }),
    await store.find(),
  ];
  for (const bad of invalid) {
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'INVALID_PARAMS');
  }
  assert.deepEqual(await storage.get(['scripts']), before, '只读检索不改动脚本库');
  const rawAfter = await storage.get(['outbox', 'invocations', 'invocationLog']);
  assert.deepEqual(rawAfter, {}, '只读检索不写 outbox / 调用记录');
});
