// 开发会话观测交付（ADR-0030）：
// 冻结快照队列（无 TTL、无上限、只全部清除）、选读裁剪、请求过滤与条数截断、
// 有界 wait 与 after 语义、ELIGIBLE 错误码 DEV_SESSION_REQUIRED/DEV_SESSION_ENDED/WAIT_TIMEOUT。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FrozenSnapshotStore, DEV_FROZEN_KEY, DEV_FROZEN_VERSION,
  selectSnapshotDetails, matchRequestCatalogItem, buildCaptureView,
} from '../src/dev-delivery.js';
import { DevSessionManager, DEV_SESSION_KEY } from '../src/dev-session.js';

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
        gaps: [],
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

function makeRichSnapshot({ endedAt = null } = {}) {
  const reqCatalog = [
    {
      id: 'req:1', seq: 1, method: 'POST', url: 'https://app.test/api/orders', urlTemplate: 'https://app.test/api/orders',
      sameOrigin: true, status: 201, durationMs: 12, resourceType: 'xhr', redirects: 0, authHints: [],
      coverage: { requestBody: 'text', responseBody: 'text' }, hasRequestShape: true, hasResponseShape: true, shapeSource: 'mixed',
    },
    {
      id: 'req:2', seq: 2, method: 'GET', url: 'https://cdn.other.test/lib.js', urlTemplate: 'https://cdn.other.test/lib.js',
      sameOrigin: false, status: 200, durationMs: 5, resourceType: 'script', redirects: 0, authHints: [],
      coverage: { requestBody: 'none', responseBody: 'none' }, hasRequestShape: false, hasResponseShape: false, shapeSource: 'network',
    },
    {
      id: 'req:3', seq: 3, method: 'GET', url: 'https://app.test/api/users', urlTemplate: 'https://app.test/api/users',
      sameOrigin: true, status: 200, durationMs: 8, resourceType: 'fetch', redirects: 0, authHints: [],
      coverage: { requestBody: 'none', responseBody: 'text' }, hasRequestShape: false, hasResponseShape: true, shapeSource: 'mixed',
    },
  ];
  const reqDetails = reqCatalog.map((r) => ({
    ...r, requestBody: null, responseBody: { contentType: 'text/plain', kind: 'text', text: `body-of-${r.id}` },
  }));
  return {
    envelope: {
      kind: 'observation', version: 1,
      meta: {
        browser: 'chrome', origin: 'https://app.test', origins: ['https://app.test', 'https://cdn.other.test'],
        startedAt: new Date(1_000_000).toISOString(), endedAt, tabs: [{ tabId: 7, url: 'https://app.test/page' }],
      },
      catalog: {
        page: [{ id: 'page:1', phase: 'initial', url: 'https://app.test/page', title: 'App' }],
        request: reqCatalog,
        runtime: [],
      },
    },
    details: {
      page: [{ id: 'page:1', phase: 'initial', url: 'https://app.test/page', html: '<html><body>ok</body></html>' }],
      request: reqDetails,
      runtime: [],
    },
  };
}

function makeManagerEnv({ now = 1_000_000, tabs = null, localData = null } = {}) {
  const clock = { t: now };
  const data = {};
  const local = localData ?? {};
  const tabsMap = tabs ?? { 7: { id: 7, url: 'https://app.test/page' } };
  const logs = [];
  const api = {
    tabs: {
      async get(id) {
        if (!tabsMap[id]) throw new Error('No tab');
        return tabsMap[id];
      },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {}, async setTitle() {} },
    alarms: { async create() {}, async clear() {} },
    scripting: { async executeScript() { return [{ frameId: 0, result: true }]; } },
    permissions: { async contains() { return false; } },
    storage: {
      local: {
        async get(key) {
          if (Array.isArray(key)) {
            const out = {};
            for (const k of key) if (k in local) out[k] = local[k];
            return out;
          }
          return key in local ? { [key]: local[key] } : {};
        },
      },
    },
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
    refreshFinalCalls: 0,
    removedTabs: [],
    addedTabs: [],
    async start(session, opts) { this.started.push([session.id, opts]); },
    async resume() {},
    async stop(reason) { this.stopped.push(reason); },
    async refreshFinal() { this.refreshFinalCalls += 1; },
    async onTabComplete() {},
    async addTab(tabId, info) { this.addedTabs.push([tabId, info]); },
    async removeTab(tabId) { this.removedTabs.push(tabId); },
    async updateTab() {},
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
    labels: () => ({ badgeTitle: () => 'AgentScript', bannerOrigin: '{origin}', bannerRemove: 'Remove tab' }),
    capture,
    frozen: new FrozenSnapshotStore({ area, now: () => clock.t, logger: (m) => logs.push(m) }),
    ...opts,
  });
  return { api, area, data, local, clock, tabs: tabsMap, logs, capture, make };
}

