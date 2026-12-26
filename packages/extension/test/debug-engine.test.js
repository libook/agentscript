// `run --debug` 基础诊断（P1.2，议题 #21 / #18）：
// 结果/错误附 debug 摘要、观测信封落内存快照、错误行号映射与裁剪栈、console/选择器未命中采集、
// 最终页面 HTML 脱敏、临时页始终关闭、TTL/替换/清除生效、未开启调试不落快照。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ScriptStore } from '../src/store.js';
import { ExecutionEngine } from '../src/engine.js';
import { DebugSnapshotStore } from '../src/debug.js';
import { memoryStorage } from '../src/channel.js';

const SOURCE = `// ==AgentScript==
// @name    get-item
// @match   https://example.com/items/*
// @entry   https://example.com/items/{{id}}
// @timeout 2
// ==/AgentScript==
/* @schema
{ "params": { "type":"object", "properties": { "id": {"type":"string"} }, "required":["id"], "additionalProperties": false } }
*/
async (params) => {
  console.log('hello', params.id, 'alice@example.com');
  console.warn('warn Bearer secret-token-value-1234567890abcdef');
  document.querySelector('#missing');
  document.querySelectorAll('.nope');
  return { id: params.id, title: document.title };
}
`;

const THROW_SOURCE = `// ==AgentScript==
// @name    get-item
// @match   https://example.com/items/*
// @entry   https://example.com/items/{{id}}
// @timeout 2
// ==/AgentScript==
/* @schema
{ "params": { "type":"object", "properties": { "id": {"type":"string"} }, "required":["id"], "additionalProperties": false } }
*/
async (params) => {
  const email = 'alice@example.com';
  await Promise.resolve();
  throw new Error('boom ' + email + ' for ' + params.id);
}
`;

class FakeDocument {
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getElementById() { return null; }
}

function makeDoc() {
  const doc = new FakeDocument();
  doc.title = 'Item page';
  doc.readyState = 'complete';
  doc.visibilityState = 'visible';
  doc.documentElement = {
    outerHTML: '<html><head><meta name="csrf-token" content="csrf-secret-token-1234567890"></head><body><input type="password" value="hunter2"><p>contact alice@example.com</p></body></html>',
  };
  return doc;
}

function mockApi({ finalUrl, executeImpl, loadStatus = 'complete' } = {}) {
  const calls = { created: [], removed: [], executed: [] };
  let nextId = 1;
  const tabs = new Map();
  const committedListeners = new Set();
  const removedListeners = new Set();
  return {
    calls,
    webNavigation: {
      onCommitted: {
        addListener(f) { committedListeners.add(f); },
        removeListener(f) { committedListeners.delete(f); },
      },
    },
    tabs: {
      async create({ url, active }) {
        const id = nextId++;
        tabs.set(id, { id, url: finalUrl ?? url, status: loadStatus });
        calls.created.push({ id, url, active });
        return { id };
      },
      async get(id) {
        if (!tabs.has(id)) throw new Error('no tab');
        const t = tabs.get(id);
        return { id: t.id, url: t.url, status: t.status };
      },
      async remove(id) {
        const existed = tabs.delete(id);
        calls.removed.push(id);
        if (existed) {
          for (const f of [...removedListeners]) f(id, { windowId: 1, isWindowClosing: false });
        }
      },
      onRemoved: {
        addListener(f) { removedListeners.add(f); },
        removeListener(f) { removedListeners.delete(f); },
      },
    },
    userScripts: {
      async execute(injection) {
        calls.executed.push(injection);
        if (executeImpl) return executeImpl(injection);
        return [{ result: { ok: true } }];
      },
    },
  };
}

function fakeChannel() {
  const sent = [];
  return {
    sent,
    sendResult(id, result, bytes, debug) {
      const m = { type: 'result', id, result };
      if (debug) m.debug = debug;
      sent.push(m);
    },
    sendError(id, code, message, bytes, debug) {
      const m = { type: 'error', id, code, message, bytes };
      if (debug) m.debug = debug;
      sent.push(m);
    },
  };
}

// 在 Node 里真实执行包裹脚本；通过参数注入 document/location/console/Document 以验证采集与还原。
function pageExec({ document: doc, pageConsole, Document, Element, DocumentFragment, url = 'https://example.com/items/a1' }) {
  return async ({ js }) => {
    const u = new URL(url);
    const location = {
      href: u.href, protocol: u.protocol, hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search,
    };
    try {
      const fn = new Function(
        'document', 'location', 'console', 'Document', 'Element', 'DocumentFragment', 'code',
        'return eval(code);',
      );
      const result = await fn(doc, location, pageConsole, Document, Element, DocumentFragment, js[0].code);
      return [{ result }];
    } catch (e) {
      return [{ error: String(e) }];
    }
  };
}

