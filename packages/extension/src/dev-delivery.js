// 开发会话观测交付（ADR-0030）：
// 用户「完成并交给 Agent」后冻结的只读快照队列（独立 storage.session 键 devFrozen）。
// 队列没有 TTL、不设应用层上限，跨会话保留，只提供全部清除；每条快照用 cap-<uuid> 标识。
// 读取支持按快照 id、分类、条目 id 选读，并可对请求清单做类型/同源/关键词过滤与条数裁剪；
// 选读时信封只回 meta 与命中条目的目录，不再回显完整 catalog（避免大清单被截断）。
// 只保存已脱敏的观测信封与详情，不落盘、不进日志或调用记录；本模块不含 UI 文案。

export const DEV_FROZEN_KEY = 'devFrozen';
export const DEV_FROZEN_VERSION = 2;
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

function normalizeLimit(limit) {
  if (limit === null || limit === undefined || limit === '') return { ok: true, value: null };
  const n = Number(limit);
  if (!Number.isInteger(n) || n < 1) return { ok: false };
  return { ok: true, value: n };
}

// 请求清单过滤：resourceType 精确匹配（不区分大小写）、只保留同源、URL/模板/方法含关键词。
export function matchRequestCatalogItem(item, { type = null, sameOrigin = false, filter = null } = {}) {
  if (!item || typeof item !== 'object') return false;
  if (type) {
    if (String(item.resourceType || '').toLowerCase() !== String(type).toLowerCase()) return false;
  }
  if (sameOrigin && item.sameOrigin !== true) return false;
  if (filter) {
    const needle = String(filter).toLowerCase();
    const hay = `${item.url || ''} ${item.urlTemplate || ''} ${item.method || ''}`.toLowerCase();
    if (!hay.includes(needle)) return false;
  }
  return true;
}

function normalizeEnvelope(envelope) {
  const env = envelope && typeof envelope === 'object' ? envelope : {};
  const catalog = env.catalog && typeof env.catalog === 'object' ? env.catalog : {};
  return {
    ...env,
    meta: env.meta && typeof env.meta === 'object' ? cloneJson(env.meta) : {},
    catalog: {
      page: Array.isArray(catalog.page) ? cloneJson(catalog.page) : [],
      request: Array.isArray(catalog.request) ? cloneJson(catalog.request) : [],
      runtime: Array.isArray(catalog.runtime) ? cloneJson(catalog.runtime) : [],
    },
  };
}

