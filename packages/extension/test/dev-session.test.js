// 开发会话生命周期（P2.2，议题 #17 / ADR-0028）：纯逻辑 + 假浏览器 API 验证。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DevSessionManager, DEV_SESSION_KEY, DEV_ALARM, DEFAULT_DURATION_MS, DURATION_CHOICES_MS,
  devOriginOf, normalizeDuration,
} from '../src/dev-session.js';

function makeEnv({ tabs = {}, permitted = false, now = 1_000_000 } = {}) {
  const calls = { badge: [], titles: [], alarms: [], scripts: [] };
  const data = {};
  const clock = { t: now };
  const api = {
    tabs: {
      async get(id) {
        if (!tabs[id]) throw new Error('No tab');
        return tabs[id];
      },
    },
    action: {
      async setBadgeText({ tabId, text }) { calls.badge.push({ tabId, text }); },
      async setBadgeBackgroundColor(o) { calls.badgeColor = o; },
      async setTitle({ tabId, title }) { calls.titles.push({ tabId, title }); },
    },
    alarms: {
      async create(name, info) { calls.alarms.push({ kind: 'create', name, info }); },
      async clear(name) { calls.alarms.push({ kind: 'clear', name }); },
    },
    scripting: {
      async executeScript(opts) { calls.scripts.push(opts); },
    },
    permissions: {
      async contains(req) { return req?.permissions?.includes('webRequest') ? permitted : false; },
    },
  };
  const area = {
    async get(key) { return { [key]: data[key] }; },
    async set(obj) { Object.assign(data, obj); },
    async remove(key) { delete data[key]; },
  };
  const logs = [];
  const labels = () => ({
    bannerTitle: 'BannerTitle',
    bannerRemaining: 'Left',
    bannerNetOff: 'NetOffHint',
    bannerStop: 'StopLabel',
    bannerExpired: 'ExpiredLabel',
    badgeTitle: ({ remainingMs, netAuthorized }) => `rem=${remainingMs};net=${netAuthorized}`,
  });
  return {
    api, area, data, calls, clock, logs, labels, tabs,
    now: () => clock.t,
    make() {
      return new DevSessionManager({
        api, area, now: () => clock.t, labels, logger: (m) => logs.push(m),
      });
    },
  };
}

test('devOriginOf：scheme + host + port 归一化，只接受 http(s)', () => {
  assert.equal(devOriginOf('https://Example.COM:443/path?q=1'), 'https://example.com');
  assert.equal(devOriginOf('http://127.0.0.1:18765/page.html'), 'http://127.0.0.1:18765');
  assert.equal(devOriginOf('http://example.test:8080/x'), 'http://example.test:8080');
  for (const bad of ['chrome://extensions', 'chrome-extension://abc/options.html', 'about:blank', 'file:///tmp/a.html', 'not a url', 'javascript:alert(1)', '']) {
    assert.equal(devOriginOf(bad), null, `应当拒绝 ${bad}`);
  }
});

test('normalizeDuration：默认 15 分钟，夹在 1–60 分钟之间', () => {
  assert.equal(normalizeDuration(undefined), DEFAULT_DURATION_MS);
  assert.equal(normalizeDuration('x'), DEFAULT_DURATION_MS);
  assert.equal(normalizeDuration(5000), 60_000);
  assert.equal(normalizeDuration(999 * 60_000), 60 * 60_000);
  assert.equal(normalizeDuration(30 * 60_000), 30 * 60_000);
  assert.ok(DURATION_CHOICES_MS.includes(DEFAULT_DURATION_MS));
});

