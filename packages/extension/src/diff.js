// 差异计算（票 11）：元数据逐项对比 + 行级 unified diff。
// 纯函数，不碰 DOM，便于单测；渲染在 options.js。
// 不引入第三方 diff 库：脚本是几百行的量级，LCS 足够，且不必担心 CSP 与体积。
import { DEFAULT_METHODS } from '@agentscript/core';

export const CONTEXT_LINES = 3;
const MAX_LCS_LINES = 1200; // 超过就退化为"整块替换"，避免 O(n·m) 表把扩展卡住

export function splitLines(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').split('\n');
}

// 返回 [{ type: 'same'|'add'|'del', text, oldNo, newNo }]
export function diffLines(oldText, newText) {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (a.length > MAX_LCS_LINES || b.length > MAX_LCS_LINES) {
    return [
      ...a.map((text, i) => ({ type: 'del', text, oldNo: i + 1, newNo: null })),
      ...b.map((text, i) => ({ type: 'add', text, oldNo: null, newNo: i + 1 })),
    ];
  }
  const n = a.length;
  const m = b.length;
  // dp[i][j] = a[i..] 与 b[j..] 的 LCS 长度
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i], oldNo: i + 1, newNo: j + 1 });
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'del', text: a[i], oldNo: i + 1, newNo: null });
      i++;
    } else {
      out.push({ type: 'add', text: b[j], oldNo: null, newNo: j + 1 });
      j++;
    }
  }
  while (i < n) out.push({ type: 'del', text: a[i], oldNo: ++i, newNo: null });
  while (j < m) out.push({ type: 'add', text: b[j], oldNo: null, newNo: ++j });
  return out;
}

// 按"变化点前后各带 CONTEXT_LINES 行"切段：change 段原样展示，fold 段默认折叠。
// 没有变化时返回空数组——调用方据此决定不渲染 diff 区域。
export function toHunks(lines, context = CONTEXT_LINES) {
  if (!lines.some((l) => l.type !== 'same')) return [];
  const keep = new Array(lines.length).fill(false);
  lines.forEach((l, idx) => {
    if (l.type === 'same') return;
    for (let k = Math.max(0, idx - context); k <= Math.min(lines.length - 1, idx + context); k++) keep[k] = true;
  });
  const hunks = [];
  let i = 0;
  while (i < lines.length) {
    const isKeep = keep[i];
    let j = i;
    while (j < lines.length && keep[j] === isKeep) j++;
    hunks.push({ type: isKeep ? 'change' : 'fold', lines: lines.slice(i, j) });
    i = j;
  }
  return hunks;
}

// 权限面变化要单独标出来：站点范围扩大、排除缩小、放开可能写入的方法；
// 标识变化（改名/换命名空间）与更新地址变化同样会改变用户对脚本的判断。
const IMPORTANT_FIELDS = new Set(['@namespace', '@name', '@updateURL', '@match', '@exclude', '@methods']);

const META_FIELDS = [
  ['@namespace', (s) => s.namespace ?? ''],
  ['@name', (s) => s.name ?? ''],
  ['@version', (s) => s.version || ''],
  ['@updateURL', (s) => s.updateUrl ?? ''],
  ['@match', (s) => (s.matches ?? []).join('\n')],
  ['@exclude', (s) => (s.excludes ?? []).join('\n')],
  ['@methods', (s) => (s.methods ?? DEFAULT_METHODS).join(', ')],
  ['@entry', (s) => s.entry ?? ''],
  ['@timeout', (s) => String(s.timeoutSeconds ?? 30)],
  ['@visible', (s) => String(s.visible === true)],
  ['参数契约', (s) => JSON.stringify(s.contract?.params ?? {})],
];

// 只列变化的项。权限面（@match / @exclude / @methods）的每一项变化都单独标出：
// 匹配范围或可写方法扩大意味着脚本能碰更多东西。
export function metaDiff(oldScript, newScript) {
  return META_FIELDS
    .map(([label, read]) => ({ label, from: read(oldScript), to: read(newScript) }))
    .filter((d) => d.from !== d.to)
    .map((d) => ({ ...d, important: IMPORTANT_FIELDS.has(d.label) }));
}

// 版本号没变而源码变了：不替作者递增版本（那是他的语义），只在卡片上提示一句。
export function versionUnchanged(oldScript, newScript) {
  return (oldScript.version || '') === (newScript.version || '') && oldScript.source !== newScript.source;
}
