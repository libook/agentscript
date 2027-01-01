// 脚本更新检查（ADR-0033）：只在用户手动触发时由执行器直接抓取 @updateURL，
// 按源码内容字节判断是否有变化；抓回的代码未经批准不会入库或执行。
import { parseScript, normalizeUpdateUrl } from '@agentscript/core';
import { parseAndCheck } from './script-check.js';

export const UPDATE_TIMEOUT_MS = 15_000;
export const UPDATE_MAX_BYTES = 1024 * 1024;

// 有效更新地址：新记录直接读字段；旧记录没有该字段时从源码惰性解析（不写存储）。
export function updateUrlOf(record) {
  if (!record) return null;
  if (typeof record.updateUrl === 'string') return normalizeUpdateUrl(record.updateUrl);
  if (record.updateUrl === null) return null;
  try {
    return normalizeUpdateUrl(parseScript(String(record.source ?? '')).updateUrl);
  } catch {
    return null;
  }
}

async function readCappedText(response, maxBytes) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return { tooLarge: true };
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* 取消流失败不影响错误结果 */ }
        return { tooLarge: true };
      }
      chunks.push(chunk);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { text: new TextDecoder('utf-8').decode(merged) };
  }
  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength > maxBytes) return { tooLarge: true };
  return { text: new TextDecoder('utf-8').decode(buffer) };
}

// 抓取单个更新地址。返回 { ok:true, source } 或 { ok:false, reason, ... }。
// 失败原因：invalid-url / http-error / network-error / timeout / too-large。
export async function fetchUpdateSource(
  url,
  { fetchImpl = globalThis.fetch, timeoutMs = UPDATE_TIMEOUT_MS, maxBytes = UPDATE_MAX_BYTES } = {},
) {
  const normalized = normalizeUpdateUrl(url);
  if (!normalized) return { ok: false, reason: 'invalid-url' };
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'network-error', detail: 'fetch unavailable' };

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    let response;
    try {
      response = await fetchImpl(normalized, {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        redirect: 'follow',
        signal: controller.signal,
      });
    } catch (e) {
      return timedOut
        ? { ok: false, reason: 'timeout' }
        : { ok: false, reason: 'network-error', detail: String(e?.message ?? e) };
    }
    if (!response || !response.ok) {
      try { response?.body?.cancel?.(); } catch { /* 忽略 */ }
      return { ok: false, reason: 'http-error', status: response?.status ?? 0 };
    }
    let read;
    try {
      read = await readCappedText(response, maxBytes);
    } catch (e) {
      return timedOut
        ? { ok: false, reason: 'timeout' }
        : { ok: false, reason: 'network-error', detail: String(e?.message ?? e) };
    }
    if (read.tooLarge) return { ok: false, reason: 'too-large', maxBytes };
    return { ok: true, source: read.text, url: normalized };
  } finally {
    clearTimeout(timer);
  }
}

// 对比已装脚本与拉回的源码：
// - invalid-source：拉回内容不是合法脚本（解析/语法/入口形态失败，带稳定错误码与详情）
// - identity-changed：能力标识变了（不是同一脚本的更新）
// - up-to-date：源码逐字节相同
// - update-available：同标识、源码不同（版本号只展示，不参与是否更新的判断）
export function compareUpdate(installed, source) {
  let cap;
  try {
    cap = parseAndCheck(source);
  } catch (e) {
    if (e && typeof e.code === 'string') {
      return { kind: 'invalid-source', code: e.code, message: String(e.message ?? ''), line: e.line ?? null };
    }
    throw e;
  }
  const info = {
    id: cap.id,
    name: cap.name,
    namespace: cap.namespace ?? null,
    version: cap.version ?? '',
    installedVersion: installed?.version ?? '',
    updateUrl: cap.updateUrl ?? null,
  };
  if (cap.id !== (installed?.id ?? '')) {
    return { kind: 'identity-changed', ...info, fromId: installed?.id ?? '', toId: cap.id };
  }
  if (source === installed.source) return { kind: 'up-to-date', ...info };
  return {
    kind: 'update-available',
    ...info,
    versionUnchanged: (cap.version ?? '') === (installed?.version ?? ''),
  };
}

// 完整检查一步：解析更新地址 → 抓取 → 比较。结果里附带待批准源码（仅内存持有）。
export async function checkUpdate(installed, opts = {}) {
  const url = updateUrlOf(installed);
  if (!url) return { kind: 'no-update-url' };
  const fetched = await fetchUpdateSource(url, opts);
  if (!fetched.ok) return { kind: 'fetch-failed', url, ...fetched };
  const compared = compareUpdate(installed, fetched.source);
  if (compared.kind === 'update-available' || compared.kind === 'identity-changed') {
    return { ...compared, source: fetched.source, updateUrl: url };
  }
  return { ...compared, updateUrl: url };
}