test('开始会话：绑定标签页与初始同源，写 storage.session、badge、alarm 与横幅', async () => {
  const env = makeEnv({ tabs: { 7: { id: 7, url: 'https://example.test/a?x=1' } } });
  const mgr = env.make();
  const r = await mgr.start({ tabId: 7, durationMs: 5 * 60_000 });
  assert.equal(r.ok, true);
  assert.equal(r.session.tabId, 7);
  assert.equal(r.session.origin, 'https://example.test');
  assert.equal(r.session.url, 'https://example.test/a?x=1');
  assert.equal(r.session.expiresAt, env.clock.t + 5 * 60_000);
  assert.equal(r.session.netAuthorized, false);
  // 会话记录只存 storage.session
  assert.equal(env.data[DEV_SESSION_KEY].tabId, 7);
  // badge 显示 REC，标题带剩余时间与授权状态
  const rec = env.calls.badge.find((b) => b.text === 'REC');
  assert.deepEqual(rec, { tabId: 7, text: 'REC' });
  assert.ok(env.calls.titles.some((x) => x.tabId === 7 && x.title.includes('rem=') && x.title.includes('net=false')));
  // 周期 alarm（SW 挂起后仍会到期检查）
  assert.ok(env.calls.alarms.some((a) => a.kind === 'create' && a.name === DEV_ALARM && a.info.periodInMinutes > 0));
  // 页顶横幅：注入自包含函数，未授权时带仅 DOM 提示，过期时间随参数带入
  const inj = env.calls.scripts.find((s) => s.func?.name === 'showDevBanner');
  assert.ok(inj, '应当注入横幅');
  assert.equal(inj.target.tabId, 7);
  assert.equal(inj.args[0].title, 'BannerTitle');
  assert.equal(inj.args[0].netOff, 'NetOffHint');
  assert.equal(inj.args[0].stop, 'StopLabel');
  assert.equal(inj.args[1], env.clock.t + 5 * 60_000);

  const st = await mgr.status();
  assert.equal(st.ok, true);
  assert.equal(st.session.id, r.session.id);
  assert.equal(st.session.remainingMs, 5 * 60_000);
  assert.equal(st.netAuthorized, false);
  assert.deepEqual(st.durations, DURATION_CHOICES_MS);
});

test('单会话：已有会话时再次开始被拒绝，不覆盖原会话', async () => {
  const env = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/' }, 8: { id: 8, url: 'https://b.test/' } } });
  const mgr = env.make();
  const first = await mgr.start({ tabId: 7 });
  const second = await mgr.start({ tabId: 8 });
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'DEV_SESSION_ACTIVE');
  assert.equal(env.data[DEV_SESSION_KEY].tabId, 7);
  assert.equal((await mgr.status()).session.id, first.session.id);
});

test('开始会话前校验：目标标签页不存在或非 http(s) 页面都拒绝且不留状态', async () => {
  const env = makeEnv({ tabs: { 9: { id: 9, url: 'chrome://extensions' } } });
  const mgr = env.make();
  const missing = await mgr.start({ tabId: 404 });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'DEV_SESSION_TAB');
  const badUrl = await mgr.start({ tabId: 9 });
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.error.code, 'DEV_SESSION_URL');
  assert.equal(env.data[DEV_SESSION_KEY], undefined);
  assert.equal((await mgr.status()).session, null);
  assert.equal(env.calls.badge.length, 0);
});

test('停止会话：清空 storage.session、badge、alarm，并尽力移除横幅；重复停止幂等', async () => {
  const env = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/' } } });
  const mgr = env.make();
  await mgr.start({ tabId: 7 });
  const r = await mgr.stop('user_stopped');
  assert.equal(r.ok, true);
  assert.equal(r.ended, true);
  assert.equal(r.reason, 'user_stopped');
  assert.equal(env.data[DEV_SESSION_KEY], undefined);
  assert.ok(env.calls.badge.some((b) => b.tabId === 7 && b.text === ''));
  assert.ok(env.calls.alarms.some((a) => a.kind === 'clear' && a.name === DEV_ALARM));
  assert.ok(env.calls.scripts.some((s) => s.func?.name === 'removeDevBanner'));
  assert.equal((await mgr.status()).session, null);
  const again = await mgr.stop();
  assert.equal(again.ended, false);
});

test('到期：tick 与 status 都会结束会话并记录原因', async () => {
  const env = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/' } } });
  const mgr = env.make();
  await mgr.start({ tabId: 7, durationMs: 60_000 });
  env.clock.t += 59_000;
  await mgr.tick();
  assert.ok((await mgr.status()).session);
  env.clock.t += 2_000;
  await mgr.tick();
  const st = await mgr.status();
  assert.equal(st.session, null);
  assert.equal(env.data[DEV_SESSION_KEY], undefined);
  assert.ok(env.logs.some((l) => l.includes('expired')));
  assert.ok(env.calls.badge.some((b) => b.tabId === 7 && b.text === ''));
});

