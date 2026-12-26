// 调试快照存储与错误栈映射（P1.2，议题 #21 / #18）。
// 覆盖：单槽替换、TTL 过期、按 section/id 选读、清除语义、storage.session 持久化与降级。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DebugSnapshotStore, mapStackTrace, DEBUG_STORAGE_KEY } from '../src/debug.js';
import { OBSERVATION_KIND, OBSERVATION_VERSION } from '../src/envelope.js';

function memoryArea(initial = {}) {
  const data = { ...initial };
  const calls = { get: 0, set: 0, remove: 0 };
  return {
    data,
    calls,
    async get(keys) {
      calls.get++;
      const out = {};
      for (const k of [].concat(keys)) if (k in data) out[k] = JSON.parse(JSON.stringify(data[k]));
      return out;
    },
    async set(obj) {
      calls.set++;
      for (const [k, v] of Object.entries(obj)) data[k] = JSON.parse(JSON.stringify(v));
    },
    async remove(keys) {
      calls.remove++;
      for (const k of [].concat(keys)) delete data[k];
    },
  };
}

function sampleEnvelope() {
  return {
    kind: OBSERVATION_KIND,
    version: OBSERVATION_VERSION,
    meta: {
      browser: 'chrome', origin: 'https://example.com',
      startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:01.000Z',
      layers: ['page', 'runtime'], coverage: ['page.renderedHtml'], gaps: ['request'],
    },
    catalog: {
      page: [{ id: 'page:1', phase: 'final', summary: 'rendered HTML', bytes: 10 }],
      request: [],
      runtime: [
        { id: 'runtime:stage:1', kind: 'stage', name: 'received', summary: 'received (0ms)' },
        { id: 'runtime:error:1', kind: 'error', code: 'SCRIPT_ERROR', stage: 'run', summary: 'SCRIPT_ERROR: boom' },
      ],
    },
  };
}

function sampleDetails() {
  return {
    page: [{ id: 'page:1', phase: 'final', url: 'https://example.com/', title: 'T', html: '<html></html>' }],
    request: [],
    runtime: [
      { id: 'runtime:stage:1', kind: 'stage', name: 'received' },
      { id: 'runtime:error:1', kind: 'error', code: 'SCRIPT_ERROR', stage: 'run', message: 'boom' },
    ],
  };
}

test('put：生成随机 debugId 与 5 分钟过期时间；新快照替换旧快照', async () => {
  let clock = 1_000_000;
  const store = new DebugSnapshotStore({ now: () => clock });
  const first = await store.put({ capability: '/get-item', name: 'get-item', browser: 'chrome', envelope: sampleEnvelope(), details: sampleDetails() });
  assert.match(first.debugId, /^dbg-/);
  assert.equal(first.expiresAtMs - clock, 5 * 60 * 1000);
  assert.equal(first.expiresAt, new Date(first.expiresAtMs).toISOString());

  const shown = await store.show(first.debugId);
  assert.equal(shown.ok, true);
  assert.equal(shown.result.capability, '/get-item');
  assert.equal(shown.result.name, 'get-item');
  assert.equal(shown.result.browser, 'chrome');
  assert.equal(shown.result.meta.layers[0], 'page');
  assert.equal(shown.result.catalog.runtime.length, 2);
  assert.equal(shown.result.details.page.length, 1);
  assert.deepEqual(shown.result.missing, []);

  clock += 1000;
  const second = await store.put({ capability: '/other', envelope: sampleEnvelope(), details: sampleDetails() });
  assert.notEqual(second.debugId, first.debugId);
  const old = await store.show(first.debugId);
  assert.equal(old.ok, false);
  assert.equal(old.error.code, 'DEBUG_SNAPSHOT_NOT_FOUND');
  const fresh = await store.show(second.debugId);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.result.capability, '/other');
});

