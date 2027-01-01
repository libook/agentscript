// 选项页：状态区、脚本库、调用记录、设置，以及三个覆盖层（添加脚本、批准卡片、配置包导入）
// 和全屏编辑器。文案一律走 i18n（ADR-0012），颜色与间距走设计令牌（ADR-0011），
// 破坏性操作需要显式意图（ADR-0013）。
import { ScriptStore } from './store.js';
import { groupScripts, formatSubtitle } from './library.js';
import { NEW_SCRIPT_SKELETON, templateSkeleton, isRename, exportFileName } from './editor.js';
import { diagnoseScript } from './script-check.js';
import { diffLines, toHunks, metaDiff, versionUnchanged } from './diff.js';
import { buildPack, packFileName, parsePack, FORMAT_VERSION } from './config-pack.js';
import { parseScriptFiles } from './file-import.js';
import { markDuplicates, setEntrySelected, selectAllEntries, selectNoneEntries } from './batch-approval.js';
import { checkUpdate, updateUrlOf } from './update-check.js';
import { InvocationLog, logFileName } from './invocation-log.js';
import { I18n } from './i18n.js';
import { bcp47, fmtTime, fmtDateTime, fmtDate, fmtRelative, fmtDuration, fmtBytes, localDayKey } from './format.js';
import { describeError, statusTextKey, nextStepKey } from './error-text.js';
import { matchScope, DEFAULT_METHODS } from '@agentscript/core';
import { DEV_NET_PENDING_KEY } from './dev-session.js';
import { EditorView, basicSetup } from 'codemirror';
import { javascript } from '@codemirror/lang-javascript';

const api = globalThis.browser ?? globalThis.chrome;
const storage = {
  async get(keys) { return api.storage.local.get(keys); },
  async set(obj) { return api.storage.local.set(obj); },
  async remove(keys) { return api.storage.local.remove(keys); },
};
const store = new ScriptStore(storage);
const log = new InvocationLog(storage);
const $ = (id) => document.getElementById(id);
const t = (key, subs) => i18n.t(key, subs);

const LOG_PAGE = 200;
// ADR-0027：宿主已发布 Windows x64、macOS Apple Silicon 与 Linux x64/arm64。
// 扩展不下载、不安装宿主，也不内置安装命令；状态区按当前系统把用户带到 README 对应入口章节，
// 由 README 说明 install.sh/.deb/安装器与 `agentscript skill install`。
const REPO_URL = 'https://github.com/libook/agentscript';
const RELEASES_PAGE = `${REPO_URL}/releases/latest`;
const README_BASE = {
  zh_CN: `${REPO_URL}/blob/master/README.zh-CN.md`,
  en: `${REPO_URL}/blob/master/README.md`,
};
// README 实际小标题的 GitHub 锚点（小写、空格换连字符）。中文锚点用 \u 转义写出：
// 界面代码里不允许出现硬编码中文（locales 测试），而 README.zh-CN.md 的标题是中文。
const README_ANCHORS = {
  zh_CN: {
    windows: 'windows-\u5b89\u88c5',
    macos: 'macos-\u5b89\u88c5',
    linux: 'linux-\u5b89\u88c5',
    unsupported: '\u6682\u4e0d\u652f\u6301\u7684\u5e73\u53f0',
  },
  en: { windows: 'windows-install', macos: 'macos-install', linux: 'linux-install', unsupported: 'unsupported-platforms' },
};
// 设置页底部外链：隐私政策按当前界面语言指向仓库中的对应版本文档
const PRIVACY_ZH_URL = 'https://github.com/libook/agentscript/blob/master/PRIVACY.zh-CN.md';
const PRIVACY_EN_URL = 'https://github.com/libook/agentscript/blob/master/PRIVACY.md';

const OS_LABELS = {
  win: 'Windows',
  mac: 'macOS',
  linux: 'Linux',
  cros: 'ChromeOS',
  android: 'Android',
  openbsd: 'OpenBSD',
  fuchsia: 'Fuchsia',
};
const ARCH_LABELS = { 'x86-64': 'x64', 'x86-32': 'x86', arm: 'arm' };
// 当前系统与对外命令前缀（由 detectHostPlatform 在启动时填好；状态重绘是同步的，因此缓存）。
let hostPlatform = { key: null, label: 'unknown', prefix: 'agentscript' };

let i18n;
let lastStatus = null;      // { state, queue, executor }
let scripts = [];           // 最近一次读取的脚本库快照
let scriptHistory = {};     // 各脚本最近一次被覆盖前的旧版本索引（id -> 快照元信息）
let historyId = null;       // 旧版本预览覆盖层当前展示的脚本标识
let prepared = null;        // 待批准的脚本（批准卡片里那份）
let approvalOrigin = null;  // 批准卡片的来源（CLI 预填时带文件名与大小；更新入口带被更新的旧记录；其他入口为 null）
let pendingFilled = false;  // 输入框里的内容是不是直达安装塞进来的
// 更新检查结果只放在内存里：脚本标识 -> { status, result }，不落盘，刷新页面即清空
let updateStates = new Map();
let checkingAll = false;    // 「全部检查」进行中
const CHECK_CONCURRENCY = 2;
let importEntries = [];
let importSettings = {};
let importKind = 'pack';    // 批量批准列表的来源：'pack'（配置包）| 'files'（本地多文件）
let logLimit = LOG_PAGE;
let lastLogSig = '';
const knownStatuses = new Set(['ok', 'UNKNOWN']);
let editorView = null;
let editingId = null;
let editorInitial = '';
// 「已定位」高亮的定时器。状态区每 3 秒重绘一次，定时器必须活在模块级——
// 放进 renderStatus 里的话，下一次重绘就把引用弄丢，高亮会一直挂着不消失。
let locatedTimer = null;
// 手动重连的两次"看得见的反馈"：进行中（按钮变灰 + 文案变「连接中…」）、
// 结束后（状态行补一句"刚刚重试过"）。同样必须是模块级状态——状态区每 3 秒
// 由轮询重绘，写在局部变量里会被下一次重绘抹掉，用户就只看到按钮闪了一下。
let reconnecting = false;
let reconnectedAt = 0;      // 上次手动重连完成的时刻，0 表示还没有过
const RECONNECT_NOTE_MS = 6000;
// 「复制命令」的"已复制"提示也走状态重绘，不直接改按钮文案：按钮是复用的 DOM 节点，
// 而它的角色会随状态变（离线时它是"复制命令"，connecting 时同一位置是"重新连接"）。
// 直接写 textContent 再配一个"到点改回来"的定时器，就会把旧角色写进新按钮里。
let copiedAt = 0;
let copyTimer = null;
const COPIED_NOTE_MS = 1500;

// ---------- 文案与静态文本 ----------

async function loadMessages(lang) {
  const res = await fetch(api.runtime.getURL(`_locales/${lang}/messages.json`));
  if (!res.ok) throw new Error(`locale ${lang}: ${res.status}`);
  return res.json();
}

// 静态节点用 data-i18n 标键，切换语言时整体重刷一遍。
function applyStaticText() {
  document.documentElement.lang = bcp47(i18n.lang);
  document.title = t('app_title');
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) el.placeholder = t(el.dataset.i18nPlaceholder);
  // title 不是可见文本，但读屏与悬停提示都靠它，同样得跟随语言
  for (const el of document.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
  $('aboutPrivacy').href = i18n.lang === 'zh_CN' ? PRIVACY_ZH_URL : PRIVACY_EN_URL;
}

// ---------- 覆盖层与焦点 ----------

let activeOverlay = null;

