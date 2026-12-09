// 配置包（票 13）：导出 / 解析。不含宿主端任何信息（配对凭据、端口、状态目录），
// 也不含批准信息——批准不随包传递（ADR-0006），导入方必须在本机重新批准。
import { parseScript } from '@agentscript/core';

export const FORMAT_VERSION = 1;

export function buildPack(scripts, { concurrency } = {}) {
  return {
    formatVersion: FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    settings: concurrency ? { concurrency } : {},
    scripts: (scripts ?? []).map((s) => ({
      source: s.source,
      enabled: s.enabled !== false,
      installedAt: s.installedAt ?? null,
    })),
  };
}

export function packFileName(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `agentscript-config-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.json`;
}

// 逐条解析：一条坏的不影响其他条，坏项带上 error 由界面标红并默认不勾选。
export function parsePack(raw) {
  let data;
  try {
    data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return { ok: false, reason: 'invalid-json' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, reason: 'invalid-json' };
  // 不认识的格式版本直接拒绝：将来的字段语义我们无从判断，硬读会造出半个配置
  if (data.formatVersion !== FORMAT_VERSION)
    return { ok: false, reason: 'unsupported-version', got: data.formatVersion };
  if (!Array.isArray(data.scripts)) return { ok: false, reason: 'invalid-json' };

  const entries = data.scripts.map((item, index) => {
    const source = typeof item?.source === 'string' ? item.source : '';
    const enabled = item?.enabled !== false;
    try {
      const cap = parseScript(source);
      return {
        index, source, enabled,
        id: cap.id, name: cap.name, namespace: cap.namespace,
        version: cap.version, description: cap.description,
        matches: cap.matches, entry: cap.entry,
        timeoutSeconds: cap.timeoutSeconds, visible: cap.visible, contract: cap.contract,
        error: null,
      };
    } catch (e) {
      // code 供界面按码取本地化文案（ADR-0012）；message 保留原文作详情，
      // 只在文案缺映射时兜底——否则英文界面里会冒出一句中文解析器报错。
      return { index, source, enabled, id: null, error: e.message, errorCode: e.code ?? null };
    }
  });
  return { ok: true, entries, settings: data.settings ?? {} };
}
