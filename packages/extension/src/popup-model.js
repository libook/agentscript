// 工具栏弹窗的纯逻辑（ADR-0031）：当前页脚本匹配、初始自动重连状态集合、
// 开发会话折叠区的展开规则。与 DOM/扩展 API 解耦，便于单测。
import { urlMatchesPattern } from '@agentscript/core';

export const POPUP_MATCH_LIMIT = 5;
export const RECONNECT_STATES = Object.freeze(['idle', 'offline_wait', 'host_stopped']);

export function isWebUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

export function shouldAutoReconnect(state) {
  return RECONNECT_STATES.includes(state);
}

export function devSectionView({ session = null, frozenCount = 0, manualOpen = false } = {}) {
  const mustExpand = Boolean(session) || (Number.isFinite(frozenCount) && frozenCount > 0);
  return { mustExpand, expanded: mustExpand || manualOpen === true };
}

function patternMatches(url, patterns) {
  try {
    return patterns.some((p) => urlMatchesPattern(url, p));
  } catch {
    return false;
  }
}

// 当前页匹配的脚本：只对 http(s) 页面适用；按 @match 命中且未被 @excludes 排除；
// 已启用与已禁用分开计数，返回已启用脚本（按名称排序）与已禁用匹配数量。
export function matchPageScripts(scripts, url) {
  if (!isWebUrl(url)) return { applicable: false, enabled: [], disabledCount: 0 };
  const matched = (Array.isArray(scripts) ? scripts : []).filter((s) => {
    if (!s || !Array.isArray(s.matches)) return false;
    if (!patternMatches(url, s.matches)) return false;
    if (Array.isArray(s.excludes) && patternMatches(url, s.excludes)) return false;
    return true;
  });
  const enabled = matched
    .filter((s) => s.enabled !== false)
    .map((s) => ({ id: s.id ?? '', name: String(s.name ?? s.id ?? '') }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    applicable: true,
    enabled,
    disabledCount: matched.filter((s) => s.enabled === false).length,
  };
}
