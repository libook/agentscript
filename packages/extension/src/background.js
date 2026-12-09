// Service Worker：通道客户端 + 执行引擎 + alarms 保活/重连（MV3）。
import { ChannelClient, detectBrowser } from './channel.js';
import { ScriptStore } from './store.js';
import { ExecutionEngine } from './engine.js';
import { DEFAULT_PORT, DEFAULT_CONCURRENCY } from './protocol.js';
import { checkInstallable, installBannerPlan, isAgentScriptUrl } from './direct-install.js';
import { InvocationLog } from './invocation-log.js';

const api = globalThis.browser ?? globalThis.chrome;
const storage = {
  async get(keys) { return api.storage.local.get(keys); },
  async set(obj) { return api.storage.local.set(obj); },
  async remove(keys) { return api.storage.local.remove(keys); },
};

const store = new ScriptStore(storage);
// 调用记录（ADR-0010）：写入口只在这里，脚本拿不到扩展 API，也就改不动它。
const invocationLog = new InvocationLog(storage, { getExecutor: () => channel.executorName });
let engine;

const channel = new ChannelClient({
  port: DEFAULT_PORT,
  storage,
  browser: detectBrowser(),
  invocationLog,
  onInvoke: (msg) => engine.handleInvoke(msg),
  onStatus: (s) => {
    api.action?.setBadgeText?.({ text: s === 'online' ? '' : '!' });
    if (s === 'online') engine.cleanupOrphans(); // 重连后清理孤儿 tab（ADR-0002）
  },
  logger: (m) => console.log('[agentscript]', m),
});
engine = new ExecutionEngine({ api, store, channel, logger: (m) => console.log('[agentscript]', m) });
channel.onQueryCapabilities = (req) => store.capabilitySummaries({ includeDisabled: req?.includeDisabled === true });

async function refreshCapabilities() {
  const caps = await store.capabilitySummaries();
  const { concurrency = DEFAULT_CONCURRENCY } = await storage.get(['concurrency']);
  channel.setCapabilities(caps, concurrency);
}

// 保活 + 断线兜底重连：alarms 每 25s 唤醒 SW。
// 这条兜底是最后一根线——事件页/Service Worker 被挂起时，重连定时器会跟着蒸发，
// 只有 alarm 能把它叫醒，所以"该连却没连"的每种状态都必须在这里覆盖到。
api.alarms.create('keepalive', { periodInMinutes: 0.4 });
api.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'keepalive') return;
  if (channel.needsConnection()) {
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
      // 清空记录走后台：写操作只在这一个上下文里排队，选项页直接删会和追加撞车
      case 'log_clear': await invocationLog.clear(); sendResponse({ ok: true }); break;
      // 横幅按钮：另开一页走安装流程，不劫持用户正在看的源码页
      case 'install_from_url':
        await api.tabs.create({ url: api.runtime.getURL('options.html#install') });
        sendResponse({ ok: true });
        break;
      default: sendResponse({ ok: false });
    }
  })();
  return true; // async sendResponse
});

// ---- 直达安装（ADR-0009）----
// 只在"标签页的文档加载完成 + URL 路径以 .agent.js 结尾"时探针，探针看的是浏览器
// 实际解析出来的类型（document.contentType），而不是响应头或 URL 长相。
const detected = new Set(); // `${tabId}|${url}`：SPA 的 pushState 会让同一个 URL 反复回调

api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // 一开始导航就忘掉这个标签页——同一份脚本在同一个标签页里被再次打开时，理应
  // 重新判定一次。只按 tabId+url 记账、直到关标签页才清，会让"第二次点同一个链接"
  // 彻底没反应，而用户只会以为扩展坏了。
  if (changeInfo.status === 'loading' || changeInfo.url) forgetTab(tabId);
  if (changeInfo.status !== 'complete') return;
  // 先信 changeInfo.url：它只在"这次导航换了 URL"时出现，必然是新的；
  // tab.url 在少数时序下会慢一拍还是上一页，那会让本该判定的地址被静默跳过。
  const url = changeInfo.url ?? tab?.url;
  if (!url || !isAgentScriptUrl(url)) return;
  detectInstall(tabId, url).catch(() => {});
});
function forgetTab(tabId) {
  for (const key of detected) if (key.startsWith(`${tabId}|`)) detected.delete(key);
}
api.tabs.onRemoved.addListener(forgetTab);

