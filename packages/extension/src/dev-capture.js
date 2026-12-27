// 开发会话观测采集（P2.3，议题 #17 / #24 / ADR-0028）：
//   L0/L1：后台顶层容错注册的非阻塞 webRequest 监听器（元数据、头、请求体形状），
//          回调内按会话 tabId + 初始同源过滤并立即脱敏，原始报文不进缓冲/日志。
//   L2：经 scripting.executeScript 在页面主世界注入只读包装（fetch/XHR/WS/ES），
//       隔离世界桥把脱敏前的形状描述（文本有上限）转交后台立即脱敏；注入失败自动降级并记缺口。
//   页面：initial/final HTML 快照（redactHtml 后最多 512 KiB 字符）。
// 全部观测存入 storage.session 键 `devCapture`（合并/批量写入），配额写满或写入失败显式降级；
// 停止/结束即清空。缓冲只含已脱敏的条目，原始值不落缓冲，不写日志。
import { Redactor, redactHtml, redactUrl, redactHeaders, redactText } from './redact.js';
import { ObservationLog } from './envelope.js';
import {
  finalizeRequestObservation, describeCapturedRequestBody, describeCapturedResponseBody,
  deriveUrlTemplate, requestBodyCoverageOf, responseBodyCoverageOf,
  NETWORK_SHAPE_SOURCE, PAGE_SHAPE_SOURCE, MIXED_SHAPE_SOURCE,
} from './net-summary.js';
import { describeRequestBody, MAX_BODY_BYTES } from './shape.js';
import { devOriginOf } from './dev-session.js';

export const DEV_CAPTURE_KEY = 'devCapture';
export const DEV_CAPTURE_VERSION = 1;
export const MAX_PAGE_HTML_CHARS = 512 * 1024;
export const MAX_L2_TEXT_CHARS = 64 * 1024;
export const FLUSH_DELAY_MS = 250;
export const L2_MATCH_WINDOW_MS = 10_000;
export const L2_APIS = Object.freeze(['fetch', 'xhr', 'websocket', 'eventsource']);