// 组装给宿主/Agent 的采集查询视图：
//   - 默认只回信封（meta + catalog）；
//   - 指定 section 或 ids 才附上选读详情与 missing，并把信封目录裁剪为命中条目；
//   - type / sameOrigin / filter 过滤请求条目（目录与详情一致）；limit 限制返回的请求条数。
export function buildCaptureView({
  state,
  snapshotId = null,
  sessionId = null,
  createdAt = null,
  observedAt = null,
  revision = null,
  envelope,
  details = null,
  section = null,
  ids = [],
  type = null,
  sameOrigin = false,
  filter = null,
  limit = null,
} = {}) {
  if (section !== null && section !== undefined && section !== '' && !CAPTURE_SECTIONS.includes(section)) {
    return { ok: false, error: { code: 'INVALID_PARAMS', message: 'section must be one of page / request / runtime' } };
  }
  const lim = normalizeLimit(limit);
  if (!lim.ok) {
    return { ok: false, error: { code: 'INVALID_PARAMS', message: 'limit must be a positive integer' } };
  }
  const sec = typeof section === 'string' && section !== '' ? section : null;
  const idList = Array.isArray(ids) ? ids.map((x) => String(x)).filter((x) => x !== '') : [];
  const wantDetails = sec !== null || idList.length > 0;
  const filterOpts = {
    type: typeof type === 'string' && type.trim() ? type.trim() : null,
    sameOrigin: sameOrigin === true,
    filter: typeof filter === 'string' && filter !== '' ? filter : null,
  };
  const hasRequestFilter = !!(filterOpts.type || filterOpts.sameOrigin || filterOpts.filter || lim.value);

  const env = normalizeEnvelope(envelope);
  let selected = null;
  if (wantDetails) {
    selected = selectSnapshotDetails(details || { page: [], request: [], runtime: [] }, {
      section: sec,
      ids: idList,
    });
    if (sec !== null) {
      for (const s of CAPTURE_SECTIONS) {
        if (s !== sec) env.catalog[s] = [];
      }
    }
    if (idList.length > 0) {
      const keep = new Set();
      for (const s of CAPTURE_SECTIONS) {
        for (const entry of selected.details[s]) if (entry?.id) keep.add(entry.id);
      }
      for (const s of CAPTURE_SECTIONS) env.catalog[s] = env.catalog[s].filter((item) => keep.has(item?.id));
    }
    if (hasRequestFilter) {
      env.catalog.request = env.catalog.request.filter((item) => matchRequestCatalogItem(item, filterOpts));
      selected.details.request = selected.details.request.filter((entry) => matchRequestCatalogItem(entry, filterOpts));
    }
    if (lim.value !== null) {
      env.catalog.request = env.catalog.request.slice(0, lim.value);
      const kept = new Set(env.catalog.request.map((item) => item?.id));
      selected.details.request = selected.details.request.filter((entry) => kept.has(entry?.id));
    }
  } else if (hasRequestFilter) {
    env.catalog.request = env.catalog.request.filter((item) => matchRequestCatalogItem(item, filterOpts));
    if (lim.value !== null) env.catalog.request = env.catalog.request.slice(0, lim.value);
  }

  const out = { ok: true, state };
  if (snapshotId) out.snapshotId = snapshotId;
  if (sessionId) out.sessionId = sessionId;
  if (createdAt) out.createdAt = createdAt;
  if (observedAt) out.observedAt = observedAt;
  if (revision !== null && revision !== undefined) out.revision = revision;
  out.envelope = env;
  if (selected) {
    out.details = selected.details;
    out.missing = selected.missing;
  }
  return out;
}

// 冻结快照队列：存放在 storage.session 的独立键 devFrozen（不与会话缓冲混用）。
// 没有 TTL、不设上限、不可单条删除；写入失败时保留内存副本并显式报错（storageFailed）。
export class FrozenSnapshotStore {
  constructor({ area = null, now = () => Date.now(), logger = () => {} } = {}) {
    this.area = area || null;
    this.now = now;
    this.logger = logger;
    this._mem = []; // 按冻结先后顺序（旧 → 新）
    this._storageFailed = false;
    this._storageError = null;
  }

  _validRec(rec) {
    return !!rec && typeof rec === 'object'
      && typeof rec.snapshotId === 'string' && rec.snapshotId !== ''
      && rec.envelope && typeof rec.envelope === 'object'
      && rec.details && typeof rec.details === 'object';
  }

  _payload() {
    return { version: DEV_FROZEN_VERSION, snapshots: this._mem };
  }

  // 读取并校验整个队列；损坏的记录丢弃，旧版单槽记录（v1）迁移进队列。
  async load() {
    if (this._storageFailed) return { snapshots: [...this._mem], migrated: false };
    let raw = null;
    if (this.area) {
      try {
        const got = await this.area.get(DEV_FROZEN_KEY);
        raw = got && got[DEV_FROZEN_KEY] ? got[DEV_FROZEN_KEY] : null;
      } catch (e) {
        this.logger(`dev-frozen storage read failed: ${e?.message ?? e}`);
        return { snapshots: [...this._mem], migrated: false };
      }
    }
    if (!raw) {
      this._mem = [];
      return { snapshots: [], migrated: false };
    }
    if (raw.version === DEV_FROZEN_VERSION && Array.isArray(raw.snapshots)) {
      this._mem = raw.snapshots.filter((rec) => this._validRec(rec)).map((rec) => ({
        snapshotId: rec.snapshotId,
        sessionId: typeof rec.sessionId === 'string' ? rec.sessionId : null,
        createdAt: rec.createdAt ?? null,
        endedAt: rec.endedAt ?? rec.createdAt ?? null,
        envelope: rec.envelope,
        details: rec.details,
      }));
      return { snapshots: [...this._mem], migrated: false };
    }
    // 旧版单槽记录：没有 TTL 了，直接迁移为队列的一条
    if (this._validRec(raw)) {
      const rec = {
        snapshotId: raw.snapshotId,
        sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
        createdAt: raw.createdAt ?? null,
        endedAt: raw.endedAt ?? raw.createdAt ?? null,
        envelope: raw.envelope,
        details: raw.details,
      };
      this._mem = [rec];
      await this._persist();
      return { snapshots: [...this._mem], migrated: true };
    }
    this._mem = [];
    await this._persist();
    return { snapshots: [], migrated: false };
  }