function focusables(root) {
  return [...root.querySelectorAll('button, [href], input, select, textarea, summary, [tabindex]')]
    .filter((el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true' && el.offsetParent !== null);
}

function openOverlay(el, { focus, onEscape } = {}) {
  el.hidden = false;
  activeOverlay = { el, opener: document.activeElement, onEscape };
  const target = (focus && el.querySelector(focus)) || focusables(el)[0];
  target?.focus();
}

function closeOverlay(el) {
  el.hidden = true;
  if (activeOverlay?.el === el) {
    activeOverlay.opener?.focus?.();
    activeOverlay = null;
  }
}

document.addEventListener('keydown', (e) => {
  if (!activeOverlay) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    activeOverlay.onEscape?.();
    return;
  }
  if (e.key !== 'Tab') return;
  const items = focusables(activeOverlay.el);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});

// ---------- 标签页 ----------

const TABS = ['scripts', 'tasks', 'dev', 'log', 'settings'];
const tabEl = (name) => $(`tab${name[0].toUpperCase()}${name.slice(1)}`);
const panelEl = (name) => $(`panel${name[0].toUpperCase()}${name.slice(1)}`);

function selectTab(name, { focus = false } = {}) {
  for (const n of TABS) {
    const selected = n === name;
    tabEl(n).setAttribute('aria-selected', String(selected));
    tabEl(n).tabIndex = selected ? 0 : -1;
    panelEl(n).hidden = !selected;
  }
  if (focus) tabEl(name).focus();
  if (name === 'tasks') refreshTasks({ force: true });
  if (name === 'dev') refreshDev();
  if (name === 'log') refreshLog({ force: true });
  if (name === 'scripts') refreshScripts();
}

for (const name of TABS) {
  tabEl(name).addEventListener('click', () => selectTab(name));
  tabEl(name).addEventListener('keydown', (e) => {
    const i = TABS.indexOf(name);
    if (e.key === 'ArrowRight') { e.preventDefault(); selectTab(TABS[(i + 1) % TABS.length], { focus: true }); }
    if (e.key === 'ArrowLeft') { e.preventDefault(); selectTab(TABS[(i - 1 + TABS.length) % TABS.length], { focus: true }); }
  });
}

// ---------- 状态区 ----------

// 浏览器平台识别（ADR-0027）：优先用 runtime.getPlatformInfo()（Chrome/Firefox 均支持、无需权限），
// 拿不到时退回 UA 嗅探。只区分能给出安装说明的平台；其余标为不支持。
function describePlatform(os, arch) {
  const osLabel = OS_LABELS[os] ?? (os || 'unknown');
  const archLabel = ARCH_LABELS[arch] ?? arch;
  const label = archLabel ? `${osLabel} ${archLabel}` : osLabel;
  const supported = (os === 'win' && arch === 'x86-64')
    || (os === 'mac' && arch === 'arm64')
    || (os === 'linux' && (arch === 'x86-64' || arch === 'arm64'));
  const key = !supported ? null : os === 'win' ? 'windows' : os === 'mac' ? 'macos' : 'linux';
  // 人工命令给完整路径：用户按 README 安装后 PATH 里通常还没有 host（安装器/install.sh 不改 PATH）。
  const prefix = key === 'windows'
    ? '& "$env:LOCALAPPDATA\\Programs\\AgentScript\\agentscript.exe"'
    : key ? '~/.local/bin/agentscript' : 'agentscript';
  return { key, label, prefix };
}

async function detectHostPlatform() {
  let os = '';
  let arch = '';
  try {
    const info = await api.runtime.getPlatformInfo();
    os = info?.os ?? '';
    arch = info?.arch ?? '';
  } catch { /* 退回 UA 嗅探 */ }
  if (!os) {
    const ua = `${navigator.userAgentData?.platform ?? ''} ${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase();
    if (ua.includes('win')) os = 'win';
    else if (ua.includes('mac') || ua.includes('iphone') || ua.includes('ipad')) os = 'mac';
    else if (ua.includes('cros')) os = 'cros';
    else if (ua.includes('linux') || ua.includes('x11')) os = 'linux';
  }
  return describePlatform(os, arch);
}

function docsUrl(anchorKey) {
  const lang = i18n.lang === 'zh_CN' ? 'zh_CN' : 'en';
  const anchor = README_ANCHORS[lang][anchorKey];
  return anchor ? `${README_BASE[lang]}#${anchor}` : README_BASE[lang];
}

async function refreshStatus() {
  try {
    lastStatus = await api.runtime.sendMessage({ type: 'status' });
  } catch {
    lastStatus = { state: 'background_unavailable' };
  }
  renderStatus();
}

function renderStatus() {
  const s = lastStatus ?? { state: 'idle' };
  const area = $('statusArea');
  const tone = s.state === 'online' ? 'ok' : s.state === 'rejected' || s.state === 'incompatible' || s.state === 'background_unavailable' ? 'danger' : 'warn';
  area.dataset.tone = tone;
  $('statusText').textContent = i18n.has(`status_${s.state}`) ? t(`status_${s.state}`) : s.state;
  // 空状态第 1 步（配对）是否已完成，取决于当前连接状态。状态一变就得跟着重绘，
  // 否则页面打开时先渲染脚本、后拿到状态，引导会永远停在"请先配对"（明明已经连上了）。
  renderEmptyState();
  // 在线时这一行是执行器与在途数；不在线时它空着，正好放"刚刚重试过"这类结果小字。
  // 两种内容互斥，不会同时挤在一行里。连接正在进行时不写结果——那会和上面
  // 「正在连接宿主…」撞车，等于自相矛盾；版本不兼容时也不写"宿主仍未响应"，宿主明明在。
  $('statusMeta').textContent = s.state === 'online'
    ? t('status_meta_online', { executor: s.executor ?? '—', running: s.queue?.length ?? 0 })
    : s.state === 'connecting' || s.state === 'incompatible' ? '' : recentRetryNote();

  const primary = $('statusPrimary');
  const secondary = $('statusSecondary');
  const hint = $('statusHint');
  primary.hidden = secondary.hidden = hint.hidden = true;
  primary.onclick = secondary.onclick = null;
  // 按钮是复用的 DOM 节点，重绘时必须把上一轮的禁用态清掉，否则重连过后按钮永久变灰
  primary.disabled = secondary.disabled = false;

  // 宿主不可达（未安装或未运行时扩展无法区分）时展示安装引导与三步说明。
  // 支持平台给 README 对应章节（含该平台的安装步骤）；不支持的平台给项目主页。
  // connecting 也保持显示，否则自动重连每几秒一轮会让引导反复出现、消失。
  const guide = ['idle', 'connecting', 'offline_wait', 'host_stopped'].includes(s.state);
  $('installGuide').hidden = !guide;
  if (guide) {
    const supported = hostPlatform.key !== null;
    $('installStep1').textContent = t(supported ? 'status_install_step1' : 'status_install_unsupported', {
      platform: hostPlatform.label,
    });
    const docs = $('statusDownload');
    docs.hidden = false;
    docs.textContent = t(supported ? 'status_install_download_guide' : 'status_install_download_project');
    docs.onclick = () => api.tabs.create({ url: supported ? docsUrl(hostPlatform.key) : REPO_URL });
  }

  const reconnect = async (ev) => {
    if (reconnecting) return;
    // 按钮在"连接中"期间是 disabled 的，键盘用户会在那一刻丢掉焦点，
    // 之后按 Tab 会从页面顶部重新开始——记住是谁被点的，收尾时还回去。
    const btn = ev?.currentTarget ?? primary;
    const hadFocus = document.activeElement === btn;
    reconnecting = true;
    renderStatus();                       // 立刻变成「连接中…」并禁用，点击当下就有反馈
    try {
      await api.runtime.sendMessage({ type: 'reconnect' });
    } catch { /* 后台不可用时 refreshStatus 会把状态显示成 background_unavailable */ }
    // 连接本身只要几十毫秒，一闪而过等于没反馈；给一个能看清的最短停留
    await new Promise((resolve) => setTimeout(resolve, 450));
    await refreshStatus();                // 此时 reconnecting 仍为 true，按钮保持「连接中…」
    reconnecting = false;
    reconnectedAt = Date.now();
    renderStatus();                       // 收掉禁用态，并在状态行写一句重试结果
    if (hadFocus && document.activeElement !== btn) btn.focus({ preventScroll: true });
  };
  // 「配对管理」是导航型按钮，不是动作型：它把人带到设置页的那一节。
  // 已经在设置页时 selectTab 是空操作，用户会以为按钮坏了——所以要滚过去并聚焦。
  // 光靠滚动不够：页面不长时滚动幅度很小，看不出"页面动过"；而 focus() 在鼠标点击后
  // 通常不触发 :focus-visible，焦点其实是看不见的。所以再给那一节加一圈短暂高亮。
  const gotoPairing = () => {
    selectTab('settings');
    const section = $('pairingSection');
    if (!section) return;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    section.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
    section.classList.add('located');
    clearTimeout(locatedTimer);
    locatedTimer = setTimeout(() => section.classList.remove('located'), 1400);
    $('openPair')?.focus();
  };
  const copyText = async (text) => {
    try { await navigator.clipboard.writeText(text); } catch { /* 剪贴板不可用时照样给提示，用户可自行复制 */ }
    copiedAt = Date.now();
    renderStatus();
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { copiedAt = 0; renderStatus(); }, COPIED_NOTE_MS);
  };
  const statusCommand = `${hostPlatform.prefix} status`;
  const pairCommand = `${hostPlatform.prefix} pair`;
  const copyCmd = () => copyText(statusCommand);
  const copyPairCmd = () => copyText(pairCommand);
  // 「正在进行一次连接尝试」：自动重连的 connecting、或刚点完重新连接的这几百毫秒。
  // 两者都该让按钮变灰，否则用户会以为"它明明闲着，我再点一下"。
  const busy = reconnecting || s.state === 'connecting';
  const reconnectLabel = () => (busy ? t('action_connecting') : t('action_reconnect'));
  const copyLabel = () => (copiedAt ? t('action_copied') : t('action_copy_cmd'));

  if (s.state === 'online') {
    secondary.hidden = false;
    secondary.textContent = t('action_pairing');
    secondary.onclick = gotoPairing;
  } else if (['offline_wait', 'host_stopped', 'connecting', 'idle'].includes(s.state)) {
    // connecting 和"没连上"必须共用同一组按钮。自动重连每几秒就走一次 connecting，
    // 若这时换成另一组按钮，界面就会在两种布局之间来回跳：复制命令消失、重新连接
    // 从右边移到左边——看着像"复制命令点多了，把重新连接挤走了"。
    primary.hidden = false;
    primary.textContent = copyLabel();
    primary.onclick = copyCmd;
    secondary.hidden = false;
    secondary.textContent = reconnectLabel();
    secondary.disabled = busy;
    secondary.onclick = reconnect;
    hint.hidden = false;
    hint.textContent = t('status_hint_offline', { command: statusCommand });
  } else if (s.state === 'incompatible') {
    // 凭据仍有效：不显示配对按钮，只保留手动重试；提示写明双方版本与规则
    primary.hidden = false;
    primary.textContent = reconnectLabel();
    primary.disabled = busy;
    primary.onclick = reconnect;
    hint.hidden = false;
    hint.textContent = t('status_hint_incompatible', {
      extensionVersion: s.extensionVersion || '—',
      hostVersion: s.hostVersion || '—',
    });
  } else if (s.state === 'needs_pairing' || s.state === 'rejected') {
    // 没有配对令牌时 /pair 页面只会提示「链接中没有配对令牌」——死路。
    // 改为给出带完整路径的 pair 命令：宿主会生成带令牌的链接，用户打开后点「确认连接」。
    primary.hidden = false;
    primary.textContent = copiedAt ? t('action_copied') : t('action_copy_pair_cmd');
    primary.onclick = copyPairCmd;
    hint.hidden = false;
    hint.textContent = t('status_hint_pairing', { command: pairCommand });
  } else {
    // 只剩 background_unavailable：后台都不可用了，谈不上宿主在不在，不要给误导性的提示
    primary.hidden = false;
    primary.textContent = reconnectLabel();
    primary.disabled = busy;
    primary.onclick = reconnect;
  }
}

// 手动重连完成后那句小字。宿主没起来时状态文字本来就已经是「宿主已停止」，
// 重连后一个字符都不会变——不写这句，用户只能靠"按钮闪了一下"猜到底点没点上。
function recentRetryNote() {
  if (!reconnectedAt) return '';
  if (Date.now() - reconnectedAt > RECONNECT_NOTE_MS) {
    reconnectedAt = 0;                    // 过期就顺手清掉，轮询会把它重绘走
    return '';
  }
  return t('status_retried');
}

// ---------- 脚本页 ----------

async function refreshScripts() {
  const [list, history] = await Promise.all([store.list(), store.historyMap()]);
  scripts = list;
  scriptHistory = history;
  renderScripts();
}

function renderScripts() {
  // 已经不在库里的脚本，检查结果一并丢掉
  const ids = new Set(scripts.map((s) => s.id));
  for (const key of [...updateStates.keys()]) if (!ids.has(key)) updateStates.delete(key);

  const container = $('groups');
  container.textContent = '';
  for (const g of groupScripts(scripts, $('search').value)) {
    const details = document.createElement('details');
    details.className = 'group';
    details.open = true;
    const summary = document.createElement('summary');
    summary.textContent = g.key === '' ? t('scripts_group_ungrouped') : g.key;
    const count = document.createElement('span');
    count.className = 'faint';
    count.textContent = ` · ${g.items.length}`;
    summary.appendChild(count);
    details.appendChild(summary);
    for (const s of g.items) details.appendChild(scriptRow(s));
    container.appendChild(details);
  }
  $('scriptCount').textContent = scripts.length ? t('scripts_count', { count: scripts.length }) : '';
  $('emptyState').hidden = scripts.length > 0;
  renderUpdateAllButton();
  renderEmptyState();
}

// 「全部检查」只在至少一个脚本带可用更新地址时出现；进行中禁用，避免连点
function renderUpdateAllButton() {
  const btn = $('updateAll');
  const checkable = scripts.some((s) => updateUrlOf(s));
  btn.hidden = !checkable;
  btn.disabled = checkingAll;
  btn.setAttribute('aria-disabled', String(checkingAll));
  btn.textContent = t('update_all');
}

// 空状态三步引导：触发条件是"脚本数为 0"，不是"首次安装"。
function renderEmptyState() {
  const paired = lastStatus && lastStatus.state !== 'needs_pairing' && lastStatus.state !== 'rejected';
  $('stepPair').className = `step ${paired ? 'done' : 'current'}`;
  $('stepInstall').className = `step ${paired ? 'current' : ''}`;
  $('emptyPair').hidden = Boolean(paired);
  $('stepRun').className = 'step';
}

// ---------- 更新检查（ADR-0033）----------
// 只读源码里的 @updateURL，手动触发时由本页直接抓取；结果只存内存，不落盘。

function versionCmp(a, b) {
  if (!a || !b) return null;
  const pa = String(a).split('.');
  const pb = String(b).split('.');
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] === undefined ? 0 : Number(pa[i]);
    const y = pb[i] === undefined ? 0 : Number(pb[i]);
    if (!Number.isInteger(x) || !Number.isInteger(y)) return null;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function stateFromResult(result) {
  switch (result?.kind) {
    case 'up-to-date': return { status: 'latest', result };
    case 'update-available': return { status: 'available', result };
    case 'identity-changed': return { status: 'renamed', result };
    default: return { status: 'failed', result };
  }
}

function updateStatusView(state) {
  if (!state) return null;
  if (state.status === 'checking') return { text: t('update_checking'), tone: '' };
  const r = state.result ?? {};
  if (state.status === 'latest') return { text: t('update_latest'), tone: '' };
  if (state.status === 'available') {
    const from = r.installedVersion || t('approval_none');
    const to = r.version || t('approval_none');
    if (r.version && r.installedVersion === r.version) {
      return { text: t('update_available_same', { version: r.version }), tone: 'warn' };
    }
    if (versionCmp(r.version, r.installedVersion) === -1) {
      return { text: t('update_available_downgrade', { from, to }), tone: 'warn' };
    }
    return { text: t('update_available', { from, to }), tone: 'warn' };
  }
  if (state.status === 'renamed') {
    const clash = scripts.some((s) => s.id === r.toId);
    return clash
      ? { text: t('update_identity_conflict', { from: r.fromId, to: r.toId }), tone: 'warn' }
      : { text: t('update_identity_changed', { from: r.fromId, to: r.toId }), tone: 'warn' };
  }
  if (r.kind === 'invalid-source') {
    const reason = describeError(t, r.code, r.message).text ?? r.code;
    const line = r.line ? ` · ${t('line_at', { line: r.line })}` : '';
    return { text: t('update_failed_invalid_source', { reason }) + line, detail: r.message, tone: 'danger' };
  }
  if (r.kind === 'fetch-failed') {
    if (r.reason === 'http-error') return { text: t('update_failed_http', { status: r.status ?? 0 }), tone: 'danger' };
    if (r.reason === 'timeout') return { text: t('update_failed_timeout'), tone: 'danger' };
    if (r.reason === 'too-large') return { text: t('update_failed_too_large'), tone: 'danger' };
    if (r.reason === 'invalid-url') return { text: t('update_failed_invalid_url'), tone: 'danger' };
    return { text: t('update_failed_network'), detail: r.detail, tone: 'danger' };
  }
  if (r.kind === 'no-update-url') return { text: t('update_failed_no_url'), tone: 'danger' };
  return { text: t('update_failed_network'), detail: r.detail, tone: 'danger' };
}

async function runUpdateCheck(id) {
  const script = scripts.find((s) => s.id === id);
  if (!script || !updateUrlOf(script)) return;
  if (updateStates.get(id)?.status === 'checking') return;
  updateStates.set(id, { status: 'checking' });
  renderScripts();
  let result;
  try {
    result = await checkUpdate(script);
  } catch {
    result = { kind: 'fetch-failed', reason: 'network-error' };
  }
  // 检查期间脚本被删或内容变了：这次结果作废，不能拿旧检查给新版本当依据
  const current = scripts.find((s) => s.id === id);
  if (!current || current.source !== script.source) {
    if (updateStates.get(id)?.status === 'checking') updateStates.delete(id);
    renderScripts();
    return;
  }
  updateStates.set(id, stateFromResult(result));
  renderScripts();
}

// 「全部检查」：并发 2，逐条就地显示结果；不批量批准，每个更新都要单独过批准卡片
async function checkAllUpdates() {
  if (checkingAll) return;
  const ids = scripts.filter((s) => updateUrlOf(s)).map((s) => s.id);
  if (ids.length === 0) return;
  checkingAll = true;
  renderScripts();
  let cursor = 0;
  const worker = async () => {
    while (cursor < ids.length) {
      const id = ids[cursor++];
      try { await runUpdateCheck(id); } catch { /* 单条失败不拖累其他脚本 */ }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(CHECK_CONCURRENCY, ids.length) }, () => worker()));
  } finally {
    checkingAll = false;
    renderScripts();
  }
}

// 从检查结果打开批准卡片：同一套批准/差异视图，只是以旧脚本为对比基准
function openUpdateApproval(existing, result) {
  const source = result?.source;
  if (!source) return;
  let next;
  try {
    next = store.prepare(source);
  } catch (e) {
    updateStates.set(existing.id, {
      status: 'failed',
      result: { kind: 'invalid-source', code: e.code, message: e.message, line: e.line ?? null },
    });
    renderScripts();
    return;
  }
  // 改名更新：目标标识本机已存在就不给批准（否则会在用户不知情下覆盖另一个脚本）
  if (next.id !== existing.id && scripts.some((s) => s.id === next.id)) {
    renderScripts();
    return;
  }
  prepared = next;
  approvalOrigin = { kind: 'update', existing };
  openApproval();
}

