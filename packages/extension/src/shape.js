// 观测形状推断（议题 #18 / P1.1）：把请求/响应体转成「字段名 + 类型 + 嵌套 + 脱敏后样例值」的形状，
// 同会话同接口的多次样本用 mergeShapes 合并（缺失字段标 optional，类型不同给联合类型）。
// 纯函数、不碰 DOM/存储；原始值只在传入的 redactor 会话内用于生成标签，不进入返回的形状。
import { Redactor, isSensitiveFieldName, redactText, REDACTED } from './redact.js';

export const MAX_SHAPE_DEPTH = 8;
export const MAX_SHAPE_SAMPLE = 200;
export const MAX_BODY_BYTES = 256 * 1024;
const MAX_ARRAY_SAMPLES = 20;

function byteLength(text) {
  return new TextEncoder().encode(String(text ?? '')).length;
}

function typesOf(shape) {
  if (!shape || !shape.type) return [];
  return Array.isArray(shape.type) ? [...shape.type] : [shape.type];
}

function normalizeContentType(contentType) {
  return String(contentType ?? '').split(';')[0].trim().toLowerCase();
}

function summaryOf(contentType, bytes) {
  return `${contentType || 'unknown'} · ${bytes} bytes`;
}

function isFileLike(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof value.arrayBuffer === 'function' && typeof value.size === 'number') return true;
  const tag = Object.prototype.toString.call(value);
  return tag === '[object File]' || tag === '[object Blob]';
}

// 推断单个值的形状。敏感字段值换成 secret 标签；普通字符串做凭据/PII 局部脱敏后截断为样例。
export function inferShape(value, {
  redactor = new Redactor(),
  fieldName = null,
  depth = 0,
  maxDepth = MAX_SHAPE_DEPTH,
  maxSampleLength = MAX_SHAPE_SAMPLE,
  seen = new WeakSet(),
} = {}) {
  if (value === null || value === undefined) return { type: 'null' };
  if (typeof value === 'string') {
    if (fieldName && isSensitiveFieldName(fieldName)) {
      if (!value) return { type: 'string', sample: '', redacted: true };
      return { type: 'string', sample: redactor.tagFor(value, { source: 'body', field: fieldName }), redacted: true };
    }
    const masked = redactText(value, redactor);
    const truncated = masked.length > maxSampleLength;
    const sample = truncated ? `${masked.slice(0, Math.max(1, maxSampleLength - 1))}…` : masked;
    const shape = { type: 'string', sample };
    if (masked !== value) shape.redacted = true;
    if (truncated) shape.truncated = true;
    return shape;
  }
  if (typeof value === 'number') return { type: 'number', sample: Number.isFinite(value) ? value : null };
  if (typeof value === 'boolean') return { type: 'boolean', sample: value };
  if (typeof value === 'bigint') return { type: 'string', sample: String(value) };
  if (typeof value !== 'object') return { type: 'null' };

  if (depth >= maxDepth) return { type: Array.isArray(value) ? 'array' : 'object', truncated: true };
  if (seen.has(value)) return { type: Array.isArray(value) ? 'array' : 'object', truncated: true };
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length === 0) return { type: 'array', items: null };
      let items = null;
      const count = Math.min(value.length, MAX_ARRAY_SAMPLES);
      for (let i = 0; i < count; i += 1) {
        items = items ? mergeShapes(items, inferShape(value[i], { redactor, depth: depth + 1, maxDepth, maxSampleLength, seen })) : inferShape(value[i], { redactor, depth: depth + 1, maxDepth, maxSampleLength, seen });
      }
      const shape = { type: 'array', items };
      if (value.length > count) shape.truncated = true;
      return shape;
    }
    const fields = {};
    for (const [key, child] of Object.entries(value)) {
      fields[key] = inferShape(child, { redactor, fieldName: key, depth: depth + 1, maxDepth, maxSampleLength, seen });
    }
    return { type: 'object', fields };
  } finally {
    seen.delete(value);
  }
}

