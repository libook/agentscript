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

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class ScriptStore {
  constructor(storage) { this.storage = storage; }

  async list() {
    const { [KEY]: scripts = {} } = await this.storage.get([KEY]);
    const legacy = Object.values(scripts).filter((s) => !s.id);
    if (legacy.length > 0) {
      // 老记录没有 id（键还是 name）：整块丢弃，并留下痕迹好让选项页说明原因
      await this.storage.set({ [KEY]: {}, [LEGACY_RESET_KEY]: new Date().toISOString() });
      return [];
    }
    return Object.values(scripts);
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
  async install(prepared, { enabled } = {}) {
    const { [KEY]: scripts = {} } = await this.storage.get([KEY]);
    const replacing = prepared.id in scripts;
    // 警告是给批准卡片/编辑器看的提示，不写进脚本库记录（避免陈旧提示随版本残留）
    const { warnings: _warnings, ...record } = prepared;
    scripts[prepared.id] = {
      ...record,
      enabled: enabled ?? scripts[prepared.id]?.enabled ?? true,
      installedAt: new Date().toISOString(),
    };
    await this.storage.set({ [KEY]: scripts });
    return { id: prepared.id, name: prepared.name, replacing };
  }

  async remove(id) {
    const { [KEY]: scripts = {} } = await this.storage.get([KEY]);
    const existed = id in scripts;
    delete scripts[id];
    await this.storage.set({ [KEY]: scripts });
    return existed;
  }

  async setEnabled(id, enabled) {
    const { [KEY]: scripts = {} } = await this.storage.get([KEY]);
    if (!(id in scripts)) return false;
    scripts[id].enabled = Boolean(enabled);
    await this.storage.set({ [KEY]: scripts });
    return true;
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