const waitFor = async (cond, ms = 1000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
};

async function setup(_t, { source = SOURCE, apiOpts = {}, ttlMs, now } = {}) {
  const storage = memoryStorage();
  const store = new ScriptStore(storage);
  const prepared = store.prepare(source);
  await store.install(prepared);
  const [script] = await store.list();
  const debugStore = new DebugSnapshotStore({ ttlMs: ttlMs ?? 5 * 60 * 1000, now });
  const api = mockApi(apiOpts);
  const channel = fakeChannel();
  const engine = new ExecutionEngine({
    api, store, channel, debugStore, browser: 'chrome', ...(now ? { now } : {}),
  });
  api.tabs.onRemoved.addListener((tabId, info) => engine.handleTabRemoved(tabId, info));
  return { store, api, channel, engine, debugStore, script };
}

function makePageConsole() {
  const calls = [];
  const pageConsole = {
    log(...a) { calls.push(['log', ...a]); },
    info(...a) { calls.push(['info', ...a]); },
    warn(...a) { calls.push(['warn', ...a]); },
    error(...a) { calls.push(['error', ...a]); },
    debug(...a) { calls.push(['debug', ...a]); },
  };
  return { pageConsole, calls };
}

test('调试成功：结果附带 debug 摘要；快照含阶段时序、脱敏 console、选择器未命中、最终页面 HTML；临时页关闭且包裹全部还原', async () => {
  const { pageConsole, calls: consoleCalls } = makePageConsole();
  const origLog = pageConsole.log;
  const origWarn = pageConsole.warn;
  const origQS = FakeDocument.prototype.querySelector;
  const origQSA = FakeDocument.prototype.querySelectorAll;
  const origGEBI = FakeDocument.prototype.getElementById;
  const doc = makeDoc();
  const { api, channel, engine, debugStore, script } = await setup(null, {
    apiOpts: { executeImpl: pageExec({ document: doc, pageConsole, Document: FakeDocument, Element: undefined, DocumentFragment: undefined }) },
  });
  await engine.handleInvoke({ id: 'inv-1', capability: script.id, params: { id: 'a1' }, debug: true });

  assert.equal(channel.sent.length, 1);
  const [msg] = channel.sent;
  assert.equal(msg.type, 'result');
  assert.deepEqual(msg.result, { id: 'a1', title: 'Item page' });
  assert.ok(msg.debug, '成功结果也要带 debug 摘要');
  assert.match(msg.debug.debugId, /^dbg-/);
  assert.ok(Date.parse(msg.debug.expiresAt) > Date.now());
  assert.equal(msg.debug.meta.browser, 'chrome');
  assert.equal(msg.debug.meta.origin, 'https://example.com');
  assert.deepEqual(msg.debug.meta.layers, ['page', 'request', 'runtime']);
  assert.ok(msg.debug.meta.coverage.includes('page.renderedHtml'));
  assert.ok(msg.debug.meta.coverage.includes('request.fetch'));
  assert.ok(msg.debug.meta.gaps.includes('request.page-initiated'));
  assert.ok(msg.debug.meta.gaps.includes('request.cookies'));
  assert.equal(msg.debug.catalog.page.length, 1);
  const runtimeKinds = msg.debug.catalog.runtime.map((e) => e.kind);
  assert.ok(runtimeKinds.includes('stage'));
  assert.ok(runtimeKinds.includes('console'));
  assert.ok(runtimeKinds.includes('selector'));
  // 清单摘要不夹带详情
  assert.ok(!JSON.stringify(msg.debug).includes('hunter2'));
  assert.ok(!JSON.stringify(msg.debug).includes('alice@example.com'));

  // 临时页始终关闭
  assert.deepEqual(api.calls.removed, [1]);
  // console 与 DOM 查询方法在 finally 还原，且原方法照常被调用
  assert.equal(pageConsole.log, origLog);
  assert.equal(pageConsole.warn, origWarn);
  assert.equal(FakeDocument.prototype.querySelector, origQS);
  assert.equal(FakeDocument.prototype.querySelectorAll, origQSA);
  assert.equal(FakeDocument.prototype.getElementById, origGEBI);
  assert.ok(consoleCalls.some((c) => c[0] === 'log' && c[1] === 'hello'));
  assert.ok(consoleCalls.some((c) => c[0] === 'warn'));

  const shown = await debugStore.show(msg.debug.debugId);
  assert.equal(shown.ok, true);
  assert.equal(shown.result.capability, script.id);
  assert.equal(shown.result.name, 'get-item');
  assert.equal(shown.result.browser, 'chrome');
  assert.deepEqual(shown.result.catalog, msg.debug.catalog);
  assert.ok(shown.result.meta.endedAt);
  assert.deepEqual(shown.result.missing, []);

  // 阶段时序：引擎侧阶段 + 页面内阶段（entry/run）
  const stages = shown.result.details.runtime.filter((e) => e.kind === 'stage').map((e) => e.name);
  for (const name of ['received', 'validated', 'tab_created', 'load_complete', 'url_checked', 'inject_started']) {
    assert.ok(stages.includes(name), `缺少阶段 ${name}：${stages.join(',')}`);
  }
  assert.ok(stages.includes('executed'));
  assert.ok(stages.includes('entry'));
  assert.ok(stages.includes('run'));
  const stageEntry = shown.result.details.runtime.find((e) => e.kind === 'stage' && e.name === 'run');
  assert.equal(typeof stageEntry.durationMs, 'number');
  assert.equal(typeof stageEntry.sinceStartMs, 'number');

  // console：保留文字但局部脱敏（邮箱 / Bearer 凭据）
  const consoleEntries = shown.result.details.runtime.filter((e) => e.kind === 'console');
  const logEntry = consoleEntries.find((e) => e.level === 'log');
  assert.ok(logEntry.text.includes('hello a1'));
  assert.ok(!logEntry.text.includes('alice@example.com'));
  assert.match(logEntry.text, /\*\*\*@example\.com/);
  const warnEntry = consoleEntries.find((e) => e.level === 'warn');
  assert.ok(!warnEntry.text.includes('secret-token-value'));
  assert.match(warnEntry.text, /<redacted:secret#\d+>/);

  // 选择器未命中
  const misses = shown.result.details.runtime.filter((e) => e.kind === 'selector');
  assert.deepEqual(misses.map((m) => `${m.method}:${m.selector}`), ['querySelector:#missing', 'querySelectorAll:.nope']);

  // 最终页面 HTML：保留结构，局部脱敏
  const page = shown.result.details.page[0];
  assert.equal(page.phase, 'final');
  assert.equal(page.title, 'Item page');
  assert.equal(page.readyState, 'complete');
  assert.equal(page.url, 'https://example.com/items/a1');
  assert.ok(page.html.includes('<input type="password"'), '保留密码输入框结构');
  assert.ok(!page.html.includes('hunter2'), '密码值被脱敏');
  assert.ok(!page.html.includes('alice@example.com'));
  assert.match(page.html, /\*\*\*@example\.com/);
  assert.ok(!page.html.includes('csrf-secret-token-1234567890'), 'CSRF meta 内容被脱敏');
});

test('调试失败（脚本抛错）：错误结果附 debug 摘要；快照错误条目含阶段、name、脱敏 message、映射到 .agent.js 的行号与裁剪栈', async () => {
  const { pageConsole } = makePageConsole();
  const doc = makeDoc();
  const { api, channel, engine, debugStore, script } = await setup(null, {
    source: THROW_SOURCE,
    apiOpts: { executeImpl: pageExec({ document: doc, pageConsole, Document: FakeDocument }) },
  });
  const expectedLine = THROW_SOURCE.split('\n').findIndex((l) => l.includes('throw new Error')) + 1;
  await engine.handleInvoke({ id: 'inv-err', capability: script.id, params: { id: 'a1' }, debug: true });

  const [msg] = channel.sent;
  assert.equal(msg.type, 'error');
  assert.equal(msg.code, 'SCRIPT_ERROR');
  assert.ok(msg.debug, '失败结果也要带 debug 摘要');
  assert.match(msg.debug.catalog.runtime.find((e) => e.kind === 'error').summary, /SCRIPT_ERROR/);
  assert.equal(msg.debug.catalog.runtime.find((e) => e.kind === 'error').line, expectedLine);
  assert.deepEqual(api.calls.removed, [1]);

  const shown = await debugStore.show(msg.debug.debugId);
  assert.equal(shown.ok, true);
  const err = shown.result.details.runtime.find((e) => e.kind === 'error');
  assert.ok(err);
  assert.equal(err.code, 'SCRIPT_ERROR');
  assert.equal(err.name, 'Error');
  assert.equal(err.stage, 'run');
  assert.equal(err.line, expectedLine, '错误行号映射回 .agent.js');
  assert.ok(!err.message.includes('alice@example.com'), '错误 message 已脱敏');
  assert.match(err.message, /\*\*\*@example\.com/);
  assert.match(err.stack, new RegExp(`\\.agent\\.js:${expectedLine}:\\d+`));
  const stackLines = err.stack.split('\n');
  assert.ok(stackLines.length <= 7, `裁剪栈最多 6 帧 + 截断提示：${err.stack}`);
  assert.ok(stackLines.every((l) => l.startsWith('at ') || l.startsWith('…')));
  // 页面内阶段 assert/run 也有耗时记录
  const stageNames = shown.result.details.runtime.filter((e) => e.kind === 'stage').map((e) => e.name);
  assert.ok(stageNames.includes('entry'));
  assert.ok(stageNames.includes('run'));
});

test('调试失败（注入前 URL 复核不通过）：仍附 debug 摘要，错误阶段为 url_check，没有 page 条目并记缺口', async () => {
  const { pageConsole } = makePageConsole();
  const { api, channel, engine, debugStore, script } = await setup(null, {
    apiOpts: {
      finalUrl: 'https://example.com/login',
      executeImpl: pageExec({ document: makeDoc(), pageConsole, Document: FakeDocument }),
    },
  });
  await engine.handleInvoke({ id: 'inv-url', capability: script.id, params: { id: 'a1' }, debug: true });
  const [msg] = channel.sent;
  assert.equal(msg.type, 'error');
  assert.equal(msg.code, 'URL_MISMATCH');
  assert.ok(msg.debug);
  assert.equal(api.calls.executed.length, 0);
  assert.deepEqual(api.calls.removed, [1]);

  const shown = await debugStore.show(msg.debug.debugId, { section: 'runtime' });
  assert.equal(shown.ok, true);
  const err = shown.result.details.runtime.find((e) => e.kind === 'error');
  assert.equal(err.code, 'URL_MISMATCH');
  assert.equal(err.stage, 'url_check');
  assert.equal(err.line, undefined);
  assert.equal(err.stack, undefined);
  assert.deepEqual(shown.result.catalog.page, []);
  assert.ok(shown.result.meta.gaps.includes('page'), '没采到页面时标注缺口');
  const stages = shown.result.details.runtime.filter((e) => e.kind === 'stage').map((e) => e.name);
  assert.ok(stages.includes('tab_created'));
  assert.ok(stages.includes('load_complete'));
  assert.ok(!stages.includes('inject_started'));
});

test('调试失败（参数校验不通过）：不开页也附 debug 摘要，错误阶段为 validate', async () => {
  const { api, channel, engine, debugStore, script } = await setup(null);
  await engine.handleInvoke({ id: 'inv-params', capability: script.id, params: {}, debug: true });
  const [msg] = channel.sent;
  assert.equal(msg.code, 'INVALID_PARAMS');
  assert.ok(msg.debug);
  assert.equal(api.calls.created.length, 0);
  const shown = await debugStore.show(msg.debug.debugId);
  const err = shown.result.details.runtime.find((e) => e.kind === 'error');
  assert.equal(err.code, 'INVALID_PARAMS');
  assert.equal(err.stage, 'validate');
  assert.ok(shown.result.meta.gaps.includes('page'));
});

test('未开启 --debug：结果不带 debug 字段、不写调试快照，行为与原来一致', async () => {
  const { pageConsole } = makePageConsole();
  const { channel, engine, debugStore, script } = await setup(null, {
    apiOpts: { executeImpl: pageExec({ document: makeDoc(), pageConsole, Document: FakeDocument }) },
  });
  await engine.handleInvoke({ id: 'inv-plain', capability: script.id, params: { id: 'a1' } });
  const [msg] = channel.sent;
  assert.equal(msg.type, 'result');
  assert.equal('debug' in msg, false);
  assert.equal(await debugStore._load(), null, '未调试不得写入快照');
  assert.equal((await debugStore.show('dbg-any')).error.code, 'DEBUG_SNAPSHOT_NOT_FOUND');
});

test('调试快照生命周期：新调试替换旧快照；clear 清除；超过 TTL 报 DEBUG_SNAPSHOT_EXPIRED', async () => {
  let clock = 1_000_000;
  const { pageConsole } = makePageConsole();
  const exec = pageExec({ document: makeDoc(), pageConsole, Document: FakeDocument });
  const { channel, engine, debugStore, script, api } = await setup(null, { ttlMs: 60_000, now: () => clock, apiOpts: { executeImpl: exec } });

  await engine.handleInvoke({ id: 'inv-a', capability: script.id, params: { id: 'a1' }, debug: true });
  const firstId = channel.sent[0].debug.debugId;
  clock += 10;
  await engine.handleInvoke({ id: 'inv-b', capability: script.id, params: { id: 'b2' }, debug: true });
  const secondId = channel.sent[1].debug.debugId;
  assert.notEqual(firstId, secondId);
  assert.equal((await debugStore.show(firstId)).error.code, 'DEBUG_SNAPSHOT_NOT_FOUND', '旧快照已被替换');
  assert.equal((await debugStore.show(secondId)).ok, true);
  assert.deepEqual(api.calls.removed, [1, 2], '两次调用各自关页');

  // clear <id>
  assert.deepEqual(await debugStore.clear(secondId), { ok: true, result: { cleared: true } });
  assert.equal((await debugStore.show(secondId)).error.code, 'DEBUG_SNAPSHOT_NOT_FOUND');

  // 再跑一次，等 TTL 过期
  await engine.handleInvoke({ id: 'inv-c', capability: script.id, params: { id: 'c3' }, debug: true });
  const thirdId = channel.sent[2].debug.debugId;
  clock += 60_001;
  const expired = await debugStore.show(thirdId);
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, 'DEBUG_SNAPSHOT_EXPIRED');
  assert.equal((await debugStore.show(thirdId)).error.code, 'DEBUG_SNAPSHOT_NOT_FOUND');
});

