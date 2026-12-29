// 开发会话采集（P2.3，议题 #17 / #24 / ADR-0028）：
// 用假浏览器 API 验证 L0/L1 webRequest 注册与过滤、L2 主世界消息合并/降级、
// 页面快照脱敏、storage.session 批量写入与配额失败降级、SW 唤醒恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DevCapture, DEV_CAPTURE_KEY, MAX_PAGE_HTML_CHARS, CAPTURE_GAPS,
  redactStructuredText, devL2Bridge, cleanupDevL2Bridge, installPageL2, stopPageL2,
} from '../src/dev-capture.js';
import { Redactor } from '../src/redact.js';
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

test('L0/L1：按绑定标签采集（不限同源）、头与请求体即时脱敏、完成/错误/重定向产出请求条目', async () => {
  const env = makeEnv();
  const cap = env.make();
  await cap.start(session());
  assert.equal(env.scripts.filter((s) => s.func?.name === 'installPageL2').length, 1);
  assert.equal(env.scripts.find((s) => s.func?.name === 'installPageL2').world, 'MAIN');

  // 其他标签页应被丢弃；跨源请求保留并标记 sameOrigin=false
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
  assert.equal(reqs.length, 4, '记录绑定标签内的全部请求（含跨源、重定向与错误）');
  assert.ok(!reqs.some((r) => r.url.includes('other-tab')), '其他标签页的请求不记录');
  const x2 = reqs.find((r) => r.url.includes('cdn.other.test/lib.js'));
  assert.ok(x2, '跨源请求保留');
  assert.equal(x2.sameOrigin, false);
  assert.equal(x2.resourceType, 'script');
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
  assert.equal(persisted.observations.length, 4);
  assert.ok(!JSON.stringify(persisted).includes('SECRET'));
  assert.ok(!JSON.stringify(persisted).includes('a@b.com'));

  await cap.stop();
  assert.equal(env.store[DEV_CAPTURE_KEY], undefined, '停止即清空缓冲');
  assert.ok(env.scripts.some((s) => s.func?.name === 'stopPageL2'), '停止时应尽力还原主世界包装');
  assert.ok(env.scripts.some((s) => s.func?.name === 'cleanupDevL2Bridge'));
  assert.equal(cap.status().active, false);
  assert.equal(cap.snapshot(), null);
});

test('页面快照：初始/最终各一份、带 capturedAt、脱敏并截断标缺口；冻结前可实时补抓，跨源跟随当前文档', async () => {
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
  assert.equal(p0.capturedAt, new Date(env.clock.t).toISOString(), '页面快照带 capturedAt');
  assert.equal(typeof snap.envelope.catalog.page[0].capturedAt, 'string');

  // 同源导航完成：刷新 final 快照
  env.page = { url: 'https://app.test/next', title: 'Next page', readyState: 'interactive', visibilityState: 'visible', html: '<html><body><p>final state</p></body></html>' };
  env.clock.t += 500;
  await cap.onTabComplete(session());
  snap = cap.snapshot();
  assert.equal(snap.envelope.catalog.page.length, 2, '仍是 initial + final 两条');
  assert.equal(snap.details.page.find((p) => p.phase === 'initial').url, 'https://app.test/page');
  const final = snap.details.page.find((p) => p.phase === 'final');
  assert.equal(final.url, 'https://app.test/next');
  assert.ok(final.html.includes('final state'));
  assert.equal(final.readyState, 'interactive');
  assert.equal(final.capturedAt, new Date(env.clock.t).toISOString(), 'capturedAt 反映实际抓取时刻');

  // SPA 之后页面又变化：不依赖加载完成事件的 refreshFinal 在冻结前实时补抓最新 DOM
  env.page = { url: 'https://app.test/next', title: 'Next page', readyState: 'complete', visibilityState: 'visible', html: '<html><body><p>spa updated</p></body></html>' };
  env.clock.t += 1000;
  const beforeCalls = env.pageSnapshotCalls;
  await cap.refreshFinal();
  assert.equal(env.pageSnapshotCalls, beforeCalls + 1);
  snap = cap.snapshot();
  const refreshed = snap.details.page.find((p) => p.phase === 'final');
  assert.ok(refreshed.html.includes('spa updated'));
  assert.equal(refreshed.capturedAt, new Date(env.clock.t).toISOString());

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

  // 目标页跳到别的源：跨源继续采集，final 跟随当前文档
  const envCross = makeEnv();
  const capCross = envCross.make();
  await capCross.start(session());
  envCross.page = { url: 'https://other.test/x', title: 'Other', readyState: 'complete', visibilityState: 'visible', html: '<html><body>other origin</body></html>' };
  await capCross.onTabComplete(session());
  const snapCross = capCross.snapshot();
  const finalCross = snapCross.details.page.find((p) => p.phase === 'final');
  assert.equal(finalCross.url, 'https://other.test/x');
  assert.ok(finalCross.html.includes('other origin'));
  assert.ok(snapCross.envelope.meta.origins.includes('https://other.test'));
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
  // 非法 api 被丢弃但不抛错；跨源记录保留（不再按同源过滤）
  assert.deepEqual(await l2Msg(cap, { api: 'beacon', url: 'https://app.test/x' }), { ok: true });
  assert.deepEqual(await l2Msg(cap, { api: 'fetch', method: 'GET', url: 'https://other.test/cross', status: 200 }), { ok: true });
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

  const cross = reqs.find((r) => r.url.includes('other.test/cross'));
  assert.ok(cross, '跨源 L2 记录保留');
  assert.equal(cross.sameOrigin, false);
  assert.equal(cross.resourceType, 'fetch');
  assert.equal(cross.shapeSource, 'page-world');
  await cap.stop();
});

