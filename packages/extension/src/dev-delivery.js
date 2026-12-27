// 开发会话观测交付（P2.4，议题 #17 / #18 / #24 / ADR-0028）：
// 用户「完成并交给 Agent」后冻结的只读快照存储（独立 storage.session 键，TTL 到期/清除即删）
// 与按类别或条目 id 选读工具。冻结快照不复用采集缓冲（devCapture），停止/清空/过期即清；
// 只保存已脱敏的观测信封与详情，不落盘、不进日志或调用记录。
// 本模块不包含 UI 文案，错误码由宿主与 CLI 映射为本地化提示。

export const DEV_FROZEN_KEY = 'devFrozen';
export const DEV_FROZEN_VERSION = 1;
export const FROZEN_TTL_MS = 5 * 60 * 1000;
export const CAPTURE_WAIT_DEFAULT_MS = 90_000;
export const CAPTURE_WAIT_MAX_MS = 90_000;
export const CAPTURE_POLL_MS = 150;
export const CAPTURE_SECTIONS = Object.freeze(['page', 'request', 'runtime']);

export function newFrozenSnapshotId() {
  return globalThis.crypto?.randomUUID?.()
    ? `cap-${globalThis.crypto.randomUUID()}`
    : `cap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function cloneJson(value) {
  if (value === null || typeof value !== 'object') return value;
  try {
    return typeof globalThis.structuredClone === 'function'
      ? globalThis.structuredClone(value)
      : JSON.parse(JSON.stringify(value));
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

// 从导出的详情（{page:[],request:[],runtime:[]}）按类别或 id 选读；未知 id 收进 missing。
// 返回副本，避免调用方改到冻结快照里保存的条目。
export function selectSnapshotDetails(details = {}, { section = null, ids = [] } = {}) {
  const source = { page: [], request: [], runtime: [], ...(details || {}) };
  const picked = { page: [], request: [], runtime: [] };
  const missing = [];
  const idList = Array.isArray(ids) ? ids.map((id) => String(id)).filter((id) => id !== '') : [];
  if (idList.length > 0) {
    const scope = section ? [section] : CAPTURE_SECTIONS;
    const maps = {};
    for (const s of scope) {
      const map = new Map();
      for (const entry of Array.isArray(source[s]) ? source[s] : []) {
        if (entry && typeof entry === 'object' && typeof entry.id === 'string') map.set(entry.id, entry);
      }
      maps[s] = map;
    }
    for (const id of idList) {
      let hit = null;
      for (const s of scope) {
        const entry = maps[s].get(id);
        if (entry) { hit = { section: s, entry }; break; }
      }
      if (hit) picked[hit.section].push(cloneJson(hit.entry));
      else missing.push(id);
    }
    return { details: picked, missing };
  }
  if (section) {
    for (const entry of Array.isArray(source[section]) ? source[section] : []) picked[section].push(cloneJson(entry));
    return { details: picked, missing };
  }
  for (const s of CAPTURE_SECTIONS) {
    for (const entry of Array.isArray(source[s]) ? source[s] : []) picked[s].push(cloneJson(entry));
  }
  return { details: picked, missing };
}

// 组装给宿主/Agent 的采集查询结果：默认只给信封（meta + catalog），
// 指定 section 或 ids 时才附上选读详情与 missing。
export function buildCaptureView({
  state,
  snapshotId = null,
  sessionId = null,
  createdAt = null,
  expiresAt = null,
  observedAt = null,
  revision = null,
  envelope,
  details = null,
  section = null,
  ids = [],
} = {}) {
  if (section !== null && section !== undefined && section !== '' && !CAPTURE_SECTIONS.includes(section)) {
    return { ok: false, error: { code: 'INVALID_PARAMS', message: 'section must be one of page / request / runtime' } };
  }
  const out = { ok: true, state };
  if (snapshotId) out.snapshotId = snapshotId;
  if (sessionId) out.sessionId = sessionId;
  if (createdAt) out.createdAt = createdAt;
  if (expiresAt) out.expiresAt = expiresAt;
  if (observedAt) out.observedAt = observedAt;
  if (revision !== null && revision !== undefined) out.revision = revision;
  out.envelope = envelope;
  const wantDetails = (typeof section === 'string' && section !== '')
    || (Array.isArray(ids) && ids.length > 0);
  if (wantDetails) {
    const selected = selectSnapshotDetails(details || { page: [], request: [], runtime: [] }, {
      section: section || null,
      ids: Array.isArray(ids) ? ids : [],
    });
    out.details = selected.details;
    out.missing = selected.missing;
  }
  return out;
}

// 冻结快照存储：single-slot，存在于 storage.session（独立键 devFrozen，不与会话缓冲混用）；
// 存储不可用/写失败时退回 SW 内存。过期即清并报告 expired。
export class FrozenSnapshotStore {
  constructor({ area = null, now = () => Date.now(), logger = () => {}, ttlMs = FROZEN_TTL_MS } = {}) {
    this.area = area || null;
    this.now = now;
    this.logger = logger;
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : FROZEN_TTL_MS;
    this._mem = null;
    this._storageFailed = false;
  }

  _valid(rec) {
    return !!rec && typeof rec === 'object'
      && rec.version === DEV_FROZEN_VERSION
      && typeof rec.snapshotId === 'string' && rec.snapshotId !== ''
      && Number.isFinite(rec.expiresAtMs)
      && rec.envelope && typeof rec.envelope === 'object'
      && rec.details && typeof rec.details === 'object';
  }

  // 读取并校验当前冻结快照；过期或损坏自动清除。返回 { snapshot, expired }。
  async load() {
    let raw = null;
    if (this._storageFailed && this._mem) {
      // 上一次写存储失败：内存里的副本是最新的，不被存储里的旧记录覆盖
      raw = this._mem;
    } else if (this.area) {
      try {
        const got = await this.area.get(DEV_FROZEN_KEY);
        raw = got && got[DEV_FROZEN_KEY] ? got[DEV_FROZEN_KEY] : null;
      } catch (e) {
        this.logger(`dev-frozen storage read failed: ${e?.message ?? e}`);
        raw = this._mem;
      }
    }
    if (!raw) {
      // 存储里没有（被清除）且不是写失败回退：丢掉内存副本
      if (!this._storageFailed) this._mem = null;
      else raw = this._mem;
    }
    if (!raw) return { snapshot: null, expired: false };
    if (!this._valid(raw)) {
      await this.clear();
      return { snapshot: null, expired: false };
    }
    if (this.now() >= raw.expiresAtMs) {
      await this.clear();
      return { snapshot: null, expired: true };
    }
    this._mem = raw;
    return { snapshot: raw, expired: false };
  }

  // 轮询等待时用的同步检查：只反映本 SW 实例写入/读取过且未过期的快照。
  currentValid() {
    if (!this._mem || !this._valid(this._mem)) return null;
    return this.now() < this._mem.expiresAtMs ? this._mem : null;
  }

  async put({ sessionId, snapshot, endedAt = null } = {}) {
    if (!snapshot || !snapshot.envelope || !snapshot.details) return null;
    const now = this.now();
    const rec = {
      version: DEV_FROZEN_VERSION,
      snapshotId: newFrozenSnapshotId(),
      sessionId: typeof sessionId === 'string' ? sessionId : null,
      createdAt: new Date(now).toISOString(),
      expiresAtMs: now + this.ttlMs,
      endedAt: endedAt ?? new Date(now).toISOString(),
      envelope: cloneJson(snapshot.envelope),
      details: cloneJson(snapshot.details),
    };
    if (rec.envelope?.meta && !rec.envelope.meta.endedAt) rec.envelope.meta.endedAt = rec.endedAt;
    this._mem = rec;
    this._storageFailed = false;
    if (this.area) {
      try {
        await this.area.set({ [DEV_FROZEN_KEY]: rec });
      } catch (e) {
        this._storageFailed = true;
        this.logger(`dev-frozen storage write failed (kept in memory): ${String(e?.message ?? e).slice(0, 300)}`);
      }
    }
    return rec;
  }

  async clear() {
    const had = !!this._mem;
    let removed = false;
    this._mem = null;
    this._storageFailed = false;
    if (this.area) {
      try {
        const got = await this.area.get(DEV_FROZEN_KEY);
        if (got && got[DEV_FROZEN_KEY]) removed = true;
      } catch { /* 读不到也继续尝试删除 */ }
      try {
        await this.area.remove(DEV_FROZEN_KEY);
      } catch (e) {
        this.logger(`dev-frozen storage remove failed: ${e?.message ?? e}`);
      }
    }
    return { cleared: had || removed };
  }

  publicState(rec) {
    if (!rec) return null;
    const catalog = rec.envelope?.catalog || {};
    const pages = Array.isArray(catalog.page) ? catalog.page.length : 0;
    const requests = Array.isArray(catalog.request) ? catalog.request.length : 0;
    return {
      snapshotId: rec.snapshotId,
      sessionId: rec.sessionId ?? null,
      origin: rec.envelope?.meta?.origin ?? null,
      createdAt: rec.createdAt,
      expiresAt: new Date(rec.expiresAtMs).toISOString(),
      remainingMs: Math.max(0, rec.expiresAtMs - this.now()),
      pages,
      requests,
    };
  }

  async status() {
    const { snapshot, expired } = await this.load();
    return { frozen: snapshot ? this.publicState(snapshot) : null, expired };
  }
}