// 合并两次样本的形状：字段并集，只在部分样本出现的字段标 optional；类型不同给联合类型（type 数组）
export function mergeShapes(a, b) {
  if (!a) return b ? { ...b } : null;
  if (!b) return { ...a };
  const types = typesOf(a);
  for (const t of typesOf(b)) if (!types.includes(t)) types.push(t);
  const out = { type: types.length === 1 ? types[0] : types };

  const fieldsA = a.type === 'object' || (Array.isArray(a.type) && a.type.includes('object')) ? a.fields ?? null : null;
  const fieldsB = b.type === 'object' || (Array.isArray(b.type) && b.type.includes('object')) ? b.fields ?? null : null;
  if (fieldsA || fieldsB) {
    const fields = {};
    const keys = [...new Set([...Object.keys(fieldsA ?? {}), ...Object.keys(fieldsB ?? {})])];
    for (const key of keys) {
      const inA = Boolean(fieldsA && key in fieldsA);
      const inB = Boolean(fieldsB && key in fieldsB);
      let field;
      if (inA && inB) field = mergeShapes(fieldsA[key], fieldsB[key]);
      else field = { ...(inA ? fieldsA[key] : fieldsB[key]) };
      if (!(inA && inB) || field.optional) field.optional = true;
      fields[key] = field;
    }
    out.fields = fields;
  }

  if (types.includes('array')) {
    const itemsA = typesOf(a).includes('array') ? a.items ?? null : null;
    const itemsB = typesOf(b).includes('array') ? b.items ?? null : null;
    if (itemsA || itemsB) out.items = mergeShapes(itemsA, itemsB);
    else if (typesOf(a).includes('array') || typesOf(b).includes('array')) out.items = null;
  }

  if (types.length === 1 && a.type === b.type) {
    if (a.sample !== undefined) out.sample = a.sample;
    else if (b.sample !== undefined) out.sample = b.sample;
  } else if (a.sample !== undefined) {
    out.sample = a.sample;
  } else if (b.sample !== undefined) {
    out.sample = b.sample;
  }
  if (a.redacted || b.redacted) out.redacted = true;
  if (a.truncated || b.truncated) out.truncated = true;
  return out;
}

function fieldsShape(entries) {
  const fields = {};
  for (const [key, shape] of entries) {
    fields[key] = fields[key] ? mergeShapes(fields[key], shape) : shape;
  }
  return { type: 'object', fields };
}

function formDataShape(entries, contentType, redactor) {
  const fields = [];
  for (const [name, raw] of entries) {
    if (isFileLike(raw)) {
      // 文件上传：不输出文件内容与文件名，仅字段名/存在性/大小
      fields.push([String(name), {
        type: 'file',
        filename: REDACTED,
        size: Number(raw.size ?? 0) || 0,
        ...(raw.type ? { contentType: String(raw.type) } : {}),
      }]);
      continue;
    }
    fields.push([String(name), inferShape(raw, { redactor, fieldName: String(name) })]);
  }
  return { contentType, kind: 'form-data', shape: fieldsShape(fields) };
}

function parseUrlEncoded(text, redactor, contentType) {
  const fields = [];
  for (const part of String(text).split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    const rawVal = eq >= 0 ? part.slice(eq + 1) : '';
    let key; let value;
    try { key = decodeURIComponent(rawKey.replace(/\+/g, ' ')); } catch { key = rawKey; }
    try { value = decodeURIComponent(rawVal.replace(/\+/g, ' ')); } catch { value = rawVal; }
    fields.push([key, inferShape(value, { redactor, fieldName: key })]);
  }
  return { contentType, kind: 'form', shape: fieldsShape(fields) };
}

function parseMultipart(text, contentType, redactor) {
  const normalized = normalizeContentType(contentType);
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!boundaryMatch) return { contentType: normalized || 'multipart/form-data', kind: 'text', bytes: byteLength(text), summary: summaryOf(normalized || 'multipart/form-data', byteLength(text)) };
  const boundary = (boundaryMatch[1] ?? boundaryMatch[2]).trim();
  const fields = [];
  const chunks = String(text).split(`--${boundary}`).slice(1);
  for (const chunk of chunks) {
    if (chunk.startsWith('--')) break;
    const body = chunk.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
    const sep = body.includes('\r\n\r\n') ? '\r\n\r\n' : '\n\n';
    const idx = body.indexOf(sep);
    const head = idx >= 0 ? body.slice(0, idx) : body;
    const content = idx >= 0 ? body.slice(idx + sep.length) : '';
    const disp = /content-disposition\s*:\s*([^\r\n]+)/i.exec(head)?.[1] ?? '';
    const name = /\bname="([^"]*)"/i.exec(disp)?.[1] ?? '';
    const filenameMatch = /\bfilename="([^"]*)"/i.exec(disp);
    const partType = /content-type\s*:\s*([^\r\n;]+)/i.exec(head)?.[1]?.trim();
    if (filenameMatch) {
      fields.push([name, {
        type: 'file',
        filename: REDACTED,
        size: byteLength(content),
        ...(partType ? { contentType: partType } : {}),
      }]);
    } else {
      fields.push([name, inferShape(content, { redactor, fieldName: name })]);
    }
  }
  return { contentType: normalized || 'multipart/form-data', kind: 'multipart', shape: fieldsShape(fields) };
}

