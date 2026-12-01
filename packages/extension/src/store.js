// 脚本仓库：安装（人工批准后才入库）、变更重新批准、删除。
// 权威副本只存执行器（ADR-0001）。storage 为 chrome.storage.local 抽象。
import { parseScript } from '@agentscript/core';

const KEY = 'scripts';

export class ScriptStore {
  constructor(storage) { this.storage = storage; }

  async list() {
    const { [KEY]: scripts = {} } = await this.storage.get([KEY]);
    return Object.values(scripts);
  }

  // 解析并生成批准卡片数据；不入库。
  prepare(source) {
    const cap = parseScript(source);
    return {
      name: cap.name,
      description: cap.description,
      version: cap.version,
      matches: cap.matches,
      entry: cap.entry,
      timeoutSeconds: cap.timeoutSeconds,
      visible: cap.visible,
      contract: cap.contract,
      source,
    };
  }

  // 用户批准后调用。同名已存在 → 视为变更，仍须走批准（调用方保证已批准）。
  async install(prepared) {
    const { [KEY]: scripts = {} } = await this.storage.get([KEY]);
    const replacing = prepared.name in scripts;
    scripts[prepared.name] = { ...prepared, installedAt: new Date().toISOString() };
    await this.storage.set({ [KEY]: scripts });
    return { name: prepared.name, replacing };
  }

  async remove(name) {
    const { [KEY]: scripts = {} } = await this.storage.get([KEY]);
    const existed = name in scripts;
    delete scripts[name];
    await this.storage.set({ [KEY]: scripts });
    return existed;
  }

  // hello 用的能力摘要（不含脚本体——代码不出执行器）
  async capabilitySummaries() {
    const scripts = await this.list();
    return scripts.map(({ name, description, matches, entry, timeoutSeconds, visible, contract, version }) =>
      ({ name, description, matches, entry, timeoutSeconds, visible, contract, version }));
  }
}