test('调试超时：TIMEOUT 附 debug 摘要，快照错误阶段为 run，临时页关闭', async () => {
  const source = SOURCE.replace('// @timeout 2', '// @timeout 0.2').replace(
    /async \(params\) => \{[\s\S]*?\n\}\n$/,
    'async (params) => {\n  await new Promise(() => {});\n  return { id: params.id };\n}\n',
  );
  const { pageConsole } = makePageConsole();
  const { api, channel, engine, debugStore, script } = await setup(null, {
    source,
    apiOpts: { executeImpl: pageExec({ document: makeDoc(), pageConsole, Document: FakeDocument }) },
  });
  await engine.handleInvoke({ id: 'inv-timeout', capability: script.id, params: { id: 'a1' }, debug: true });
  const [msg] = channel.sent;
  assert.equal(msg.type, 'error');
  assert.equal(msg.code, 'TIMEOUT');
  assert.ok(msg.debug);
  assert.deepEqual(api.calls.removed, [1]);
  const shown = await debugStore.show(msg.debug.debugId);
  const err = shown.result.details.runtime.find((e) => e.kind === 'error');
  assert.equal(err.code, 'TIMEOUT');
  assert.equal(err.stage, 'run');
});

test('调试取消：INVOCATION_CANCELLED 附 debug 摘要，快照可见错误条目，临时页关闭', async () => {
  const source = SOURCE.replace(
    /async \(params\) => \{[\s\S]*?\n\}\n$/,
    'async (params) => {\n  await new Promise((r) => setTimeout(r, 150));\n  return { id: params.id };\n}\n',
  );
  const { pageConsole } = makePageConsole();
  const { api, channel, engine, debugStore, script } = await setup(null, {
    source,
    apiOpts: { executeImpl: pageExec({ document: makeDoc(), pageConsole, Document: FakeDocument }) },
  });
  const run = engine.handleInvoke({ id: 'inv-cancel', capability: script.id, params: { id: 'a1' }, debug: true });
  await waitFor(() => api.calls.executed.length === 1);
  await engine.cancel('inv-cancel', { reason: 'cancelled' });
  await run;
  const [msg] = channel.sent;
  assert.equal(msg.type, 'error');
  assert.equal(msg.code, 'INVOCATION_CANCELLED');
  assert.ok(msg.debug);
  assert.deepEqual(api.calls.removed, [1]);
  const shown = await debugStore.show(msg.debug.debugId);
  assert.equal(shown.ok, true);
  const err = shown.result.details.runtime.find((e) => e.kind === 'error');
  assert.equal(err.code, 'INVOCATION_CANCELLED');
});
