// 开发会话观测采集（ADR-0028 修订：ADR-0030）：
//   多标签、不限同源：会话可绑定多个标签页，每个标签页随当前文档导航；请求元数据覆盖
//   绑定标签内所有 frame 的 http(s)/ws(s) 请求，页面快照与响应文本只采顶层文档。
//   L0/L1：后台顶层容错注册的非阻塞 webRequest 监听器（元数据、头、请求体形状），
//          回调内按绑定 tabId 与排除列表过滤并立即脱敏，原始报文不进缓冲/日志。
//   L2：经 scripting.executeScript 在顶层文档主世界注入只读包装（fetch/XHR/WS/ES），
//       隔离世界桥把脱敏前的形状/文本描述转交后台立即脱敏；注入失败显式降级并记缺口。
//       文本类响应记录脱敏后的完整文本（不设大小上限）；非文本只记头与元数据。
//   页面：每个绑定标签的 initial/final HTML 快照（redactHtml 后最多 512 KiB 字符），
//        冻结前实时补抓 final；快照带 capturedAt。
// 全部观测存入 storage.session 键 `devCapture`（合并/批量写入）；配额写满时停止记录、
// 保留内存已有观测并提示用户，由用户手动冻结交付。缓冲只含已脱敏数据，原始值不落缓冲。
import { Redactor, redactHtml, redactUrl, redactHeaders, redactText, isSensitiveFieldName } from './redact.js';
import { ObservationLog } from './envelope.js';
import {
  finalizeRequestObservation, describeCapturedRequestBody, describeCapturedResponseBody,
  deriveUrlTemplate, requestBodyCoverageOf, responseBodyCoverageOf,
  NETWORK_SHAPE_SOURCE, PAGE_SHAPE_SOURCE, MIXED_SHAPE_SOURCE,
} from './net-summary.js';
import { describeRequestBody, MAX_BODY_BYTES } from './shape.js';
import { devOriginOf } from './dev-session.js';
import { matchesExclude } from './exclude.js';

export const DEV_CAPTURE_KEY = 'devCapture';
export const DEV_CAPTURE_VERSION = 2;
export const MAX_PAGE_HTML_CHARS = 512 * 1024;
export const FLUSH_DELAY_MS = 250;
export const L2_MATCH_WINDOW_MS = 10_000;
export const L2_APIS = Object.freeze(['fetch', 'xhr', 'websocket', 'eventsource']);

export const CAPTURE_GAPS = Object.freeze({
  networkUnauthorized: 'request.network-unauthorized',
  networkUnavailable: 'request.network-unavailable',
  extraHeadersFallback: 'request.extra-headers-unavailable',
  serviceWorker: 'request.service-worker',
  subframeBody: 'request.subframe-body',
  navigationBody: 'request.navigation-body',
  responseBody: 'request.response-body',
  l2Disabled: 'request.l2-disabled',
  l2Failed: 'request.l2-failed',
  streams: 'request.streams',
  beforeInjection: 'request.before-injection',
  otherApis: 'request.other-apis',
  storageLimit: 'capture.storage-limit',
  pageCaptureFailed: 'page:capture-failed',
  pageSnapshotLimit: 'page:snapshot-limit',
});

const ALLOWED_COVERAGE_FALLBACKS = new Set(['stream', 'opaque', 'unavailable', 'error', 'pending', 'none', 'empty', 'summary']);

// http(s) 直接返回 origin；ws/wss 归一为 http/https 后返回 host origin
function captureOriginOf(rawUrl) {
  try {
    const u = new URL(String(rawUrl));
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
    if (u.protocol === 'ws:' || u.protocol === 'wss:') {
      return `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
    }
    return null;
  } catch {
    return null;
  }
}

function utf8ByteLength(text) {
  try {
    return new TextEncoder().encode(String(text ?? '')).length;
  } catch {
    return String(text ?? '').length;
  }
}

function newToken() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `dev-l2-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function headerContentType(headers) {
  for (const [name, value] of Object.entries(headers || {})) {
    if (name.toLowerCase() === 'content-type' && typeof value === 'string') return value;
  }
  return '';
}

function authHintsFrom(redactedHeaders) {
  const out = [];
  for (const [name, value] of Object.entries(redactedHeaders || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.value === 'string') {
      out.push({ name, value: value.value, originHint: value.originHint });
    }
  }
  return out;
}

// 头列表/对象 → 仅保留前 100 个、限长后立即脱敏（不含原始值）
function redactHeaderRecord(headers, redactor) {
  if (!headers || typeof headers !== 'object') return {};
  let entries;
  if (Array.isArray(headers)) entries = headers.slice(0, 100);
  else if (typeof headers.entries === 'function') entries = [...headers.entries()].slice(0, 100);
  else entries = Object.entries(headers).slice(0, 100);
  const clean = [];
  for (const pair of entries) {
    if (!pair) continue;
    const name = String(Array.isArray(pair) ? pair[0] : (pair.name ?? '')).slice(0, 128);
    const rawValue = Array.isArray(pair) ? pair[1] : pair.value;
    if (!name) continue;
    const value = String(rawValue ?? '').slice(0, 4096);
    clean.push([name, value]);
  }
  return redactHeaders(clean, redactor);
}

function sanitizeL2RequestBody(desc) {
  if (!desc || typeof desc !== 'object') return null;
  const limit = MAX_BODY_BYTES;
  switch (desc.kind) {
    case 'text':
      return { kind: 'text', text: String(desc.text ?? '').slice(0, limit) };
    case 'form-data': {
      const entries = Array.isArray(desc.entries) ? desc.entries.slice(0, 100) : [];
      return {
        kind: 'form-data',
        entries: entries.map((item) => {
          const pair = Array.isArray(item) ? item : [item?.name, item?.value];
          const name = String(pair[0] ?? '').slice(0, 200);
          const val = pair[1];
          if (val && typeof val === 'object' && val.__file) {
            return { name, value: { __file: true, size: Math.max(0, Number(val.size) || 0), type: val.type ? String(val.type).slice(0, 128) : '' } };
          }
          return { name, value: String(val ?? '').slice(0, limit) };
        }),
      };
    }
    case 'binary':
      return { kind: 'binary', bytes: Math.max(0, Number(desc.bytes) || 0), contentType: desc.contentType ? String(desc.contentType).slice(0, 128) : undefined };
    case 'too-large':
      return { kind: 'too-large', bytes: Math.max(0, Number(desc.bytes) || 0) };
    default:
      return null;
  }
}

// 响应描述不再截断文本：文本内容由后续脱敏后完整保存，非文本只保留摘要/元数据
function sanitizeL2ResponseBody(desc) {
  if (!desc || typeof desc !== 'object') return null;
  switch (desc.kind) {
    case 'response-text': {
      const text = String(desc.text ?? '');
      return {
        kind: 'response-text',
        text,
        contentType: String(desc.contentType ?? '').slice(0, 128),
        bytes: Number.isFinite(desc.bytes) ? Math.max(0, desc.bytes) : utf8ByteLength(text),
      };
    }
    case 'response-summary':
      return { kind: 'response-summary', bytes: Math.max(0, Number(desc.bytes) || 0), contentType: String(desc.contentType ?? '').slice(0, 128) };
    case 'binary':
      return { kind: 'binary', bytes: Math.max(0, Number(desc.bytes) || 0), contentType: String(desc.contentType ?? '').slice(0, 128) };
    case 'too-large':
      return { kind: 'too-large', bytes: Math.max(0, Number(desc.bytes) || 0), contentType: desc.contentType ? String(desc.contentType).slice(0, 128) : undefined };
    default:
      return null;
  }
}

function sanitizeStoredPage(page) {
  if (!page || typeof page !== 'object') return null;
  if (typeof page.html !== 'string' || typeof page.url !== 'string') return null;
  const out = {
    tabId: Number.isInteger(page.tabId) ? page.tabId : null,
    url: page.url,
    title: typeof page.title === 'string' ? page.title : '',
    readyState: typeof page.readyState === 'string' ? page.readyState : null,
    visibilityState: typeof page.visibilityState === 'string' ? page.visibilityState : null,
    html: page.html,
    truncated: page.truncated === true,
    capturedAt: typeof page.capturedAt === 'string' ? page.capturedAt : null,
  };
  return out;
}

function isStoredObservation(obs) {
  return Boolean(obs && typeof obs === 'object' && obs.timeline && typeof obs.timeline === 'object' && obs.detail && typeof obs.detail === 'object');
}

// ---- 页面主世界 / 隔离世界注入函数（必须自包含，不能引用模块作用域）----

// 纯文本响应体脱敏：JSON 字段值（敏感键替换为标签）、XML 敏感标签、表单敏感参数，
// 再叠加通用的凭据/PII 文本脱敏；HTML 响应额外走 redactHtml 遮罩敏感 input/meta。
const JSON_STRING_FIELD_RE = /("(?:[A-Za-z0-9_.-]+)"\s*:\s*")((?:\\.|[^"\\])*)(")/g;
const JSON_PRIMITIVE_FIELD_RE = /("(?:[A-Za-z0-9_.-]+)"\s*:\s*)(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false)(?=\s*[,}\]])/g;
const XML_ELEMENT_RE = /<([A-Za-z_][\w:.-]*)([^>]*)>([^<]+)<\/\1\s*>/g;
const FORM_PAIR_RE = /(^|&)([^=&]+)=([^&]*)/g;

function jsonKeyOf(prefix) {
  const m = /"([A-Za-z0-9_.-]+)"/.exec(prefix);
  return m ? m[1] : '';
}