test('show：过期返回 DEBUG_SNAPSHOT_EXPIRED 并清除；未知 id 返回 DEBUG_SNAPSHOT_NOT_FOUND；缺 id / 非法 section 为 INVALID_PARAMS', async () => {
  let clock = 5000;
  const store = new DebugSnapshotStore({ now: () => clock });
  const empty = await store.show('dbg-nope');
  assert.equal(empty.ok, false);
  assert.equal(empty.error.code, 'DEBUG_SNAPSHOT_NOT_FOUND');

  const { debugId } = await store.put({ envelope: sampleEnvelope(), details: sampleDetails() });
  const badSection = await store.show(debugId, { section: 'cookies' });
  assert.equal(badSection.ok, false);
  assert.equal(badSection.error.code, 'INVALID_PARAMS');
  const missingId = await store.show('');
  assert.equal(missingId.error.code, 'INVALID_PARAMS');

  // 刚到期不算过期（严格大于 expiresAt 才算）
  clock += 5 * 60 * 1000;
  const atBoundary = await store.show(debugId);
  assert.equal(atBoundary.ok, true);

  clock += 1;
  const expired = await store.show(debugId);
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, 'DEBUG_SNAPSHOT_EXPIRED');
  assert.match(expired.error.message, /5 分钟/);
  // 过期后快照已清除：再查变成 NOT_FOUND
  const after = await store.show(debugId);
  assert.equal(after.error.code, 'DEBUG_SNAPSHOT_NOT_FOUND');
});

test('show：按 section 限定类别、按 id 选读并报告 missing；只读不改存储', async () => {
  const area = memoryArea();
  const store = new DebugSnapshotStore({ area });
  const { debugId } = await store.put({ envelope: sampleEnvelope(), details: sampleDetails() });

  const onlyRuntime = await store.show(debugId, { section: 'runtime' });
  assert.equal(onlyRuntime.ok, true);
  assert.equal(onlyRuntime.result.details.runtime.length, 2);
  assert.equal(onlyRuntime.result.details.page.length, 0);
  assert.equal(onlyRuntime.result.details.request.length, 0);
  assert.deepEqual(onlyRuntime.result.missing, []);

  const byId = await store.show(debugId, { ids: ['runtime:error:1', 'page:1', 'req:9'] });
  assert.equal(byId.ok, true);
  assert.equal(byId.result.details.runtime.length, 1);
  assert.equal(byId.result.details.runtime[0].id, 'runtime:error:1');
  assert.equal(byId.result.details.page.length, 1);
  assert.deepEqual(byId.result.missing, ['req:9']);

  // section 限定后跨类别 id 找不到，进 missing
  const scoped = await store.show(debugId, { section: 'page', ids: ['runtime:error:1', 'page:1'] });
  assert.equal(scoped.result.details.page.length, 1);
  assert.deepEqual(scoped.result.missing, ['runtime:error:1']);

  assert.equal((await store.show(debugId)).ok, true, '重复读取仍然有效');
});

test('clear：不带 id 清掉当前快照；带 id 只在匹配时清除；幂等且不报错', async () => {
  const store = new DebugSnapshotStore();
  const none = await store.clear();
  assert.deepEqual(none, { ok: true, result: { cleared: false } });

  const { debugId } = await store.put({ envelope: sampleEnvelope(), details: sampleDetails() });
  const wrong = await store.clear('dbg-other');
  assert.deepEqual(wrong, { ok: true, result: { cleared: false } });
  assert.equal((await store.show(debugId)).ok, true, '错 id 的 clear 不得误删');

  const hit = await store.clear(debugId);
  assert.deepEqual(hit, { ok: true, result: { cleared: true } });
  assert.equal((await store.show(debugId)).error.code, 'DEBUG_SNAPSHOT_NOT_FOUND');
});

