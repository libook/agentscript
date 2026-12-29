// 工具栏弹窗（ADR-0031）：通用状态与入口——宿主连接状态、当前页匹配脚本概览、
// 「打开选项页」；开发会话折叠在底部，仅在会话进行中或冻结队列非空时保持展开且不可折叠。
// 弹窗打开时若宿主未连接（idle/offline_wait/host_stopped）会立即触发一次连接尝试。
// webRequest 可选权限只在用户手势里申请；只有用户可以开启开发会话，Agent/CLI 不能触发本弹窗。
import { I18n } from './i18n.js';
import { DURATION_CHOICES_MS, DEFAULT_DURATION_MS, DEV_NET_PENDING_KEY } from './dev-session.js';
import {
  POPUP_MATCH_LIMIT, isWebUrl, matchPageScripts, shouldAutoReconnect, devSectionView,
} from './popup-model.js';

const api = globalThis.browser ?? globalThis.chrome;
const storage = {
  async get(keys) { return api.storage.local.get(keys); },
  async set(obj) { return api.storage.local.set(obj); },
  async remove(keys) { return api.storage.local.remove(keys); },
};
const $ = (id) => document.getElementById(id);
let i18n;
const t = (key, subs) => i18n.t(key, subs);
let status = { session: null, netAuthorized: false, netPendingReload: false, capture: null, frozen: [] };
let hostStatus = { state: 'idle' };
let initialStatusFetched = false;
let scripts = [];
let scriptsLoadFailed = false;
let activeTab = null;
let durationMs = DEFAULT_DURATION_MS;
let noticeKey = null;
let busy = false;
let devManualOpen = false;
let pollTimer = null;

const ERR_KEYS = {
  DEV_SESSION_ACTIVE: 'dev_err_active',
  DEV_SESSION_TAB: 'dev_err_tab',
  DEV_SESSION_URL: 'dev_err_url',
};

async function loadMessages(lang) {
  const res = await fetch(api.runtime.getURL(`_locales/${lang}/messages.json`));
  if (!res.ok) throw new Error(`locale ${lang}: ${res.status}`);
  return res.json();
}

// 授权后需要重载扩展/重启浏览器才生效：标记存 storage.session，重载/重启会清空它。
async function rememberPendingReload(pending) {
  try {
    const area = api.storage?.session;
    if (!area?.set || !area?.remove) return;
    if (pending) await area.set({ [DEV_NET_PENDING_KEY]: true });
    else await area.remove(DEV_NET_PENDING_KEY);
  } catch {
    // storage.session 不可用时仅保留本次弹窗内的提示
  }
}

// 可选权限只能在用户手势里申请；拒绝不影响仅 DOM 会话。
async function requestWebRequestPermission() {
  try {
    return !!(await api.permissions.request({ permissions: ['webRequest'] }));
  } catch {
    return false;
  }
}

