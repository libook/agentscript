// Service Worker：通道客户端 + 执行引擎 + alarms 保活/重连（MV3）。
import { ChannelClient, detectBrowser } from './channel.js';
import { ScriptStore } from './store.js';
import { ExecutionEngine } from './engine.js';
import { DEFAULT_PORT, DEFAULT_CONCURRENCY, STALE_INVOCATION_OFFLINE_MESSAGE } from './protocol.js';
import { checkInstallable, installBannerPlan, isAgentScriptUrl } from './direct-install.js';
import { InvocationLog } from './invocation-log.js';
import { I18n } from './i18n.js';
import { describeError } from './error-text.js';
import { BANNER_PALETTE } from './banner-palette.js';
import { DebugSnapshotStore } from './debug.js';
import { DevSessionManager, DEV_ALARM } from './dev-session.js';
import { DevCapture } from './dev-capture.js';

const api = globalThis.browser ?? globalThis.chrome;
const storage = {
  async get(keys) { return api.storage.local.get(keys); },
  async set(obj) { return api.storage.local.set(obj); },
  async remove(keys) { return api.storage.local.remove(keys); },
};

const store = new ScriptStore(storage);
// 界面文案（ADR-0012）：横幅是后台注入的，它也得跟随设置页选的语言，而不是浏览器语言。
// 启动时读一次；选项页改语言后会发 ui_lang 消息过来同步。
let i18n = null;
async function loadMessages(lang) {
  const res = await fetch(api.runtime.getURL(`_locales/${lang}/messages.json`));
  if (!res.ok) throw new Error(`locale ${lang}: ${res.status}`);
  return res.json();
}
// 懒初始化 + 共享同一个 Promise：横幅可能比启动流程更早触发（后台唤醒后第一件事
// 就是 tabs.onUpdated），那时 i18n 还是 null，横幅会退化成显示键名。
let i18nReady = null;
function ensureI18n() {
  if (!i18nReady) {
    i18nReady = (async () => {
      const { uiLang = 'auto' } = await storage.get(['uiLang']);
      i18n = await I18n.create({
        load: loadMessages,
        pref: uiLang,
        uiLanguage: api.i18n?.getUILanguage?.() ?? navigator.language,
      });
    })().catch((e) => {
      // 语言文件读不出来绝不能连累通道：i18n 为 null 时横幅退回显示键名，
      // 而启动流程若在这里抛出，channel.start() 就永远不会执行——扩展会整体离线。
      // 同时把 i18nReady 复位，下一次调用还能再试（缓存一个 rejected promise 会永久失败）。
      i18nReady = null;
      console.warn('[agentscript] failed to load UI messages:', e?.message ?? e);
    });
  }
  return i18nReady;
}
// 调用记录（ADR-0010）：写入口只在这里，脚本拿不到扩展 API，也就改不动它。
const invocationLog = new InvocationLog(storage, { getExecutor: () => channel.executorName });
let engine;