test('L2 文本响应：完整保留不设上限、结构化脱敏（JSON/XML/表单/HTML/纯文本）与非文本只留元数据', async () => {
  const redactor = new Redactor();
  const json = redactStructuredText(JSON.stringify({
    ok: true, token: 'JSON_SECRET_TOKEN', password: 'hunter2', user: { apiKey: 'KEY_SECRET' }, email: 'a@b.com',
  }), 'application/json', redactor);
  assert.ok(!json.includes('JSON_SECRET_TOKEN'));
  assert.ok(!json.includes('hunter2'));
  assert.ok(!json.includes('KEY_SECRET'));
  assert.ok(!json.includes('a@b.com'));
  assert.match(json, /"token":"<redacted:secret#\d+>"/, '敏感键值替换为标签');
  assert.match(json, /"ok":true/);
  const xml = redactStructuredText('<root><token>XML_SECRET</token><name>ok</name></root>', 'application/xml', redactor);
  assert.ok(!xml.includes('XML_SECRET'));
  assert.ok(xml.includes('<name>ok</name>'));
  const form = redactStructuredText('user=bob&password=FORM_SECRET&page=2', 'application/x-www-form-urlencoded', redactor);
  assert.ok(!form.includes('FORM_SECRET'));
  assert.ok(form.includes('user=bob'));
  const html = redactStructuredText('<html><body><input type="password" value="HTML_SECRET"><p>a@b.com</p></body></html>', 'text/html', redactor);
  assert.ok(!html.includes('HTML_SECRET'));
  assert.ok(!html.includes('a@b.com'));
  const plain = redactStructuredText('Authorization: Bearer PLAIN_SECRET contact a@b.com', 'text/plain', redactor);
  assert.ok(!plain.includes('PLAIN_SECRET'));
  assert.ok(!plain.includes('a@b.com'));

  const env = makeEnv();
  const cap = env.make();
  await cap.start(session());
  // 无上限：超过旧 64KiB 截断线的响应文本完整保留（脱敏后）
  const bigBody = JSON.stringify({ items: 'y'.repeat(200_000), token: 'BIG_TOKEN', end: 'TAIL_MARK' });
  assert.deepEqual(await l2Msg(cap, {
    api: 'xhr', method: 'GET', url: 'https://app.test/api/big', status: 200, startedAt: 1000, durationMs: 30,
    responseHeaders: { 'Content-Type': 'application/json' },
    responseBody: { kind: 'response-text', text: bigBody, contentType: 'application/json', bytes: bigBody.length },
  }), { ok: true });
  // 非文本响应：只记元数据/摘要，不保存正文
  assert.deepEqual(await l2Msg(cap, {
    api: 'fetch', method: 'GET', url: 'https://app.test/img.png', status: 200, startedAt: 1100, durationMs: 10,
    responseHeaders: { 'Content-Type': 'image/png' },
    responseBody: { kind: 'binary', bytes: 123456, contentType: 'image/png' },
    coverage: { responseBody: 'summary' },
  }), { ok: true });
  await cap._flush();
  const snap = cap.snapshot();
  const big = snap.details.request.find((d) => d.url.includes('/api/big'));
  assert.ok(big.responseBody.text.length > 190_000, '文本响应不设人为上限');
  assert.ok(big.responseBody.text.includes('TAIL_MARK'));
  assert.ok(!big.responseBody.text.includes('BIG_TOKEN'), '大文本同样脱敏');
  const img = snap.details.request.find((d) => d.url.includes('/img.png'));
  assert.equal(img.responseBody.kind, 'binary');
  assert.equal(img.responseBody.bytes, 123456);
  assert.ok(!('text' in img.responseBody));
  await cap.stop();
});

