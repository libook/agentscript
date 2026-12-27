// 观测输出脱敏（议题 #18 / P1.1）：只对确认涉敏的内容脱敏，其余结构、非敏感业务值保留。
// 全部在扩展内完成；宿主与 Agent 只接收脱敏结果。原始值只在 Redactor 会话内留存用于
// 同值同标签关联（`<redacted:secret#n>`），会话结束后失效，不输出哈希/指纹。
//
// 设计边界：
// - Cookie / Set-Cookie 值始终脱敏（保留名称与属性）。
// - 认证/令牌头值脱敏并附 originHint；Referer/Origin/普通头保留（内嵌敏感参数只局部替换）。
// - 按字段名确认的敏感字段、高置信凭据形态（JWT/Bearer/Basic/长随机串/签名参数）、
//   PII（邮箱/手机号/身份证/银行卡）按规则脱敏或模式化遮蔽。
// - 页面 HTML、console/错误文本做局部脱敏，不做整段抹除。

const REDACTED = '<redacted>';

const SENSITIVE_EXACT = new Set([
  'password', 'passwd', 'passcode', 'pwd', 'otp', 'token', 'accesstoken', 'refreshtoken', 'idtoken',
  'apikey', 'secret', 'clientsecret', 'sign', 'signature', 'csrf', 'csrftoken', 'xsrf', 'xsrftoken',
  'captcha', 'verifycode', 'verificationcode', 'session', 'sessionid', 'sessiontoken',
  'cvv', 'cvv2', 'cvc', 'cardnumber', 'cardno', 'creditcard', 'creditcardnumber',
  'expirymonth', 'expiryyear', 'expirationdate', 'validthru',
  '密码', '支付密码', '验证码', '手机验证码', '校验码', '安全码',
]);

const SENSITIVE_SUFFIXES = [
  'password', 'passwd', 'passcode', 'token', 'secret', 'apikey', 'secretkey', 'privatekey',
  'signature', 'cardnumber', 'creditcard', '验证码', '密码',
];

const SENSITIVE_QUERY_PARAMS = new Set([
  'token', 'access_token', 'refresh_token', 'id_token', 'auth', 'authorization', 'key',
  'api_key', 'apikey', 'sig', 'signature', 'sign', 'csrf', 'csrf_token', 'xsrf_token',
  'session', 'sessionid', 'password', 'passwd', 'pwd', 'otp', 'secret',
  'x-amz-signature', 'x-amz-credential', 'x-amz-security-token',
  'x-goog-signature', 'x-goog-credential', 'x-goog-security-token',
]);

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization', 'proxy-authorization', 'x-api-key', 'x-auth-token', 'x-csrf-token', 'x-xsrf-token',
  'x-amz-security-token', 'x-goog-security-token',
]);

function compactName(name) {
  return String(name ?? '').toLowerCase().replace(/[\s_-]+/g, '');
}

// 按字段名确认的敏感字段（password/token/secret/csrf/支付信息等）
export function isSensitiveFieldName(name) {
  const raw = String(name ?? '').trim();
  if (!raw) return false;
  const compact = compactName(raw);
  if (SENSITIVE_EXACT.has(compact)) return true;
  return SENSITIVE_SUFFIXES.some((suffix) => compact.endsWith(suffix));
}

export function isSensitiveQueryParam(name) {
  const lower = String(name ?? '').trim().toLowerCase();
  return SENSITIVE_QUERY_PARAMS.has(lower) || isSensitiveFieldName(lower);
}

export function isSensitiveHeader(name) {
  const lower = String(name ?? '').trim().toLowerCase();
  if (SENSITIVE_HEADER_NAMES.has(lower)) return true;
  return /(?:^|-)(?:token|api-key|apikey|secret)$/.test(lower);
}

function safeDecode(value) {
  try { return decodeURIComponent(String(value).replace(/\+/g, ' ')); } catch { return String(value); }
}