test('storage.session：快照跨实例可读，clear/过期即移除；storage 写失败退回内存不丢当前会话', async () => {
  const area = memoryArea();
  const first = new DebugSnapshotStore({ area });
  const { debugId } = await first.put({ capability: '/x', envelope: sampleEnvelope(), details: sampleDetails() });
  assert.ok(area.data[DEBUG_STORAGE_KEY], '快照写入 storage.session');
  assert.equal(area.data[DEBUG_STORAGE_KEY].debugId, debugId);

  // Service Worker 被挂起后新实例从 storage.session 找回
  const second = new DebugSnapshotStore({ area });
  const shown = await second.show(debugId);
  assert.equal(shown.ok, true);
  assert.equal(shown.result.capability, '/x');

  const cleared = await second.clear(debugId);
  assert.deepEqual(cleared, { ok: true, result: { cleared: true } });
  assert.equal(area.data[DEBUG_STORAGE_KEY], undefined);

  // 写入抛错：仍能在本实例内存中读取
  const broken = {
    async get() { throw new Error('session storage unavailable'); },
    async set() { throw new Error('session storage unavailable'); },
    async remove() { throw new Error('session storage unavailable'); },
  };
  const store = new DebugSnapshotStore({ area: broken });
  const saved = await store.put({ capability: '/offline', envelope: sampleEnvelope(), details: sampleDetails() });
  const found = await store.show(saved.debugId);
  assert.equal(found.ok, true);
  assert.equal(found.result.capability, '/offline');
  assert.deepEqual(await store.clear(saved.debugId), { ok: true, result: { cleared: true } });
  assert.equal((await store.show(saved.debugId)).error.code, 'DEBUG_SNAPSHOT_NOT_FOUND');
});

test('handleQuery：按 action 分发；未知 action 报 INVALID_PARAMS', async () => {
  const store = new DebugSnapshotStore();
  const { debugId } = await store.put({ capability: '/a', envelope: sampleEnvelope(), details: sampleDetails() });
  const shown = await store.handleQuery({ action: 'show', debugId, section: 'runtime', ids: ['runtime:stage:1'] });
  assert.equal(shown.ok, true);
  assert.equal(shown.result.details.runtime.length, 1);
  const cleared = await store.handleQuery({ action: 'clear', debugId });
  assert.deepEqual(cleared, { ok: true, result: { cleared: true } });
  const bad = await store.handleQuery({ action: 'dump' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'INVALID_PARAMS');
});

test('mapStackTrace：只映射注入代码行到 .agent.js，跳过其它脚本帧并裁剪帧数', () => {
  const stack = [
    'Error: boom',
    '    at <anonymous>:12:9',
    '    at other (https://example.com/app.js:12:1)',
    '    at async <anonymous>:14:3',
    '    at <anonymous>:1:1',
    '    at <anonymous>:2:2',
    '    at <anonymous>:3:3',
  ].join('\n');
  const mapped = mapStackTrace(stack, { bodyLine: 10, bodySourceLine: 40, bodyLineCount: 5, maxFrames: 3 });
  assert.equal(mapped.line, 42);
  const lines = mapped.stack.split('\n');
  assert.equal(lines.length, 4, '最多 3 帧 + 截断提示');
  assert.equal(lines[0], 'at .agent.js:42:9');
  assert.equal(lines[1], 'at other (https://example.com/app.js:12:1)', '页面脚本帧行号不能被改成 .agent.js');
  assert.equal(lines[2], 'at .agent.js:44:3');
  assert.match(lines[3], /^… \(\+\d+ frames\)$/);

  // 注入代码可能以 userscript 路径出现在栈里
  const named = mapStackTrace('    at userscript.html (userscript.html?name=x:12:2)', { bodyLine: 10, bodySourceLine: 40, bodyLineCount: 5 });
  assert.equal(named.line, 42);
  assert.equal(named.stack, 'at userscript.html (.agent.js:42:2)');

  const empty = mapStackTrace('', { bodyLine: 10, bodySourceLine: 40, bodyLineCount: 5 });
  assert.deepEqual({ stack: empty.stack, line: empty.line }, { stack: '', line: null });
  const plain = mapStackTrace('Error: x\n    at foo (https://example.com/app.js:12:1)', { bodyLine: 10, bodySourceLine: 40, bodyLineCount: 5 });
  assert.equal(plain.line, null);
  assert.match(plain.stack, /app\.js:12:1/);
});