test('生命周期：同源导航继续（更新 URL 并补挂横幅），跨源导航、关页立即结束', async () => {
  const env = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/start' } } });
  const mgr = env.make();
  await mgr.start({ tabId: 7 });
  // SPA 同源路由：继续采集，URL 更新
  await mgr.handleTabUrl(7, 'https://a.test/app/next');
  assert.equal((await mgr.status()).session.url, 'https://a.test/app/next');
  // 同源文档加载完成：补挂横幅
  const before = env.calls.scripts.filter((s) => s.func?.name === 'showDevBanner').length;
  await mgr.handleTabComplete(7, { id: 7, url: 'https://a.test/app/next' });
  assert.equal(env.calls.scripts.filter((s) => s.func?.name === 'showDevBanner').length, before + 1);
  // 其他标签页的导航不影响本会话
  await mgr.handleTabUrl(99, 'https://other.test/');
  await mgr.handleTabRemoved(99);
  assert.ok((await mgr.status()).session);
  // 跨源导航：结束
  await mgr.handleTabUrl(7, 'https://other.test/page');
  assert.equal((await mgr.status()).session, null);
  assert.ok(env.logs.some((l) => l.includes('cross_origin')));
  assert.equal(env.data[DEV_SESSION_KEY], undefined);
});

test('生命周期：授权标签页被关闭立即结束', async () => {
  const env = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/' } } });
  const mgr = env.make();
  await mgr.start({ tabId: 7 });
  delete env.tabs[7];
  await mgr.handleTabRemoved(7);
  assert.equal((await mgr.status()).session, null);
  assert.ok(env.logs.some((l) => l.includes('tab_closed')));
  assert.equal(env.data[DEV_SESSION_KEY], undefined);
});

test('SW 重启恢复：新实例从 storage.session 取回有效会话；过期/关页/跨源则丢弃', async () => {
  const env = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/x' } } });
  const mgr1 = env.make();
  const started = await mgr1.start({ tabId: 7 });

  // 同一份存储与浏览器状态，新实例模拟 SW 被唤醒
  const mgr2 = env.make();
  const st = await mgr2.status();
  assert.equal(st.session.id, started.session.id);
  assert.equal(st.session.origin, 'https://a.test');

  // 过期记录：readArea 后直接清掉
  const envExp = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/x' } } });
  const m1 = envExp.make();
  await m1.start({ tabId: 7, durationMs: 60_000 });
  envExp.clock.t += 61_000;
  const m2 = envExp.make();
  assert.equal((await m2.status()).session, null);
  assert.equal(envExp.data[DEV_SESSION_KEY], undefined);

  // 标签页已不存在
  const envGone = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/x' } } });
  await envGone.make().start({ tabId: 7 });
  delete envGone.tabs[7];
  const mGone = envGone.make();
  assert.equal((await mGone.status()).session, null);
  assert.equal(envGone.data[DEV_SESSION_KEY], undefined);

  // 标签页已跳到别的源
  const envMoved = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/x' } } });
  await envMoved.make().start({ tabId: 7 });
  envMoved.tabs[7] = { id: 7, url: 'https://elsewhere.test/y' };
  const mMoved = envMoved.make();
  assert.equal((await mMoved.status()).session, null);
  assert.equal(envMoved.data[DEV_SESSION_KEY], undefined);
});

test('storage.session 不可用时仍可用内存维持会话（SW 挂起即丢）', async () => {
  const env = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/' } } });
  const mgr = new DevSessionManager({ api: env.api, area: null, now: env.now, labels: env.labels });
  const r = await mgr.start({ tabId: 7 });
  assert.equal(r.ok, true);
  assert.equal((await mgr.status()).session.tabId, 7);
  assert.equal(env.data[DEV_SESSION_KEY], undefined);
});

test('网络观测授权状态：已授权时标题与横幅不显示仅 DOM 提示', async () => {
  const env = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/' } }, permitted: true });
  const mgr = env.make();
  const r = await mgr.start({ tabId: 7 });
  assert.equal(r.session.netAuthorized, true);
  const inj = env.calls.scripts.find((s) => s.func?.name === 'showDevBanner');
  assert.equal(inj.args[0].netOff, '');
  assert.ok(env.calls.titles.some((x) => x.tabId === 7 && x.title.includes('net=true')));
});

test('授权待重载：storage.session 标记让 status 报 netPendingReload；清除标记或未授权时为 false', async () => {
  const env = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/' } }, permitted: true });
  const mgr = env.make();
  assert.equal((await mgr.status()).netPendingReload, false, '刚授权且无标记（已重载）时不再提示重载');
  env.data.devNetPendingReload = true;
  assert.equal((await mgr.status()).netPendingReload, true, '授权后未重载时 status 要报待重载');
  const denied = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/' } }, permitted: false });
  denied.data.devNetPendingReload = true;
  assert.equal((await denied.make().status()).netPendingReload, false, '未授权时不显示待重载');
});
