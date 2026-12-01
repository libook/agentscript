// Service Worker：通道客户端 + 执行引擎 + alarms 保活/重连（MV3）。
import { ChannelClient, detectBrowser } from './channel.js';
import { ScriptStore } from './store.js';
import { ExecutionEngine } from './engine.js';
import { DEFAULT_PORT, DEFAULT_CONCURRENCY } from './protocol.js';

const api = globalThis.browser ?? globalThis.chrome;
const storage = {
  async get(keys) { return api.storage.local.get(keys); },
  async set(obj) { return api.storage.local.set(obj); },
  async remove(keys) { return api.storage.local.remove(keys); },
};

const store = new ScriptStore(storage);
let engine;

const channel = new ChannelClient({
  port: DEFAULT_PORT,
  storage,
  browser: detectBrowser(),
  onInvoke: (msg) => engine.handleInvoke(msg),
  onStatus: (s) => {
    api.action?.setBadgeText?.({ text: s === 'online' ? '' : '!' });
    if (s === 'online') engine.cleanupOrphans(); // 重连后清理孤儿 tab（ADR-0002）
  },
  logger: (m) => console.log('[agentscript]', m),
});
engine = new ExecutionEngine({ api, store, channel, logger: (m) => console.log('[agentscript]', m) });
channel.onQueryCapabilities = () => store.capabilitySummaries();

async function refreshCapabilities() {
  const caps = await store.capabilitySummaries();
  const { concurrency = DEFAULT_CONCURRENCY } = await storage.get(['concurrency']);
  channel.setCapabilities(caps, concurrency);
}

// 保活 + 断线兜底重连：alarms 每 25s 唤醒 SW
api.alarms.create('keepalive', { periodInMinutes: 0.4 });
api.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'keepalive') return;
  if (channel.state === 'offline_wait' || channel.state === 'idle') {
    const { credential } = await storage.get(['credential']);
    if (credential) channel.connect();
  }
});

// 选项页消息：安装/删除后刷新能力；配对认领；状态查询
api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg.type) {
      case 'refresh': await refreshCapabilities(); sendResponse({ ok: true }); break;
      case 'claim_pair': channel.claimPairToken(msg.token); sendResponse({ ok: true }); break;
      case 'status': sendResponse({ state: channel.state, queue: engine.queueSnapshot() }); break;
      case 'reconnect': channel.retryDelay = 1000; channel.connect(); sendResponse({ ok: true }); break;
      default: sendResponse({ ok: false });
    }
  })();
  return true; // async sendResponse
});

// 选项页入口：action 没有 default_popup，点图标即打开选项页；
// 首次安装也自动打开一次，免得用户装完扩展不知道从哪进去装脚本。
api.action?.onClicked?.addListener(() => { api.runtime.openOptionsPage(); });
api.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') api.runtime.openOptionsPage();
});

// 启动：清理孤儿 tab → 刷新能力 → 连接
(async () => {
  await engine.cleanupOrphans();
  await refreshCapabilities();
  await channel.start();
})();