export function redactStructuredText(text, contentType, redactor) {
  let out = String(text ?? '');
  const ct = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  if (ct.includes('json') || (!ct && /^\s*[{[]/.test(out)) || ct.endsWith('+json')) {
    out = out.replace(JSON_STRING_FIELD_RE, (m, pre, val, post) => {
      const key = jsonKeyOf(pre);
      if (!key || !isSensitiveFieldName(key) || val === '') return m;
      const raw = val.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      return `${pre}${redactor.tagFor(raw, { source: 'body', field: key })}${post}`;
    });
    out = out.replace(JSON_PRIMITIVE_FIELD_RE, (m, pre, val) => {
      const key = jsonKeyOf(pre);
      if (!key || !isSensitiveFieldName(key)) return m;
      return `${pre}"${redactor.tagFor(val, { source: 'body', field: key })}"`;
    });
  }
  if (ct.includes('xml') || (!ct && /^\s*</.test(out))) {
    out = out.replace(XML_ELEMENT_RE, (m, name, attrs, val) => {
      if (!isSensitiveFieldName(name) || !val.trim()) return m;
      return `<${name}${attrs}>${redactor.tagFor(val, { source: 'body', field: name })}</${name}>`;
    });
  }
  if (ct === 'application/x-www-form-urlencoded') {
    out = out.replace(FORM_PAIR_RE, (m, pre, key, val) => {
      let k = key;
      try { k = decodeURIComponent(key); } catch { /* 保留原键 */ }
      if (!isSensitiveFieldName(k) || !val) return m;
      return `${pre}${key}=${redactor.tagFor(val, { source: 'body', field: k })}`;
    });
  }
  if (ct.includes('html')) return redactHtml(out, redactor);
  return redactText(out, redactor);
}

// 页面 HTML 快照（在隔离世界执行，返回给后台后立刻脱敏）
export function capturePageSnapshot() {
  const doc = document;
  return {
    url: String(location.href),
    title: String(doc.title || ''),
    readyState: doc.readyState ? String(doc.readyState) : null,
    visibilityState: doc.visibilityState ? String(doc.visibilityState) : null,
    html: doc.documentElement ? String(doc.documentElement.outerHTML || '') : '',
  };
}

// 隔离世界桥：只转发来源为本窗口的 L2 消息，并带上本会话 token（页面拿不到该 token）。
// 注意：Firefox 内容脚本的 globalThis 是沙箱，而 postMessage 事件的 source 是页面 window，
// 因此监听挂在 window 上，并同时接受 window 与 globalThis。
export function devL2Bridge(token) {
  const W = globalThis;
  const win = (typeof window !== 'undefined' && window) ? window : W;
  try {
    const prev = win.__agentscriptDevL2BridgeOff || W.__agentscriptDevL2BridgeOff;
    if (typeof prev === 'function') prev();
  } catch (e) { /* ignore */ }
  const ext = W.browser ?? W.chrome ?? win.browser ?? win.chrome;
  if (!ext || !ext.runtime || typeof ext.runtime.sendMessage !== 'function') return false;
  const onMessage = (event) => {
    if (!event) return;
    if (event.source !== win && event.source !== W) return;
    const data = event.data;
    if (!data || data.__agentscriptDevL2 !== true || data.token !== token) return;
    const record = data.record;
    if (!record || typeof record !== 'object') return;
    try {
      const ret = ext.runtime.sendMessage({ type: 'dev_session_l2', token, record });
      if (ret && typeof ret.catch === 'function') ret.catch(() => {});
    } catch (e) { /* ignore */ }
  };
  try {
    win.addEventListener('message', onMessage, true);
  } catch (e) {
    return false;
  }
  const off = () => {
    try { win.removeEventListener('message', onMessage, true); } catch (e) { /* ignore */ }
    try { if (win.__agentscriptDevL2BridgeOff === off) win.__agentscriptDevL2BridgeOff = null; } catch (e) { /* ignore */ }
    try { if (W.__agentscriptDevL2BridgeOff === off) W.__agentscriptDevL2BridgeOff = null; } catch (e) { /* ignore */ }
  };
  try { win.__agentscriptDevL2BridgeOff = off; } catch (e) { /* ignore */ }
  try { W.__agentscriptDevL2BridgeOff = off; } catch (e) { /* ignore */ }
  return true;
}

export function cleanupDevL2Bridge() {
  try {
    const W = globalThis;
    const win = (typeof window !== 'undefined' && window) ? window : W;
    const off = win.__agentscriptDevL2BridgeOff || W.__agentscriptDevL2BridgeOff;
    if (typeof off === 'function') off();
  } catch (e) { /* ignore */ }
}

// 停止 L2：还原主世界被包装的方法（页面重载后为 no-op）
export function stopPageL2() {
  try {
    const state = globalThis.__agentscriptDevL2;
    if (state && typeof state.restore === 'function') state.restore();
  } catch (e) { /* ignore */ }
}

// 主世界只读包装：fetch / XHR / WebSocket / EventSource；结果经 postMessage 发回隔离世界桥。
// 不区分同源（由后台按标签与排除列表过滤）；文本类响应回传完整文本，非文本只回元数据；
// 令牌保存在闭包里，页面无法从全局对象读到（但包装本身可被页面检测/覆盖，不承诺防检测）。
export function installPageL2(token) {
  const W = globalThis;
  let state = W.__agentscriptDevL2;
  if (state && state.installed === true && typeof state.setToken === 'function') {
    // 旧会话停止后同一文档再开会话：复用外层包装，只切换闭包里的 token
    try { state.setToken(token); return true; } catch (e) { return false; }
  }
  const orig = {
    fetch: W.fetch,
    open: XMLHttpRequest.prototype.open,
    send: XMLHttpRequest.prototype.send,
    setRequestHeader: XMLHttpRequest.prototype.setRequestHeader,
    WS: W.WebSocket,
    ES: W.EventSource,
  };
  const rawPost = typeof W.postMessage === 'function' ? W.postMessage.bind(W) : null;
  let active = true;
  let currentToken = token;
  const requestLimit = 256 * 1024;
  const post = (record) => {
    if (!active || !rawPost) return;
    try {
      rawPost({ __agentscriptDevL2: true, token: currentToken, record }, '*');
    } catch (e) { /* ignore */ }
  };
  const utf8Length = (text) => {
    try {
      if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
    } catch (e) { /* ignore */ }
    try { return unescape(encodeURIComponent(text)).length; } catch (e) { return String(text).length; }
  };
  const resolveUrl = (raw) => {
    try {
      const u = new URL(String(raw), location.href);
      if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:') return u.href;
      return null;
    } catch (e) { return null; }
  };
  const sameOriginOf = (raw) => {
    try {
      const u = new URL(String(raw), location.href);
      let normalized;
      if (u.protocol === 'http:' || u.protocol === 'https:') normalized = u.origin;
      else if (u.protocol === 'ws:') normalized = `http://${u.host}`;
      else if (u.protocol === 'wss:') normalized = `https://${u.host}`;
      else return false;
      return normalized === location.origin;
    } catch (e) { return false; }
  };
  const isTextLike = (ct) => {
    const mime = String(ct || '').split(';')[0].trim().toLowerCase();
    if (!mime) return true;
    if (/(javascript|ecmascript|\bcss\b|font|image\/|audio\/|video\/|pdf|wasm|zip|gzip|octet-stream|protobuf|msgpack)/.test(mime)) return false;
    return mime.indexOf('text/') === 0 || mime.indexOf('json') >= 0 || mime.indexOf('xml') >= 0
      || mime === 'application/x-www-form-urlencoded' || mime === 'application/graphql';
  };
  const headersToObject = (h) => {
    const out = {};
    if (!h) return out;
    try {
      if (typeof Headers !== 'undefined' && h instanceof Headers) {
        h.forEach((v, k) => { out[String(k)] = String(v); });
        return out;
      }
      if (Array.isArray(h)) {
        for (const pair of h) {
          if (Array.isArray(pair) && pair.length >= 2) out[String(pair[0])] = String(pair[1]);
        }
        return out;
      }
      if (typeof h === 'object') {
        for (const [k, v] of Object.entries(h)) out[String(k)] = String(v);
      }
    } catch (e) { /* ignore */ }
    return out;
  };
  const describeReqBody = (body) => {
    try {
      if (body === null || body === undefined) return null;
      if (typeof body === 'string') {
        const bytes = utf8Length(body);
        return bytes > requestLimit ? { kind: 'too-large', bytes } : { kind: 'text', text: body };
      }
      if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
        const text = typeof body.toString === 'function' ? body.toString() : '';
        const bytes = utf8Length(text);
        return bytes > requestLimit ? { kind: 'too-large', bytes } : { kind: 'text', text };
      }
      if (typeof FormData !== 'undefined' && body instanceof FormData) {
        const entries = [];
        let n = 0;
        body.forEach((value, key) => {
          if (++n > 100) return;
          if (typeof File !== 'undefined' && value instanceof File) {
            entries.push({ name: String(key), value: { __file: true, size: Number(value.size) || 0, type: value.type ? String(value.type) : '' } });
          } else if (typeof Blob !== 'undefined' && value instanceof Blob) {
            entries.push({ name: String(key), value: { __file: true, size: Number(value.size) || 0, type: value.type ? String(value.type) : '' } });
          } else {
            entries.push({ name: String(key), value: String(value).slice(0, requestLimit) });
          }
        });
        return { kind: 'form-data', entries };
      }
      if (typeof ArrayBuffer !== 'undefined' && (ArrayBuffer.isView(body) || body instanceof ArrayBuffer)) {
        const size = body.byteLength || 0;
        return { kind: 'binary', bytes: size, contentType: body.type ? String(body.type) : undefined };
      }
      if (typeof Blob !== 'undefined' && body instanceof Blob) {
        return { kind: 'binary', bytes: Number(body.size) || 0, contentType: body.type ? String(body.type) : undefined };
      }
      if (typeof body === 'object') {
        const text = JSON.stringify(body);
        const bytes = utf8Length(text);
        return bytes > requestLimit ? { kind: 'too-large', bytes } : { kind: 'text', text };
      }
      const text = String(body);
      const bytes = utf8Length(text);
      return bytes > requestLimit ? { kind: 'too-large', bytes } : { kind: 'text', text };
    } catch (e) { return null; }
  };
  const describeRespText = (text, contentType) => {
    const str = typeof text === 'string' ? text : '';
    const bytes = utf8Length(str);
    const ct = contentType ? String(contentType).slice(0, 128) : undefined;
    if (isTextLike(contentType)) {
      if (!contentType && /[\u0000-\u0008\u000e-\u001f]/.test(str.slice(0, 512))) {
        return { kind: 'response-summary', bytes, contentType: ct };
      }
      return { kind: 'response-text', text: str, contentType: ct, bytes };
    }
    return { kind: 'response-summary', bytes, contentType: ct };
  };
  const describeRespBinary = (bytes, contentType) => ({
    kind: 'binary', bytes: Math.max(0, Number(bytes) || 0), contentType: contentType ? String(contentType).slice(0, 128) : undefined,
  });
  const parseRespHeaders = (text) => {
    const out = {};
    try {
      for (const line of String(text || '').split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx <= 0) continue;
        const name = line.slice(0, idx).trim();
        const value = line.slice(idx + 1).trim();
        if (!name) continue;
        out[name] = out[name] !== undefined ? `${out[name]}\n${value}` : value;
      }
    } catch (e) { /* ignore */ }
    return out;
  };

  let wrappedFetch = orig.fetch;
  if (typeof orig.fetch === 'function') {
    wrappedFetch = function devL2Fetch(input, init) {
      let url = '';
      let method = 'GET';
      let reqHeaders = {};
      let reqBodyDesc = null;
      try {
        const isReq = typeof Request !== 'undefined' && input instanceof Request;
        url = typeof input === 'string' ? input : (input && input.url) || String(input);
        method = String((init && init.method) || (isReq && input.method) || 'GET').toUpperCase();
        reqHeaders = headersToObject((init && init.headers) || (isReq && input.headers) || null);
        const body = init && init.body !== undefined && init.body !== null ? init.body : null;
        if (body !== null) reqBodyDesc = describeReqBody(body);
      } catch (e) { /* ignore */ }
      const startedAt = Date.now();
      const p = orig.fetch.apply(this, arguments);
      const abs = resolveUrl(url);
      if (!abs) return p;
      Promise.resolve(p).then((res) => {
        try {
          const ct = res.headers ? res.headers.get('content-type') || '' : '';
          const respHeaders = headersToObject(res.headers);
          const base = {
            api: 'fetch', method, url: abs, sameOrigin: sameOriginOf(abs), status: res.status, startedAt, durationMs: Date.now() - startedAt,
            requestHeaders: reqHeaders, requestBody: reqBodyDesc, responseHeaders: respHeaders,
            redirected: res.redirected === true, finalUrl: res.url && res.url !== abs ? res.url : null,
          };
          if (!isTextLike(ct)) {
            const lenHeader = res.headers ? Number(res.headers.get('content-length')) : NaN;
            post({ ...base, responseBody: describeRespBinary(Number.isFinite(lenHeader) ? lenHeader : 0, ct), coverage: { responseBody: 'summary' } });
            return;
          }
          res.clone().text().then((text) => {
            const desc = describeRespText(text, ct);
            post({ ...base, responseBody: desc, coverage: { responseBody: desc.kind === 'response-text' ? 'shape' : 'summary' } });
          }, () => {
            post({ ...base, coverage: { responseBody: 'unavailable' } });
          });
        } catch (e) {
          post({ api: 'fetch', method, url: abs, sameOrigin: sameOriginOf(abs), status: null, startedAt, durationMs: Date.now() - startedAt, requestHeaders: reqHeaders, requestBody: reqBodyDesc, error: { name: 'Error', message: String(e && e.message || e) } });
        }
      }, (err) => {
        post({
          api: 'fetch', method, url: abs, sameOrigin: sameOriginOf(abs), startedAt, durationMs: Date.now() - startedAt,
          requestHeaders: reqHeaders, requestBody: reqBodyDesc,
          error: { name: (err && err.name) || 'Error', message: String((err && err.message) || err || 'fetch failed') },
        });
      });
      return p;
    };
    try { W.fetch = wrappedFetch; } catch (e) { wrappedFetch = orig.fetch; }
  }

  const X = XMLHttpRequest.prototype;
  let wrappedOpen = orig.open;
  let wrappedSend = orig.send;
  let wrappedSetHeader = orig.setRequestHeader;
  if (orig.open && orig.send) {
    wrappedOpen = function devL2XhrOpen(method, url) {
      try {
        let resolved = String(url);
        try { resolved = new URL(String(url), location.href).href; } catch (e) { /* ignore */ }
        this.__agentscriptDevL2Req = {
          method: String(method || 'GET').toUpperCase(),
          url: String(url), resolvedUrl: resolved, headers: {},
        };
      } catch (e) { /* ignore */ }
      return orig.open.apply(this, arguments);
    };
    wrappedSetHeader = function devL2XhrSetHeader(name, value) {
      try {
        const req = this.__agentscriptDevL2Req;
        if (req && req.headers) req.headers[String(name)] = String(value);
      } catch (e) { /* ignore */ }
      return orig.setRequestHeader.apply(this, arguments);
    };
    wrappedSend = function devL2XhrSend(body) {
      const req = this.__agentscriptDevL2Req;
      if (!active || !req) return orig.send.apply(this, arguments);
      const abs = resolveUrl(req.resolvedUrl);
      if (!abs) return orig.send.apply(this, arguments);
      const startedAt = Date.now();
      let reqBodyDesc = null;
      try { reqBodyDesc = body !== undefined && body !== null ? describeReqBody(body) : null; } catch (e) { /* ignore */ }
      const xhr = this;
      try {
        xhr.addEventListener('loadend', () => {
          try {
            const status = typeof xhr.status === 'number' ? xhr.status : 0;
            const allHeaders = xhr.getAllResponseHeaders ? String(xhr.getAllResponseHeaders() || '') : '';
            const ctMatch = /^content-type:\s*(.*)$/im.exec(allHeaders);
            const ct = ctMatch ? ctMatch[1].trim() : '';
            const respHeaders = parseRespHeaders(allHeaders);
            const base = {
              api: 'xhr', method: req.method, url: abs, sameOrigin: sameOriginOf(abs), status, startedAt, durationMs: Date.now() - startedAt,
              requestHeaders: req.headers, requestBody: reqBodyDesc, responseHeaders: respHeaders,
              finalUrl: xhr.responseURL && xhr.responseURL !== abs ? xhr.responseURL : null,
            };
            const rt = xhr.responseType || '';
            if (status === 0) {
              post({ ...base, error: { name: 'NetworkError', message: String(xhr.statusText || 'XHR failed') } });
              return;
            }
            if (rt === '' || rt === 'text') {
              if (!isTextLike(ct)) {
                post({ ...base, responseBody: describeRespBinary(0, ct), coverage: { responseBody: 'summary' } });
                return;
              }
              const text = typeof xhr.responseText === 'string' ? xhr.responseText : '';
              if (!text) {
                post({ ...base, responseBody: { kind: 'empty', contentType: ct }, coverage: { responseBody: 'empty' } });
                return;
              }
              const desc = describeRespText(text, ct);
              post({ ...base, responseBody: desc, coverage: { responseBody: desc.kind === 'response-text' ? 'shape' : 'summary' } });
            } else if (rt === 'json') {
              try {
                const text = JSON.stringify(xhr.response);
                const desc = describeRespText(text, ct || 'application/json');
                post({ ...base, responseBody: desc, coverage: { responseBody: desc.kind === 'response-text' ? 'shape' : 'summary' } });
              } catch (e) {
                post({ ...base, coverage: { responseBody: 'unavailable' } });
              }
            } else if (rt === 'arraybuffer' || rt === 'blob') {
              const resp = xhr.response;
              const bytes = rt === 'arraybuffer' ? Number(resp?.byteLength) || 0 : Number(resp?.size) || 0;
              post({ ...base, responseBody: describeRespBinary(bytes, ct), coverage: { responseBody: 'summary' } });
            } else {
              post({ ...base, coverage: { responseBody: 'unavailable' } });
            }
          } catch (e) { /* ignore */ }
        }, { once: true });
      } catch (e) { /* ignore */ }
      return orig.send.apply(this, arguments);
    };
    try {
      X.open = wrappedOpen;
      X.setRequestHeader = wrappedSetHeader;
      X.send = wrappedSend;
    } catch (e) {
      wrappedOpen = orig.open;
      wrappedSend = orig.send;
      wrappedSetHeader = orig.setRequestHeader;
    }
  }

  const wrapStreamCtor = (Orig, api) => {
    if (typeof Orig !== 'function') return Orig;
    function DevL2Stream(url) {
      try {
        const abs = resolveUrl(url === undefined ? '' : String(url));
        if (abs && active) {
          post({ api, method: 'GET', url: abs, sameOrigin: sameOriginOf(abs), status: null, startedAt: Date.now(), durationMs: null, coverage: { responseBody: 'stream' } });
        }
      } catch (e) { /* ignore */ }
      const args = arguments;
      return new Orig(...args);
    }
    DevL2Stream.prototype = Orig.prototype;
    try { Object.setPrototypeOf(DevL2Stream, Orig); } catch (e) { /* ignore */ }
    return DevL2Stream;
  };
  const wrappedWS = wrapStreamCtor(orig.WS, 'websocket');
  const wrappedES = wrapStreamCtor(orig.ES, 'eventsource');
  if (wrappedWS !== orig.WS) { try { W.WebSocket = wrappedWS; } catch (e) { /* ignore */ } }
  if (wrappedES !== orig.ES) { try { W.EventSource = wrappedES; } catch (e) { /* ignore */ } }

  const restore = () => {
    active = false;
    try { if (W.fetch === wrappedFetch) W.fetch = orig.fetch; } catch (e) { /* ignore */ }
    try {
      if (X.open === wrappedOpen) X.open = orig.open;
      if (X.setRequestHeader === wrappedSetHeader) X.setRequestHeader = orig.setRequestHeader;
      if (X.send === wrappedSend) X.send = orig.send;
    } catch (e) { /* ignore */ }
    try { if (W.WebSocket === wrappedWS) W.WebSocket = orig.WS; } catch (e) { /* ignore */ }
    try { if (W.EventSource === wrappedES) W.EventSource = orig.ES; } catch (e) { /* ignore */ }
    try { delete W.__agentscriptDevL2; } catch (e) { /* ignore */ }
  };
  state = {
    installed: true,
    setToken: (next) => { currentToken = next; return true; },
    restore,
  };
  try { W.__agentscriptDevL2 = state; } catch (e) { /* ignore */ }
  return true;
}