export const CAPTURE_GAPS = Object.freeze({
  crossOrigin: 'request.cross-origin',
  networkUnauthorized: 'request.network-unauthorized',
  networkUnavailable: 'request.network-unavailable',
  extraHeadersFallback: 'request.extra-headers-unavailable',
  serviceWorker: 'request.service-worker',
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

const ALLOWED_COVERAGE_FALLBACKS = new Set(['stream', 'opaque', 'unavailable', 'error', 'pending', 'none']);

// 会话同源判定：http(s) 直接比较 origin；ws/wss 归一为 http/https 后比较 host:port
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
  const limit = MAX_L2_TEXT_CHARS;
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

function sanitizeL2ResponseBody(desc) {
  if (!desc || typeof desc !== 'object') return null;
  const limit = MAX_L2_TEXT_CHARS;
  switch (desc.kind) {
    case 'response-text': {
      const text = String(desc.text ?? '');
      return { kind: 'response-text', text: text.slice(0, limit), contentType: String(desc.contentType ?? '').slice(0, 128), bytes: Number.isFinite(desc.bytes) ? Math.max(0, desc.bytes) : undefined };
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
  return {
    url: page.url,
    title: typeof page.title === 'string' ? page.title : '',
    readyState: typeof page.readyState === 'string' ? page.readyState : null,
    visibilityState: typeof page.visibilityState === 'string' ? page.visibilityState : null,
    html: page.html,
    truncated: page.truncated === true,
  };
}

function isStoredObservation(obs) {
  return Boolean(obs && typeof obs === 'object' && obs.timeline && typeof obs.timeline === 'object' && obs.detail && typeof obs.detail === 'object');
}

// ---- 页面主世界 / 隔离世界注入函数（必须自包含，不能引用模块作用域）----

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

// 隔离世界桥：只转发来源为本窗口的 L2 消息，并带上本会话 token（页面无法直接拿到该 token）
export function devL2Bridge(token) {
  const W = globalThis;
  try { if (typeof W.__agentscriptDevL2BridgeOff === 'function') W.__agentscriptDevL2BridgeOff(); } catch (e) { /* ignore */ }
  const ext = W.browser ?? W.chrome;
  if (!ext || !ext.runtime || typeof ext.runtime.sendMessage !== 'function') return false;
  const onMessage = (event) => {
    if (event.source !== W) return;
    const data = event.data;
    if (!data || data.__agentscriptDevL2 !== true || data.token !== token) return;
    const record = data.record;
    if (!record || typeof record !== 'object') return;
    try {
      const ret = ext.runtime.sendMessage({ type: 'dev_session_l2', token, record });
      if (ret && typeof ret.catch === 'function') ret.catch(() => {});
    } catch (e) { /* ignore */ }
  };
  W.addEventListener('message', onMessage, true);
  W.__agentscriptDevL2BridgeOff = () => {
    try { W.removeEventListener('message', onMessage, true); } catch (e) { /* ignore */ }
    W.__agentscriptDevL2BridgeOff = null;
  };
  return true;
}

export function cleanupDevL2Bridge() {
  try {
    const off = globalThis.__agentscriptDevL2BridgeOff;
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
// 不修改原调用返回值与异常；包装失败不影响页面功能；页面可以检测或覆盖该包装。
export function installPageL2(token, maxTextChars) {
  const W = globalThis;
  let state = W.__agentscriptDevL2;
  if (state && state.installed === true) {
    // 旧会话停止后同一文档再开会话：复用外层包装，只切换 token（旧桥忽略新 token）
    try { state.token = token; } catch (e) { /* ignore */ }
    return true;
  }
  const limit = Number(maxTextChars) > 0 ? Number(maxTextChars) : 65536;
  const orig = {
    fetch: W.fetch,
    open: XMLHttpRequest.prototype.open,
    send: XMLHttpRequest.prototype.send,
    setRequestHeader: XMLHttpRequest.prototype.setRequestHeader,
    WS: W.WebSocket,
    ES: W.EventSource,
  };
  let active = true;
  const post = (record) => {
    if (!active) return;
    try {
      W.postMessage({ __agentscriptDevL2: true, token: state.token, record }, '*');
    } catch (e) { /* ignore */ }
  };
  const utf8Length = (text) => {
    try {
      if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
    } catch (e) { /* ignore */ }
    try { return unescape(encodeURIComponent(text)).length; } catch (e) { return String(text).length; }
  };
  const sameOrigin = (raw) => {
    try {
      const u = new URL(String(raw), location.href);
      let normalized;
      if (u.protocol === 'http:' || u.protocol === 'https:') normalized = u.origin;
      else if (u.protocol === 'ws:') normalized = `http://${u.host}`;
      else if (u.protocol === 'wss:') normalized = `https://${u.host}`;
      else return null;
      return normalized === location.origin ? u.href : null;
    } catch (e) { return null; }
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
        return bytes > limit ? { kind: 'too-large', bytes } : { kind: 'text', text: body };
      }
      if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
        const text = body.toString();
        const bytes = utf8Length(text);
        return bytes > limit ? { kind: 'too-large', bytes } : { kind: 'text', text };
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
            entries.push({ name: String(key), value: String(value).slice(0, limit) });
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
        return bytes > limit ? { kind: 'too-large', bytes } : { kind: 'text', text };
      }
      const text = String(body);
      const bytes = utf8Length(text);
      return bytes > limit ? { kind: 'too-large', bytes } : { kind: 'text', text };
    } catch (e) { return null; }
  };
  const describeRespText = (text, contentType) => {
    const str = typeof text === 'string' ? text : '';
    const bytes = utf8Length(str);
    if (bytes > limit) return { kind: 'too-large', bytes, contentType: contentType ? String(contentType).slice(0, 128) : undefined };
    return { kind: 'response-text', text: str, contentType: contentType ? String(contentType).slice(0, 128) : undefined, bytes };
  };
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
      const abs = sameOrigin(url);
      const startedAt = Date.now();
      const p = orig.fetch.apply(this, arguments);
      if (!abs) return p;
      Promise.resolve(p).then((res) => {
        try {
          const ct = res.headers ? res.headers.get('content-type') || '' : '';
          const respHeaders = headersToObject(res.headers);
          const base = {
            api: 'fetch', method, url: abs, status: res.status, startedAt, durationMs: Date.now() - startedAt,
            requestHeaders: reqHeaders, requestBody: reqBodyDesc, responseHeaders: respHeaders,
            redirected: res.redirected === true, finalUrl: res.url && res.url !== abs ? res.url : null,
          };
          const lenHeader = res.headers ? Number(res.headers.get('content-length')) : NaN;
          if (Number.isFinite(lenHeader) && lenHeader > limit) {
            post({ ...base, responseBody: { kind: 'response-summary', bytes: lenHeader, contentType: ct }, coverage: { responseBody: 'summary' } });
            return;
          }
          res.clone().text().then((text) => {
            const desc = describeRespText(text, ct);
            post({ ...base, responseBody: desc, coverage: { responseBody: desc.kind === 'too-large' ? 'too-large' : 'shape' } });
          }, () => {
            post({ ...base, coverage: { responseBody: 'unavailable' } });
          });
        } catch (e) {
          post({ api: 'fetch', method, url: abs, status: null, startedAt, durationMs: Date.now() - startedAt, requestHeaders: reqHeaders, requestBody: reqBodyDesc, error: { name: 'Error', message: String(e && e.message || e) } });
        }
      }, (err) => {
        post({
          api: 'fetch', method, url: abs, startedAt, durationMs: Date.now() - startedAt,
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
      const abs = sameOrigin(req.resolvedUrl);
      if (!abs) return orig.send.apply(this, arguments);
      const startedAt = Date.now();
      let reqBodyDesc = null;
      try { reqBodyDesc = body !== undefined && body !== null ? describeReqBody(body) : null; } catch (e) { /* ignore */ }
      const xhr = this;
      try {
        xhr.addEventListener('loadend', () => {
          try {
            const status = typeof xhr.status === 'number' ? xhr.status : 0;
            const ctMatch = /^content-type:\s*(.*)$/im.exec(String(xhr.getAllResponseHeaders() || ''));
            const ct = ctMatch ? ctMatch[1].trim() : '';
            const respHeaders = parseRespHeaders(xhr.getAllResponseHeaders ? xhr.getAllResponseHeaders() : '');
            const base = {
              api: 'xhr', method: req.method, url: abs, status, startedAt, durationMs: Date.now() - startedAt,
              requestHeaders: req.headers, requestBody: reqBodyDesc, responseHeaders: respHeaders,
              finalUrl: xhr.responseURL && xhr.responseURL !== abs ? xhr.responseURL : null,
            };
            const rt = xhr.responseType || '';
            if (status === 0) {
              post({ ...base, error: { name: 'NetworkError', message: String(xhr.statusText || 'XHR failed') } });
              return;
            }
            if (rt === '' || rt === 'text') {
              const text = typeof xhr.responseText === 'string' ? xhr.responseText : '';
              if (!text) {
                post({ ...base, responseBody: { kind: 'empty', contentType: ct }, coverage: { responseBody: 'empty' } });
                return;
              }
              const desc = describeRespText(text, ct);
              post({ ...base, responseBody: desc, coverage: { responseBody: desc.kind === 'too-large' ? 'too-large' : 'shape' } });
            } else if (rt === 'json') {
              try {
                const text = JSON.stringify(xhr.response);
                const desc = describeRespText(text, ct || 'application/json');
                post({ ...base, responseBody: desc, coverage: { responseBody: desc.kind === 'too-large' ? 'too-large' : 'shape' } });
              } catch (e) {
                post({ ...base, coverage: { responseBody: 'unavailable' } });
              }
            } else if (rt === 'arraybuffer' || rt === 'blob') {
              const resp = xhr.response;
              const bytes = rt === 'arraybuffer' ? Number(resp?.byteLength) || 0 : Number(resp?.size) || 0;
              post({ ...base, responseBody: { kind: 'binary', bytes, contentType: ct }, coverage: { responseBody: 'summary' } });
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
        const raw = url === undefined ? '' : String(url);
        const abs = sameOrigin(raw);
        if (abs && active) {
          post({ api, method: 'GET', url: abs, status: null, startedAt: Date.now(), durationMs: null, coverage: { responseBody: 'stream' } });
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
  state = { installed: true, token, restore };
  try { W.__agentscriptDevL2 = state; } catch (e) { /* ignore */ }
  return true;
}

// ---- 后台采集器 ----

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
    this.pageSnapshot = pageSnapshot; // 测试可注入页面快照函数覆盖 capturePageSnapshot
    this.loadSession = null; // 后台注入：async () => 公开会话对象或 null（用于 webRequest 唤醒 SW）
    this._networkRegistered = false;
    this._networkError = null;
    this._headersFallback = false;
    this._netAuthorized = false;
    this._earlyQueue = [];
    this._waking = null;
    this._wakeChecked = false; // SW 生命周期内已确认过“当前无开发会话”后，不再为每个网络事件唤醒
    this._stopped = true;
    this._resetState();
  }

  _resetState() {
    this._session = null;
    this._netAuthorized = false;
    this._token = null;
    this._redactor = null;
    this._pages = { initial: null, final: null };
    this._observations = []; // { timeline, detail, meta:{ startedAtMs, mergedL2, pageOnly } }
    this._pending = new Map(); // requestId -> 网络层在途条目
    this._seq = 0;
    this._revision = 0; // 观测/页面版本号（供 capture wait 判断是否有新观测）
    this._l2Enabled = this.l2EnabledDefault;
    this._l2Status = 'idle';
    this._l2Reason = null;
    this._gaps = new Set();
    this._storageFailed = false;
    this._storageError = null;
    this._dirty = false;
    this._flushTimer = null;
    this._flushing = null;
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
        // ws/wss 匹配模式不被支持时退回 http/https（WebSocket 由 L2 记录）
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
      // SW 被 webRequest 事件唤醒：事件先排队，等会话从 storage.session 恢复后按顺序处理。
      // 已确认无会话后直接忽略（webRequest 监听是全局的，不能每个请求都读一次存储）。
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
    entry = {
      requestId: rid,
      seq: ++this._seq,
      startedAtMs: Number.isFinite(details.timeStamp) ? details.timeStamp : this.now(),
      api,
      resourceType: type,
      method: String(details.method || 'GET').toUpperCase(),
      url: redactUrl(rawUrl, redactor),
      urlTemplate: this._template(rawUrl),
      sameOrigin: true,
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
    if (!s || !this._redactor) return;
    if (details.tabId !== s.tabId) return;
    const rawUrl = String(details.url || '');
    const origin = captureOriginOf(rawUrl);
    const existingPending = details.requestId ? this._pending.get(details.requestId) : null;
    const allowExistingOffOrigin = !!existingPending && (kind === 'completed' || kind === 'errorOccurred' || kind === 'headersReceived' || kind === 'beforeRedirect');
    if ((!origin || origin !== s.origin) && !allowExistingOffOrigin) return;
    if (kind === 'beforeRequest') {
      const existing = details.requestId ? this._pending.get(details.requestId) : null;
      if (existing) {
        // 重定向后的同一 requestId：已有条目继续沿用（onBeforeRedirect 负责记录 finalUrl/redirects）
        if (details.requestBody && !existing.requestBody) this._applyNetRequestBody(existing, details.requestBody);
        return;
      }
      const entry = this._ensureEntry(details);
      if (!entry) return;
      if (details.requestBody) this._applyNetRequestBody(entry, details.requestBody);
      this._touch();
      return;
    }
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
        if (typeof details.redirectUrl === 'string' && details.redirectUrl) {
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
        for (const v of arr.slice(0, 50)) params.append(String(k).slice(0, 200), String(v ?? '').slice(0, MAX_L2_TEXT_CHARS));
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

  // 页面世界记录先到（网络层事件尚未到达/稍后才到）：网络层完成时并入同一条，
  // 避免同一请求出现 page-world + network 两条（如 EventSource 流关闭后的错误事件）。
  _adoptPageOnly(entry, obs) {
    for (let i = this._observations.length - 1; i >= 0; i -= 1) {
      const po = this._observations[i];
      if (!po.meta.pageOnly) continue;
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
      obs.meta = { startedAtMs: entry.startedAtMs, mergedL2: true, pageOnly: false };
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
    let respCov = entry.responseBodyCoverage ?? (l2 ? l2.responseBodyCoverage : null);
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
    // 网络层头/状态/耗时优先（由扩展权限拿到，页面世界看不到浏览器自动附带的头）；缺失时用页面世界补充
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
    return { timeline: obs.timeline, detail: obs.detail, meta: { startedAtMs: entry.startedAtMs, mergedL2: !!l2, pageOnly: false } };
  }

  // ---- 页面 HTML 快照 ----

  async _refreshPage(which) {
    const s = this._session;
    if (!s || !this._redactor) return;
    let snap = null;
    try {
      const fn = typeof this.pageSnapshot === 'function' ? this.pageSnapshot : capturePageSnapshot;
      const out = await this.api.scripting.executeScript({ target: { tabId: s.tabId }, func: fn });
      const first = Array.isArray(out) ? out[0] : out;
      const res = first && typeof first === 'object' && 'result' in first ? first.result : first;
      if (res && typeof res === 'object' && typeof res.html === 'string') snap = res;
    } catch (e) {
      this._gaps.add(CAPTURE_GAPS.pageCaptureFailed);
      this.logger(`dev-capture page snapshot failed: ${e?.message ?? e}`);
      return;
    }
    // 等待期间会话结束/切换：丢弃
    if (!this._session || this._session.id !== s.id) return;
    if (!snap) { this._gaps.add(CAPTURE_GAPS.pageCaptureFailed); return; }
    const url = String(snap.url || '');
    const origin = devOriginOf(url);
    if (!origin || origin !== s.origin) return; // 页面已离开初始同源，不写入别源内容
    let html = redactHtml(String(snap.html), this._redactor);
    if (html.length > MAX_PAGE_HTML_CHARS) {
      html = html.slice(0, MAX_PAGE_HTML_CHARS);
      this._gaps.add(CAPTURE_GAPS.pageSnapshotLimit);
    }
    const page = {
      url,
      title: redactText(String(snap.title || '').slice(0, 500), this._redactor),
      readyState: snap.readyState ? String(snap.readyState).slice(0, 32) : null,
      visibilityState: snap.visibilityState ? String(snap.visibilityState).slice(0, 32) : null,
      html,
    };
    if (which === 'initial') this._pages.initial = page;
    else this._pages.final = page;
    this._touch();
  }

  // ---- L2 注入与消息处理 ----

  async _ensureL2() {
    const s = this._session;
    if (!s) return;
    if (!this._l2Enabled) {
      this._l2Status = 'disabled';
      this._l2Reason = null;
      // 若此前注入过但本次禁用：仍尝试还原旧包装
      return;
    }
    if (!this.api || !this.api.scripting || typeof this.api.scripting.executeScript !== 'function') {
      this._l2Status = 'failed';
      this._l2Reason = 'scripting unavailable';
      this._touch();
      return;
    }
    const resultOf = (out) => {
      const first = Array.isArray(out) ? out[0] : out;
      return first && typeof first === 'object' && 'result' in first ? first.result : first;
    };
    try {
      const bridgeOut = await this.api.scripting.executeScript({
        target: { tabId: s.tabId }, func: devL2Bridge, args: [this._token],
      });
      if (!this._session || this._session.id !== s.id) return;
      if (resultOf(bridgeOut) === false) throw new Error('L2 bridge injection failed');
      const mainOut = await this.api.scripting.executeScript({
        target: { tabId: s.tabId }, world: 'MAIN', func: installPageL2, args: [this._token, MAX_L2_TEXT_CHARS],
      });
      if (!this._session || this._session.id !== s.id) return;
      if (resultOf(mainOut) === false) throw new Error('L2 main-world injection failed');
      this._l2Status = 'active';
      this._l2Reason = null;
      this._touch();
    } catch (e) {
      if (!this._session || this._session.id !== s.id) return;
      this._l2Status = 'failed';
      this._l2Reason = redactText(String(e?.message ?? e), this._redactor).slice(0, 300);
      this._touch();
      this.logger(`dev-capture L2 injection failed (degraded): ${this._l2Reason}`);
    }
  }

  async _restoreL2() {
    const s = this._session;
    if (!s || !this._l2Enabled) return;
    if (!this.api || !this.api.scripting || typeof this.api.scripting.executeScript !== 'function') return;
    try {
      await this.api.scripting.executeScript({ target: { tabId: s.tabId }, world: 'MAIN', func: stopPageL2 });
    } catch { /* 页面已关/已离开：旧文档随导航销毁 */ }
    try {
      await this.api.scripting.executeScript({ target: { tabId: s.tabId }, func: cleanupDevL2Bridge });
    } catch { /* ignore */ }
  }

  async handleL2Message(msg, sender) {
    if (!msg || msg.type !== 'dev_session_l2' || typeof msg.token !== 'string' || !msg.record || typeof msg.record !== 'object') {
      return { ok: false };
    }
    if (!this._session) await this._wake();
    const s = this._session;
    if (!s || !this._redactor || !this._l2Enabled || msg.token !== this._token) return { ok: false };
    const tabId = sender && sender.tab ? sender.tab.id : undefined;
    if (typeof tabId !== 'number' || tabId !== s.tabId) return { ok: false };
    if (sender && sender.frameId !== undefined && sender.frameId !== 0) return { ok: false };
    try {
      this._applyL2Record(msg.record);
    } catch (e) {
      this.logger(`dev-capture L2 record failed: ${e?.message ?? e}`);
      return { ok: false };
    }
    return { ok: true };
  }

  _applyL2Record(record) {
    const api = L2_APIS.includes(record.api) ? record.api : null;
    if (!api) return;
    const redactor = this._redactor;
    const method = String(record.method || 'GET').trim().toUpperCase().slice(0, 16) || 'GET';
    const rawUrl = typeof record.url === 'string' ? record.url.slice(0, 8192) : '';
    let absUrl = null;
    try {
      const u = new URL(rawUrl, this._session.origin);
      if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:') absUrl = u.href;
    } catch { absUrl = null; }
    if (!absUrl) return;
    if (captureOriginOf(absUrl) !== this._session.origin) {
      this._gaps.add(CAPTURE_GAPS.crossOrigin);
      return;
    }
    const url = redactUrl(absUrl, redactor);
    const urlTemplate = this._template(absUrl);
    const requestHeaders = redactHeaderRecord(record.requestHeaders, redactor);
    const responseHeaders = redactHeaderRecord(record.responseHeaders, redactor);
    const authHints = authHintsFrom(requestHeaders);
    const reqBody = describeCapturedRequestBody(sanitizeL2RequestBody(record.requestBody), {
      contentType: headerContentType(requestHeaders), redactor,
    });
    const status = Number.isFinite(record.status) ? Math.round(record.status) : null;
    const rawRespDesc = sanitizeL2ResponseBody(record.responseBody);
    const respBody = describeCapturedResponseBody(rawRespDesc, { status, redactor });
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
    // 优先合并到同 method+URL、时间窗内的网络层在途/已完成条目；重复上报直接忽略
    for (const entry of this._pending.values()) {
      if (entry.method !== method || entry.url !== url) continue;
      if (Math.abs((entry.startedAtMs || 0) - startedAtMs) > L2_MATCH_WINDOW_MS) continue;
      if (entry.l2) return;
      entry.l2 = l2Payload;
      // webRequest 把 fetch/EventSource 都报成 xmlhttprequest，页面世界能区分时以页面世界为准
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
      sameOrigin: true,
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
      meta: { startedAtMs, mergedL2: true, pageOnly: true },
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

  // ---- 生命周期 ----

  async start(session, { l2Enabled = true } = {}) {
    if (!session) return;
    this._resetState();
    this._stopped = false;
    this._session = {
      id: session.id,
      tabId: session.tabId,
      origin: session.origin,
      startedAt: Number.isFinite(session.startedAt) ? session.startedAt : this.now(),
      netAuthorized: session.netAuthorized === true,
    };
    this._token = newToken();
    this._redactor = new Redactor();
    this._netAuthorized = this._session.netAuthorized;
    this._l2Enabled = l2Enabled !== false;
    this._l2Status = this._l2Enabled ? 'pending' : 'disabled';
    this.registerNetwork();
    await this._refreshPage('initial');
    await this._ensureL2();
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
    this._session = {
      id: session.id,
      tabId: session.tabId,
      origin: session.origin,
      startedAt: Number.isFinite(session.startedAt) ? session.startedAt : this.now(),
      netAuthorized: session.netAuthorized === true,
    };
    this.registerNetwork();
    const payload = await this._readArea();
    if (payload && payload.version === DEV_CAPTURE_VERSION && payload.sessionId === session.id && typeof payload.token === 'string') {
      this._token = payload.token;
      this._l2Enabled = payload.l2Enabled !== false;
      this._l2Status = typeof payload.l2Status === 'string' ? payload.l2Status : (this._l2Enabled ? 'pending' : 'disabled');
      this._l2Reason = typeof payload.l2Reason === 'string' ? payload.l2Reason : null;
      this._pages = { initial: sanitizeStoredPage(payload.pages?.initial), final: sanitizeStoredPage(payload.pages?.final) };
      if (!this._pages.initial && this._pages.final) this._pages.initial = this._pages.final;
      this._observations = Array.isArray(payload.observations)
        ? payload.observations.filter(isStoredObservation).map((obs) => ({
            timeline: obs.timeline,
            detail: obs.detail,
            meta: {
              startedAtMs: Number.isFinite(obs.meta?.startedAtMs) ? obs.meta.startedAtMs : this.now(),
              mergedL2: obs.meta?.mergedL2 === true,
              pageOnly: obs.meta?.pageOnly === true,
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
    this._l2Status = this._l2Enabled ? 'pending' : 'disabled';
    this._pages = { initial: null, final: null };
    this._observations = [];
    this._gaps = new Set();
    this._seq = 0;
    await this._refreshPage('initial');
    await this._ensureL2();
    await this._flush();
  }

  async onTabComplete(session) {
    if (!session || !this._session || this._session.id !== session.id) return;
    if (this._l2Enabled) await this._ensureL2();
    await this._refreshPage('final');
  }

  async stop(reason = 'stopped') {
    const tabId = this._session ? this._session.tabId : null;
    const had = !!this._session;
    if (had && reason !== 'cross_origin' && reason !== 'tab_closed') {
      await this._restoreL2();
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
    return { tabId, had };
  }

  // ---- 序列化 / 存储 ----

  _touch() {
    if (!this._session) return;
    this._dirty = true;
    this._revision += 1;
    this._scheduleFlush();
  }

  revision() {
    return this._session ? this._revision : 0;
  }

  _scheduleFlush() {
    if (!this._session || !this.area) return;
    if (this._flushTimer) return;
    const timer = setTimeout(() => {
      this._flushTimer = null;
      this._flush().catch(() => {});
    }, this.flushDelayMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    this._flushTimer = timer;
  }

  async _flush() {
    if (!this._session) return;
    if (this._flushing) {
      await this._flushing.catch(() => {});
      if (this._dirty && this._session) {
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
    if (this._dirty && this._session) this._scheduleFlush();
  }

  _serialize() {
    return {
      version: DEV_CAPTURE_VERSION,
      sessionId: this._session.id,
      token: this._token,
      updatedAt: new Date(this.now()).toISOString(),
      l2Enabled: this._l2Enabled,
      l2Status: this._l2Status,
      l2Reason: this._l2Reason,
      gaps: [...this._gaps],
      pages: {
        initial: this._pages.initial,
        final: this._pages.final,
      },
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
      if (first) this.logger(`dev-capture storage write failed (kept in memory): ${this._storageError}`);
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
    gaps.add(CAPTURE_GAPS.crossOrigin);
    if (this._netAuthorized) {
      if (!this._networkRegistered) gaps.add(CAPTURE_GAPS.networkUnavailable);
      if (this._headersFallback) gaps.add(CAPTURE_GAPS.extraHeadersFallback);
      gaps.add(CAPTURE_GAPS.serviceWorker);
      gaps.add(CAPTURE_GAPS.responseBody);
    } else {
      gaps.add(CAPTURE_GAPS.networkUnauthorized);
    }
    if (this._l2Enabled) {
      if (this._l2Status === 'failed') {
        gaps.add(CAPTURE_GAPS.l2Failed);
      } else {
        gaps.add(CAPTURE_GAPS.streams);
        gaps.add(CAPTURE_GAPS.beforeInjection);
        if (!this._netAuthorized) gaps.add(CAPTURE_GAPS.otherApis);
      }
    } else {
      gaps.add(CAPTURE_GAPS.l2Disabled);
    }
    if (this._storageFailed) gaps.add(CAPTURE_GAPS.storageLimit);
    return [...gaps];
  }

  _coverageNow() {
    const cov = ['page.renderedHtml'];
    if (this._netAuthorized && this._networkRegistered) {
      cov.push('request.network', 'request.headers', 'request.requestBodyShape');
    }
    if (this._l2Enabled && this._l2Status === 'active') {
      cov.push('request.pageWorld', 'request.responseBodyShape');
    }
    return cov;
  }

  _pageCount() {
    const initial = this._pages.initial;
    const final = this._pages.final;
    return (initial ? 1 : 0) + (final ? 1 : 0) + (initial && !final ? 1 : 0);
  }

  // 生成 ObservationLog 信封与全部条目详情（供 P2.4 冻结快照/交付或测试）。
  // endedAt 仅冻结交付时传入（结束采集的时刻）；活跃会话拉取保持 endedAt=null。
  snapshot({ endedAt = null } = {}) {
    if (!this._session || !this._redactor) return null;
    const s = this._session;
    const log = new ObservationLog({
      browser: this.browser,
      origin: s.origin,
      startedAt: new Date(s.startedAt).toISOString(),
      layers: ['page', 'request'],
      coverage: this._coverageNow(),
      gaps: this._gapsNow(),
    });
    const addP = (page, phase) => {
      if (!page) return;
      log.addPage({
        phase,
        url: page.url,
        title: page.title,
        readyState: page.readyState ?? null,
        visibilityState: page.visibilityState ?? null,
        html: page.html,
      });
    };
    addP(this._pages.initial, 'initial');
    addP(this._pages.final || this._pages.initial, 'final');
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
    const out = {
      active,
      l2Enabled: active ? this._l2Enabled : this.l2EnabledDefault,
      l2Status: active ? this._l2Status : 'idle',
      requests: active ? this._observations.length + this._pending.size : 0,
      pages: active ? this._pageCount() : 0,
      gaps: active ? this._gapsNow() : [],
      storageFailed: this._storageFailed,
    };
    if (active && this._l2Reason) out.l2Reason = this._l2Reason;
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
