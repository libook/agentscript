// 开发会话生命周期（P2.2，议题 #17 / ADR-0028）：纯逻辑 + 假浏览器 API 验证。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DevSessionManager, DEV_SESSION_KEY, DEV_ALARM, DEFAULT_DURATION_MS, DURATION_CHOICES_MS,
  devOriginOf, normalizeDuration,
} from '../src/dev-session.js';

function makeEnv({ tabs = {}, permitted = false, now = 1_000_000, localData = {} } = {}) {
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
    storage: {
      local: {
        async get(key) {
          const keys = Array.isArray(key) ? key : [key];
          const out = {};
          for (const k of keys) if (k in localData) out[k] = localData[k];
          return out;
        },
      },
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

test('开始会话前校验：标签页不存在拒绝；非 http(s) 标签页可开始并等待导航（ADR-0032）', async () => {
  const env = makeEnv({ tabs: { 9: { id: 9, url: 'chrome://extensions' } } });
  const mgr = env.make();
  const missing = await mgr.start({ tabId: 404 });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'DEV_SESSION_TAB');
  const blank = await mgr.start({ tabId: 9 });
  assert.equal(blank.ok, true);
  assert.equal(blank.session.tabId, 9);
  assert.equal(blank.session.origin, null);
  assert.equal(blank.session.url, 'chrome://extensions');
  assert.equal(env.data[DEV_SESSION_KEY].tabId, 9);
  // 非 http(s) 页面不注入横幅（进入网页后由 onTabComplete 补挂）
  assert.equal(env.calls.scripts.some((s) => s.func?.name === 'showDevBanner'), false);
  assert.equal((await mgr.stop('user_stopped')).ended, true);
  assert.equal(env.data[DEV_SESSION_KEY], undefined);
  assert.equal((await mgr.status()).session, null);
});

test('空标签页开始后导航：更新 origin/url，进入 http(s) 加载完成后补挂横幅', async () => {
  const env = makeEnv({ tabs: { 9: { id: 9, url: 'chrome://newtab' } } });
  const mgr = env.make();
  const started = await mgr.start({ tabId: 9 });
  assert.equal(started.ok, true);
  assert.equal(started.session.origin, null);
  await mgr.handleTabUrl(9, 'https://app.test/x');
  await mgr.handleTabComplete(9, { id: 9, url: 'https://app.test/x' });
  const st = await mgr.status();
  assert.equal(st.session.origin, 'https://app.test');
  assert.equal(st.session.tabs[0].url, 'https://app.test/x');
  assert.ok(env.calls.scripts.some((s) => s.func?.name === 'showDevBanner' && s.target.tabId === 9), '进入 http(s) 后补挂横幅');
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

test('生命周期：跨源导航继续（更新 URL/origin 并补挂横幅），其他标签不影响本会话', async () => {
  const env = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/start' } } });
  const mgr = env.make();
  await mgr.start({ tabId: 7 });
  // SPA 同源路由：继续采集，URL 更新
  await mgr.handleTabUrl(7, 'https://a.test/app/next');
  assert.equal((await mgr.status()).session.url, 'https://a.test/app/next');
  // 文档加载完成：补挂横幅
  const before = env.calls.scripts.filter((s) => s.func?.name === 'showDevBanner').length;
  await mgr.handleTabComplete(7, { id: 7, url: 'https://a.test/app/next' });
  assert.equal(env.calls.scripts.filter((s) => s.func?.name === 'showDevBanner').length, before + 1);
  // 其他标签页的导航不影响本会话
  await mgr.handleTabUrl(99, 'https://other.test/');
  await mgr.handleTabRemoved(99);
  assert.ok((await mgr.status()).session);
  // 跨源导航：继续采集，origin 跟随当前文档
  await mgr.handleTabUrl(7, 'https://other.test/page');
  const st = await mgr.status();
  assert.ok(st.session, '跨源导航不结束会话');
  assert.equal(st.session.origin, 'https://other.test');
  assert.equal(st.session.url, 'https://other.test/page');
  assert.ok(!env.logs.some((l) => l.includes('cross_origin')));
  assert.ok(env.data[DEV_SESSION_KEY]);
});

test('生命周期：关闭标签只移除绑定，所有标签关闭后会话仍保持到手动停止或到期', async () => {
  const env = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/' }, 8: { id: 8, url: 'https://b.test/x' } } });
  const mgr = env.make();
  await mgr.start({ tabId: 7 });
  const added = await mgr.addTab(8);
  assert.equal(added.ok, true);
  assert.equal(added.added, true);
  assert.equal((await mgr.status()).session.tabs.length, 2);

  delete env.tabs[8];
  await mgr.handleTabRemoved(8);
  let st = await mgr.status();
  assert.equal(st.session.tabs.length, 1);
  assert.equal(st.session.tabs[0].tabId, 7);

  delete env.tabs[7];
  await mgr.handleTabRemoved(7);
  st = await mgr.status();
  assert.ok(st.session, '所有标签关闭后会话仍保持到手动停止或到期');
  assert.equal(st.session.tabs.length, 0);
  assert.equal(st.session.tabId, null);
  assert.ok(env.data[DEV_SESSION_KEY], '存储里的会话仍存在（等待用户停止或到期）');
  assert.ok(!env.logs.some((l) => l.includes('tab_closed')));

  await mgr.stop('user_stopped');
  assert.equal((await mgr.status()).session, null);
  assert.equal(env.data[DEV_SESSION_KEY], undefined);
});

test('SW 重启恢复：新实例从 storage.session 取回有效会话；已关闭标签被移除、跨源保留当前 origin', async () => {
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

  // 标签页已不存在：只从绑定中移除，会话仍保留（直到手动停止或到期）
  const envGone = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/x' } } });
  await envGone.make().start({ tabId: 7 });
  delete envGone.tabs[7];
  const mGone = envGone.make();
  const stGone = await mGone.status();
  assert.ok(stGone.session, '绑定标签关闭不结束会话');
  assert.deepEqual(stGone.session.tabs, []);
  assert.ok(envGone.data[DEV_SESSION_KEY], '会话记录保留');

  // 标签页已跳到别的源：会话继续，origin/url 跟随当前文档
  const envMoved = makeEnv({ tabs: { 7: { id: 7, url: 'https://a.test/x' } } });
  await envMoved.make().start({ tabId: 7 });
  envMoved.tabs[7] = { id: 7, url: 'https://elsewhere.test/y' };
  const mMoved = envMoved.make();
  const stMoved = await mMoved.status();
  assert.ok(stMoved.session);
  assert.equal(stMoved.session.origin, 'https://elsewhere.test');
  assert.equal(stMoved.session.tabs[0].url, 'https://elsewhere.test/y');
  assert.ok(envMoved.data[DEV_SESSION_KEY]);
});

test('多标签：手动接入/按 opener 自动纳入/移除；非 http 或命中排除列表的地址被拒绝', async () => {
  const env = makeEnv({
    tabs: {
      7: { id: 7, url: 'https://a.test/' },
      8: { id: 8, url: 'https://b.test/x' },
      9: { id: 9, url: 'chrome://settings' },
      10: { id: 10, url: 'https://login.secret.example.com/auth' },
      11: { id: 11, url: 'https://c.test/' },
    },
    localData: { devExclude: ['secret.example.com'] },
  });
  const mgr = env.make();
  const blockedStart = await mgr.start({ tabId: 10 });
  assert.equal(blockedStart.ok, false);
  assert.equal(blockedStart.error.code, 'DEV_SESSION_URL');
  assert.match(blockedStart.error.message, /exclusion/);

  const started = await mgr.start({ tabId: 7 });
  assert.equal(started.ok, true);
  assert.equal(started.session.tabs.length, 1);

  // 接入另一个源（不限同源）
  const added = await mgr.addTab(8);
  assert.equal(added.ok, true);
  assert.equal(added.added, true);
  assert.equal(added.session.tabs.length, 2);
  assert.deepEqual(added.session.tabs.map((t) => t.origin), ['https://a.test', 'https://b.test']);
  const dup = await mgr.addTab(8);
  assert.equal(dup.ok, true);
  assert.equal(dup.added, false);
  assert.equal((await mgr.addTab(9)).error.code, 'DEV_SESSION_URL', '非 http(s) 不能接入');
  assert.equal((await mgr.addTab(10)).error.code, 'DEV_SESSION_URL', '排除列表命中的地址不能接入');
  assert.equal((await mgr.addTab(99)).error.code, 'DEV_SESSION_TAB');

  // 已绑定标签打开的新标签自动纳入；无关标签与内部页不纳入
  await mgr.handleTabCreated({ id: 11, openerTabId: 7, url: 'https://c.test/' });
  assert.equal((await mgr.status()).session.tabs.length, 3);
  await mgr.handleTabCreated({ id: 12, openerTabId: 999, url: 'https://d.test/' });
  await mgr.handleTabCreated({ id: 13, openerTabId: 7, url: 'chrome://extensions' });
  assert.equal((await mgr.status()).session.tabs.length, 3);

  // 移除单个标签：不结束会话
  const removed = await mgr.removeTab(8);
  assert.equal(removed.ok, true);
  assert.deepEqual(removed.session.tabs.map((t) => t.tabId), [7, 11]);
  await mgr.removeTab(404);
  assert.equal((await mgr.status()).session.tabs.length, 2);

  // 刷新排除列表后生效
  env.api.storage.local.get = async () => ({ devExclude: ['b.test'] });
  await mgr.refreshExcludes();
  assert.equal(mgr.isExcludedUrl('https://sub.b.test/x'), true);
  assert.equal(mgr.isExcludedUrl('https://a.test/x'), false);
  const reAdd = await mgr.addTab(8);
  assert.equal(reAdd.ok, false);
  assert.equal(reAdd.error.code, 'DEV_SESSION_URL');
  assert.match(reAdd.error.message, /exclusions/);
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