const channel = new ChannelClient({
  port: DEFAULT_PORT,
  storage,
  browser: detectBrowser(),
  version: api.runtime.getManifest().version,
  invocationLog,
  onInvoke: (msg) => engine.handleInvoke(msg),
  // 宿主会话丢失（重连到不同会话或宽限到期）：立即终止扩展端执行中调用并记 UNKNOWN（ADR-0020）
  onSessionLost: async () => {
    const ids = await engine.terminateAll();
    for (const id of ids) await channel.settleInvocation(id, { status: 'UNKNOWN' });
  },
  onStatus: (s) => {
    api.action?.setBadgeText?.({ text: s === 'online' ? '' : '!' });
    if (s === 'online') engine.cleanupOrphans(); // 重连后清理孤儿 tab（ADR-0002）
  },
  logger: (m) => console.log('[agentscript]', m),
});
// 调试快照只存扩展内存（storage.session：浏览器会话内跨 SW 挂起可读，重载/浏览器重启即清）
const sessionArea = api.storage?.session ? {
  async get(keys) { return api.storage.session.get(keys); },
  async set(obj) { return api.storage.session.set(obj); },
  async remove(keys) { return api.storage.session.remove(keys); },
} : null;
const debugStore = new DebugSnapshotStore({ area: sessionArea, logger: (m) => console.log('[agentscript]', m) });
// 开发会话（P2.2 / ADR-0028）：会话状态只存 storage.session；采集与交付在 P2.3/P2.4 接入。
function fmtDevRemaining(ms) {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
function devLabels() {
  const tr = (k, subs) => (i18n ? i18n.t(k, subs) : '');
  return {
    bannerTitle: tr('dev_banner_title'),
    bannerOrigin: tr('dev_banner_origin'),
    bannerRemaining: tr('dev_banner_remaining'),
    bannerNetOff: tr('dev_banner_net_off'),
    bannerRemove: tr('dev_banner_remove'),
    bannerStop: tr('dev_banner_stop'),
    bannerExpired: tr('dev_banner_expired'),
    badgeTitle: ({ remainingMs, netAuthorized }) => (i18n
      ? i18n.t('dev_badge_title', { remaining: fmtDevRemaining(remainingMs), net: i18n.t(netAuthorized ? 'dev_net_on' : 'dev_net_off') })
      : 'AgentScript'),
  };
}
// 开发会话采集（P2.3 / ADR-0028）：webRequest 监听必须在后台顶层注册；未授权时
// api.webRequest 为 undefined，注册不能抛错中断后台首跑（授权后需重载/重启生效）。
const devCapture = new DevCapture({
  api, area: sessionArea, browser: channel.browser ?? 'unknown', logger: (m) => console.log('[agentscript]', m),
});
try {
  devCapture.registerNetwork();
} catch (e) {
  console.warn('[agentscript] dev-capture network registration failed:', e?.message ?? e);
}
const devSession = new DevSessionManager({
  api, area: sessionArea, logger: (m) => console.log('[agentscript]', m), labels: devLabels, capture: devCapture,
});
// webRequest 事件唤醒 SW 时由它恢复会话（status 内部会加载/校验并恢复采集缓冲）
devCapture.loadSession = () => devSession.status();
engine = new ExecutionEngine({
  api, store, channel, logger: (m) => console.log('[agentscript]', m), debugStore, browser: channel.browser,
});
channel.onQueryCapabilities = (req) => store.capabilitySummaries({ includeDisabled: req?.includeDisabled === true });
channel.onQuerySource = (id) => store.readInstalledSource(id);
channel.onQueryFind = (req) => store.find({ mode: req?.mode, value: req?.value });
channel.onQueryDebug = (req) => debugStore.handleQuery(req);
channel.onQueryCapture = (req) => devSession.handleCaptureQuery(req);

// CLI 预填审批（`agentscript install <file>`）：待审草稿只存在后台内存里，不落盘。
// 连续推送多份脚本时每份草稿各自保留（按 offerId 索引），互不覆盖——每个批准标签页
// 的 URL 带自己的 offerId，只读取并批准对应的那一份。批准、取消或关闭对应标签页即清除。
const pendingCliOffers = new Map();
// 为审批打开的选项页标签（#cli-install / #install）：批准或拒绝后自动关闭（ADR-0030 Q15）。
// 用户手动打开的选项页不在集合内，不受影响。
const approvalTabs = new Set();
function trackApprovalTab(tab) {
  if (tab && typeof tab.id === 'number') approvalTabs.add(tab.id);
}

function newOfferId() {
  return globalThis.crypto?.randomUUID?.() ?? `offer-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

channel.onOfferInstall = async (msg) => {
  const source = typeof msg.source === 'string' ? msg.source : '';
  let prepared;
  try {
    prepared = store.prepare(source); // 语法/入口形态/元数据/Schema 都在这里拦住
  } catch (e) {
    const error = { code: e?.code ?? 'SYSTEM', message: e?.message ?? String(e) };
    const line = Number(e?.line);
    if (Number.isInteger(line) && line > 0) error.line = line;
    return { ok: false, error };
  }
  const filename = typeof msg.filename === 'string' ? msg.filename : '';
  const size = Number.isFinite(msg.size) ? msg.size : new TextEncoder().encode(source).length;
  const offerId = newOfferId();
  const offer = { offerId, source, filename, size, at: Date.now(), tabId: null };
  pendingCliOffers.set(offerId, offer);
  try {
    const tab = await api.tabs.create({ url: api.runtime.getURL(`options.html#cli-install=${encodeURIComponent(offerId)}`) });
    trackApprovalTab(tab);
    offer.tabId = typeof tab?.id === 'number' ? tab.id : null;
  } catch (e) {
    pendingCliOffers.delete(offerId);
    return { ok: false, error: { code: 'SYSTEM', message: `Could not open the options page: ${e?.message ?? e}` } };
  }
  return { ok: true, id: prepared.id, name: prepared.name, namespace: prepared.namespace ?? null };
};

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
      case 'status': sendResponse({
        state: channel.state, queue: engine.queueSnapshot(), executor: channel.executorName,
        extensionVersion: channel.version, hostVersion: channel.hostVersion,
      }); break;
      // 选项页「任务」标签页：查询宿主排队/执行中调用、取消单个、清空排队（ADR-0020）
      case 'tasks': sendResponse(await channel.listTasks()); break;
      case 'cancel_task': sendResponse(await channel.cancelInvocations(Array.isArray(msg.ids) ? msg.ids : [msg.id])); break;
      case 'clear_queue': sendResponse(await channel.cancelQueued()); break;
      // manual=true：用户主动点「重新连接」，要如实显示"正在连接"并立刻重试，
      // 不能因为还处在宿主停止后的加速重连窗口里就静默跳过（那正是点了没反应的原因）
      case 'reconnect': channel.retryDelay = 1000; channel.connect(true); sendResponse({ ok: true }); break;
      // 清空记录走后台：写操作只在这一个上下文里排队，选项页直接删会和追加撞车
      case 'log_clear': await invocationLog.clear(); sendResponse({ ok: true }); break;
      // 编辑器试跑（P1.4，议题 #19）：当前编辑器内容（含未保存修改）走同一引擎，
      // 不写脚本库、不写调用记录、不经通道/Agent，诊断直接随结果返回编辑器
      case 'editor_trial_run':
        sendResponse(await engine.runTrial({
          id: typeof msg.id === 'string' ? msg.id : null,
          source: typeof msg.source === 'string' ? msg.source : '',
          params: msg.params && typeof msg.params === 'object' ? msg.params : {},
        }));
        break;
      case 'editor_trial_cancel':
        sendResponse(await engine.cancel(String(msg.id), { reason: 'cancelled' }));
        break;
      // 开发会话（P2.2/P2.3，议题 #17 / ADR-0028）：状态查询、开始、停止/清空与页面世界采集消息
      case 'dev_status':
        await ensureI18n();
        sendResponse(await devSession.status());
        break;
      case 'dev_session_start':
        await ensureI18n();
        sendResponse(await devSession.start({ tabId: msg.tabId, durationMs: msg.durationMs, l2Enabled: msg.l2Enabled }));
        break;
      case 'dev_session_stop':
        sendResponse(await devSession.stop('user_stopped'));
        break;
      // 全部清除冻结快照队列（不停止活跃会话，不提供单条删除）
      case 'dev_session_clear':
        sendResponse(await devSession.clearCapture());
        break;
      // 显式「接入此标签页」：把弹窗当前标签加入观测
      case 'dev_session_add_tab':
        sendResponse(await devSession.addTab(msg.tabId));
        break;
      // 每标签横幅上的「移除此标签」：只把该标签移出观测，会话继续
      case 'dev_session_remove_tab':
        sendResponse(await devSession.removeTab(sender && sender.tab ? sender.tab.id : msg.tabId));
        break;
      // 用户点「完成并交给 Agent」：冻结快照、停止采集并结束会话（仅用户 UI 触发）
      case 'dev_session_freeze':
        await ensureI18n();
        sendResponse(await devSession.freeze());
        break;
      // 页顶横幅上的「停止」按钮
      case 'dev_session_stop_ui':
        sendResponse(await devSession.stop('user_stopped'));
        break;
      // 页面主世界 L2 采集记录（经隔离世界桥转发；token/tabId/来源校验在 DevCapture 内）
      case 'dev_session_l2':
        sendResponse(await devCapture.handleL2Message(msg, sender));
        break;
      // 清除凭据（ADR-0013：选项页那边先勾选才可点，这里只负责执行）
      case 'clear_credential':
        await channel.clearCredential();
        sendResponse({ ok: true });
        break;
      // 选项页切了界面语言：横幅在后台注入，得跟着换
      case 'ui_lang':
        await ensureI18n();
        await i18n.setPref(msg.pref);
        sendResponse({ ok: true, lang: i18n.lang });
        break;
      // 横幅按钮：另开一页走安装流程，不劫持用户正在看的源码页
      case 'install_from_url':
        trackApprovalTab(await api.tabs.create({ url: api.runtime.getURL('options.html#install') }));
        sendResponse({ ok: true });
        break;
      // 为审批打开的选项页在批准/拒绝后通知后台关闭自身标签
      case 'approval_done': {
        const tabId = sender && sender.tab ? sender.tab.id : null;
        if (typeof tabId === 'number' && approvalTabs.has(tabId)) {
          approvalTabs.delete(tabId);
          try { await api.tabs.remove(tabId); } catch { /* 标签可能已被用户关闭 */ }
        }
        sendResponse({ ok: true });
        break;
      }
      // CLI 预填审批：选项页读取/清除后台内存里的待审草稿；按 offerId 精确取/清对应的一份
      case 'get_cli_offer': {
        const offerId = typeof msg.offerId === 'string' ? msg.offerId : '';
        // 旧版页面没带 offerId 时退回最新一份（仅为兼容，新页面一律带 offerId）
        const offer = offerId
          ? pendingCliOffers.get(offerId) ?? null
          : [...pendingCliOffers.values()].at(-1) ?? null;
        sendResponse({
          ok: true,
          offer: offer ? { offerId: offer.offerId, source: offer.source, filename: offer.filename, size: offer.size, at: offer.at } : null,
        });
        break;
      }
      case 'clear_cli_offer': {
        const offerId = typeof msg.offerId === 'string' ? msg.offerId : '';
        if (offerId) pendingCliOffers.delete(offerId);
        else pendingCliOffers.clear();
        sendResponse({ ok: true });
        break;
      }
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
  // 开发会话：离开初始同源即结束；同源导航完成后补挂横幅
  if (changeInfo.url) devSession.handleTabUrl(tabId, changeInfo.url).catch(() => {});
  if (changeInfo.status === 'complete') devSession.handleTabComplete(tabId, tab).catch(() => {});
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
api.tabs.onCreated.addListener((tab) => {
  devSession.handleTabCreated(tab).catch(() => {});
});
// 排除列表（storage.local.devExclude）由选项页维护：变化时同步给采集层
try {
  api.storage?.onChanged?.addListener?.((changes, areaName) => {
    if (areaName === 'local' && changes && changes.devExclude) devSession.refreshExcludes().catch(() => {});
  });
} catch { /* storage.onChanged 不可用 */ }
api.tabs.onRemoved.addListener((tabId, removeInfo) => {
  forgetTab(tabId);
  approvalTabs.delete(tabId);
  // 用户直接关掉批准标签页等于放弃：清掉该页对应的待审草稿，避免留在后台内存里
  for (const [id, offer] of pendingCliOffers) {
    if (offer.tabId === tabId) pendingCliOffers.delete(id);
  }
  // 执行期间临时页被关掉（L1）：引擎按 PAGE_CLOSED 即时结算，不等 @timeout；
  // 引擎自关的页已在反查表里摘除，不会误报
  engine?.handleTabRemoved(tabId, removeInfo);
  devSession.handleTabRemoved(tabId).catch(() => {});
});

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
  await ensureI18n();
  if (plan.installable) await storage.set({ pendingInstall: { url, source: probe.text, at: Date.now() } });
  try {
    await injectBanner(tabId, bannerLabels(plan));
  } catch (e) {
    // 注入失败不是"这里没有脚本"，而是"这次没试成"：撤掉占位，让下一次事件还能再来
    detected.delete(key);
    if (plan.installable) await storage.remove(['pendingInstall']); // 别留一份没横幅的暂存
    console.warn('[agentscript] install banner injection failed:', url, e?.message ?? e);
  }
}