test('L2 状态聚合与注入失败降级：Firefox InjectionResult.error 不得报告 active；L2 active 时不误报 responseBody 缺口', async () => {
  const env = makeEnv();
  const cap = env.make();
  const baseExec = env.api.scripting.executeScript.bind(env.api.scripting);
  env.api.scripting.executeScript = async (opts) => {
    if (opts.func?.name === 'installPageL2') {
      // Firefox 用 InjectionResult.error 报错，而不是 reject
      return [{ frameId: 0, error: { message: 'Missing host permission for the tab' } }];
    }
    return baseExec(opts);
  };
  await cap.start(session());
  const st = cap.status();
  assert.equal(st.l2Status, 'failed', '主世界注入失败时必须降级为 failed，不能报 active');
  assert.match(st.l2Reason, /Missing host permission/);
  assert.ok(st.gaps.includes(CAPTURE_GAPS.l2Failed));
  assert.ok(st.gaps.includes(CAPTURE_GAPS.responseBody));
  assert.equal(env.logs.filter((m) => m.includes('L2 injection failed (degraded)')).length, 1, '失败只记一次降级日志');
  await cap.stop();

  // 正常注入：L2 active 时不再误报 responseBody 缺口
  const envOk = makeEnv();
  const capOk = envOk.make();
  await capOk.start(session());
  assert.equal(capOk.status().l2Status, 'active');
  assert.ok(!capOk.status().gaps.includes(CAPTURE_GAPS.responseBody), 'L2 active 时不应无条件记 responseBody 缺口');
  await capOk.stop();
});