// ---- 后台采集器 ----

function tabsFromSession(session) {
  if (!session) return [];
  if (Array.isArray(session.tabs) && session.tabs.length > 0) {
    return session.tabs
      .filter((t) => t && typeof t.tabId === 'number')
      .map((t) => ({ tabId: t.tabId, origin: t.origin ?? devOriginOf(t.url), url: t.url ?? '' }));
  }
  if (typeof session.tabId === 'number') {
    return [{ tabId: session.tabId, origin: session.origin ?? devOriginOf(session.url), url: session.url ?? '' }];
  }
  return [];
}

export class DevCapture {
  constructor({
    api = null, area = null, now = () => Date.now(), logger = () => {},
    browser = 'unknown', flushDelayMs = FLUSH_DELAY_MS, l2EnabledDefault = true, pageSnapshot = null,
  } = {}) {
    this.api = api;
    this.area = area || null;
    this.now = now;
    this.logger = logger;
    this.browser = browser;
    this.flushDelayMs = flushDelayMs;
    this.l2EnabledDefault = l2EnabledDefault !== false;
    this.pageSnapshot = pageSnapshot;
    this.loadSession = null;
    this._networkRegistered = false;
    this._networkError = null;
    this._headersFallback = false;
    this._netAuthorized = false;
    this._earlyQueue = [];
    this._waking = null;
    this._wakeChecked = false;
    this._stopped = true;
    this._excludes = [];
    this._resetState();
  }

