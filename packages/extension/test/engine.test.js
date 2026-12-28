import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseScript } from '@agentscript/core';
import { ScriptStore } from '../src/store.js';
import { ExecutionEngine } from '../src/engine.js';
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
async (params) => ({ id: params.id, title: document.title });
`;

// mock browser API：可编程的 tabs / userScripts / webNavigation
// blankReads：前 N 次 tabs.get 返回 about:blank + complete，模拟"导航尚未提交"的竞态窗口。
function mockApi({ finalUrl, executeImpl, loadStatus = 'complete', blankReads = 0, hostPermission = false } = {}) {
  const calls = { created: [], removed: [], executed: [] };
  let nextId = 1;
  const tabs = new Map();
  const committedListeners = new Set();
  const removedListeners = new Set();
  const notifyRemoved = (id, info = {}) => {
    const full = { windowId: 1, isWindowClosing: false, ...info };
    for (const f of [...removedListeners]) f(id, full);
  };
  return {
    calls,
    // 模拟浏览器广播顶层/子框架的文档提交
    emitCommitted(details) {
      const full = { frameId: 0, documentLifecycle: 'active', url: finalUrl ?? '', ...details };
      for (const f of [...committedListeners]) f(full);
    },
    committedListenerCount() { return committedListeners.size; },
    // 模拟用户关掉标签页/窗口：tab 从表里消失并广播 tabs.onRemoved
    emitRemoved(id, info = {}) {
      if (!tabs.has(id)) return;
      tabs.delete(id);
      notifyRemoved(id, info);
    },
    removedListenerCount() { return removedListeners.size; },
    webNavigation: {
      onCommitted: {
        addListener(f) { committedListeners.add(f); },
        removeListener(f) { committedListeners.delete(f); },
      },
    },
    tabs: {
      async create({ url, active }) {
        const id = nextId++;
        tabs.set(id, { id, url: finalUrl ?? url, status: loadStatus, reads: 0 });
        calls.created.push({ id, url, active });
        return { id };
      },
      async get(id) {
        if (!tabs.has(id)) throw new Error('no tab');
        const tab = tabs.get(id);
        if (tab.reads < blankReads) {
          tab.reads++;
          return { id, url: 'about:blank', status: 'complete' };
        }
        tab.reads++;
        return { id, url: tab.url, status: tab.status };
      },
      async remove(id) {
        const existed = tabs.delete(id);
        calls.removed.push(id);
        if (existed) notifyRemoved(id); // 引擎自己关页也会广播，用来验证不会误报 PAGE_CLOSED
      },
      onRemoved: {
        addListener(f) { removedListeners.add(f); },
        removeListener(f) { removedListeners.delete(f); },
      },
    },
    permissions: {
      async contains() { return hostPermission; },
    },
    userScripts: {
      async execute(injection) {
        calls.executed.push(injection);
        if (executeImpl) return executeImpl(injection);
        return [{ result: { id: 'a1', title: 'T' } }];
      },
    },
  };
}

function fakeChannel() {
  const sent = [];
  return {
    sent,
    sendResult(id, result) { sent.push({ type: 'result', id, result }); },
    sendError(id, code, message, bytes) { sent.push({ type: 'error', id, code, message, bytes }); },
  };
}

function scriptWithBody(body) {
  return SOURCE.replace(/async \(params\) => \(\{ id: params\.id, title: document\.title \}\);\n$/, body + '\n');
}

// 在元数据块补标签（如 @methods / @exclude），再替换脚本体
function scriptWithMeta(tags, body) {
  return scriptWithBody(body).replace('// @timeout 2', [...tags, '// @timeout 2'].join('\n'));
}

// 在 Node 里执行真实包裹脚本：提供最小 document/location mock，
// 用来验证 wrapScript 的入口形态、断言判定与哨兵映射。
function runInPage({ document = {} } = {}) {
  return async ({ js }) => {
    const u = new URL('https://example.com/items/a1');
    const location = { href: u.href, protocol: u.protocol, hostname: u.hostname, pathname: u.pathname, search: u.search };
    try {
      const result = await new Function('document', 'location', 'code', 'return eval(code);')(document, location, js[0].code);
      return [{ result }];
    } catch (e) {
      return [{ error: String(e) }];
    }
  };
}

async function setup(t, apiOpts, source = SOURCE) {
  const storage = memoryStorage();
  const store = new ScriptStore(storage);
  // 入口形态错误现在会被批准前静态检查拦住（P0.2）；这里为了覆盖运行期兜底，
  // 绕过 store.prepare 直接按解析结果入库。
  let prepared;
  try {
    prepared = store.prepare(source);
  } catch {
    const cap = parseScript(source);
    prepared = { ...cap, source };
  }
  await store.install(prepared);
  const api = mockApi(apiOpts);
  const channel = fakeChannel();
  const engine = new ExecutionEngine({ api, store, channel });
  // 与 background.js 一样把 tabs.onRemoved 接到引擎
  api.tabs.onRemoved.addListener((tabId, info) => engine.handleTabRemoved(tabId, info));
  return { store, api, channel, engine, storage };
}

test('安装：prepare 生成批准数据不入库，install 后入库', async (t) => {
  const storage = memoryStorage();
  const store = new ScriptStore(storage);
  const prepared = store.prepare(SOURCE);
  assert.equal(prepared.name, 'get-item');
  assert.deepEqual(await store.list(), []); // 未批准不入库
  const r = await store.install(prepared);
  assert.equal(r.replacing, false);
  assert.equal((await store.list()).length, 1);
  const r2 = await store.install(store.prepare(SOURCE.replace('document.title', 'document.URL')));
  assert.equal(r2.replacing, true); // 变更 = 重新安装
  assert.equal((await store.list()).length, 1);
});

test('能力摘要不含脚本体（代码不出执行器）', async (t) => {
  const { store } = await setup(t);
  const [summary] = await store.capabilitySummaries();
  assert.equal(summary.name, 'get-item');
  assert.equal(summary.source, undefined);
  assert.equal(summary.body, undefined);
});

test('执行成功：开页→注入→结果→关页', async (t) => {
  const { api, channel, engine } = await setup(t);
  await engine.handleInvoke({ id: 'inv1', name: 'get-item', params: { id: 'a1' } });
  assert.equal(api.calls.created.length, 1);
  assert.equal(api.calls.created[0].url, 'https://example.com/items/a1');
  assert.equal(api.calls.created[0].active, false); // 默认后台
  assert.equal(api.calls.executed.length, 1);
  assert.equal(api.calls.executed[0].world, 'USER_SCRIPT');
  assert.deepEqual(channel.sent, [{ type: 'result', id: 'inv1', result: { id: 'a1', title: 'T' } }]);
  assert.deepEqual(api.calls.removed, [1]); // 关页
});

test('参数不合法：不开页，INVALID_PARAMS', async (t) => {
  const { api, channel, engine } = await setup(t);
  await engine.handleInvoke({ id: 'inv2', name: 'get-item', params: {} });
  assert.equal(api.calls.created.length, 0);
  assert.equal(channel.sent[0].code, 'INVALID_PARAMS');
});

test('登录跳转：注入前 URL 复核失败 → URL_MISMATCH，不注入，关页', async (t) => {
  const { api, channel, engine } = await setup(t, { finalUrl: 'https://example.com/login' });
  await engine.handleInvoke({ id: 'inv3', name: 'get-item', params: { id: 'a1' } });
  assert.equal(api.calls.executed.length, 0);
  assert.equal(channel.sent[0].code, 'URL_MISMATCH');
  assert.match(channel.sent[0].message, /login/);
  assert.deepEqual(api.calls.removed, [1]);
});

test('注入前 URL 复核：实际地址落进 @exclude → URL_MISMATCH，不注入', async (t) => {
  const source = SOURCE.replace('// @timeout 2', '// @exclude https://example.com/items/secret/*\n// @timeout 2');
  const { api, channel, engine } = await setup(t, { finalUrl: 'https://example.com/items/secret/1' }, source);
  await engine.handleInvoke({ id: 'invExcludeCheck', name: 'get-item', params: { id: 'a1' } });
  assert.equal(api.calls.executed.length, 0);
  assert.equal(channel.sent[0].code, 'URL_MISMATCH');
  assert.match(channel.sent[0].message, /@exclude/);
  assert.deepEqual(api.calls.removed, [1]);
});

test('脚本抛错 → SCRIPT_ERROR，仍关页', async (t) => {
  const { api, channel, engine } = await setup(t, { executeImpl: async () => [{ error: 'boom' }] });
  await engine.handleInvoke({ id: 'inv4', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].code, 'SCRIPT_ERROR');
  assert.deepEqual(api.calls.removed, [1]);
});

// Firefox：userScripts.execute 缺站点权限与执行瞬间导航共用同一文案（Bug 2047009），查权限区分。
test('缺少主机权限 → HOST_PERMISSION_MISSING，message 带站点与恢复路径', async (t) => {
  const { api, channel, engine } = await setup(t, {
    executeImpl: async () => [{ error: 'Missing host permission for the tab' }],
  });
  await engine.handleInvoke({ id: 'invHostPerm', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].code, 'HOST_PERMISSION_MISSING', JSON.stringify(channel.sent[0]));
  assert.match(channel.sent[0].message, /https:\/\/example\.com/);
  assert.match(channel.sent[0].message, /Missing host permission for the tab/);
  assert.deepEqual(api.calls.removed, [1]);
});

test('仍持有主机权限时的同文案错误 → PAGE_NAVIGATED（执行瞬间导航，可重试）', async (t) => {
  const { channel, engine } = await setup(t, {
    hostPermission: true,
    executeImpl: async () => [{ error: 'Missing host permission for the tab' }],
  });
  await engine.handleInvoke({ id: 'invTransient', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].code, 'PAGE_NAVIGATED', JSON.stringify(channel.sent[0]));
  assert.match(channel.sent[0].message, /导航/);
});

test('Firefox Xray 下迭代器不可迭代 → SCRIPT_ERROR 并附已知差异提示', async (t) => {
  const { channel, engine } = await setup(t, {
    executeImpl: async () => [{ error: "params.searchParams.entries is not iterable" }],
  });
  await engine.handleInvoke({ id: 'invXray', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].code, 'SCRIPT_ERROR', JSON.stringify(channel.sent[0]));
  assert.match(channel.sent[0].message, /URLSearchParams\.entries\(\)/);
});

// ADR-0015：宿主侧的 URL 复核到真正注入之间还有个窗口。包裹头在页面里再断言一次，
// 越界就抛——挡的是"检查完页面跳走了，脚本在错误的页面上跑"。
test('注入期断言：落点仍在 @match 内才放行，越界即抛', async (t) => {
  const engine = new ExecutionEngine({ api: {}, store: {}, channel: {} });
  const guard = engine.navigationGuard(['https://example.com/items/*']);
  const at = (href) => {
    const u = new URL(href);
    return { href, protocol: u.protocol, hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search };
  };
  const run = (loc) => new Function('location', guard)(loc);
  assert.doesNotThrow(() => run(at('https://example.com/items/a1?x=1')));
  assert.throws(() => run(at('https://example.com/login')), /__AGENTSCRIPT_PAGE_NAVIGATED__/);
  assert.throws(() => run(at('https://evil.com/items/a1')), /__AGENTSCRIPT_PAGE_NAVIGATED__/);
});

// ADR-0021：注入期断言同样要挡住 @exclude 与端口不匹配的落点。
test('注入期断言：@exclude 与端口都按同一匹配语义拒绝', () => {
  const engine = new ExecutionEngine({ api: {}, store: {}, channel: {} });
  const at = (href) => {
    const u = new URL(href);
    return { href, protocol: u.protocol, hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search };
  };
  const runWith = (matches, excludes, href) =>
    new Function('location', engine.navigationGuard(matches, excludes))(at(href));
  assert.doesNotThrow(() => runWith(
    ['https://example.com/items/*'], ['https://example.com/items/secret/*'], 'https://example.com/items/a1',
  ));
  assert.throws(() => runWith(
    ['https://example.com/items/*'], ['https://example.com/items/secret/*'], 'https://example.com/items/secret/1',
  ), /__AGENTSCRIPT_PAGE_NAVIGATED__/);
  // 写了端口只匹配该端口：默认端口的页面不能通过 :8443 模式，反之亦然
  assert.doesNotThrow(() => runWith(['https://example.com:8443/*'], [], 'https://example.com:8443/items/a1'));
  assert.throws(() => runWith(['https://example.com:8443/*'], [], 'https://example.com/items/a1'),
    /__AGENTSCRIPT_PAGE_NAVIGATED__/);
  // 报错消息用真实地址（不带人工补的默认端口）
  try {
    runWith(['https://example.com/items/*'], [], 'https://example.com/login');
    assert.fail('应当抛错');
  } catch (e) {
    assert.match(e.message, /https:\/\/example\.com\/login/);
    assert.doesNotMatch(e.message, /:443/);
  }
});

test('注入时页面已跳走 → PAGE_NAVIGATED，且 message 带实际地址', async (t) => {
  // tab 的 URL 复核通过（宿主侧看还是条目页），但页面在注入那一刻已经不在范围内了
  const { api, channel, engine } = await setup(t, {
    executeImpl: async ({ js }) => {
      const u = new URL('https://example.com/login');
      const location = { href: u.href, protocol: u.protocol, hostname: u.hostname, pathname: u.pathname, search: u.search };
      try {
        const result = await new Function('document', 'location', 'code', 'return eval(code);')({ title: 'T' }, location, js[0].code);
        return [{ result }];
      } catch (e) {
        return [{ error: String(e) }]; // 浏览器就是这么回报的：错误塞在结果里
      }
    },
  });
  await engine.handleInvoke({ id: 'invGuard', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].code, 'PAGE_NAVIGATED', `实际：${JSON.stringify(channel.sent[0])}`);
  assert.match(channel.sent[0].message, /example\.com\/login/);
  assert.deepEqual(api.calls.removed, [1]);
});

// 回归：about:blank 竞态。新建 tab 的初始文档也是 status='complete'，
// 若在导航提交前读到它就把"未开始导航"当成"已加载"，会误报 URL_MISMATCH。
test('竞态：导航提交前读到 about:blank+complete，不得误判为已加载', async (t) => {
  const { api, channel, engine } = await setup(t, { blankReads: 2 });
  await engine.handleInvoke({ id: 'invBlank', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].type, 'result', `意外失败：${JSON.stringify(channel.sent[0])}`);
  assert.equal(api.calls.executed.length, 1);
});

test('执行中页面导航提交 → 立刻 SCRIPT_ERROR，message 带当前地址，不干等到 @timeout', async (t) => {
  // 执行上下文随之销毁，execute 的 Promise 永远不 settle（实测就是这样挂 15s 报 TIMEOUT）
  const { api, channel, engine } = await setup(t, { executeImpl: () => new Promise(() => {}) });
  const started = Date.now();

  const running = engine.handleInvoke({ id: 'invNav', name: 'get-item', params: { id: 'a1' } });
  // 监听在注入前就已挂上；脚本开始执行即说明监听就位
  for (let i = 0; i < 200 && api.calls.executed.length === 0; i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(api.calls.executed.length, 1, '脚本始终没有开始执行');
  assert.equal(api.committedListenerCount(), 1, '注入前必须已经挂上提交监听');
  api.emitCommitted({ tabId: 1, url: 'https://example.com/login', timeStamp: Date.now() });
  await running;

  assert.equal(channel.sent[0].type, 'error');
  assert.equal(channel.sent[0].code, 'SCRIPT_ERROR', '不能报 TIMEOUT：那不是"太慢"，是环境被换掉了');
  assert.match(channel.sent[0].message, /导航/);
  assert.match(channel.sent[0].message, /当前地址 https:\/\/example\.com\/login/);
  assert.ok(Date.now() - started < 1500, `不该等到 @timeout（2s），实际 ${Date.now() - started}ms`);
  assert.deepEqual(api.calls.removed, [1]); // 仍然关页
  assert.equal(api.committedListenerCount(), 0); // 监听必须摘掉，否则每次调用漏一个
});

// Firefox 的 tabs.onUpdated 会把同一 URL 的 loading/url/complete 重复投递（bug 1405603），
// 且投递可能晚于 tabs.get 看到 complete。webNavigation.onCommitted 只会因真实提交触发，
// 且用提交时刻 details.timeStamp 判定归属：注入之前的提交（比如迟到的初始加载）必须忽略。
test('迟到的旧提交不会误判导航：timeStamp 早于注入的提交被忽略', async (t) => {
  const { api, channel, engine } = await setup(t, {
    executeImpl: () => new Promise((r) => setTimeout(() => r([{ result: { ok: 1 } }]), 150)),
  });
  const running = engine.handleInvoke({ id: 'invLate', name: 'get-item', params: { id: 'a1' } });
  while (api.calls.executed.length === 0) await new Promise((r) => setTimeout(r, 5));
  api.emitCommitted({ tabId: 1, url: 'https://example.com/items/a1', timeStamp: Date.now() - 500 });
  await running;
  assert.equal(channel.sent[0].type, 'result', `被误判：${JSON.stringify(channel.sent[0])}`);
  assert.deepEqual(channel.sent[0].result, { ok: 1 });
  assert.equal(api.committedListenerCount(), 0);
});

// 只认顶层活动文档：子框架导航、预渲染提交、别的标签页的提交都不销毁当前执行上下文。
// 同文档的 pushState / hash 根本不产生 onCommitted（实测 Firefox），天然不会误伤。
test('只认顶层活动文档的提交：iframe / 预渲染 / 其它标签页不触发导航失败', async (t) => {
  const { api, channel, engine } = await setup(t, {
    executeImpl: () => new Promise((r) => setTimeout(() => r([{ result: { ok: 1 } }]), 150)),
  });
  const running = engine.handleInvoke({ id: 'invScope', name: 'get-item', params: { id: 'a1' } });
  while (api.calls.executed.length === 0) await new Promise((r) => setTimeout(r, 5));
  const timeStamp = Date.now();
  api.emitCommitted({ tabId: 1, frameId: 21474836481, url: 'https://example.com/frame', timeStamp });
  api.emitCommitted({ tabId: 1, documentLifecycle: 'prerender', url: 'https://example.com/prerender', timeStamp });
  api.emitCommitted({ tabId: 2, url: 'https://example.com/other', timeStamp });
  await running;
  assert.equal(channel.sent[0].type, 'result', `被误判：${JSON.stringify(channel.sent[0])}`);
  assert.deepEqual(channel.sent[0].result, { ok: 1 });
});

// 实测症状：4 个并发掉线后只清掉 1 个标签页，剩下 3 个永久残留。
test('孤儿账本：并发记账不丢条目，重连后逐个清理', async (t) => {
  const { api, engine, storage } = await setup(t);
  await Promise.all([1, 2, 3, 4].map((i) => engine.rememberTab(`inv${i}`, 100 + i)));
  const { orphanTabs } = await storage.get(['orphanTabs']);
  assert.equal(Object.keys(orphanTabs).length, 4, `账本丢条目：${JSON.stringify(orphanTabs)}`);

  await engine.cleanupOrphans();
  assert.deepEqual(api.calls.removed.sort(), [101, 102, 103, 104]);
  const after = await storage.get(['orphanTabs']);
  assert.deepEqual(after.orphanTabs, {});
});

test('孤儿账本：清理只删已清理的条目，期间新记的保留', async (t) => {
  const { engine, storage } = await setup(t);
  await engine.rememberTab('old', 200);
  const cleanup = engine.cleanupOrphans();
  await engine.rememberTab('new', 201); // 清理进行中又有新调用开页
  await cleanup;
  const { orphanTabs } = await storage.get(['orphanTabs']);
  assert.deepEqual(orphanTabs, { new: 201 });
});

// 实测症状：宿主 `stop` 时正好有调用在跑，扩展 5 秒后重连，重连清理把"还在跑的那一页"
// 当成孤儿关掉，脚本当场炸成 SCRIPT_ERROR "An unexpected error occurred"——调用方拿到的
// 是"脚本自己出错了"，跟"用户停了宿主"完全不是一回事。孤儿 = 没有活着的调用认领的页。
test('孤儿清理：正在执行的调用，它的页不是孤儿', async (t) => {
  const { api, engine, storage } = await setup(t, { executeImpl: () => new Promise(() => {}) });
  const running = engine.handleInvoke({ id: 'inv-live', name: 'get-item', params: { id: 'a1' } });
  while (api.calls.executed.length === 0) await new Promise((r) => setTimeout(r, 5));

  api.calls.removed.length = 0;
  await engine.cleanupOrphans();

  assert.deepEqual(api.calls.removed, [], '在途调用的页被当成孤儿关了');
  const { orphanTabs } = await storage.get(['orphanTabs']);
  assert.deepEqual(orphanTabs, { 'inv-live': 1 }, '账本条目必须留着，等它自己收尾时再删');
  void running; // 永不 settle：本用例只关心清理阶段
});

test('执行超时 → TIMEOUT，仍关页', async (t) => {
  const { api, channel, engine } = await setup(t, { executeImpl: () => new Promise(() => {}) });
  await engine.handleInvoke({ id: 'inv5', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].code, 'TIMEOUT');
  assert.deepEqual(api.calls.removed, [1]);
});

test('超大结果 → RESULT_TOO_LARGE', async (t) => {
  const { channel, engine } = await setup(t, { executeImpl: async () => [{ result: 'x'.repeat(1024 * 1024 + 1) }] });
  await engine.handleInvoke({ id: 'inv6', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].code, 'RESULT_TOO_LARGE');
  // 被拒收的结果也要留下大小：用户问"为什么失败"，答案就是这个数字
  assert.ok(channel.sent[0].bytes > 1024 * 1024, `bytes=${channel.sent[0].bytes}`);
});

test('孤儿 tab：执行中崩溃遗留记账，cleanupOrphans 清理', async (t) => {
  const { engine, storage, api } = await setup(t);
  await storage.set({ orphanTabs: { old1: 99 } });
  api.calls.removed.length = 0;
  await engine.cleanupOrphans();
  const { orphanTabs } = await storage.get(['orphanTabs']);
  assert.deepEqual(orphanTabs, {});
});

// ===== 兼容性断言（ADR-0018）=====
// 脚本体可以是 { assertCompatible?, run }：断言通过（严格 === true）才运行主体。
// 未通过一律 PAGE_INCOMPATIBLE，和脚本自己抛错的 SCRIPT_ERROR 分开。

test('兼容性断言：通过后才运行主体，params 与 this 都能拿到', async (t) => {
  const doc = { title: 'T', querySelector: (sel) => (sel === 'h1.title' ? { textContent: 'A1' } : null) };
  const source = scriptWithBody(`({
    assertCompatible(params) {
      return params.id === 'a1' && typeof this.run === 'function' && document.querySelector('h1.title') !== null;
    },
    run(params) {
      return { id: params.id, title: document.title, fromEntry: typeof this.assertCompatible === 'function' };
    },
  })`);
  const { api, channel, engine } = await setup(t, { executeImpl: runInPage({ document: doc }) }, source);
  await engine.handleInvoke({ id: 'invOk', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].type, 'result', `实际：${JSON.stringify(channel.sent[0])}`);
  assert.deepEqual(channel.sent[0].result, { id: 'a1', title: 'T', fromEntry: true });
  assert.equal(api.calls.created.length, 1);
  assert.equal(api.calls.executed.length, 1);
  assert.deepEqual(api.calls.removed, [1]);
});

test('兼容性断言：可以是 async，轮询等待懒加载节点后返回 true', async (t) => {
  let hits = 0;
  const doc = {
    title: 'T',
    querySelector() { hits++; return hits >= 3 ? { textContent: 'late' } : null; },
  };
  const source = scriptWithBody(`({
    async assertCompatible() {
      for (let i = 0; i < 10; i++) {
        if (document.querySelector('#late')) return true;
        await new Promise((r) => setTimeout(r, 5));
      }
      return false;
    },
    run(params) { return { id: params.id, title: document.title }; },
  })`);
  const { channel, engine } = await setup(t, { executeImpl: runInPage({ document: doc }) }, source);
  await engine.handleInvoke({ id: 'invAsync', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].type, 'result', `实际：${JSON.stringify(channel.sent[0])}`);
  assert.deepEqual(channel.sent[0].result, { id: 'a1', title: 'T' });
});

test('对象形态：省略 assertCompatible 等价于直接运行 run', async (t) => {
  const source = scriptWithBody(`({
    run(params) { return { id: params.id, title: document.title }; },
  })`);
  const { channel, engine } = await setup(t, { executeImpl: runInPage({ document: { title: 'T' } }) }, source);
  await engine.handleInvoke({ id: 'invNoAssert', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].type, 'result', `实际：${JSON.stringify(channel.sent[0])}`);
  assert.deepEqual(channel.sent[0].result, { id: 'a1', title: 'T' });
});

test('函数形态旧脚本完全兼容（等价于只有 run）', async (t) => {
  const { channel, engine } = await setup(t, { executeImpl: runInPage({ document: { title: '旧脚本' } }) });
  await engine.handleInvoke({ id: 'invLegacy', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].type, 'result', `实际：${JSON.stringify(channel.sent[0])}`);
  assert.deepEqual(channel.sent[0].result, { id: 'a1', title: '旧脚本' });
});

// 只有严格 === true 才算通过；其余返回值一律未通过，并客观写出实际返回了什么。
const NOT_TRUE = [
  ['返回 false', 'false', '兼容性断言未通过（返回 false）'],
  ['返回 undefined（忘了 return true）', 'undefined', '兼容性断言未通过（返回 undefined）'],
  ['返回非布尔值', '"ok"', '兼容性断言未通过（返回 "ok"）'],
  ['返回 null', 'null', '兼容性断言未通过（返回 null）'],
  ['返回 0', '0', '兼容性断言未通过（返回 0）'],
  ['返回对象', '({ a: 1 })', '兼容性断言未通过（返回 {"a":1}）'],
];
for (const [label, expr, expected] of NOT_TRUE) {
  test(`兼容性断言未通过：${label} → PAGE_INCOMPATIBLE，主体不执行`, async (t) => {
    const doc = { title: 'T' };
    const source = scriptWithBody(`({
      assertCompatible: () => (${expr}),
      run: (params) => { document.ran = true; return { id: params.id, title: document.title }; },
    })`);
    const { api, channel, engine } = await setup(t, { executeImpl: runInPage({ document: doc }) }, source);
    await engine.handleInvoke({ id: 'invNotTrue', name: 'get-item', params: { id: 'a1' } });
    assert.equal(channel.sent[0].type, 'error', `实际：${JSON.stringify(channel.sent[0])}`);
    assert.equal(channel.sent[0].code, 'PAGE_INCOMPATIBLE');
    assert.equal(channel.sent[0].message, expected);
    assert.equal(doc.ran, undefined, '断言未通过时主体不得执行');
    assert.deepEqual(api.calls.removed, [1]);
  });
}

test('兼容性断言抛出 Error：用其 message 作为原因', async (t) => {
  const source = scriptWithBody(`({
    assertCompatible() { throw new Error('页面缺少 h1.title'); },
    run: () => ({ id: 'a1' }),
  })`);
  const { channel, engine } = await setup(t, { executeImpl: runInPage() }, source);
  await engine.handleInvoke({ id: 'invThrowError', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].code, 'PAGE_INCOMPATIBLE');
  assert.equal(channel.sent[0].message, '页面缺少 h1.title');
});

test('兼容性断言抛出空 message 的 Error：客观说明未通过，不编原因', async (t) => {
  for (const code of ["throw new Error('')", "throw new Error('   ')"]) {
    const source = scriptWithBody(`({
      assertCompatible() { ${code}; },
      run: () => ({ id: 'a1' }),
    })`);
    const { channel, engine } = await setup(t, { executeImpl: runInPage() }, source);
    await engine.handleInvoke({ id: 'invEmptyError', name: 'get-item', params: { id: 'a1' } });
    assert.equal(channel.sent[0].code, 'PAGE_INCOMPATIBLE');
    assert.equal(channel.sent[0].message, '兼容性断言未通过（抛出了 Error，但没有 message）');
  }
});

test('兼容性断言抛出非 Error 值：客观说明未通过并附上抛出值', async (t) => {
  const cases = [
    ["throw 'boom'", '兼容性断言未通过（抛出了 "boom"）'],
    ['throw 42', '兼容性断言未通过（抛出了 42）'],
    ['throw undefined', '兼容性断言未通过（抛出了 undefined）'],
  ];
  for (const [code, expected] of cases) {
    const source = scriptWithBody(`({
      assertCompatible() { ${code}; },
      run: () => ({ id: 'a1' }),
    })`);
    const { channel, engine } = await setup(t, { executeImpl: runInPage() }, source);
    await engine.handleInvoke({ id: 'invThrowValue', name: 'get-item', params: { id: 'a1' } });
    assert.equal(channel.sent[0].code, 'PAGE_INCOMPATIBLE');
    assert.equal(channel.sent[0].message, expected);
  }
});

test('兼容性断言返回循环引用对象：说明文字不崩（不直接 JSON.stringify）', async (t) => {
  const source = scriptWithBody(`({
    assertCompatible() { const o = {}; o.self = o; return o; },
    run: () => ({ id: 'a1' }),
  })`);
  const { channel, engine } = await setup(t, { executeImpl: runInPage() }, source);
  await engine.handleInvoke({ id: 'invCircular', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].code, 'PAGE_INCOMPATIBLE');
  assert.equal(channel.sent[0].message, '兼容性断言未通过（返回 object）');
});

// 入口形态错误是"脚本写错了"（SCRIPT_ERROR），不是页面不兼容。
const BAD_ENTRY = [
  ['不是函数也不是对象', '42', /必须求值为函数，或 \{ assertCompatible, run \} 对象/, /实际是 42/],
  ['对象是 null', 'null', /必须求值为函数，或 \{ assertCompatible, run \} 对象/, /实际是 null/],
  ['对象缺少 run', '({ assertCompatible: () => true })', /run 缺失/],
  ['run 不是函数', '({ run: "x" })', /run 必须是函数，实际是 "x"/],
  ['assertCompatible 不是函数', '({ assertCompatible: true, run: () => 1 })', /assertCompatible 必须是函数，实际是 true/],
];
for (const [label, body, ...patterns] of BAD_ENTRY) {
  test(`入口形态错误：${label} → SCRIPT_ERROR 并说明实际形态`, async (t) => {
    const source = scriptWithBody(body);
    const { api, channel, engine } = await setup(t, { executeImpl: runInPage() }, source);
    await engine.handleInvoke({ id: 'invBadEntry', name: 'get-item', params: { id: 'a1' } });
    assert.equal(channel.sent[0].type, 'error', `实际：${JSON.stringify(channel.sent[0])}`);
    assert.equal(channel.sent[0].code, 'SCRIPT_ERROR');
    for (const re of patterns) assert.match(channel.sent[0].message, re);
    assert.deepEqual(api.calls.removed, [1]);
  });
}

test('兼容性断言等待耗尽共享 @timeout → TIMEOUT（不是 PAGE_INCOMPATIBLE）', async (t) => {
  const source = scriptWithBody(`({
    assertCompatible: () => new Promise(() => {}),
    run: () => ({ id: 'a1' }),
  })`).replace('@timeout 2', '@timeout 1');
  const { api, channel, engine } = await setup(t, { executeImpl: runInPage() }, source);
  await engine.handleInvoke({ id: 'invAssertTimeout', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].code, 'TIMEOUT');
  assert.deepEqual(api.calls.removed, [1]);
});

test('兼容性断言期间页面导航提交 → SCRIPT_ERROR，message 带新地址', async (t) => {
  const source = scriptWithBody(`({
    assertCompatible: () => new Promise(() => {}),
    run: () => ({ id: 'a1' }),
  })`);
  // 导航后执行上下文销毁，execute 的 Promise 永不 settle
  const { api, channel, engine } = await setup(t, { executeImpl: () => new Promise(() => {}) }, source);
  const running = engine.handleInvoke({ id: 'invAssertNav', name: 'get-item', params: { id: 'a1' } });
  while (api.calls.executed.length === 0) await new Promise((r) => setTimeout(r, 5));
  api.emitCommitted({ tabId: 1, url: 'https://example.com/login', timeStamp: Date.now() });
  await running;
  assert.equal(channel.sent[0].code, 'SCRIPT_ERROR');
  assert.match(channel.sent[0].message, /导航/);
  assert.match(channel.sent[0].message, /当前地址 https:\/\/example\.com\/login/);
  assert.deepEqual(api.calls.removed, [1]);
});

// Chrome 对 async 脚本的 Promise rejection 只返回空 result、不填 error（实测）；
// 包裹脚本必须把成功与失败都变成 resolved 的包络对象，失败才不会在 Chrome 上变成 ok:true/null。
test('包裹脚本的失败也是 resolved 包络：不依赖浏览器的 async rejection 上报', async (t) => {
  const source = scriptWithBody(`({
    assertCompatible() { return false; },
    run() { return { ran: true }; },
  })`);
  const { store } = await setup(t, {}, source);
  const [script] = await store.list();
  const engine = new ExecutionEngine({ api: {}, store, channel: {} });
  const code = engine.wrapScript(script, { id: 'a1' });
  const env = await new Function('document', 'location', 'code', 'return eval(code);')(
    { title: 'T' },
    { href: 'https://example.com/items/a1', protocol: 'https:', hostname: 'example.com', pathname: '/items/a1', search: '' },
    code,
  );
  assert.equal(env.__agsEnvelope, 'error');
  assert.match(env.error, /^__AGENTSCRIPT_PAGE_INCOMPATIBLE__兼容性断言未通过（返回 false）$/);
});
// ===== 网络权限（ADR-0021）：同源边界 + @methods 白名单 =====

test('网络权限：同源 GET 放行，请求原样交给页面 fetch', async (t) => {
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET' });
    return { ok: true };
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const source = scriptWithBody(`async () => { const r = await fetch('/api/data'); return { ok: r.ok }; }`);
  const { channel, engine } = await setup(t, { executeImpl: runInPage() }, source);
  await engine.handleInvoke({ id: 'invNetOk', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].type, 'result', `实际：${JSON.stringify(channel.sent[0])}`);
  assert.deepEqual(channel.sent[0].result, { ok: true });
  assert.deepEqual(calls, [{ url: '/api/data', method: 'GET' }]);
});

test('网络权限：跨域请求拒绝，@methods 默认不放行 POST、声明后按白名单放行', async (t) => {
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET' });
    return { ok: true };
  };
  t.after(() => { globalThis.fetch = origFetch; });

  // 跨域（含同主机不同端口）：PERMISSION_DENIED，且不会到达页面 fetch
  for (const url of ['https://other.example/x', 'https://example.com:8443/x']) {
    const source = scriptWithBody(`async () => { await fetch('${url}'); return { ok: true }; }`);
    const { channel, engine } = await setup(t, { executeImpl: runInPage() }, source);
    await engine.handleInvoke({ id: 'invCross', name: 'get-item', params: { id: 'a1' } });
    assert.equal(channel.sent[0].type, 'error', `实际：${JSON.stringify(channel.sent[0])}`);
    assert.equal(channel.sent[0].code, 'PERMISSION_DENIED');
    assert.match(channel.sent[0].message, /跨域/);
  }

  // 默认 @methods 只有 GET/HEAD：POST 拒绝
  {
    const source = scriptWithBody(`async () => { await fetch('/api', { method: 'POST', body: 'x' }); return { ok: true }; }`);
    const { channel, engine } = await setup(t, { executeImpl: runInPage() }, source);
    await engine.handleInvoke({ id: 'invPostDenied', name: 'get-item', params: { id: 'a1' } });
    assert.equal(channel.sent[0].code, 'PERMISSION_DENIED');
    assert.match(channel.sent[0].message, /POST/);
    assert.match(channel.sent[0].message, /@methods/);
  }
  assert.equal(calls.length, 0, '被拒绝的请求不得到达页面 fetch');

  // 声明 @methods POST, GET 后 POST 放行
  {
    const source = scriptWithMeta(['// @methods POST, GET'],
      `async () => { const r = await fetch('/api', { method: 'post', body: 'x' }); return { ok: r.ok }; }`);
    const { channel, engine } = await setup(t, { executeImpl: runInPage() }, source);
    await engine.handleInvoke({ id: 'invPostOk', name: 'get-item', params: { id: 'a1' } });
    assert.equal(channel.sent[0].type, 'result', `实际：${JSON.stringify(channel.sent[0])}`);
    assert.deepEqual(channel.sent[0].result, { ok: true });
  }
  assert.deepEqual(calls, [{ url: '/api', method: 'post' }]);

  // 声明即白名单：只声明 POST 时，GET 也不放行（默认的 GET/HEAD 被替换掉）
  {
    const source = scriptWithMeta(['// @methods POST'],
      `async () => { await fetch('/api'); return { ok: true }; }`);
    const { channel, engine } = await setup(t, { executeImpl: runInPage() }, source);
    await engine.handleInvoke({ id: 'invGetDenied', name: 'get-item', params: { id: 'a1' } });
    assert.equal(channel.sent[0].code, 'PERMISSION_DENIED');
    assert.match(channel.sent[0].message, /GET/);
  }
});

test('网络权限守卫覆盖 XHR / sendBeacon / WebSocket / EventSource / 表单提交', async (t) => {
  const saved = {};
  for (const name of ['XMLHttpRequest', 'WebSocket', 'EventSource', 'HTMLFormElement']) {
    saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
  }
  saved.navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  t.after(() => {
    for (const [name, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete globalThis[name];
    }
  });

  const opened = [];
  globalThis.XMLHttpRequest = class FakeXHR { open(method, url) { opened.push(['XHR', method, url]); } };
  globalThis.WebSocket = class FakeWS { constructor(url) { this.url = url; opened.push(['WS', url]); } };
  globalThis.EventSource = class FakeES { constructor(url) { this.url = url; opened.push(['ES', url]); } };
  globalThis.HTMLFormElement = class FakeForm {
    constructor() { this.action = ''; this.method = 'get'; this.submitted = false; }
    submit() { this.submitted = true; opened.push(['FORM', this.action, this.method]); }
    requestSubmit() { this.submitted = true; opened.push(['FORM', this.action, this.method]); }
  };
  const beaconHost = {
    sendBeacon(url) { opened.push(['BEACON', url]); return true; },
  };
  Object.defineProperty(globalThis, 'navigator', { value: Object.create(beaconHost), configurable: true, writable: true });

  const source = scriptWithBody(`async (params) => {
  if (params.id === 'xhr-ok') { const x = new XMLHttpRequest(); x.open('GET', '/api'); return { visited: true }; }
  if (params.id === 'ws-ok') { const w = new WebSocket('wss://example.com/ws'); return { url: w.url }; }
  if (params.id === 'xhr') new XMLHttpRequest().open('GET', 'https://other.example/x');
  if (params.id === 'beacon') navigator.sendBeacon('https://other.example/x', 'x');
  if (params.id === 'ws') new WebSocket('wss://other.example/x');
  if (params.id === 'es') new EventSource('https://other.example/x');
  if (params.id === 'form') { const f = new HTMLFormElement(); f.action = 'https://other.example/x'; f.method = 'get'; f.submit(); }
  if (params.id === 'form-post') { const f = new HTMLFormElement(); f.action = 'https://example.com/api'; f.method = 'post'; f.submit(); }
  return { visited: true };
}`);
  const { channel, engine } = await setup(t, { executeImpl: runInPage() }, source);

  // 同源放行路径：包装后的入口仍把调用交给原实现
  await engine.handleInvoke({ id: 'invXhrOk', name: 'get-item', params: { id: 'xhr-ok' } });
  assert.deepEqual(channel.sent[0].result, { visited: true });
  assert.deepEqual(opened[0], ['XHR', 'GET', '/api']);
  await engine.handleInvoke({ id: 'invWsOk', name: 'get-item', params: { id: 'ws-ok' } });
  assert.deepEqual(channel.sent[1].result, { url: 'wss://example.com/ws' });
  assert.deepEqual(opened[1], ['WS', 'wss://example.com/ws']);
  const openedBeforeDenied = opened.length;

  for (const id of ['xhr', 'beacon', 'ws', 'es', 'form', 'form-post']) {
    await engine.handleInvoke({ id: `inv-${id}`, name: 'get-item', params: { id } });
  }
  const denied = channel.sent.slice(2);
  assert.equal(denied.length, 6);
  for (const msg of denied) {
    assert.equal(msg.type, 'error', `实际：${JSON.stringify(msg)}`);
    assert.equal(msg.code, 'PERMISSION_DENIED');
  }
  for (const msg of denied.slice(0, 5)) assert.match(msg.message, /跨域/);
  assert.match(denied[5].message, /POST/);
  assert.match(denied[5].message, /@methods/);
  assert.equal(opened.length, openedBeforeDenied, '被拒绝的请求不得到达原实现');
});

// ===== 取消与硬终止（ADR-0020）=====

test('取消执行中调用：关页、清导航监听，等页面关闭后以 INVOCATION_CANCELLED 结算', async (t) => {
  const { api, channel, engine } = await setup(t, { executeImpl: () => new Promise(() => {}) });
  const removedAtSend = [];
  const orig = channel.sendError;
  channel.sendError = (...args) => { removedAtSend.push(api.calls.removed.length); orig(...args); };

  const running = engine.handleInvoke({ id: 'invCancel', name: 'get-item', params: { id: 'a1' } });
  while (api.calls.executed.length === 0) await new Promise((r) => setTimeout(r, 5));
  assert.equal(api.committedListenerCount(), 1);

  assert.equal(await engine.cancel('nope'), false, '不存在的调用返回 false');
  assert.equal(await engine.cancel('invCancel', { reason: 'cancelled' }), true);
  await running;

  assert.equal(channel.sent.length, 1, '引擎自己关页触发 onRemoved 不得再补一条 PAGE_CLOSED');
  assert.deepEqual(api.calls.removed, [1]);
  assert.equal(api.committedListenerCount(), 0);
  assert.deepEqual(removedAtSend, [1], '必须等临时页关闭后再结算 INVOCATION_CANCELLED');
  assert.equal(channel.sent[0].type, 'error');
  assert.equal(channel.sent[0].code, 'INVOCATION_CANCELLED');
  assert.match(channel.sent[0].message, /页面已强制关闭/);
  assert.deepEqual(engine.queueSnapshot(), []);
});

test('宿主超时/停止触发的取消：同样硬终止并关页，但不另发结果或错误', async (t) => {
  const { api, channel, engine } = await setup(t, { executeImpl: () => new Promise(() => {}) });
  const running = engine.handleInvoke({ id: 'invTimeoutCancel', name: 'get-item', params: { id: 'a1' } });
  while (api.calls.executed.length === 0) await new Promise((r) => setTimeout(r, 5));

  assert.equal(await engine.cancel('invTimeoutCancel', { reason: 'timeout' }), true);
  await running;
  assert.deepEqual(channel.sent, [], '宿主已按 TIMEOUT/EXECUTOR_OFFLINE 收场，执行器不得再发结果');
  assert.deepEqual(api.calls.removed, [1]);
  assert.equal(api.committedListenerCount(), 0);
});

test('加载阶段取消：不等 @timeout，立刻关页并以 INVOCATION_CANCELLED 结算', async (t) => {
  const { api, channel, engine } = await setup(t, { loadStatus: 'loading' });
  const started = Date.now();
  const running = engine.handleInvoke({ id: 'invLoadCancel', name: 'get-item', params: { id: 'a1' } });
  while (api.calls.created.length === 0) await new Promise((r) => setTimeout(r, 5));
  assert.equal(api.calls.executed.length, 0);

  assert.equal(await engine.cancel('invLoadCancel', { reason: 'cancelled' }), true);
  await running;
  assert.ok(Date.now() - started < 1500, `不应等到 @timeout（2s），实际 ${Date.now() - started}ms`);
  assert.deepEqual(api.calls.removed, [1]);
  assert.equal(channel.sent[0].code, 'INVOCATION_CANCELLED');
});

test('宿主会话丢失：terminateAll 硬终止全部活跃调用，不发结算', async (t) => {
  const { api, channel, engine } = await setup(t, { executeImpl: () => new Promise(() => {}) });
  const a = engine.handleInvoke({ id: 'inv-t1', name: 'get-item', params: { id: 'a1' } });
  const b = engine.handleInvoke({ id: 'inv-t2', name: 'get-item', params: { id: 'a2' } });
  while (api.calls.executed.length < 2) await new Promise((r) => setTimeout(r, 5));

  const ids = await engine.terminateAll();
  await Promise.all([a, b]);
  assert.deepEqual(ids.sort(), ['inv-t1', 'inv-t2']);
  assert.deepEqual(channel.sent, []);
  assert.deepEqual([...api.calls.removed].sort(), [1, 2]);
  assert.equal(api.committedListenerCount(), 0);
  assert.deepEqual(engine.queueSnapshot(), []);
});

// ===== 执行期间临时页被关闭（PAGE_CLOSED，L1）=====

test('执行中用户关闭临时页：立刻以 PAGE_CLOSED 结算，不等 @timeout', async (t) => {
  const { api, channel, engine } = await setup(t, { executeImpl: () => new Promise(() => {}) });
  const started = Date.now();
  const running = engine.handleInvoke({ id: 'invClosed', name: 'get-item', params: { id: 'a1' } });
  while (api.calls.executed.length === 0) await new Promise((r) => setTimeout(r, 5));

  api.emitRemoved(1);
  await running;

  assert.ok(Date.now() - started < 1500, `不应等到 @timeout（2s），实际 ${Date.now() - started}ms`);
  assert.equal(channel.sent.length, 1);
  assert.equal(channel.sent[0].type, 'error');
  assert.equal(channel.sent[0].code, 'PAGE_CLOSED');
  assert.match(channel.sent[0].message, /临时页面被关闭/);
  assert.match(channel.sent[0].message, /标签页/);
  assert.match(channel.sent[0].message, /不会再继续/);
  assert.equal(api.committedListenerCount(), 0, '导航监听要随结算清掉');
  assert.deepEqual(engine.queueSnapshot(), []);
  assert.equal(await engine.cancel('invClosed', { reason: 'cancelled' }), false, '已结算的调用不能再取消出第二条错误');
  assert.equal(channel.sent.length, 1);
});

test('窗口关闭时文案说明是窗口（isWindowClosing 只进 message）', async (t) => {
  const { api, channel, engine } = await setup(t, { executeImpl: () => new Promise(() => {}) });
  const running = engine.handleInvoke({ id: 'invWinClose', name: 'get-item', params: { id: 'a1' } });
  while (api.calls.executed.length === 0) await new Promise((r) => setTimeout(r, 5));

  api.emitRemoved(1, { isWindowClosing: true });
  await running;

  assert.equal(channel.sent.length, 1);
  assert.equal(channel.sent[0].code, 'PAGE_CLOSED');
  assert.match(channel.sent[0].message, /你关了该窗口/);
});

test('加载阶段用户关闭临时页：不注入，立刻 PAGE_CLOSED', async (t) => {
  const { api, channel, engine } = await setup(t, { loadStatus: 'loading' });
  const started = Date.now();
  const running = engine.handleInvoke({ id: 'invLoadClosed', name: 'get-item', params: { id: 'a1' } });
  while (api.calls.created.length === 0) await new Promise((r) => setTimeout(r, 5));
  assert.equal(api.calls.executed.length, 0);

  api.emitRemoved(1);
  await running;

  assert.ok(Date.now() - started < 1500, `不应等到 @timeout（2s），实际 ${Date.now() - started}ms`);
  assert.equal(api.calls.executed.length, 0);
  assert.equal(channel.sent.length, 1);
  assert.equal(channel.sent[0].code, 'PAGE_CLOSED');
});

test('引擎自己关页（成功/失败）不误报 PAGE_CLOSED；重复 onRemoved 不重复结算', async (t) => {
  const { api, channel, engine } = await setup(t);
  await engine.handleInvoke({ id: 'invOk', name: 'get-item', params: { id: 'a1' } });
  assert.deepEqual(channel.sent, [{ type: 'result', id: 'invOk', result: { id: 'a1', title: 'T' } }]);
  assert.equal(engine.handleTabRemoved(1), false, '页面已关/已摘除反查，重复事件忽略');
  assert.equal(channel.sent.length, 1);

  const s2 = await setup(t, { executeImpl: () => new Promise(() => {}) });
  const running = s2.engine.handleInvoke({ id: 'invDup', name: 'get-item', params: { id: 'a1' } });
  while (s2.api.calls.executed.length === 0) await new Promise((r) => setTimeout(r, 5));
  s2.api.emitRemoved(1);
  assert.equal(s2.engine.handleTabRemoved(1), false, '第二次 onRemoved 不得再发一条');
  await running;
  assert.equal(s2.channel.sent.length, 1);
});

test('取消进行中用户又关页：不抢报 PAGE_CLOSED，仍按 INVOCATION_CANCELLED 结算', async (t) => {
  const { api, channel, engine } = await setup(t, { executeImpl: () => new Promise(() => {}) });
  const running = engine.handleInvoke({ id: 'invCancelClosed', name: 'get-item', params: { id: 'a1' } });
  while (api.calls.executed.length === 0) await new Promise((r) => setTimeout(r, 5));

  const cancelling = engine.cancel('invCancelClosed', { reason: 'cancelled' });
  api.emitRemoved(1); // cancel 已置 cancelled、等待 finally 收尾的窗口里用户也关了页
  await cancelling;
  await running;

  assert.equal(channel.sent.length, 1);
  assert.equal(channel.sent[0].code, 'INVOCATION_CANCELLED');
});

test('P3 兜底：Chrome 关页英文错误串映射为 PAGE_CLOSED（execute 抛错 / 返回 error / error 包络）', async (t) => {
  const rejectCase = await setup(t, {
    executeImpl: async () => { throw new Error('No tab with id: 42.'); },
  });
  await rejectCase.engine.handleInvoke({ id: 'invGone1', name: 'get-item', params: { id: 'a1' } });
  assert.equal(rejectCase.channel.sent[0].code, 'PAGE_CLOSED');
  assert.match(rejectCase.channel.sent[0].message, /No tab with id/);

  const errorResultCase = await setup(t, {
    executeImpl: async () => [{ error: 'Tab containing frame with ID 0 was removed.' }],
  });
  await errorResultCase.engine.handleInvoke({ id: 'invGone2', name: 'get-item', params: { id: 'a1' } });
  assert.equal(errorResultCase.channel.sent[0].code, 'PAGE_CLOSED');
  assert.match(errorResultCase.channel.sent[0].message, /Tab containing frame with ID 0 was removed/);

  const envelopeCase = await setup(t, {
    executeImpl: async () => [{ result: { __agsEnvelope: 'error', error: 'No tab with id: 7' } }],
  });
  await envelopeCase.engine.handleInvoke({ id: 'invGone3', name: 'get-item', params: { id: 'a1' } });
  assert.equal(envelopeCase.channel.sent[0].code, 'PAGE_CLOSED');
  assert.match(envelopeCase.channel.sent[0].message, /No tab with id: 7/);
});
