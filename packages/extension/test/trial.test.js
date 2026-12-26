// 编辑器试跑（P1.4，议题 #19）：未保存源码走同一引擎与同一诊断采集，
// 不写脚本库、不写调用记录、不写调试快照；临时页始终关闭。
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
  console.log('trial hello', params.id);
  document.querySelector('#missing-trial');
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
  throw new Error('trial boom ' + email + ' for ' + params.id);
}
`;

const CROSS_ORIGIN_SOURCE = `// ==AgentScript==
// @name    get-item
// @match   https://example.com/items/*
// @entry   https://example.com/items/{{id}}
// @timeout 2
// ==/AgentScript==
/* @schema
{ "params": { "type":"object", "properties": { "id": {"type":"string"} }, "required":["id"], "additionalProperties": false } }
*/
async (params) => {
  await fetch('https://other.example/api/' + params.id);
  return { ok: true };
}
`;

const SLEEP_SOURCE = `// ==AgentScript==
// @name    get-item
// @match   https://example.com/items/*
// @entry   https://example.com/items/{{id}}
// @timeout 2
// ==/AgentScript==
/* @schema
{ "params": { "type":"object", "properties": { "id": {"type":"string"} }, "required":["id"], "additionalProperties": false } }
*/
async (params) => {
  await new Promise((r) => setTimeout(r, 400));
  return { id: params.id };
}
`;

const shapeErrorSource = () => `// ==AgentScript==
// @name    get-item
// @match   https://example.com/items/*
// @entry   https://example.com/items/{{id}}
// @timeout 2
// ==/AgentScript==
/* @schema
{ "params": { "type":"object", "properties": { "id": {"type":"string"} }, "required":["id"], "additionalProperties": false } }
*/
function main() { return 1; }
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
    outerHTML: '<html><body><p>contact alice@example.com</p></body></html>',
  };
  return doc;
}

function mockApi({ finalUrl, executeImpl, loadStatus = 'complete' } = {}) {
  const calls = { created: [], removed: [], executed: [] };
  let nextId = 1;
  const tabs = new Map();
  const committedListeners = new Set();
  const removedListeners = new Set();
  const notifyRemoved = (id, info = {}) => {
    for (const f of [...removedListeners]) f(id, { windowId: 1, isWindowClosing: false, ...info });
  };
  return {
    calls,
    emitRemoved(id, info = {}) {
      if (!tabs.has(id)) return;
      tabs.delete(id);
      notifyRemoved(id, info);
    },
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
        if (existed) notifyRemoved(id);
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
      sent.push({ type: 'result', id, result, bytes, debug });
    },
    sendError(id, code, message, bytes, debug) {
      sent.push({ type: 'error', id, code, message, bytes, debug });
    },
  };
}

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

const waitFor = async (cond, ms = 1000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
};

async function setup(_t, { source = SOURCE, apiOpts = {} } = {}) {
  const storage = memoryStorage();
  const store = new ScriptStore(storage);
  const debugStore = new DebugSnapshotStore({ now: () => Date.now() });
  const api = mockApi(apiOpts);
  const channel = fakeChannel();
  const engine = new ExecutionEngine({ api, store, channel, debugStore, browser: 'chrome' });
  api.tabs.onRemoved.addListener((tabId, info) => engine.handleTabRemoved(tabId, info));
  return { storage, store, api, channel, engine, debugStore, source };
}

