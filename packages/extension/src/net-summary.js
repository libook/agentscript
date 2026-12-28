// 脚本执行世界网络摘要（P1.3，议题 #21 / #18）：把页面内只读采集到的 fetch/XHR/WS/ES
// 原始请求记录转为 #18 约定的请求条目（catalog 字段 + 脱敏详情）。
// 脱敏统一复用 Redactor（与页面 HTML / console / 错误共用同一会话），原始值不出扩展。
import { redactText, redactUrl, redactHeaders, Redactor } from './redact.js';
import { describeRequestBody, describeResponseBody, MAX_BODY_BYTES } from './shape.js';

export const MAX_DEBUG_REQUESTS = 50;
export const SHAPE_SOURCE = 'script-world';
export const PAGE_SHAPE_SOURCE = 'page-world';
export const NETWORK_SHAPE_SOURCE = 'network';
export const MIXED_SHAPE_SOURCE = 'mixed';
export const API_TYPES = Object.freeze(['fetch', 'xhr', 'websocket', 'eventsource', 'other']);

function normalizeContentType(ct) {
  return String(ct ?? '').split(';')[0].trim().toLowerCase();
}

function byteLength(text) {
  return new TextEncoder().encode(String(text ?? '')).length;
}

function summaryOf(contentType, bytes) {
  return `${contentType || 'unknown'} · ${bytes} bytes`;
}

function kindFromContentType(ct) {
  const n = normalizeContentType(ct);
  if (!n) return 'binary';
  if (n.startsWith('text/html')) return 'html';
  if (n.startsWith('text/') || n.includes('xml')) return 'text';
  return 'binary';
}

// 路径动态段启发式：纯数字、UUID、长十六进制、含数字且较长的混合串（如 SO2026-001）
function isDynamicSegment(seg) {
  if (!seg) return false;
  let decoded = seg;
  try { decoded = decodeURIComponent(seg); } catch { /* 保持原样 */ }
  if (/^\d+$/.test(decoded)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(decoded)) return true;
  if (/^[0-9a-f]{8,}$/i.test(decoded) && /\d/.test(decoded)) return true;
  if (/^[A-Za-z0-9._~-]*\d[A-Za-z0-9._~-]{5,}$/.test(decoded)) return true;
  return false;
}

// URL 模板：scheme://host + 路径（动态段替换为 {id}），不带 query/hash，用于归组与比较
export function deriveUrlTemplate(rawUrl) {
  try {
    const u = new URL(String(rawUrl));
    const segs = u.pathname.split('/').map((seg) => (isDynamicSegment(seg) ? '{id}' : seg));
    return `${u.protocol}//${u.host}${segs.join('/')}`;
  } catch {
    return null;
  }
}

// 页面采集到的请求体描述 → 形状（与 describeRequestBody 同一口径）
export function describeCapturedRequestBody(desc, {
  contentType = '',
  redactor = new Redactor(),
  maxBytes = MAX_BODY_BYTES,
} = {}) {
  if (!desc || typeof desc !== 'object') return null;
  const ctRaw = String(contentType || desc.contentType || '').trim();
  const ct = normalizeContentType(ctRaw);
  switch (desc.kind) {
    case 'text':
      return describeRequestBody(String(desc.text ?? ''), { contentType: ctRaw, redactor, maxBytes });
    case 'form-data': {
      const entries = Array.isArray(desc.entries) ? desc.entries : [];
      const proxy = {
        entries: () => entries.map((item) => {
          const name = Array.isArray(item) ? item[0] : item?.name;
          const value = Array.isArray(item) ? item[1] : item?.value;
          if (value && typeof value === 'object' && value.__file) {
            // 只带占位 arrayBuffer 以满足 file-like 判定；大小/类型来自页面，内容与文件名不采集
            return [String(name), {
              size: Number(value.size) || 0,
              type: value.type ? String(value.type) : '',
              async arrayBuffer() { return new ArrayBuffer(0); },
            }];
          }
          return [String(name), value];
        }),
      };
      return describeRequestBody(proxy, { contentType: ctRaw || 'multipart/form-data', redactor, maxBytes });
    }
    case 'binary': {
      const bytes = Number(desc.bytes) || 0;
      const ctOut = ct || normalizeContentType(desc.contentType) || 'application/octet-stream';
      return { contentType: ctOut, kind: 'binary', bytes, summary: summaryOf(ctOut, bytes) };
    }
    case 'too-large': {
      const bytes = Number(desc.bytes) || 0;
      return { contentType: ct || null, kind: 'too-large', bytes, summary: summaryOf(ct, bytes), truncated: true };
    }
    default:
      return null;
  }
}