test('L2 桥与主世界包装：令牌在闭包里不外泄、跨源请求也上报、桥校验 event.source 与令牌', async () => {
  // 1) 隔离世界桥：模拟 Firefox（内容脚本 globalThis !== window），event.source 是页面 window
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  const sent = [];
  const listeners = [];
  const fakeWin = {
    addEventListener(type, cb) { if (type === 'message') listeners.push(cb); },
    removeEventListener(type, cb) { const i = listeners.indexOf(cb); if (i >= 0) listeners.splice(i, 1); },
  };
  try {
    Object.defineProperty(globalThis, 'window', { value: fakeWin, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'chrome', {
      value: { runtime: { sendMessage(msg) { sent.push(msg); return Promise.resolve({ ok: true }); } } },
      configurable: true,
      writable: true,
    });
    assert.equal(devL2Bridge('bridge-token'), true);
    assert.equal(listeners.length, 1);
    assert.ok(!Object.keys(fakeWin).some((k) => fakeWin[k] === 'bridge-token'), '令牌不得挂在页面可读属性上');
    const fire = (event) => { for (const cb of listeners.slice()) cb(event); };
    // 来源是页面 window（Firefox 下 !== 内容脚本 globalThis）：接受
    fire({ source: fakeWin, data: { __agentscriptDevL2: true, token: 'bridge-token', record: { api: 'fetch', url: 'https://app.test/a' } } });
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], { type: 'dev_session_l2', token: 'bridge-token', record: { api: 'fetch', url: 'https://app.test/a' } });
    // 非本窗口来源、错误令牌、非本协议消息：忽略
    fire({ source: { other: true }, data: { __agentscriptDevL2: true, token: 'bridge-token', record: { api: 'fetch', url: 'https://evil.test/' } } });
    fire({ source: fakeWin, data: { __agentscriptDevL2: true, token: 'wrong', record: { api: 'fetch', url: 'https://app.test/b' } } });
    fire({ source: fakeWin, data: { hello: 'world' } });
    assert.equal(sent.length, 1, '桥只转发来源正确且令牌匹配的消息');
    cleanupDevL2Bridge();
    assert.equal(listeners.length, 0);
  } finally {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow); else delete globalThis.window;
    if (savedChrome) Object.defineProperty(globalThis, 'chrome', savedChrome); else delete globalThis.chrome;
  }

  // 2) 主世界包装：令牌在闭包（改 token 后新消息用新 token）；跨源 fetch 也上报；大文本原样回传由后台脱敏
  const saved = {
    fetch: Object.getOwnPropertyDescriptor(globalThis, 'fetch'),
    postMessage: Object.getOwnPropertyDescriptor(globalThis, 'postMessage'),
    location: Object.getOwnPropertyDescriptor(globalThis, 'location'),
    XMLHttpRequest: Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest'),
  };
  const posted = [];
  const bigText = JSON.stringify({ data: 'z'.repeat(100_000), token: 'RAW_TOKEN' });
  try {
    Object.defineProperty(globalThis, 'location', { value: { href: 'https://app.test/page', origin: 'https://app.test' }, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'postMessage', { value: (data) => { posted.push(data); }, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'fetch', {
      value: async () => ({
        status: 200, redirected: false, url: 'https://other.test/api',
        headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null), forEach() {} },
        clone() { return { text: async () => bigText }; },
      }),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'XMLHttpRequest', {
      value: class { open() {} send() {} setRequestHeader() {} addEventListener() {} getAllResponseHeaders() { return ''; } },
      configurable: true,
      writable: true,
    });
    delete globalThis.__agentscriptDevL2;
    assert.equal(installPageL2('tok-1'), true);
    const state = globalThis.__agentscriptDevL2;
    assert.equal(state.installed, true);
    assert.ok(!('token' in state), '令牌不挂在全局状态对象上');
    assert.ok(!String(globalThis.fetch).includes('tok-1'), '令牌只在闭包里');
    await globalThis.fetch('https://other.test/api', { method: 'POST', headers: { Authorization: 'Bearer abc' }, body: '{"a":1}' });
    await tick(20);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].token, 'tok-1');
    const rec = posted[0].record;
    assert.equal(rec.api, 'fetch');
    assert.equal(rec.url, 'https://other.test/api');
    assert.equal(rec.sameOrigin, false, '跨源请求也要上报');
    assert.equal(rec.requestBody.kind, 'text');
    assert.equal(rec.responseBody.kind, 'response-text');
    assert.equal(rec.responseBody.text, bigText, '主世界原样回传文本，由后台统一脱敏');
    assert.equal(state.setToken('tok-2'), true);
    await globalThis.fetch('https://app.test/a');
    await tick(20);
    assert.equal(posted[1].token, 'tok-2', '复用外层包装时只切换闭包令牌');
    stopPageL2();
  } finally {
    cleanupDevL2Bridge();
    for (const k of ['fetch', 'postMessage', 'location', 'XMLHttpRequest']) {
      if (saved[k]) Object.defineProperty(globalThis, k, saved[k]); else delete globalThis[k];
    }
    delete globalThis.__agentscriptDevL2;
  }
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
  // 跨站 ws 也保留（不再按同源过滤，仅按绑定标签与排除列表）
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
  const wsOther = reqs.find((r) => r.url.startsWith('ws://other.test/socket'));
  assert.ok(wsOther, '跨站 ws 保留');
  assert.equal(wsOther.resourceType, 'websocket');
  const es = reqs.find((r) => r.url.endsWith('/events'));
  assert.ok(es);
  assert.equal(es.resourceType, 'eventsource');
  assert.equal(es.coverage.responseBody, 'stream');
  assert.equal(reqs.length, 3);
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

