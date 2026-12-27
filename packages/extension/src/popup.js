// 工具栏弹窗（P2.2，议题 #17 / ADR-0028）：展示当前页、开发会话状态、时长与开始/停止，
// 并在用户手势内申请 `webRequest` 可选权限；未授权时仍可开启仅 DOM 观测的会话。
// 只有用户可以在这里开启会话；Agent/CLI 不能触发本弹窗。
import { I18n } from './i18n.js';
import { DURATION_CHOICES_MS, DEFAULT_DURATION_MS } from './dev-session.js';

const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
let i18n;
const t = (key, subs) => i18n.t(key, subs);
let status = { session: null, netAuthorized: false, frozen: null };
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

function render() {
  const session = status.session;
  const frozen = session ? null : status.frozen;
  const tabUrl = activeTab?.url ?? '';
  $('popupUrl').textContent = session
    ? session.url
    : (frozen ? (frozen.origin ?? '') : (tabUrl || t('popup_no_tab')));
  $('popupState').textContent = session
    ? t('popup_state_active', { remaining: fmtRemaining(session.remainingMs) })
    : (frozen
      ? t('popup_frozen_state', { remaining: fmtRemaining(frozen.remainingMs) })
      : t('popup_state_idle'));
  const net = $('popupNet');
  const authorized = session ? session.netAuthorized : status.netAuthorized === true;
  net.textContent = authorized ? t('popup_net_authorized') : t('popup_net_unauthorized');
  net.className = `net ${authorized ? 'on' : 'off'}`;

  const capture = session ? status.capture : null;
  let notice = noticeKey;
  let warn = noticeKey === 'popup_denied_dom';
  if (!notice && capture) {
    if (capture.storageFailed) { notice = 'dev_capture_storage_full'; warn = true; }
    else if (capture.l2Status === 'failed') { notice = 'dev_capture_l2_failed'; warn = true; }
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

  $('popupDurationRow').hidden = !!session || !!frozen;
  $('popupL2Row').hidden = !!session || !!frozen;
  $('popupStart').hidden = !!session || !!frozen;
  $('popupStop').hidden = !session;
  $('popupDone').hidden = !session;
  $('popupFrozenClear').hidden = !frozen;
  $('popupStart').disabled = busy || !activeTab || !isWebUrl(tabUrl);
  $('popupStop').disabled = busy;
  $('popupDone').disabled = busy;
  $('popupFrozenClear').disabled = busy;
  $('popupL2').disabled = busy;
  $('popupOpenOptions').disabled = busy;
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
      status = {
        session: res.session ?? null,
        netAuthorized: res.netAuthorized === true,
        capture: res.capture ?? null,
        frozen: res.frozen ?? null,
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
      let granted = false;
      try {
        granted = !!(await api.permissions.request({ permissions: ['webRequest'] }));
      } catch {
        granted = false;
      }
      status.netAuthorized = granted;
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

// 用户点按「完成并交给 Agent」：停止采集、冻结只读快照并生成分类清单（TTL 内可按需读取）。
async function finishSession() {
  if (busy || !status.session) return;
  busy = true;
  noticeKey = null;
  render();
  try {
    const res = await api.runtime.sendMessage({ type: 'dev_session_freeze' });
    if (res && res.ok) {
      status.session = null;
      status.frozen = res.frozen ?? null;
      if (res.frozen) status.capture = null;
    } else {
      noticeKey = 'dev_err_generic';
    }
  } catch {
    noticeKey = 'dev_err_generic';
  } finally {
    await refresh();
    busy = false;
    render();
  }
}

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
  $('popupStop').addEventListener('click', stopSession);
  $('popupDone').addEventListener('click', finishSession);
  $('popupFrozenClear').addEventListener('click', clearFrozen);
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
