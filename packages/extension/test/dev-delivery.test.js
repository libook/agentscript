// 开发会话观测交付（P2.4，议题 #17 / #18 / #24 / ADR-0028）：
// 验证分类清单拉取、按类别/id 选读、有界 wait、用户「完成并交给 Agent」冻结快照、
// TTL/停止/清空/显式清除，以及事故错误码 DEV_SESSION_REQUIRED/DEV_SESSION_ENDED/WAIT_TIMEOUT。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FrozenSnapshotStore, DEV_FROZEN_KEY, FROZEN_TTL_MS, selectSnapshotDetails, buildCaptureView,
} from '../src/dev-delivery.js';
import { DevSessionManager, DEV_SESSION_KEY } from '../src/dev-session.js';

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSnapshot({ endedAt = null, requests = 1 } = {}) {
  return {
    envelope: {
      kind: 'observation',
      version: 1,
      meta: {
        browser: 'chrome',
        origin: 'https://app.test',
        startedAt: new Date(1_000_000).toISOString(),
        endedAt,
        layers: ['page', 'request'],
        coverage: ['page.renderedHtml', 'request.network'],
        gaps: ['request.cross-origin'],
      },
      catalog: {
        page: [{
          id: 'page:1', phase: 'initial', url: 'https://app.test/page', title: 'App', summary: 'rendered HTML', bytes: 20,
        }],
        request: requests > 0 ? [{
          id: 'req:1', seq: 1, method: 'POST', url: 'https://app.test/api/orders',
          urlTemplate: 'https://app.test/api/orders', sameOrigin: true, status: 201, durationMs: 12,
          resourceType: 'fetch', redirects: 0, authHints: [], coverage: { requestBody: 'shape', responseBody: 'shape' },
          hasRequestShape: true, hasResponseShape: true, shapeSource: 'page-world',
        }] : [],
        runtime: [],
      },
    },
    details: {
      page: [{
        id: 'page:1', phase: 'initial', url: 'https://app.test/page', title: 'App',
        readyState: 'complete', visibilityState: 'visible', html: '<html><body>ok</body></html>',
      }],
      request: requests > 0 ? [{
        id: 'req:1', seq: 1, method: 'POST', url: 'https://app.test/api/orders',
        urlTemplate: 'https://app.test/api/orders', sameOrigin: true, status: 201, durationMs: 12,
        resourceType: 'fetch', requestHeaders: { accept: '*/*' },
        requestBody: { contentType: 'application/json', shape: { type: 'object', fields: { orderId: { type: 'string', sample: 'o-1' } } } },
        responseBody: { contentType: 'application/json', shape: { type: 'object', fields: { ok: { type: 'boolean', sample: true } } } },
      }] : [],
      runtime: [],
    },
  };
}

function makeManagerEnv({ now = 1_000_000, ttlMs = FROZEN_TTL_MS } = {}) {
  const clock = { t: now };
  const data = {};
  const tabs = { 7: { id: 7, url: 'https://app.test/page' } };
  const logs = [];
  const api = {
    tabs: {
      async get(id) {
        if (!tabs[id]) throw new Error('No tab');
        return tabs[id];
      },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {} },
    alarms: { async create() {}, async clear() {} },
    scripting: { async executeScript() { return [{ frameId: 0, result: true }]; } },
    permissions: { async contains() { return false; } },
  };
  const area = {
    async get(key) { return key in data ? { [key]: JSON.parse(JSON.stringify(data[key])) } : {}; },
    async set(obj) { for (const [k, v] of Object.entries(obj)) data[k] = JSON.parse(JSON.stringify(v)); },
    async remove(key) { delete data[key]; },
  };
  const capture = {
    rev: 0,
    revision() { return this.rev; },
    requests: 1,
    started: [],
    stopped: [],
    snapshots: [],
    async start(session, opts) { this.started.push([session.id, opts]); },
    async resume() {},
    async stop(reason) { this.stopped.push(reason); },
    async onTabComplete() {},
    status() { return { active: true, requests: this.requests, pages: 2, gaps: [], l2Status: 'active' }; },
    snapshot(opts = {}) {
      this.snapshots.push(opts);
      return makeSnapshot({ endedAt: opts.endedAt ?? null, requests: this.requests });
    },
  };
  const make = (opts = {}) => new DevSessionManager({
    api,
    area,
    now: () => clock.t,
    logger: (m) => logs.push(m),
    labels: () => ({ badgeTitle: () => 'AgentScript' }),
    capture,
    frozen: new FrozenSnapshotStore({ area, now: () => clock.t, logger: (m) => logs.push(m), ttlMs }),
    ...opts,
  });
  return { api, area, data, clock, tabs, logs, capture, make };
}

