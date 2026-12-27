// 开发会话采集（P2.3，议题 #17 / #24 / ADR-0028）：
// 用假浏览器 API 验证 L0/L1 webRequest 注册与过滤、L2 主世界消息合并/降级、
// 页面快照脱敏、storage.session 批量写入与配额失败降级、SW 唤醒恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DevCapture, DEV_CAPTURE_KEY, MAX_PAGE_HTML_CHARS, CAPTURE_GAPS,
} from '../src/dev-capture.js';
import { DevSessionManager, DEV_SESSION_KEY } from '../src/dev-session.js';

const EVENTS = ['onBeforeRequest', 'onBeforeSendHeaders', 'onHeadersReceived', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred'];

function makeEnv({
  netAuthorized = true,
  webRequestAvailable = true,
  failExtraHeaders = false,
  failL2 = false,
  failBridge = false,
  failPageSnapshot = false,
  failWrites = false,
  page = { url: 'https://app.test/page', title: 'App', readyState: 'complete', visibilityState: 'visible', html: '<html><body><h1>Hello</h1><input type="password" name="pw" value="hunter2"><p>a@b.com</p></body></html>' },
  now = 1000,
  abortOnStop = true,
} = {}) {
  const clock = { t: now };
  const listeners = Object.fromEntries(EVENTS.map((name) => [name, []]));
  const specs = {};
  const scripts = [];
  const store = {};
  const logs = [];
  const flags = { failL2, failBridge, failPageSnapshot, failWrites, abortOnStop };
  const env = { clock, listeners, specs, scripts, store, logs, flags, page, pageSnapshotCalls: 0, writes: 0 };

  const event = (name) => ({
    addListener(cb, filter, extra) {
      if (failExtraHeaders && Array.isArray(extra) && extra.includes('extraHeaders')) {
        throw new Error('extraHeaders unsupported');
      }
      listeners[name].push(cb);
      specs[name] = { filter, extra };
    },
  });
  const webRequest = webRequestAvailable
    ? {
        onBeforeRequest: event('onBeforeRequest'),
        onBeforeSendHeaders: event('onBeforeSendHeaders'),
        onHeadersReceived: event('onHeadersReceived'),
        onBeforeRedirect: event('onBeforeRedirect'),
        onCompleted: event('onCompleted'),
        onErrorOccurred: event('onErrorOccurred'),
      }
    : undefined;

  const api = {
    ...(webRequest ? { webRequest } : {}),
    scripting: {
      async executeScript(opts) {
        scripts.push(opts);
        const name = opts.func?.name;
        if (name === 'capturePageSnapshot') {
          env.pageSnapshotCalls += 1;
          if (flags.failPageSnapshot) throw new Error('Cannot access contents of the page');
          return [{ frameId: 0, result: { ...env.page } }];
        }
        if (name === 'devL2Bridge') {
          if (flags.failBridge) throw new Error('bridge inject failed');
          return [{ frameId: 0, result: true }];
        }
        if (name === 'installPageL2') {
          if (flags.failL2) throw new Error('main world inject failed');
          return [{ frameId: 0, result: true }];
        }
        return [{ frameId: 0, result: true }];
      },
    },
    tabs: {
      async get(id) { return id === 7 ? { id: 7, url: env.page.url } : null; },
    },
    action: {
      async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {},
    },
    alarms: { async create() {}, async clear() {} },
    permissions: { async contains(req) { return Boolean(req?.permissions?.includes('webRequest')) && netAuthorized; } },
  };
  const area = {
    async get(key) { return { [key]: store[key] }; },
    async set(obj) {
      if (flags.failWrites) throw new Error('Session storage quota bytes exceeded. Values were not stored.');
      env.writes += 1;
      for (const [k, v] of Object.entries(obj)) store[k] = JSON.parse(JSON.stringify(v));
    },
    async remove(key) { delete store[key]; },
  };
  env.api = api;
  env.area = area;
  env.now = () => clock.t;
  env.logger = (m) => logs.push(m);
  env.emit = (kind, details) => {
    for (const cb of listeners[kind] || []) cb(details);
  };
  env.make = (opts = {}) => new DevCapture({
    api, area, now: env.now, logger: env.logger, browser: 'chrome', flushDelayMs: 5, ...opts,
  });
  return env;
}

function session(overrides = {}) {
  return {
    id: 'sess-1', tabId: 7, origin: 'https://app.test', startedAt: 1000, expiresAt: 1000 + 15 * 60_000, netAuthorized: true,
    ...overrides,
  };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function bytesOf(text) {
  const u8 = new TextEncoder().encode(text);
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

test('网络层注册：未授权 webRequest 为 undefined 时不抛错；extraHeaders 不支持时降级注册并标缺口', async () => {
  const envBlocked = makeEnv({ webRequestAvailable: false, netAuthorized: false });
  const capBlocked = envBlocked.make();
  assert.equal(capBlocked.registerNetwork(), false, 'webRequest 缺失时应温和失败');
  await capBlocked.start(session({ netAuthorized: false }), { l2Enabled: true });
  const st = capBlocked.status();
  assert.equal(st.active, true);
  assert.equal(st.network.registered, false);
  assert.ok(st.gaps.includes(CAPTURE_GAPS.networkUnauthorized));
  assert.ok(st.gaps.includes(CAPTURE_GAPS.otherApis), '未授权网络层且 L2 只覆盖 fetch/XHR 等，要标其它入口缺口');
  // 未授权仍能抓页面快照与 L2
  assert.ok(st.pages >= 1);
  assert.equal(envBlocked.scripts.some((s) => s.func?.name === 'installPageL2'), true);
  await capBlocked.stop();

  const env = makeEnv({ failExtraHeaders: true });
  const cap = env.make();
  assert.equal(cap.registerNetwork(), true);
  assert.equal(cap.status().network?.headersFallback, true);
  assert.deepEqual(env.specs.onBeforeRequest.extra, ['requestBody']);
  assert.deepEqual(env.specs.onBeforeRequest.filter, { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] });
  assert.deepEqual(env.specs.onBeforeSendHeaders.extra, ['requestHeaders'], 'extraHeaders 失败后应降级为只读 requestHeaders');
  assert.deepEqual(env.specs.onHeadersReceived.extra, ['responseHeaders']);
  await cap.start(session());
  assert.ok(cap.status().gaps.includes(CAPTURE_GAPS.extraHeadersFallback));
  await cap.stop();
});

test('L0/L1：同标签页同源过滤、头与请求体即时脱敏、完成/错误/重定向产出请求条目', async () => {
  const env = makeEnv();
  const cap = env.make();
  await cap.start(session());
  assert.equal(env.scripts.filter((s) => s.func?.name === 'installPageL2').length, 1);
  assert.equal(env.scripts.find((s) => s.func?.name === 'installPageL2').world, 'MAIN');

  // 其他标签页与跨源请求应被丢弃
  env.emit('onBeforeRequest', { requestId: 'x1', tabId: 99, url: 'https://app.test/other-tab', method: 'GET', type: 'fetch', timeStamp: 1000 });
  env.emit('onBeforeRequest', { requestId: 'x2', tabId: 7, url: 'https://cdn.other.test/lib.js', method: 'GET', type: 'script', timeStamp: 1000 });
  env.emit('onCompleted', { requestId: 'x2', tabId: 7, url: 'https://cdn.other.test/lib.js', method: 'GET', type: 'script', statusCode: 200, timeStamp: 1010 });

  env.emit('onBeforeRequest', {
    requestId: 'r1', tabId: 7, url: 'https://app.test/api/orders?token=SECRET1&page=1', method: 'POST', type: 'xmlhttprequest', timeStamp: 1000,
    requestBody: { raw: [{ bytes: bytesOf(JSON.stringify({ email: 'a@b.com', apiKey: 'SECRET2', orderId: 'o-1' })) }] },
  });
  env.emit('onBeforeSendHeaders', {
    requestId: 'r1', tabId: 7, url: 'https://app.test/api/orders?token=SECRET1&page=1', method: 'POST', type: 'xmlhttprequest', timeStamp: 1001,
    requestHeaders: [
      { name: 'Authorization', value: 'Bearer SECRET3' },
      { name: 'Cookie', value: 'sid=SECRET4' },
      { name: 'Content-Type', value: 'application/json' },
      { name: 'X-Trace', value: 'keep-me' },
    ],
  });
  env.emit('onHeadersReceived', {
    requestId: 'r1', tabId: 7, url: 'https://app.test/api/orders?token=SECRET1&page=1', method: 'POST', type: 'xmlhttprequest', timeStamp: 1050, statusCode: 201,
    responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Set-Cookie', value: 'sid=SECRET5; Path=/; HttpOnly' }],
  });
  env.emit('onCompleted', { requestId: 'r1', tabId: 7, url: 'https://app.test/api/orders?token=SECRET1&page=1', method: 'POST', type: 'xmlhttprequest', statusCode: 201, timeStamp: 1120 });

  // 重定向链：同 requestId 的跨源重定向目标完成仍归入原条目
  env.emit('onBeforeRequest', { requestId: 'r2', tabId: 7, url: 'https://app.test/go', method: 'GET', type: 'main_frame', timeStamp: 1200 });
  env.emit('onBeforeRedirect', { requestId: 'r2', tabId: 7, url: 'https://app.test/go', method: 'GET', type: 'main_frame', statusCode: 302, redirectUrl: 'https://elsewhere.test/landing?token=SECRET6', timeStamp: 1210 });
  env.emit('onCompleted', { requestId: 'r2', tabId: 7, url: 'https://elsewhere.test/landing?token=SECRET6', method: 'GET', type: 'main_frame', statusCode: 200, timeStamp: 1250 });

  // 错误请求
  env.emit('onBeforeRequest', { requestId: 'r3', tabId: 7, url: 'https://app.test/api/fail', method: 'GET', type: 'fetch', timeStamp: 1300 });
  env.emit('onErrorOccurred', { requestId: 'r3', tabId: 7, url: 'https://app.test/api/fail', method: 'GET', type: 'fetch', error: 'net::ERR_ABORTED', timeStamp: 1310 });

  await cap._flush();
  const snap = cap.snapshot();
  const reqs = snap.envelope.catalog.request;
  assert.equal(reqs.length, 3, '仅记录同标签页同源请求（含重定向与错误）');
  assert.deepEqual(snap.envelope.catalog.page.map((p) => p.phase), ['initial', 'final']);

  const r1 = reqs.find((r) => r.url.includes('/api/orders'));
  assert.ok(r1);
  assert.equal(r1.method, 'POST');
  assert.equal(r1.resourceType, 'xmlhttprequest');
  assert.equal(r1.status, 201);
  assert.equal(r1.durationMs, 120);
  assert.equal(r1.redirects, 0);
  assert.equal(r1.shapeSource, 'network');
  assert.equal(r1.hasRequestShape, true);
  assert.equal(r1.hasResponseShape, false);
  assert.deepEqual(r1.coverage, { scope: 'dev-session-network', requestBody: 'shape', responseBody: 'none' });
  assert.ok(r1.url.includes('page=1'));
  assert.ok(!r1.url.includes('SECRET1'));

  const d1 = snap.details.request.find((d) => d.id === r1.id);
  assert.equal(d1.requestHeaders['x-trace'], 'keep-me');
  assert.equal(d1.requestHeaders['content-type'], 'application/json');
  assert.equal(typeof d1.requestHeaders.authorization, 'object');
  assert.match(d1.requestHeaders.authorization.value, /^<redacted:secret#\d+>$/);
  assert.deepEqual(d1.requestHeaders.authorization.originHint, { source: 'header', name: 'authorization' });
  assert.match(d1.requestHeaders.cookie, /^sid=<redacted:secret#\d+>$/);
  assert.match(d1.responseHeaders['set-cookie'], /^sid=<redacted:secret#\d+>; Path=\/; HttpOnly$/);
  assert.equal(d1.requestBody.shape.type, 'object');
  assert.equal(d1.requestBody.shape.fields.orderId.sample, 'o-1');
  assert.ok(!JSON.stringify(d1).includes('SECRET'));
  assert.ok(!JSON.stringify(d1).includes('a@b.com'), 'PII 邮箱必须脱敏');
  assert.ok(d1.requestBody.shape.fields.apiKey, '敏感字段保留字段名');
  assert.ok(!JSON.stringify(d1.requestBody.shape.fields.apiKey).includes('SECRET2'));

  const r2 = reqs.find((r) => r.url.includes('/go'));
  assert.ok(r2);
  assert.equal(r2.redirects, 1);
  assert.equal(r2.status, 200);
  assert.equal(r2.durationMs, 50);
  const d2 = snap.details.request.find((d) => d.id === r2.id);
  assert.ok(d2.finalUrl.startsWith('https://elsewhere.test/landing?token='));
  assert.ok(!d2.finalUrl.includes('SECRET6'), '重定向目标 URL 敏感参数也要脱敏');

  const r3 = reqs.find((r) => r.url.includes('/api/fail'));
  assert.ok(r3);
  const d3 = snap.details.request.find((d) => d.id === r3.id);
  assert.deepEqual(d3.error, { name: 'NetworkError', message: 'net::ERR_ABORTED' });
  assert.equal(r3.coverage.responseBody, 'error');

  // 落盘缓冲只含脱敏后的数据
  const persisted = env.store[DEV_CAPTURE_KEY];
  assert.ok(persisted);
  assert.equal(persisted.observations.length, 3);
  assert.ok(!JSON.stringify(persisted).includes('SECRET'));
  assert.ok(!JSON.stringify(persisted).includes('a@b.com'));

  await cap.stop();
  assert.equal(env.store[DEV_CAPTURE_KEY], undefined, '停止即清空缓冲');
  assert.ok(env.scripts.some((s) => s.func?.name === 'stopPageL2'), '停止时应尽力还原主世界包装');
  assert.ok(env.scripts.some((s) => s.func?.name === 'cleanupDevL2Bridge'));
  assert.equal(cap.status().active, false);
  assert.equal(cap.snapshot(), null);
});

test('页面快照：初始/最终各一份、脱敏并截断标缺口；快照失败/跨源不写入', async () => {
  const env = makeEnv();
  const cap = env.make();
  await cap.start(session());
  let snap = cap.snapshot();
  assert.equal(snap.envelope.catalog.page.length, 2);
  const p0 = snap.details.page.find((p) => p.phase === 'initial');
  assert.ok(p0.html.includes('<h1>Hello</h1>'));
  assert.ok(!p0.html.includes('hunter2'), '密码输入框值必须脱敏');
  assert.ok(!p0.html.includes('a@b.com'), 'HTML 中 PII 必须遮罩');
  assert.match(p0.html, /value="<redacted:secret#\d+>"/);

  // 同源导航完成：刷新 final 快照
  env.page = { url: 'https://app.test/next', title: 'Next page', readyState: 'interactive', visibilityState: 'visible', html: '<html><body><p>final state</p></body></html>' };
  await cap.onTabComplete(session());
  snap = cap.snapshot();
  assert.equal(snap.envelope.catalog.page.length, 2, '仍是 initial + final 两条');
  assert.equal(snap.details.page.find((p) => p.phase === 'initial').url, 'https://app.test/page');
  const final = snap.details.page.find((p) => p.phase === 'final');
  assert.equal(final.url, 'https://app.test/next');
  assert.ok(final.html.includes('final state'));
  assert.equal(final.readyState, 'interactive');

  // 超长 HTML：截断到上限并标缺口
  env.page = { url: 'https://app.test/big', title: 'Big', readyState: 'complete', visibilityState: 'visible', html: `<html><body>${'x'.repeat(MAX_PAGE_HTML_CHARS + 5000)}</body></html>` };
  await cap.onTabComplete(session());
  snap = cap.snapshot();
  const big = snap.details.page.find((p) => p.phase === 'final');
  assert.equal(big.html.length, MAX_PAGE_HTML_CHARS);
  assert.ok(snap.envelope.meta.gaps.includes(CAPTURE_GAPS.pageSnapshotLimit));
  await cap.stop();

  // 快照失败：标缺口且不产出页面条目
  const envFail = makeEnv({ failPageSnapshot: true });
  const capFail = envFail.make();
  await capFail.start(session());
  const snapFail = capFail.snapshot();
  assert.equal(snapFail.envelope.catalog.page.length, 0);
  assert.ok(snapFail.envelope.meta.gaps.includes(CAPTURE_GAPS.pageCaptureFailed));
  await capFail.stop();

  // 目标页已跳到别源：不把别源 HTML 写入
  const envCross = makeEnv();
  const capCross = envCross.make();
  await capCross.start(session());
  envCross.page = { url: 'https://other.test/x', title: 'Other', readyState: 'complete', visibilityState: 'visible', html: '<html><body>other origin</body></html>' };
  await capCross.onTabComplete(session());
  const snapCross = capCross.snapshot();
  assert.equal(snapCross.details.page.find((p) => p.phase === 'final').url, 'https://app.test/page');
  await capCross.stop();
});

function l2Msg(cap, record, sender = { tab: { id: 7 }, frameId: 0 }) {
  return cap.handleL2Message({ type: 'dev_session_l2', token: cap._token, record }, sender);
}

test('L2：页面世界请求与网络层按 method+URL+时间窗合并；无网络条目时独立记录；校验 token/tab/frame 并脱敏', async () => {
  const env = makeEnv();
  const cap = env.make();
  await cap.start(session());

  // 1) 网络层先到（在途），L2 后到合并；完成时产出单条 mixed 条目
  env.emit('onBeforeRequest', { requestId: 'r1', tabId: 7, url: 'https://app.test/api/user', method: 'POST', type: 'fetch', timeStamp: 1000, requestBody: { raw: [{ bytes: bytesOf('{"name":"Alice"}') }] } });
  env.emit('onBeforeSendHeaders', { requestId: 'r1', tabId: 7, url: 'https://app.test/api/user', method: 'POST', type: 'fetch', timeStamp: 1001, requestHeaders: [{ name: 'Content-Type', value: 'application/json' }] });
  clockAdvance(env, 5);
  const okMerge = await l2Msg(cap, {
    api: 'fetch', method: 'POST', url: 'https://app.test/api/user', status: 200, startedAt: 1000, durationMs: 40,
    requestHeaders: { 'Content-Type': 'application/json' }, responseHeaders: { 'Content-Type': 'application/json', 'Set-Cookie': 's=RESP_SECRET' },
    requestBody: { kind: 'text', text: '{"name":"Alice"}' },
    responseBody: { kind: 'response-text', text: JSON.stringify({ id: 7, email: 'bob@example.com', secretToken: 'TOK' }), contentType: 'application/json', bytes: 60 },
    coverage: { responseBody: 'shape' },
  });
  assert.deepEqual(okMerge, { ok: true });
  env.emit('onCompleted', { requestId: 'r1', tabId: 7, url: 'https://app.test/api/user', method: 'POST', type: 'fetch', statusCode: 200, timeStamp: 1040 });

  // 2) 网络层已完成，L2 后到也能合并到既有条目
  env.emit('onBeforeRequest', { requestId: 'r2', tabId: 7, url: 'https://app.test/api/list', method: 'GET', type: 'fetch', timeStamp: 2000 });
  env.emit('onCompleted', { requestId: 'r2', tabId: 7, url: 'https://app.test/api/list', method: 'GET', type: 'fetch', statusCode: 200, timeStamp: 2030 });
  const okLate = await l2Msg(cap, {
    api: 'fetch', method: 'GET', url: 'https://app.test/api/list', status: 200, startedAt: 2000, durationMs: 30,
    responseHeaders: { 'Content-Type': 'application/json' },
    responseBody: { kind: 'response-text', text: JSON.stringify({ items: [{ id: 1 }], note: 'ok' }), contentType: 'application/json', bytes: 30 },
  });
  assert.deepEqual(okLate, { ok: true });

  // 3) 重复 L2 不会重复合并/产出
  await l2Msg(cap, { api: 'fetch', method: 'GET', url: 'https://app.test/api/list', status: 200, startedAt: 2000, durationMs: 30, responseBody: { kind: 'response-text', text: '{}', contentType: 'application/json' } });

  // 4) 非法/伪造消息被拒
  assert.deepEqual(await cap.handleL2Message({ type: 'dev_session_l2', token: 'wrong', record: { api: 'fetch', url: 'https://app.test/x' } }, { tab: { id: 7 }, frameId: 0 }), { ok: false });
  assert.deepEqual(await l2Msg(cap, { api: 'fetch', method: 'GET', url: 'https://app.test/x', status: 200 }, { tab: { id: 8 }, frameId: 0 }), { ok: false });
  assert.deepEqual(await l2Msg(cap, { api: 'fetch', method: 'GET', url: 'https://app.test/x', status: 200 }, { tab: { id: 7 }, frameId: 5 }), { ok: false });
  // 非法 api/跨源记录被丢弃但不抛错
  assert.deepEqual(await l2Msg(cap, { api: 'beacon', url: 'https://app.test/x' }), { ok: true });
  await l2Msg(cap, { api: 'fetch', method: 'GET', url: 'https://other.test/cross', status: 200 });
  assert.deepEqual(await l2Msg(cap, null), { ok: false });

  // 5) 无网络层条目（如未授权或 Service Worker 合成响应）：独立记录为页面世界条目
  const okPage = await l2Msg(cap, {
    api: 'xhr', method: 'GET', url: 'https://app.test/api/synthetic', status: 200, startedAt: 3000, durationMs: 12,
    responseHeaders: { 'Content-Type': 'application/json' },
    responseBody: { kind: 'response-text', text: '{"ok":true,"token":"SECRET_PAGE"}', contentType: 'application/json' },
  });
  assert.deepEqual(okPage, { ok: true });

  await cap._flush();
  const snap = cap.snapshot();
  const reqs = snap.envelope.catalog.request;
  const userReqs = reqs.filter((r) => r.url.includes('/api/user'));
  assert.equal(userReqs.length, 1, '网络层与页面世界同一请求只保留一条');
  assert.equal(userReqs[0].shapeSource, 'mixed');
  assert.equal(userReqs[0].hasRequestShape, true);
  assert.equal(userReqs[0].hasResponseShape, true);
  const userDetail = snap.details.request.find((d) => d.id === userReqs[0].id);
  assert.equal(userDetail.responseBody.kind, 'json');
  assert.ok(!JSON.stringify(userDetail).includes('bob@example.com'), 'L2 响应体 PII 也要脱敏');
  assert.ok(!JSON.stringify(userDetail).includes('RESP_SECRET'));
  assert.ok(!JSON.stringify(userDetail).includes('"TOK"'), 'L2 响应体敏感字段值要脱敏');
  assert.match(userDetail.responseHeaders['set-cookie'] || '', /<redacted/);

  const listReqs = reqs.filter((r) => r.url.includes('/api/list'));
  assert.equal(listReqs.length, 1, '重复 L2 不产生重复条目');
  assert.equal(listReqs[0].shapeSource, 'page-world', '网络层只有 GET 元数据，形状来自页面世界');
  assert.equal(listReqs[0].hasResponseShape, true);
  assert.equal(listReqs[0].coverage.responseBody, 'shape');

  const pageOnly = reqs.find((r) => r.url.includes('/api/synthetic'));
  assert.ok(pageOnly);
  assert.equal(pageOnly.resourceType, 'xhr');
  assert.deepEqual(pageOnly.coverage, { scope: 'dev-session-page', requestBody: 'none', responseBody: 'shape' });
  assert.equal(pageOnly.shapeSource, 'page-world');
  const pageDetail = snap.details.request.find((d) => d.id === pageOnly.id);
  assert.ok(!JSON.stringify(pageDetail).includes('SECRET_PAGE'));

  assert.ok(!reqs.some((r) => r.url.includes('other.test')), '跨源 L2 记录被过滤');
  await cap.stop();
});

function clockAdvance(env, ms) {
  env.clock.t += ms;
}

test('WebSocket / EventSource：ws(s) 按 host:port 归同源，L2 与网络层合并；流式响应只记元数据', async () => {
  const env = makeEnv();
  const cap = env.make();
  await cap.start(session());
  env.emit('onBeforeRequest', { requestId: 'w1', tabId: 7, url: 'wss://app.test/socket?token=SECRETWS', method: 'GET', type: 'websocket', timeStamp: 1000 });
  env.emit('onHeadersReceived', { requestId: 'w1', tabId: 7, url: 'wss://app.test/socket?token=SECRETWS', method: 'GET', type: 'websocket', statusCode: 101, timeStamp: 1010, responseHeaders: [{ name: 'Upgrade', value: 'websocket' }] });
  // 跨站 ws 被丢弃
  env.emit('onBeforeRequest', { requestId: 'w2', tabId: 7, url: 'ws://other.test/socket', method: 'GET', type: 'websocket', timeStamp: 1000 });
  env.emit('onCompleted', { requestId: 'w2', tabId: 7, url: 'ws://other.test/socket', method: 'GET', type: 'websocket', statusCode: 101, timeStamp: 1010 });
  assert.deepEqual(await l2Msg(cap, { api: 'websocket', method: 'GET', url: 'wss://app.test/socket?token=SECRETWS', status: null, startedAt: 1000, coverage: { responseBody: 'stream' } }), { ok: true });
  // EventSource（页面世界独立记录；wss 记录与 https 同源）
  assert.deepEqual(await l2Msg(cap, { api: 'eventsource', method: 'GET', url: 'https://app.test/events', status: 200, startedAt: 2000, durationMs: 50, coverage: { responseBody: 'stream' } }), { ok: true });
  await cap._flush();
  const snap = cap.snapshot();
  const reqs = snap.envelope.catalog.request;
  const ws = reqs.find((r) => r.url.startsWith('wss://app.test/socket'));
  assert.ok(ws, 'ws 网络层握手保留');
  assert.equal(ws.resourceType, 'websocket');
  assert.equal(ws.status, 101);
  assert.equal(ws.coverage.responseBody, 'stream');
  assert.ok(!ws.url.includes('SECRETWS'));
  assert.equal(reqs.filter((r) => r.url.startsWith('wss://app.test/socket')).length, 1, 'L2 WS 记录合并进同一条');
  const wsDetail = snap.details.request.find((d) => d.id === ws.id);
  assert.equal(wsDetail.stream, true);
  assert.ok(!reqs.some((r) => r.url.includes('other.test')), '跨站 ws 被丢弃');
  const es = reqs.find((r) => r.url.endsWith('/events'));
  assert.ok(es);
  assert.equal(es.resourceType, 'eventsource');
  assert.equal(es.coverage.responseBody, 'stream');
  assert.equal(reqs.length, 2);
  await cap.stop();
});

test('页面世界记录先到：网络层随后完成/出错时并入同一条，并按页面世界细化 fetch/EventSource 类型', async () => {
  const env = makeEnv();
  const cap = env.make();
  await cap.start(session());
  await l2Msg(cap, {
    api: 'fetch', method: 'GET', url: 'https://app.test/api/early', status: 200, startedAt: 3000, durationMs: 20,
    responseBody: { kind: 'response-text', text: '{"ok":true}', contentType: 'application/json' },
  });
  env.emit('onBeforeRequest', { requestId: 'e1', tabId: 7, url: 'https://app.test/api/early', method: 'GET', type: 'xmlhttprequest', timeStamp: 3010 });
  env.emit('onCompleted', { requestId: 'e1', tabId: 7, url: 'https://app.test/api/early', method: 'GET', type: 'xmlhttprequest', statusCode: 200, timeStamp: 3030 });
  await l2Msg(cap, { api: 'eventsource', method: 'GET', url: 'https://app.test/events2', status: null, startedAt: 4000, coverage: { responseBody: 'stream' } });
  env.emit('onBeforeRequest', { requestId: 'e2', tabId: 7, url: 'https://app.test/events2', method: 'GET', type: 'xmlhttprequest', timeStamp: 4000 });
  env.emit('onErrorOccurred', { requestId: 'e2', tabId: 7, url: 'https://app.test/events2', method: 'GET', type: 'xmlhttprequest', error: 'net::ERR_ABORTED', timeStamp: 4200 });
  await cap._flush();
  const snap = cap.snapshot();
  const reqs = snap.envelope.catalog.request;
  const earlyList = reqs.filter((r) => r.url.includes('/api/early'));
  assert.equal(earlyList.length, 1, '同一 fetch 只保留一条');
  const early = earlyList[0];
  assert.equal(early.resourceType, 'fetch', 'webRequest 报 xmlhttprequest，页面世界能区分 fetch');
  assert.equal(early.status, 200);
  assert.equal(early.shapeSource, 'page-world');
  assert.equal(early.coverage.responseBody, 'shape');
  const evList = reqs.filter((r) => r.url.includes('/events2'));
  assert.equal(evList.length, 1, 'EventSource 不重复');
  assert.equal(evList[0].resourceType, 'eventsource');
  assert.equal(evList[0].coverage.responseBody, 'stream');
  assert.equal(snap.details.request.find((d) => d.id === evList[0].id).stream, true);
  await cap.stop();
});

test('L2 关闭/注入失败：自动降级并记缺口；标签页加载完成可重试恢复', async () => {
  const envOff = makeEnv();
  const capOff = envOff.make();
  await capOff.start(session(), { l2Enabled: false });
  assert.equal(capOff.status().l2Status, 'disabled');
  assert.ok(capOff.status().gaps.includes(CAPTURE_GAPS.l2Disabled));
  assert.equal(envOff.scripts.some((s) => s.func?.name === 'installPageL2'), false, '关闭 L2 不注入主世界包装');
  assert.equal(envOff.scripts.some((s) => s.func?.name === 'devL2Bridge'), false);
  const rejected = await l2Msg(capOff, { api: 'fetch', url: 'https://app.test/x', status: 200 });
  assert.deepEqual(rejected, { ok: false });
  await capOff.stop();

  const envFail = makeEnv({ failL2: true });
  const capFail = envFail.make();
  await capFail.start(session());
  assert.equal(capFail.status().l2Status, 'failed');
  assert.ok(capFail.status().l2Reason.includes('main world inject failed'));
  assert.ok(capFail.status().gaps.includes(CAPTURE_GAPS.l2Failed));
  assert.ok(envFail.logs.some((m) => m.includes('L2 injection failed')));
  // 注入失败不阻塞网络层与页面快照
  envFail.emit('onBeforeRequest', { requestId: 'r1', tabId: 7, url: 'https://app.test/a', method: 'GET', type: 'fetch', timeStamp: 1000 });
  envFail.emit('onCompleted', { requestId: 'r1', tabId: 7, url: 'https://app.test/a', method: 'GET', type: 'fetch', statusCode: 200, timeStamp: 1010 });
  await capFail._flush();
  assert.equal(capFail.snapshot().envelope.catalog.request.length, 1);
  assert.ok(capFail.status().gaps.includes(CAPTURE_GAPS.serviceWorker), '网络层仍工作并标明结构缺口');

  // 加载完成后重试成功：清掉失败缺口
  envFail.flags.failL2 = false;
  await capFail.onTabComplete(session());
  assert.equal(capFail.status().l2Status, 'active');
  assert.ok(!capFail.status().gaps.includes(CAPTURE_GAPS.l2Failed));
  await capFail.stop();
});

test('storage.session：批量写入合并事件；配额写满/写失败显式降级并保留内存；恢复后清除失败态', async () => {
  const env = makeEnv();
  const cap = env.make();
  await cap.start(session());
  const writesAfterStart = env.writes;
  // 连续事件在防抖窗口内合并成一次写入
  for (let i = 0; i < 5; i += 1) {
    env.emit('onBeforeRequest', { requestId: `b${i}`, tabId: 7, url: `https://app.test/api/${i}`, method: 'GET', type: 'fetch', timeStamp: 2000 + i });
    env.emit('onCompleted', { requestId: `b${i}`, tabId: 7, url: `https://app.test/api/${i}`, method: 'GET', type: 'fetch', statusCode: 200, timeStamp: 2005 + i });
  }
  await tick(40);
  assert.equal(env.writes, writesAfterStart + 1, '5 个请求只触发一次写入');
  assert.equal(env.store[DEV_CAPTURE_KEY].observations.length, 5);

  // 配额写满：写入失败不丢内存数据，状态显式报错并加缺口
  env.flags.failWrites = true;
  env.emit('onBeforeRequest', { requestId: 'q1', tabId: 7, url: 'https://app.test/api/quota', method: 'GET', type: 'fetch', timeStamp: 3000 });
  env.emit('onCompleted', { requestId: 'q1', tabId: 7, url: 'https://app.test/api/quota', method: 'GET', type: 'fetch', statusCode: 200, timeStamp: 3010 });
  await cap._flush();
  let st = cap.status();
  assert.equal(st.storageFailed, true);
  assert.match(st.storageError, /quota bytes exceeded/);
  assert.ok(st.gaps.includes(CAPTURE_GAPS.storageLimit));
  assert.equal(st.requests, 6, '内存里的观测不丢');
  assert.ok(cap.snapshot().details.request.some((d) => d.requestHeaders && Object.keys(d).length > 0));
  assert.equal(env.store[DEV_CAPTURE_KEY].observations.length, 5, '落盘仍是上次成功的内容');
  assert.equal(env.logs.filter((m) => m.includes('storage write failed')).length, 1, '重复失败只记一次日志');

  // 后续恢复可写：清除失败态并持久化完整观测
  env.flags.failWrites = false;
  await cap._flush();
  st = cap.status();
  assert.equal(st.storageFailed, false);
  assert.equal(st.storageError, undefined);
  assert.equal(env.store[DEV_CAPTURE_KEY].observations.length, 6);
  await cap.stop();
  assert.equal(env.store[DEV_CAPTURE_KEY], undefined);
});

test('SW 重启恢复：从缓冲恢复页面/观测/token，Redactor 从既有最大标签继续编号不撞号', async () => {
  const env1 = makeEnv();
  const cap1 = env1.make();
  await cap1.start(session());
  env1.emit('onBeforeRequest', { requestId: 'r1', tabId: 7, url: 'https://app.test/a', method: 'GET', type: 'fetch', timeStamp: 1000 });
  env1.emit('onBeforeSendHeaders', { requestId: 'r1', tabId: 7, url: 'https://app.test/a', method: 'GET', type: 'fetch', timeStamp: 1001, requestHeaders: [{ name: 'Authorization', value: 'Bearer FIRST_SECRET' }] });
  env1.emit('onCompleted', { requestId: 'r1', tabId: 7, url: 'https://app.test/a', method: 'GET', type: 'fetch', statusCode: 200, timeStamp: 1010 });
  await cap1._flush();
  const firstSnap = cap1.snapshot();
  const firstDetail = firstSnap.details.request[0];
  const firstTag = firstDetail.requestHeaders.authorization.value;
  const firstTagNo = Number(/#(\d+)>/.exec(firstTag)?.[1] ?? 0);
  assert.ok(firstTagNo >= 1, '请求头敏感值必须有会话内标签');
  const savedToken = cap1._token;
  const savedStore = env1.store[DEV_CAPTURE_KEY];
  // 模拟 SW 被杀（不调用 stop，避免清理 storage）

  const env2 = makeEnv();
  env2.store[DEV_CAPTURE_KEY] = JSON.parse(JSON.stringify(savedStore));
  const cap2 = env2.make();
  await cap2.resume(session());
  assert.equal(cap2.status().active, true);
  assert.equal(cap2.status().requests, 1);
  assert.equal(cap2._token, savedToken, '恢复会话后 L2 token 延续，旧桥消息仍可接收');
  const restored = cap2.snapshot();
  assert.equal(restored.envelope.catalog.request.length, 1);
  assert.equal(restored.details.request[0].requestHeaders.authorization.value, firstTag, '恢复后同一值保持原标签');
  assert.equal(restored.envelope.catalog.page.length, 2);

  env2.emit('onBeforeRequest', { requestId: 'r2', tabId: 7, url: 'https://app.test/b', method: 'GET', type: 'fetch', timeStamp: 2000 });
  env2.emit('onBeforeSendHeaders', { requestId: 'r2', tabId: 7, url: 'https://app.test/b', method: 'GET', type: 'fetch', timeStamp: 2001, requestHeaders: [{ name: 'Authorization', value: 'Bearer SECOND_SECRET' }] });
  env2.emit('onCompleted', { requestId: 'r2', tabId: 7, url: 'https://app.test/b', method: 'GET', type: 'fetch', statusCode: 200, timeStamp: 2010 });
  await cap2._flush();
  const second = cap2.snapshot().details.request.find((d) => d.url === 'https://app.test/b' && d.requestHeaders?.authorization);
  assert.equal(second.requestHeaders.authorization.value, `<redacted:secret#${firstTagNo + 1}>`, '新敏感值不能复用旧标签');
  await cap2.stop();

  // 恢复时若缓冲属于别的会话：丢弃旧缓冲，重新采集
  const env3 = makeEnv();
  env3.store[DEV_CAPTURE_KEY] = { ...JSON.parse(JSON.stringify(savedStore)), sessionId: 'other-session' };
  const cap3 = env3.make();
  await cap3.resume(session());
  assert.equal(cap3.status().requests, 0);
  assert.ok(cap3.status().pages >= 1);
  assert.equal(env3.store[DEV_CAPTURE_KEY].sessionId, 'sess-1');
  await cap3.stop();
});

test('webRequest 事件唤醒 SW：会话与缓冲异步恢复后按序处理排队事件', async () => {
  const env = makeEnv();
  const cap = env.make();
  let loads = 0;
  cap.loadSession = async () => {
    loads += 1;
    await tick(5);
    return { session: { ...session(), netAuthorized: true }, netAuthorized: true };
  };
  // 新 SW 启动后顶层已注册监听，但尚未恢复会话
  assert.equal(cap.registerNetwork(), true);
  env.emit('onBeforeRequest', { requestId: 'w1', tabId: 7, url: 'https://app.test/wake', method: 'GET', type: 'fetch', timeStamp: 1000 });
  env.emit('onCompleted', { requestId: 'w1', tabId: 7, url: 'https://app.test/wake', method: 'GET', type: 'fetch', statusCode: 200, timeStamp: 1010 });
  await tick(30);
  assert.equal(loads, 1, '并发事件只触发一次会话恢复');
  assert.equal(cap.status().active, true);
  const snap = cap.snapshot();
  assert.equal(snap.envelope.catalog.request.length, 1);
  assert.ok(snap.envelope.catalog.request[0].url.includes('/wake'));
  assert.equal(snap.envelope.catalog.request[0].status, 200);
  await cap.stop();
  // 停止后 webRequest 监听仍在，但已知无会话时不再唤醒/读存储
  const loadsAfterStop = loads;
  env.emit('onBeforeRequest', { requestId: 'w2', tabId: 7, url: 'https://app.test/after', method: 'GET', type: 'fetch', timeStamp: 2000 });
  await tick(20);
  assert.equal(loads, loadsAfterStop, '无会话时不重复唤醒');
});

test('DevSessionManager 接入采集器：开始/标签加载完成/停止/失效会话清理', async () => {
  const env = makeEnv();
  const calls = [];
  const fakeCapture = {
    async start(s, opts) { calls.push(['start', s.id, opts]); },
    async resume(s) { calls.push(['resume', s.id]); },
    async stop(reason) { calls.push(['stop', reason]); },
    async onTabComplete(s) { calls.push(['complete', s.id]); },
    status() { return { active: true, requests: 2, pages: 2, gaps: [], l2Status: 'active' }; },
  };
  const mgr = new DevSessionManager({
    api: env.api, area: env.area, now: env.now, logger: env.logger,
    labels: () => ({ badgeTitle: () => 't' }),
    capture: fakeCapture,
  });
  const r = await mgr.start({ tabId: 7, l2Enabled: false });
  assert.equal(r.ok, true);
  assert.deepEqual(calls[0], ['start', r.session.id, { l2Enabled: false }]);
  const st = await mgr.status();
  assert.deepEqual(st.capture, { active: true, requests: 2, pages: 2, gaps: [], l2Status: 'active' });
  await mgr.handleTabComplete(7, { id: 7, url: 'https://app.test/next' });
  assert.ok(calls.some((c) => c[0] === 'complete'));
  await mgr.stop('user_stopped');
  assert.deepEqual(calls[calls.length - 1], ['stop', 'user_stopped']);

  // 过期会话（模拟 SW 重启后由新实例恢复）：load 直接结束并让采集器清理缓冲
  const envExp = makeEnv();
  const expiredCalls = [];
  const capExp = {
    async start() {}, async resume() {}, async onTabComplete() {}, status() { return { active: false }; },
    async stop(reason) { expiredCalls.push(reason); },
  };
  const mkMgrExp = () => new DevSessionManager({
    api: envExp.api, area: envExp.area, now: envExp.now, logger: envExp.logger, labels: () => ({}), capture: capExp,
  });
  await mkMgrExp().start({ tabId: 7, durationMs: 60_000 });
  envExp.clock.t += 61_000;
  assert.equal((await mkMgrExp().status()).session, null);
  assert.ok(expiredCalls.includes('invalid_session'));
});

test('background 顶层接线：容错注册 webRequest、注入唤醒接口、透传 L2 开关与页面世界消息', () => {
  const bg = fs.readFileSync(new URL('../src/background.js', import.meta.url), 'utf8');
  assert.match(bg, /new DevCapture\(/);
  assert.match(bg, /try \{\s*devCapture\.registerNetwork\(\);\s*\} catch/, '未授权 webRequest 缺失时不能抛错中断后台启动');
  assert.match(bg, /devCapture\.loadSession = \(\) => devSession\.status\(\)/, 'webRequest 唤醒时通过会话状态恢复缓冲');
  assert.match(bg, /capture: devCapture/, '会话管理器必须接入采集器');
  assert.match(bg, /case 'dev_session_start':[\s\S]*?l2Enabled: msg\.l2Enabled/, '开始消息要透传 L2 开关');
  assert.match(bg, /case 'dev_session_l2':[\s\S]*?handleL2Message\(msg, sender\)/, '页面世界消息要经 token/来源校验后处理');
});

test('revision 与快照 endedAt：新观测递增版本号，冻结交付快照带结束时间', async () => {
  const env = makeEnv();
  const cap = env.make();
  assert.equal(cap.revision(), 0);
  await cap.start(session());
  const initialRev = cap.revision();
  assert.ok(initialRev >= 1, '初始页面快照后版本号应递增');
  env.emit('onBeforeRequest', { requestId: 'rv1', tabId: 7, url: 'https://app.test/api/a', method: 'GET', type: 'fetch', timeStamp: 1000 });
  env.emit('onCompleted', { requestId: 'rv1', tabId: 7, url: 'https://app.test/api/a', method: 'GET', type: 'fetch', statusCode: 200, timeStamp: 1050 });
  assert.ok(cap.revision() > initialRev, '请求观测应递增版本号');

  const activeSnap = cap.snapshot();
  assert.equal(activeSnap.envelope.meta.endedAt, null, '活跃会话拉取的快照尚未结束');
  const endedAt = new Date(1700).toISOString();
  const frozenSnap = cap.snapshot({ endedAt });
  assert.equal(frozenSnap.envelope.meta.endedAt, endedAt);
  assert.equal(frozenSnap.envelope.catalog.request.length, 1);
  assert.equal(frozenSnap.details.request[0].id, frozenSnap.envelope.catalog.request[0].id);
  await cap.stop();
  assert.equal(cap.revision(), 0, '停止后无活跃会话版本号归零');
});