test('试跑成功：未保存源码经同一引擎执行，结果附完整诊断，但不写库/调用记录/调试快照，临时页关闭', async () => {
  const { pageConsole } = makePageConsole();
  const doc = makeDoc();
  const { store, api, channel, engine, debugStore } = await setup(null, {
    apiOpts: { executeImpl: pageExec({ document: doc, pageConsole, Document: FakeDocument }) },
  });
  assert.deepEqual(await store.list(), [], '试跑前脚本库为空');

  // 试跑源码没有安装进脚本库
  const outcome = await engine.runTrial({ source: SOURCE, params: { id: 't1' }, id: 'trial-test-1' });

  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.result, { id: 't1', title: 'Item page' });
  assert.ok(outcome.debug, '试跑也要返回诊断摘要');
  assert.equal('debugId' in outcome.debug, false, '试跑不生成调试快照标识');
  assert.equal('expiresAt' in outcome.debug, false);
  assert.equal(outcome.debug.meta.browser, 'chrome');
  assert.equal(outcome.debug.meta.origin, 'https://example.com');
  assert.deepEqual(outcome.debug.meta.layers, ['page', 'request', 'runtime']);
  assert.ok(outcome.debug.catalog.runtime.some((e) => e.kind === 'stage'));
  assert.ok(outcome.debug.catalog.runtime.some((e) => e.kind === 'console'));
  assert.ok(outcome.debug.catalog.runtime.some((e) => e.kind === 'selector'));
  const consoleEntry = outcome.debug.details.runtime.find((e) => e.kind === 'console');
  assert.ok(consoleEntry.text.includes('trial hello t1'));
  const pageEntry = outcome.debug.details.page.find((e) => e.phase === 'final');
  assert.ok(pageEntry.html.includes('<p>'));
  assert.ok(!pageEntry.html.includes('alice@example.com'), '页面 HTML 同样经过脱敏');
  const miss = outcome.debug.details.runtime.find((e) => e.kind === 'selector');
  assert.equal(miss.selector, '#missing-trial');

  // 不写脚本库、不走通道（因此也不写调用记录）、不写调试快照
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(channel.sent, []);
  assert.equal(await debugStore._load(), null, '试跑不得写入调试快照');
  assert.deepEqual(api.calls.removed, [1], '临时页始终关闭');
});

test('试跑语法错误：返回 JS_SYNTAX_ERROR 与行号，不开页、没有诊断', async () => {
  const { api, store, engine } = await setup(null);
  const broken = SOURCE.replace('return { id: params.id, title: document.title };', 'return ;');
  const bad = `${broken}\n`; // 保持元数据/入口仍在；用非法语法替换返回值下方
  const syntaxBad = bad.replace('async (params) => {', 'async (params) => {\n  const x = ;');
  const outcome = await engine.runTrial({ source: syntaxBad, params: { id: 't1' } });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'JS_SYNTAX_ERROR');
  assert.ok(Number.isInteger(outcome.error.line) && outcome.error.line > 0, '语法错误带行号');
  assert.equal(outcome.debug, null);
  assert.deepEqual(api.calls.created, [], '解析失败不开临时页');
  assert.deepEqual(await store.list(), []);
});

test('试跑入口形态错误：返回 JS_ENTRY_SHAPE 与行号，不开页', async () => {
  const { api, engine } = await setup(null);
  const source = shapeErrorSource();
  const outcome = await engine.runTrial({ source, params: { id: 't1' } });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'JS_ENTRY_SHAPE');
  assert.ok(Number.isInteger(outcome.error.line) && outcome.error.line > 0);
  assert.equal(outcome.debug, null);
  assert.deepEqual(api.calls.created, []);
});

test('试跑参数校验失败：返回 INVALID_PARAMS 且带诊断（阶段 validate），不开页', async () => {
  const { api, store, engine } = await setup(null);
  const outcome = await engine.runTrial({ source: SOURCE, params: {} });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'INVALID_PARAMS');
  assert.ok(outcome.debug, '校验失败也附诊断');
  assert.equal('debugId' in outcome.debug, false);
  const err = outcome.debug.details.runtime.find((e) => e.kind === 'error');
  assert.equal(err.code, 'INVALID_PARAMS');
  assert.equal(err.stage, 'validate');
  assert.deepEqual(api.calls.created, []);
  assert.deepEqual(await store.list(), []);
});

test('试跑脚本抛错：返回 SCRIPT_ERROR，诊断含映射到 .agent.js 的行号、脱敏 message 与裁剪栈，临时页关闭', async () => {
  const { pageConsole } = makePageConsole();
  const doc = makeDoc();
  const { api, engine } = await setup(null, {
    apiOpts: { executeImpl: pageExec({ document: doc, pageConsole, Document: FakeDocument }) },
  });
  const expectedLine = THROW_SOURCE.split('\n').findIndex((l) => l.includes('throw new Error')) + 1;
  const outcome = await engine.runTrial({ source: THROW_SOURCE, params: { id: 't2' } });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'SCRIPT_ERROR');
  assert.ok(outcome.debug);
  const err = outcome.debug.details.runtime.find((e) => e.kind === 'error');
  assert.equal(err.code, 'SCRIPT_ERROR');
  assert.equal(err.line, expectedLine);
  assert.ok(!err.message.includes('alice@example.com'), '错误 message 已脱敏');
  assert.match(err.message, /\*\*\*@example\.com/);
  assert.match(err.stack, new RegExp(`\\.agent\\.js:${expectedLine}:\\d+`));
  assert.deepEqual(api.calls.removed, [1]);
});