test('FrozenSnapshotStore：put/load/TTL 过期清除、写失败保留内存、选读与 buildCaptureView', async () => {
  const data = {};
  const clock = { t: 1_000_000 };
  let failWrites = false;
  const area = {
    async get(key) { return key in data ? { [key]: data[key] } : {}; },
    async set(obj) {
      if (failWrites) throw new Error('quota exceeded');
      Object.assign(data, obj);
    },
    async remove(key) { delete data[key]; },
  };
  const store = new FrozenSnapshotStore({ area, now: () => clock.t, ttlMs: 1000 });
  assert.deepEqual(await store.load(), { snapshot: null, expired: false });

  const snap = makeSnapshot({ endedAt: new Date(1_000_000).toISOString() });
  const rec = await store.put({ sessionId: 's1', snapshot: snap, endedAt: snap.envelope.meta.endedAt });
  assert.match(rec.snapshotId, /^cap-/);
  assert.ok(data[DEV_FROZEN_KEY], '冻结快照存独立键');
  assert.equal(store.publicState(rec).requests, 1);
  assert.equal(store.publicState(rec).pages, 1);
  assert.equal(store.publicState(rec).origin, 'https://app.test');

  const loaded = await store.load();
  assert.equal(loaded.snapshot.snapshotId, rec.snapshotId);
  assert.equal(loaded.snapshot.envelope.meta.endedAt, new Date(1_000_000).toISOString());

  // 修改原对象不影响冻结副本（只读快照）
  const mutated = JSON.parse(JSON.stringify(snap));
  mutated.details.page[0].html = 'MUTATED';
  assert.equal((await store.load()).snapshot.details.page[0].html, '<html><body>ok</body></html>');

  // 写失败时保留内存仍可读
  failWrites = true;
  const store2 = new FrozenSnapshotStore({ area, now: () => clock.t, ttlMs: 1000 });
  const rec2 = await store2.put({ sessionId: 's2', snapshot: makeSnapshot(), endedAt: null });
  assert.equal((await store2.load()).snapshot.snapshotId, rec2.snapshotId);
  failWrites = false;

  // TTL 到期即清并报告 expired
  clock.t += 1001;
  const expired = await store.load();
  assert.equal(expired.snapshot, null);
  assert.equal(expired.expired, true);
  assert.equal(data[DEV_FROZEN_KEY], undefined);

  // 选读：按 section / ids / missing / 未知 section
  const details = snap.details;
  const bySection = selectSnapshotDetails(details, { section: 'page' });
  assert.deepEqual(Object.keys(bySection.details), ['page', 'request', 'runtime']);
  assert.equal(bySection.details.page.length, 1);
  assert.equal(bySection.details.request.length, 0);
  const byId = selectSnapshotDetails(details, { ids: ['req:1', 'page:404'] });
  assert.deepEqual(byId.details.request.map((r) => r.id), ['req:1']);
  assert.deepEqual(byId.missing, ['page:404']);
  const scoped = selectSnapshotDetails(details, { section: 'request', ids: ['page:1', 'req:1'] });
  assert.deepEqual(scoped.details.request.map((r) => r.id), ['req:1']);
  assert.deepEqual(scoped.missing, ['page:1'], '指定 section 时只在类别内查 id');

  const bare = buildCaptureView({ state: 'active', sessionId: 's1', envelope: snap.envelope, details });
  assert.ok(!('details' in bare) && !('missing' in bare), '默认只给清单');
  const selected = buildCaptureView({ state: 'frozen', snapshotId: 'cap-1', envelope: snap.envelope, details, section: 'page' });
  assert.equal(selected.details.page[0].html, '<html><body>ok</body></html>');
  const bad = buildCaptureView({ state: 'active', envelope: snap.envelope, section: 'cookies' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'INVALID_PARAMS');
});

test('活跃会话拉取：默认只给 meta+catalog、按 section/id 选读，无会话返回 DEV_SESSION_REQUIRED', async () => {
  const env = makeManagerEnv();
  const mgr = env.make();
  const none = await mgr.showCapture();
  assert.equal(none.ok, false);
  assert.equal(none.error.code, 'DEV_SESSION_REQUIRED');

  const started = await mgr.start({ tabId: 7 });
  assert.equal(started.ok, true);
  const rev = env.capture.rev = 3;
  const list = await mgr.showCapture();
  assert.equal(list.ok, true);
  assert.equal(list.state, 'active');
  assert.equal(list.sessionId, started.session.id);
  assert.equal(list.envelope.kind, 'observation');
  assert.equal(list.envelope.catalog.page.length, 1);
  assert.equal(list.envelope.catalog.request.length, 1);
  assert.ok(!('details' in list), '只读清单不含详情');
  assert.ok(!('snapshotId' in list));
  assert.equal(list.revision, rev);
  assert.equal(list.observedAt, new Date(env.clock.t).toISOString());
  assert.equal(list.expiresAt, new Date(started.session.expiresAt).toISOString());
  assert.equal(list.envelope.meta.endedAt, null);

  const page = await mgr.showCapture({ section: 'page' });
  assert.equal(page.details.page[0].html, '<html><body>ok</body></html>');
  assert.equal(page.details.request.length, 0);
  assert.deepEqual(page.missing, []);
  const req = await mgr.showCapture({ section: 'request', ids: ['req:1', 'req:9'] });
  assert.deepEqual(req.details.request.map((r) => r.id), ['req:1']);
  assert.deepEqual(req.missing, ['req:9']);
  const anyId = await mgr.showCapture({ ids: ['page:1', 'req:1'] });
  assert.equal(anyId.details.page.length, 1);
  assert.equal(anyId.details.request.length, 1);
  const bad = await mgr.showCapture({ section: 'cookies' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'INVALID_PARAMS');
});

test('完成并交给 Agent：冻结快照独立存储、结束会话与采集、冻结后内容不变', async () => {
  const env = makeManagerEnv();
  const mgr = env.make();
  await mgr.start({ tabId: 7 });
  const frozenRes = await mgr.freeze();
  assert.equal(frozenRes.ok, true);
  assert.match(frozenRes.frozen.snapshotId, /^cap-/);
  assert.equal(frozenRes.frozen.requests, 1);
  assert.equal(frozenRes.frozen.pages, 1);
  assert.equal(frozenRes.frozen.origin, 'https://app.test');
  assert.ok(env.capture.stopped.includes('frozen'), '冻结后应停止采集（还原包装并清缓冲）');
  assert.equal(env.data[DEV_SESSION_KEY], undefined, '会话记录清除');
  assert.ok(env.data[DEV_FROZEN_KEY], '冻结快照存独立键，不与会话缓冲复用');
  assert.deepEqual(env.capture.snapshots.at(-1), { endedAt: new Date(env.clock.t).toISOString() });

  const status = await mgr.status();
  assert.equal(status.session, null);
  assert.equal(status.frozen.snapshotId, frozenRes.frozen.snapshotId);
  assert.equal(status.frozen.remainingMs, FROZEN_TTL_MS);

  const list = await mgr.showCapture();
  assert.equal(list.ok, true);
  assert.equal(list.state, 'frozen');
  assert.equal(list.snapshotId, frozenRes.frozen.snapshotId);
  assert.equal(list.sessionId, status.frozen.sessionId);
  assert.equal(list.envelope.meta.endedAt, new Date(env.clock.t).toISOString());
  assert.ok(!('details' in list));
  const page = await mgr.showCapture({ section: 'page' });
  assert.equal(page.details.page[0].html, '<html><body>ok</body></html>');

  // 冻结后采集器再有活动也不改变已冻结快照
  env.capture.requests = 9;
  env.capture.rev += 5;
  const again = await mgr.showCapture({ section: 'request' });
  assert.equal(again.envelope.catalog.request.length, 1);
  assert.equal(again.details.request.length, 1);

  // 冻结无活跃会话 → DEV_SESSION_REQUIRED
  const againFreeze = await mgr.freeze();
  assert.equal(againFreeze.ok, false);
  assert.equal(againFreeze.error.code, 'DEV_SESSION_REQUIRED');

  // 开启新会话会清掉旧的冻结快照
  await mgr.start({ tabId: 7 });
  assert.equal(env.data[DEV_FROZEN_KEY], undefined);
  assert.equal((await mgr.status()).frozen, null);
});

test('有界 wait：无会话 REQUIRED、超时 WAIT_TIMEOUT、新观测、冻结、停止与到期', async () => {
  const env = makeManagerEnv();
  const mgr = env.make();
  const none = await mgr.waitForCapture({ timeoutMs: 30 });
  assert.equal(none.ok, false);
  assert.equal(none.error.code, 'DEV_SESSION_REQUIRED');

  await mgr.start({ tabId: 7 });
  const t0 = Date.now();
  const timedOut = await mgr.waitForCapture({ timeoutMs: 40 });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error.code, 'WAIT_TIMEOUT');
  assert.ok(Date.now() - t0 < 1000, '有界等待应快速结束');

  // 新观测到达
  const w1 = mgr.waitForCapture({ timeoutMs: 400 });
  setTimeout(() => { env.capture.rev += 1; }, 20);
  const observed = await w1;
  assert.equal(observed.ok, true);
  assert.equal(observed.state, 'active');
  assert.equal(observed.reason, 'observations');
  assert.ok(observed.waitedMs >= 0);
  assert.ok(observed.envelope.catalog.request.length >= 1);
  assert.ok(!('details' in observed));

  // 等待过程中用户「完成并交给 Agent」
  const w2 = mgr.waitForCapture({ timeoutMs: 500 });
  setTimeout(() => { mgr.freeze().catch(() => {}); }, 20);
  const frozen = await w2;
  assert.equal(frozen.ok, true);
  assert.equal(frozen.state, 'frozen');
  assert.equal(frozen.reason, 'frozen');
  assert.match(frozen.snapshotId, /^cap-/);
  assert.ok(frozen.envelope.meta.endedAt);

  // 等待过程中用户停止
  const env2 = makeManagerEnv();
  const mgr2 = env2.make();
  await mgr2.start({ tabId: 7 });
  const w3 = mgr2.waitForCapture({ timeoutMs: 500 });
  setTimeout(() => { mgr2.stop('user_stopped').catch(() => {}); }, 20);
  const stopped = await w3;
  assert.equal(stopped.ok, false);
  assert.equal(stopped.error.code, 'DEV_SESSION_ENDED');

  // 等待过程中会话到期
  const env3 = makeManagerEnv();
  const mgr3 = env3.make();
  await mgr3.start({ tabId: 7 });
  const w4 = mgr3.waitForCapture({ timeoutMs: 500 });
  setTimeout(() => { env3.clock.t += 16 * 60_000; }, 20);
  const expired = await w4;
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, 'DEV_SESSION_ENDED');
  assert.equal((await mgr3.status()).session, null);
  assert.ok(env3.capture.stopped.includes('expired'));
});

