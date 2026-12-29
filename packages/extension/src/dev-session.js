// 开发会话（ADR-0028 修订：ADR-0030）：只读观测会话的生命周期、可见提示与交付入口。
// 仅由用户在扩展 UI 主动开启；可绑定一个或多个标签页（不限同源），随当前文档导航，
// 限时（默认 15 分钟，可延长），同一时间只允许一个会话；到期/手动停止/浏览器重启或扩展重载即结束。
// 标签页关闭只移除该标签，所有标签关闭后会话仍保持到手动停止或到期。
// 交付为冻结快照队列（无 TTL、只全部清除），用户点「完成并交给 Agent」时冻结并结束会话。
// 会话记录只存在 storage.session（不落盘），不放任何页面内容或报文。
import {
  FrozenSnapshotStore, buildCaptureView, CAPTURE_SECTIONS,
  CAPTURE_WAIT_DEFAULT_MS, CAPTURE_WAIT_MAX_MS, CAPTURE_POLL_MS,
} from './dev-delivery.js';
import { matchesExclude } from './exclude.js';

export const DEV_SESSION_KEY = 'devSession';
// 已授予 webRequest 但尚未重新加载扩展/重启浏览器时置位；storage.session 随扩展重载/浏览器重启清空。
export const DEV_NET_PENDING_KEY = 'devNetPendingReload';
export const DEV_EXCLUDE_KEY = 'devExclude';
export const DEV_BANNER_ID = 'agentscript-dev-banner';
export const DEV_ALARM = 'dev-session';
export const DEFAULT_DURATION_MS = 15 * 60 * 1000;
export const DURATION_CHOICES_MS = [5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000, 60 * 60 * 1000];
export const MIN_DURATION_MS = 60 * 1000;
export const MAX_DURATION_MS = 60 * 60 * 1000;

// scheme + host + port（scheme/host 小写，默认端口归一）；解析失败返回 null。
export function devOriginOf(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function normalizeDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return DEFAULT_DURATION_MS;
  if (n < MIN_DURATION_MS) return MIN_DURATION_MS;
  if (n > MAX_DURATION_MS) return MAX_DURATION_MS;
  return Math.round(n);
}

