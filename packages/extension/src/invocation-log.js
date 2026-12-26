// 调用记录（ADR-0010）：执行器为"到达它的调用"留下的本地痕迹。
//
// 为什么写在执行器而不是宿主：脚本在 USER_SCRIPT world 里跑，拿不到扩展 API，也就写不了
// 这份记录——Agent 能发调用，但改不了自己留下的痕迹。宿主侧记录做不到这一点（同账户同权限）。
//
// 存储按 UTC 日分桶（`log:2026-12-01`）。分桶不是为了读得快，是为了淘汰以"桶"为单位：
// 过期的整桶删掉，不必逐条扫描；同时每次追加只重写当天那个桶，不是整份日志。

export const LOG_MAX_RECORDS = 1000;
export const LOG_MAX_AGE_DAYS = 30;
// 入参上限。超过就截断成前缀并标记，不静默丢——审计的人得知道这里不完整。
export const PARAMS_LIMIT_CHARS = 2048;

const META_KEY = 'logMeta';
const DAY_PREFIX = 'log:';
const DAY_MS = 86_400_000;

// UTC 日（toISOString 的前 10 位）。只作淘汰单位，展示一律转本地时区。
export function dayOf(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}
const keyOf = (day) => DAY_PREFIX + day;

// 导出时的固定字段顺序。两条理由：① Chrome 的 storage.local 读回来键序是字典序
// （Firefox 保留写入序），同一个版本导出两个浏览器的文件会长得不一样，diff 起来
// 全是噪声；② 定死顺序后，新增字段只会追加在末尾，老文件仍然可读。
const FIELD_ORDER = ['id', 'at', 'status', 'capability', 'name', 'version', 'executor', 'params', 'paramsTruncated', 'paramsRedacted', 'resultBytes', 'durationMs'];
function ordered(rec) {
  const out = {};
  for (const k of FIELD_ORDER) if (rec[k] !== undefined) out[k] = rec[k];
  for (const k of Object.keys(rec)) if (!(k in out)) out[k] = rec[k]; // 未来新增字段不会掉
  return out;
}

export class InvocationLog {
  constructor(storage, { maxRecords = LOG_MAX_RECORDS, maxAgeDays = LOG_MAX_AGE_DAYS, getExecutor = () => 'unknown' } = {}) {
    this.storage = storage;
    this.maxRecords = maxRecords;
    this.maxAgeDays = maxAgeDays;
    this.getExecutor = getExecutor;
    // storage 是整块读改写：并发追加必须串行，否则后写覆盖先写（与 orphanTabs 同因）。
    this.chain = Promise.resolve();
  }

  enqueue(fn) {
    const run = this.chain.then(fn);
    this.chain = run.then(() => {}, () => {}); // 一次失败不阻断后续写入
    return run;
  }

  async meta() {
    const { [META_KEY]: meta } = await this.storage.get([META_KEY]);
    // days 按日期升序；count 冗余存一份，淘汰时不必读桶内容
    return meta ?? { days: [], droppedCount: 0 };
  }

  // 收到 invoke 时调用。先落一条 pending，结果落定时原地改终态——这样"扩展被杀在
  // 半路"也能留下痕迹：启动时遗留的 pending 一律转 UNKNOWN（跑了，但不知道结果）。
  begin({ id, capability, name, version, params }) {
    return this.enqueue(async () => {
      const now = Date.now();
      const day = dayOf(now);
      const key = keyOf(day);
      // 一次读完三样：元数据、参数开关、当天桶。每次调用都要写记录，读次数值得压一压。
      const data = await this.storage.get([META_KEY, 'logParams', key]);
      const meta = data[META_KEY] ?? { days: [], droppedCount: 0 };
      const rec = { id, at: now, status: 'pending', capability: capability ?? '', executor: this.getExecutor() };
      if (name) rec.name = name;
      if (version) rec.version = version;
      this.applyParams(rec, params, data.logParams ?? true);

      const entry = meta.days.find((d) => d.day === day);
      const bucket = data[key] ?? [];
      bucket.push(rec);
      if (entry) entry.count = bucket.length;
      else meta.days.push({ day, count: bucket.length });

      // 先落追加再淘汰：淘汰可能要裁"今天这个桶"，必须是落盘之后的一致状态，
      // 把内存里的新桶交给 prune，避免它读到追加前的旧桶、裁完又被这次写入盖回去。
      await this.storage.set({ [key]: bucket, [META_KEY]: meta });
      await this.prune(meta, now, { [key]: bucket });
      await this.storage.set({ [META_KEY]: meta });
      return rec;
    });
  }

  // 参数是否入库：全局开关关掉时只留标记，别让人以为"这次调用没带参数"
  applyParams(rec, params, enabled) {
    if (!enabled) { rec.paramsRedacted = true; return; }
    const value = params ?? null;
    let json;
    try { json = JSON.stringify(value); } catch { rec.paramsTruncated = '[无法序列化]'; return; }
    if (json.length <= PARAMS_LIMIT_CHARS) rec.params = value;
    else rec.paramsTruncated = json.slice(0, PARAMS_LIMIT_CHARS);
  }

