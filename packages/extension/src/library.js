// 脚本库的纯展示逻辑（分组、排序、过滤、副标题）。与 DOM 无关，便于单测。
// 规则见 .scratch/agentscript/issues/09-script-library-ui.md：
// 组按命名空间字母序、未分组置底；组内按名称字母序；搜索覆盖 name / namespace / description。

export const UNGROUPED = '未分组';

export function filterScripts(scripts, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return scripts;
  return scripts.filter((s) =>
    [s.name, s.namespace ?? '', s.description ?? ''].some((v) => String(v).toLowerCase().includes(q)));
}

// 返回 [{ key, label, items }]。key 为空串表示没有命名空间（渲染成「未分组」）。
export function groupScripts(scripts, query = '') {
  const groups = new Map();
  for (const s of filterScripts(scripts, query)) {
    const key = s.namespace ?? '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const keys = [...groups.keys()].sort((a, b) => {
    if (a === b) return 0;
    if (a === '') return 1; // 未分组永远置底
    if (b === '') return -1;
    return a.localeCompare(b);
  });
  return keys.map((key) => ({
    key,
    label: key === '' ? UNGROUPED : key,
    items: groups.get(key).sort((a, b) => a.name.localeCompare(b.name)),
  }));
}

// 副标题：`v1.2.0 · 描述`；两者都没有就返回空串（不渲染空行）。
export function formatSubtitle(script) {
  const version = script.version ? `v${script.version}` : '';
  const desc = script.description ?? '';
  return [version, desc].filter(Boolean).join(' · ');
}