$('updateAll').addEventListener('click', () => { checkAllUpdates(); });

function scriptRow(s) {
  const row = document.createElement('div');
  row.className = 'row' + (s.enabled === false ? ' disabled' : '');

  const main = document.createElement('div');
  main.className = 'main';
  const title = document.createElement('div');
  title.className = 'title';
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = s.name;
  title.appendChild(name);
  if (s.version) {
    // 版本徽标：规格要求行信息含"版本徽标"——覆盖安装后版本没变而源码变了，
    // 这时只有版本号摆在那儿才看得出"它声称自己还是那个版本"
    const v = document.createElement('span');
    v.className = 'badge';
    v.textContent = s.version;
    title.appendChild(v);
  }
  if (s.visible === true) {
    const b = document.createElement('span');
    b.className = 'badge on';
    b.textContent = '@visible';
    b.title = t('approval_visible_warn');
    title.appendChild(b);
  }
  if (s.enabled === false) {
    const b = document.createElement('span');
    b.className = 'badge off';
    b.textContent = t('row_disabled');
    title.appendChild(b);
  }
  main.appendChild(title);

  const sub = formatSubtitle(s);
  if (sub) {
    const el = document.createElement('div');
    el.className = 'sub';
    el.textContent = sub;
    el.title = sub;
    main.appendChild(el);
  }
  const site = document.createElement('div');
  site.className = 'site';
  site.textContent = s.matches.join(', ');
  site.title = s.matches.join(', ');
  main.appendChild(site);
  if (s.installedAt) {
    const when = document.createElement('div');
    when.className = 'when';
    const ts = Date.parse(s.installedAt);
    when.textContent = t('row_last_updated', { time: fmtRelative(ts, i18n.lang) });
    when.title = fmtDateTime(ts, i18n.lang);
    main.appendChild(when);
  }
  const updateUrl = updateUrlOf(s);
  const updateState = updateUrl ? updateStates.get(s.id) : null;
  if (updateState) {
    const view = updateStatusView(updateState);
    if (view) {
      const line = document.createElement('div');
      line.className = `update-status${view.tone ? ` ${view.tone}` : ''}`;
      line.textContent = view.text;
      if (view.detail) line.title = view.detail;
      main.appendChild(line);
    }
  }
  row.appendChild(main);

  const actions = document.createElement('div');
  actions.className = 'actions';

  const toggle = document.createElement('label');
  toggle.className = 'toggle';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = s.enabled !== false;
  cb.onchange = async () => {
    await store.setEnabled(s.id, cb.checked);
    await api.runtime.sendMessage({ type: 'refresh' });
    await refreshScripts();
  };
  toggle.append(cb, document.createTextNode(t('row_enable')));
  actions.appendChild(toggle);

  if (updateUrl) {
    const checkBtn = document.createElement('button');
    checkBtn.className = 'small';
    const busy = updateState?.status === 'checking';
    checkBtn.textContent = busy ? t('update_checking') : t('row_check_update');
    checkBtn.disabled = busy;
    checkBtn.setAttribute('aria-disabled', String(busy));
    checkBtn.onclick = () => { runUpdateCheck(s.id); };
    actions.appendChild(checkBtn);

    const canView = updateState && (
      updateState.status === 'available'
      || (updateState.status === 'renamed' && !scripts.some((x) => x.id === updateState.result.toId))
    );
    if (canView) {
      const viewBtn = document.createElement('button');
      viewBtn.className = 'small';
      viewBtn.textContent = t('update_view');
      viewBtn.onclick = () => openUpdateApproval(s, updateState.result);
      actions.appendChild(viewBtn);
    }
  }

  const edit = document.createElement('button');
  edit.className = 'small';
  edit.textContent = t('row_edit');
  edit.onclick = () => openEditor({ id: s.id, source: s.source });
  actions.appendChild(edit);

  // 旧版本：仅在覆盖前留过快照时出现；点开看差异，恢复要经编辑器显式保存
  if (scriptHistory[s.id]) {
    const historyBtn = document.createElement('button');
    historyBtn.className = 'small';
    historyBtn.textContent = t('row_history');
    historyBtn.onclick = () => openHistory(s.id);
    actions.appendChild(historyBtn);
  }

  const exportBtn = document.createElement('button');
  exportBtn.className = 'small';
  exportBtn.textContent = t('row_export');
  exportBtn.onclick = () => download(s.source, exportFileName(s.name), 'text/javascript');
  actions.appendChild(exportBtn);

  // 破坏性操作：勾选表达意图，按钮才可用（ADR-0013）。勾选本身没有副作用。
  const confirmBox = document.createElement('label');
  confirmBox.className = 'confirm';
  const confirmCb = document.createElement('input');
  confirmCb.type = 'checkbox';
  confirmBox.append(confirmCb, document.createTextNode(t('row_confirm_delete')));
  const del = document.createElement('button');
  del.className = 'small danger';
  del.textContent = t('row_delete');
  del.disabled = true;
  del.setAttribute('aria-disabled', 'true');
  confirmCb.onchange = () => {
    del.disabled = !confirmCb.checked;
    del.setAttribute('aria-disabled', String(!confirmCb.checked));
  };
  del.onclick = async () => {
    if (!confirmCb.checked) return;
    await store.remove(s.id);
    await api.runtime.sendMessage({ type: 'refresh' });
    showNotice(t('row_deleted', { id: s.id }));
    await refreshScripts();
  };
  actions.append(confirmBox, del);

  row.appendChild(actions);
  return row;
}

$('search').addEventListener('input', renderScripts);

function download(text, filename, mime) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function showNotice(text) {
  const el = $('notice');
  el.textContent = text;
  el.hidden = !text;
}

// ---------- 添加脚本 ----------

function openAdd() {
  $('parseMsg').hidden = true;
  openOverlay($('addOverlay'), { focus: '#source' });
}

function closeAdd() {
  closeOverlay($('addOverlay'));
}

$('addScript').addEventListener('click', openAdd);
$('emptyAdd').addEventListener('click', openAdd);
$('addClose').addEventListener('click', closeAdd);

$('file').addEventListener('change', async (ev) => {
  const files = Array.from(ev.target.files ?? []);
  ev.target.value = ''; // 允许连续选同一个文件
  if (files.length === 0) return;
  pendingFilled = false; // 本地文件导入不是直达安装的暂存内容
  $('source').value = ''; // 明确选了文件，清掉粘贴框里的旧内容，避免失败后误解析旧稿

  if (files.length === 1) {
    // 明确选了本地文件：不再绕粘贴用的编辑界面，直接解析并进单脚本批准卡片。
    // 解析失败留在「添加脚本」弹窗里显示错误，便于马上换一个文件或改用粘贴。
    let source;
    try {
      source = await files[0].text();
    } catch (e) {
      showParseError($('parseMsg'), e);
      return;
    }
    try {
      prepared = store.prepare(source);
    } catch (e) {
      showParseError($('parseMsg'), e);
      return;
    }
    $('parseMsg').hidden = true;
    approvalOrigin = null;
    closeAdd();
    openApproval();
    return;
  }

  // 多文件：逐文件解析后进入批量批准列表（与配置包导入共用同一套交互）。
  const entries = await parseScriptFiles(files);
  closeAdd();
  openBatchApproval('files', entries);
});
$('source').addEventListener('input', () => { pendingFilled = false; });

$('parse').addEventListener('click', () => {
  try {
    prepared = store.prepare($('source').value);
  } catch (e) {
    showParseError($('parseMsg'), e);
    return;
  }
  $('parseMsg').hidden = true;
  approvalOrigin = null;
  closeAdd();
  openApproval();
});

function showParseError(el, e) {
  const { text, detail } = describeError(t, e.code, e.message);
  el.textContent = '';
  const strong = document.createElement('strong');
  strong.textContent = t('install_parse_failed');
  el.append(strong, ' ', document.createTextNode(text ?? detail));
  if (text && detail) {
    const det = document.createElement('span');
    det.className = 'faint';
    // 整句（含括号与冒号）走文案：中文用全角、英文用半角，标点也是语言的一部分
    det.textContent = t('install_detail_with', { detail });
    el.append(' ', det);
  }
  el.hidden = false;
}

// 启发式警告列表（编辑器与批准卡片共用）。按码取本地化文案，原始 message 只作详情。
function warnListNode(warnings) {
  const ul = document.createElement('ul');
  ul.className = 'warn-list';
  for (const w of warnings) {
    const li = document.createElement('li');
    const { text, detail } = describeError(t, w.code, w.message);
    const line = w.line ? `${t('line_at', { line: w.line })}: ` : '';
    li.textContent = `${line}${text ?? detail}`;
    li.title = detail;
    ul.appendChild(li);
  }
  return ul;
}

function buildWarningsBlock(warnings, titleKey) {
  const frag = document.createDocumentFragment();
  const title = document.createElement('p');
  title.className = 'hint warn';
  title.textContent = t(titleKey, { count: warnings.length });
  frag.appendChild(title);
  frag.appendChild(warnListNode(warnings));
  return frag;
}

// ---------- 批准卡片（模态）----------

function openApproval() {
  $('approvalRenameRemove').checked = false;
  renderApproval();
  // 默认焦点在「取消」：回车误批是这里最贵的错误（ADR-0013 的授权分支）
  openOverlay($('approvalOverlay'), { focus: '#reject', onEscape: rejectApproval });
}

// @match 原文对读者几乎不设防：`*://*/*` 和 `https://a.com/x/*` 都只是几个符号。
// 所以除了原样列出，还要把范围判读写出来：任意站点用危险色（ADR-0015 三档）。
function scopeCell(matches) {
  const frag = document.createDocumentFragment();
  const list = document.createElement('span');
  list.className = 'mono';
  list.textContent = matches.join(', ');
  frag.appendChild(list);
  const scope = matchScope(matches);
  const note = document.createElement('p');
  if (scope.level === 'any') {
    note.className = 'hint danger';
    note.textContent = t('approval_scope_any');
    frag.appendChild(note);
  } else if (scope.level === 'multi') {
    note.className = 'hint';
    note.textContent = t('approval_scope_multi', { count: scope.hosts.length });
    frag.appendChild(note);
  }
  return frag;
}

// 非读取方法（可能写入站点数据）要在批准前单独提示，而不是只列一串方法名。
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function methodsCell(methods) {
  const list = methods ?? DEFAULT_METHODS;
  const frag = document.createDocumentFragment();
  const code = document.createElement('span');
  code.className = 'mono';
  code.textContent = list.join(', ');
  frag.appendChild(code);
  const writable = list.filter((m) => WRITE_METHODS.has(m));
  const note = document.createElement('p');
  if (writable.length) {
    note.className = 'hint warn';
    note.textContent = t('approval_methods_write_warn', { methods: writable.join(', ') });
  } else {
    note.className = 'hint';
    note.textContent = t('approval_methods_readonly_note', { methods: list.join(', ') });
  }
  frag.appendChild(note);
  return frag;
}

function excludesCell(excludes) {
  if (!excludes?.length) return t('approval_none');
  const span = document.createElement('span');
  span.className = 'mono';
  span.textContent = excludes.join(', ');
  return span;
}

// 单脚本批准卡片与批量批准列表行内的审计详情共用同一份内容：
// 元数据表（@match 带范围判读、@exclude/@methods 权限范围）、@visible 警告、覆盖差异、完整源码。
function approvalRows(p, origin = null) {
  const rows = [
    ['approval_meta_name', p.name],
    ['approval_meta_desc', p.description || t('approval_none')],
    ['approval_meta_version', p.version || t('approval_none')],
    ['approval_meta_update_url', p.updateUrl || t('approval_none')],
    ['approval_meta_matches', scopeCell(p.matches)],
    ['approval_meta_excludes', excludesCell(p.excludes)],
    ['approval_meta_methods', methodsCell(p.methods)],
    ['approval_meta_entry', p.entry],
    ['approval_meta_timeout', t('approval_timeout_value', { seconds: p.timeoutSeconds })],
    ['approval_meta_params', JSON.stringify(p.contract.params)],
    ['approval_meta_returns', p.contract.returns ? JSON.stringify(p.contract.returns) : t('approval_undeclared')],
  ];
  if (origin?.kind === 'cli') {
    rows.unshift(['approval_meta_source', t('approval_source_cli', {
      filename: origin.filename || t('approval_none'),
      size: fmtBytes(origin.size ?? 0),
    })]);
  }
  return rows;
}

function buildAuditDetails(p, origin = null, existingOverride = null) {
  const frag = document.createDocumentFragment();
  const table = document.createElement('table');
  table.className = 'meta';
  for (const [key, value] of approvalRows(p, origin)) {
    const tr = document.createElement('tr');
    const th = document.createElement('th');
    th.textContent = t(key);
    const td = document.createElement('td');
    // 值可以是节点：@match 那一格要带上范围判读，不能只给一串模式原文
    if (typeof value === 'string') td.textContent = value;
    else td.appendChild(value);
    tr.append(th, td);
    table.appendChild(tr);
  }
  frag.appendChild(table);

  if (p.visible) {
    const warn = document.createElement('p');
    warn.className = 'hint warn';
    warn.textContent = t('approval_visible_warn');
    frag.appendChild(warn);
  }

  if (p.warnings?.length) frag.appendChild(buildWarningsBlock(p.warnings, 'approval_warnings_title'));

  // 更新入口改名时，新标识在本机还不存在；差异基准必须是旧记录而不是"同标识已安装"
  const existing = existingOverride ?? scripts.find((s) => s.id === p.id);
  if (existing) frag.appendChild(buildDiffArea(existing, p));

  const code = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = t('approval_view_code');
  const pre = document.createElement('pre');
  pre.className = 'code';
  pre.textContent = p.source;
  code.append(summary, pre);
  frag.appendChild(code);
  return frag;
}