test('冻结快照 TTL 到期与清除：用户停止/清空、Agent clear、过期后均不可读并返回 DEV_SESSION_ENDED', async () => {
  // TTL 到期
  const env = makeManagerEnv({ ttlMs: 5000 });
  const mgr = env.make();
  await mgr.start({ tabId: 7 });
  const f = await mgr.freeze();
  assert.equal(f.ok, true);
  env.clock.t += 5001;
  const expiredRead = await mgr.showCapture();
  assert.equal(expiredRead.ok, false);
  assert.equal(expiredRead.error.code, 'DEV_SESSION_ENDED');
  assert.equal(env.data[DEV_FROZEN_KEY], undefined, '过期即清');
  assert.equal((await mgr.status()).frozen, null);

  // Agent 读完显式清除
  const env2 = makeManagerEnv();
  const mgr2 = env2.make();
  await mgr2.start({ tabId: 7 });
  const activeClear = await mgr2.clearCapture();
  assert.equal(activeClear.ok, true);
  assert.equal(activeClear.cleared, false, 'clear 不会停止活跃会话');
  assert.ok((await mgr2.showCapture()).ok);
  await mgr2.freeze();
  const cleared = await mgr2.clearCapture();
  assert.equal(cleared.cleared, true);
  const afterClear = await mgr2.showCapture();
  assert.equal(afterClear.ok, false);
  assert.equal(afterClear.error.code, 'DEV_SESSION_ENDED');
  assert.equal((await mgr2.clearCapture()).cleared, false);

  // 用户停止/清空清除冻结快照
  for (const reason of ['user_stopped', 'cleared']) {
    const e = makeManagerEnv();
    const m = e.make();
    await m.start({ tabId: 7 });
    await m.freeze();
    assert.ok(e.data[DEV_FROZEN_KEY]);
    await m.stop(reason);
    assert.equal(e.data[DEV_FROZEN_KEY], undefined, `${reason} 应清除冻结快照`);
    const r = await m.showCapture();
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'DEV_SESSION_ENDED');
  }
  // 从未开启（含状态刷新）仍报 DEV_SESSION_REQUIRED
  const fresh = makeManagerEnv().make();
  assert.equal((await fresh.showCapture()).error.code, 'DEV_SESSION_REQUIRED');
});

