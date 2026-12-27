// 开发会话（P2.2，议题 #17 / ADR-0028）：只读观测会话的生命周期与 UI 提示。
// 仅由用户在扩展 UI 主动开启；绑定单个标签页与初始同源，限时（默认 15 分钟），
// 同一时间只允许一个会话；停止/到期/关页/跨源导航/浏览器重启/扩展重载即结束。
// 本模块只管会话状态与可见提示（badge、页顶横幅）；采集（P2.3）与交付（P2.4）另行接入。
// 会话记录只存在 storage.session（不落盘），不放任何页面内容或报文。

export const DEV_SESSION_KEY = 'devSession';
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
// labels 与剩余时间都由参数带入；页面可检测/移除它，badge 与弹窗才是权威提示。
function showDevBanner(labels, expiresAt) {
  const ID = 'agentscript-dev-banner';
  if (document.getElementById(ID)) return;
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
  const clock = document.createElement('span');
  clock.style.fontVariantNumeric = 'tabular-nums';
  const note = document.createElement('span');
  note.textContent = labels.netOff;
  note.style.color = labels.warnText;
  const stop = document.createElement('button');
  stop.textContent = labels.stop;
  Object.assign(stop.style, {
    marginLeft: 'auto', padding: '4px 12px', border: '0', borderRadius: '4px',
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
  bar.append(title, clock);
  if (labels.netOff) bar.append(note);
  bar.append(stop);
  (document.body ?? document.documentElement).appendChild(bar);
}

function removeDevBanner() {
  const el = document.getElementById('agentscript-dev-banner');
  if (el) el.remove();
}

export class DevSessionManager {
  constructor({ api, area, now = () => Date.now(), logger = () => {}, labels, capture = null }) {
    this.api = api;
    this.area = area || null;
    this.now = now;
    this.logger = logger;
    // labels(): { bannerTitle, bannerNetOff, bannerStop, bannerExpired, bannerRemaining, badgeTitle }
    this.labels = labels || (() => ({}));
    this.capture = capture;
    this.session = null;
    this.loaded = false;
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

  // SW 唤醒后恢复会话：过期、标签页没了或已离开初始同源都直接结束。
  async load() {
    if (this.loaded) return this.session;
    this.loaded = true;
    const rec = await this.readArea();
    if (!rec || typeof rec.tabId !== 'number' || typeof rec.origin !== 'string') return null;
    const now = this.now();
    if (!(now < rec.expiresAt) || devOriginOf(rec.url) !== rec.origin) {
      await this.writeArea(null);
      this.session = null;
      await this.clearAlarm();
      await this.clearBadge(rec.tabId);
      await this.removeBanner(rec.tabId);
      await this.discardCapture('invalid_session');
      return null;
    }
    const tab = await this.tabOf(rec.tabId);
    if (!tab) {
      await this.writeArea(null);
      this.session = null;
      await this.clearAlarm();
      await this.discardCapture('tab_closed');
      return null;
    }
    if (tab.url && devOriginOf(tab.url) !== rec.origin) {
      await this.writeArea(null);
      this.session = null;
      await this.clearAlarm();
      await this.clearBadge(rec.tabId);
      await this.discardCapture('cross_origin');
      return null;
    }
    this.session = rec;
    this.session.netAuthorized = await this.netAuthorized();
    try {
      await this.capture?.resume?.(this.session);
    } catch (e) {
      this.logger(`dev-session capture resume failed: ${e?.message ?? e}`);
    }
    return this.session;
  }

  publicState() {
    if (!this.session) return null;
    const s = this.session;
    return {
      id: s.id,
      tabId: s.tabId,
      origin: s.origin,
      url: s.url,
      startedAt: s.startedAt,
      expiresAt: s.expiresAt,
      durationMs: s.durationMs,
      remainingMs: Math.max(0, s.expiresAt - this.now()),
      netAuthorized: s.netAuthorized === true,
    };
  }

  async status() {
    await this.load();
    if (this.session && this.now() >= this.session.expiresAt) await this.stop('expired');
    const out = {
      ok: true,
      session: this.publicState(),
      netAuthorized: await this.netAuthorized(),
      durations: DURATION_CHOICES_MS,
      defaultDurationMs: DEFAULT_DURATION_MS,
    };
    if (this.capture && typeof this.capture.status === 'function') out.capture = this.capture.status();
    return out;
  }

  async start({ tabId, durationMs, l2Enabled } = {}) {
    await this.load();
    if (this.session && this.now() >= this.session.expiresAt) await this.stop('expired');
    if (this.session) {
      return { ok: false, error: { code: 'DEV_SESSION_ACTIVE', message: 'a dev session is already active' } };
    }
    const tab = typeof tabId === 'number' ? await this.tabOf(tabId) : null;
    if (!tab) return { ok: false, error: { code: 'DEV_SESSION_TAB', message: 'the target tab is not available' } };
    const origin = devOriginOf(tab.url);
    if (!origin) return { ok: false, error: { code: 'DEV_SESSION_URL', message: 'dev sessions only run on http(s) pages' } };
    const now = this.now();
    const duration = normalizeDuration(durationMs);
    this.session = {
      id: newDevSessionId(),
      tabId,
      origin,
      url: tab.url,
      startedAt: now,
      expiresAt: now + duration,
      durationMs: duration,
      netAuthorized: await this.netAuthorized(),
    };
    await this.writeArea(this.session);
    await this.renderBadge();
    await this.createAlarm();
    await this.injectBanner();
    try {
      await this.capture?.start?.(this.session, { l2Enabled: l2Enabled !== false });
    } catch (e) {
      this.logger(`dev-session capture start failed: ${e?.message ?? e}`);
    }
    return { ok: true, session: this.publicState() };
  }

  async stop(reason = 'stopped') {
    await this.load();
    const cur = this.session;
    if (!cur) return { ok: true, ended: false, session: null };
    this.session = null;
    await this.writeArea(null);
    await this.clearAlarm();
    await this.clearBadge(cur.tabId);
    await this.removeBanner(cur.tabId);
    await this.discardCapture(reason);
    this.logger(`dev-session ended: ${reason}`);
    return { ok: true, ended: true, reason, session: null };
  }

  // 定时检查：到期即结束；未到期只刷新 badge 标题里的剩余时间。
  async tick() {
    await this.load();
    if (!this.session) return;
    if (this.now() >= this.session.expiresAt) { await this.stop('expired'); return; }
    await this.renderBadge();
  }

  // tabs.onUpdated：URL 变化时检查是否离开初始同源（跨源立即结束）；加载完成时补挂横幅。
  async handleTabUrl(tabId, url) {
    await this.load();
    if (!this.session || tabId !== this.session.tabId) return;
    const origin = devOriginOf(url);
    if (!origin || origin !== this.session.origin) { await this.stop('cross_origin'); return; }
    if (this.session.url !== url) {
      this.session.url = url;
      await this.writeArea(this.session);
    }
  }

  async handleTabComplete(tabId, tab) {
    await this.load();
    if (!this.session || tabId !== this.session.tabId) return;
    const url = tab?.url;
    if (url) {
      const origin = devOriginOf(url);
      if (!origin || origin !== this.session.origin) { await this.stop('cross_origin'); return; }
    }
    if (this.now() >= this.session.expiresAt) { await this.stop('expired'); return; }
    await this.injectBanner();
    await this.renderBadge();
    try {
      await this.capture?.onTabComplete?.(this.session);
    } catch (e) {
      this.logger(`dev-session capture tab complete failed: ${e?.message ?? e}`);
    }
  }

  async handleTabRemoved(tabId) {
    await this.load();
    if (this.session && tabId === this.session.tabId) await this.stop('tab_closed');
  }

  // ---- 浏览器 UI（badge / 横幅 / alarm），全部尽力而为 ----

  badgeText() {
    return 'REC';
  }

  async renderBadge() {
    if (!this.session) return;
    const { tabId } = this.session;
    try {
      await this.api.action?.setBadgeText?.({ tabId, text: this.badgeText() });
      await this.api.action?.setBadgeBackgroundColor?.({ tabId, color: this.session.netAuthorized ? '#b91c1c' : '#4b5563' });
      const title = this.labels()?.badgeTitle?.({ remainingMs: Math.max(0, this.session.expiresAt - this.now()), netAuthorized: this.session.netAuthorized === true });
      if (title) await this.api.action?.setTitle?.({ tabId, title });
    } catch (e) {
      this.logger(`dev-session badge failed: ${e?.message ?? e}`);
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

  async injectBanner() {
    if (!this.session) return;
    const l = this.labels() || {};
    const labels = {
      title: l.bannerTitle ?? 'Dev session',
      remaining: l.bannerRemaining ?? '',
      netOff: this.session.netAuthorized ? '' : (l.bannerNetOff ?? ''),
      stop: l.bannerStop ?? 'Stop',
      expired: l.bannerExpired ?? '00:00',
      surface: '#1f2937',
      surfaceText: '#f9fafb',
      warnText: '#fbbf24',
      action: '#e5e7eb',
      actionText: '#111827',
    };
    try {
      await this.api.scripting.executeScript({
        target: { tabId: this.session.tabId },
        func: showDevBanner,
        args: [labels, this.session.expiresAt],
      });
    } catch (e) {
      // 横幅是 best-effort（页面可能禁止注入/已关闭）；badge 与弹窗仍是权威提示。
      this.logger(`dev-session banner injection failed: ${e?.message ?? e}`);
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