// 同标识覆盖（不论来自粘贴、文件、CLI 还是更新入口）都叫「批准更新」
function isUpdateMode() {
  if (!prepared) return false;
  return approvalOrigin?.kind === 'update' || scripts.some((s) => s.id === prepared.id);
}

// 经更新入口进入且标识变了：对比基准是旧脚本，批准时可以选择一起删掉它
function approvalRenameInfo() {
  if (!prepared || approvalOrigin?.kind !== 'update' || !approvalOrigin.existing) return null;
  if (approvalOrigin.existing.id === prepared.id) return null;
  return { from: approvalOrigin.existing.id, to: prepared.id };
}

function syncApprovalPresentation() {
  const update = isUpdateMode();
  const rename = approvalRenameInfo();
  $('approvalTitle').textContent = update ? t('approval_title_update') : t('approval_title');

  const hint = $('approvalUpdateHint');
  if (approvalOrigin?.kind === 'update' && approvalOrigin.existing && !rename) {
    hint.textContent = t('approval_update_replace_hint');
    hint.hidden = false;
  } else {
    hint.textContent = '';
    hint.hidden = true;
  }

  const box = $('approvalRename');
  if (rename) {
    $('approvalRenameText').textContent = t('approval_rename_banner', { from: rename.from, to: rename.to });
    $('approvalRenameRemoveLabel').textContent = t('approval_rename_remove_label', { id: rename.from });
    box.hidden = false;
  } else {
    box.hidden = true;
    $('approvalRenameRemove').checked = false;
  }

  const approve = $('approve');
  if (rename) {
    approve.textContent = $('approvalRenameRemove').checked
      ? t('approval_approve_rename_remove')
      : t('approval_approve_rename_keep');
  } else {
    approve.textContent = update ? t('approval_approve_update') : t('approval_approve');
  }
}

$('approvalRenameRemove').addEventListener('change', syncApprovalPresentation);

function renderApproval() {
  const host = $('approvalAudit');
  host.textContent = '';
  const existingOverride = approvalOrigin?.kind === 'update' ? approvalOrigin.existing : null;
  host.appendChild(buildAuditDetails(prepared, approvalOrigin, existingOverride));
  syncApprovalPresentation();
}

function closeApproval() {
  closeOverlay($('approvalOverlay'));
}

$('approve').addEventListener('click', async () => {
  if (!prepared) return;
  const origin = approvalOrigin;
  const rename = approvalRenameInfo();
  // 批准前再确认一次：改名更新的目标标识不得已经存在（对话框打开期间可能刚装过）
  if (rename && scripts.some((s) => s.id === rename.to)) {
    showNotice(t('update_identity_conflict', { from: rename.from, to: rename.to }));
    return;
  }
  const removeId = rename && $('approvalRenameRemove').checked ? rename.from : undefined;
  const r = await store.install(prepared, removeId ? { removeId } : {});
  await storage.remove(['pendingInstall']);
  await clearCliOffer(origin);
  approvalOrigin = null;
  pendingFilled = false;
  await api.runtime.sendMessage({ type: 'refresh' });
  if (origin?.kind === 'update' && origin.existing) updateStates.delete(origin.existing.id);
  updateStates.delete(r.id);
  prepared = null;
  closeApproval();
  showNotice(r.removedId
    ? t('install_done_update_removed', { id: r.id, removed: r.removedId })
    : r.replacing ? t('install_done_update', { id: r.id }) : t('install_done_new', { id: r.id }));
  await refreshScripts();
  // 为审批由后台打开的选项页标签：批准后自动关闭（用户手动打开的页面不受影响）
  try { await api.runtime.sendMessage({ type: 'approval_done' }); } catch { /* 后台不可用则保持当前页 */ }
});

async function rejectApproval() {
  prepared = null;
  await clearCliOffer(approvalOrigin);
  approvalOrigin = null;
  $('approvalRenameRemove').checked = false;
  // 拒绝就是拒绝：不清暂存的话，下次带 #install 打开选项页会把刚被拒的源码原样填回来
  await storage.remove(['pendingInstall']);
  if (pendingFilled) {
    $('source').value = '';
    pendingFilled = false;
  }
  closeApproval();
  try { await api.runtime.sendMessage({ type: 'approval_done' }); } catch { /* 后台不可用则保持当前页 */ }
}
$('reject').addEventListener('click', rejectApproval);

// CLI 预填审批：待审草稿在后台内存里，批准/取消后让后台清掉（不落盘）
async function clearCliOffer(origin) {
  if (origin?.kind !== 'cli') return;
  try { await api.runtime.sendMessage({ type: 'clear_cli_offer', offerId: origin.offerId }); }
  catch { /* 后台不可用：内存草稿随 Service Worker 回收自然消失 */ }
}

// `agentscript install <file>` 打开的页面带 #cli-install=<offerId>：按 offerId 取本页对应的
// 待审草稿。连续推送多份脚本时每张批准卡片各取自己那一份，不会都读到最新一份。
async function openCliInstall() {
  const raw = location.hash.startsWith('#cli-install=') ? location.hash.slice('#cli-install='.length) : '';
  let offerId = raw;
  try { offerId = decodeURIComponent(raw); } catch { /* 非法转义按原样使用 */ }
  let res = null;
  try {
    res = await api.runtime.sendMessage(offerId ? { type: 'get_cli_offer', offerId } : { type: 'get_cli_offer' });
  } catch { /* 后台不可用 */ }
  const offer = res?.offer;
  if (!offer?.source) return;
  if (offerId && offer.offerId && offer.offerId !== offerId) return; // 只接受本页对应的草稿
  try {
    prepared = store.prepare(offer.source);
  } catch (e) {
    showParseError($('parseMsg'), e);
    return;
  }
  approvalOrigin = { kind: 'cli', offerId: offer.offerId, filename: offer.filename ?? '', size: offer.size ?? 0 };
  openApproval();
}

// 元数据逐项对比表：覆盖安装差异区与旧版本预览共用。
function buildMetaDiffTable(existing, next) {
  const table = document.createElement('table');
  table.className = 'metaDiff';
  const head = document.createElement('tr');
  for (const key of ['approval_diff_col_item', 'approval_diff_col_from', 'approval_diff_col_to']) {
    const th = document.createElement('th');
    th.textContent = t(key);
    head.appendChild(th);
  }
  table.appendChild(head);
  const changes = metaDiff(existing, next);
  for (const d of changes) {
    const tr = document.createElement('tr');
    if (d.important) tr.className = 'important';
    for (const text of [d.label, d.from, d.to]) {
      const td = document.createElement('td');
      td.textContent = text === '' ? t('approval_empty_value') : text;
      tr.appendChild(td);
    }
    table.appendChild(tr);
  }
  if (changes.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 3;
    td.textContent = t('approval_diff_meta_same');
    tr.appendChild(td);
    table.appendChild(tr);
  }
  return table;
}

// 脚本体行级 diff：未变区块默认折叠。
function buildSourceDiff(oldSource, newSource) {
  const host = document.createElement('div');
  host.className = 'diff';
  const hunks = toHunks(diffLines(oldSource, newSource));
  if (hunks.length === 0) host.textContent = t('approval_diff_same');
  for (const hunk of hunks) {
    if (hunk.type === 'fold') {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.className = 'diff-fold';
      summary.textContent = t('approval_diff_fold', { count: hunk.lines.length });
      details.appendChild(summary);
      for (const line of hunk.lines) details.appendChild(diffLine(line));
      host.appendChild(details);
      continue;
    }
    for (const line of hunk.lines) host.appendChild(diffLine(line));
  }
  return host;
}

// 覆盖安装的差异视图：元数据逐项对比在上（@match 变化高亮），脚本体用行级 diff。
// 返回节点而不是写进固定容器——导入配置包时每一行都要嵌一份。
function buildDiffArea(existing, next) {
  const area = document.createElement('div');
  const heading = document.createElement('h3');
  heading.textContent = existing.id !== next.id ? t('approval_diff_title_old') : t('approval_diff_title');
  area.appendChild(heading);
  area.appendChild(buildMetaDiffTable(existing, next));
  if (versionUnchanged(existing, next)) {
    const note = document.createElement('p');
    note.className = 'faint';
    note.textContent = t('approval_diff_version_unchanged');
    area.appendChild(note);
  }
  area.appendChild(buildSourceDiff(existing.source, next.source));
  return area;
}