// 请求体描述：JSON/表单/multipart → 形状；文本/JSON 解析失败/二进制 → 类型 + 字节数与摘要
export function describeRequestBody(body, {
  contentType = '',
  redactor = new Redactor(),
  maxBytes = MAX_BODY_BYTES,
} = {}) {
  const rawCt = String(contentType ?? '').trim();
  const ct = normalizeContentType(rawCt);
  if (body === null || body === undefined || body === '') {
    return { contentType: ct || null, kind: 'empty' };
  }
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return parseUrlEncoded(body.toString(), redactor, ct || 'application/x-www-form-urlencoded');
  }
  if (typeof body === 'object' && !isFileLike(body) && typeof body.entries === 'function') {
    return formDataShape([...body.entries()], ct || 'multipart/form-data', redactor);
  }
  if (isFileLike(body)) {
    const bytes = Number(body.size ?? 0) || 0;
    return { contentType: ct || body.type || 'application/octet-stream', kind: 'binary', bytes, summary: summaryOf(ct || body.type, bytes) };
  }
  if (typeof body === 'object') {
    return { contentType: ct || 'application/json', kind: 'json', shape: inferShape(body, { redactor }) };
  }

  const text = String(body);
  const bytes = byteLength(text);
  if (bytes > maxBytes) {
    return { contentType: ct || null, kind: 'too-large', bytes, summary: summaryOf(ct, bytes), truncated: true };
  }
  const looksJson = !ct || /^[\s]*[{[]/.test(text);
  if (ct.includes('json') || (looksJson && ct !== 'application/x-www-form-urlencoded' && !ct.startsWith('multipart/'))) {
    try {
      return { contentType: ct || 'application/json', kind: 'json', shape: inferShape(JSON.parse(text), { redactor }) };
    } catch {
      if (ct.includes('json')) return { contentType: ct, kind: 'text', bytes, summary: summaryOf(ct, bytes) };
    }
  }
  if (ct === 'application/x-www-form-urlencoded') return parseUrlEncoded(text, redactor, ct);
  if (rawCt.toLowerCase().startsWith('multipart/form-data') || ct === 'multipart/form-data') return parseMultipart(text, rawCt, redactor);
  if (ct.startsWith('text/')) return { contentType: ct, kind: 'text', bytes, summary: summaryOf(ct, bytes) };
  return { contentType: ct || null, kind: 'binary', bytes, summary: summaryOf(ct, bytes) };
}

// 响应体描述：JSON → 形状与样例；文本/HTML/二进制只记 Content-Type 与字节摘要（不展开正文）；
// 空响应、超大响应、错误响应（status>=400）有明确类型与标记。
export function describeResponseBody(body, {
  contentType = '',
  status = null,
  redactor = new Redactor(),
  maxBytes = MAX_BODY_BYTES,
} = {}) {
  const ct = normalizeContentType(contentType);
  const withStatus = (shape) => {
    if (typeof status === 'number') shape.error = status >= 400;
    return shape;
  };
  if (body === null || body === undefined || body === '') {
    return withStatus({ contentType: ct || null, kind: 'empty' });
  }
  if (typeof body !== 'string') {
    const bytes = Number(body?.size ?? body?.byteLength ?? 0) || 0;
    return withStatus({ contentType: ct || null, kind: 'binary', bytes, summary: summaryOf(ct, bytes) });
  }
  const bytes = byteLength(body);
  if (bytes > maxBytes) {
    return withStatus({ contentType: ct || null, kind: 'too-large', bytes, summary: summaryOf(ct, bytes), truncated: true });
  }
  const looksJson = /^[\s]*[{[]/.test(body);
  if (ct.includes('json') || (!ct && looksJson)) {
    try {
      return withStatus({ contentType: ct || 'application/json', kind: 'json', shape: inferShape(JSON.parse(body), { redactor }) });
    } catch {
      if (ct.includes('json')) return withStatus({ contentType: ct, kind: 'text', bytes, summary: summaryOf(ct, bytes) });
    }
  }
  if (ct.startsWith('text/html')) return withStatus({ contentType: ct, kind: 'html', bytes, summary: summaryOf(ct, bytes) });
  if (ct.startsWith('text/') || ct.includes('xml')) return withStatus({ contentType: ct, kind: 'text', bytes, summary: summaryOf(ct, bytes) });
  return withStatus({ contentType: ct || null, kind: 'binary', bytes, summary: summaryOf(ct, bytes) });
}
