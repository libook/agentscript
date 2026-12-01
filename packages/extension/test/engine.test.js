import { test } from 'node:test';
import assert from 'node:assert/strict';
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

// mock browser API：可编程的 tabs / userScripts
// blankReads：前 N 次 tabs.get 返回 about:blank + complete，模拟"导航尚未提交"的竞态窗口。
function mockApi({ finalUrl, executeImpl, loadStatus = 'complete', blankReads = 0 } = {}) {
  const calls = { created: [], removed: [], executed: [] };
  let nextId = 1;
  const tabs = new Map();
  return {
    calls,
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
      async remove(id) { tabs.delete(id); calls.removed.push(id); },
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
    sendError(id, code, message) { sent.push({ type: 'error', id, code, message }); },
  };
}

async function setup(t, apiOpts) {
  const storage = memoryStorage();
  const store = new ScriptStore(storage);
  const prepared = store.prepare(SOURCE);
  await store.install(prepared);
  const api = mockApi(apiOpts);
  const channel = fakeChannel();
  const engine = new ExecutionEngine({ api, store, channel });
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

test('脚本抛错 → SCRIPT_ERROR，仍关页', async (t) => {
  const { api, channel, engine } = await setup(t, { executeImpl: async () => [{ error: 'boom' }] });
  await engine.handleInvoke({ id: 'inv4', name: 'get-item', params: { id: 'a1' } });
  assert.equal(channel.sent[0].code, 'SCRIPT_ERROR');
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

// 回归：孤儿账本是整块读改写，并发记账若不串行会互相覆盖。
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
});

test('孤儿 tab：执行中崩溃遗留记账，cleanupOrphans 清理', async (t) => {
  const { engine, storage, api } = await setup(t);
  await storage.set({ orphanTabs: { old1: 99 } });
  api.calls.removed.length = 0;
  await engine.cleanupOrphans();
  const { orphanTabs } = await storage.get(['orphanTabs']);
  assert.deepEqual(orphanTabs, {});
});