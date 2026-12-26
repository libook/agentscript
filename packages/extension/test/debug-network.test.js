// `run --debug` 网络摘要（P1.3，议题 #21 / #18）：
// 脚本执行世界只读包装 fetch/XHR（WS/ES 尽力），输出入参/出参形状与样例值（已脱敏），
// 标注覆盖缺口；包装在 finally 还原；未开启 --debug 时无任何网络采集。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ScriptStore } from '../src/store.js';
import { ExecutionEngine } from '../src/engine.js';
import { DebugSnapshotStore } from '../src/debug.js';
import { memoryStorage } from '../src/channel.js';

const FETCH_SOURCE = `// ==AgentScript==
// @name    get-item
// @match   https://example.com/items/*
// @entry   https://example.com/items/{{id}}
// @methods GET, POST
// @timeout 2
// ==/AgentScript==
/* @schema
{ "params": { "type":"object", "properties": { "id": {"type":"string"} }, "required":["id"], "additionalProperties": false } }
*/
async (params) => {
  const res = await fetch('/api/orders/SO2026-001?status=shipped&token=secret-token-1234567890', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig',
      'X-CSRF-Token': 'csrf-raw-value',
    },
    body: JSON.stringify({ orderId: 'SO2026-001', password: 'hunter2', note: 'leave at door' }),
  });
  const data = await res.json();
  return { ok: data.ok, orderId: data.orderId };
}
`;

const XHR_SOURCE = `// ==AgentScript==
// @name    get-item
// @match   https://example.com/items/*
// @entry   https://example.com/items/{{id}}
// @methods GET, POST
// @timeout 2
// ==/AgentScript==
/* @schema
{ "params": { "type":"object", "properties": { "id": {"type":"string"} }, "required":["id"], "additionalProperties": false } }
*/
async (params) => {
  return await new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/profile?id=42');
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.setRequestHeader('X-Api-Key', 'sk-test-key-987654321');
    xhr.onload = () => resolve({ status: xhr.status, user: JSON.parse(xhr.responseText).user });
    xhr.onerror = () => reject(new Error('xhr failed'));
    xhr.send(JSON.stringify({ nickname: 'bob', password: 'pw-secret' }));
  });
}
`;