test('storage.session：批量写入合并事件；配额写满后停止记录、保留内存观测并显式提示，不自动冻结', async () => {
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

  // 配额写满：写入失败不丢内存数据，停止记录并显式报错/加缺口，不自动冻结入队
  env.flags.failWrites = true;
  env.emit('onBeforeRequest', { requestId: 'q1', tabId: 7, url: 'https://app.test/api/quota', method: 'GET', type: 'fetch', timeStamp: 3000 });
  env.emit('onCompleted', { requestId: 'q1', tabId: 7, url: 'https://app.test/api/quota', method: 'GET', type: 'fetch', statusCode: 200, timeStamp: 3010 });
  await cap._flush();
  let st = cap.status();
  assert.equal(st.storageFailed, true);
  assert.match(st.storageError, /quota bytes exceeded/);
  assert.ok(st.gaps.includes(CAPTURE_GAPS.storageLimit));
  assert.equal(st.requests, 6, '内存里的观测不丢（用户可手动冻结交付）');
  assert.equal(st.recording, false, '配额写满后停止记录');
  assert.equal(st.stopped, true);
  assert.equal(st.stopReason, 'storage-limit');
  assert.ok(cap.snapshot().details.request.some((d) => d.requestHeaders && Object.keys(d).length > 0));
  assert.equal(env.store[DEV_CAPTURE_KEY].observations.length, 5, '落盘仍是上次成功的内容');
  assert.equal(env.logs.filter((m) => m.includes('storage write failed')).length, 1, '失败只记一次日志');

  // 停止记录后：新事件不再进入采集，也不会继续写存储（即使存储恢复可写）
  const writesAtFailure = env.writes;
  env.flags.failWrites = false;
  env.emit('onBeforeRequest', { requestId: 'q2', tabId: 7, url: 'https://app.test/api/after-quota', method: 'GET', type: 'fetch', timeStamp: 4000 });
  await cap._flush();
  st = cap.status();
  assert.equal(st.storageFailed, true, '失败态保留直到用户冻结/会话结束');
  assert.equal(st.requests, 6, '停止记录后不再追加新观测');
  assert.equal(env.writes, writesAtFailure, '停止记录后不再写存储');
  assert.equal(env.store[DEV_CAPTURE_KEY].observations.length, 5);

  await cap.stop();
  assert.equal(env.store[DEV_CAPTURE_KEY], undefined);
});

test('多标签与排除列表：addTab/removeTab 采集新标签请求与页面，排除命中的地址不记录', async () => {
  const env = makeEnv();
  const cap = env.make();
  await cap.start(session());
  await cap.addTab(8, { url: 'https://other.test/app', origin: 'https://other.test' });
  assert.equal(cap.status().tabs, 2);
  assert.equal(cap.getTabs().length, 2);

  // 新标签的跨源请求与页面进入同一份观测，meta 记录来源集合与标签
  env.page = { url: 'https://other.test/app', title: 'Other', readyState: 'complete', visibilityState: 'visible', html: '<p>other app</p>' };
  await cap.onTabComplete(session({ tabs: [{ tabId: 7, origin: 'https://app.test', url: 'https://app.test/page' }, { tabId: 8, origin: 'https://other.test', url: 'https://other.test/app' }] }), 8);
  env.emit('onBeforeRequest', { requestId: 'm1', tabId: 8, url: 'https://other.test/api/data', method: 'GET', type: 'fetch', timeStamp: 1500 });
  env.emit('onCompleted', { requestId: 'm1', tabId: 8, url: 'https://other.test/api/data', method: 'GET', type: 'fetch', statusCode: 200, timeStamp: 1510 });
  env.emit('onBeforeRequest', { requestId: 'm2', tabId: 7, url: 'https://app.test/page', method: 'GET', type: 'main_frame', timeStamp: 1600 });

  // 排除列表：命中的地址不记录请求、响应与页面快照
  cap.setExcludes(['secret.example.com']);
  env.emit('onBeforeRequest', { requestId: 's1', tabId: 7, url: 'https://secret.example.com/token', method: 'GET', type: 'fetch', timeStamp: 1700 });
  env.emit('onCompleted', { requestId: 's1', tabId: 7, url: 'https://secret.example.com/token', method: 'GET', type: 'fetch', statusCode: 200, timeStamp: 1710 });
  env.page = { url: 'https://secret.example.com/page', title: 'Excluded', readyState: 'complete', visibilityState: 'visible', html: '<p>secret</p>' };
  await cap.onTabComplete(session({ tabs: [{ tabId: 7, origin: 'https://app.test', url: 'https://app.test/page' }] }), 7);
  await cap._flush();
  const snap = cap.snapshot();
  const reqs = snap.envelope.catalog.request;
  assert.ok(reqs.some((r) => r.url.includes('other.test/api/data')), '多标签请求都记录');
  assert.ok(reqs.some((r) => r.url.includes('app.test/page')));
  assert.ok(!reqs.some((r) => r.url.includes('secret.example.com')), '排除命中的请求不记录');
  assert.equal(reqs.some((r) => r.tab === 8), true, '请求带 tab 标识');
  assert.equal(snap.envelope.meta.tabs.length, 2);
  assert.ok(snap.envelope.meta.origins.includes('https://other.test'));
  assert.ok(!snap.details.page.some((p) => String(p.url || '').includes('secret.example.com') || String(p.html || '').includes('<p>secret</p>')), '排除命中的页面快照不记录');
  assert.ok(snap.details.page.some((p) => p.tab === 8 && String(p.html || '').includes('other app')), '新标签页面快照带 tab/tab 归属');

  // 移除标签：还原 L2 并停止采集该标签的新事件
  const stopScriptsBefore = env.scripts.filter((s) => s.func?.name === 'stopPageL2').length;
  await cap.removeTab(8);
  assert.equal(cap.status().tabs, 1);
  assert.equal(env.scripts.filter((s) => s.func?.name === 'stopPageL2').length, stopScriptsBefore + 1);
  env.emit('onBeforeRequest', { requestId: 'm3', tabId: 8, url: 'https://other.test/api/after-remove', method: 'GET', type: 'fetch', timeStamp: 2000 });
  await cap._flush();
  assert.ok(!cap.snapshot().envelope.catalog.request.some((r) => r.url.includes('after-remove')));
  await cap.stop();
});

