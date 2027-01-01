// 脚本仓库：安装（人工批准后才入库）、删除、启停。
// 权威副本只存执行器（ADR-0001）。storage 为 chrome.storage.local 抽象。
// 键是能力标识 `namespace/name`（ADR-0007）：同名不同命名空间是两个独立脚本。
//
// 1.0.0 之前不做旧数据迁移：老版本以 name 为键、没有 id 记录，读到就整块清空，
// 由用户重新安装。宁可让人重装一遍，也不背一段只服务于开发期的迁移代码。
import { scriptWarnings } from '@agentscript/core';
import { parseAndCheck } from './script-check.js';
import { findScripts, FIND_MODES } from './find.js';

const KEY = 'scripts';
const LEGACY_RESET_KEY = 'legacyResetAt';
// 最小回滚（议题 #22 / P0.6）：每个脚本只保留最近 1 个被覆盖前的源码，存扩展本地。
// 不上传宿主、不进能力摘要/日志/调用记录，也不随配置包导出（不导入导出）。
const HISTORY_KEY = 'scriptHistory';
// 所有脚本旧版本源码的总字节上限：超限时按 replacedAt 从旧到新淘汰；单条本身就超限时
// 不保留该条（失败降级，安装/保存照常成功）。
export const HISTORY_LIMIT_BYTES = 2 * 1024 * 1024;
// 脚本库写入锁（Web Locks API）：多个选项页标签同时批准/删除/启停时串行化读-改-写，
// 避免各自基于同一份旧快照写回、后写覆盖先写（连续批准多个脚本只保住一个）。
export const STORE_LOCK_NAME = 'agentscript-script-store';

function defaultLocks() {
  try { return globalThis.navigator?.locks ?? null; } catch { return null; }
}