function diffLine(line) {
  const row = document.createElement('div');
  row.className = `diff-line ${line.type}`;
  for (const no of [line.oldNo, line.newNo]) {
    const span = document.createElement('span');
    span.className = 'ln';
    span.textContent = no ?? '';
    row.appendChild(span);
  }
  const text = document.createElement('span');
  text.textContent = (line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ') + line.text;
  row.appendChild(text);
  return row;
}

// 旧版本预览：展示「旧快照 → 当前脚本」的元数据与源码差异；恢复只把旧源码载入编辑器，
// 由用户显式点「保存」才替换脚本库（不静默替换）。
function buildHistoryDiff(entry, current) {
  const area = document.createElement('div');
  let oldRec = null;
  try { oldRec = store.prepare(entry.source); } catch { /* 旧源码解析不出元数据时只展示源码差异 */ }
  if (oldRec) {
    area.appendChild(buildMetaDiffTable(oldRec, current));
  } else {
    const note = document.createElement('p');
    note.className = 'hint warn';
    note.textContent = t('history_old_unparsable');
    area.appendChild(note);
  }
  area.appendChild(buildSourceDiff(entry.source, current.source));
  return area;
}

async function openHistory(id) {
  const current = await store.get(id);
  const entry = await store.getHistory(id);
  if (!current || !entry) {
    await refreshScripts();
    return;
  }
  historyId = id;
  $('historyBody').textContent = '';
  $('historyMeta').textContent = t('history_meta', {
    time: fmtDateTime(Date.parse(entry.replacedAt), i18n.lang),
    version: entry.version || t('approval_none'),
  });
  $('historyBody').appendChild(buildHistoryDiff(entry, current));
  openOverlay($('historyOverlay'), { focus: '#historyBack', onEscape: closeHistory });
}

function closeHistory() {
  historyId = null;
  closeOverlay($('historyOverlay'));
}

$('historyBack').addEventListener('click', closeHistory);
$('historyRestore').addEventListener('click', async () => {
  const id = historyId;
  if (!id) return;
  const [current, entry] = await Promise.all([store.get(id), store.getHistory(id)]);
  closeHistory();
  if (!current || !entry) return;
  // 只载入编辑器：editorInitial 用当前已安装源码，界面立刻显示"未保存"，
  // 用户点「保存」才走 store.install（届时当前源码又会被记成新的旧版本，可来回恢复）
  openEditor({ id, source: entry.source, baseline: current.source });
  showNotice(t('history_loaded'));
});

// ---------- 配置包（设置页：整份配置的备份与迁移）----------

$('exportPack').addEventListener('click', async () => {
  const { concurrency = 4 } = await storage.get(['concurrency']);
  const pack = buildPack(await store.list(), { concurrency });
  download(JSON.stringify(pack, null, 2), packFileName(), 'application/json');
  $('packMsg').textContent = t('pack_exported', { count: pack.scripts.length });
});

$('packFile').addEventListener('change', async (ev) => {
  const file = ev.target.files[0];
  ev.target.value = ''; // 允许连续选同一个文件
  if (!file) return;
  const parsed = parsePack(await file.text());
  if (!parsed.ok) {
    $('packMsg').textContent = parsed.reason === 'unsupported-version'
      ? t('pack_unsupported_version', { got: parsed.got ?? t('approval_none'), current: FORMAT_VERSION })
      : t('pack_invalid');
    return;
  }
  $('packMsg').textContent = '';
  openBatchApproval('pack', parsed.entries, parsed.settings ?? {});
});

// 批量批准列表：配置包导入与本地多文件导入共用。默认全不勾选；勾选即批准。
function openBatchApproval(kind, entries, settings = {}) {
  importKind = kind;
  importSettings = settings;
  // 默认全不勾选：批量批准必须是显式动作，不能是导入的默认结果
  importEntries = markDuplicates(entries.map((e) => ({ ...e, selected: false })));
  renderImportList();
  openOverlay($('importOverlay'), { focus: '#selectAll', onEscape: cancelImport });
}

function renderImportList() {
  const filesMode = importKind === 'files';
  $('importTitle').textContent = t(filesMode ? 'import_files_title' : 'import_title');
  const host = $('importList');
  host.textContent = '';
  const bad = importEntries.filter((e) => e.error).length;
  const fresh = importEntries.filter((e) => !e.error && !scripts.some((s) => s.id === e.id)).length;
  // 三句话分三行：总数与分类、坏条目、勾选规则。挤成一行时"默认全不勾选"这条
  // 最容易被扫过去，而它恰恰是这页唯一的安全说明（ADR-0013）。
  const summary = $('importSummary');
  summary.textContent = '';
  const line = (text, cls) => {
    const p = document.createElement('p');
    if (cls) p.className = cls;
    p.textContent = text;
    summary.appendChild(p);
  };
  line(t(filesMode ? 'import_files_summary' : 'import_summary', {
    count: importEntries.length, fresh, update: importEntries.length - bad - fresh,
  }));
  if (bad) line(t('import_summary_bad', { count: bad }), 'hint warn');
  line(t('import_summary_note'));
  for (const entry of importEntries) host.appendChild(importRow(entry));
  updateApproveButton();
}

function syncImportChecks() {
  for (const e of importEntries) {
    if (e.checkbox) e.checkbox.checked = e.selected;
    if (e.wrap) e.wrap.classList.toggle('selected', e.selected);
  }
}

function importRow(entry) {
  const wrap = document.createElement('div');
  wrap.className = 'importEntry' + (entry.error ? ' bad' : '') + (entry.selected ? ' selected' : '');
  entry.wrap = wrap;

  const label = entry.error
    ? (entry.fileName || t('import_entry_broken', { index: entry.index + 1 }))
    : entry.id;
  // 复选框独占一列并与内容区对齐：批量勾选时要能一眼扫出哪些选中了
  const select = document.createElement('label');
  select.className = 'select';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.disabled = Boolean(entry.error);
  cb.checked = entry.selected;
  cb.setAttribute('aria-label', label);
  cb.onchange = () => {
    setEntrySelected(importEntries, entry, cb.checked);
    syncImportChecks();
    updateApproveButton();
  };
  entry.checkbox = cb;
  select.appendChild(cb);

  const body = document.createElement('div');
  body.className = 'content';
  const head = document.createElement('div');
  head.className = 'head';
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = label;
  head.appendChild(name);
  if (!entry.error) {
    const existing = scripts.find((s) => s.id === entry.id);
    const tag = document.createElement('span');
    tag.className = 'badge';
    tag.textContent = existing ? t('import_badge_update') : t('import_badge_new');
    head.appendChild(tag);
    if (entry.enabled === false) {
      const off = document.createElement('span');
      off.className = 'badge off';
      off.textContent = t('import_badge_disabled');
      head.appendChild(off);
    }
    if (entry.duplicate) {
      const dup = document.createElement('span');
      dup.className = 'badge warn';
      dup.textContent = t('import_badge_duplicate');
      head.appendChild(dup);
    }
  }
  body.appendChild(head);

  const detail = document.createElement('div');
  detail.className = 'detail';
  if (entry.error) {
    // 按错误码取本地化文案，解析器原文只作详情（ADR-0012）——英文界面里不该冒中文
    const { text, detail: raw } = describeError(t, entry.errorCode, entry.error);
    const p = document.createElement('p');
    p.className = 'hint warn';
    p.textContent = text ?? raw;
    detail.appendChild(p);
    if (text && raw) {
      const det = document.createElement('p');
      det.className = 'faint';
      det.textContent = t('install_detail_with', { detail: raw });
      detail.appendChild(det);
    }
  } else {
    const existing = scripts.find((s) => s.id === entry.id);
    const summaryLine = document.createElement('p');
    summaryLine.className = 'faint';
    const summaryParts = [entry.description || t('import_no_description'), entry.matches.join(', ')];
    const writable = (entry.methods ?? DEFAULT_METHODS).filter((m) => WRITE_METHODS.has(m));
    if (writable.length) summaryParts.push(t('import_methods_write_summary', { methods: writable.join(', ') }));
    if (entry.excludes?.length) summaryParts.push(t('import_excludes_summary', { excludes: entry.excludes.join(', ') }));
    summaryLine.textContent = summaryParts.join(' · ');
    detail.appendChild(summaryLine);
    if (entry.warnings?.length) detail.appendChild(buildWarningsBlock(entry.warnings, 'approval_warnings_title'));
    if (entry.duplicate) {
      const warn = document.createElement('p');
      warn.className = 'hint warn';
      warn.textContent = t('import_duplicate_note');
      detail.appendChild(warn);
    }
    // 审计详情与单脚本批准卡片同源：元数据 / 契约 / 差异 / 完整源码。
    // 覆盖已安装脚本的行默认展开（差异需要一眼可见），新增行默认折叠。
    const audit = document.createElement('details');
    audit.className = 'audit';
    audit.open = Boolean(existing);
    const toggle = document.createElement('summary');
    toggle.textContent = t('import_audit_toggle');
    audit.appendChild(toggle);
    audit.appendChild(buildAuditDetails(entry));
    detail.appendChild(audit);
  }
  body.appendChild(detail);
  wrap.append(select, body);
  return wrap;
}

function updateApproveButton() {
  const n = importEntries.filter((e) => e.selected && !e.error).length;
  const btn = $('approveSelected');
  btn.textContent = t('import_approve_selected', { count: n }); // 数量写在按钮上
  btn.disabled = n === 0;
  btn.setAttribute('aria-disabled', String(n === 0));
}

function cancelImport() {
  importEntries = [];
  importSettings = {};
  importKind = 'pack';
  $('importList').textContent = '';
  closeOverlay($('importOverlay'));
}

$('selectAll').addEventListener('click', () => {
  selectAllEntries(importEntries);
  syncImportChecks();
  updateApproveButton();
});
$('selectNone').addEventListener('click', () => {
  selectNoneEntries(importEntries);
  syncImportChecks();
  updateApproveButton();
});
$('cancelImport').addEventListener('click', cancelImport);

$('approveSelected').addEventListener('click', async () => {
  const chosen = importEntries.filter((e) => e.selected && !e.error);
  if (chosen.length === 0) return;
  for (const e of chosen) {
    // 配置包导入覆盖本机状态（导出带状态、导入覆盖）；文件导入没有启用状态字段，
    // 沿用 store.install 的默认语义：保留本机当前的启用/停用选择。
    const opts = importKind === 'pack' ? { enabled: e.enabled } : undefined;
    await store.install({
      id: e.id, namespace: e.namespace, name: e.name, description: e.description,
      version: e.version, matches: e.matches, excludes: e.excludes, methods: e.methods,
      entry: e.entry, timeoutSeconds: e.timeoutSeconds, visible: e.visible,
      contract: e.contract, source: e.source,
    }, opts);
  }
  let appliedConcurrency = null;
  if (importKind === 'pack' && Number.isInteger(importSettings?.concurrency)) {
    appliedConcurrency = importSettings.concurrency;
    await storage.set({ concurrency: appliedConcurrency });
    $('concurrency').value = appliedConcurrency;
  }
  await api.runtime.sendMessage({ type: 'refresh' });
  cancelImport();
  // 并发上限被包里的值覆盖了：不说明的话，用户只会发现设置"自己变了"
  showNotice(appliedConcurrency
    ? `${t('import_done', { count: chosen.length })} ${t('import_done_concurrency', { value: appliedConcurrency })}`
    : t('import_done', { count: chosen.length }));
  await refreshScripts();
});

// ---------- 任务页（ADR-0020）----------
// 列出宿主侧排队中与执行中的调用；排队中可直接取消，执行中取消需行内确认（副作用可能已发生）。

let tasksView = { response: null, tasks: [] };
let tasksSig = '';
let confirmingTaskId = null;

async function refreshTasks({ force = false } = {}) {
  if (!force && $('panelTasks').hidden) return;
  let r;
  try { r = await api.runtime.sendMessage({ type: 'tasks' }); }
  catch { r = { ok: false, reason: 'offline' }; }
  const tasks = r?.ok ? (r.tasks ?? []) : [];
  if (confirmingTaskId && !tasks.some((task) => task.id === confirmingTaskId && task.state === 'running'))
    confirmingTaskId = null;
  const sig = JSON.stringify([r?.ok, r?.reason, tasks, i18n.lang, confirmingTaskId]);
  tasksView = { response: r, tasks };
  if (!force && sig === tasksSig) return;
  tasksSig = sig;
  renderTasks();
}

function tasksStatusText(r) {
  if (r?.ok) return t('tasks_count', { count: tasksView.tasks.length });
  return t(r?.reason === 'timeout' ? 'tasks_query_timeout' : 'tasks_offline');
}

function renderTasks() {
  const { response: r, tasks } = tasksView;
  $('tasksHint').textContent = tasksStatusText(r);
  const tbody = $('taskRows');
  tbody.textContent = '';
  for (const task of tasks) tbody.appendChild(taskRow(task));
  $('tasksEmpty').hidden = !r?.ok || tasks.length > 0;
}

function taskRow(task) {
  const frag = document.createDocumentFragment();
  const running = task.state === 'running';
  const tr = document.createElement('tr');

  const id = document.createElement('td');
  id.className = 'mono';
  id.textContent = task.id;

  const cap = document.createElement('td');
  cap.className = 'mono';
  cap.textContent = task.capability ?? '—';

  const executor = document.createElement('td');
  executor.textContent = task.executor ?? '—';

  const state = document.createElement('td');
  const badge = document.createElement('span');
  badge.className = running ? 'badge on' : 'badge warn';
  badge.textContent = running ? t('task_state_running') : t('task_state_queued');
  state.appendChild(badge);

  const time = document.createElement('td');
  time.className = 'time';
  const ts = running ? (task.startedAt ?? task.queuedAt) : task.queuedAt;
  time.textContent = ts ? fmtTime(ts, i18n.lang) : '—';
  time.title = ts ? fmtDateTime(ts, i18n.lang) : '';

  const action = document.createElement('td');
  const cancelBtn = document.createElement('button');
  cancelBtn.className = running ? 'small danger' : 'small';
  cancelBtn.textContent = t('task_cancel');
  cancelBtn.onclick = () => {
    if (running) {
      confirmingTaskId = task.id;
      renderTasks();
    } else {
      cancelTask(task.id);
    }
  };
  action.appendChild(cancelBtn);
  tr.append(id, cap, executor, state, time, action);
  frag.appendChild(tr);

  if (running && confirmingTaskId === task.id) {
    const detail = document.createElement('tr');
    detail.className = 'detail';
    const cell = document.createElement('td');
    cell.colSpan = 6;
    const bar = document.createElement('div');
    bar.className = 'confirm-bar';
    const text = document.createElement('p');
    text.textContent = t('task_cancel_running_text');

    const check = document.createElement('label');
    check.className = 'confirm';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    const cbLabel = document.createElement('span');
    cbLabel.textContent = t('task_cancel_running_confirm');
    check.append(cb, cbLabel);

    const tools = document.createElement('div');
    tools.className = 'toolbar';
    const back = document.createElement('button');
    back.className = 'small';
    back.textContent = t('task_cancel_back');
    back.onclick = () => { confirmingTaskId = null; renderTasks(); };
    const yes = document.createElement('button');
    yes.className = 'small danger';
    yes.textContent = t('task_cancel_running_yes');
    yes.disabled = true;
    yes.setAttribute('aria-disabled', 'true');
    cb.onchange = () => {
      yes.disabled = !cb.checked;
      yes.setAttribute('aria-disabled', String(!cb.checked));
    };
    yes.onclick = async () => {
      if (!cb.checked) return;
      confirmingTaskId = null;
      await cancelTask(task.id);
    };
    tools.append(check, back, yes);
    bar.append(text, tools);
    cell.appendChild(bar);
    detail.appendChild(cell);
    frag.appendChild(detail);
  }
  return frag;
}

async function cancelTask(id) {
  let r;
  try { r = await api.runtime.sendMessage({ type: 'cancel_task', id }); }
  catch { r = { ok: false, reason: 'offline' }; }
  const item = r?.ok ? (r.result ?? []).find((x) => x.id === id) : null;
  if (item?.cancelled) $('tasksMsg').textContent = t('task_cancelled', { id });
  else if (item) $('tasksMsg').textContent = t(item.reason === 'unconfirmed' ? 'task_cancel_unconfirmed' : 'task_not_found', { id });
  else $('tasksMsg').textContent = t(r?.reason === 'timeout' ? 'tasks_query_timeout' : 'tasks_offline');
  await refreshTasks({ force: true });
}

// 清空排队是危险操作：确认勾选解锁，点击时再校验一次（ADR-0013）
$('clearQueueConfirm').addEventListener('change', (e) => {
  $('clearQueue').disabled = !e.target.checked;
  $('clearQueue').setAttribute('aria-disabled', String(!e.target.checked));
});
$('clearQueue').addEventListener('click', async () => {
  if (!$('clearQueueConfirm').checked) return;
  let r;
  try { r = await api.runtime.sendMessage({ type: 'clear_queue' }); }
  catch { r = { ok: false, reason: 'offline' }; }
  $('clearQueueConfirm').checked = false;
  $('clearQueue').disabled = true;
  $('clearQueue').setAttribute('aria-disabled', 'true');
  if (r?.ok) $('tasksMsg').textContent = t('tasks_cleared', { count: r.result?.cancelled ?? 0 });
  else $('tasksMsg').textContent = t(r?.reason === 'timeout' ? 'tasks_query_timeout' : 'tasks_offline');
  await refreshTasks({ force: true });
});

// ---------- 调用记录 ----------

function statusLabel(status) {
  const key = statusTextKey(status);
  return key ? t(key) : status;
}

function syncStatusOptions() {
  const sel = $('logStatus');
  const current = sel.value;
  if (current) knownStatuses.add(current);
  const all = [...knownStatuses].sort((a, b) => {
    const rank = (s) => (s === 'ok' ? 0 : s === 'UNKNOWN' ? 1 : 2);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  const sig = all.join(',') + '|' + i18n.lang;
  if (sel.dataset.sig === sig) return;
  sel.textContent = '';
  const head = document.createElement('option');
  head.value = '';
  head.textContent = t('log_status_all');
  sel.appendChild(head);
  for (const s of all) {
    const o = document.createElement('option');
    o.value = s;
    o.textContent = statusLabel(s);
    sel.appendChild(o);
  }
  sel.dataset.sig = sig;
  sel.value = all.includes(current) ? current : '';
}

async function refreshLog({ force = false } = {}) {
  const capability = $('logSearch').value.trim();
  const status = $('logStatus').value;
  let r;
  try { r = await log.list({ capability, status, limit: logLimit }); }
  catch { $('logHint').textContent = t('log_read_failed'); return; }

  const newest = r.records[0];
  // 数据没变就不重绘：3 秒一次轮询，重绘会打断正在看的行与展开的详情
  const sig = [r.total, r.matched, newest?.id, newest?.status, newest?.durationMs, capability, status, logLimit, i18n.lang].join('|');
  if (!force && sig === lastLogSig) return;
  lastLogSig = sig;

  for (const rec of r.records) knownStatuses.add(rec.status);
  syncStatusOptions();

  const bits = [t('log_retention')];
  if (r.total && r.matched !== r.total) bits.push(t('log_filtered', { count: r.matched }));
  if (r.droppedCount) bits.push(t('log_dropped', { count: r.droppedCount }));
  $('logHint').textContent = bits.join(t('list_sep'));

  const tbody = $('logRows');
  tbody.textContent = '';
  let day = '';
  for (const rec of r.records) {
    const key = localDayKey(rec.at);
    if (key !== day) {
      day = key;
      tbody.appendChild(dayRow(rec.at));
    }
    const { main, detail } = logRows(rec);
    tbody.append(main, detail);
  }
  $('logEmpty').hidden = r.total > 0;
  $('moreLog').hidden = r.matched <= r.records.length;
  $('moreLog').textContent = t('log_more', { count: LOG_PAGE });
}

function dayRow(ts) {
  const tr = document.createElement('tr');
  tr.className = 'day';
  const td = document.createElement('td');
  td.colSpan = 5;
  const today = localDayKey(Date.now());
  const yesterday = localDayKey(Date.now() - 86_400_000);
  const key = localDayKey(ts);
  td.textContent = key === today ? t('log_day_today') : key === yesterday ? t('log_day_yesterday') : fmtDate(ts, i18n.lang);
  tr.appendChild(td);
  return tr;
}

function logRows(rec) {
  const tr = document.createElement('tr');
  tr.className = 'log-row' + (rec.status === 'UNKNOWN' ? ' unknown' : '');
  tr.tabIndex = 0;
  tr.setAttribute('aria-expanded', 'false');

  const time = document.createElement('td');
  time.className = 'time';
  time.textContent = fmtTime(rec.at, i18n.lang);
  // 悬停给完整时间与执行器（规格：时间列本地时区 HH:mm:ss，悬停给完整时间与执行器）
  time.title = `${fmtDateTime(rec.at, i18n.lang)} · ${t('log_detail_executor')} ${rec.executor ?? '—'}`;

  const cap = document.createElement('td');
  cap.textContent = rec.capability || rec.name || '—';
  if (rec.version) {
    const v = document.createElement('span');
    v.className = 'badge';
    v.textContent = rec.version;
    cap.append(' ', v);
  }

  const params = document.createElement('td');
  params.className = 'params';
  params.textContent = paramsSummary(rec);

  const status = document.createElement('td');
  const st = document.createElement('span');
  st.className = `st ${rec.status === 'ok' ? 'ok' : rec.status === 'UNKNOWN' ? 'unknown' : 'err'}`;
  st.textContent = statusLabel(rec.status);
  status.appendChild(st);
  if (rec.resultBytes != null) {
    const bytes = document.createElement('span');
    bytes.className = 'faint';
    bytes.textContent = ' · ' + fmtBytes(rec.resultBytes, i18n.lang);
    status.appendChild(bytes);
  }

  const dur = document.createElement('td');
  dur.className = 'time';
  dur.textContent = fmtDuration(rec.durationMs);

  tr.append(time, cap, params, status, dur);

  // 详情行：点开看完整参数与调用 id——title 悬停对键盘和触屏都不可用
  const detail = document.createElement('tr');
  detail.className = 'detail';
  detail.hidden = true;
  const cell = document.createElement('td');
  cell.colSpan = 5;
  cell.appendChild(detailGrid(rec));
  detail.appendChild(cell);

  const toggle = () => {
    detail.hidden = !detail.hidden;
    tr.setAttribute('aria-expanded', String(!detail.hidden));
  };
  tr.addEventListener('click', toggle);
  tr.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
  });
  return { main: tr, detail };
}

function detailGrid(rec) {
  const dl = document.createElement('dl');
  dl.className = 'detail-grid';
  const add = (key, value) => {
    const dt = document.createElement('dt');
    dt.textContent = t(key);
    const dd = document.createElement('dd');
    dd.textContent = value;
    dl.append(dt, dd);
  };
  add('log_detail_time', fmtDateTime(rec.at, i18n.lang));
  add('log_detail_executor', rec.executor ?? '—');
  add('log_detail_id', rec.id ?? '—');
  // 失败要看三样：原始错误码（排障与搜索用）、人话（已经显示在状态列）、下一步。
  if (rec.status !== 'ok') add('log_detail_code', rec.status);
  if (rec.paramsRedacted) add('log_detail_params', t('log_detail_redacted'));
  else if (rec.params !== undefined) {
    add('log_detail_params', (rec.paramsTruncated ?? JSON.stringify(rec.params)) + (rec.paramsTruncated !== undefined ? t('log_detail_truncated') : ''));
  }
  if (rec.resultBytes != null) add('log_detail_result_bytes', fmtBytes(rec.resultBytes, i18n.lang));
  const nextKey = nextStepKey(rec.status);
  if (nextKey) add('log_detail_next', t(nextKey));
  return dl;
}

// 参数列：截断过就显示前缀并标省略号，脱敏过就明说"未记录"——不能让人把
// "没记参数"读成"这次调用没带参数"。
function paramsSummary(r) {
  if (r.paramsRedacted) return t('log_params_redacted');
  if (r.paramsTruncated !== undefined) return r.paramsTruncated + '…';
  if (r.params === undefined) return '—';
  try { return JSON.stringify(r.params); } catch { return '—'; }
}

$('logSearch').addEventListener('input', () => { logLimit = LOG_PAGE; refreshLog({ force: true }); });
$('logStatus').addEventListener('change', () => { logLimit = LOG_PAGE; refreshLog({ force: true }); });
$('moreLog').addEventListener('click', () => { logLimit += LOG_PAGE; refreshLog({ force: true }); });

$('exportLog').addEventListener('click', async () => {
  const text = await log.exportJsonl({ capability: $('logSearch').value.trim(), status: $('logStatus').value });
  if (!text) { $('logMsg').textContent = t('log_nothing_to_export'); return; }
  download(text, logFileName(), 'application/x-ndjson');
  $('logMsg').textContent = t('log_exported', { count: text.trimEnd().split('\n').length });
});

// 清空记录：确认勾选 + 按钮，勾选文案写明不可恢复（ADR-0013）
$('clearLogConfirm').addEventListener('change', (e) => {
  $('clearLog').disabled = !e.target.checked;
  $('clearLog').setAttribute('aria-disabled', String(!e.target.checked));
});
$('clearLog').addEventListener('click', async () => {
  if (!$('clearLogConfirm').checked) return;
  await api.runtime.sendMessage({ type: 'log_clear' });
  $('clearLogConfirm').checked = false;
  $('clearLog').disabled = true;
  $('clearLog').setAttribute('aria-disabled', 'true');
  $('logMsg').textContent = t('log_cleared');
  logLimit = LOG_PAGE;
  await refreshLog({ force: true });
});

window.addEventListener('focus', () => refreshLog());

// ---------- 设置 ----------

$('saveConcurrency').addEventListener('click', async () => {
  const n = Number($('concurrency').value);
  if (!Number.isInteger(n) || n < 1 || n > 64) return;
  await storage.set({ concurrency: n });
  await api.runtime.sendMessage({ type: 'refresh' });
  $('concurrencyMsg').textContent = t('action_saved');
  setTimeout(() => { $('concurrencyMsg').textContent = ''; }, 1500);
});

$('logParams').addEventListener('change', async () => {
  const on = $('logParams').checked;
  await storage.set({ logParams: on });
  $('logMsg').textContent = on ? t('settings_log_params_on') : t('settings_log_params_off');
});

$('uiLang').addEventListener('change', async () => {
  const pref = $('uiLang').value;
  await storage.set({ uiLang: pref });
  await i18n.setPref(pref);
  // 后台注入的安装横幅也得跟着换语言；它读的是同一份偏好，但只有它自己重新加载才会生效
  api.runtime.sendMessage({ type: 'ui_lang', pref }).catch(() => {});
});

// 重新配对同样走带完整路径的 pair 命令：/pair 没有令牌时打不开，复制命令由宿主生成带令牌链接。
for (const [id, restoreKey] of [['openPair', 'settings_pair_copy'], ['emptyPair', 'action_copy_pair_cmd']]) {
  $(id).addEventListener('click', async () => {
    const cmd = `${hostPlatform.prefix} pair`;
    try { await navigator.clipboard.writeText(cmd); } catch { return; }
    $(id).textContent = t('action_copied');
    setTimeout(() => { $(id).textContent = t(restoreKey); }, 1500);
  });
}

// 空状态第 2 步的"从链接"：直接在新标签页打开脚本地址，扩展会在那一页出安装横幅
//（ADR-0009）。这里只负责打开——能不能装由横幅说了算，地址不像脚本就是静默。
$('emptyUrlForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const raw = $('emptyUrl').value.trim();
  if (!raw) return;
  let url;
  try { url = new URL(raw); } catch { $('emptyUrl').focus(); return; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') { $('emptyUrl').focus(); return; }
  api.tabs.create({ url: url.href });
  $('emptyUrl').value = '';
});

// 空状态第 3 步的命令要能一键复制：让用户去终端手打一遍，是把"最后一步"变成摩擦。
$('emptyCmd').addEventListener('click', async () => {
  const cmd = $('emptyCmd').textContent;
  try { await navigator.clipboard.writeText(cmd); } catch { return; } // 剪贴板不可用时保持原样
  $('emptyCmd').textContent = t('action_copied');
  setTimeout(() => { $('emptyCmd').textContent = cmd; }, 1500);
});

$('clearCredConfirm').addEventListener('change', (e) => {
  $('clearCredential').disabled = !e.target.checked;
  $('clearCredential').setAttribute('aria-disabled', String(!e.target.checked));
});
$('clearCredential').addEventListener('click', async () => {
  if (!$('clearCredConfirm').checked) return;
  await api.runtime.sendMessage({ type: 'clear_credential' });
  $('clearCredConfirm').checked = false;
  $('clearCredential').disabled = true;
  $('clearCredential').setAttribute('aria-disabled', 'true');
  await refreshStatus();
});

// 浏览器用户脚本 API（userScripts）可用性探测：这是平台的注入能力，与 AgentScript 脚本格式无关。
async function checkSetup() {
  try {
    const us = api.userScripts;
    if (!us) throw new Error('no api');
    await us.getScripts();
    $('setupHint').hidden = true;
  } catch {
    if (api.permissions?.request) {
      try {
        const granted = await api.permissions.request({ permissions: ['userScripts'] });
        if (granted) { $('setupHint').hidden = true; return; }
      } catch { /* 落到下面的提示 */ }
    }
    $('setupHint').hidden = false;
    $('setupHint').textContent = t('setup_userscripts_unavailable');
  }
}

// ---------- 编辑器（全屏）----------

let editorDiagnosticTimer = null;

function mountEditor(text) {
  if (!editorView) {
    editorView = new EditorView({
      doc: text,
      extensions: [
        basicSetup,
        javascript(),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            syncEditorDirty();
            scheduleEditorDiagnostics();
          }
        }),
      ],
      parent: $('editorHost'),
    });
  } else {
    editorView.dispatch({ changes: { from: 0, to: editorView.state.doc.length, insert: text } });
  }
}

