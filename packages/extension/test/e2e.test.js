import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeDaemon as createDaemon } from './fake-host.js';
import { ChannelClient, memoryStorage } from '../src/channel.js';
import { ScriptStore } from '../src/store.js';
import { ExecutionEngine } from '../src/engine.js';
import WebSocket from 'ws';

// 全链路（票 06 的自动化部分）：真实宿主 daemon + 真实通道客户端 + 真实脚本仓库 +
// 执行引擎（mock 浏览器 API 模拟页面行为）。覆盖 spec 验收主路径。

const root = path.dirname(fileURLToPath(import.meta.url));
const LIST_SCRIPT = fs.readFileSync(path.join(root, '../../../examples/list-items.agent.js'), 'utf8');
const GET_SCRIPT = fs.readFileSync(path.join(root, '../../../examples/get-item.agent.js'), 'utf8');

class OriginWebSocket extends WebSocket {
  constructor(url) { super(url, { origin: 'chrome-extension://testext' }); }
}

// 模拟站点：list 页返回 3 个条目链接；item 页按 URL 返回标题
function siteApi() {
  const removed = [];
  let nextId = 1;
  const tabs = new Map();
  return {
    removed,
    tabs: {
      async create({ url }) {
        const id = nextId++;
        tabs.set(id, { id, url, status: 'complete' });
        return { id };
      },
      async get(id) { return tabs.get(id); },
      async remove(id) { tabs.delete(id); removed.push(id); },
    },
    userScripts: {
      async execute({ target, js }) {
        const tab = tabs.get(target.tabId);
        // 在 Node 里执行脚本体：提供最小 document mock
        const url = new URL(tab.url);
        const document = {
          title: url.pathname.startsWith('/items/') ? `Item ${url.pathname.split('/')[2]}` : 'Items',
          querySelectorAll(sel) {
            if (url.pathname === '/items' && sel === 'a.item')
              return [1, 2, 3].map((i) => ({ getAttribute: () => `/items/${i}`, textContent: `Item ${i}` }));
            return [];
          },
          querySelector(sel) {
            if (!url.pathname.startsWith('/items/')) return null;
            if (sel === 'h1.title') return { textContent: `Item ${url.pathname.split('/')[2]}` };
            if (sel === '.price') return { textContent: '¥1.00' };
            return null;
          },
        };
        // 注入的代码不再是单个表达式（包裹头是语句），所以按"脚本"执行、取完成值：
        // 与浏览器一致——最后一个表达式的值就是结果。
        const run = new Function('document', 'location', 'code', 'return eval(code);');
        // location 按页面真实形状给：包裹头会读 protocol/hostname/pathname/search
        const location = { href: tab.url, protocol: url.protocol, hostname: url.hostname, pathname: url.pathname, search: url.search };
        const result = await run(document, location, js[0].code);
        return [{ result }];
      },
    },
  };
}

test('端到端：pair → 安装两个脚本 → list → 串联调用（列表产出下游参数）', async (t) => {
  const daemon = await createDaemon({ port: 0, stateDir: null });
  t.after(() => daemon.close());
  const storage = memoryStorage();
  const store = new ScriptStore(storage);
  await store.install(store.prepare(LIST_SCRIPT));
  await store.install(store.prepare(GET_SCRIPT));

  const api = siteApi();
  const client = new ChannelClient({
    port: daemon.port, storage, WebSocketImpl: OriginWebSocket, browser: 'chrome',
    version: JSON.parse(fs.readFileSync(path.join(root, '../package.json'), 'utf8')).version,
    onInvoke: (msg) => engine.handleInvoke(msg),
  });
  const engine = new ExecutionEngine({ api, store, channel: client });
  t.after(() => client.stop());
  client.setCapabilities(await store.capabilitySummaries(), 4);
  await client.start();

  // 配对：用户页面确认 → 扩展认领
  const token = daemon.createPairToken();
  const page = new WebSocket(`ws://127.0.0.1:${daemon.port}/executor`, { origin: `http://127.0.0.1:${daemon.port}` });
  await new Promise((r) => page.on('open', r));
  page.send(JSON.stringify({ type: 'pair', token }));
  await new Promise((r) => page.on('message', r));
  page.close();
  client.claimPairToken(token);
  for (let i = 0; i < 250 && client.state !== 'online'; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(client.state, 'online');

  // list：两个能力可见
  const caps = await daemon.listCapabilities();
  assert.deepEqual(caps.map((c) => c.name).sort(), ['get-item', 'list-items']);

  // 第一步：列表能力
  const listR = await daemon.runCapability('list-items', {});
  assert.equal(listR.ok, true);
  assert.deepEqual(listR.result.ids, ['1', '2', '3']);

  // 第二步：Agent 用列表产出逐个调下游（并行 3 个）
  const results = await Promise.all(listR.result.ids.map((id) => daemon.runCapability('get-item', { id })));
  assert.ok(results.every((r) => r.ok));
  assert.deepEqual(results.map((r) => r.result.title), ['Item 1', 'Item 2', 'Item 3']);

  // 所有临时页面都已关闭
  assert.equal(api.removed.length, 4);
});