  // 只删桶，不改 meta 内容之外的东西。跑到这里时 meta 已在内存里改过，由调用方落盘。
  // overrides：调用方手上有未落盘的最新桶（刚追加的那一个），优先用它，别去读旧值。
  async prune(meta, now, overrides = {}) {
    const cutoff = dayOf(now - this.maxAgeDays * DAY_MS);
    const removed = [];
    while (meta.days.length > 0 && meta.days[0].day < cutoff) {
      const d = meta.days.shift();
      meta.droppedCount += d.count;
      removed.push(keyOf(d.day));
    }
    if (removed.length) await this.storage.remove(removed);

    let total = meta.days.reduce((n, d) => n + d.count, 0);
    while (total > this.maxRecords && meta.days.length > 0) {
      const oldest = meta.days[0];
      const excess = total - this.maxRecords;
      const key = keyOf(oldest.day);
      if (oldest.count <= excess) {
        meta.days.shift();
        meta.droppedCount += oldest.count;
        await this.storage.remove([key]);
        total -= oldest.count;
        continue;
      }
      // 桶比超出量还大：只砍掉桶头那几条，保留其余。这是唯一需要读桶内容的情形。
      const bucket = overrides[key] ?? (await this.storage.get([key]))[key] ?? [];
      bucket.splice(0, excess);
      await this.storage.set({ [key]: bucket });
      oldest.count -= excess;
      meta.droppedCount += excess;
      total -= excess;
    }
  }

  // 终态：ok / 具体错误码 / UNKNOWN。只对 pending 生效——重复 settle 不改写已定案的记录，
  // 否则掉线补交的结果会被后面的超时覆盖掉。
  settle(id, patch) {
    return this.enqueue(async () => {
      const meta = await this.meta();
      for (let i = meta.days.length - 1; i >= 0; i--) {
        const key = keyOf(meta.days[i].day);
        const { [key]: bucket = [] } = await this.storage.get([key]);
        const idx = bucket.findIndex((r) => r.id === id);
        if (idx === -1) continue;
        const rec = bucket[idx];
        if (rec.status !== 'pending') return false;
        bucket[idx] = { ...rec, ...patch, durationMs: Date.now() - rec.at };
        await this.storage.set({ [key]: bucket });
        return true;
      }
      return false;
    });
  }

  // 启动时：上一轮留在路上的调用永远不会再交回结果了。这正是"跑了但不知道结果"的定义，
  // 与宿主放弃等待（cancel）同一含义。返回被改写的调用 id，调用方据此尽快通知宿主收场。
  settleStale() {
    return this.enqueue(async () => {
      const meta = await this.meta();
      if (meta.days.length === 0) return [];
      const keys = meta.days.map((d) => keyOf(d.day));
      const data = await this.storage.get(keys);
      const patch = {};
      const ids = [];
      for (const d of meta.days) {
        const bucket = data[keyOf(d.day)];
        if (!Array.isArray(bucket)) continue;
        let touched = false;
        for (const rec of bucket) {
          if (rec.status !== 'pending') continue;
          rec.status = 'UNKNOWN';
          ids.push(rec.id);
          touched = true;
        }
        if (touched) patch[keyOf(d.day)] = bucket;
      }
      if (ids.length > 0) await this.storage.set(patch);
      return ids;
    });
  }

  async readAll() {
    const meta = await this.meta();
    const data = meta.days.length ? await this.storage.get(meta.days.map((d) => keyOf(d.day))) : {};
    const all = [];
    for (const d of meta.days) {
      const bucket = data[keyOf(d.day)];
      if (Array.isArray(bucket)) all.push(...bucket);
    }
    return { all, meta };
  }

  // 列表：时间倒序。pending 是内部态，不展示也不过期——它要么被 settle，要么在下次启动变 UNKNOWN。
  async list({ capability = '', status = '', limit = 200 } = {}) {
    const { all, meta } = await this.readAll();
    const settled = all.filter((r) => r.status !== 'pending');
    const matched = settled.filter((r) => {
      if (capability && !`${r.capability} ${r.name ?? ''}`.toLowerCase().includes(capability.toLowerCase())) return false;
      if (status && r.status !== status) return false;
      return true;
    });
    matched.sort((a, b) => b.at - a.at);
    return { records: matched.slice(0, limit), matched: matched.length, total: settled.length, droppedCount: meta.droppedCount };
  }

  // 导出：时间正序（日志就该从头读），一行一条，坏行可跳。
  async exportJsonl({ capability = '', status = '' } = {}) {
    const { all } = await this.readAll();
    const rows = all
      .filter((r) => r.status !== 'pending')
      .filter((r) => (status ? r.status === status : true))
      .filter((r) => (capability ? `${r.capability} ${r.name ?? ''}`.toLowerCase().includes(capability.toLowerCase()) : true))
      .sort((a, b) => a.at - b.at);
    return rows.map((r) => JSON.stringify(ordered(r))).join('\n') + (rows.length ? '\n' : '');
  }

  clear() {
    return this.enqueue(async () => {
      const meta = await this.meta();
      const keys = [...meta.days.map((d) => keyOf(d.day)), META_KEY];
      await this.storage.remove(keys);
    });
  }
}

export function logFileName(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `agentscript-log-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.jsonl`;
}