  _resetState() {
    this._session = null;
    this._netAuthorized = false;
    this._token = null;
    this._redactor = null;
    this._pages = new Map(); // tabId -> { initial, final }
    this._observations = [];
    this._pending = new Map();
    this._seq = 0;
    this._revision = 0;
    this._l2Enabled = this.l2EnabledDefault;
    this._l2ByTab = new Map(); // tabId -> { status, reason }
    this._gaps = new Set();
    this._storageFailed = false;
    this._storageError = null;
    this._recording = true;
    this._stopReason = null;
    this._dirty = false;
    this._flushTimer = null;
    this._flushing = null;
  }

  // ---- 排除列表 ----

  setExcludes(patterns) {
    this._excludes = Array.isArray(patterns) ? patterns.map((p) => String(p ?? '').trim()).filter(Boolean) : [];
  }

  isExcluded(rawUrl) {
    return matchesExclude(rawUrl, this._excludes);
  }

  // ---- 绑定标签索引 ----

  _findTab(tabId) {
    if (!this._session) return null;
    return this._session.tabs.find((t) => t.tabId === tabId) || null;
  }

  getTabs() {
    return this._session ? this._session.tabs.map((t) => ({ ...t })) : [];
  }

  // ---- 网络层注册（顶层调用；未授权时 api.webRequest 为 undefined，不能抛错）----