const STREAM_SOURCE = `// ==AgentScript==
// @name    get-item
// @match   https://example.com/items/*
// @entry   https://example.com/items/{{id}}
// @timeout 2
// ==/AgentScript==
/* @schema
{ "params": { "type":"object", "properties": { "id": {"type":"string"} }, "required":["id"], "additionalProperties": false } }
*/
async (params) => {
  const es = new EventSource('/events');
  es.close();
  const ws = new WebSocket('wss://example.com/items/a1/ws');
  ws.close();
  return { id: params.id };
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
  doc.documentElement = { outerHTML: '<html><body><p>page</p></body></html>' };
  return doc;
}

class FakeXHR {
  constructor() {
    this.status = 0;
    this.responseText = '';
    this.responseURL = '';
    this.responseType = '';
    this._headers = {};
    this._listeners = { loadend: [] };
  }
  open(method, url) { this.method = method; this.url = url; }
  setRequestHeader(name, value) { this._headers[String(name).toLowerCase()] = value; }
  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  removeEventListener(type, fn) { this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn); }
  getAllResponseHeaders() { return 'content-type: application/json\r\nx-trace: t-1\r\n'; }
  send(body) {
    this.sentBody = body;
    this.status = 200;
    this.responseURL = 'https://example.com/api/profile?id=42';
    this.responseText = JSON.stringify({ user: 'bob', phone: '13800138000', orderId: 'O-1' });
    if (typeof this.onload === 'function') this.onload();
    for (const fn of [...(this._listeners.loadend || [])]) fn();
  }
}

class FakeEventSource {
  constructor(url) { this.url = url; }
  close() {}
}

class FakeWebSocket {
  constructor(url) { this.url = url; }
  close() {}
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

function pageExec({ document: doc, url = 'https://example.com/items/a1' }) {
  return async ({ js }) => {
    const u = new URL(url);
    const location = {
      href: u.href, protocol: u.protocol, hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search,
    };
    try {
      const fn = new Function(
        'document', 'location', 'console', 'code',
        'return eval(code);',
      );
      const result = await fn(doc, location, undefined, js[0].code);
      return [{ result }];
    } catch (e) {
      return [{ error: String(e) }];
    }
  };
}

async function setup({ source, executeImpl }) {
  const storage = memoryStorage();
  const store = new ScriptStore(storage);
  const prepared = store.prepare(source);
  await store.install(prepared);
  const [script] = await store.list();
  const debugStore = new DebugSnapshotStore();
  const api = mockApi({ executeImpl });
  const channel = fakeChannel();
  const engine = new ExecutionEngine({ api, store, channel, debugStore, browser: 'chrome' });
  api.tabs.onRemoved.addListener((tabId, info) => engine.handleTabRemoved(tabId, info));
  return { api, channel, engine, debugStore, script };
}

const noRawAnywhere = (obj, raws) => {
  const text = JSON.stringify(obj);
  for (const raw of raws) assert.ok(!text.includes(raw), `输出/快照里仍含原始敏感值：${raw}`);
};

test('调试 fetch 网络摘要：请求/响应形状与脱敏样例、敏感占位与 originHint、URL 模板，包装在 finally 还原', async () => {
  const mockFetch = async (url, init) => {
    assert.equal(typeof url, 'string');
    assert.equal(init?.method, 'POST');
    return new Response(JSON.stringify({
      ok: true,
      orderId: 'SO2026-001',
      email: 'alice@example.com',
      total: '¥6.50',
      token: 'resp-secret-12345',
    }), {
      status: 201,
      headers: { 'content-type': 'application/json', 'x-request-id': 'req-abc' },
    });
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    const { channel, engine, debugStore, script } = await setup({
      source: FETCH_SOURCE,
      executeImpl: pageExec({ document: makeDoc() }),
    });
    await engine.handleInvoke({ id: 'inv-net-fetch', capability: script.id, params: { id: 'a1' }, debug: true });
    assert.equal(globalThis.fetch, mockFetch, 'fetch 包装必须在 finally 还原');

    const [msg] = channel.sent;
    assert.equal(msg.type, 'result');
    assert.deepEqual(msg.result, { ok: true, orderId: 'SO2026-001' });
    const debug = msg.debug;
    assert.ok(debug);
    assert.ok(debug.meta.layers.includes('request'));
    assert.ok(debug.meta.coverage.includes('request.fetch'));
    assert.ok(debug.meta.gaps.includes('request.page-initiated'));
    assert.ok(debug.meta.gaps.includes('request.cookies'));
    assert.equal(debug.catalog.request.length, 1);
    const item = debug.catalog.request[0];
    assert.equal(item.id, 'req:1');
    assert.equal(item.method, 'POST');
    assert.equal(item.resourceType, 'fetch');
    assert.equal(item.sameOrigin, true);
    assert.equal(item.status, 201);
    assert.equal(typeof item.durationMs, 'number');
    assert.equal(item.urlTemplate, 'https://example.com/api/orders/{id}');
    assert.match(item.url, /token=<redacted:secret#\d+>/);
    assert.ok(!item.url.includes('secret-token-1234567890'));
    assert.equal(item.hasRequestShape, true);
    assert.equal(item.hasResponseShape, true);
    assert.equal(item.shapeSource, 'script-world');
    assert.deepEqual(item.coverage, { scope: 'script-initiated', requestBody: 'shape', responseBody: 'shape' });
    assert.deepEqual(item.authHints.map((h) => h.name).sort(), ['authorization', 'x-csrf-token']);
    assert.ok(item.authHints.some((h) => h.originHint?.source === 'header' && h.originHint?.name === 'authorization'));

    const shown = await debugStore.show(debug.debugId);
    assert.equal(shown.ok, true);
    const req = shown.result.details.request[0];
    assert.equal(req.requestHeaders['content-type'], 'application/json');
    assert.match(req.requestHeaders.authorization.value, /^<redacted:secret#\d+>$/);
    assert.deepEqual(req.requestHeaders.authorization.originHint, { source: 'header', name: 'authorization' });
    assert.match(req.requestHeaders['x-csrf-token'].value, /^<redacted:secret#\d+>$/);
    assert.equal(req.responseHeaders['x-request-id'], 'req-abc');

    assert.equal(req.requestBody.kind, 'json');
    assert.equal(req.requestBody.shape.fields.orderId.sample, 'SO2026-001');
    assert.equal(req.requestBody.shape.fields.note.sample, 'leave at door');
    assert.equal(req.requestBody.shape.fields.password.redacted, true);
    assert.match(req.requestBody.shape.fields.password.sample, /^<redacted:secret#\d+>$/);

    assert.equal(req.responseBody.kind, 'json');
    assert.equal(req.responseBody.error, false);
    assert.equal(req.responseBody.shape.fields.total.sample, '¥6.50');
    assert.equal(req.responseBody.shape.fields.orderId.sample, 'SO2026-001');
    assert.equal(req.responseBody.shape.fields.email.sample, 'a***@example.com');
    assert.equal(req.responseBody.shape.fields.token.redacted, true);

    noRawAnywhere({ debug, shown: shown.result }, [
      'secret-token-1234567890', 'hunter2', 'csrf-raw-value', 'alice@example.com',
      'resp-secret-12345', 'eyJhbGciOiJIUzI1NiJ9',
    ]);

    // 按需读取：只取 request 类别与单个条目
    const onlyReq = await debugStore.show(debug.debugId, { section: 'request' });
    assert.equal(onlyReq.result.details.request.length, 1);
    assert.equal(onlyReq.result.details.runtime.length, 0);
    assert.equal(onlyReq.result.details.page.length, 0);
    const one = await debugStore.show(debug.debugId, { section: 'request', ids: ['req:1'] });
    assert.equal(one.result.details.request[0].method, 'POST');
    assert.deepEqual(one.result.missing, []);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('调试 XHR 网络摘要：请求头/请求体/响应体形状与脱敏，原型方法在 finally 还原', async () => {
  const origOpen = FakeXHR.prototype.open;
  const origSetHeader = FakeXHR.prototype.setRequestHeader;
  const origSend = FakeXHR.prototype.send;
  const hadXHR = Object.prototype.hasOwnProperty.call(globalThis, 'XMLHttpRequest');
  const origXHR = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXHR;
  try {
    const { channel, engine, debugStore, script } = await setup({
      source: XHR_SOURCE,
      executeImpl: pageExec({ document: makeDoc() }),
    });
    await engine.handleInvoke({ id: 'inv-net-xhr', capability: script.id, params: { id: 'a1' }, debug: true });
    assert.equal(globalThis.XMLHttpRequest, FakeXHR);
    assert.equal(FakeXHR.prototype.open, origOpen, 'XHR.open 必须还原（包括网络守卫外层）');
    assert.equal(FakeXHR.prototype.setRequestHeader, origSetHeader);
    assert.equal(FakeXHR.prototype.send, origSend);

    const [msg] = channel.sent;
    assert.equal(msg.type, 'result');
    assert.deepEqual(msg.result, { status: 200, user: 'bob' });
    const item = msg.debug.catalog.request[0];
    assert.equal(item.id, 'req:1');
    assert.equal(item.method, 'POST');
    assert.equal(item.resourceType, 'xhr');
    assert.equal(item.url, 'https://example.com/api/profile?id=42');
    assert.equal(item.urlTemplate, 'https://example.com/api/profile');
    assert.equal(item.status, 200);
    assert.equal(item.redirects, 0);
    assert.equal(item.hasRequestShape, true);
    assert.equal(item.hasResponseShape, true);
    assert.deepEqual(item.coverage, { scope: 'script-initiated', requestBody: 'shape', responseBody: 'shape' });

    const shown = await debugStore.show(msg.debug.debugId, { section: 'request' });
    const req = shown.result.details.request[0];
    assert.match(req.requestHeaders['x-api-key'].value, /^<redacted:secret#\d+>$/);
    assert.deepEqual(req.requestHeaders['x-api-key'].originHint, { source: 'header', name: 'x-api-key' });
    assert.equal(req.responseHeaders['x-trace'], 't-1');
    assert.equal(req.requestBody.shape.fields.nickname.sample, 'bob');
    assert.equal(req.requestBody.shape.fields.password.redacted, true);
    assert.equal(req.responseBody.shape.fields.user.sample, 'bob');
    assert.equal(req.responseBody.shape.fields.orderId.sample, 'O-1');
    assert.equal(req.responseBody.shape.fields.phone.sample, '138****8000');
    noRawAnywhere({ debug: msg.debug, shown: shown.result }, ['sk-test-key-987654321', 'pw-secret', '13800138000']);
  } finally {
    if (hadXHR) globalThis.XMLHttpRequest = origXHR;
    else delete globalThis.XMLHttpRequest;
  }
});

test('调试流式网络摘要：EventSource / WebSocket 只记连接元数据并标 stream 缺口，包装还原', async () => {
  const hadES = Object.prototype.hasOwnProperty.call(globalThis, 'EventSource');
  const origES = globalThis.EventSource;
  const hadWS = Object.prototype.hasOwnProperty.call(globalThis, 'WebSocket');
  const origWS = globalThis.WebSocket;
  globalThis.EventSource = FakeEventSource;
  globalThis.WebSocket = FakeWebSocket;
  try {
    const { channel, engine, debugStore, script } = await setup({
      source: STREAM_SOURCE,
      executeImpl: pageExec({ document: makeDoc() }),
    });
    await engine.handleInvoke({ id: 'inv-net-stream', capability: script.id, params: { id: 'a1' }, debug: true });
    assert.equal(globalThis.EventSource, FakeEventSource, 'EventSource 包装须还原');
    assert.equal(globalThis.WebSocket, FakeWebSocket, 'WebSocket 包装须还原');

    const [msg] = channel.sent;
    assert.equal(msg.type, 'result');
    assert.equal(msg.debug.catalog.request.length, 2);
    const es = msg.debug.catalog.request.find((r) => r.resourceType === 'eventsource');
    const ws = msg.debug.catalog.request.find((r) => r.resourceType === 'websocket');
    assert.equal(es.url, 'https://example.com/events');
    assert.equal(es.method, 'GET');
    assert.equal(es.status, null);
    assert.equal(es.hasRequestShape, false);
    assert.equal(es.hasResponseShape, false);
    assert.deepEqual(es.coverage, { scope: 'script-initiated', requestBody: 'none', responseBody: 'stream' });
    assert.equal(ws.url, 'wss://example.com/items/a1/ws');
    assert.deepEqual(ws.coverage, { scope: 'script-initiated', requestBody: 'none', responseBody: 'stream' });

    const shown = await debugStore.show(msg.debug.debugId, { section: 'request' });
    const reqs = shown.result.details.request;
    assert.equal(reqs.length, 2);
    for (const r of reqs) {
      assert.equal(r.stream, true);
      assert.equal(r.requestBody, undefined);
      assert.equal(r.responseBody, undefined);
    }
  } finally {
    if (hadES) globalThis.EventSource = origES;
    else delete globalThis.EventSource;
    if (hadWS) globalThis.WebSocket = origWS;
    else delete globalThis.WebSocket;
  }
});

test('正常模式无行为变化：未开 --debug 不包装网络、不产出请求条目与快照', async () => {
  let fetchCalls = 0;
  const mockFetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ ok: true, orderId: 'SO2026-001' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    const { channel, engine, debugStore, script } = await setup({
      source: FETCH_SOURCE,
      executeImpl: pageExec({ document: makeDoc() }),
    });
    const plainCode = engine.wrapScript(script, { id: 'a1' });
    assert.equal(plainCode.includes('__agsDbg'), false, '正常模式包裹脚本不得含调试采集');
    assert.equal(plainCode.includes('XMLHttpRequest'), true, '网络权限守卫仍在（ADR-0021）');
    assert.equal(plainCode.includes('instrumentNetwork'), false);

    await engine.handleInvoke({ id: 'inv-net-plain', capability: script.id, params: { id: 'a1' } });
    assert.equal(fetchCalls, 1);
    assert.equal(globalThis.fetch, mockFetch, '正常模式调用后 fetch 仍是原函数');
    const [msg] = channel.sent;
    assert.equal(msg.type, 'result');
    assert.deepEqual(msg.result, { ok: true, orderId: 'SO2026-001' });
    assert.equal('debug' in msg, false);
    assert.equal(await debugStore._load(), null);
  } finally {
    globalThis.fetch = origFetch;
  }
});