// 横幅上要显示的字（ADR-0012）。装不了时按错误码取本地化文案，解析器原文只作兜底——
// 用户读的第一句话不该是中文硬编码的解析器报错。
function bannerLabels(plan) {
  const t = (k, subs) => i18n?.t(k, subs) ?? k;
  let message = t('banner_installable');
  if (!plan.installable) {
    message = plan.reason === 'empty'
      ? t('banner_empty')
      : t('banner_not_installable', { reason: describeError(t, plan.code, plan.detail).text ?? plan.detail });
  }
  return {
    installable: plan.installable,
    message,
    install: t('banner_view_install'),
    dismiss: t('banner_dismiss'),
    palette: BANNER_PALETTE,
  };
}

// 纯文本文档（浏览器把 .agent.js 当文本渲染时就是这种）偶尔在 'complete' 之后还
// 有一小段窗口拿不到可注入的上下文，隔一拍再试一次比直接放弃好。
async function injectBanner(tabId, labels) {
  try {
    await api.scripting.executeScript({ target: { tabId }, func: showInstallBanner, args: [labels] });
  } catch {
    await new Promise((r) => setTimeout(r, 300));
    await api.scripting.executeScript({ target: { tabId }, func: showInstallBanner, args: [labels] });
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

// labels.installable 为假时是"装不了"的说明条：同样一条横幅，但没有安装按钮——
// 它要解释的是为什么没反应，而不是再给一个点了也没用的入口。
// 注入函数必须自包含（会被序列化到目标页执行），不能引用打包后的模块作用域，
// 所以文案与配色都由参数带进来。
function showInstallBanner(labels) {
  const ID = 'agentscript-install-banner';
  if (document.getElementById(ID)) return;
  const ext = globalThis.browser ?? globalThis.chrome;
  const p = labels.palette;
  const bar = document.createElement('div');
  bar.id = ID;
  bar.setAttribute('role', 'status');
  Object.assign(bar.style, {
    position: 'fixed', top: '0', left: '0', right: '0', zIndex: '2147483647',
    display: 'flex', alignItems: 'center', gap: '12px',
    padding: '8px 14px',
    background: labels.installable ? p.surface : p.warn,
    color: p.surfaceText,
    font: '13px/1.6 system-ui, sans-serif', boxShadow: '0 2px 8px rgba(0,0,0,.35)',
  });
  const label = document.createElement('span');
  label.textContent = labels.message;
  if (!labels.installable) label.style.color = p.warnText;
  const close = document.createElement('button');
  close.textContent = '✕';
  close.setAttribute('aria-label', labels.dismiss);
  close.title = labels.dismiss;
  Object.assign(close.style, {
    marginLeft: 'auto', border: '0', background: 'transparent', color: p.dismiss,
    cursor: 'pointer', font: 'inherit', fontSize: '15px',
  });
  close.onclick = () => bar.remove();
  if (labels.installable) {
    const open = document.createElement('button');
    open.textContent = labels.install;
    Object.assign(open.style, {
      padding: '4px 12px', border: '0', borderRadius: '4px',
      background: p.action, color: p.actionText, cursor: 'pointer', font: 'inherit',
    });
    open.onclick = () => {
      try { ext.runtime.sendMessage({ type: 'install_from_url' }); } catch {}
      bar.remove();
    };
    bar.append(label, open, close);
  } else {
    bar.append(label, close);
  }
  document.documentElement.appendChild(bar);
}

// 工具栏入口：action 声明 default_popup（popup.html，开发会话的开启/状态/停止），
// 弹窗里有「打开选项页」按钮；首次安装仍自动打开一次选项页，免得用户不知道从哪进去装脚本。
api.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') api.runtime.openOptionsPage();
});

// 上一轮遗留 pending 调用的收尾错误（STALE_INVOCATION_OFFLINE_MESSAGE）：宿主可能还挂着这些
// 调用在等宽限期。写进 outbox，通道连上（hello_ok 后 flushOutbox）就补交过去；
// 宿主只认仍 pending 的 id，已收场的直接忽略。

// 启动：收尾上一轮遗留的在途调用 → 清理孤儿 tab → 刷新能力 → 连接
(async () => {
  await ensureI18n();
  const stale = await invocationLog.settleStale(); // 遗留的 pending 一律变 UNKNOWN，返回被改的 id
  if (stale.length) console.log(`[agentscript] ${stale.length} invocation(s) left unknown (previous run did not finish)`);
  for (const id of stale) {
    try { await channel.sendError(id, 'EXECUTOR_OFFLINE', STALE_INVOCATION_OFFLINE_MESSAGE); }
    catch (e) { console.warn('[agentscript] failed to queue stale invocation error:', id, e?.message ?? e); }
  }
  await engine.cleanupOrphans();
  await refreshCapabilities();
  await channel.start();
})();