test('后台 query_capture 入口：show/wait/clear 路由与参数校验', async () => {
  const env = makeManagerEnv();
  const mgr = env.make();
  const noSession = await mgr.handleCaptureQuery({ action: 'show' });
  assert.equal(noSession.error.code, 'DEV_SESSION_REQUIRED');
  await mgr.start({ tabId: 7 });
  const shown = await mgr.handleCaptureQuery({ action: 'show', section: 'page', ids: ['page:1'] });
  assert.equal(shown.ok, true);
  assert.equal(shown.details.page[0].id, 'page:1');
  const badSection = await mgr.handleCaptureQuery({ action: 'show', section: 'bogus' });
  assert.equal(badSection.ok, false);
  assert.equal(badSection.error.code, 'INVALID_PARAMS');
  const badAction = await mgr.handleCaptureQuery({ action: 'freeze' });
  assert.equal(badAction.ok, false);
  assert.equal(badAction.error.code, 'INVALID_PARAMS');
  const waited = await mgr.handleCaptureQuery({ action: 'wait', waitMs: 25 });
  assert.equal(waited.ok, false);
  assert.equal(waited.error.code, 'WAIT_TIMEOUT');
  const cleared = await mgr.handleCaptureQuery({ action: 'clear' });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cleared, false);
});