// 高置信凭据形态：JWT、Bearer/Basic 凭据、超长随机串等。
// 量词一律给上界：大段 HTML/内联脚本（长连续字母、data URI 等）上不设上界会退化成二次回溯。
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]*/g;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,4096})/g;
const HIGH_ENTROPY_RE = /\b[A-Za-z0-9][A-Za-z0-9._~+/-]{31,4096}\b/g;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function looksLikeCredential(value) {
  const s = String(value ?? '');
  if (s.length < 32 || /\s/.test(s)) return false;
  if (UUID_RE.test(s)) return false;               // UUID 更像业务标识，保留
  if (/^[0-9]+$/.test(s)) return false;            // 纯数字交给 PII/卡号规则
  if (!/[A-Za-z]/.test(s) || !/[0-9]/.test(s)) return false;
  if (!/^[A-Za-z0-9._~+/-]+$/.test(s)) return false;
  return new Set(s).size >= 10;
}

// PII 模式遮罩：保留位置与结构，不保留完整原值。邮箱局部段按 RFC 上界限长，避免长串回溯。
const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}/g;
const CN_MOBILE_RE = /(?<!\d)(?:\+?86[- ]?)?(1[3-9]\d)\d{4}(\d{4})(?!\d)/g;
const CN_ID_RE = /(?<!\d)([1-9]\d{5})(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g;
const CARD_RE = /(?<!\d)(?:\d[ -]?){15,19}(?!\d)/g;

function maskEmail(email) {
  const at = email.indexOf('@');
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const head = local.slice(0, 1);
  return `${head}***@${domain}`;
}

function luhnValid(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

function maskCard(match) {
  const digits = match.replace(/\D/g, '');
  if (digits.length < 16 || digits.length > 19 || !luhnValid(digits)) return match;
  const last4 = digits.slice(-4);
  // 按原分隔结构保留分组，只露末 4 位
  let out = '';
  let seen = 0;
  const maskCount = digits.length - 4;
  for (const ch of match) {
    if (/\d/.test(ch)) {
      seen += 1;
      out += seen > maskCount ? ch : '*';
    } else {
      out += ch;
    }
  }
  return out.endsWith(last4) ? out : `****${last4}`;
}

function maskIdNumber(match) {
  return `${match.slice(0, 3)}${'*'.repeat(match.length - 7)}${match.slice(-4)}`;
}

function maskPhone(match, _area, tail) {
  // 保留国家码（如有）与前 3 位、后 4 位
  const prefix = /^(\+?86[- ]?)/.exec(match)?.[1] ?? '';
  const local = match.replace(/^\+?86[- ]?/, '').replace(/\D/g, '').slice(-11);
  const last4 = tail ?? local.slice(-4);
  if (local.length < 11) return match;
  return `${prefix}${local.slice(0, 3)}****${last4}`;
}

function maskPii(text) {
  let out = String(text);
  if (out.includes('@')) out = out.replace(EMAIL_RE, maskEmail);
  if (!/\d/.test(out)) return out;
  out = out.replace(CN_ID_RE, maskIdNumber);
  out = out.replace(CN_MOBILE_RE, maskPhone);
  out = out.replace(CARD_RE, maskCard);
  return out;
}

export class Redactor {
  // startAt：SW 重启后从既有缓冲的最大标签序号继续，避免不同值复用到同一标签
  constructor({ startAt = 0 } = {}) {
    this._tags = new Map();      // 原始值 -> 序号（仅会话内存）
    this._hints = new Map();     // 原始值 -> 首次可用的来源提示
    const n = Number(startAt);
    this._next = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  // 为一个敏感值分配会话内不变标签；同一值多次出现返回同一标签。
  tagFor(value, hint = null) {
    const raw = String(value ?? '');
    let id = this._tags.get(raw);
    if (id === undefined) {
      id = ++this._next;
      this._tags.set(raw, id);
      this._hints.set(raw, normalizeHint(hint));
    } else if (this._hints.get(raw)?.source === 'unknown' && hint) {
      this._hints.set(raw, normalizeHint(hint));
    }
    return `<redacted:secret#${id}>`;
  }

  // 敏感值 + 本地推导的 originHint（命中不到来源时为 { source: 'unknown' }）
  secret(value, hint = null) {
    const tag = this.tagFor(value, hint);
    return { value: tag, originHint: this._hints.get(String(value ?? '')) ?? { source: 'unknown' } };
  }

  hintFor(value) {
    return this._hints.get(String(value ?? '')) ?? { source: 'unknown' };
  }

  // 已分配的最大标签序号：SW 重启恢复缓冲时让新 Redactor 从这里继续编号
  get maxTag() {
    return this._next;
  }
}

function normalizeHint(hint) {
  if (!hint || typeof hint !== 'object' || !hint.source) return { source: 'unknown' };
  return { ...hint };
}

export function cookieHint(name, attrs = {}) {
  const hint = { source: 'cookie', name: String(name ?? '') };
  if (attrs.httpOnly !== undefined) hint.httpOnly = Boolean(attrs.httpOnly);
  if (attrs.secure !== undefined) hint.secure = Boolean(attrs.secure);
  if (attrs.sameSite) hint.sameSite = attrs.sameSite;
  return hint;
}

// 请求 Cookie 头：name=value; name2=value2 → 名称保留、值换标签
function redactCookieHeader(value, redactor) {
  return String(value ?? '').split(';').map((part) => {
    const trimmed = part.trim();
    if (!trimmed) return part;
    const eq = trimmed.indexOf('=');
    if (eq < 0) return part;
    const name = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    const tag = redactor.tagFor(val, cookieHint(name));
    return `${part.slice(0, part.indexOf('='))}=${tag}`;
  }).join(';');
}

// Set-Cookie 头：保留名称与 Path/Domain/HttpOnly/Secure/SameSite 等属性，仅值换标签
function redactSetCookie(value, redactor) {
  return String(value ?? '').split('\n').map((line) => {
    const eq = line.indexOf('=');
    if (eq < 0) return line;
    const firstSemi = line.indexOf(';');
    const head = firstSemi >= 0 ? line.slice(0, firstSemi) : line;
    const attrsText = firstSemi >= 0 ? line.slice(firstSemi) : '';
    const name = head.slice(0, head.indexOf('=')).trim();
    const val = head.slice(head.indexOf('=') + 1).trim();
    const attrs = {};
    for (const part of attrsText.split(';').slice(1)) {
      const [k, v] = part.trim().split('=');
      const key = (k ?? '').toLowerCase();
      if (!key) continue;
      if (key === 'httponly') attrs.httpOnly = true;
      if (key === 'secure') attrs.secure = true;
      if (key === 'samesite') attrs.sameSite = v;
    }
    return `${head.slice(0, head.indexOf('='))}=${redactor.tagFor(val, cookieHint(name, attrs))}${attrsText}`;
  }).join('\n');
}

// headers：对象或 [name, value] 可迭代（Headers 风格）。返回普通对象（名称小写）。
export function redactHeaders(headers, redactor) {
  const out = {};
  // 注意 Array 也有 .entries()，必须先判数组，否则把 [name, value] 拆成 [index, pair]
  const pairs = Array.isArray(headers)
    ? headers
    : headers && typeof headers.entries === 'function'
      ? [...headers.entries()]
      : Object.entries(headers ?? {});
  for (const pair of pairs) {
    const name = String(Array.isArray(pair) ? pair[0] : pair.name ?? '').toLowerCase();
    const value = Array.isArray(pair) ? pair[1] : pair.value;
    if (!name) continue;
    const text = String(value ?? '');
    if (name === 'cookie') {
      out[name] = redactCookieHeader(text, redactor);
    } else if (name === 'set-cookie') {
      out[name] = redactSetCookie(text, redactor);
    } else if (isSensitiveHeader(name)) {
      out[name] = redactor.secret(text, { source: 'header', name });
    } else if (name === 'referer' || name === 'location') {
      out[name] = redactUrl(text, redactor);
    } else {
      out[name] = text;
    }
  }
  return out;
}

// 结构化 Cookie（名称/属性保留，值换标签并附 originHint）
export function redactCookies(cookies, redactor) {
  return (cookies ?? []).map((cookie) => {
    const { value, ...rest } = cookie ?? {};
    const attrs = { httpOnly: rest.httpOnly, secure: rest.secure, sameSite: rest.sameSite };
    const tag = redactor.tagFor(value, cookieHint(rest.name, attrs));
    return { ...rest, value: tag, originHint: redactor.hintFor(value) };
  });
}

export function redactText(text, redactor) {
  let out = String(text ?? '');
  out = out.replace(JWT_RE, (m) => redactor.tagFor(m, { source: 'text', pattern: 'jwt' }));
  out = out.replace(AUTH_SCHEME_RE, (m, scheme, cred) => `${scheme} ${redactor.tagFor(cred, { source: 'text', pattern: 'authorization' })}`);
  out = out.replace(HIGH_ENTROPY_RE, (m) => (looksLikeCredential(m) ? redactor.tagFor(m, { source: 'text', pattern: 'opaque-token' }) : m));
  out = maskPii(out);
  return out;
}

function pickAttr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(tag);
  if (!m) return null;
  return { value: m[1] ?? m[2] ?? m[3] ?? '', index: m.index, full: m[0] };
}

function replaceAttrValue(tag, name, newValue) {
  const re = new RegExp(`(\\b${name}\\s*=\\s*)(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  return tag.replace(re, (m, pre, dq, sq, bare) => `${pre}"${newValue}"`);
}

// 页面 HTML 局部脱敏：CSRF/sensitive meta、敏感 input value、内联凭据与 PII；
// 其余结构、属性与可见文案保留
export function redactHtml(html, redactor) {
  let out = String(html ?? '');
  out = out.replace(/<meta\b[^>]*>/gi, (tag) => {
    const keyAttr = pickAttr(tag, 'name') ?? pickAttr(tag, 'property') ?? pickAttr(tag, 'http-equiv');
    const key = keyAttr?.value ?? '';
    if (!key || !isSensitiveFieldName(key)) return tag;
    const content = pickAttr(tag, 'content');
    if (!content || !content.value) return tag;
    const selector = `meta[name=${key}]`;
    const tagValue = redactor.tagFor(content.value, { source: 'dom', selector });
    return replaceAttrValue(tag, 'content', tagValue);
  });
  out = out.replace(/<input\b[^>]*>/gi, (tag) => {
    const typeAttr = pickAttr(tag, 'type');
    const type = (typeAttr?.value ?? 'text').toLowerCase();
    const nameAttr = pickAttr(tag, 'name');
    const field = nameAttr?.value ?? '';
    if (type !== 'password' && !isSensitiveFieldName(field)) return tag;
    const valueAttr = pickAttr(tag, 'value');
    if (!valueAttr || !valueAttr.value) return tag;
    const selector = field ? `input[name=${field}]` : 'input[type=password]';
    const tagValue = redactor.tagFor(valueAttr.value, { source: 'dom', selector });
    return replaceAttrValue(tag, 'value', tagValue);
  });
  return redactText(out, redactor);
}

// URL 局部脱敏：普通路径/query 保留；签名/凭据参数与高熵路径段替换；PII 模式遮蔽
export function redactUrl(raw, redactor) {
  const original = String(raw ?? '');
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(original);
  let parsed;
  try {
    parsed = absolute ? new URL(original) : new URL(original, 'http://x.invalid');
  } catch {
    return redactText(original, redactor);
  }

  const path = parsed.pathname.split('/').map((seg) => {
    if (!seg) return seg;
    const decoded = safeDecode(seg);
    if (looksLikeCredential(decoded)) return redactor.tagFor(decoded, { source: 'url', part: 'path' });
    return seg;
  }).join('/');

  const query = parsed.search ? parsed.search.slice(1).split('&').map((pair) => {
    if (!pair) return pair;
    const eq = pair.indexOf('=');
    const rawKey = eq >= 0 ? pair.slice(0, eq) : pair;
    const rawVal = eq >= 0 ? pair.slice(eq + 1) : '';
    const key = safeDecode(rawKey);
    if (isSensitiveQueryParam(key)) {
      const val = safeDecode(rawVal);
      if (!rawVal) return pair;
      return `${rawKey}=${redactor.tagFor(val, { source: 'url', name: key })}`;
    }
    const val = safeDecode(rawVal);
    const masked = redactText(val, redactor);
    if (masked === val) return pair;
    return `${rawKey}=${masked}`;
  }).join('&') : '';

  const hash = parsed.hash ? `#${redactText(parsed.hash.slice(1), redactor)}` : '';
  if (absolute) return `${parsed.protocol}//${parsed.host}${path}${query ? `?${query}` : ''}${hash}`;
  return `${path || '/'}${query ? `?${query}` : ''}${hash}`;
}

export { REDACTED };
