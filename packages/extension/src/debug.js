// 调试诊断快照存储与错误栈映射（P1.2，议题 #21 / #18）。
// 诊断数据只放扩展内存（storage.session，缺省退化为 Service Worker 内存），
// 单槽保存最近一次 `run --debug` 的观测信封：随机 debugId、TTL 5 分钟；
// 下一次调试调用、扩展重载、浏览器重启、debug clear 或 TTL 到期即失效。
import { SECTIONS } from './envelope.js';

export const DEBUG_TTL_MS = 5 * 60 * 1000;
export const DEBUG_STORAGE_KEY = 'debugSnapshot';
// 单个快照最大保存量（防止页面 HTML 过大撑爆 storage.session 配额）
export const MAX_DEBUG_SNAPSHOT_BYTES = 2 * 1024 * 1024;
// 裁剪栈最多保留的帧数
export const MAX_STACK_FRAMES = 6;
// 页面渲染 HTML 最多保留字符数（在页面内先截一次，扩展侧落快照前再截）
export const MAX_DEBUG_PAGE_HTML_CHARS = 512 * 1024;
export const MAX_DEBUG_CONSOLE_ENTRIES = 100;
export const MAX_DEBUG_SELECTOR_MISSES = 50;

function defaultDebugId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return `dbg-${c.randomUUID()}`;
  return `dbg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function byteLength(text) {
  return new TextEncoder().encode(String(text ?? '')).length;
}

function errorOf(code, message) {
  return { ok: false, error: { code, message } };
}

// 只保留最近一次调试快照的存储。area 为 storage.session 风格对象（{get,set,remove}）；
// 缺省或存储不可用时退回进程内内存。
export class DebugSnapshotStore {
  constructor({ area = null, ttlMs = DEBUG_TTL_MS, now = () => Date.now(), makeId = defaultDebugId, logger = () => {} } = {}) {
    this.area = area;
    this.ttlMs = ttlMs;
    this.now = now;
    this.makeId = makeId;
    this.log = logger;
    this._memory = null;
    this._fallbackOnly = false;
  }

  async _load() {
    if (this.area && !this._fallbackOnly) {
      try {
        const res = await this.area.get([DEBUG_STORAGE_KEY]);
        this._memory = res?.[DEBUG_STORAGE_KEY] ?? null;
        return this._memory;
      } catch (e) {
        this._fallbackOnly = true;
        this.log(`debug snapshot storage read failed: ${e?.message ?? e}`);
      }
    }
    return this._memory;
  }

  async _save(snapshot) {
    this._memory = snapshot;
    if (!this.area || this._fallbackOnly) return;
    try {
      await this.area.set({ [DEBUG_STORAGE_KEY]: snapshot });
    } catch (e) {
      this._fallbackOnly = true;
      this.log(`debug snapshot storage write failed: ${e?.message ?? e}`);
    }
  }

  async _remove() {
    this._memory = null;
    if (!this.area || this._fallbackOnly) return;
    try {
      await this.area.remove([DEBUG_STORAGE_KEY]);
    } catch (e) {
      this._fallbackOnly = true;
      this.log(`debug snapshot storage remove failed: ${e?.message ?? e}`);
    }
  }

  // 写入新快照（替换旧快照），返回给 run --debug 摘要用的标识与过期时间。
  async put({ capability = null, name = null, browser = 'unknown', envelope = null, details = null, ttlMs = this.ttlMs } = {}) {
    const createdAt = this.now();
    const expiresAt = createdAt + (Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : this.ttlMs);
    const debugId = this.makeId();
    let snapshot = {
      debugId,
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      expiresAtMs: expiresAt,
      capability,
      name,
      browser,
      envelope,
      details,
    };
    // 极端超限（例如超大页面 HTML 且脱敏后未收缩）：丢弃页面 HTML 详情并记缺口，保住其它诊断
    if (byteLength(JSON.stringify(snapshot)) > MAX_DEBUG_SNAPSHOT_BYTES && details) {
      const trimmedDetails = { page: [], request: [], runtime: details.runtime ?? [] };
      const trimmedEnvelope = envelope
        ? {
            ...envelope,
            meta: {
              ...envelope.meta,
              gaps: [...(envelope.meta?.gaps ?? []), 'page:snapshot-limit'],
            },
            catalog: { ...(envelope.catalog ?? {}), page: [] },
          }
        : envelope;
      snapshot = { ...snapshot, envelope: trimmedEnvelope, details: trimmedDetails };
    }
    await this._save(snapshot);
    return { debugId, createdAt: snapshot.createdAt, expiresAt: snapshot.expiresAt, expiresAtMs: expiresAt };
  }

  // 按 id 选读：section 限定类别，ids 限定条目；找不到返回明确的 NOT_FOUND，过期返回 EXPIRED。
  async show(debugId, { section = null, ids = [] } = {}) {
    const id = typeof debugId === 'string' ? debugId.trim() : '';
    if (!id) return errorOf('INVALID_PARAMS', '缺少 debugId');
    if (section != null && !SECTIONS.includes(section)) {
      return errorOf('INVALID_PARAMS', 'section 只能是 page / request / runtime 之一');
    }
    const cleanIds = Array.isArray(ids) ? ids.map((x) => String(x).trim()).filter(Boolean) : [];
    const snap = await this._load();
    if (!snap || snap.debugId !== id) {
      return errorOf(
        'DEBUG_SNAPSHOT_NOT_FOUND',
        `没有找到调试快照 ${id}：可能已被新的调试调用替换、已清除，或扩展已重载`,
      );
    }
    if (this.now() > snap.expiresAtMs) {
      await this._remove();
      return errorOf('DEBUG_SNAPSHOT_EXPIRED', '调试快照已过期（保留 5 分钟），请用 --debug 重新执行调用');
    }
    const stored = snap.details ?? {};
    const scope = section ? [section] : SECTIONS;
    const picked = { page: [], request: [], runtime: [] };
    const missing = [];
    if (cleanIds.length) {
      for (const entryId of cleanIds) {
        let found = false;
        for (const s of scope) {
          const hit = (stored[s] ?? []).find((entry) => entry.id === entryId);
          if (hit) {
            picked[s].push(hit);
            found = true;
            break;
          }
        }
        if (!found) missing.push(entryId);
      }
    } else {
      for (const s of scope) for (const entry of stored[s] ?? []) picked[s].push(entry);
    }
    return {
      ok: true,
      result: {
        debugId: snap.debugId,
        capability: snap.capability,
        name: snap.name,
        browser: snap.browser,
        createdAt: snap.createdAt,
        expiresAt: snap.expiresAt,
        meta: snap.envelope?.meta ?? null,
        catalog: snap.envelope?.catalog ?? { page: [], request: [], runtime: [] },
        details: picked,
        missing,
      },
    };
  }

  // 清除快照：不带 id 清掉当前快照；带 id 只在匹配时清除；幂等。
  async clear(debugId = null) {
    const snap = await this._load();
    if (!snap) return { ok: true, result: { cleared: false } };
    const id = debugId == null ? null : String(debugId).trim();
    if (id && snap.debugId !== id) return { ok: true, result: { cleared: false } };
    await this._remove();
    return { ok: true, result: { cleared: true } };
  }

  // 通道 query_debug 的统一入口
  async handleQuery(msg = {}) {
    try {
      if (msg.action === 'show') {
        return await this.show(msg.debugId, {
          section: msg.section ?? null,
          ids: Array.isArray(msg.ids) ? msg.ids : [],
        });
      }
      if (msg.action === 'clear') {
        return await this.clear(msg.debugId ?? null);
      }
      return errorOf('INVALID_PARAMS', '调试查询 action 必须是 show 或 clear');
    } catch (e) {
      return errorOf('SYSTEM', e?.message ?? String(e));
    }
  }
}

// 只映射注入代码自身的栈帧：页面原有脚本的帧即使行号落在同一区间也不能改。
function isInjectedTarget(target) {
  const t = String(target ?? '').trim();
  if (!t || /^(?:async\s+)?(?:<anonymous>|anonymous|eval)$/i.test(t)) return true;
  return /userscript|agentscript|eval\s+at/i.test(t) || /(?:^|\s)<anonymous>$/i.test(t);
}

// 把注入代码里的栈帧映射回 .agent.js 行号并裁剪帧数。
// 注入代码从字面量第 1 行开始编号；脚本体从 wrapper 的 bodyLine 行起、正文第 bodySourceLine 行起。
export function mapStackTrace(stack, { bodyLine = null, bodySourceLine = null, bodyLineCount = 0, maxFrames = MAX_STACK_FRAMES } = {}) {
  const raw = String(stack ?? '');
  if (!raw.trim()) return { stack: '', line: null, frames: [] };
  const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith('at '));
  const mappedFrames = [];
  let mappedLine = null;
  const canMap = Number.isFinite(bodyLine) && Number.isFinite(bodySourceLine);
  for (const frame of lines) {
    const m = /^(\s*at\s+(?:.*?\s+\()?)(.+?):(\d+):(\d+)(\)?)$/.exec(frame);
    if (!m) {
      mappedFrames.push({ text: frame, mapped: false });
      continue;
    }
    const [, prefix, target, lineStr, col, close] = m;
    const lineNo = Number(lineStr);
    const inBody = canMap && isInjectedTarget(target)
      && lineNo >= bodyLine && lineNo < bodyLine + Math.max(1, bodyLineCount);
    if (!inBody) {
      mappedFrames.push({ text: frame, mapped: false });
      continue;
    }
    const mapped = bodySourceLine + (lineNo - bodyLine);
    if (mappedLine == null) mappedLine = mapped;
    mappedFrames.push({ text: `${prefix}.agent.js:${mapped}:${col}${close}`, mapped: true });
  }
  const kept = mappedFrames.slice(0, Math.max(1, maxFrames));
  const stackLines = kept.map((f) => f.text);
  if (mappedFrames.length > kept.length) stackLines.push(`… (+${mappedFrames.length - kept.length} frames)`);
  return { stack: stackLines.join('\n'), line: mappedLine, frames: stackLines };
}