  // 轮询等待时用的同步检查：本 SW 实例当前内存里的队列副本。
  currentValid() {
    return this._mem.filter((rec) => this._validRec(rec));
  }

  async find(snapshotId) {
    await this.load();
    return this._mem.find((rec) => rec.snapshotId === snapshotId) || null;
  }

  async put({ sessionId, snapshot, endedAt = null } = {}) {
    if (!snapshot || !snapshot.envelope || !snapshot.details) return null;
    if (this._storageFailed) {
      // 内存里是最新队列，不再去读可能更旧的存储
    } else {
      await this.load();
    }
    const now = this.now();
    const rec = {
      snapshotId: newFrozenSnapshotId(),
      sessionId: typeof sessionId === 'string' ? sessionId : null,
      createdAt: new Date(now).toISOString(),
      endedAt: endedAt ?? new Date(now).toISOString(),
      envelope: cloneJson(snapshot.envelope),
      details: cloneJson(snapshot.details),
    };
    if (rec.envelope?.meta && !rec.envelope.meta.endedAt) rec.envelope.meta.endedAt = rec.endedAt;
    this._mem.push(rec);
    await this._persist();
    return rec;
  }

  async _persist() {
    if (!this.area) return;
    try {
      await this.area.set({ [DEV_FROZEN_KEY]: this._payload() });
      this._storageFailed = false;
      this._storageError = null;
    } catch (e) {
      this._storageFailed = true;
      this._storageError = String(e?.message ?? e).slice(0, 300);
      this.logger(`dev-frozen storage write failed (kept in memory): ${this._storageError}`);
    }
  }

  // 全部清除（不提供单条删除）。
  async clear() {
    if (!this._storageFailed) {
      try { await this.load(); } catch { /* 忽略读取失败，仍尝试删除 */ }
    }
    const count = this._mem.length;
    let existed = count > 0;
    this._mem = [];
    this._storageFailed = false;
    this._storageError = null;
    if (this.area) {
      try {
        const got = await this.area.get(DEV_FROZEN_KEY);
        if (got && got[DEV_FROZEN_KEY]) existed = true;
      } catch { /* 读不到也继续尝试删除 */ }
      try {
        await this.area.remove(DEV_FROZEN_KEY);
      } catch (e) {
        this.logger(`dev-frozen storage remove failed: ${e?.message ?? e}`);
      }
    }
    return { cleared: existed || count > 0, count };
  }

  publicState(rec) {
    if (!rec) return null;
    const catalog = rec.envelope?.catalog || {};
    const pages = Array.isArray(catalog.page) ? catalog.page.length : 0;
    const requests = Array.isArray(catalog.request) ? catalog.request.length : 0;
    const meta = rec.envelope?.meta || {};
    return {
      snapshotId: rec.snapshotId,
      sessionId: rec.sessionId ?? null,
      origin: meta.origin ?? null,
      origins: Array.isArray(meta.origins) ? [...meta.origins] : (meta.origin ? [meta.origin] : []),
      createdAt: rec.createdAt,
      endedAt: rec.endedAt ?? rec.createdAt,
      pages,
      requests,
    };
  }

  async status() {
    const { snapshots } = await this.load();
    return {
      frozen: snapshots.map((rec) => this.publicState(rec)),
      count: snapshots.length,
      storageFailed: this._storageFailed,
    };
  }
}