// 页面采集到的响应体描述 → 形状（与 describeResponseBody 同一口径，不展开 HTML/文本正文）
export function describeCapturedResponseBody(desc, {
  status = null,
  redactor = new Redactor(),
  maxBytes = MAX_BODY_BYTES,
} = {}) {
  if (!desc || typeof desc !== 'object') return null;
  const ctRaw = String(desc.contentType || '').trim();
  const ct = normalizeContentType(ctRaw);
  const withStatus = (shape) => {
    if (typeof status === 'number') shape.error = status >= 400;
    return shape;
  };
  switch (desc.kind) {
    case 'response-text':
      return describeResponseBody(String(desc.text ?? ''), { contentType: ctRaw, status, redactor, maxBytes });
    case 'response-summary': {
      const bytes = Number(desc.bytes) || 0;
      return withStatus({
        contentType: ct || null,
        kind: kindFromContentType(ctRaw),
        bytes,
        summary: summaryOf(ct, bytes),
      });
    }
    case 'too-large': {
      const bytes = Number(desc.bytes) || 0;
      return withStatus({
        contentType: ct || null,
        kind: 'too-large',
        bytes,
        summary: summaryOf(ct, bytes),
        truncated: true,
      });
    }
    case 'binary': {
      const bytes = Number(desc.bytes) || 0;
      return withStatus({
        contentType: ct || null,
        kind: 'binary',
        bytes,
        summary: summaryOf(ct, bytes),
      });
    }
    default:
      return null;
  }
}

export function requestBodyCoverageOf(requestBody) {
  if (requestBody) {
    if (requestBody.shape) return 'shape';
    if (requestBody.kind === 'too-large') return 'too-large';
    if (requestBody.kind === 'empty') return 'none';
    return requestBody.kind;
  }
  return 'none';
}

export function responseBodyCoverageOf(responseBody) {
  if (responseBody) {
    if (responseBody.shape) return 'shape';
    if (responseBody.kind === 'too-large') return 'too-large';
    if (responseBody.kind === 'empty') return 'empty';
    return 'summary';
  }
  return 'none';
}

function requestBodyCoverage(requestBody, rawDesc) {
  if (requestBody) return requestBodyCoverageOf(requestBody);
  if (rawDesc && rawDesc.kind === 'stream') return 'stream';
  return 'none';
}

function responseBodyCoverage(responseBody, rawDesc) {
  if (responseBody) return responseBodyCoverageOf(responseBody);
  if (rawDesc && typeof rawDesc.kind === 'string') return rawDesc.kind;
  return 'none';
}

// 统一组装请求条目（已脱敏的输入）：debug 的脚本世界摘要与开发会话的网络/页面世界采集共用。
export function finalizeRequestObservation(p = {}) {
  const api = API_TYPES.includes(p.api) ? p.api : 'fetch';
  const method = String(p.method || 'GET').trim().toUpperCase() || 'GET';
  const url = String(p.url ?? '');
  const urlTemplate = p.urlTemplate !== undefined ? p.urlTemplate : deriveUrlTemplate(url);
  const sameOrigin = p.sameOrigin === true;
  const status = typeof p.status === 'number' && Number.isFinite(p.status) ? p.status : null;
  const durationMs = typeof p.durationMs === 'number' && Number.isFinite(p.durationMs)
    ? Math.max(0, Math.round(p.durationMs))
    : null;
  const resourceType = typeof p.resourceType === 'string' && p.resourceType ? p.resourceType : api;
  const requestHeaders = p.requestHeaders && typeof p.requestHeaders === 'object' ? p.requestHeaders : {};
  const responseHeaders = p.responseHeaders && typeof p.responseHeaders === 'object' ? p.responseHeaders : {};
  const requestBody = p.requestBody ?? null;
  const responseBody = p.responseBody ?? null;
  const coverage = {
    scope: p.scope || 'script-initiated',
    requestBody: p.requestBodyCoverage !== undefined ? p.requestBodyCoverage : requestBodyCoverage(requestBody, p.rawRequestBody ?? null),
    responseBody: p.responseBodyCoverage !== undefined ? p.responseBodyCoverage : responseBodyCoverage(responseBody, p.rawResponseBody ?? null),
  };
  let error = null;
  if (p.error && typeof p.error === 'object') {
    error = {
      name: String(p.error.name || 'Error'),
      message: String(p.error.message ?? ''),
    };
  }
  const redirects = typeof p.redirects === 'number' && Number.isFinite(p.redirects)
    ? Math.max(0, Math.round(p.redirects))
    : (p.redirected ? 1 : 0);
  const authHints = Array.isArray(p.authHints) ? p.authHints.map((h) => ({ ...h })) : [];
  const timeline = {
    method,
    url,
    urlTemplate,
    sameOrigin,
    status,
    durationMs,
    resourceType,
    redirects,
    authHints,
    coverage,
  };
  if (Number.isInteger(p.tab)) timeline.tab = p.tab;
  if (Number.isInteger(p.frame)) timeline.frame = p.frame;
  if (p.shapeSource !== undefined) timeline.shapeSource = p.shapeSource;
  else timeline.shapeSource = SHAPE_SOURCE;
  const detail = {
    requestHeaders: { ...requestHeaders },
    cookies: [],
  };
  if (Object.keys(responseHeaders).length) detail.responseHeaders = { ...responseHeaders };
  if (requestBody) detail.requestBody = requestBody;
  if (responseBody) detail.responseBody = responseBody;
  if (error) detail.error = error;
  if (p.finalUrl) detail.finalUrl = String(p.finalUrl);
  if (api === 'websocket' || api === 'eventsource' || p.stream === true) detail.stream = true;
  return { timeline, detail };
}