function scheduleEditorDiagnostics() {
  clearTimeout(editorDiagnosticTimer);
  editorDiagnosticTimer = setTimeout(renderEditorDiagnostics, 250);
}

// 编辑器实时显示与宿主 validate / 批准卡片同一套错误码与启发式警告。
function renderEditorDiagnostics() {
  if (!editorView) return;
  const source = editorView.state.doc.toString();
  const diag = diagnoseScript(source);
  if (diag.errors.length) {
    showParseError($('editorError'), diag.errors[0]);
  } else {
    $('editorError').hidden = true;
  }
  const host = $('editorWarnings');
  host.textContent = '';
  if (diag.warnings.length) {
    host.appendChild(buildWarningsBlock(diag.warnings, 'editor_warnings_title'));
    host.hidden = false;
  } else {
    host.hidden = true;
  }
}

function editorDirty() {
  return Boolean(editorView) && editorView.state.doc.toString() !== editorInitial;
}

function syncEditorDirty() {
  $('editorDirty').hidden = !editorDirty();
}

// 编辑器内的内联确认条（ADR-0013）：两个不可逆动作——放弃未保存改动、改标识导致删旧脚本——
// 都要先勾选才可点。不用浏览器 confirm()：弹窗会被习惯化，而且它把"点了就执行"藏在
// 一个不看字的对话框里；内联条让后果一直摆在眼前。
let confirmAction = null;