function fmtRemaining(ms) {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function applyStaticText() {
  document.documentElement.lang = i18n.lang;
  document.title = t('popup_title');
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  const sel = $('popupDuration');
  const keep = durationMs;
  sel.textContent = '';
  for (const ms of DURATION_CHOICES_MS) {
    const opt = document.createElement('option');
    opt.value = String(ms);
    opt.textContent = t('dev_duration_min', { count: Math.round(ms / 60000) });
    sel.appendChild(opt);
  }
  durationMs = DURATION_CHOICES_MS.includes(keep) ? keep : DEFAULT_DURATION_MS;
  sel.value = String(durationMs);
}

function statusTone(state) {
  if (state === 'online') return 'ok';
  if (state === 'rejected' || state === 'incompatible' || state === 'background_unavailable') return 'danger';
  return 'warn';
}

function renderStatus() {
  const s = hostStatus && typeof hostStatus === 'object' ? hostStatus : { state: 'idle' };
  const state = typeof s.state === 'string' ? s.state : 'idle';
  $('popupStatusArea').dataset.tone = statusTone(state);
  $('popupStatusText').textContent = i18n.has(`status_${state}`) ? t(`status_${state}`) : state;
  $('popupStatusMeta').textContent = state === 'online'
    ? t('status_meta_online', { executor: s.executor ?? '—', running: s.queue?.length ?? 0 })
    : '';
}

function renderPageScripts() {
  const list = $('popupPageScripts');
  list.textContent = '';
  const empty = $('popupPageEmpty');
  const disabled = $('popupPageDisabled');
  empty.hidden = true;
  disabled.hidden = true;
  if (scriptsLoadFailed) {
    empty.textContent = t('popup_page_load_failed');
    empty.hidden = false;
    return;
  }
  if (!activeTab) {
    empty.textContent = t('popup_no_tab');
    empty.hidden = false;
    return;
  }
  const match = matchPageScripts(scripts, activeTab.url ?? '');
  if (!match.applicable) {
    empty.textContent = t('popup_page_unsupported');
    empty.hidden = false;
    return;
  }
  const shown = match.enabled.slice(0, POPUP_MATCH_LIMIT);
  for (const script of shown) {
    const li = document.createElement('li');
    li.textContent = script.name;
    list.appendChild(li);
  }
  const rest = match.enabled.length - shown.length;
  if (rest > 0) {
    const li = document.createElement('li');
    li.className = 'more';
    li.textContent = t('popup_page_more', { count: rest });
    list.appendChild(li);
  }
  if (match.enabled.length === 0 && match.disabledCount === 0) {
    empty.textContent = t('popup_page_empty');
    empty.hidden = false;
  } else if (match.enabled.length === 0) {
    empty.textContent = t('popup_page_none_enabled');
    empty.hidden = false;
  }
  if (match.disabledCount > 0) {
    disabled.textContent = t('popup_page_disabled', { count: match.disabledCount });
    disabled.hidden = false;
  }
}

function renderTabs(session) {
  const block = $('popupTabsBlock');
  const list = $('popupTabsList');
  list.textContent = '';
  const tabs = Array.isArray(session?.tabs) ? session.tabs : [];
  block.hidden = tabs.length === 0;
  if (!tabs.length) return;
  $('popupTabsTitle').textContent = t('popup_tabs_title', { count: tabs.length });
  for (const bt of tabs) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.className = 'tab-url';
    span.textContent = bt.url || bt.origin || '';
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = t('popup_tab_remove');
    rm.disabled = busy;
    rm.addEventListener('click', () => removeTab(bt.tabId));
    li.append(span, rm);
    list.appendChild(li);
  }
}

function devSummaryText(session, frozenCount) {
  if (session) {
    return t('popup_state_active', {
      count: Array.isArray(session.tabs) ? session.tabs.length : 1,
      remaining: fmtRemaining(session.remainingMs),
    });
  }
  if (frozenCount) return t('popup_frozen_state', { count: frozenCount });
  return t('popup_state_idle');
}

