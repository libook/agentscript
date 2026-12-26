// 解析单个脚本源码为批准列表/配置包条目。单个坏脚本只标记自己，不拖垮整批。
import { scriptWarnings } from '@agentscript/core';
import { parseAndCheck } from './script-check.js';

export function parseScriptEntry(source, meta = {}) {
  try {
    const cap = parseAndCheck(source);
    return {
      ...meta,
      source,
      id: cap.id,
      name: cap.name,
      namespace: cap.namespace,
      version: cap.version,
      description: cap.description,
      matches: cap.matches,
      excludes: cap.excludes,
      methods: cap.methods,
      entry: cap.entry,
      timeoutSeconds: cap.timeoutSeconds,
      visible: cap.visible,
      contract: cap.contract,
      warnings: scriptWarnings(source, cap),
      error: null,
    };
  } catch (e) {
    // code 供界面按码取本地化文案（ADR-0012）；message 保留原文作详情，
    // 只在文案缺映射时兜底——否则英文界面里会冒出一句中文解析器报错。
    return {
      ...meta,
      source,
      id: null,
      error: e.message,
      errorCode: e.code ?? null,
    };
  }
}