  registerNetwork() {
    if (this._networkRegistered) return true;
    const wr = this.api && this.api.webRequest;
    if (!wr || !wr.onBeforeRequest || typeof wr.onBeforeRequest.addListener !== 'function') {
      this._networkError = 'webRequest unavailable';
      return false;
    }
    const filter = { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] };
    const add = (event, cb, specs, fallbackSpecs) => {
      if (!event || typeof event.addListener !== 'function') return false;
      try {
        event.addListener(cb, filter, specs ?? []);
        return true;
      } catch (e) {
        if (fallbackSpecs) {
          try {
            event.addListener(cb, filter, fallbackSpecs);
            this._headersFallback = true;
            return true;
          } catch (e2) {
            this._networkError = String(e2?.message ?? e2);
            return false;
          }
        }
        this._networkError = String(e?.message ?? e);
        return false;
      }
    };
    try {
      const on = (kind) => (details) => this._dispatchNetwork(kind, details);
      let ok = add(wr.onBeforeRequest, on('beforeRequest'), ['requestBody']);
      if (!ok) {
        filter.urls = ['http://*/*', 'https://*/*'];
        ok = add(wr.onBeforeRequest, on('beforeRequest'), ['requestBody']);
      }
      if (!ok) return false;
      add(wr.onBeforeSendHeaders, on('beforeSendHeaders'), ['requestHeaders', 'extraHeaders'], ['requestHeaders']);
      add(wr.onHeadersReceived, on('headersReceived'), ['responseHeaders', 'extraHeaders'], ['responseHeaders']);
      add(wr.onBeforeRedirect, on('beforeRedirect'), []);
      add(wr.onCompleted, on('completed'), []);
      add(wr.onErrorOccurred, on('errorOccurred'), []);
      this._networkRegistered = true;
      this._networkError = null;
      return true;
    } catch (e) {
      this._networkError = String(e?.message ?? e);
      return false;
    }
  }

  _dispatchNetwork(kind, details) {
    if (!details || typeof details !== 'object') return;
    if (!this._session) {
      if (this._wakeChecked) return;
      if (this._earlyQueue.length < 200) this._earlyQueue.push({ kind, details });
      this._wake().catch(() => {});
      return;
    }
    try {
      this._handleNetworkEvent(kind, details);
    } catch (e) {
      this.logger(`dev-capture network event failed: ${e?.message ?? e}`);
    }
  }

  async _wake() {
    if (this._waking) return this._waking;
    this._waking = (async () => {
      try {
        if (typeof this.loadSession === 'function') {
          const st = await this.loadSession();
          const s = st && st.session ? st.session : null;
          if (s) await this.resume(s);
        }
      } catch (e) {
        this.logger(`dev-capture wake failed: ${e?.message ?? e}`);
      }
      const queue = this._earlyQueue.splice(0);
      for (const item of queue) {
        if (!this._session) break;
        try {
          this._handleNetworkEvent(item.kind, item.details);
        } catch (e) {
          this.logger(`dev-capture queued event failed: ${e?.message ?? e}`);
        }
      }
      if (!this._session) {
        this._earlyQueue.length = 0;
        this._wakeChecked = true;
      }
      this._waking = null;
    })();
    return this._waking;
  }

  _ensureEntry(details) {
    const rid = details.requestId;
    if (!rid) return null;
    let entry = this._pending.get(rid);
    if (entry) return entry;
    const rawUrl = String(details.url || '');
    const redactor = this._redactor;
    const type = String(details.type || 'other');
    const api = type === 'websocket' ? 'websocket' : type === 'xmlhttprequest' ? 'xhr' : type === 'fetch' ? 'fetch' : 'other';
    const tab = this._findTab(details.tabId);
    const origin = captureOriginOf(rawUrl);
    entry = {
      requestId: rid,
      tabId: details.tabId,
      frameId: Number.isFinite(details.frameId) ? details.frameId : 0,
      origin,
      sameOrigin: !!(tab && tab.origin && origin === tab.origin),
      seq: ++this._seq,
      startedAtMs: Number.isFinite(details.timeStamp) ? details.timeStamp : this.now(),
      api,
      resourceType: type,
      method: String(details.method || 'GET').toUpperCase(),
      url: redactUrl(rawUrl, redactor),
      urlTemplate: this._template(rawUrl),
      requestHeaders: {},
      authHints: [],
      requestBody: null,
      requestBodyCoverage: null,
      responseHeaders: {},
      status: null,
      durationMs: null,
      redirects: 0,
      finalUrl: null,
      responseBody: null,
      responseBodyCoverage: null,
      error: null,
      l2: null,
      stream: api === 'websocket',
    };
    this._pending.set(rid, entry);
    return entry;
  }

  _template(rawUrl) {
    const tpl = deriveUrlTemplate(rawUrl);
    return tpl ? redactText(tpl, this._redactor) : null;
  }

  _handleNetworkEvent(kind, details) {
    const s = this._session;
    if (!s || !this._redactor || !this._recording) return;
    const tab = this._findTab(details.tabId);
    if (!tab) return;
    const rawUrl = String(details.url || '');
    const origin = captureOriginOf(rawUrl);
    if (!origin) return;
    const existingPending = details.requestId ? this._pending.get(details.requestId) : null;
    if (this.isExcluded(rawUrl) && !existingPending) return;
    if (kind === 'beforeRequest') {
      const existing = existingPending;
      if (existing) {
        if (details.requestBody && !existing.requestBody) this._applyNetRequestBody(existing, details.requestBody);
        return;
      }
      if (this.isExcluded(rawUrl)) return;
      const entry = this._ensureEntry(details);
      if (!entry) return;
      if (details.requestBody) this._applyNetRequestBody(entry, details.requestBody);
      this._touch();
      return;
    }
    if (this.isExcluded(rawUrl) && !existingPending) return;
    const entry = this._ensureEntry(details);
    if (!entry) return;
    switch (kind) {
      case 'beforeSendHeaders': {
        const headers = redactHeaderRecord(details.requestHeaders, this._redactor);
        entry.requestHeaders = headers;
        entry.authHints = authHintsFrom(headers);
        this._touch();
        break;
      }
      case 'headersReceived': {
        entry.responseHeaders = redactHeaderRecord(details.responseHeaders, this._redactor);
        if (Number.isFinite(details.statusCode)) entry.status = details.statusCode;
        this._touch();
        break;
      }
      case 'beforeRedirect': {
        entry.redirects = (entry.redirects || 0) + 1;
        if (Number.isFinite(details.statusCode)) entry.status = details.statusCode;
        if (typeof details.redirectUrl === 'string' && details.redirectUrl && !this.isExcluded(details.redirectUrl)) {
          entry.finalUrl = redactUrl(details.redirectUrl, this._redactor);
        }
        this._touch();
        break;
      }
      case 'completed': {
        if (Number.isFinite(details.statusCode)) entry.status = details.statusCode;
        const started = entry.startedAtMs;
        const end = Number.isFinite(details.timeStamp) ? details.timeStamp : this.now();
        if (Number.isFinite(started) && Number.isFinite(end) && end >= started) entry.durationMs = end - started;
        this._emitNetwork(entry);
        break;
      }
      case 'errorOccurred': {
        entry.error = { name: 'NetworkError', message: redactText(String(details.error || 'network error'), this._redactor) };
        this._emitNetwork(entry);
        break;
      }
      default:
        break;
    }
  }

  _applyNetRequestBody(entry, requestBody) {
    const { shape, coverage } = this._describeNetRequestBody(requestBody);
    if (!shape) return;
    entry.requestBody = shape;
    entry.requestBodyCoverage = coverage;
  }

  _describeNetRequestBody(requestBody) {
    if (!requestBody || typeof requestBody !== 'object') return { shape: null, coverage: 'none' };
    const redactor = this._redactor;
    const formData = requestBody.formData && typeof requestBody.formData === 'object' ? requestBody.formData : null;
    if (formData) {
      const params = new URLSearchParams();
      let keys = 0;
      for (const [k, vals] of Object.entries(formData)) {
        if (++keys > 200) break;
        const arr = Array.isArray(vals) ? vals : [vals];
        for (const v of arr.slice(0, 50)) params.append(String(k).slice(0, 200), String(v ?? '').slice(0, MAX_BODY_BYTES));
      }
      const shape = describeRequestBody(params.toString(), {
        contentType: 'application/x-www-form-urlencoded', redactor, maxBytes: MAX_BODY_BYTES,
      });
      return { shape, coverage: requestBodyCoverageOf(shape) };
    }
    const rawList = Array.isArray(requestBody.raw) ? requestBody.raw : [];
    if (!rawList.length) return { shape: null, coverage: 'none' };
    if (rawList.some((item) => item && item.file)) {
      const size = rawList.reduce((n, item) => n + (item && item.file ? Number(item.file.size) || 0 : 0), 0);
      const shape = { contentType: 'multipart/form-data', kind: 'binary', bytes: size, summary: `multipart/form-data · ${size} bytes` };
      return { shape, coverage: 'binary' };
    }
    const chunks = [];
    let bytes = 0;
    for (const item of rawList.slice(0, 50)) {
      const b = item && item.bytes;
      if (!b) continue;
      const u8 = b instanceof Uint8Array
        ? b
        : ArrayBuffer.isView(b)
          ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
          : b instanceof ArrayBuffer ? new Uint8Array(b) : null;
      if (!u8) continue;
      bytes += u8.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        const shape = { contentType: null, kind: 'too-large', bytes, summary: `request body · ${bytes} bytes`, truncated: true };
        return { shape, coverage: 'too-large' };
      }
      chunks.push(u8);
    }
    if (!chunks.length) return { shape: null, coverage: 'none' };
    let text;
    try {
      const all = new Uint8Array(bytes);
      let off = 0;
      for (const chunk of chunks) { all.set(chunk, off); off += chunk.byteLength; }
      text = new TextDecoder().decode(all);
    } catch {
      const shape = { contentType: null, kind: 'binary', bytes, summary: `request body · ${bytes} bytes` };
      return { shape, coverage: 'binary' };
    }
    const trimmed = text.trim();
    let ct = '';
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) ct = 'application/json';
    else if (/^[^=&\s]+=[^&]*(?:&[^=&\s]+=[^&]*)*$/.test(trimmed)) ct = 'application/x-www-form-urlencoded';
    const shape = describeRequestBody(text, { contentType: ct, redactor, maxBytes: MAX_BODY_BYTES });
    return { shape, coverage: requestBodyCoverageOf(shape) };
  }

  _emitNetwork(entry) {
    if (!this._pending.has(entry.requestId)) return;
    this._pending.delete(entry.requestId);
    const obs = this._buildNetworkObservation(entry, false);
    if (!this._adoptPageOnly(entry, obs)) this._observations.push(obs);
    this._touch();
  }

  // 页面世界记录先到：网络层完成时并入同一条（需同一标签页、同 method+URL、时间窗内）。
  _adoptPageOnly(entry, obs) {
    for (let i = this._observations.length - 1; i >= 0; i -= 1) {
      const po = this._observations[i];
      if (!po.meta.pageOnly) continue;
      if (po.meta.tabId !== entry.tabId) continue;
      const pt = po.timeline;
      if (pt.method !== entry.method || pt.url !== entry.url) continue;
      if (Math.abs((po.meta.startedAtMs || 0) - entry.startedAtMs) > L2_MATCH_WINDOW_MS) continue;
      const pd = po.detail;
      const t = obs.timeline;
      const d = obs.detail;
      const hadNetShape = !!(d.requestBody || d.responseBody);
      let l2Used = false;
      if (!d.responseBody && pd.responseBody) {
        d.responseBody = pd.responseBody;
        t.coverage = { ...t.coverage, responseBody: pt.coverage.responseBody };
        l2Used = true;
      }
      if (pt.coverage?.responseBody === 'stream') t.coverage = { ...t.coverage, responseBody: 'stream' };
      if (!d.requestBody && pd.requestBody) {
        d.requestBody = pd.requestBody;
        t.coverage = { ...t.coverage, requestBody: pt.coverage.requestBody };
        l2Used = true;
      }
      if (Object.keys(d.responseHeaders || {}).length === 0 && Object.keys(pd.responseHeaders || {}).length > 0) {
        d.responseHeaders = { ...pd.responseHeaders };
      }
      if (Object.keys(d.requestHeaders || {}).length === 0 && Object.keys(pd.requestHeaders || {}).length > 0) {
        d.requestHeaders = { ...pd.requestHeaders };
      }
      if (t.status == null && pt.status != null) t.status = pt.status;
      if (t.durationMs == null && pt.durationMs != null) t.durationMs = pt.durationMs;
      if (!(Array.isArray(t.authHints) && t.authHints.length) && Array.isArray(pt.authHints) && pt.authHints.length) {
        t.authHints = pt.authHints;
      }
      if (pd.stream) d.stream = true;
      if (pt.resourceType && (t.resourceType === 'xmlhttprequest' || t.resourceType === 'other')) {
        t.resourceType = pt.resourceType;
      }
      if (l2Used) t.shapeSource = hadNetShape ? MIXED_SHAPE_SOURCE : PAGE_SHAPE_SOURCE;
      obs.meta = { startedAtMs: entry.startedAtMs, mergedL2: true, pageOnly: false, tabId: entry.tabId };
      this._observations[i] = obs;
      return true;
    }
    return false;
  }

  _buildNetworkObservation(entry, pending) {
    const l2 = entry.l2;
    const reqBody = entry.requestBody ?? (l2 ? l2.requestBody : null);
    const reqCov = entry.requestBodyCoverage ?? (l2 ? l2.requestBodyCoverage : null) ?? (reqBody ? requestBodyCoverageOf(reqBody) : 'none');
    const respBody = entry.responseBody ?? (l2 ? l2.responseBody : null);
    const stream = entry.stream || !!(l2 && l2.stream);
    let respCov = entry.responseBodyCoverage ?? (l2 ? l2.responseBodyCoverage : null) ?? (respBody ? responseBodyCoverageOf(respBody) : null);
    if (!respCov) {
      if (respBody) respCov = responseBodyCoverageOf(respBody);
      else if (pending) respCov = 'pending';
      else if (stream) respCov = 'stream';
      else if (entry.error) respCov = 'error';
      else respCov = 'none';
    }
    const l2UsedReq = !entry.requestBody && !!(l2 && l2.requestBody);
    const l2UsedResp = !entry.responseBody && !!(l2 && l2.responseBody);
    const hasNetShape = !!entry.requestBody;
    const hasL2Shape = l2UsedReq || l2UsedResp;
    let shapeSource = NETWORK_SHAPE_SOURCE;
    if (hasNetShape && hasL2Shape) shapeSource = MIXED_SHAPE_SOURCE;
    else if (hasL2Shape) shapeSource = PAGE_SHAPE_SOURCE;
    const hasReqHeaders = Object.keys(entry.requestHeaders || {}).length > 0;
    const hasRespHeaders = Object.keys(entry.responseHeaders || {}).length > 0;
    const requestHeaders = hasReqHeaders ? entry.requestHeaders : (l2 && l2.requestHeaders ? l2.requestHeaders : entry.requestHeaders);
    const responseHeaders = hasRespHeaders ? entry.responseHeaders : (l2 && l2.responseHeaders ? l2.responseHeaders : entry.responseHeaders);
    const status = entry.status ?? (l2 && l2.status !== undefined ? l2.status : null);
    const durationMs = entry.durationMs ?? (l2 && l2.durationMs !== undefined ? l2.durationMs : null);
    const authHints = entry.authHints.length ? entry.authHints : (l2 && l2.authHints ? l2.authHints : []);
    const obs = finalizeRequestObservation({
      api: entry.api,
      resourceType: entry.resourceType,
      method: entry.method,
      url: entry.url,
      urlTemplate: entry.urlTemplate,
      sameOrigin: entry.sameOrigin,
      tab: entry.tabId,
      frame: entry.frameId,
      status,
      durationMs,
      redirects: entry.redirects,
      authHints,
      requestHeaders,
      responseHeaders,
      requestBody: reqBody,
      requestBodyCoverage: reqCov,
      responseBody: respBody,
      responseBodyCoverage: respCov,
      error: entry.error,
      finalUrl: entry.finalUrl,
      shapeSource,
      scope: 'dev-session-network',
      stream,
    });
    return {
      timeline: obs.timeline,
      detail: obs.detail,
      meta: { startedAtMs: entry.startedAtMs, mergedL2: !!l2, pageOnly: false, tabId: entry.tabId },
    };
  }

  // ---- 页面 HTML 快照（按标签页）----

  async _refreshPage(tabId, which) {
    const s = this._session;
    const tab = this._findTab(tabId);
    if (!s || !tab || !this._redactor || !this._recording) return;
    let snap = null;
    try {
      const fn = typeof this.pageSnapshot === 'function' ? this.pageSnapshot : capturePageSnapshot;
      const out = await this.api.scripting.executeScript({ target: { tabId }, func: fn });
      const first = Array.isArray(out) ? out[0] : out;
      if (first && first.error) throw new Error(String(first.error.message || first.error));
      const res = first && typeof first === 'object' && 'result' in first ? first.result : first;
      if (res && typeof res === 'object' && typeof res.html === 'string') snap = res;
    } catch (e) {
      this._gaps.add(CAPTURE_GAPS.pageCaptureFailed);
      this.logger(`dev-capture page snapshot failed: ${e?.message ?? e}`);
      return;
    }
    if (!this._session || this._session.id !== s.id) return;
    if (!this._recording) return;
    if (!snap) { this._gaps.add(CAPTURE_GAPS.pageCaptureFailed); return; }
    const url = String(snap.url || '');
    const origin = devOriginOf(url);
    if (!origin) return; // 非 http(s) 页面不记录
    if (this.isExcluded(url)) return; // 排除列表命中的地址不记录
    const liveTab = this._findTab(tabId);
    if (liveTab) {
      liveTab.url = url;
      liveTab.origin = origin;
    }
    let html = redactHtml(String(snap.html), this._redactor);
    let truncated = false;
    if (html.length > MAX_PAGE_HTML_CHARS) {
      html = html.slice(0, MAX_PAGE_HTML_CHARS);
      truncated = true;
      this._gaps.add(CAPTURE_GAPS.pageSnapshotLimit);
    }
    const page = {
      tabId,
      url,
      title: redactText(String(snap.title || '').slice(0, 500), this._redactor),
      readyState: snap.readyState ? String(snap.readyState).slice(0, 32) : null,
      visibilityState: snap.visibilityState ? String(snap.visibilityState).slice(0, 32) : null,
      html,
      truncated,
      capturedAt: new Date(this.now()).toISOString(),
    };
    let slot = this._pages.get(tabId);
    if (!slot) {
      slot = { initial: null, final: null };
      this._pages.set(tabId, slot);
    }
    slot[which] = page;
    this._touch();
  }

  // 冻结前实时补抓所有绑定标签的顶层页面，保证 final 快照反映当前 DOM（SPA 也能拿到最新）
  async refreshFinal() {
    if (!this._session) return;
    const tabIds = this._session.tabs.map((t) => t.tabId);
    for (const tabId of tabIds) {
      try {
        await this._refreshPage(tabId, 'final');
      } catch (e) {
        this.logger(`dev-capture final snapshot failed: ${e?.message ?? e}`);
      }
    }
  }

  // ---- L2 注入与消息处理（按标签页）----

  _l2Result(out, label) {
    const first = Array.isArray(out) ? out[0] : out;
    if (!first || typeof first !== 'object') throw new Error(`${label} injection failed: no result`);
    if (first.error) throw new Error(`${label} injection failed: ${first.error.message || first.error}`);
    const res = 'result' in first ? first.result : first;
    if (res !== true) throw new Error(`${label} injection failed`);
    return true;
  }

  async _ensureL2(tabId) {
    const s = this._session;
    if (!s) return;
    const tab = this._findTab(tabId);
    if (!tab) return;
    const prev = this._l2ByTab.get(tabId);
    if (!this._l2Enabled) {
      this._l2ByTab.set(tabId, { status: 'disabled', reason: null });
      return;
    }
    if (!this._recording) return;
    if (!tab.origin && !devOriginOf(tab.url)) return; // 非 http(s) 页面暂不注入，等导航后再试（ADR-0032）
    if (tab.origin && this.isExcluded(tab.url)) {
      this._l2ByTab.set(tabId, { status: 'disabled', reason: null });
      return;
    }
    if (!this.api || !this.api.scripting || typeof this.api.scripting.executeScript !== 'function') {
      this._l2ByTab.set(tabId, { status: 'failed', reason: 'scripting unavailable' });
      this._touch();
      return;
    }
    try {
      const bridgeOut = await this.api.scripting.executeScript({
        target: { tabId }, func: devL2Bridge, args: [this._token],
      });
      if (!this._session || this._session.id !== s.id) return;
      this._l2Result(bridgeOut, 'L2 bridge');
      const mainOut = await this.api.scripting.executeScript({
        target: { tabId }, world: 'MAIN', func: installPageL2, args: [this._token],
      });
      if (!this._session || this._session.id !== s.id) return;
      this._l2Result(mainOut, 'L2 main-world');
      this._l2ByTab.set(tabId, { status: 'active', reason: null });
      this._touch();
    } catch (e) {
      if (!this._session || this._session.id !== s.id) return;
      const reason = redactText(String(e?.message ?? e), this._redactor).slice(0, 300);
      this._l2ByTab.set(tabId, { status: 'failed', reason });
      this._touch();
      if (!prev || prev.status !== 'failed') this.logger(`dev-capture L2 injection failed (degraded): ${reason}`);
    }
  }

  async _restoreL2(tabId) {
    const s = this._session;
    if (!s || !this._l2Enabled) return;
    if (!this.api || !this.api.scripting || typeof this.api.scripting.executeScript !== 'function') return;
    try {
      await this.api.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: stopPageL2 });
    } catch { /* 页面已关/已离开：旧文档随导航销毁 */ }
    try {
      await this.api.scripting.executeScript({ target: { tabId }, func: cleanupDevL2Bridge });
    } catch { /* ignore */ }
  }

  // 聚合 L2 状态：任一标签 active 即 active；否则有 failed 报 failed；全部被排除/关闭才是 disabled
  _l2Status() {
    if (!this._l2Enabled) return 'disabled';
    const statuses = [...this._l2ByTab.values()].map((x) => x.status);
    if (statuses.includes('active')) return 'active';
    if (statuses.includes('failed')) return 'failed';
    if (statuses.length > 0 && statuses.every((s) => s === 'disabled')) return 'disabled';
    if (statuses.includes('pending')) return 'pending';
    return this._session && this._session.tabs.length > 0 ? 'pending' : 'idle';
  }

  _l2Reason() {
    for (const entry of this._l2ByTab.values()) {
      if (entry.status === 'failed' && entry.reason) return entry.reason;
    }
    return null;
  }

  async handleL2Message(msg, sender) {
    if (!msg || msg.type !== 'dev_session_l2' || typeof msg.token !== 'string' || !msg.record || typeof msg.record !== 'object') {
      return { ok: false };
    }
    if (!this._session) await this._wake();
    const s = this._session;
    if (!s || !this._redactor || !this._l2Enabled || msg.token !== this._token) return { ok: false };
    const tabId = sender && sender.tab ? sender.tab.id : undefined;
    if (typeof tabId !== 'number' || !this._findTab(tabId)) return { ok: false };
    if (sender && sender.frameId !== undefined && sender.frameId !== 0) return { ok: false };
    try {
      this._applyL2Record(msg.record, tabId);
    } catch (e) {
      this.logger(`dev-capture L2 record failed: ${e?.message ?? e}`);
      return { ok: false };
    }
    return { ok: true };
  }

  _describeL2Response(record, status) {
    const raw = sanitizeL2ResponseBody(record.responseBody);
    if (!raw) return null;
    const shape = describeCapturedResponseBody(raw, { status, redactor: this._redactor, maxBytes: Number.POSITIVE_INFINITY });
    if (raw.kind === 'response-text') {
      const text = redactStructuredText(raw.text, raw.contentType, this._redactor);
      if (shape) {
        shape.text = text;
        if (Number.isFinite(raw.bytes)) shape.bytes = raw.bytes;
        return shape;
      }
      return { contentType: raw.contentType || null, kind: 'text', bytes: Number.isFinite(raw.bytes) ? raw.bytes : text.length, text };
    }
    return shape;
  }

  _applyL2Record(record, tabId) {
    if (!this._recording) return;
    const api = L2_APIS.includes(record.api) ? record.api : null;
    if (!api) return;
    const tab = this._findTab(tabId);
    if (!tab) return;
    const redactor = this._redactor;
    const method = String(record.method || 'GET').trim().toUpperCase().slice(0, 16) || 'GET';
    const rawUrl = typeof record.url === 'string' ? record.url.slice(0, 8192) : '';
    let absUrl = null;
    try {
      const u = new URL(rawUrl, tab.url || tab.origin || undefined);
      if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:') absUrl = u.href;
    } catch { absUrl = null; }
    if (!absUrl) return;
    if (this.isExcluded(absUrl)) return; // 排除列表命中的地址不记录
    const origin = captureOriginOf(absUrl);
    const sameOrigin = !!(tab.origin && origin === tab.origin);
    const url = redactUrl(absUrl, redactor);
    const urlTemplate = this._template(absUrl);
    const requestHeaders = redactHeaderRecord(record.requestHeaders, redactor);
    const responseHeaders = redactHeaderRecord(record.responseHeaders, redactor);
    const authHints = authHintsFrom(requestHeaders);
    const reqBody = describeCapturedRequestBody(sanitizeL2RequestBody(record.requestBody), {
      contentType: headerContentType(requestHeaders), redactor,
    });
    const status = Number.isFinite(record.status) ? Math.round(record.status) : null;
    const respBody = this._describeL2Response(record, status);
    let respCov;
    if (respBody) respCov = responseBodyCoverageOf(respBody);
    else if (record.coverage && typeof record.coverage.responseBody === 'string'
      && ALLOWED_COVERAGE_FALLBACKS.has(record.coverage.responseBody)) respCov = record.coverage.responseBody;
    else respCov = 'none';
    const reqCov = reqBody
      ? requestBodyCoverageOf(reqBody)
      : (record.requestBody && record.requestBody.kind === 'too-large' ? 'too-large' : 'none');
    let error = null;
    if (record.error && typeof record.error === 'object') {
      error = {
        name: String(record.error.name || 'Error').slice(0, 80),
        message: redactText(String(record.error.message ?? '').slice(0, 1000), redactor),
      };
    }
    const finalUrl = typeof record.finalUrl === 'string' && record.finalUrl
      ? redactUrl(record.finalUrl.slice(0, 8192), redactor) : null;
    const redirects = Number.isFinite(record.redirects) ? Math.min(50, Math.max(0, Math.round(record.redirects))) : 0;
    const durationMs = Number.isFinite(record.durationMs) ? Math.max(0, Math.round(record.durationMs)) : null;
    const startedAtMs = Number.isFinite(record.startedAt)
      ? Math.max(0, Math.min(record.startedAt, this.now() + 60_000))
      : (durationMs !== null ? this.now() - durationMs : this.now());
    const l2Payload = {
      api,
      requestHeaders,
      responseHeaders,
      status,
      durationMs,
      requestBody: reqBody,
      requestBodyCoverage: reqCov,
      responseBody: respBody,
      responseBodyCoverage: respCov,
      authHints,
      stream: api === 'websocket' || api === 'eventsource',
    };
    // 合并到同标签、同 method+URL、时间窗内的网络层在途/已完成条目；重复上报直接忽略
    for (const entry of this._pending.values()) {
      if (entry.tabId !== tabId) continue;
      if (entry.method !== method || entry.url !== url) continue;
      if (Math.abs((entry.startedAtMs || 0) - startedAtMs) > L2_MATCH_WINDOW_MS) continue;
      if (entry.l2) return;
      entry.l2 = l2Payload;
      if ((api === 'fetch' || api === 'eventsource') && entry.resourceType === 'xmlhttprequest') {
        entry.api = api;
        entry.resourceType = api;
      }
      if (l2Payload.stream) entry.stream = true;
      this._touch();
      return;
    }
    for (let i = this._observations.length - 1; i >= 0; i -= 1) {
      const obs = this._observations[i];
      const t = obs.timeline;
      if ((obs.meta.tabId ?? t.tab) !== tabId) continue;
      if (t.method !== method || t.url !== url) continue;
      if (Math.abs((obs.meta.startedAtMs || 0) - startedAtMs) > L2_MATCH_WINDOW_MS) continue;
      if (obs.meta.mergedL2 || obs.meta.pageOnly) return;
      this._mergeL2IntoObservation(obs, l2Payload);
      this._touch();
      return;
    }
    // 没有网络层条目（未授权/Service Worker 合成响应等）：作为页面世界条目记录
    const obs = finalizeRequestObservation({
      api,
      resourceType: api,
      method,
      url,
      urlTemplate,
      sameOrigin,
      tab: tabId,
      frame: 0,
      status,
      durationMs,
      redirects,
      authHints,
      requestHeaders,
      responseHeaders,
      requestBody: reqBody,
      requestBodyCoverage: reqCov,
      responseBody: respBody,
      responseBodyCoverage: respCov,
      error,
      finalUrl,
      shapeSource: PAGE_SHAPE_SOURCE,
      scope: 'dev-session-page',
      stream: api === 'websocket' || api === 'eventsource',
    });
    this._observations.push({
      timeline: obs.timeline,
      detail: obs.detail,
      meta: { startedAtMs, mergedL2: true, pageOnly: true, tabId },
    });
    this._touch();
  }

  _mergeL2IntoObservation(obs, l2) {
    const t = obs.timeline;
    const d = obs.detail;
    const hadNetShape = !!(d.requestBody || d.responseBody);
    let l2Used = false;
    if (!d.responseBody && l2.responseBody) {
      d.responseBody = l2.responseBody;
      t.coverage = { ...t.coverage, responseBody: l2.responseBodyCoverage };
      l2Used = true;
    }
    if (!d.requestBody && l2.requestBody) {
      d.requestBody = l2.requestBody;
      t.coverage = { ...t.coverage, requestBody: l2.requestBodyCoverage };
      l2Used = true;
    }
    if (l2.responseHeaders && Object.keys(l2.responseHeaders).length > 0
      && Object.keys(d.responseHeaders || {}).length === 0) {
      d.responseHeaders = { ...l2.responseHeaders };
    }
    if (l2.requestHeaders && Object.keys(l2.requestHeaders).length > 0
      && Object.keys(d.requestHeaders || {}).length === 0) {
      d.requestHeaders = { ...l2.requestHeaders };
    }
    if (t.status == null && l2.status != null) t.status = l2.status;
    if (t.durationMs == null && l2.durationMs != null) t.durationMs = l2.durationMs;
    if ((l2.api === 'fetch' || l2.api === 'eventsource') && t.resourceType === 'xmlhttprequest') {
      t.resourceType = l2.api;
    }
    if (!d.responseBody && l2.responseBodyCoverage === 'stream') {
      t.coverage = { ...t.coverage, responseBody: 'stream' };
    }
    if (l2.stream) d.stream = true;
    const hasReqHints = Array.isArray(t.authHints) && t.authHints.length > 0;
    const l2HasHints = !!(l2.authHints && l2.authHints.length);
    const l2HasExtra = l2HasHints || l2.stream === true
      || Object.keys(l2.responseHeaders || {}).length > 0
      || Object.keys(l2.requestHeaders || {}).length > 0
      || l2.status != null;
    if (!hasReqHints && l2HasHints) t.authHints = l2.authHints;
    if (l2Used || l2HasExtra) {
      if (l2Used) t.shapeSource = hadNetShape ? MIXED_SHAPE_SOURCE : PAGE_SHAPE_SOURCE;
      obs.meta.mergedL2 = true;
    }
  }

  // ---- 多标签：增删改 ----

  async addTab(tabId, { url = '', origin = null } = {}) {
    const s = this._session;
    if (!s) return false;
    if (this._findTab(tabId)) return true;
    s.tabs.push({ tabId, origin: origin ?? devOriginOf(url), url });
    await this._refreshPage(tabId, 'initial');
    await this._ensureL2(tabId);
    await this._flush();
    return true;
  }

  updateTab(tabId, { url, origin } = {}) {
    const tab = this._findTab(tabId);
    if (!tab) return;
    if (typeof url === 'string') tab.url = url;
    const nextOrigin = origin !== undefined ? origin : devOriginOf(tab.url);
    tab.origin = nextOrigin ?? tab.origin;
  }

  async removeTab(tabId) {
    const s = this._session;
    if (!s) return;
    const idx = s.tabs.findIndex((t) => t.tabId === tabId);
    if (idx < 0) return;
    if (this._l2Enabled && this._recording) await this._restoreL2(tabId);
    s.tabs.splice(idx, 1);
    this._l2ByTab.delete(tabId);
    this._touch();
  }

  // ---- 生命周期 ----

  _sessionFrom(session) {
    return {
      id: session.id,
      tabs: tabsFromSession(session),
      startedAt: Number.isFinite(session.startedAt) ? session.startedAt : this.now(),
      netAuthorized: session.netAuthorized === true,
    };
  }

  async start(session, { l2Enabled = true } = {}) {
    if (!session) return;
    this._resetState();
    this._stopped = false;
    this._session = this._sessionFrom(session);
    this._token = newToken();
    this._redactor = new Redactor();
    this._netAuthorized = this._session.netAuthorized;
    this._l2Enabled = l2Enabled !== false;
    for (const tab of this._session.tabs) this._l2ByTab.set(tab.tabId, { status: this._l2Enabled ? 'pending' : 'disabled', reason: null });
    this.registerNetwork();
    for (const tab of this._session.tabs) {
      if (!tab.origin && !devOriginOf(tab.url)) continue; // 非 http(s) 标签页等待导航后再采集（ADR-0032）
      await this._refreshPage(tab.tabId, 'initial');
      await this._ensureL2(tab.tabId);
    }
    await this._flush();
  }

  async resume(session) {
    if (!session) return;
    if (this._session && this._session.id === session.id) {
      this._session.netAuthorized = session.netAuthorized === true;
      this._netAuthorized = this._session.netAuthorized;
      return;
    }
    this._resetState();
    this._stopped = false;
    this._session = this._sessionFrom(session);
    this.registerNetwork();
    const payload = await this._readArea();
    if (payload && payload.version === DEV_CAPTURE_VERSION && payload.sessionId === session.id && typeof payload.token === 'string') {
      this._token = payload.token;
      this._l2Enabled = payload.l2Enabled !== false;
      this._l2ByTab = new Map();
      const storedL2 = payload.l2ByTab && typeof payload.l2ByTab === 'object' ? payload.l2ByTab : {};
      for (const tab of this._session.tabs) {
        const st = storedL2[String(tab.tabId)];
        this._l2ByTab.set(tab.tabId, {
          status: st && typeof st.status === 'string' ? st.status : (this._l2Enabled ? 'pending' : 'disabled'),
          reason: st && typeof st.reason === 'string' ? st.reason : null,
        });
      }
      const storedPages = payload.pages && typeof payload.pages === 'object' ? payload.pages : {};
      this._pages = new Map();
      for (const [key, slot] of Object.entries(storedPages)) {
        const tabId = Number(key);
        if (!Number.isInteger(tabId) || !slot || typeof slot !== 'object') continue;
        const initial = sanitizeStoredPage(slot.initial);
        const final = sanitizeStoredPage(slot.final);
        if (initial || final) this._pages.set(tabId, { initial: initial || final, final: final || null });
      }
      this._observations = Array.isArray(payload.observations)
        ? payload.observations.filter(isStoredObservation).map((obs) => ({
            timeline: obs.timeline,
            detail: obs.detail,
            meta: {
              startedAtMs: Number.isFinite(obs.meta?.startedAtMs) ? obs.meta.startedAtMs : this.now(),
              mergedL2: obs.meta?.mergedL2 === true,
              pageOnly: obs.meta?.pageOnly === true,
              tabId: Number.isInteger(obs.meta?.tabId) ? obs.meta.tabId : (Number.isInteger(obs.timeline?.tab) ? obs.timeline.tab : null),
            },
          }))
        : [];
      this._seq = Number.isFinite(payload.seq) ? payload.seq : this._observations.length;
      this._gaps = new Set(Array.isArray(payload.gaps) ? payload.gaps.filter((g) => typeof g === 'string') : []);
      this._redactor = new Redactor({ startAt: Number(payload.maxTag) || 0 });
      this._netAuthorized = this._session.netAuthorized;
      this._storageFailed = false;
      this._storageError = null;
      this._dirty = false;
      return;
    }
    // 没有可用缓冲（storage 不可用等）：重新采集页面与注入
    this._token = newToken();
    this._redactor = new Redactor();
    this._netAuthorized = this._session.netAuthorized;
    this._l2Enabled = this.l2EnabledDefault;
    this._l2ByTab = new Map();
    for (const tab of this._session.tabs) {
      this._l2ByTab.set(tab.tabId, { status: this._l2Enabled ? 'pending' : 'disabled', reason: null });
    }
    this._pages = new Map();
    this._observations = [];
    this._gaps = new Set();
    this._seq = 0;
    for (const tab of this._session.tabs) {
      if (!tab.origin && !devOriginOf(tab.url)) continue; // 非 http(s) 标签页等待导航后再采集（ADR-0032）
      await this._refreshPage(tab.tabId, 'initial');
      await this._ensureL2(tab.tabId);
    }
    await this._flush();
  }

  async onTabComplete(session, tabId = null) {
    if (!session || !this._session || this._session.id !== session.id) return;
    const targets = Number.isInteger(tabId)
      ? [tabId]
      : (session.tabId !== undefined ? [session.tabId] : this._session.tabs.map((t) => t.tabId));
    for (const id of targets) {
      const tab = this._findTab(id);
      if (!tab || (!tab.origin && !devOriginOf(tab.url))) continue; // 非 http(s) 页面不采集（ADR-0032）
      if (this._l2Enabled) await this._ensureL2(id);
      await this._refreshPage(id, 'final');
    }
  }

  async stop(reason = 'stopped') {
    const tabIds = this._session ? this._session.tabs.map((t) => t.tabId) : [];
    const had = !!this._session;
    if (had && reason !== 'tab_closed') {
      for (const tabId of tabIds) {
        try { await this._restoreL2(tabId); } catch { /* ignore */ }
      }
    }
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    if (this._flushing) {
      try { await this._flushing; } catch { /* ignore */ }
    }
    await this._removeArea();
    this._resetState();
    this._stopped = true;
    this._wakeChecked = true;
    return { tabIds, had };
  }

  // ---- 序列化 / 存储 ----

  _touch() {
    if (!this._session) return;
    this._dirty = true;
    this._revision += 1;
    if (!this._recording) return;
    this._scheduleFlush();
  }

  revision() {
    return this._session ? this._revision : 0;
  }

  _scheduleFlush() {
    if (!this._session || !this.area || !this._recording) return;
    if (this._flushTimer) return;
    const timer = setTimeout(() => {
      this._flushTimer = null;
      this._flush().catch(() => {});
    }, this.flushDelayMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    this._flushTimer = timer;
  }

  async _flush() {
    if (!this._session || !this._recording) return;
    if (this._flushing) {
      await this._flushing.catch(() => {});
      if (this._dirty && this._session && this._recording) {
        this._dirty = false;
        await this._writeArea(this._serialize());
      }
      return;
    }
    this._dirty = false;
    this._flushing = this._writeArea(this._serialize());
    try {
      await this._flushing;
    } catch { /* _writeArea 已处理 */ } finally {
      this._flushing = null;
    }
    if (this._dirty && this._session && this._recording) this._scheduleFlush();
  }

  _serialize() {
    const pages = {};
    for (const [tabId, slot] of this._pages.entries()) pages[String(tabId)] = slot;
    const l2ByTab = {};
    for (const [tabId, st] of this._l2ByTab.entries()) l2ByTab[String(tabId)] = st;
    return {
      version: DEV_CAPTURE_VERSION,
      sessionId: this._session.id,
      token: this._token,
      updatedAt: new Date(this.now()).toISOString(),
      l2Enabled: this._l2Enabled,
      l2ByTab,
      gaps: [...this._gaps],
      pages,
      observations: this._observations.map((obs) => ({ timeline: obs.timeline, detail: obs.detail, meta: obs.meta })),
      seq: this._seq,
      maxTag: this._redactor ? this._redactor.maxTag : 0,
    };
  }

  async _writeArea(payload) {
    if (!this.area) return;
    try {
      await this.area.set({ [DEV_CAPTURE_KEY]: payload });
      if (this._storageFailed) {
        this._storageFailed = false;
        this._storageError = null;
      }
    } catch (e) {
      const first = !this._storageFailed;
      this._storageFailed = true;
      this._storageError = String(e?.message ?? e).slice(0, 300);
      // 配额写满：停止记录（保留内存中已有观测供用户手动冻结），不自动冻结入队
      this._recording = false;
      this._stopReason = 'storage-limit';
      this._dirty = false;
      if (first) this.logger(`dev-capture storage write failed (recording stopped, kept in memory): ${this._storageError}`);
    }
  }

  async _readArea() {
    if (!this.area) return null;
    try {
      const res = await this.area.get(DEV_CAPTURE_KEY);
      return res && res[DEV_CAPTURE_KEY] ? res[DEV_CAPTURE_KEY] : null;
    } catch (e) {
      this.logger(`dev-capture storage read failed: ${e?.message ?? e}`);
      return null;
    }
  }

  async _removeArea() {
    if (!this.area) return;
    try {
      await this.area.remove(DEV_CAPTURE_KEY);
    } catch (e) {
      this.logger(`dev-capture storage remove failed: ${e?.message ?? e}`);
    }
  }

  // ---- 清单/信封与状态 ----

  _gapsNow() {
    const gaps = new Set(this._gaps);
    if (this._netAuthorized) {
      if (!this._networkRegistered) gaps.add(CAPTURE_GAPS.networkUnavailable);
      if (this._headersFallback) gaps.add(CAPTURE_GAPS.extraHeadersFallback);
      gaps.add(CAPTURE_GAPS.serviceWorker);
      gaps.add(CAPTURE_GAPS.subframeBody);
      gaps.add(CAPTURE_GAPS.navigationBody);
    } else {
      gaps.add(CAPTURE_GAPS.networkUnauthorized);
    }
    if (this._l2Enabled) {
      const l2Status = this._l2Status();
      if (l2Status === 'failed') {
        gaps.add(CAPTURE_GAPS.l2Failed);
        gaps.add(CAPTURE_GAPS.responseBody);
      } else {
        if (l2Status !== 'active') gaps.add(CAPTURE_GAPS.responseBody);
        gaps.add(CAPTURE_GAPS.streams);
        gaps.add(CAPTURE_GAPS.beforeInjection);
        if (!this._netAuthorized) gaps.add(CAPTURE_GAPS.otherApis);
      }
    } else {
      gaps.add(CAPTURE_GAPS.l2Disabled);
      gaps.add(CAPTURE_GAPS.responseBody);
    }
    if (this._storageFailed) gaps.add(CAPTURE_GAPS.storageLimit);
    return [...gaps];
  }

  _coverageNow() {
    const cov = ['page.renderedHtml'];
    if (this._netAuthorized && this._networkRegistered) {
      cov.push('request.network', 'request.headers', 'request.requestBodyShape');
    }
    if (this._l2Enabled && this._l2Status() === 'active') {
      cov.push('request.pageWorld', 'request.responseBodyShape', 'request.responseBodyText');
    }
    return cov;
  }

  _pageCount() {
    let n = 0;
    for (const slot of this._pages.values()) {
      if (slot.initial) n += 1;
      if (slot.final) n += 1;
      else if (slot.initial) n += 1;
    }
    return n;
  }

  // 业务请求计数（xhr/fetch，不含静态资源与 WebSocket/EventSource）；未完成请求同样计入
  _businessRequestCount() {
    let n = 0;
    for (const obs of this._observations) {
      const t = String(obs?.timeline?.resourceType ?? '').toLowerCase();
      if (t === 'xhr' || t === 'fetch' || t === 'xmlhttprequest') n += 1;
    }
    for (const entry of this._pending.values()) {
      if (entry.api === 'xhr' || entry.api === 'fetch') n += 1;
    }
    return n;
  }

  _metaOrigins() {
    const origins = [];
    const seen = new Set();
    const push = (o) => {
      if (!o || seen.has(o)) return;
      seen.add(o);
      origins.push(o);
    };
    if (this._session) for (const tab of this._session.tabs) push(tab.origin);
    for (const obs of this._observations) push(captureOriginOf(obs.timeline?.url));
    for (const slot of this._pages.values()) {
      if (slot.initial) push(devOriginOf(slot.initial.url));
      if (slot.final) push(devOriginOf(slot.final.url));
    }
    return origins;
  }

  // 生成 ObservationLog 信封与全部条目详情（供冻结快照/交付或测试）。
  // endedAt 仅冻结交付时传入（结束采集的时刻）；活跃会话拉取保持 endedAt=null。
  snapshot({ endedAt = null } = {}) {
    if (!this._session || !this._redactor) return null;
    const s = this._session;
    const origins = this._metaOrigins();
    const tabsMeta = s.tabs.map((t) => ({
      tab: t.tabId,
      origin: t.origin ?? null,
      url: t.url ? redactUrl(t.url, this._redactor) : '',
    }));
    const log = new ObservationLog({
      browser: this.browser,
      origin: tabsMeta[0]?.origin ?? origins[0] ?? null,
      origins,
      tabs: tabsMeta,
      startedAt: new Date(s.startedAt).toISOString(),
      layers: ['page', 'request'],
      coverage: this._coverageNow(),
      gaps: this._gapsNow(),
    });
    const addP = (page, phase) => {
      if (!page) return;
      log.addPage({
        phase,
        tab: Number.isInteger(page.tabId) ? page.tabId : undefined,
        url: page.url,
        title: page.title,
        readyState: page.readyState ?? null,
        visibilityState: page.visibilityState ?? null,
        html: page.html,
        capturedAt: page.capturedAt ?? null,
      });
    };
    for (const [tabId, slot] of this._pages.entries()) {
      const initial = slot.initial;
      const final = slot.final || slot.initial;
      if (initial) addP({ ...initial, tabId }, 'initial');
      if (final) addP({ ...final, tabId }, 'final');
    }
    for (const obs of this._observations) log.addRequest(obs.timeline, obs.detail);
    for (const entry of this._pending.values()) {
      const obs = this._buildNetworkObservation(entry, true);
      log.addRequest(obs.timeline, obs.detail);
    }
    const envelope = endedAt ? log.finish(endedAt) : log.envelope();
    return { envelope, details: log.exportDetails() };
  }

  status() {
    const active = !!this._session;
    const l2Status = active ? this._l2Status() : (this._l2Enabled ? 'idle' : 'disabled');
    const out = {
      active,
      l2Enabled: active ? this._l2Enabled : this.l2EnabledDefault,
      l2Status,
      requests: active ? this._observations.length + this._pending.size : 0,
      businessRequests: active ? this._businessRequestCount() : 0,
      pages: active ? this._pageCount() : 0,
      tabs: active ? this._session.tabs.length : 0,
      gaps: active ? this._gapsNow() : [],
      storageFailed: this._storageFailed,
      recording: active ? this._recording === true : false,
      stopped: active ? this._recording === false : false,
    };
    if (active && this._stopReason) out.stopReason = this._stopReason;
    const reason = active ? this._l2Reason() : null;
    if (active && reason) out.l2Reason = reason;
    if (active || this._networkRegistered || this._networkError || this._netAuthorized) {
      out.network = {
        authorized: !!this._netAuthorized,
        registered: this._networkRegistered,
        headersFallback: this._headersFallback,
      };
    }
    if (this._storageError) out.storageError = this._storageError;
    return out;
  }
}