function render() {
  renderStatus();
  renderPageScripts();

  const session = status.session;
  const frozen = Array.isArray(status.frozen) ? status.frozen : [];
  const frozenCount = frozen.length;

  const dev = devSectionView({ session, frozenCount, manualOpen: devManualOpen });
  $('popupDevPanel').hidden = !dev.expanded;
  const toggle = $('popupDevToggle');
  toggle.setAttribute('aria-expanded', String(dev.expanded));
  if (dev.mustExpand) toggle.setAttribute('aria-disabled', 'true');
  else toggle.removeAttribute('aria-disabled');
  $('popupDevChevron').hidden = dev.mustExpand;
  $('popupDevSummary').textContent = devSummaryText(session, frozenCount);

  renderTabs(session);
  const capStats = session ? (status.capture ?? null) : null;
  const statsEl = $('popupStats');
  if (session && capStats) {
    statsEl.textContent = t('popup_stats', {
      requests: capStats.requests ?? 0,
      business: capStats.businessRequests ?? 0,
      pages: capStats.pages ?? 0,
    });
    statsEl.hidden = false;
  } else {
    statsEl.hidden = true;
    statsEl.textContent = '';
  }
  const boundIds = new Set((session?.tabs ?? []).map((x) => x.tabId));
  const canAdd = !!session && !!activeTab && typeof activeTab.id === 'number'
    && isWebUrl(activeTab.url ?? '') && !boundIds.has(activeTab.id);
  $('popupAddTabRow').hidden = !canAdd;
  $('popupAddTab').disabled = busy;

  const net = $('popupNet');
  const authorized = session ? session.netAuthorized === true : status.netAuthorized === true;
  const pendingReload = status.netAuthorized === true && status.netPendingReload === true;
  const ineffective = !!session && session.netAuthorized === true && pendingReload;
  let netKey = 'popup_net_unauthorized';
  if (authorized) {
    if (ineffective) netKey = 'net_authorized_ineffective';
    else if (!session && pendingReload) netKey = 'net_authorized_pending';
    else netKey = 'popup_net_authorized';
  }
  net.textContent = t(netKey);
  net.className = `net ${authorized && !pendingReload ? 'on' : 'off'}`;

  // 未授权 / 已授权待重载 / 会话中未生效：都把「为什么」和「怎么做」写在弹窗里。
  let guideKey = null;
  if (session) {
    if (!session.netAuthorized) guideKey = 'net_guide_session';
    else if (pendingReload) guideKey = 'net_guide_session_ineffective';
  } else {
    if (!status.netAuthorized) guideKey = 'net_guide_unauthorized';
    else if (pendingReload && noticeKey !== 'popup_granted_reload') guideKey = 'net_guide_reload';
  }
  const guideEl = $('popupNetGuide');
  guideEl.hidden = !guideKey;
  guideEl.textContent = guideKey ? t(guideKey) : '';

  const showGrant = !session && !status.netAuthorized;
  const showReload = !session && status.netAuthorized && pendingReload;
  $('popupNetActions').hidden = !showGrant && !showReload;
  $('popupGrantNet').hidden = !showGrant;
  $('popupReloadExt').hidden = !showReload;

  const capture = session ? status.capture : null;
  let notice = noticeKey;
  let warn = noticeKey === 'popup_denied_dom';
  if (!notice && capture) {
    if (capture.storageFailed || (capture.recording === false && capture.stopReason === 'storage-limit')) {
      notice = 'dev_capture_storage_full';
      warn = true;
    } else if (capture.l2Status === 'failed') {
      notice = 'dev_capture_l2_failed';
      warn = true;
    }
  }
  const noticeEl = $('popupNotice');
  if (notice) {
    noticeEl.textContent = t(notice);
    noticeEl.hidden = false;
    noticeEl.className = `notice${warn ? ' warn' : ''}`;
  } else {
    noticeEl.hidden = true;
    noticeEl.textContent = '';
  }

  $('popupDurationRow').hidden = !!session;
  $('popupL2Row').hidden = !!session;
  $('popupStart').hidden = !!session;
  $('popupStop').hidden = !session;
  $('popupDone').hidden = !session;
  $('popupFrozenClear').hidden = frozenCount === 0;
  $('popupStart').disabled = busy || !activeTab;
  $('popupStop').disabled = busy;
  $('popupDone').disabled = busy;
  $('popupFrozenClear').disabled = busy;
  $('popupL2').disabled = busy;
  $('popupOpenOptions').disabled = busy;
  $('popupGrantNet').disabled = busy;
  $('popupReloadExt').disabled = busy;
}

function toggleDevSection() {
  const session = status.session;
  const frozenCount = Array.isArray(status.frozen) ? status.frozen.length : 0;
  const dev = devSectionView({ session, frozenCount, manualOpen: devManualOpen });
  if (dev.mustExpand) return;
  devManualOpen = !devManualOpen;
  render();
}