test('试跑同样遵守同源与 @methods：跨域请求被拒绝为 PERMISSION_DENIED', async () => {
  const { pageConsole } = makePageConsole();
  const doc = makeDoc();
  const { engine } = await setup(null, {
    apiOpts: { executeImpl: pageExec({ document: doc, pageConsole, Document: FakeDocument }) },
  });
  const outcome = await engine.runTrial({ source: CROSS_ORIGIN_SOURCE, params: { id: 't3' } });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'PERMISSION_DENIED');
  assert.match(outcome.error.message, /跨域请求被拒绝/);
  assert.ok(outcome.debug);
  const err = outcome.debug.details.runtime.find((e) => e.kind === 'error');
  assert.equal(err.code, 'PERMISSION_DENIED');
});

test('试跑取消：取消后按 INVOCATION_CANCELLED 结算并关闭临时页', async () => {
  const { pageConsole } = makePageConsole();
  const doc = makeDoc();
  const { api, engine } = await setup(null, {
    apiOpts: { executeImpl: pageExec({ document: doc, pageConsole, Document: FakeDocument }) },
  });
  const run = engine.runTrial({ source: SLEEP_SOURCE, params: { id: 't4' }, id: 'trial-cancel' });
  await waitFor(() => api.calls.executed.length === 1);
  assert.deepEqual(engine.queueSnapshot(), [], '试跑不计入宿主在途调用');
  await engine.cancel('trial-cancel', { reason: 'cancelled' });
  const outcome = await run;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'INVOCATION_CANCELLED');
  assert.ok(outcome.debug);
  const err = outcome.debug.details.runtime.find((e) => e.kind === 'error');
  assert.equal(err.code, 'INVOCATION_CANCELLED');
  assert.deepEqual(api.calls.removed, [1]);
});

test('试跑期间用户关掉临时页：按 PAGE_CLOSED 结算并附诊断', async () => {
  const { pageConsole } = makePageConsole();
  const doc = makeDoc();
  const { api, engine } = await setup(null, {
    apiOpts: { executeImpl: pageExec({ document: doc, pageConsole, Document: FakeDocument }) },
  });
  const run = engine.runTrial({ source: SLEEP_SOURCE, params: { id: 't5' }, id: 'trial-closed' });
  await waitFor(() => api.calls.created.length === 1 && api.calls.executed.length === 1);
  api.emitRemoved(1);
  const outcome = await run;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'PAGE_CLOSED');
  assert.ok(outcome.debug);
  const err = outcome.debug.details.runtime.find((e) => e.kind === 'error');
  assert.equal(err.code, 'PAGE_CLOSED');
});

test('试跑不会覆盖已有调试快照（不写 debugStore）', async () => {
  const { pageConsole } = makePageConsole();
  const doc = makeDoc();
  const { api, engine, debugStore } = await setup(null, {
    apiOpts: { executeImpl: pageExec({ document: doc, pageConsole, Document: FakeDocument }) },
  });
  const seeded = await debugStore.put({
    capability: 'demo/get-item',
    name: 'get-item',
    browser: 'chrome',
    envelope: { kind: 'observation', version: 1, meta: { browser: 'chrome' }, catalog: { page: [], request: [], runtime: [] } },
    details: { page: [], request: [], runtime: [] },
  });
  const before = await debugStore._load();
  const outcome = await engine.runTrial({ source: SOURCE, params: { id: 't6' } });
  assert.equal(outcome.ok, true);
  assert.equal((await debugStore.show(seeded.debugId)).ok, true, '原调试快照仍然可读');
  assert.deepEqual(await debugStore._load(), before, '试跑没有替换调试快照');
  assert.deepEqual(api.calls.removed, [1]);
});