test('FrozenSnapshotStore：队列无 TTL、只全部清除、写失败保留内存、v1 单槽迁移', async () => {
  const data = {};
  const clock = { t: 1_000_000 };
  let failWrites = false;
  const area = {
    async get(key) { return key in data ? { [key]: JSON.parse(JSON.stringify(data[key])) } : {}; },
    async set(obj) {
      if (failWrites) throw new Error('quota exceeded');
      for (const [k, v] of Object.entries(obj)) data[k] = JSON.parse(JSON.stringify(v));
    },
    async remove(key) { delete data[key]; },
  };
  const store = new FrozenSnapshotStore({ area, now: () => clock.t });
  assert.deepEqual(await store.load(), { snapshots: [], migrated: false });
  assert.equal((await store.status()).frozen.length, 0);
  assert.equal((await store.status()).storageFailed, false);

  const snap = makeSnapshot({ endedAt: new Date(1_000_000).toISOString() });
  const rec = await store.put({ sessionId: 's1', snapshot: snap, endedAt: snap.envelope.meta.endedAt });
  assert.match(rec.snapshotId, /^cap-/);
  assert.ok(data[DEV_FROZEN_KEY], '冻结快照存独立键 devFrozen');
  assert.equal(data[DEV_FROZEN_KEY].version, DEV_FROZEN_VERSION);
  assert.equal(data[DEV_FROZEN_KEY].snapshots.length, 1);
  assert.equal(store.publicState(rec).requests, 1);
  assert.equal(store.publicState(rec).pages, 1);
  assert.equal(store.publicState(rec).origin, 'https://app.test');
  assert.deepEqual(store.publicState(rec).origins, ['https://app.test']);

  // 修改原对象不影响冻结副本（只读快照）
  const mutated = JSON.parse(JSON.stringify(snap));
  mutated.details.page[0].html = 'MUTATED';
  await store.load();
  assert.equal((await store.find(rec.snapshotId)).details.page[0].html, '<html><body>ok</body></html>');

  // 追加第二条：无 TTL、无应用层上限；读回保持先后顺序
  clock.t += 24 * 60 * 60 * 1000; // 一天后仍然有效（没有 TTL）
  const rec2 = await store.put({ sessionId: 's2', snapshot: makeSnapshot({ endedAt: null }), endedAt: null });
  assert.notEqual(rec2.snapshotId, rec.snapshotId);
  let loaded = await store.load();
  assert.equal(loaded.snapshots.length, 2, '队列跨会话/长时间保留，无 TTL');
  assert.deepEqual(loaded.snapshots.map((r) => r.snapshotId), [rec.snapshotId, rec2.snapshotId]);
  const st = await store.status();
  assert.equal(st.count, 2);
  assert.deepEqual(st.frozen.map((f) => f.snapshotId), [rec.snapshotId, rec2.snapshotId]);
  assert.equal(st.storageFailed, false);
  assert.ok(await store.find(rec2.snapshotId));
  assert.equal(await store.find('cap-missing'), null);

  // 写失败：保留内存副本并显式标记 storageFailed，仍可读取
  failWrites = true;
  const store2 = new FrozenSnapshotStore({ area, now: () => clock.t });
  const rec3 = await store2.put({ sessionId: 's3', snapshot: makeSnapshot(), endedAt: null });
  assert.ok(rec3);
  assert.equal((await store2.status()).storageFailed, true);
  const mem = (await store2.load()).snapshots;
  assert.ok(mem.some((r) => r.snapshotId === rec3.snapshotId), '写失败时内存副本仍可读');
  failWrites = false;

  // 全部清除（不提供单条删除）：返回清除条数
  const cleared = await store.clear();
  assert.deepEqual(cleared, { cleared: true, count: 2 });
  assert.equal(data[DEV_FROZEN_KEY], undefined);
  assert.deepEqual(await store.clear(), { cleared: false, count: 0 });
  assert.equal((await store.status()).count, 0);

  // 旧版单槽记录（v1）迁移为队列一条并写回 v2
  const v1Snap = makeSnapshot();
  data[DEV_FROZEN_KEY] = {
    snapshotId: 'cap-legacy', sessionId: 's-old', createdAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:00.000Z', envelope: v1Snap.envelope, details: v1Snap.details,
  };
  const store3 = new FrozenSnapshotStore({ area, now: () => clock.t });
  const mig = await store3.load();
  assert.equal(mig.migrated, true);
  assert.equal(mig.snapshots.length, 1);
  assert.equal(mig.snapshots[0].snapshotId, 'cap-legacy');
  assert.equal(data[DEV_FROZEN_KEY].version, DEV_FROZEN_VERSION);
  assert.equal(data[DEV_FROZEN_KEY].snapshots[0].snapshotId, 'cap-legacy');

  // 损坏记录被丢弃
  data[DEV_FROZEN_KEY] = { version: DEV_FROZEN_VERSION, snapshots: [{ bogus: true }, rec] };
  const store4 = new FrozenSnapshotStore({ area, now: () => clock.t });
  const fixed = await store4.load();
  assert.equal(fixed.snapshots.length, 1);
  assert.equal(fixed.snapshots[0].snapshotId, rec.snapshotId);
});