async function fetchHostStatus() {
  let next;
  try {
    next = await api.runtime.sendMessage({ type: 'status' });
  } catch {
    next = { state: 'background_unavailable' };
  }
  hostStatus = next && typeof next === 'object' && typeof next.state === 'string'
    ? next
    : { state: 'background_unavailable' };
  const first = !initialStatusFetched;
  initialStatusFetched = true;
  // 弹窗打开时宿主未连接（不包含连接中/需要配对/版本不兼容/后台不可用）立即触发一次连接尝试。
  if (first && shouldAutoReconnect(hostStatus.state)) {
    try { await api.runtime.sendMessage({ type: 'reconnect' }); } catch { /* 后台不可用则保持当前状态 */ }
  }
}

async function refreshDevStatus() {
  try {
    const res = await api.runtime.sendMessage({ type: 'dev_status' });
    if (res && res.ok) {
      const netAuthorized = res.netAuthorized === true;
      status = {
        session: res.session ?? null,
        netAuthorized,
        netPendingReload: netAuthorized && (res.netPendingReload === true || res.capture?.network?.registered === false),
        capture: res.capture ?? null,
        frozen: Array.isArray(res.frozen) ? res.frozen : [],
      };
    }
  } catch {
    // 后台暂不可用：保留上次状态；按钮会按 activeTab 与 busy 判定可用性
  }
}

async function refresh() {
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    activeTab = tab ?? null;
  } catch {
    activeTab = null;
  }
  await Promise.all([fetchHostStatus(), refreshDevStatus()]);
  render();
}

async function startSession() {
  if (busy || !activeTab) return;
  busy = true;
  noticeKey = null;
  render();
  try {
    // 可选权限只能在用户手势里申请；拒绝不影响仅 DOM 会话。
    if (!status.netAuthorized) {
      const granted = await requestWebRequestPermission();
      status.netAuthorized = granted;
      status.netPendingReload = granted;
      await rememberPendingReload(granted);
      noticeKey = granted ? 'popup_granted_reload' : 'popup_denied_dom';
    }
    const res = await api.runtime.sendMessage({
      type: 'dev_session_start', tabId: activeTab.id, durationMs, l2Enabled: $('popupL2').checked,
    });
    if (res && res.ok) {
      status.session = res.session ?? null;
      if (res.session) status.netAuthorized = res.session.netAuthorized === true;
    } else if (res && res.error) {
      noticeKey = ERR_KEYS[res.error.code] ?? 'dev_err_generic';
    }
  } catch {
    noticeKey = 'dev_err_generic';
  } finally {
    busy = false;
    render();
  }
}

// 把当前标签页接入已开启的会话（不限同源）
async function addCurrentTab() {
  if (busy || !activeTab || !status.session) return;
  busy = true;
  noticeKey = null;
  render();
  try {
    const res = await api.runtime.sendMessage({ type: 'dev_session_add_tab', tabId: activeTab.id });
    if (!res?.ok) noticeKey = ERR_KEYS[res?.error?.code] ?? 'dev_err_generic';
  } catch {
    noticeKey = 'dev_err_generic';
  } finally {
    busy = false;
    await refresh();
    render();
  }
}

async function removeTab(tabId) {
  if (busy || typeof tabId !== 'number') return;
  busy = true;
  render();
  try {
    await api.runtime.sendMessage({ type: 'dev_session_remove_tab', tabId });
  } catch {
    noticeKey = 'dev_err_generic';
  } finally {
    busy = false;
    await refresh();
    render();
  }
}

