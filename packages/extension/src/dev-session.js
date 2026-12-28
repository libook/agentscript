// 开发会话（P2.2，议题 #17 / ADR-0028）：只读观测会话的生命周期与 UI 提示。
// 仅由用户在扩展 UI 主动开启；绑定单个标签页与初始同源，限时（默认 15 分钟），
// 同一时间只允许一个会话；停止/到期/关页/跨源导航/浏览器重启/扩展重载即结束。
// 本模块负责会话状态、可见提示（badge、页顶横幅）与交付（P2.4：冻结快照/按需读取）。
// 会话记录只存在 storage.session（不落盘），不放任何页面内容或报文。
import {
  FrozenSnapshotStore, buildCaptureView, CAPTURE_SECTIONS,
  CAPTURE_WAIT_DEFAULT_MS, CAPTURE_WAIT_MAX_MS, CAPTURE_POLL_MS,
} from './dev-delivery.js';

export const DEV_SESSION_KEY = 'devSession';
// 已授予 webRequest 但尚未重新加载扩展/重启浏览器时置位；storage.session 随扩展重载/浏览器重启清空。
export const DEV_NET_PENDING_KEY = 'devNetPendingReload';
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
  constructor({
    api, area, now = () => Date.now(), logger = () => {}, labels, capture = null,
    frozen = null, sleep = null,
  }) {
    this.api = api;
    this.area = area || null;
    this.now = now;
    this.logger = logger;
    // labels(): { bannerTitle, bannerNetOff, bannerStop, bannerExpired, bannerRemaining, badgeTitle }
    this.labels = labels || (() => ({}));
    this.capture = capture;
    this.frozen = frozen || new FrozenSnapshotStore({ area: this.area, now, logger });
    this.sleep = typeof sleep === 'function' ? sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    this.session = null;
    this.loaded = false;
    this.endedReason = null; // 最近一次结束原因（用于区分 DEV_SESSION_ENDED / DEV_SESSION_REQUIRED）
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

  // 授权后需要重载扩展/重启浏览器才生效：由授权入口写入 storage.session 标记，
  // 扩展重载或浏览器重启会清空 storage.session，标记随之消失。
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
      const expired = !(now < rec.expiresAt);
      const reason = expired ? 'expired' : 'invalid_session';
      await this.writeArea(null);
      this.session = null;
      this.endedReason = reason;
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
      this.endedReason = 'tab_closed';
      await this.clearAlarm();
      await this.discardCapture('tab_closed');
      return null;
    }
    if (tab.url && devOriginOf(tab.url) !== rec.origin) {
      await this.writeArea(null);
      this.session = null;
      this.endedReason = 'cross_origin';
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
    const netAuthorized = await this.netAuthorized();
    const captureOut = this.capture && typeof this.capture.status === 'function' ? this.capture.status() : null;
    let pendingFlag = false;
    if (netAuthorized) pendingFlag = await this.netPendingReload();
    // 未完成重载（pending 标记；或后台启动时尚未注册到网络监听）时网络观测不生效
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
    const { snapshot, expired } = await this.frozen.load();
    if (expired) {
      this.endedReason = 'frozen_expired';
      this.logger('dev-session frozen snapshot expired');
    }
    return snapshot ? this.frozen.publicState(snapshot) : null;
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
    const staleFrozen = await this.frozen.clear();
    if (staleFrozen.cleared) this.logger('dev-session cleared previous frozen snapshot on start');
    this.endedReason = null;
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
    let ended = false;
    if (cur) {
      this.session = null;
      await this.writeArea(null);
      await this.clearAlarm();
      await this.clearBadge(cur.tabId);
      await this.removeBanner(cur.tabId);
      await this.discardCapture(reason);
      ended = true;
      this.logger(`dev-session ended: ${reason}`);
    }
    // 用户停止/清空、到期等结束路径同时清除冻结的交付快照（#24：读完/TTL/停止/清空清除）
    const frozenRes = await this.frozen.clear();
    if (frozenRes.cleared) ended = true;
    if (ended) this.endedReason = reason;
    return { ok: true, ended, reason, session: null };
  }

  // 用户点「完成并交给 Agent」：冻结当前观测为只读快照（独立存储键 + TTL），
  // 停止采集并结束会话；Agent/CLI 只能读取/等待/清除，不能触发冻结。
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
    await this.clearBadge(cur.tabId);
    await this.removeBanner(cur.tabId);
    await this.discardCapture('frozen');
    this.endedReason = null;
    this.logger(`dev-session frozen and handed off: ${cur.id}`);
    return { ok: true, frozen: this.frozen.publicState(rec) };
  }

  // 读取当前活跃会话或冻结快照的分类清单（默认不含详情）；按 section/ids 选读条目详情。
  async showCapture({ section = null, ids = [] } = {}) {
    await this.load();
    if (this.session && this.now() >= this.session.expiresAt) await this.stop('expired');
    if (section !== null && section !== undefined && section !== '' && !CAPTURE_SECTIONS.includes(section)) {
      return { ok: false, error: { code: 'INVALID_PARAMS', message: 'section must be one of page / request / runtime' } };
    }
    const sec = typeof section === 'string' && section !== '' ? section : null;
    const idList = Array.isArray(ids) ? ids.map((x) => String(x)).filter((x) => x !== '') : [];
    const loaded = await this.frozen.load();
    if (loaded.expired) {
      this.endedReason = 'frozen_expired';
      this.logger('dev-session frozen snapshot expired');
    }
    if (loaded.snapshot) {
      const rec = loaded.snapshot;
      return buildCaptureView({
        state: 'frozen',
        snapshotId: rec.snapshotId,
        sessionId: rec.sessionId,
        createdAt: rec.createdAt,
        expiresAt: new Date(rec.expiresAtMs).toISOString(),
        observedAt: rec.endedAt ?? rec.createdAt,
        envelope: rec.envelope,
        details: rec.details,
        section: sec,
        ids: idList,
      });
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
        expiresAt: new Date(this.session.expiresAt).toISOString(),
        observedAt: new Date(this.now()).toISOString(),
        revision: rev,
        envelope: snap.envelope,
        details: snap.details,
        section: sec,
        ids: idList,
      });
    }
    if (this.endedReason) {
      return { ok: false, error: { code: 'DEV_SESSION_ENDED', message: `dev session ended (${this.endedReason})` } };
    }
    return {
      ok: false,
      error: { code: 'DEV_SESSION_REQUIRED', message: 'no dev session is active; ask the user to start one from the extension toolbar popup' },
    };
  }

  // 有界等待新观测/冻结/结束：默认最多 90 秒，轻量轮询；无会话立即 DEV_SESSION_REQUIRED，
  // 超时 WAIT_TIMEOUT（可重试），用户停止/到期 DEV_SESSION_ENDED，用户冻结返回冻结清单。
  async waitForCapture({ timeoutMs = CAPTURE_WAIT_DEFAULT_MS } = {}) {
    await this.load();
    if (this.session && this.now() >= this.session.expiresAt) await this.stop('expired');
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(Math.max(1, Math.round(timeoutMs)), CAPTURE_WAIT_MAX_MS)
      : CAPTURE_WAIT_DEFAULT_MS;
    const initial = await this.frozen.load();
    if (initial.expired) {
      this.endedReason = 'frozen_expired';
      this.logger('dev-session frozen snapshot expired');
    }
    if (initial.snapshot) {
      const rec = initial.snapshot;
      return {
        ...buildCaptureView({
          state: 'frozen',
          snapshotId: rec.snapshotId,
          sessionId: rec.sessionId,
          createdAt: rec.createdAt,
          expiresAt: new Date(rec.expiresAtMs).toISOString(),
          observedAt: rec.endedAt ?? rec.createdAt,
          envelope: rec.envelope,
        }),
        reason: 'frozen',
        waitedMs: 0,
      };
    }
    if (!this.session) {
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
      const frozenRec = this.frozen.currentValid();
      if (frozenRec) {
        return {
          ...buildCaptureView({
            state: 'frozen',
            snapshotId: frozenRec.snapshotId,
            sessionId: frozenRec.sessionId,
            createdAt: frozenRec.createdAt,
            expiresAt: new Date(frozenRec.expiresAtMs).toISOString(),
            observedAt: frozenRec.endedAt ?? frozenRec.createdAt,
            envelope: frozenRec.envelope,
          }),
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
              expiresAt: new Date(cur.expiresAt).toISOString(),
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

  // Agent/CLI 读完冻结快照后的显式清除；不会停止用户仍开启的活跃会话。
  async clearCapture() {
    await this.load();
    const res = await this.frozen.clear();
    if (res.cleared) {
      this.endedReason = 'cleared';
      this.logger('dev-session frozen snapshot cleared');
    }
    return { ok: true, cleared: res.cleared };
  }

  // 后台只读查询入口（channel.query_capture）：show / wait / clear。
  async handleCaptureQuery(req = {}) {
    const action = typeof req?.action === 'string' && req.action ? req.action : 'show';
    try {
      if (action === 'clear') return await this.clearCapture();
      if (action === 'wait') {
        const raw = Number(req?.waitMs);
        return await this.waitForCapture({ timeoutMs: Number.isFinite(raw) && raw > 0 ? raw : CAPTURE_WAIT_DEFAULT_MS });
      }
      if (action === 'show') {
        const section = typeof req?.section === 'string' && req.section ? req.section : null;
        const ids = Array.isArray(req?.ids) ? req.ids : [];
        return await this.showCapture({ section, ids });
      }
      return { ok: false, error: { code: 'INVALID_PARAMS', message: 'capture action must be show / wait / clear' } };
    } catch (e) {
      this.logger(`dev-session capture query failed: ${e?.message ?? e}`);
      return { ok: false, error: { code: 'SYSTEM', message: String(e?.message ?? e) } };
    }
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