export function newDevSessionId() {
  return globalThis.crypto?.randomUUID?.() ?? `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// 注入函数必须自包含（会被序列化到目标页的隔离世界执行），不能引用模块作用域。
// labels 与剩余时间都由参数带入；每标签横幅标明当前标签的 origin，提供「移除此标签」与「停止」。
// 页面可检测/移除它，badge 与弹窗才是权威提示。
function showDevBanner(labels, expiresAt) {
  const ID = 'agentscript-dev-banner';
  const existing = document.getElementById(ID);
  if (existing) existing.remove();
  const ext = globalThis.browser ?? globalThis.chrome;
  const bar = document.createElement('div');
  bar.id = ID;
  bar.setAttribute('role', 'status');
  Object.assign(bar.style, {
    position: 'fixed', top: '0', left: '0', right: '0', zIndex: '2147483647',
    display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap',
    padding: '8px 14px', background: labels.surface, color: labels.surfaceText,
    font: '13px/1.6 system-ui, sans-serif', boxShadow: '0 2px 8px rgba(0,0,0,.35)',
  });
  const title = document.createElement('strong');
  title.textContent = labels.title;
  const origin = document.createElement('span');
  origin.textContent = labels.origin || '';
  origin.style.opacity = '0.85';
  const clock = document.createElement('span');
  clock.style.fontVariantNumeric = 'tabular-nums';
  const note = document.createElement('span');
  note.textContent = labels.netOff;
  note.style.color = labels.warnText;
  const remove = document.createElement('button');
  remove.textContent = labels.remove;
  Object.assign(remove.style, {
    marginLeft: 'auto', padding: '4px 12px', border: '0', borderRadius: '4px',
    background: labels.action, color: labels.actionText, cursor: 'pointer', font: 'inherit',
  });
  remove.onclick = () => {
    try { ext.runtime.sendMessage({ type: 'dev_session_remove_tab' }); } catch (e) {}
    bar.remove();
  };
  const stop = document.createElement('button');
  stop.textContent = labels.stop;
  Object.assign(stop.style, {
    padding: '4px 12px', border: '0', borderRadius: '4px',
    background: labels.action, color: labels.actionText, cursor: 'pointer', font: 'inherit',
  });
  stop.onclick = () => {
    try { ext.runtime.sendMessage({ type: 'dev_session_stop_ui' }); } catch (e) {}
    bar.remove();
  };
  const render = () => {
    const left = Math.max(0, expiresAt - Date.now());
    const total = Math.floor(left / 1000);
    const mm = String(Math.floor(total / 60)).padStart(2, '0');
    const ss = String(total % 60).padStart(2, '0');
    clock.textContent = left > 0 ? `${labels.remaining} ${mm}:${ss}` : labels.expired;
  };
  render();
  const timer = setInterval(() => {
    if (!bar.isConnected) { clearInterval(timer); return; }
    render();
  }, 1000);
  bar.append(title, origin, clock);
  if (labels.netOff) bar.append(note);
  bar.append(remove, stop);
  (document.body ?? document.documentElement).appendChild(bar);
}

function removeDevBanner() {
  const el = document.getElementById('agentscript-dev-banner');
  if (el) el.remove();
}

export class DevSessionManager {
  constructor({
    api, area, now = () => Date.now(), logger = () => {}, labels, capture = null,
    frozen = null, sleep = null,
  }) {
    this.api = api;
    this.area = area || null;
    this.now = now;
    this.logger = logger;
    this.labels = labels || (() => ({}));
    this.capture = capture;
    this.frozen = frozen || new FrozenSnapshotStore({ area: this.area, now, logger });
    this.sleep = typeof sleep === 'function' ? sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    this.session = null;
    this.loaded = false;
    this.endedReason = null;
    this._excludes = [];
  }

  // storage.session 不可用时会话只能活在 SW 内存里（SW 挂起即丢），仍保持功能可用。
  async readArea() {
    if (!this.area) return null;
    try {
      const o = await this.area.get(DEV_SESSION_KEY);
      return o && o[DEV_SESSION_KEY] ? o[DEV_SESSION_KEY] : null;
    } catch (e) {
      this.logger(`dev-session read failed: ${e?.message ?? e}`);
      return null;
    }
  }

  async writeArea(record) {
    if (!this.area) return;
    try {
      if (record) await this.area.set({ [DEV_SESSION_KEY]: record });
      else await this.area.remove(DEV_SESSION_KEY);
    } catch (e) {
      this.logger(`dev-session write failed: ${e?.message ?? e}`);
    }
  }

  async netAuthorized() {
    try {
      return !!(await this.api.permissions?.contains?.({ permissions: ['webRequest'] }));
    } catch {
      return false;
    }
  }

  async netPendingReload() {
    if (!this.area) return false;
    try {
      const o = await this.area.get(DEV_NET_PENDING_KEY);
      return !!(o && o[DEV_NET_PENDING_KEY]);
    } catch (e) {
      this.logger(`dev-session read pending reload failed: ${e?.message ?? e}`);
      return false;
    }
  }

  // 选项页维护的排除列表（storage.local.devExclude，字符串数组，默认空）
  async loadExcludes() {
    try {
      const got = await this.api.storage?.local?.get?.(['devExclude']);
      const list = got && Array.isArray(got.devExclude) ? got.devExclude : [];
      return list.map((p) => String(p ?? '').trim()).filter(Boolean);
    } catch {
      return this._excludes;
    }
  }

  async refreshExcludes() {
    this._excludes = await this.loadExcludes();
    try { this.capture?.setExcludes?.(this._excludes); } catch { /* ignore */ }
    return this._excludes;
  }

  isExcludedUrl(url) {
    return matchesExclude(url, this._excludes);
  }

  async tabOf(tabId) {
    try {
      return await this.api.tabs.get(tabId);
    } catch {
      return null;
    }
  }

  async discardCapture(reason) {
    try {
      await this.capture?.stop?.(reason);
    } catch (e) {
      this.logger(`dev-session capture stop failed: ${e?.message ?? e}`);
    }
  }

  _syncPrimary() {
    if (!this.session) return;
    const primary = this.session.tabs[0] || null;
    this.session.tabId = primary ? primary.tabId : null;
    this.session.origin = primary ? primary.origin : null;
    this.session.url = primary ? primary.url : '';
  }

  _normalizeTabs(rec) {
    if (Array.isArray(rec.tabs)) {
      return rec.tabs
        .filter((t) => t && typeof t.tabId === 'number')
        .map((t) => ({
          tabId: t.tabId,
          origin: typeof t.origin === 'string' ? t.origin : null,
          url: typeof t.url === 'string' ? t.url : '',
          addedAt: Number.isFinite(t.addedAt) ? t.addedAt : (rec.startedAt ?? 0),
        }));
    }
    if (typeof rec.tabId === 'number') {
      return [{ tabId: rec.tabId, origin: rec.origin ?? null, url: rec.url ?? '', addedAt: rec.startedAt ?? 0 }];
    }
    return [];
  }

  // SW 唤醒后恢复会话：过期或无效即结束；已不存在的标签页从绑定中移除，
  // 但所有标签关闭后会话仍保持到手动停止或到期。
  async load() {
    if (this.loaded) return this.session;
    this.loaded = true;
    await this.refreshExcludes();
    const rec = await this.readArea();
    if (!rec || typeof rec.id !== 'string' || !Number.isFinite(rec.expiresAt)) return null;
    const now = this.now();
    if (!(now < rec.expiresAt)) {
      const tabs = this._normalizeTabs(rec);
      await this.writeArea(null);
      this.session = null;
      this.endedReason = 'expired';
      await this.clearAlarm();
      for (const t of tabs) {
        await this.clearBadge(t.tabId);
        await this.removeBanner(t.tabId);
      }
      await this.discardCapture('expired');
      return null;
    }
    const tabs = [];
    for (const t of this._normalizeTabs(rec)) {
      const live = await this.tabOf(t.tabId);
      if (!live) continue;
      const url = typeof live.url === 'string' ? live.url : t.url;
      tabs.push({
        tabId: t.tabId,
        origin: devOriginOf(url),
        url,
        addedAt: t.addedAt,
      });
    }
    const changed = tabs.length !== (Array.isArray(rec.tabs) ? rec.tabs.length : 1);
    this.session = {
      ...rec,
      tabs,
      netAuthorized: await this.netAuthorized(),
    };
    this._syncPrimary();
    if (changed) await this.writeArea(this.session);
    try {
      await this.capture?.resume?.(this.session);
    } catch (e) {
      this.logger(`dev-session capture resume failed: ${e?.message ?? e}`);
    }
    return this.session;
  }

  publicTab(t) {
    return { tabId: t.tabId, origin: t.origin ?? null, url: t.url ?? '' };
  }

  publicState() {
    if (!this.session) return null;
    const s = this.session;
    const out = {
      id: s.id,
      tabId: s.tabId ?? null,
      origin: s.origin ?? null,
      url: s.url ?? '',
      tabs: s.tabs.map((t) => this.publicTab(t)),
      startedAt: s.startedAt,
      expiresAt: s.expiresAt,
      durationMs: s.durationMs,
      remainingMs: Math.max(0, s.expiresAt - this.now()),
      netAuthorized: s.netAuthorized === true,
    };
    const cap = this.capture && typeof this.capture.status === 'function' ? this.capture.status() : null;
    if (cap) {
      out.requests = cap.requests ?? 0;
      out.businessRequests = cap.businessRequests ?? 0;
      out.pages = cap.pages ?? 0;
      out.recording = cap.recording === true;
      out.l2Status = cap.l2Status ?? null;
    }
    return out;
  }

  async status() {
    await this.load();
    if (this.session && this.now() >= this.session.expiresAt) await this.stop('expired');
    const netAuthorized = await this.netAuthorized();
    const captureOut = this.capture && typeof this.capture.status === 'function' ? this.capture.status() : null;
    let pendingFlag = false;
    if (netAuthorized) pendingFlag = await this.netPendingReload();
    const netPendingReload = netAuthorized && (pendingFlag || captureOut?.network?.registered === false);
    const out = {
      ok: true,
      session: this.publicState(),
      netAuthorized,
      netPendingReload,
      durations: DURATION_CHOICES_MS,
      defaultDurationMs: DEFAULT_DURATION_MS,
    };
    if (captureOut) out.capture = captureOut;
    out.frozen = await this.frozenStatus();
    return out;
  }

  async frozenStatus() {
    const st = await this.frozen.status();
    return st.frozen;
  }

  _injectLabels(origin) {
    const l = this.labels() || {};
    const originTpl = l.bannerOrigin ?? '';
    return {
      title: l.bannerTitle ?? 'Dev session',
      origin: originTpl ? originTpl.replace('{origin}', origin || '') : (origin || ''),
      remaining: l.bannerRemaining ?? '',
      netOff: this.session && this.session.netAuthorized ? '' : (l.bannerNetOff ?? ''),
      remove: l.bannerRemove ?? 'Remove tab',
      stop: l.bannerStop ?? 'Stop',
      expired: l.bannerExpired ?? '00:00',
      surface: '#1f2937',
      surfaceText: '#f9fafb',
      warnText: '#fbbf24',
      action: '#e5e7eb',
      actionText: '#111827',
    };
  }

  async start({ tabId, durationMs, l2Enabled } = {}) {
    await this.load();
    if (this.session && this.now() >= this.session.expiresAt) await this.stop('expired');
    if (this.session) {
      return { ok: false, error: { code: 'DEV_SESSION_ACTIVE', message: 'a dev session is already active' } };
    }
    await this.refreshExcludes();
    const tab = typeof tabId === 'number' ? await this.tabOf(tabId) : null;
    if (!tab) return { ok: false, error: { code: 'DEV_SESSION_TAB', message: 'the target tab is not available' } };
    const origin = devOriginOf(tab.url);
    // 任意非 http(s) 标签页（空标签页、内部页等）也可开始并等待导航（ADR-0032）；
    // 只有命中排除列表的 http(s) 页面拒绝开启。
    if (origin && this.isExcludedUrl(tab.url)) {
      return { ok: false, error: { code: 'DEV_SESSION_URL', message: 'the target page is in the observation exclusions' } };
    }
    const now = this.now();
    const duration = normalizeDuration(durationMs);
    this.endedReason = null;
    const tabs = [{ tabId, origin: origin ?? null, url: tab.url ?? '', addedAt: now }];
    this.session = {
      id: newDevSessionId(),
      tabs,
      tabId,
      origin: origin ?? null,
      url: tab.url ?? '',
      startedAt: now,
      expiresAt: now + duration,
      durationMs: duration,
      netAuthorized: await this.netAuthorized(),
    };
    await this.writeArea(this.session);
    await this.renderBadge();
    await this.createAlarm();
    await this.injectBanner(tabId, origin);
    try {
      await this.capture?.start?.(this.session, { l2Enabled: l2Enabled !== false });
    } catch (e) {
      this.logger(`dev-session capture start failed: ${e?.message ?? e}`);
    }
    return { ok: true, session: this.publicState() };
  }

  // 用户显式「接入此标签页」（弹窗按钮）：只接受 http(s) 页面。
  async addTab(tabId) {
    await this.load();
    if (!this.session) {
      return { ok: false, error: { code: 'DEV_SESSION_REQUIRED', message: 'no active dev session' } };
    }
    if (this.now() >= this.session.expiresAt) {
      await this.stop('expired');
      return { ok: false, error: { code: 'DEV_SESSION_ENDED', message: 'dev session ended (expired)' } };
    }
    if (typeof tabId !== 'number') {
      return { ok: false, error: { code: 'DEV_SESSION_TAB', message: 'the target tab is not available' } };
    }
    if (this.session.tabs.some((t) => t.tabId === tabId)) {
      return { ok: true, added: false, session: this.publicState() };
    }
    const tab = await this.tabOf(tabId);
    if (!tab) return { ok: false, error: { code: 'DEV_SESSION_TAB', message: 'the target tab is not available' } };
    const origin = devOriginOf(tab.url);
    if (!origin) return { ok: false, error: { code: 'DEV_SESSION_URL', message: 'dev sessions only run on http(s) pages' } };
    if (this.isExcludedUrl(tab.url)) {
      return { ok: false, error: { code: 'DEV_SESSION_URL', message: 'the target page is in the observation exclusions' } };
    }
    await this._attachTab({ tabId, origin, url: tab.url }, { inject: true });
    return { ok: true, added: true, session: this.publicState() };
  }

  // 内部：把标签加入绑定（自动纳新或手动接入共用）
  async _attachTab(t, { inject = false } = {}) {
    const now = this.now();
    this.session.tabs.push({ tabId: t.tabId, origin: t.origin ?? null, url: t.url ?? '', addedAt: now });
    this._syncPrimary();
    await this.writeArea(this.session);
    try {
      await this.capture?.addTab?.(t.tabId, { url: t.url ?? '', origin: t.origin ?? null });
    } catch (e) {
      this.logger(`dev-session capture addTab failed: ${e?.message ?? e}`);
    }
    if (inject) {
      await this.injectBanner(t.tabId, t.origin);
      await this.renderBadge(t.tabId);
    }
  }

  // 新标签页：由已绑定标签打开的任何 http(s) 标签页自动纳入；不自动扫入已有标签页。
  async handleTabCreated(tab) {
    await this.load();
    if (!this.session || this.now() >= this.session.expiresAt) return;
    const opener = tab?.openerTabId;
    if (typeof opener !== 'number' || !this.session.tabs.some((t) => t.tabId === opener)) return;
    if (typeof tab.id !== 'number') return;
    if (this.session.tabs.some((t) => t.tabId === tab.id)) return;
    const url = typeof tab.url === 'string' && tab.url ? tab.url : (typeof tab.pendingUrl === 'string' ? tab.pendingUrl : '');
    if (url && !devOriginOf(url)) return; // chrome:// / about: 等内部页不纳入
    if (url && this.isExcludedUrl(url)) return;
    await this._attachTab({ tabId: tab.id, origin: devOriginOf(url), url }, { inject: false });
  }

  // 用户/Agent 可写的消息触发的移除单个标签（横幅上的「移除此标签」）
  async removeTab(tabId) {
    await this.load();
    if (!this.session || typeof tabId !== 'number') return { ok: true };
    const idx = this.session.tabs.findIndex((t) => t.tabId === tabId);
    if (idx < 0) return { ok: true };
    const [removed] = this.session.tabs.splice(idx, 1);
    this._syncPrimary();
    await this.writeArea(this.session);
    await this.clearBadge(removed.tabId);
    await this.removeBanner(removed.tabId);
    try {
      await this.capture?.removeTab?.(tabId);
    } catch (e) {
      this.logger(`dev-session capture removeTab failed: ${e?.message ?? e}`);
    }
    return { ok: true, session: this.publicState() };
  }

  async stop(reason = 'stopped') {
    await this.load();
    const cur = this.session;
    let ended = false;
    if (cur) {
      this.session = null;
      await this.writeArea(null);
      await this.clearAlarm();
      for (const t of cur.tabs) {
        await this.clearBadge(t.tabId);
        await this.removeBanner(t.tabId);
      }
      await this.discardCapture(reason);
      ended = true;
      this.logger(`dev-session ended: ${reason}`);
    }
    if (ended) this.endedReason = reason;
    return { ok: true, ended, reason, session: null };
  }

  // 全部清除冻结快照队列（不停止活跃会话，不提供单条删除）
  async clearFrozen() {
    const res = await this.frozen.clear();
    if (!this.session) this.endedReason = 'cleared';
    if (res.cleared) this.logger('dev-session frozen snapshots cleared');
    return { ok: true, cleared: res.cleared, count: res.count };
  }

  // 用户点「完成并交给 Agent」：实时补抓各标签 final 页面后冻结为只读快照入队，
  // 停止采集并结束会话；Agent/CLI 只能读取/等待/全部清除，不能触发冻结或单条删除。
  async freeze() {
    await this.load();
    let cur = this.session;
    if (cur && this.now() >= cur.expiresAt) {
      await this.stop('expired');
      cur = null;
    }
    if (!cur) {
      return { ok: false, error: { code: 'DEV_SESSION_REQUIRED', message: 'no active dev session to hand off' } };
    }
    try {
      await this.capture?.refreshFinal?.();
    } catch (e) {
      this.logger(`dev-session final refresh failed: ${e?.message ?? e}`);
    }
    const now = this.now();
    const endedAt = new Date(now).toISOString();
    let snap = null;
    try {
      snap = this.capture?.snapshot ? this.capture.snapshot({ endedAt }) : null;
    } catch (e) {
      this.logger(`dev-session snapshot failed: ${e?.message ?? e}`);
    }
    if (!snap || !snap.envelope || !snap.details) {
      return { ok: false, error: { code: 'SYSTEM', message: 'could not snapshot the dev session' } };
    }
    const rec = await this.frozen.put({ sessionId: cur.id, snapshot: snap, endedAt });
    if (!rec) return { ok: false, error: { code: 'SYSTEM', message: 'could not freeze the dev session snapshot' } };
    this.session = null;
    await this.writeArea(null);
    await this.clearAlarm();
    for (const t of cur.tabs) {
      await this.clearBadge(t.tabId);
      await this.removeBanner(t.tabId);
    }
    await this.discardCapture('frozen');
    this.endedReason = null;
    this.logger(`dev-session frozen and handed off: ${cur.id}`);
    const st = await this.frozen.status();
    return {
      ok: true,
      frozen: this.frozen.publicState(rec),
      count: st.count,
      storageFailed: st.storageFailed,
    };
  }

  _viewFromEnvelope(rec, opts = {}) {
    return buildCaptureView({
      state: 'frozen',
      snapshotId: rec.snapshotId,
      sessionId: rec.sessionId,
      createdAt: rec.createdAt,
      observedAt: rec.endedAt ?? rec.createdAt,
      envelope: rec.envelope,
      details: rec.details,
      ...opts,
    });
  }

  // 读取当前活跃会话或冻结快照队列中的快照清单（默认不含详情）；
  // 支持按 snapshotId 指定快照，按 section/ids 选读详情，以及 type/sameOrigin/filter/limit 裁剪请求清单。
  async showCapture(opts = {}) {
    const {
      section = null, ids = [], snapshotId = null,
      type = null, sameOrigin = false, filter = null, limit = null,
    } = opts || {};
    await this.load();
    if (this.session && this.now() >= this.session.expiresAt) await this.stop('expired');
    if (section !== null && section !== undefined && section !== '' && !CAPTURE_SECTIONS.includes(section)) {
      return { ok: false, error: { code: 'INVALID_PARAMS', message: 'section must be one of page / request / runtime' } };
    }
    if (limit !== null && limit !== undefined && limit !== '') {
      const n = Number(limit);
      if (!Number.isInteger(n) || n < 1) {
        return { ok: false, error: { code: 'INVALID_PARAMS', message: 'limit must be a positive integer' } };
      }
    }
    const sec = typeof section === 'string' && section !== '' ? section : null;
    const idList = Array.isArray(ids) ? ids.map((x) => String(x)).filter((x) => x !== '') : [];
    const viewOpts = {
      section: sec,
      ids: idList,
      type: typeof type === 'string' && type.trim() ? type.trim() : null,
      sameOrigin: sameOrigin === true,
      filter: typeof filter === 'string' && filter !== '' ? filter : null,
      limit: limit === '' || limit === undefined ? null : limit,
    };
    if (typeof snapshotId === 'string' && snapshotId !== '') {
      const rec = await this.frozen.find(snapshotId);
      if (!rec) {
        return { ok: false, error: { code: 'DEV_SESSION_ENDED', message: 'frozen snapshot not found (unknown or already cleared)' } };
      }
      return this._viewFromEnvelope(rec, viewOpts);
    }
    if (this.session) {
      let snap = null;
      try {
        snap = this.capture?.snapshot ? this.capture.snapshot() : null;
      } catch (e) {
        this.logger(`dev-session capture snapshot failed: ${e?.message ?? e}`);
      }
      if (!snap) return { ok: false, error: { code: 'SYSTEM', message: 'could not read the active dev session' } };
      const rev = typeof this.capture?.revision === 'function' ? this.capture.revision() : null;
      return buildCaptureView({
        state: 'active',
        sessionId: this.session.id,
        createdAt: new Date(this.session.startedAt).toISOString(),
        observedAt: new Date(this.now()).toISOString(),
        revision: rev,
        envelope: snap.envelope,
        details: snap.details,
        ...viewOpts,
      });
    }
    const { snapshots } = await this.frozen.load();
    if (snapshots.length > 0) {
      return this._viewFromEnvelope(snapshots[snapshots.length - 1], viewOpts);
    }
    if (this.endedReason) {
      return { ok: false, error: { code: 'DEV_SESSION_ENDED', message: `dev session ended (${this.endedReason})` } };
    }
    return {
      ok: false,
      error: { code: 'DEV_SESSION_REQUIRED', message: 'no dev session is active; ask the user to start one from the extension toolbar popup' },
    };
  }

  // 列出冻结快照队列（可按 --full 附加每条信封）
  async listSnapshots({ full = false } = {}) {
    await this.load();
    if (this.session && this.now() >= this.session.expiresAt) await this.stop('expired');
    const st = await this.frozen.status();
    const { snapshots } = await this.frozen.load();
    const out = {
      ok: true,
      active: this.session ? this.publicState() : null,
      snapshots: st.frozen,
      count: st.count,
      storageFailed: st.storageFailed,
    };
    if (full) out.items = snapshots.map((rec) => ({ snapshotId: rec.snapshotId, envelope: rec.envelope }));
    return out;
  }

  // 有界等待新观测/新冻结快照/结束：默认最多 90 秒，轻量轮询。
  // after 给定时只把该快照之后新冻结的快照视为新结果。
  async waitForCapture({ timeoutMs = CAPTURE_WAIT_DEFAULT_MS, after = null } = {}) {
    await this.load();
    if (this.session && this.now() >= this.session.expiresAt) await this.stop('expired');
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(Math.max(1, Math.round(timeoutMs)), CAPTURE_WAIT_MAX_MS)
      : CAPTURE_WAIT_DEFAULT_MS;
    await this.frozen.load();
    const afterId = typeof after === 'string' && after !== '' ? after : null;
    const freshFrozen = () => {
      const queue = this.frozen.currentValid();
      if (queue.length === 0) return null;
      if (!afterId) return queue[queue.length - 1];
      const idx = queue.findIndex((rec) => rec.snapshotId === afterId);
      const newer = idx >= 0 ? queue.slice(idx + 1) : queue;
      return newer.length > 0 ? newer[newer.length - 1] : null;
    };
    const initial = freshFrozen();
    if (initial) {
      return {
        ...this._viewFromEnvelope(initial),
        reason: 'frozen',
        waitedMs: 0,
      };
    }
    if (!this.session) {
      if (this.endedReason) {
        return { ok: false, error: { code: 'DEV_SESSION_ENDED', message: `dev session ended (${this.endedReason})` } };
      }
      return {
        ok: false,
        error: { code: 'DEV_SESSION_REQUIRED', message: 'no dev session is active; ask the user to start one from the extension toolbar popup' },
      };
    }
    const baseline = typeof this.capture?.revision === 'function' ? this.capture.revision() : 0;
    const startedAt = Date.now();
    const deadline = startedAt + budget;
    const poll = Math.max(10, Math.min(CAPTURE_POLL_MS, Math.floor(budget / 4) || 10));
    for (;;) {
      const cur = this.session;
      const frozenRec = freshFrozen();
      if (frozenRec) {
        return {
          ...this._viewFromEnvelope(frozenRec),
          reason: 'frozen',
          waitedMs: Date.now() - startedAt,
        };
      }
      if (!cur) {
        const reason = this.endedReason ?? 'stopped';
        return { ok: false, error: { code: 'DEV_SESSION_ENDED', message: `dev session ended (${reason})` } };
      }
      if (this.now() >= cur.expiresAt) {
        await this.stop('expired');
        const late = freshFrozen();
        if (late) {
          return { ...this._viewFromEnvelope(late), reason: 'frozen', waitedMs: Date.now() - startedAt };
        }
        return { ok: false, error: { code: 'DEV_SESSION_ENDED', message: 'dev session ended (expired)' } };
      }
      const rev = typeof this.capture?.revision === 'function' ? this.capture.revision() : 0;
      if (rev > baseline) {
        let snap = null;
        try {
          snap = this.capture?.snapshot ? this.capture.snapshot() : null;
        } catch (e) {
          this.logger(`dev-session capture snapshot failed: ${e?.message ?? e}`);
        }
        if (snap) {
          return {
            ...buildCaptureView({
              state: 'active',
              sessionId: cur.id,
              createdAt: new Date(cur.startedAt).toISOString(),
              observedAt: new Date(this.now()).toISOString(),
              revision: rev,
              envelope: snap.envelope,
            }),
            reason: 'observations',
            waitedMs: Date.now() - startedAt,
          };
        }
      }
      if (Date.now() >= deadline) {
        return {
          ok: false,
          error: { code: 'WAIT_TIMEOUT', message: 'no new dev-session observations before the wait timeout; safe to retry' },
        };
      }
      await this.sleep(Math.min(poll, Math.max(1, deadline - Date.now())));
    }
  }

  // Agent/CLI 的全部清除（只清冻结队列，不停止用户仍开启的活跃会话）
  async clearCapture() {
    await this.load();
    return this.clearFrozen();
  }

  // 后台只读查询入口（channel.query_capture）：show / list / wait / clear。
  async handleCaptureQuery(req = {}) {
    const action = typeof req?.action === 'string' && req.action ? req.action : 'show';
    try {
      if (action === 'clear') return await this.clearCapture();
      if (action === 'list') return await this.listSnapshots({ full: req?.full === true });
      if (action === 'wait') {
        const raw = Number(req?.waitMs);
        const after = typeof req?.after === 'string' && req.after ? req.after : null;
        return await this.waitForCapture({ timeoutMs: Number.isFinite(raw) && raw > 0 ? raw : CAPTURE_WAIT_DEFAULT_MS, after });
      }
      if (action === 'show') {
        const section = typeof req?.section === 'string' && req.section ? req.section : null;
        const ids = Array.isArray(req?.ids) ? req.ids : [];
        const snapshotId = typeof req?.snapshotId === 'string' && req.snapshotId ? req.snapshotId : null;
        const rawType = req?.requestType ?? req?.type;
        const requestType = typeof rawType === 'string' && rawType && rawType !== 'query_capture' ? rawType : null;
        return await this.showCapture({
          section,
          ids,
          snapshotId,
          type: requestType,
          sameOrigin: req?.sameOrigin === true,
          filter: req?.filter ?? null,
          limit: req?.limit ?? null,
        });
      }
      return { ok: false, error: { code: 'INVALID_PARAMS', message: 'capture action must be show / list / wait / clear' } };
    } catch (e) {
      this.logger(`dev-session capture query failed: ${e?.message ?? e}`);
      return { ok: false, error: { code: 'SYSTEM', message: String(e?.message ?? e) } };
    }
  }

  // 定时检查：到期即结束；未到期刷新各标签 badge 标题里的剩余时间。
  async tick() {
    await this.load();
    if (!this.session) return;
    if (this.now() >= this.session.expiresAt) { await this.stop('expired'); return; }
    for (const t of this.session.tabs) await this.renderBadge(t.tabId);
  }

  // tabs.onUpdated：URL 变化时更新绑定标签的当前 URL/origin（跨源继续采集）。
  async handleTabUrl(tabId, url) {
    await this.load();
    if (!this.session || this.now() >= this.session.expiresAt) {
      if (this.session) await this.stop('expired');
      return;
    }
    const tab = this.session.tabs.find((t) => t.tabId === tabId);
    if (!tab) return;
    const origin = devOriginOf(url);
    tab.url = typeof url === 'string' ? url : tab.url;
    tab.origin = origin;
    this._syncPrimary();
    await this.writeArea(this.session);
    try { this.capture?.updateTab?.(tabId, { url: tab.url, origin }); } catch { /* ignore */ }
  }

  async handleTabComplete(tabId, tab) {
    await this.load();
    if (!this.session) return;
    if (this.now() >= this.session.expiresAt) { await this.stop('expired'); return; }
    const bound = this.session.tabs.find((t) => t.tabId === tabId);
    if (!bound) return;
    if (tab?.url) {
      bound.url = tab.url;
      bound.origin = devOriginOf(tab.url);
      this._syncPrimary();
      await this.writeArea(this.session);
      this.capture?.updateTab?.(tabId, { url: bound.url, origin: bound.origin });
    }
    await this.injectBanner(tabId, bound.origin);
    await this.renderBadge(tabId);
    try {
      await this.capture?.onTabComplete?.(this.session, tabId);
    } catch (e) {
      this.logger(`dev-session capture tab complete failed: ${e?.message ?? e}`);
    }
  }

  async handleTabRemoved(tabId) {
    await this.load();
    if (!this.session) return;
    const idx = this.session.tabs.findIndex((t) => t.tabId === tabId);
    if (idx < 0) return;
    this.session.tabs.splice(idx, 1);
    this._syncPrimary();
    await this.writeArea(this.session);
    try {
      await this.capture?.removeTab?.(tabId);
    } catch { /* ignore */ }
    // 所有标签关闭后会话仍保持到手动停止或到期；这里只清理已关页的 badge 状态
  }

  // ---- 浏览器 UI（badge / 横幅 / alarm），全部尽力而为 ----

  badgeText() {
    return 'REC';
  }

  async renderBadge(tabId = null) {
    if (!this.session) return;
    const targets = typeof tabId === 'number' ? [tabId] : this.session.tabs.map((t) => t.tabId);
    for (const id of targets) {
      try {
        await this.api.action?.setBadgeText?.({ tabId: id, text: this.badgeText() });
        await this.api.action?.setBadgeBackgroundColor?.({ tabId: id, color: this.session.netAuthorized ? '#b91c1c' : '#4b5563' });
        const title = this.labels()?.badgeTitle?.({ remainingMs: Math.max(0, this.session.expiresAt - this.now()), netAuthorized: this.session.netAuthorized === true });
        if (title) await this.api.action?.setTitle?.({ tabId: id, title });
      } catch (e) {
        this.logger(`dev-session badge failed: ${e?.message ?? e}`);
      }
    }
  }

  async clearBadge(tabId) {
    try {
      await this.api.action?.setBadgeText?.({ tabId, text: '' });
      await this.api.action?.setTitle?.({ tabId, title: '' });
    } catch (e) {
      this.logger(`dev-session badge clear failed: ${e?.message ?? e}`);
    }
  }

  async createAlarm() {
    try {
      await this.api.alarms?.create?.(DEV_ALARM, { periodInMinutes: 1 });
    } catch (e) {
      this.logger(`dev-session alarm failed: ${e?.message ?? e}`);
    }
  }

  async clearAlarm() {
    try {
      await this.api.alarms?.clear?.(DEV_ALARM);
    } catch (e) {
      this.logger(`dev-session alarm clear failed: ${e?.message ?? e}`);
    }
  }

  async injectBanner(tabId = null, origin = null) {
    if (!this.session) return;
    const targets = typeof tabId === 'number'
      ? [{ tabId, origin }]
      : this.session.tabs.map((t) => ({ tabId: t.tabId, origin: t.origin }));
    for (const target of targets) {
      if (!target.origin) continue; // 非 http(s) 页面无法注入横幅，进入网页后由 onTabComplete 补挂（ADR-0032）
      try {
        await this.api.scripting.executeScript({
          target: { tabId: target.tabId },
          func: showDevBanner,
          args: [this._injectLabels(target.origin), this.session.expiresAt],
        });
      } catch (e) {
        // 横幅是 best-effort（页面可能禁止注入/已关闭）；badge 与弹窗仍是权威提示。
        this.logger(`dev-session banner injection failed: ${e?.message ?? e}`);
      }
    }
  }

  async removeBanner(tabId) {
    try {
      await this.api.scripting.executeScript({ target: { tabId }, func: removeDevBanner });
    } catch {
      // 页面已关或不可注入：横幅随文档销毁，无需处理。
    }
  }
}