function askInEditor({ text, label, yes, action }) {
  confirmAction = action;
  $('editorConfirmText').textContent = text;
  $('editorConfirmLabel').textContent = label;
  $('editorConfirmYes').textContent = yes;
  $('editorConfirmCb').checked = false;
  $('editorConfirmYes').disabled = true;
  $('editorConfirmYes').setAttribute('aria-disabled', 'true');
  $('editorConfirm').hidden = false;
  $('editorConfirmCb').focus();
}

function closeEditorConfirm() {
  confirmAction = null;
  $('editorConfirm').hidden = true;
}

$('editorConfirmCb').addEventListener('change', (e) => {
  $('editorConfirmYes').disabled = !e.target.checked;
  $('editorConfirmYes').setAttribute('aria-disabled', String(!e.target.checked));
});
$('editorConfirmNo').addEventListener('click', closeEditorConfirm);
$('editorConfirmYes').addEventListener('click', async () => {
  if (!$('editorConfirmCb').checked || !confirmAction) return;
  const action = confirmAction;
  closeEditorConfirm();
  await action();
});

function openEditor({ id, source, baseline }) {
  editingId = id ?? null;
  // baseline 仅在「旧版本恢复」时传入：内容仍是旧源码，但脏检测以当前已安装源码为基准，
  // 让界面直接标出未保存，避免用户以为已经替换成功
  editorInitial = baseline ?? source;
  $('editorTitle').textContent = editingId ? t('editor_title_edit', { id: editingId }) : t('editor_title_new');
  $('editorHint').textContent = t('editor_hint');
  $('editorError').hidden = true;
  $('editorWarnings').hidden = true;
  // 新建脚本可选模板（与 `agentscript new` 同一套模板）；编辑已有脚本时不显示模板选择
  $('editorTemplateWrap').hidden = Boolean(editingId);
  $('editorTemplate').value = editingId ? '' : 'read';
  closeEditorConfirm();
  mountEditor(source);
  syncEditorDirty();
  renderEditorDiagnostics();
  openOverlay($('editorOverlay'), { focus: '.cm-content', onEscape: closeEditor });
  requestAnimationFrame(syncEditorDirty);
}

$('newScript').addEventListener('click', () => openEditor({ source: NEW_SCRIPT_SKELETON }));

function applyEditorTemplate(template) {
  if (!editorView) return;
  const source = templateSkeleton(template);
  editorView.dispatch({ changes: { from: 0, to: editorView.state.doc.length, insert: source } });
  syncEditorDirty();
  renderEditorDiagnostics();
}

$('editorTemplate').addEventListener('change', () => {
  const template = $('editorTemplate').value;
  if (!template || editingId) return;
  const apply = () => applyEditorTemplate(template);
  if (editorDirty()) {
    askInEditor({
      text: t('editor_template_replace_text'),
      label: t('editor_template_replace_label'),
      yes: t('editor_template_replace_yes'),
      action: apply,
    });
    return;
  }
  apply();
});

function closeEditor() {
  if (editorDirty()) {
    askInEditor({
      text: t('editor_unsaved_text'),
      label: t('editor_unsaved_confirm'),
      yes: t('editor_discard'),
      action: () => {
        editingId = null;
        closeOverlay($('editorOverlay'));
      },
    });
    return;
  }
  editingId = null;
  closeOverlay($('editorOverlay'));
}

function focusEditorLine(line) {
  if (!editorView || !line) return;
  const n = Math.min(Math.max(1, Number(line)), editorView.state.doc.lines);
  editorView.dispatch({ selection: { anchor: editorView.state.doc.line(n).from }, scrollIntoView: true });
  editorView.focus();
}

async function saveEditor() {
  const source = editorView.state.doc.toString();
  let next;
  try {
    next = store.prepare(source);
  } catch (e) {
    showParseError($('editorError'), e);
    focusEditorLine(e.line);
    return;
  }
  // 标识变了 = 换了身份，不是改内容。删旧建新不可逆，必须先有显式意图（ADR-0013）
  if (isRename(editingId, next.id)) {
    const from = editingId;
    const to = next.id;
    askInEditor({
      text: t('editor_rename_text', { from, to }),
      label: t('editor_rename_confirm', { from, to }),
      yes: t('editor_rename_yes'),
      action: () => commitSave(next, source, from),
    });
    return;
  }
  await commitSave(next, source, null);
}

// 真正落盘。oldId 非空表示这是一次改标识：先删旧脚本再建新的。
async function commitSave(next, source, oldId) {
  if (oldId) await store.remove(oldId);
  const r = await store.install(next);
  await api.runtime.sendMessage({ type: 'refresh' });
  editorInitial = source;
  editingId = null;
  closeOverlay($('editorOverlay'));
  showNotice(r.replacing ? t('editor_saved_update', { id: r.id }) : t('editor_saved', { id: r.id }));
  await refreshScripts();
}

$('editorBack').addEventListener('click', closeEditor);
$('saveScript').addEventListener('click', saveEditor);
$('exportScript').addEventListener('click', () => {
  const source = editorView.state.doc.toString();
  if (!source.trim()) return;
  let name = 'script';
  try { name = store.prepare(source).name; } catch { /* 源码不合法也允许导出，用兜底名 */ }
  download(source, exportFileName(name), 'text/javascript');
});
document.addEventListener('keydown', (e) => {
  if (!$('editorOverlay').hidden && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    saveEditor();
  }
});
window.addEventListener('beforeunload', (e) => {
  if (!$('editorOverlay').hidden && editorDirty()) { e.preventDefault(); e.returnValue = ''; }
});

// ---------- 编辑器试跑（P1.4，议题 #19）----------
// 当前编辑器内容（含未保存修改）+ 参数，经后台同一引擎在临时页执行一次；
// 不写脚本库、不写调用记录、不写调试快照，诊断只在本模态里展示。
let trialRunning = false;
let trialId = null;
let trialOutcome = null;
let trialSeq = 0;