function byteLen(text) {
  return new TextEncoder().encode(String(text ?? '')).length;
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class ScriptStore {
  constructor(storage, { historyLimitBytes = HISTORY_LIMIT_BYTES, locks = defaultLocks() } = {}) {
    this.storage = storage;
    this.historyLimitBytes = historyLimitBytes;
    // 测试可注入；浏览器里默认用 navigator.locks 跨标签页互斥
    this.locks = locks;
  }

  async _exclusive(fn) {
    if (this.locks && typeof this.locks.request === 'function') {
      return this.locks.request(STORE_LOCK_NAME, fn);
    }
    return fn(); // 老环境不支持 Web Locks 时退回原行为
  }

  async list() {
    const { [KEY]: scripts = {} } = await this.storage.get([KEY]);
    const legacy = Object.values(scripts).filter((s) => !s.id);
    if (legacy.length > 0) {
      // 老记录没有 id（键还是 name）：整块丢弃，并留下痕迹好让选项页说明原因
      await this.storage.set({ [KEY]: {}, [LEGACY_RESET_KEY]: new Date().toISOString() });
      try { await this.storage.remove([HISTORY_KEY]); } catch { /* 清理旧快照失败不影响数据重置 */ }
      return [];
    }
    return Object.values(scripts);
  }

  // 旧版本快照存储是尽力而为的旁路：读写失败都只影响回滚能力，不阻断安装/保存/删除
  async _readHistory() {
    try {
      const { [HISTORY_KEY]: history } = await this.storage.get([HISTORY_KEY]);
      return history && typeof history === 'object' ? history : {};
    } catch {
      return {};
    }
  }

  async _writeHistory(history) {
    try {
      if (Object.keys(history).length === 0) await this.storage.remove([HISTORY_KEY]);
      else await this.storage.set({ [HISTORY_KEY]: history });
      return true;
    } catch {
      return false;
    }
  }

  // 覆盖前保留上一份源码；超过总配额时从最旧的其他脚本开始淘汰
  async _rememberPrevious(id, previous) {
    if (typeof previous?.source !== 'string') return;
    const history = await this._readHistory();
    const entry = {
      source: previous.source,
      version: previous.version ?? '',
      installedAt: previous.installedAt ?? '',
      replacedAt: new Date().toISOString(),
    };
    let kept = byteLen(entry.source) <= this.historyLimitBytes;
    if (kept) history[id] = entry;
    else delete history[id];
    if (kept) {
      let total = 0;
      for (const item of Object.values(history)) total += byteLen(item?.source);
      const others = Object.keys(history)
        .filter((key) => key !== id)
        .sort((a, b) => String(history[a]?.replacedAt ?? '').localeCompare(String(history[b]?.replacedAt ?? '')));
      while (total > this.historyLimitBytes && others.length) {
        const victim = others.shift();
        total -= byteLen(history[victim]?.source);
        delete history[victim];
      }
    }
    await this._writeHistory(history);
  }

  async get(id) {
    return (await this.list()).find((s) => s.id === id) ?? null;
  }

  // 解析并生成批准卡片数据；不入库。语法/入口形态错误在这里拦住（带错不能批准）。
  prepare(source) {
    const cap = parseAndCheck(source);
    return {
      id: cap.id,
      namespace: cap.namespace,
      name: cap.name,
      description: cap.description,
      version: cap.version,
      updateUrl: cap.updateUrl ?? null,
      matches: cap.matches,
      excludes: cap.excludes,
      methods: cap.methods,
      entry: cap.entry,
      timeoutSeconds: cap.timeoutSeconds,
      visible: cap.visible,
      contract: cap.contract,
      source,
      warnings: scriptWarnings(source, cap),
    };
  }

  // 用户批准后调用。同标识已存在 → 视为覆盖，仍须走批准（调用方保证已批准）。
  // 默认保留原有启用状态（换代码不等于重置用户的选择）；导入配置包时由调用方
  // 显式传入包内的状态覆盖（票 13：导出带状态、导入覆盖状态）。
  // removeId：改名更新时用户勾选删除旧脚本——一次写入里删旧标识（含其旧版本快照）
  // 并安装新标识；新脚本继承旧脚本的启用状态（ADR-0033）。
  async install(prepared, { enabled, removeId } = {}) {
    return this._exclusive(async () => {
      const { [KEY]: scripts = {} } = await this.storage.get([KEY]);
      const replacing = prepared.id in scripts;
      const previous = scripts[prepared.id];
      const legacy = removeId && removeId !== prepared.id ? scripts[removeId] : undefined;
      // 警告是给批准卡片/编辑器看的提示，不写进脚本库记录（避免陈旧提示随版本残留）
      const { warnings: _warnings, ...record } = prepared;
      scripts[prepared.id] = {
        ...record,
        enabled: enabled ?? scripts[prepared.id]?.enabled ?? legacy?.enabled ?? true,
        installedAt: new Date().toISOString(),
      };
      if (legacy) delete scripts[removeId];
      await this.storage.set({ [KEY]: scripts });
      if (legacy) {
        const history = await this._readHistory();
        if (removeId in history) {
          delete history[removeId];
          await this._writeHistory(history);
        }
      }
      // 覆盖（批准更新、编辑器保存、改标识时先删旧再建新不在此列）且源码确有变化：
      // 覆盖前快照旧源码（每脚本仅留最近 1 个；同源码重复安装不刷新旧快照）
      if (replacing && previous && previous.source !== record.source) {
        await this._rememberPrevious(record.id, previous);
      }
      return {
        id: prepared.id,
        name: prepared.name,
        replacing,
        ...(legacy ? { removedId: removeId } : {}),
      };
    });
  }

  async remove(id) {
    return this._exclusive(async () => {
      const { [KEY]: scripts = {} } = await this.storage.get([KEY]);
      const existed = id in scripts;
      delete scripts[id];
      await this.storage.set({ [KEY]: scripts });
      // 删除随删除清除旧版本快照（改名走「删旧建新」，旧标识的快照随之丢弃）
      const history = await this._readHistory();
      if (id in history) {
        delete history[id];
        await this._writeHistory(history);
      }
      return existed;
    });
  }

  async setEnabled(id, enabled) {
    return this._exclusive(async () => {
      const { [KEY]: scripts = {} } = await this.storage.get([KEY]);
      if (!(id in scripts)) return false;
      scripts[id].enabled = Boolean(enabled);
      await this.storage.set({ [KEY]: scripts });
      return true;
    });
  }

  // 旧数据被清空的痕迹：选项页读一次就消费掉，避免长期挂着一条过期提示
  async takeLegacyResetNotice() {
    const { [LEGACY_RESET_KEY]: at } = await this.storage.get([LEGACY_RESET_KEY]);
    if (!at) return null;
    await this.storage.remove([LEGACY_RESET_KEY]);
    return at;
  }

  // 只读检索（`agentscript find`）：在当前安装记录里按关键词/URL/声明方法查询（含停用项）。
  // 只读：不写存储、不进调用记录/outbox；返回的源码片段是不可信数据。
  async find({ mode, value } = {}) {
    if (!FIND_MODES.includes(mode)) {
      return { ok: false, error: { code: 'INVALID_PARAMS', message: '检索方式必须是 text / url / method 之一' } };
    }
    if (typeof value !== 'string' || !value.trim()) {
      return { ok: false, error: { code: 'INVALID_PARAMS', message: '检索值不能为空' } };
    }
    const scripts = await this.list();
    const normalized = mode === 'method' ? value.trim().toUpperCase() : mode === 'url' ? value.trim() : value;
    const { matches, truncated } = findScripts(scripts, { mode, value: normalized });
    return { ok: true, matches, truncated };
  }

  // 按标识读取已安装脚本的完整源码与元信息（含停用项）。只读：不写存储、不进调用记录；
  // 仅供宿主的显式只读命令 `agentscript source` 按需返回（源码是不可信数据）。
  // length 是 UTF-8 字节数，sha256 是同一段字节的十六进制摘要，只用于对照版本/差异。
  async readInstalledSource(id) {
    const rec = await this.get(id);
    if (!rec) return null;
    const source = typeof rec.source === 'string' ? rec.source : '';
    const bytes = new TextEncoder().encode(source);
    return {
      id: rec.id,
      version: rec.version ?? '',
      installedAt: rec.installedAt ?? '',
      enabled: rec.enabled !== false,
      length: bytes.length,
      sha256: await sha256Hex(bytes),
      source,
    };
  }

  // 读取某脚本最近一次被覆盖前的旧版本（不存在或脚本已删除返回 null）。只读。
  async getHistory(id) {
    const rec = await this.get(id);
    if (!rec) return null;
    const entry = (await this._readHistory())[id];
    if (!entry || typeof entry.source !== 'string') return null;
    return {
      id,
      source: entry.source,
      version: entry.version ?? '',
      installedAt: entry.installedAt ?? '',
      replacedAt: entry.replacedAt ?? '',
    };
  }

  // 脚本库列表用的旧版本索引：只给出仍存在的脚本的快照，顺带清掉孤儿条目
  async historyMap() {
    const scripts = await this.list();
    const history = await this._readHistory();
    const live = new Set(scripts.map((s) => s.id));
    const map = {};
    let pruned = false;
    for (const [id, entry] of Object.entries(history)) {
      if (!live.has(id) || !entry || typeof entry.source !== 'string') {
        delete history[id];
        pruned = true;
        continue;
      }
      map[id] = entry;
    }
    if (pruned) await this._writeHistory(history);
    return map;
  }

  // hello 用的能力摘要（不含脚本体——能力摘要默认不含源码，源码仅在显式只读命令下按需返回）。
  // 停用的脚本不进清单：Agent 看到的清单就是"现在能调什么"。
  // includeDisabled 只给"找一个调不到的能力"这种排障路径用：宿主平时拿到的是启用清单，
  // 调用失败时再问一次全量，才能把"没有这个能力"和"你把它停用了"分开——对 Agent 来说
  // 这两件事的行动建议相反（去装/换个名字 vs 去选项页启用）。
  async capabilitySummaries({ includeDisabled = false } = {}) {
    const scripts = await this.list();
    return scripts
      .filter((s) => includeDisabled || s.enabled !== false)
      .map((s) => {
        const { id, namespace, name, description, matches, entry, timeoutSeconds, visible, contract, version } = s;
        const summary = { id, namespace, name, description, matches, entry, timeoutSeconds, visible, contract, version };
        // 常规清单保持原样：enabled 只在排障查询里出现，免得 list 每条都多一个恒为 true 的字段
        if (includeDisabled) summary.enabled = s.enabled !== false;
        return summary;
      });
  }
}