test('background / channel 接线：query_capture 与 dev_session_freeze；弹窗与选项页入口', () => {
  const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const bg = fs.readFileSync(path.join(src, 'background.js'), 'utf8');
  const ch = fs.readFileSync(path.join(src, 'channel.js'), 'utf8');
  const html = fs.readFileSync(path.join(src, 'popup.html'), 'utf8');
  const pjs = fs.readFileSync(path.join(src, 'popup.js'), 'utf8');
  const ohtml = fs.readFileSync(path.join(src, 'options.html'), 'utf8');
  const ojs = fs.readFileSync(path.join(src, 'options.js'), 'utf8');
  assert.match(bg, /channel\.onQueryCapture = \(req\) => devSession\.handleCaptureQuery\(req\)/);
  assert.match(bg, /case 'dev_session_freeze':[\s\S]*?devSession\.freeze\(\)/);
  assert.match(bg, /case 'dev_status':[\s\S]*?devSession\.status\(\)/);
  assert.match(ch, /case 'query_capture':[\s\S]*?type: 'capture_result', requestId: msg\.requestId/);
  assert.match(ch, /onQueryCapture = null/);
  const capSlice = ch.slice(ch.indexOf("case 'query_capture'"), ch.indexOf("case 'offer_install'"));
  assert.ok(!/this\.storage/.test(capSlice), '查询不读写存储');
  assert.ok(!/outbox\[/.test(capSlice), '查询不写 outbox');
  assert.match(html, /id="popupDone"[^>]*data-i18n="popup_done"/);
  assert.match(html, /id="popupFrozenClear"[^>]*data-i18n="popup_frozen_clear"/);
  assert.match(pjs, /t\('popup_frozen_state'/);
  assert.match(pjs, /type: 'dev_session_freeze'/);
  assert.match(pjs, /\$\('popupDone'\)\.addEventListener\('click', finishSession\)/);
  assert.match(pjs, /\$\('popupFrozenClear'\)\.addEventListener\('click', clearFrozen\)/);
  assert.match(pjs, /frozen: res\.frozen \?\? null/);
  assert.match(ohtml, /id="devDone"[^>]*data-i18n="dev_done"/);
  assert.match(ohtml, /id="devFrozenClear"[^>]*data-i18n="dev_frozen_clear"/);
  assert.match(ojs, /frozen: res\.frozen \?\? null/);
  assert.match(ojs, /type: 'dev_session_freeze'/);
  assert.match(ojs, /dev_panel_frozen/);
});
