// 观测统一输出信封（议题 #18 / P1.1）：`meta` + `catalog`（清单）+ 按需读取的条目详情。
// 三类条目：page（页面 HTML 状态）、request（网络请求）、runtime（调试运行产物）。
// 默认只给清单；详情通过 selectDetails 按类别或 id 选读。此处只组织已脱敏的数据，
// 不负责采集、不落盘、不写日志。

export const OBSERVATION_KIND = 'observation';
export const OBSERVATION_VERSION = 1;
export const SECTIONS = Object.freeze(['page', 'request', 'runtime']);

const REQUEST_CATALOG_KEYS = [
  'group', 'trigger', 'method', 'url', 'urlTemplate', 'sameOrigin', 'status', 'durationMs',
  'resourceType', 'redirects', 'authHints', 'coverage', 'tab', 'frame',
];

function byteLength(text) {
  return new TextEncoder().encode(String(text ?? '')).length;
}

export class ObservationLog {
  constructor({
    browser = 'unknown',
    origin = null,
    origins = null,
    tabs = null,
    startedAt = new Date().toISOString(),
    layers = [],
    coverage = [],
    gaps = [],
  } = {}) {
    this.meta = {
      browser,
      origin,
      startedAt,
      endedAt: null,
      layers: [...layers],
      coverage: [...coverage],
      gaps: [...gaps],
    };
    if (Array.isArray(origins)) this.meta.origins = [...origins];
    if (Array.isArray(tabs)) this.meta.tabs = tabs.map((t) => ({ ...t }));
    this.catalog = { page: [], request: [], runtime: [] };
    this._details = { page: new Map(), request: new Map(), runtime: new Map() };
    this._counts = { page: 0, request: 0 };
    this._runtimeCounts = new Map();
  }

  finish(endedAt = new Date().toISOString()) {
    this.meta.endedAt = endedAt;
    return this.envelope();
  }

  addPage({ phase = 'initial', tab = null, url = '', title = '', readyState = null, visibilityState = null, html = '', capturedAt = null } = {}) {
    const id = `page:${++this._counts.page}`;
    const detail = { id, phase, url, title };
    if (Number.isInteger(tab)) detail.tab = tab;
    if (capturedAt) detail.capturedAt = String(capturedAt);
    if (readyState !== null) detail.readyState = readyState;
    if (visibilityState !== null) detail.visibilityState = visibilityState;
    detail.html = String(html ?? '');
    const item = {
      id,
      phase,
      url,
      title,
      summary: 'rendered HTML',
      bytes: byteLength(detail.html),
    };
    if (Number.isInteger(tab)) item.tab = tab;
    if (capturedAt) item.capturedAt = String(capturedAt);
    this.catalog.page.push(item);
    this._details.page.set(id, detail);
    return id;
  }

  addRequest(timeline = {}, detail = {}) {
    const n = ++this._counts.request;
    const id = timeline.id ?? `req:${n}`;
    const seq = timeline.seq ?? n;
    const full = { ...timeline, ...detail, id, seq };
    const item = { id, seq };
    for (const key of REQUEST_CATALOG_KEYS) {
      if (timeline[key] !== undefined) item[key] = timeline[key];
    }
    item.hasRequestShape = Boolean(timeline.hasRequestShape ?? full.requestBody?.shape);
    item.hasResponseShape = Boolean(timeline.hasResponseShape ?? full.responseBody?.shape);
    if (timeline.shapeSource !== undefined) item.shapeSource = timeline.shapeSource;
    this.catalog.request.push(item);
    this._details.request.set(id, full);
    return id;
  }

  // kind 例如 stage / error / console / selector / page，id 形如 runtime:error:1
  addRuntime(kind, catalogFields = {}, detail = {}) {
    const k = String(kind || 'event');
    const n = (this._runtimeCounts.get(k) ?? 0) + 1;
    this._runtimeCounts.set(k, n);
    const { summary = '', ...rest } = catalogFields;
    const id = rest.id ?? `runtime:${k}:${n}`;
    this.catalog.runtime.push({ ...rest, id, kind: k, summary: summary || k });
    this._details.runtime.set(id, { ...detail, id, kind: k });
    return id;
  }

  // 给宿主/Agent 的清单（不含详情）；meta 的数组复制一份避免被后续修改影响
  envelope() {
    const meta = {
      browser: this.meta.browser,
      origin: this.meta.origin,
      startedAt: this.meta.startedAt,
      endedAt: this.meta.endedAt,
      layers: [...this.meta.layers],
      coverage: [...this.meta.coverage],
      gaps: [...this.meta.gaps],
    };
    if (Array.isArray(this.meta.origins)) meta.origins = [...this.meta.origins];
    if (Array.isArray(this.meta.tabs)) meta.tabs = this.meta.tabs.map((t) => ({ ...t }));
    return {
      kind: OBSERVATION_KIND,
      version: OBSERVATION_VERSION,
      meta,
      catalog: {
        page: this.catalog.page.map((item) => ({ ...item })),
        request: this.catalog.request.map((item) => ({ ...item })),
        runtime: this.catalog.runtime.map((item) => ({ ...item })),
      },
    };
  }

  // 导出全部条目详情（只给内部快照存储/序列化用，不随信封默认下发）
  exportDetails() {
    const out = {};
    for (const s of SECTIONS) {
      out[s] = [...this._details[s].values()].map((entry) => ({ ...entry }));
    }
    return out;
  }

  // 按类别或 id 选读详情；指定 section 时只在类别内查 id，未知 id 收进 missing
  selectDetails({ section = null, ids = null } = {}) {
    if (section && !SECTIONS.includes(section)) throw new Error(`unknown section: ${section}`);
    const entries = [];
    const missing = [];
    if (Array.isArray(ids) && ids.length > 0) {
      for (const id of ids) {
        const scope = section ? [section] : SECTIONS;
        let hit = null;
        for (const s of scope) {
          const entry = this._details[s].get(id);
          if (entry) { hit = entry; break; }
        }
        if (hit) entries.push(hit);
        else missing.push(id);
      }
      return { entries, missing };
    }
    const scope = section ? [section] : SECTIONS;
    for (const s of scope) {
      for (const entry of this._details[s].values()) entries.push(entry);
    }
    return { entries, missing };
  }
}

export function createObservation(meta) {
  return new ObservationLog(meta);
}