function newTrialId() {
  return `trial-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeNode(tag, className = '', text = '') {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== '') el.textContent = text;
  return el;
}

function syncTrialControls() {
  $('trialRun').disabled = trialRunning;
  $('trialCancel').hidden = !trialRunning;
  $('trialCancel').disabled = false;
  $('trialStatus').textContent = trialRunning ? t('trial_running') : '';
}

function openTrial() {
  if (!editorView) return;
  trialRunning = false;
  trialId = null;
  trialOutcome = null;
  $('trialParamsError').hidden = true;
  $('trialParamsError').textContent = '';
  syncTrialControls();
  renderTrialOutcome();
  openOverlay($('trialOverlay'), { focus: '#trialRun', onEscape: closeTrial });
}

function closeTrial() {
  if (trialRunning && trialId) {
    const id = trialId;
    trialSeq += 1; // 忽略这一轮迟到的结果
    trialRunning = false;
    trialId = null;
    api.runtime.sendMessage({ type: 'editor_trial_cancel', id }).catch(() => {});
  }
  closeOverlay($('trialOverlay'));
  $('trialParamsError').hidden = true;
  // 恢复编辑器的模态语义：嵌套覆盖层关闭后，Esc 与 Tab 焦点循环仍要落在编辑器上
  if (!$('editorOverlay').hidden) openOverlay($('editorOverlay'), { focus: '#trialScript', onEscape: closeEditor });
}

function parseTrialParams() {
  const raw = $('trialParams').value.trim();
  if (!raw) return { ok: true, params: {} };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { ok: false, message: t('trial_params_invalid', { detail: e?.message ?? String(e) }) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: t('trial_params_not_object') };
  }
  return { ok: true, params: parsed };
}

async function startTrialRun() {
  if (trialRunning || !editorView) return;
  const checked = parseTrialParams();
  const errEl = $('trialParamsError');
  if (!checked.ok) {
    errEl.textContent = checked.message;
    errEl.hidden = false;
    $('trialParams').focus();
    return;
  }
  errEl.hidden = true;
  errEl.textContent = '';
  const token = ++trialSeq;
  const id = newTrialId();
  trialId = id;
  trialRunning = true;
  trialOutcome = null;
  renderTrialOutcome();
  syncTrialControls();
  const source = editorView.state.doc.toString();
  let response;
  try {
    response = await api.runtime.sendMessage({ type: 'editor_trial_run', id, source, params: checked.params });
  } catch (e) {
    response = { ok: false, error: { code: 'SYSTEM', message: String(e?.message ?? e) }, debug: null };
  }
  if (token !== trialSeq) return;
  trialRunning = false;
  trialId = null;
  trialOutcome = response && typeof response === 'object'
    ? response
    : { ok: false, error: { code: 'SYSTEM', message: '' }, debug: null };
  syncTrialControls();
  renderTrialOutcome();
}

async function cancelTrialRun() {
  if (!trialRunning || !trialId) return;
  $('trialCancel').disabled = true;
  try { await api.runtime.sendMessage({ type: 'editor_trial_cancel', id: trialId }); } catch { /* 结果由原请求返回 */ }
}

function renderTrialOutcome() {
  const wrap = $('trialOutcome');
  const resultWrap = $('trialResultWrap');
  const resultEl = $('trialResult');
  const errorEl = $('trialError');
  const diag = $('trialDiag');
  resultEl.textContent = '';
  resultWrap.hidden = true;
  errorEl.textContent = '';
  errorEl.hidden = true;
  diag.textContent = '';
  if (!trialOutcome) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  if (trialOutcome.ok) {
    resultEl.textContent = JSON.stringify(trialOutcome.result, null, 2) ?? String(trialOutcome.result);
    resultWrap.hidden = false;
  } else {
    const err = trialOutcome.error ?? {};
    const { text, detail } = describeError(t, err.code, err.message ?? '');
    const head = errorEl.appendChild(document.createElement('strong'));
    head.textContent = `${err.code ?? 'SYSTEM'}: ${text ?? detail}`;
    if (text && detail) errorEl.appendChild(document.createTextNode(` ${t('install_detail_with', { detail })}`));
    if (err.line) errorEl.appendChild(document.createTextNode(` ${t('line_at', { line: err.line })}`));
    errorEl.hidden = false;
  }
  renderTrialDiag(diag, trialOutcome.debug);
}

// 诊断从观测信封的 catalog/details 还原；所有内容都是不可信数据，只用 textContent 写入
function renderTrialDiag(host, debug) {
  if (!debug || typeof debug !== 'object') return;
  const meta = debug.meta ?? {};
  const catalog = debug.catalog ?? {};
  const details = debug.details ?? {};
  host.appendChild(makeNode('h3', '', t('trial_diag_title')));
  host.appendChild(makeNode('p', 'faint', t('trial_diag_meta', {
    browser: meta.browser ?? '—',
    origin: meta.origin ?? '—',
  })));
  if (Array.isArray(meta.coverage) && meta.coverage.length) {
    host.appendChild(makeNode('p', 'faint', t('trial_diag_coverage', { items: meta.coverage.join(', ') })));
  }
  if (Array.isArray(meta.gaps) && meta.gaps.length) {
    host.appendChild(makeNode('p', 'faint', t('trial_diag_gaps', { items: meta.gaps.join(', ') })));
  }
  const runtime = Array.isArray(details.runtime) ? details.runtime : [];
  const stages = runtime.filter((e) => e?.kind === 'stage');
  if (stages.length) {
    const sec = makeNode('section', 'trial-section');
    sec.appendChild(makeNode('h4', '', t('trial_diag_stages', { count: stages.length })));
    const ul = makeNode('ul', 'trial-list');
    for (const s of stages) {
      ul.appendChild(makeNode('li', 'mono', t('trial_diag_stage_line', {
        name: s.name ?? '', durationMs: s.durationMs ?? 0, sinceStartMs: s.sinceStartMs ?? 0,
      })));
    }
    sec.appendChild(ul);
    host.appendChild(sec);
  }
  const errors = runtime.filter((e) => e?.kind === 'error');
  if (errors.length) {
    const sec = makeNode('section', 'trial-section');
    sec.appendChild(makeNode('h4', '', t('trial_diag_errors', { count: errors.length })));
    for (const e of errors) {
      const parts = [String(e.code ?? e.name ?? e.kind)];
      if (e.stage) parts.push(String(e.stage));
      if (e.line != null) parts.push(t('line_at', { line: e.line }));
      const item = document.createElement('details');
      item.className = 'trial-item';
      item.open = true;
      item.appendChild(makeNode('summary', '', parts.join(' · ')));
      item.appendChild(makeNode('pre', 'trial-pre mono', JSON.stringify(e, null, 2)));
      sec.appendChild(item);
    }
    host.appendChild(sec);
  }
  const consoleEntries = runtime.filter((e) => e?.kind === 'console');
  if (consoleEntries.length) {
    const sec = makeNode('section', 'trial-section');
    sec.appendChild(makeNode('h4', '', t('trial_diag_console', { count: consoleEntries.length })));
    const ul = makeNode('ul', 'trial-list');
    for (const c of consoleEntries) ul.appendChild(makeNode('li', 'mono', `${c.level ?? 'log'}: ${c.text ?? ''}`));
    sec.appendChild(ul);
    host.appendChild(sec);
  }
  const selectors = runtime.filter((e) => e?.kind === 'selector');
  if (selectors.length) {
    const sec = makeNode('section', 'trial-section');
    sec.appendChild(makeNode('h4', '', t('trial_diag_selectors', { count: selectors.length })));
    const ul = makeNode('ul', 'trial-list');
    for (const m of selectors) ul.appendChild(makeNode('li', 'mono', `${m.method ?? ''}(${m.selector ?? ''})`));
    sec.appendChild(ul);
    host.appendChild(sec);
  }
  const requests = Array.isArray(catalog.request) ? catalog.request : [];
  if (requests.length) {
    const detailById = new Map((Array.isArray(details.request) ? details.request : []).map((r) => [r?.id, r]));
    const sec = makeNode('section', 'trial-section');
    sec.appendChild(makeNode('h4', '', t('trial_diag_requests', { count: requests.length })));
    for (const r of requests) {
      const parts = [t('trial_diag_request_line', {
        method: r.method ?? '—', url: r.url ?? '', status: r.status ?? '—', durationMs: r.durationMs ?? '—',
      })];
      if (r.hasRequestShape) parts.push(t('trial_diag_request_shape'));
      if (r.hasResponseShape) parts.push(t('trial_diag_response_shape'));
      const item = document.createElement('details');
      item.className = 'trial-item';
      item.appendChild(makeNode('summary', '', parts.join(' · ')));
      const detail = detailById.get(r.id);
      if (detail) item.appendChild(makeNode('pre', 'trial-pre mono', JSON.stringify(detail, null, 2)));
      sec.appendChild(item);
    }
    host.appendChild(sec);
  }
  const pages = Array.isArray(catalog.page) ? catalog.page : [];
  if (pages.length) {
    const detailById = new Map((Array.isArray(details.page) ? details.page : []).map((p) => [p?.id, p]));
    const sec = makeNode('section', 'trial-section');
    sec.appendChild(makeNode('h4', '', t('trial_diag_page', { count: pages.length })));
    for (const p of pages) {
      const detail = detailById.get(p.id);
      const item = document.createElement('details');
      item.className = 'trial-item';
      item.appendChild(makeNode('summary', '', t('trial_diag_page_line', {
        phase: p.phase ?? '', title: detail?.title ?? p.title ?? '', url: detail?.url ?? p.url ?? '',
      })));
      if (detail?.html != null) item.appendChild(makeNode('pre', 'trial-pre mono', String(detail.html)));
      else if (detail) item.appendChild(makeNode('pre', 'trial-pre mono', JSON.stringify(detail, null, 2)));
      sec.appendChild(item);
    }
    host.appendChild(sec);
  }
}

$('trialScript').addEventListener('click', openTrial);
$('trialRun').addEventListener('click', startTrialRun);
$('trialCancel').addEventListener('click', cancelTrialRun);
$('trialClose').addEventListener('click', closeTrial);

// ---------- 开发会话（P2.2，议题 #17 / ADR-0028）----------
// 只读观测会话的状态面板：展示绑定标签页/剩余时间/网络观测授权，提供停止与清空。
// 会话只能由用户在工具栏弹窗里主动开启；Agent/CLI 不能在这里或后台开启。
let devStatus = { session: null, netAuthorized: false, netPendingReload: false, capture: null, frozen: [] };
let devNoticeKey = null;
let devExcludeLoaded = false;

// 授权后需要重载扩展/重启浏览器才生效：标记存 storage.session，重载/重启会清空它。
async function rememberDevNetPendingReload(pending) {
  try {
    const area = api.storage?.session;
    if (!area?.set || !area?.remove) return;
    if (pending) await area.set({ [DEV_NET_PENDING_KEY]: true });
    else await area.remove(DEV_NET_PENDING_KEY);
  } catch {
    // storage.session 不可用时仅保留本次页面内的提示
  }
}

function fmtDevClock(ms) {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function renderDev() {
  const session = devStatus.session;
  const frozen = Array.isArray(devStatus.frozen) ? devStatus.frozen : [];
  const frozenCount = frozen.length;
  const tabCount = session ? (Array.isArray(session.tabs) ? session.tabs.length : 1) : 0;
  $('devState').textContent = session
    ? t('dev_panel_active', { count: tabCount, remaining: fmtDevClock(session.remainingMs) })
    : (frozenCount ? t('dev_panel_frozen', { count: frozenCount }) : t('dev_panel_idle'));
  const capStats = session ? devStatus.capture : null;
  const statsEl = $('devStats');
  if (session && capStats) {
    statsEl.textContent = t('dev_stats', {
      requests: capStats.requests ?? 0,
      business: capStats.businessRequests ?? 0,
      pages: capStats.pages ?? 0,
    });
    statsEl.hidden = false;
  } else {
    statsEl.hidden = true;
    statsEl.textContent = '';
  }
  const tabUrls = session && Array.isArray(session.tabs)
    ? session.tabs.map((x) => x.url || x.origin || '').filter(Boolean)
    : [];
  $('devUrl').textContent = tabUrls.join('\n');
  $('devUrl').hidden = tabUrls.length === 0;
  $('devFrozenInfo').textContent = frozen.map((f) => t('dev_frozen_item', {
    id: f.snapshotId ?? '',
    origin: f.origin ?? '',
    pages: f.pages ?? 0,
    requests: f.requests ?? 0,
    createdAt: f.createdAt ?? '',
  })).join('\n');
  $('devFrozenInfo').hidden = frozenCount === 0;
  const authorized = session ? session.netAuthorized === true : devStatus.netAuthorized === true;
  const authorizedStatus = devStatus.netAuthorized === true;
  const pendingReload = authorizedStatus && devStatus.netPendingReload === true;
  const ineffective = !!session && session.netAuthorized === true && pendingReload;
  $('devNet').textContent = !authorized
    ? t('dev_net_off')
    : (ineffective ? t('net_authorized_ineffective') : (pendingReload ? t('net_authorized_pending') : t('dev_net_on')));
  let devGuideKey = null;
  if (session) {
    if (session.netAuthorized !== true) devGuideKey = 'net_guide_session';
    else if (pendingReload) devGuideKey = 'net_guide_session_ineffective';
  } else {
    if (!authorizedStatus) devGuideKey = 'net_guide_unauthorized';
    else if (pendingReload && devNoticeKey !== 'dev_net_granted_reload') devGuideKey = 'net_guide_reload';
  }
  $('devNetGuide').hidden = !devGuideKey;
  $('devNetGuide').textContent = devGuideKey ? t(devGuideKey) : '';
  const showDevGrant = !session && !authorizedStatus;
  const showDevReload = !session && authorizedStatus && pendingReload;
  $('devGrantNet').hidden = !showDevGrant;
  $('devReloadExt').hidden = !showDevReload;
  $('devGrantNet').disabled = !showDevGrant;
  $('devReloadExt').disabled = !showDevReload;
  $('devDone').hidden = !session;
  $('devStop').hidden = !session;
  $('devClear').hidden = !session;
  $('devFrozenClear').hidden = frozenCount === 0;
  $('devDone').disabled = !session;
  $('devFrozenClear').disabled = frozenCount === 0;
  $('devStop').disabled = !session;
  $('devClear').disabled = !session;
  $('devDone').setAttribute('aria-disabled', String(!session));
  $('devFrozenClear').setAttribute('aria-disabled', String(frozenCount === 0));
  $('devStop').setAttribute('aria-disabled', String(!session));
  $('devClear').setAttribute('aria-disabled', String(!session));
  let noteKey = devNoticeKey;
  if (session && devStatus.capture) {
    const storageFull = devStatus.capture.storageFailed
      || (devStatus.capture.recording === false && devStatus.capture.stopReason === 'storage-limit');
    if (storageFull) noteKey = 'dev_capture_storage_full';
    else if (devStatus.capture.l2Status === 'failed') noteKey = 'dev_capture_l2_failed';
  }
  $('devNote').hidden = !noteKey;
  $('devNote').textContent = noteKey ? t(noteKey) : '';
}

async function loadDevExcludes() {
  try {
    const got = await api.storage.local.get(['devExclude']);
    const list = Array.isArray(got.devExclude) ? got.devExclude : [];
    $('devExclude').value = list.map(String).join('\n');
    devExcludeLoaded = true;
  } catch {
    // 读取失败时保留编辑框现状，下次切到本页再试
  }
}

async function saveDevExcludes() {
  const list = [...new Set($('devExclude').value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean))];
  try {
    await api.storage.local.set({ devExclude: list });
    $('devExclude').value = list.join('\n');
    $('devExcludeNote').textContent = t('dev_exclude_saved');
    $('devExcludeNote').hidden = false;
  } catch {
    devNoticeKey = 'dev_err_generic';
  }
  renderDev();
}

async function refreshDev() {
  if ($('panelDev').hidden) return;
  if (!devExcludeLoaded) await loadDevExcludes();
  try {
    const res = await api.runtime.sendMessage({ type: 'dev_status' });
    if (res && res.ok) {
      const netAuthorized = res.netAuthorized === true;
      devStatus = {
        session: res.session ?? null,
        netAuthorized,
        netPendingReload: netAuthorized && (res.netPendingReload === true || res.capture?.network?.registered === false),
        capture: res.capture ?? null,
        frozen: Array.isArray(res.frozen) ? res.frozen : [],
      };
    }
  } catch {
    // 后台暂不可用：保留上次状态，下一拍再试
  }
  renderDev();
}

async function endDevSession(type) {
  devNoticeKey = null;
  try { await api.runtime.sendMessage({ type }); } catch { /* 状态由下一次刷新纠正 */ }
  await refreshDev();
}

// 「停止并清空」：先停止会话，再清空冻结快照队列
async function stopAndClearDev() {
  await endDevSession('dev_session_stop');
  await endDevSession('dev_session_clear');
}

async function freezeDevSession() {
  devNoticeKey = null;
  try { await api.runtime.sendMessage({ type: 'dev_session_freeze' }); } catch { /* 状态由下一次刷新纠正 */ }
  await refreshDev();
}

// 选项页的授权/重载入口：只在点击手势内申请 webRequest，不提供开启会话入口。
async function grantDevNet() {
  let granted = false;
  try {
    granted = !!(await api.permissions.request({ permissions: ['webRequest'] }));
  } catch {
    granted = false;
  }
  devStatus.netAuthorized = granted;
  devStatus.netPendingReload = granted;
  await rememberDevNetPendingReload(granted);
  devNoticeKey = granted ? 'dev_net_granted_reload' : 'dev_net_denied_dom';
  await refreshDev();
  renderDev();
}

function reloadDevExtension() {
  try {
    api.runtime.reload();
  } catch {
    devNoticeKey = 'dev_err_generic';
    renderDev();
  }
}

$('devDone').addEventListener('click', freezeDevSession);
$('devStop').addEventListener('click', () => endDevSession('dev_session_stop'));
$('devClear').addEventListener('click', stopAndClearDev);
$('devFrozenClear').addEventListener('click', () => endDevSession('dev_session_clear'));
$('devExcludeSave').addEventListener('click', saveDevExcludes);
$('devExclude').addEventListener('input', () => { $('devExcludeNote').hidden = true; });
$('devGrantNet').addEventListener('click', grantDevNet);
$('devReloadExt').addEventListener('click', reloadDevExtension);

// ---------- 启动 ----------

(async () => {
  const { concurrency = 4, logParams = true, uiLang = 'auto' } = await storage.get(['concurrency', 'logParams', 'uiLang']);
  i18n = await I18n.create({
    load: loadMessages,
    pref: uiLang,
    uiLanguage: api.i18n?.getUILanguage?.() ?? navigator.language,
  });
  applyStaticText();
  i18n.onChange(() => {
    applyStaticText();
    renderStatus();
    renderScripts();
    refreshLog({ force: true });
    if (!$('panelTasks').hidden) refreshTasks({ force: true });
    if (!$('importOverlay').hidden) renderImportList();
    if (!$('approvalOverlay').hidden && prepared) renderApproval();
    if (!$('historyOverlay').hidden && historyId) openHistory(historyId);
    if (!$('trialOverlay').hidden) { syncTrialControls(); renderTrialOutcome(); }
    if (!$('panelDev').hidden) renderDev();
  });

  $('concurrency').value = concurrency;
  $('logParams').checked = logParams !== false;
  $('uiLang').value = uiLang;
  const version = api.runtime.getManifest?.().version ?? '—';
  $('appVersion').textContent = version;
  $('aboutVersion').textContent = t('settings_about_version', { version });

  await checkSetup();
  // 先识别平台再首帧渲染：状态区引导与空状态命令都要按当前系统给完整路径。
  hostPlatform = await detectHostPlatform();
  $('emptyCmd').textContent = `${hostPlatform.prefix} list`;
  const legacyResetAt = await store.takeLegacyResetNotice();
  if (legacyResetAt) showNotice(t('install_legacy_reset'));
  // 先拿状态再渲染脚本：空状态第 1 步要不要打勾看的正是状态，反过来的话首帧会闪一下
  // "请先配对"（虽然紧接着会被状态回调纠正，但没必要让人看见）。
  await refreshStatus();
  await refreshScripts();
  await refreshLog({ force: true });
  setInterval(refreshStatus, 3000);
  setInterval(() => refreshLog(), 3000); // 数据变了才重绘（见 refreshLog 的签名判断）
  setInterval(() => refreshTasks(), 3000); // 仅在任务标签页可见时轮询
  setInterval(() => refreshDev(), 2000); // 仅在开发会话标签页可见时轮询

  // 直达安装（ADR-0009）：横幅按钮打开的页面带 #install，取出后台暂存的源码直接进批准流程
  if (location.hash === '#install') {
    const { pendingInstall } = await storage.get(['pendingInstall']);
    if (pendingInstall?.source) {
      $('source').value = pendingInstall.source;
      pendingFilled = true;
      $('parse').click();
    }
  }
  // CLI 预填审批：`agentscript install <file>` 打开的页面带 #cli-install=<offerId>
  if (location.hash === '#cli-install' || location.hash.startsWith('#cli-install=')) await openCliInstall();
})();