// 用户点「授权网络观测」：只在点击手势内申请 webRequest，不自动开始会话。
async function grantNetwork() {
  if (busy) return;
  busy = true;
  noticeKey = null;
  render();
  try {
    const granted = await requestWebRequestPermission();
    status.netAuthorized = granted;
    status.netPendingReload = granted;
    await rememberPendingReload(granted);
    noticeKey = granted ? 'popup_granted_reload' : 'popup_denied_dom';
    await refresh();
  } catch {
    noticeKey = 'dev_err_generic';
  } finally {
    busy = false;
    render();
  }
}

// 授权后必须重载扩展或重启浏览器，后台才会在新上下文里注册网络监听（ADR-0028）。
function reloadExtension() {
  if (busy) return;
  try {
    api.runtime.reload();
  } catch {
    noticeKey = 'dev_err_generic';
    render();
  }
}

async function stopSession() {
  if (busy) return;
  busy = true;
  render();
  try {
    await api.runtime.sendMessage({ type: 'dev_session_stop' });
    await refresh();
  } finally {
    busy = false;
    render();
  }
}

// 用户点按「完成并交给 Agent」：补抓 final 页面、停止采集、把只读快照追加进冻结队列。
async function finishSession() {
  if (busy || !status.session) return;
  busy = true;
  noticeKey = null;
  render();
  try {
    const res = await api.runtime.sendMessage({ type: 'dev_session_freeze' });
    if (!(res && res.ok)) noticeKey = 'dev_err_generic';
  } catch {
    noticeKey = 'dev_err_generic';
  } finally {
    await refresh();
    busy = false;
    render();
  }
}

// 只提供全部清除（不提供单条删除；不停止活跃会话）
async function clearFrozen() {
  if (busy) return;
  busy = true;
  render();
  try {
    await api.runtime.sendMessage({ type: 'dev_session_clear' });
    await refresh();
  } finally {
    busy = false;
    render();
  }
}

async function init() {
  const prefs = await storage.get(['uiLang', 'devL2']);
  i18n = await I18n.create({
    load: loadMessages,
    pref: prefs.uiLang ?? 'auto',
    uiLanguage: api.i18n?.getUILanguage?.() ?? navigator.language,
  });
  $('popupL2').checked = prefs.devL2 !== false;
  $('popupVersion').textContent = `v${api.runtime.getManifest?.().version ?? '—'}`;
  applyStaticText();
  i18n.onChange(() => { applyStaticText(); render(); });
  try {
    const data = await storage.get(['scripts']);
    const stored = data?.scripts && typeof data.scripts === 'object' ? data.scripts : {};
    // 只读快照：与 ScriptStore.list 一样忽略旧格式（无 id）记录，但不在弹窗里改写存储
    scripts = Object.values(stored).filter((s) => s && typeof s === 'object' && s.id);
  } catch {
    scripts = [];
    scriptsLoadFailed = true;
  }
  $('popupDuration').addEventListener('change', () => {
    const n = Number($('popupDuration').value);
    if (DURATION_CHOICES_MS.includes(n)) durationMs = n;
  });
  $('popupL2').addEventListener('change', () => {
    api.storage.local.set({ devL2: $('popupL2').checked }).catch(() => {});
  });
  $('popupStart').addEventListener('click', startSession);
  $('popupAddTab').addEventListener('click', addCurrentTab);
  $('popupStop').addEventListener('click', stopSession);
  $('popupDone').addEventListener('click', finishSession);
  $('popupFrozenClear').addEventListener('click', clearFrozen);
  $('popupGrantNet').addEventListener('click', grantNetwork);
  $('popupReloadExt').addEventListener('click', reloadExtension);
  $('popupDevToggle').addEventListener('click', toggleDevSection);
  $('popupOpenOptions').addEventListener('click', async () => {
    await api.runtime.openOptionsPage();
    window.close();
  });
  await refresh();
  pollTimer = setInterval(refresh, 1000);
  window.addEventListener('unload', () => clearInterval(pollTimer));
}

init().catch((e) => {
  console.warn('[agentscript] popup failed to start:', e?.message ?? e);
});
