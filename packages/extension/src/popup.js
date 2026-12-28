// 工具栏弹窗（P2.2，议题 #17 / ADR-0028 修订：ADR-0030）：展示当前页、开发会话状态
// （可绑定多个标签页、不限同源）、时长与开始/停止/冻结，并在用户手势内申请
// `webRequest` 可选权限；未授权时仍可开启仅 DOM 观测的会话。
// 冻结快照是队列（无 TTL，只能全部清除）。只有用户可以在这里开启会话；Agent/CLI 不能触发本弹窗。
import { I18n } from './i18n.js';
import { DURATION_CHOICES_MS, DEFAULT_DURATION_MS, DEV_NET_PENDING_KEY } from './dev-session.js';

const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
let i18n;
const t = (key, subs) => i18n.t(key, subs);
let status = { session: null, netAuthorized: false, netPendingReload: false, capture: null, frozen: [] };
let activeTab = null;
let durationMs = DEFAULT_DURATION_MS;
let noticeKey = null;
let busy = false;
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

function isWebUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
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

function render() {
  const session = status.session;
  const frozen = Array.isArray(status.frozen) ? status.frozen : [];
  const frozenCount = frozen.length;
  const tabUrl = activeTab?.url ?? '';
  $('popupUrl').textContent = session
    ? (session.url || tabUrl)
    : (tabUrl || (frozenCount ? (frozen[frozenCount - 1].origin ?? '') : t('popup_no_tab')));
  $('popupState').textContent = session
    ? t('popup_state_active', {
      count: Array.isArray(session.tabs) ? session.tabs.length : 1,
      remaining: fmtRemaining(session.remainingMs),
    })
    : (frozenCount ? t('popup_frozen_state', { count: frozenCount }) : t('popup_state_idle'));
  renderTabs(session);

  const boundIds = new Set((session?.tabs ?? []).map((x) => x.tabId));
  const canAdd = !!session && !!activeTab && typeof activeTab.id === 'number'
    && isWebUrl(tabUrl) && !boundIds.has(activeTab.id);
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
  $('popupStart').disabled = busy || !activeTab || !isWebUrl(tabUrl);
  $('popupStop').disabled = busy;
  $('popupDone').disabled = busy;
  $('popupFrozenClear').disabled = busy;
  $('popupL2').disabled = busy;
  $('popupOpenOptions').disabled = busy;
  $('popupGrantNet').disabled = busy;
  $('popupReloadExt').disabled = busy;
}

async function refresh() {
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    activeTab = tab ?? null;
  } catch {
    activeTab = null;
  }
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
  const prefs = await api.storage.local.get(['uiLang', 'devL2']);
  i18n = await I18n.create({
    load: loadMessages,
    pref: prefs.uiLang ?? 'auto',
    uiLanguage: api.i18n?.getUILanguage?.() ?? navigator.language,
  });
  $('popupL2').checked = prefs.devL2 !== false;
  applyStaticText();
  i18n.onChange(() => { applyStaticText(); render(); });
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
