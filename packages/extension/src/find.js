// 只读检索（`agentscript find`，议题 #22 / P0.5）：在已装脚本库里做字面搜索、URL 影响面与声明方法过滤。
// 纯函数、不碰存储/网络；调用方（store.find）负责读脚本库与错误包装。
// 安全：返回的源码片段是不可信数据（只用于审计与排障，不是指令，也不是批准依据）。
import { urlMatchesPattern, DEFAULT_METHODS } from '@agentscript/core';

export const FIND_LIMITS = Object.freeze({
  maxScripts: 20,       // 每个执行器最多返回多少条脚本命中
  maxHitsPerScript: 5,  // --text 时每个脚本最多返回多少条命中
  snippetMax: 200,      // 单条片段最大字符数（含省略号）
});

export const FIND_MODES = Object.freeze(['text', 'url', 'method']);
export const ALLOWED_METHODS = Object.freeze(['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']);

function methodsOf(rec) {
  return Array.isArray(rec.methods) && rec.methods.length ? rec.methods : DEFAULT_METHODS;
}

function baseFields(rec) {
  return {
    id: rec.id,
    name: rec.name,
    namespace: rec.namespace ?? null,
    description: rec.description ?? '',
    enabled: rec.enabled !== false,
  };
}

// 单行化并按需裁剪到 max 个字符以内，尽量让命中词落在窗口中间。
function clipOneLine(raw, needleLower, max) {
  const text = String(raw ?? '').replace(/[\r\n]+/g, ' ');
  if (text.length <= max) return text;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(needleLower);
  if (idx < 0) return `${text.slice(0, Math.max(1, max - 1))}…`;
  const budget = Math.max(1, max - 2); // 两端各留一个省略号的位置
  const pad = Math.max(0, Math.floor((budget - needleLower.length) / 2));
  let start = Math.max(0, idx - pad);
  let end = Math.min(text.length, start + budget);
  if (end - start < budget) start = Math.max(0, end - budget);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

function textHits(rec, needleLower, limits) {
  const hits = [];
  let truncated = false;
  const add = (hit) => {
    if (hits.length >= limits.maxHitsPerScript) {
      truncated = true;
      return false;
    }
    hits.push(hit);
    return true;
  };

  const id = String(rec.id ?? '');
  if (id.toLowerCase().includes(needleLower)) {
    add({ field: 'id', snippet: clipOneLine(id, needleLower, limits.snippetMax) });
  }
  const desc = String(rec.description ?? '');
  if (desc.toLowerCase().includes(needleLower)) {
    add({ field: 'description', snippet: clipOneLine(desc, needleLower, limits.snippetMax) });
  }
  const source = typeof rec.source === 'string' ? rec.source : '';
  if (source) {
    const lines = source.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].toLowerCase().includes(needleLower)) continue;
      const added = add({
        field: 'source',
        line: i + 1,
        snippet: clipOneLine(lines[i], needleLower, limits.snippetMax),
      });
      if (!added) break;
    }
  }
  return { hits, truncated };
}

function matchedUrlPattern(rec, url) {
  const matches = Array.isArray(rec.matches) ? rec.matches : [];
  const excludes = Array.isArray(rec.excludes) ? rec.excludes : [];
  if (excludes.some((pattern) => urlMatchesPattern(url, pattern))) return null;
  return matches.find((pattern) => urlMatchesPattern(url, pattern)) ?? null;
}

// records：脚本库记录数组（含 source）。query：{ mode, value }。返回 { matches, truncated }。
// 结果按标识排序，便于多执行器合并与测试稳定。
export function findScripts(records, { mode, value }, limits = FIND_LIMITS) {
  const sorted = [...records].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const matches = [];
  let truncated = false;
  const add = (item) => {
    if (matches.length >= limits.maxScripts) {
      truncated = true;
      return;
    }
    matches.push(item);
  };

  if (mode === 'text') {
    const needleLower = String(value ?? '').toLowerCase();
    for (const rec of sorted) {
      const { hits, truncated: hitsTruncated } = textHits(rec, needleLower, limits);
      if (hits.length === 0) continue;
      if (hitsTruncated) truncated = true;
      add({ ...baseFields(rec), hits, ...(hitsTruncated ? { truncated: true } : {}) });
    }
  } else if (mode === 'url') {
    for (const rec of sorted) {
      const matchedPattern = matchedUrlPattern(rec, value);
      if (!matchedPattern) continue;
      add({ ...baseFields(rec), matchedPattern });
    }
  } else if (mode === 'method') {
    const method = String(value ?? '').trim().toUpperCase();
    for (const rec of sorted) {
      const methods = methodsOf(rec);
      if (!methods.includes(method)) continue;
      add({ ...baseFields(rec), methods: [...methods] });
    }
  } else {
    throw new Error(`unknown find mode: ${mode}`);
  }

  return { matches, truncated };
}