test('空标签页开始：非 http(s) 标签页跳过页面快照与 L2，导航加载完成后再采集（ADR-0032）', async () => {
  const env = makeEnv();
  const cap = env.make();
  await cap.start(session({
    origin: null,
    url: 'chrome://newtab',
    tabs: [{ tabId: 7, origin: null, url: 'chrome://newtab' }],
  }));
  assert.equal(env.pageSnapshotCalls, 0, '非 http(s) 标签页开始时不抓页面快照');
  assert.ok(!env.scripts.some((s) => s.func?.name === 'installPageL2'), '非 http(s) 标签页开始时不注入 L2');
  assert.equal(cap.status().pages, 0);

  // 导航到 http(s)：webRequest 照常捕获；加载完成后补抓页面并注入 L2
  env.emit('onBeforeRequest', { requestId: 'n1', tabId: 7, url: 'https://app.test/', method: 'GET', type: 'main_frame', timeStamp: 1200 });
  cap.updateTab(7, { url: 'https://app.test/', origin: 'https://app.test' });
  await cap.onTabComplete(session({ origin: 'https://app.test', url: 'https://app.test/', tabs: [{ tabId: 7, origin: 'https://app.test', url: 'https://app.test/' }] }), 7);
  assert.ok(env.scripts.some((s) => s.func?.name === 'installPageL2'), '进入 http(s) 后补注入 L2');
  assert.ok(cap.status().pages >= 1, '进入 http(s) 后有页面快照');
  await cap.stop();
});

test('业务请求计数：只计 xhr/fetch，静态资源与 WebSocket/EventSource 不计，未完成请求计入', async () => {
  const env = makeEnv();
  const cap = env.make();
  await cap.start(session());
  env.emit('onBeforeRequest', { requestId: 'c1', tabId: 7, url: 'https://app.test/api/a', method: 'GET', type: 'fetch', timeStamp: 1000 });
  env.emit('onCompleted', { requestId: 'c1', tabId: 7, url: 'https://app.test/api/a', method: 'GET', type: 'fetch', statusCode: 200, timeStamp: 1010 });
  env.emit('onBeforeRequest', { requestId: 'c2', tabId: 7, url: 'https://app.test/api/b', method: 'POST', type: 'xmlhttprequest', timeStamp: 1020 });
  env.emit('onBeforeRequest', { requestId: 'c3', tabId: 7, url: 'https://app.test/app.js', method: 'GET', type: 'script', timeStamp: 1030 });
  env.emit('onCompleted', { requestId: 'c3', tabId: 7, url: 'https://app.test/app.js', method: 'GET', type: 'script', statusCode: 200, timeStamp: 1040 });
  env.emit('onBeforeRequest', { requestId: 'c4', tabId: 7, url: 'wss://app.test/socket', method: 'GET', type: 'websocket', timeStamp: 1050 });
  assert.equal(cap.status().requests, 4);
  assert.equal(cap.status().businessRequests, 2, '已完成的 fetch + 进行中的 xhr；script 与 websocket 不计');
  await cap.stop();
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
  assert.ok(expiredCalls.includes('expired'));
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