test('selectSnapshotDetails 与 buildCaptureView：选读裁剪 catalog、请求过滤与 limit、未知 section 报错', () => {
  const snap = makeRichSnapshot();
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
  assert.equal(bare.envelope.catalog.request.length, 3, '默认不过滤请求清单');
  assert.equal(bare.envelope.catalog.page.length, 1);

  // 选读 section：只保留该类别目录，不再回显完整 catalog
  const selected = buildCaptureView({ state: 'frozen', snapshotId: 'cap-1', envelope: snap.envelope, details, section: 'page' });
  assert.equal(selected.details.page[0].html, '<html><body>ok</body></html>');
  assert.equal(selected.envelope.catalog.page.length, 1);
  assert.deepEqual(selected.envelope.catalog.request, [], '选读 page 时不回显 request 目录');
  assert.deepEqual(selected.envelope.catalog.runtime, []);

  // 选读 id：目录只留命中条目
  const byIds = buildCaptureView({ state: 'frozen', envelope: snap.envelope, details, ids: ['req:1', 'req:2', 'page:404'] });
  assert.deepEqual(byIds.envelope.catalog.request.map((r) => r.id), ['req:1', 'req:2']);
  assert.deepEqual(byIds.envelope.catalog.page, [], '未命中的 page 目录被裁剪');
  assert.deepEqual(byIds.details.request.map((r) => r.id), ['req:1', 'req:2']);
  assert.deepEqual(byIds.details.page, []);
  assert.deepEqual(byIds.missing, ['page:404']);

  // 请求过滤：type（resourceType 大小写不敏感）/ sameOrigin / filter（url/模板/方法）
  const xhr = buildCaptureView({ state: 'active', envelope: snap.envelope, details, type: 'XHR' });
  assert.deepEqual(xhr.envelope.catalog.request.map((r) => r.id), ['req:1']);
  assert.ok(!('details' in xhr), '未选读时不附 details');
  const same = buildCaptureView({ state: 'active', envelope: snap.envelope, details, section: 'request', sameOrigin: true });
  assert.deepEqual(same.envelope.catalog.request.map((r) => r.id), ['req:1', 'req:3']);
  assert.deepEqual(same.details.request.map((r) => r.id), ['req:1', 'req:3'], '详情与目录同步过滤');
  const kw = buildCaptureView({ state: 'active', envelope: snap.envelope, details, section: 'request', filter: 'users' });
  assert.deepEqual(kw.envelope.catalog.request.map((r) => r.id), ['req:3']);
  assert.deepEqual(kw.details.request.map((r) => r.id), ['req:3']);
  const method = buildCaptureView({ state: 'active', envelope: snap.envelope, filter: 'post' });
  assert.deepEqual(method.envelope.catalog.request.map((r) => r.id), ['req:1']);

  // limit：截断请求目录并同步裁剪详情
  const limited = buildCaptureView({ state: 'active', envelope: snap.envelope, details, section: 'request', limit: 2 });
  assert.deepEqual(limited.envelope.catalog.request.map((r) => r.id), ['req:1', 'req:2']);
  assert.deepEqual(limited.details.request.map((r) => r.id), ['req:1', 'req:2']);
  const limitedBare = buildCaptureView({ state: 'active', envelope: snap.envelope, limit: '1' });
  assert.equal(limitedBare.envelope.catalog.request.length, 1);

  assert.equal(matchRequestCatalogItem({ resourceType: 'Fetch', sameOrigin: true, url: 'https://a.test/x', method: 'GET' }, { type: 'fetch', sameOrigin: true, filter: 'a.test' }), true);
  assert.equal(matchRequestCatalogItem(null, {}), false);

  const bad = buildCaptureView({ state: 'active', envelope: snap.envelope, section: 'cookies' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'INVALID_PARAMS');
  for (const limit of [0, -1, '0', 'abc', 1.5]) {
    const r = buildCaptureView({ state: 'active', envelope: snap.envelope, limit });
    assert.equal(r.ok, false, `limit=${limit} 应报错`);
    assert.equal(r.error.code, 'INVALID_PARAMS');
  }
});

test('活跃会话拉取：默认只给 meta+catalog、按 section/id 选读、过滤与 limit，无会话返回 DEV_SESSION_REQUIRED', async () => {
  const env = makeManagerEnv();
  const mgr = env.make();
  const none = await mgr.showCapture();
  assert.equal(none.ok, false);
  assert.equal(none.error.code, 'DEV_SESSION_REQUIRED');

  const started = await mgr.start({ tabId: 7 });
  assert.equal(started.ok, true);
  env.capture.rev = 3;
  env.capture.snapshot = () => makeRichSnapshot();
  const list = await mgr.showCapture();
  assert.equal(list.ok, true);
  assert.equal(list.state, 'active');
  assert.equal(list.sessionId, started.session.id);
  assert.equal(list.envelope.kind, 'observation');
  assert.equal(list.envelope.catalog.page.length, 1);
  assert.equal(list.envelope.catalog.request.length, 3);
  assert.ok(!('details' in list), '只读清单不含详情');
  assert.ok(!('snapshotId' in list));
  assert.equal(list.revision, 3);
  assert.equal(list.observedAt, new Date(env.clock.t).toISOString());
  assert.equal(list.createdAt, new Date(started.session.startedAt).toISOString());
  assert.equal(list.envelope.meta.endedAt, null);

  const page = await mgr.showCapture({ section: 'page' });
  assert.equal(page.details.page[0].html, '<html><body>ok</body></html>');
  assert.equal(page.details.request.length, 0);
  assert.deepEqual(page.envelope.catalog.request, [], '选读 page 时不回显 request 目录');
  assert.deepEqual(page.missing, []);
  const req = await mgr.showCapture({ section: 'request', ids: ['req:1', 'req:9'] });
  assert.deepEqual(req.details.request.map((r) => r.id), ['req:1']);
  assert.deepEqual(req.missing, ['req:9']);
  const anyId = await mgr.showCapture({ ids: ['page:1', 'req:2'] });
  assert.equal(anyId.details.page.length, 1);
  assert.deepEqual(anyId.details.request.map((r) => r.id), ['req:2']);
  assert.deepEqual(anyId.envelope.catalog.request.map((r) => r.id), ['req:2'], '目录随选读裁剪');

  const xhr = await mgr.showCapture({ type: 'xhr' });
  assert.deepEqual(xhr.envelope.catalog.request.map((r) => r.id), ['req:1']);
  const same = await mgr.showCapture({ sameOrigin: true });
  assert.deepEqual(same.envelope.catalog.request.map((r) => r.id), ['req:1', 'req:3']);
  const kw = await mgr.showCapture({ filter: 'orders' });
  assert.deepEqual(kw.envelope.catalog.request.map((r) => r.id), ['req:1']);
  const lim = await mgr.showCapture({ section: 'request', limit: 1 });
  assert.equal(lim.envelope.catalog.request.length, 1);
  assert.equal(lim.details.request.length, 1);

  const bad = await mgr.showCapture({ section: 'cookies' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'INVALID_PARAMS');
  const badLimit = await mgr.showCapture({ limit: 0 });
  assert.equal(badLimit.ok, false);
  assert.equal(badLimit.error.code, 'INVALID_PARAMS');
});

test('完成并交给 Agent：冻结追加进队列、补抓 final、冻结后内容不变、跨会话保留、可指定快照读取', async () => {
  const env = makeManagerEnv();
  const mgr = env.make();
  await mgr.start({ tabId: 7 });
  const frozenRes = await mgr.freeze();
  assert.equal(frozenRes.ok, true);
  assert.equal(env.capture.refreshFinalCalls, 1, '冻结前应实时补抓 final 页面');
  assert.match(frozenRes.frozen.snapshotId, /^cap-/);
  assert.equal(frozenRes.frozen.requests, 1);
  assert.equal(frozenRes.frozen.pages, 1);
  assert.equal(frozenRes.frozen.origin, 'https://app.test');
  assert.equal(frozenRes.count, 1);
  assert.equal(frozenRes.storageFailed, false);
  assert.ok(env.capture.stopped.includes('frozen'), '冻结后应停止采集（还原包装并清缓冲）');
  assert.equal(env.data[DEV_SESSION_KEY], undefined, '会话记录清除');
  assert.ok(env.data[DEV_FROZEN_KEY], '冻结快照存独立键，不与会话缓冲复用');
  assert.deepEqual(env.capture.snapshots.at(-1), { endedAt: new Date(env.clock.t).toISOString() });

  const status = await mgr.status();
  assert.equal(status.session, null);
  assert.ok(Array.isArray(status.frozen), 'status.frozen 是队列数组');
  assert.equal(status.frozen.length, 1);
  assert.equal(status.frozen[0].snapshotId, frozenRes.frozen.snapshotId);

  const firstId = frozenRes.frozen.snapshotId;
  const list = await mgr.showCapture();
  assert.equal(list.ok, true);
  assert.equal(list.state, 'frozen');
  assert.equal(list.snapshotId, firstId);
  assert.equal(list.sessionId, status.frozen[0].sessionId);
  assert.equal(list.envelope.meta.endedAt, new Date(env.clock.t).toISOString());
  assert.ok(!('details' in list));
  const page = await mgr.showCapture({ section: 'page' });
  assert.equal(page.details.page[0].html, '<html><body>ok</body></html>');
  assert.deepEqual(page.envelope.catalog.request, [], '选读 page 时裁剪其它目录');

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

  // 再开新会话并再次冻结：队列追加而不是覆盖；开启新会话不清空旧快照
  await mgr.start({ tabId: 7 });
  assert.equal(env.data[DEV_FROZEN_KEY].snapshots.length, 1, '开新会话不清空冻结队列');
  env.capture.snapshot = function (opts = {}) {
    this.snapshots.push(opts);
    return makeRichSnapshot({ endedAt: opts.endedAt ?? null });
  };
  const second = await mgr.freeze();
  assert.equal(second.ok, true);
  const secondId = second.frozen.snapshotId;
  assert.notEqual(secondId, firstId);
  assert.equal(second.count, 2);
  assert.equal(second.frozen.requests, 3);
  assert.equal((await mgr.status()).frozen.length, 2);

  // 默认 show 返回最新一条；--snapshot 读取指定快照
  const latest = await mgr.showCapture();
  assert.equal(latest.snapshotId, secondId);
  assert.equal(latest.envelope.catalog.request.length, 3);
  const older = await mgr.showCapture({ snapshotId: firstId });
  assert.equal(older.ok, true);
  assert.equal(older.snapshotId, firstId);
  assert.equal(older.envelope.catalog.request.length, 1);
  assert.equal(older.details, undefined);
  const olderReq = await mgr.showCapture({ snapshotId: firstId, section: 'request' });
  assert.equal(olderReq.details.request.length, 1);

  const missing = await mgr.showCapture({ snapshotId: 'cap-nope' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'DEV_SESSION_ENDED');
  assert.match(missing.error.message, /frozen snapshot not found/);

  // 队列列表：默认只给元数据，--full 附完整信封
  const qlist = await mgr.listSnapshots();
  assert.equal(qlist.ok, true);
  assert.equal(qlist.active, null);
  assert.equal(qlist.count, 2);
  assert.deepEqual(qlist.snapshots.map((s) => s.snapshotId), [firstId, secondId]);
  assert.ok(!('items' in qlist));
  const qfull = await mgr.listSnapshots({ full: true });
  assert.equal(qfull.items.length, 2);
  assert.equal(qfull.items[0].snapshotId, firstId);
  assert.equal(qfull.items[0].envelope.kind, 'observation');
});

test('冻结快照队列的清除与保留：stop 不清队列、clear 只清队列不停止活跃会话、清除后 DEV_SESSION_ENDED', async () => {
  // stop 不清理已有冻结快照
  const env = makeManagerEnv();
  const mgr = env.make();
  await mgr.start({ tabId: 7 });
  await mgr.freeze();
  const frozenId = (await mgr.status()).frozen[0].snapshotId;
  await mgr.start({ tabId: 7 });
  await mgr.stop('user_stopped');
  assert.ok(env.data[DEV_FROZEN_KEY], '停止会话不清除冻结队列');
  assert.equal((await mgr.status()).frozen.length, 1);
  assert.equal((await mgr.showCapture()).snapshotId, frozenId);

  // Agent clear 在活跃会话期间只清队列，不停止会话
  const env2 = makeManagerEnv();
  const mgr2 = env2.make();
  await mgr2.start({ tabId: 7 });
  await mgr2.freeze();
  await mgr2.start({ tabId: 7 });
  assert.equal((await mgr2.status()).frozen.length, 1);
  const clearedActive = await mgr2.clearCapture();
  assert.equal(clearedActive.ok, true);
  assert.equal(clearedActive.cleared, true);
  assert.equal(clearedActive.count, 1);
  assert.equal(env2.data[DEV_FROZEN_KEY], undefined);
  assert.ok((await mgr2.status()).session, 'clear 不会停止活跃会话');
  assert.ok((await mgr2.showCapture()).ok);
  assert.equal((await mgr2.clearCapture()).cleared, false);

  // 无活跃会话时清除：再读返回 DEV_SESSION_ENDED
  const env3 = makeManagerEnv();
  const mgr3 = env3.make();
  await mgr3.start({ tabId: 7 });
  await mgr3.freeze();
  const cleared = await mgr3.clearCapture();
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.count, 1);
  const afterClear = await mgr3.showCapture();
  assert.equal(afterClear.ok, false);
  assert.equal(afterClear.error.code, 'DEV_SESSION_ENDED');
  assert.equal((await mgr3.clearCapture()).cleared, false);
  assert.deepEqual((await mgr3.listSnapshots()).snapshots, []);

  // 从未开启（含状态刷新）仍报 DEV_SESSION_REQUIRED
  const fresh = makeManagerEnv().make();
  assert.equal((await fresh.showCapture()).error.code, 'DEV_SESSION_REQUIRED');
});

test('有界 wait：无会话 REQUIRED、超时 WAIT_TIMEOUT、新观测、冻结、after 只等新快照、停止与到期', async () => {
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
  const firstId = frozen.snapshotId;

  // 已存在冻结快照时，不指定 after 立即返回最新；指定 after 时跳过已有快照等新结果
  const immediate = await mgr.waitForCapture({ timeoutMs: 100 });
  assert.equal(immediate.ok, true);
  assert.equal(immediate.snapshotId, firstId);
  assert.equal(immediate.waitedMs, 0);
  const emptyAfter = await mgr.waitForCapture({ timeoutMs: 40, after: firstId });
  assert.equal(emptyAfter.ok, false);
  assert.equal(emptyAfter.error.code, 'DEV_SESSION_REQUIRED', '只有旧快照且无活跃会话时不会立刻返回旧快照');

  await mgr.start({ tabId: 7 });
  const wAfter = mgr.waitForCapture({ timeoutMs: 500, after: firstId });
  setTimeout(() => { mgr.freeze().catch(() => {}); }, 20);
  const newer = await wAfter;
  assert.equal(newer.ok, true);
  assert.equal(newer.state, 'frozen');
  assert.notEqual(newer.snapshotId, firstId);
  assert.equal(newer.reason, 'frozen');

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

test('后台 query_capture 入口：show/list/wait/clear 路由、requestType 过滤与参数校验', async () => {
  const env = makeManagerEnv();
  const mgr = env.make();
  const noSession = await mgr.handleCaptureQuery({ action: 'show' });
  assert.equal(noSession.error.code, 'DEV_SESSION_REQUIRED');
  await mgr.start({ tabId: 7 });
  env.capture.snapshot = () => makeRichSnapshot();
  const shown = await mgr.handleCaptureQuery({ action: 'show', section: 'page', ids: ['page:1'] });
  assert.equal(shown.ok, true);
  assert.equal(shown.details.page[0].id, 'page:1');

  // 宿主帧里类型字段是 requestType（type 是帧类型 query_capture，不能被当作资源类型）
  const typed = await mgr.handleCaptureQuery({ action: 'show', requestType: 'script' });
  assert.deepEqual(typed.envelope.catalog.request.map((r) => r.id), ['req:2']);
  const direct = await mgr.handleCaptureQuery({ action: 'show', type: 'xhr' });
  assert.deepEqual(direct.envelope.catalog.request.map((r) => r.id), ['req:1']);
  const frameType = await mgr.handleCaptureQuery({ action: 'show', type: 'query_capture' });
  assert.equal(frameType.envelope.catalog.request.length, 3, '帧类型不能被当成资源类型过滤');
  const filtered = await mgr.handleCaptureQuery({ action: 'show', sameOrigin: true, filter: 'users', limit: 1 });
  assert.deepEqual(filtered.envelope.catalog.request.map((r) => r.id), ['req:3']);

  const badSection = await mgr.handleCaptureQuery({ action: 'show', section: 'bogus' });
  assert.equal(badSection.ok, false);
  assert.equal(badSection.error.code, 'INVALID_PARAMS');
  const badLimit = await mgr.handleCaptureQuery({ action: 'show', limit: 0 });
  assert.equal(badLimit.ok, false);
  assert.equal(badLimit.error.code, 'INVALID_PARAMS');
  const badAction = await mgr.handleCaptureQuery({ action: 'freeze' });
  assert.equal(badAction.ok, false);
  assert.equal(badAction.error.code, 'INVALID_PARAMS');

  const waited = await mgr.handleCaptureQuery({ action: 'wait', waitMs: 25 });
  assert.equal(waited.ok, false);
  assert.equal(waited.error.code, 'WAIT_TIMEOUT');

  await mgr.freeze();
  const listed = await mgr.handleCaptureQuery({ action: 'list' });
  assert.equal(listed.ok, true);
  assert.equal(listed.count, 1);
  const full = await mgr.handleCaptureQuery({ action: 'list', full: true });
  assert.equal(full.items.length, 1);
  const snapId = listed.snapshots[0].snapshotId;
  const gotSnap = await mgr.handleCaptureQuery({ action: 'show', snapshotId: snapId });
  assert.equal(gotSnap.ok, true);
  assert.equal(gotSnap.snapshotId, snapId);
  const cleared = await mgr.handleCaptureQuery({ action: 'clear' });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cleared, true);
});

test('background / channel 接线：query_capture 与 dev_session_freeze；多标签与排除列表；审批标签关闭', () => {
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
  assert.match(bg, /case 'dev_session_add_tab':[\s\S]*?devSession\.addTab\(/);
  assert.match(bg, /case 'dev_session_remove_tab':[\s\S]*?devSession\.removeTab\(/);
  assert.match(bg, /case 'approval_done':[\s\S]*?approvalTabs\.has\(tabId\)[\s\S]*?api\.tabs\.remove\(tabId\)/, '为审批打开的标签页在批准/拒绝后自动关闭');
  assert.match(bg, /trackApprovalTab\(await api\.tabs\.create\(/, 'CLI/横幅打开的审批标签要登记');
  assert.match(bg, /changes\.devExclude[\s\S]*?devSession\.refreshExcludes\(\)/, '排除列表变化同步到采集层');
  assert.match(bg, /devSession\.handleTabCreated\(tab\)/, '新标签自动纳入已绑定标签打开的页面');
  assert.match(ch, /case 'query_capture':[\s\S]*?type: 'capture_result', requestId: msg\.requestId/);
  assert.match(ch, /onQueryCapture = null/);
  const capSlice = ch.slice(ch.indexOf("case 'query_capture'"), ch.indexOf("case 'offer_install'"));
  assert.ok(!/this\.storage/.test(capSlice), '查询不读写存储');
  assert.ok(!/outbox\[/.test(capSlice), '查询不写 outbox');

  assert.match(html, /id="popupDone"[^>]*data-i18n="popup_done"/);
  assert.match(html, /id="popupFrozenClear"[^>]*data-i18n="popup_frozen_clear"/);
  assert.match(html, /id="popupTabsList"/, '弹窗要列出绑定标签');
  assert.match(html, /id="popupAddTab"[^>]*data-i18n="popup_add_tab"/, '弹窗要能接入当前标签页');
  assert.match(pjs, /t\('popup_frozen_state', \{ count: frozenCount \}\)/);
  assert.match(pjs, /type: 'dev_session_freeze'/);
  assert.match(pjs, /type: 'dev_session_add_tab'/);
  assert.match(pjs, /type: 'dev_session_remove_tab'/);
  assert.match(pjs, /\$\('popupDone'\)\.addEventListener\('click', finishSession\)/);
  assert.match(pjs, /\$\('popupFrozenClear'\)\.addEventListener\('click', clearFrozen\)/);
  assert.match(pjs, /\$\('popupAddTab'\)\.addEventListener\('click', addCurrentTab\)/);
  assert.match(pjs, /frozen: Array\.isArray\(res\.frozen\) \? res\.frozen : \[\]/);
  assert.match(pjs, /\$\('popupFrozenClear'\)\.hidden = frozenCount === 0/);
  assert.match(pjs, /capture\.storageFailed \|\| \(capture\.recording === false && capture\.stopReason === 'storage-limit'\)/);

  assert.match(ohtml, /id="devDone"[^>]*data-i18n="dev_done"/);
  assert.match(ohtml, /id="devFrozenClear"[^>]*data-i18n="dev_frozen_clear"/);
  assert.match(ohtml, /id="devFrozenInfo"/, '选项页要列出冻结快照队列');
  assert.match(ohtml, /id="devExclude"[^>]*>[\s\S]*?id="devExcludeSave"/, '选项页要有排除列表编辑与保存');
  assert.match(ojs, /frozen: Array\.isArray\(res\.frozen\) \? res\.frozen : \[\]/);
  assert.match(ojs, /type: 'dev_session_freeze'/);
  assert.match(ojs, /dev_panel_frozen/);
  assert.match(ojs, /\$\('devFrozenInfo'\)\.textContent = frozen\.map\(\(f\) => t\('dev_frozen_item', \{[\s\S]*?id: f\.snapshotId/);
  assert.match(ojs, /\$\('devClear'\)\.addEventListener\('click', stopAndClearDev\)/);
  assert.match(ojs, /\$\('devFrozenClear'\)\.addEventListener\('click', \(\) => endDevSession\('dev_session_clear'\)\)/);
  assert.match(ojs, /\$\('devExcludeSave'\)\.addEventListener\('click', saveDevExcludes\)/);
  assert.match(ojs, /api\.storage\.local\.set\(\{ devExclude: list \}\)/);
  assert.match(ojs, /dev_capture_storage_full/);
  assert.match(ojs, /type: 'approval_done'/, '批准/拒绝后通知后台关闭审批标签');
});