// 把一条脚本执行世界采集的原始请求转成 ObservationLog.addRequest 的 (timeline, detail)。
// raw 字段：api/method/url/sameOrigin/status/durationMs/requestHeaders/requestBody/
// responseHeaders/responseBody/redirected/finalUrl/error/coverage
export function buildRequestObservation(raw, { redactor = new Redactor(), defaultOrigin = null } = {}) {
  const record = raw && typeof raw === 'object' ? raw : {};
  const api = API_TYPES.includes(record.api) ? record.api : 'fetch';
  const method = String(record.method || 'GET').trim().toUpperCase() || 'GET';
  const rawUrlInput = String(record.url || '');
  let resolvedUrl = null;
  try {
    resolvedUrl = defaultOrigin ? new URL(rawUrlInput, defaultOrigin) : new URL(rawUrlInput);
  } catch { resolvedUrl = null; }
  const rawUrl = resolvedUrl ? resolvedUrl.href : rawUrlInput;
  const redactedUrl = redactUrl(rawUrl, redactor);
  const urlTemplate = deriveUrlTemplate(rawUrl);
  let sameOrigin = record.sameOrigin === true;
  if (record.sameOrigin == null && defaultOrigin) {
    try { sameOrigin = new URL(rawUrl).origin === defaultOrigin; } catch { sameOrigin = false; }
  }
  const status = typeof record.status === 'number' && Number.isFinite(record.status) ? record.status : null;

  const rawReqHeaders = record.requestHeaders && typeof record.requestHeaders === 'object' ? record.requestHeaders : {};
  const rawResHeaders = record.responseHeaders && typeof record.responseHeaders === 'object' ? record.responseHeaders : {};
  const requestHeaders = redactHeaders(rawReqHeaders, redactor);
  const responseHeaders = redactHeaders(rawResHeaders, redactor);
  const authHints = [];
  for (const [name, value] of Object.entries(requestHeaders)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      authHints.push({ name, value: value.value, originHint: value.originHint });
    }
  }

  const headerContentType = (headers) => {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'content-type' && typeof v === 'string') return v;
    }
    return '';
  };
  const requestBody = describeCapturedRequestBody(record.requestBody, {
    contentType: headerContentType(rawReqHeaders),
    redactor,
  });
  const responseBody = describeCapturedResponseBody(record.responseBody, { status, redactor });

  const rawRespCov = record.coverage && typeof record.coverage.responseBody === 'string'
    ? record.coverage.responseBody
    : null;
  let responseCoverage = responseBodyCoverage(responseBody, record.responseBody);
  if (!responseBody && rawRespCov && ['stream', 'opaque', 'unavailable', 'error', 'pending', 'none'].includes(rawRespCov)) {
    responseCoverage = rawRespCov;
  }

  let error = null;
  if (record.error && typeof record.error === 'object') {
    error = {
      name: String(record.error.name || 'Error'),
      message: redactText(record.error.message ?? '', redactor),
    };
  }

  return finalizeRequestObservation({
    api,
    resourceType: record.resourceType || api,
    method,
    url: redactedUrl,
    urlTemplate,
    sameOrigin,
    status,
    durationMs: record.durationMs,
    redirects: record.redirected ? 1 : 0,
    authHints,
    requestHeaders,
    responseHeaders,
    requestBody,
    requestBodyCoverage: requestBodyCoverage(requestBody, record.requestBody),
    responseBody,
    responseBodyCoverage: responseCoverage,
    error,
    finalUrl: record.finalUrl ? redactUrl(String(record.finalUrl), redactor) : null,
    shapeSource: SHAPE_SOURCE,
    scope: 'script-initiated',
  });
}

// 汇总脚本执行世界网络能力的覆盖与缺口（写进 meta.coverage / meta.gaps）
export const NETWORK_COVERAGE = Object.freeze([
  'request.fetch',
  'request.xhr',
  'request.websocket',
  'request.eventsource',
]);
export const NETWORK_GAPS = Object.freeze([
  'request.page-initiated', // 页面自身发出的请求不采集（只包装脚本所在隔离世界的调用）
  'request.cookies', // 脚本世界看不到浏览器自动附带的 Cookie / Set-Cookie
  'request.browser-managed-headers', // 浏览器自动添加的 Referer/User-Agent 等不可见
  'request.streams', // WebSocket / EventSource 只记连接元数据，不采帧/事件流
  'request.other-apis', // sendBeacon / img / script / 表单导航等其它入口未包装
]);