async function detectInstall(tabId, url) {
  const key = `${tabId}|${url}`;
  if (detected.has(key)) return;
  detected.add(key); // 先占位：同一 URL 的重复 'complete' 事件不该探两遍
  let probe;
  try {
    const [res] = await api.scripting.executeScript({ target: { tabId }, func: readRenderedDocument });
    probe = res?.result;
  } catch {
    return; // PDF 查看器、file://、被策略禁止：一律静默，不打扰
  }
  const verdict = checkInstallable({ url, contentType: probe?.contentType, text: probe?.text ?? '' });
  const plan = installBannerPlan(verdict);
  if (!plan.show) return;
  if (plan.installable) await storage.set({ pendingInstall: { url, source: probe.text, at: Date.now() } });
  try {
    await injectBanner(tabId, plan.text ?? null);
  } catch (e) {
    // 注入失败不是"这里没有脚本"，而是"这次没试成"：撤掉占位，让下一次事件还能再来
    detected.delete(key);
    if (plan.installable) await storage.remove(['pendingInstall']); // 别留一份没横幅的暂存
    console.warn('[agentscript] 安装横幅注入失败：', url, e?.message ?? e);
  }
}

// 纯文本文档（浏览器把 .agent.js 当文本渲染时就是这种）偶尔在 'complete' 之后还
// 有一小段窗口拿不到可注入的上下文，隔一拍再试一次比直接放弃好。
async function injectBanner(tabId, message) {
  try {
    await api.scripting.executeScript({ target: { tabId }, func: showInstallBanner, args: [message] });
  } catch {
    await new Promise((r) => setTimeout(r, 300));
    await api.scripting.executeScript({ target: { tabId }, func: showInstallBanner, args: [message] });
  }
}

// 注入函数必须自包含（会被序列化到目标页执行），不能引用打包后的模块作用域。
function readRenderedDocument() {
  const body = document.body ?? document.documentElement;
  return {
    contentType: document.contentType,
    text: (body?.innerText ?? '').slice(0, 2 * 1024 * 1024),
  };
}

// message 非空时是"装不了"的说明条：同样一条横幅，但没有安装按钮——它要解释的是
// 为什么没反应，而不是再给一个点了也没用的入口。
function showInstallBanner(message) {
  const ID = 'agentscript-install-banner';
  if (document.getElementById(ID)) return;
  const ext = globalThis.browser ?? globalThis.chrome;
  const bar = document.createElement('div');
  bar.id = ID;
  Object.assign(bar.style, {
    position: 'fixed', top: '0', left: '0', right: '0', zIndex: '2147483647',
    display: 'flex', alignItems: 'center', gap: '12px',
    padding: '8px 14px', background: message ? '#4a2f12' : '#1f2933', color: '#fff',
    font: '13px/1.6 system-ui, sans-serif', boxShadow: '0 2px 8px rgba(0,0,0,.35)',
  });
  const label = document.createElement('span');
  label.textContent = message ?? '这是 AgentScript 脚本';
  if (message) label.style.color = '#ffd089';
  const open = document.createElement('button');
  if (!message) {
    open.textContent = '查看并安装';
    Object.assign(open.style, {
      padding: '4px 12px', border: '0', borderRadius: '4px',
      background: '#4d9fff', color: '#fff', cursor: 'pointer', font: 'inherit',
    });
    open.onclick = () => {
      try { ext.runtime.sendMessage({ type: 'install_from_url' }); } catch {}
      bar.remove();
    };
  }
  const close = document.createElement('button');
  close.textContent = '✕';
  Object.assign(close.style, {
    marginLeft: 'auto', border: '0', background: 'transparent', color: '#ccc',
    cursor: 'pointer', font: 'inherit', fontSize: '15px',
  });
  close.onclick = () => bar.remove();
  bar.append(...(message ? [label, close] : [label, open, close]));
  document.documentElement.appendChild(bar);
}

// 选项页入口：action 没有 default_popup，点图标即打开选项页；
// 首次安装也自动打开一次，免得用户装完扩展不知道从哪进去装脚本。
api.action?.onClicked?.addListener(() => { api.runtime.openOptionsPage(); });
api.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') api.runtime.openOptionsPage();
});

// 启动：收尾上一轮遗留的在途调用 → 清理孤儿 tab → 刷新能力 → 连接
(async () => {
  const stale = await invocationLog.settleStale(); // 遗留的 pending 一律变 UNKNOWN
  if (stale) console.log(`[agentscript] ${stale} 条调用记录结果为未知（上一轮未收尾）`);
  await engine.cleanupOrphans();
  await refreshCapabilities();
  await channel.start();
})();