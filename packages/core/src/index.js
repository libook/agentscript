// 脚本解析器与契约校验（票 01）。纯逻辑，宿主与执行器共用。
// 术语见根 GLOSSARY.md；规则见 .scratch/agentscript/spec.md「脚本形态」。
export {
  TEMPLATE_NAMES,
  DEFAULT_TEMPLATE,
  WARNING_CODES,
  deriveEntry,
  buildTemplate,
  stripJsComments,
  scriptWarnings,
  normalizeUpdateUrl,
} from './authoring.js';
import { normalizeUpdateUrl } from './authoring.js';

// code 是稳定标识（ADR-0012）：界面按码做本地化，message 是中文详情，用于排障。
// 改文案不要改 code；新增抛出点必须给新码。
export class ScriptParseError extends Error {
  constructor(code, message, line = null) {
    super(line != null ? `${message}（第 ${line} 行）` : message);
    this.name = 'ScriptParseError';
    this.code = code;
    this.line = line;
  }
}

// 元数据块定界符：AgentScript 自有格式（定界符大小写不敏感），标签语义沿用 Userscript 规范。
const META_BLOCK_RE = /\/\/\s*==agentscript==([\s\S]*?)\/\/\s*==\/agentscript==/i;
const SCHEMA_BLOCK_RE = /\/\*\s*@schema\b([\s\S]*?)\*\//g;

function parseMetadata(blockText, blockStartLine) {
  const meta = {};
  // 行号：`@match` 可以有多条，只报"哪一条不合法"而不说是哪一行，作者得逐条删着找
  // （实测过：删掉报错那条还看到同样的提示，很容易以为校验没更新）。
  const matchLines = [];
  const excludeLines = [];
  const excludes = [];
  const lineOf = {};
  const lines = blockText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    // Windows 上编辑的脚本常是 CRLF：去掉行尾 \r，否则 `.` 不匹配 \r 会让整行失配。
    const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
    const m = line.match(/^\s*\/\/\s*@(\w+)\s*(.*)$/);
    if (!m) continue;
    const [, key, rawValue] = m;
    const value = rawValue.trim();
    if (key === 'match') {
      (meta.matches ??= []).push(value);
      matchLines.push(blockStartLine + i);
    } else if (key === 'exclude') {
      excludes.push(value);
      excludeLines.push(blockStartLine + i);
    } else if (key in meta) {
      throw new ScriptParseError('PARSE_DUPLICATE_TAG', `元数据标签 @${key} 重复`, blockStartLine + i);
    } else {
      meta[key] = value;
      lineOf[key] = blockStartLine + i;
    }
  }
  return { meta, matchLines, excludeLines, excludes, lineOf };
}

export function parseScript(source) {
  const metaMatch = source.match(META_BLOCK_RE);
  if (!metaMatch)
    throw new ScriptParseError('PARSE_MISSING_META_BLOCK', '缺少 ==AgentScript== 元数据块（从 Userscript 迁移时，把 ==UserScript== 定界符改成 ==AgentScript== 即可）');
  const metaEnd = metaMatch.index + metaMatch[0].length;
  const blockStartLine = source.slice(0, metaMatch.index).split('\n').length;
  const { meta, matchLines, excludeLines, excludes, lineOf } = parseMetadata(metaMatch[1], blockStartLine);

  if (!meta.name) throw new ScriptParseError('PARSE_MISSING_NAME', '缺少 @name');
  if (!meta.matches?.length) throw new ScriptParseError('PARSE_MISSING_MATCH', '缺少 @match');
  if (!meta.entry) throw new ScriptParseError('PARSE_MISSING_ENTRY', '缺少 @entry');
  // 逐条校验时带上各自的行号：多条 @match 里只有一条写错时，得指出是哪一行
  meta.matches.forEach((pattern, i) => validateMatchPattern(pattern, matchLines[i], 'match'));
  excludes.forEach((pattern, i) => validateMatchPattern(pattern, excludeLines[i], 'exclude'));

  let timeoutSeconds = 30;
  if (meta.timeout !== undefined) {
    timeoutSeconds = Number(meta.timeout);
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0)
      throw new ScriptParseError('PARSE_BAD_TIMEOUT', '@timeout 必须为正数（秒）');
  }
  const visible = meta.visible === 'true';

  // @methods 白名单（ADR-0021）：未声明时默认只放行 GET/HEAD；不认 *，必须逐项列出，
  // 这样批准卡片上"允许哪些可能导致写入的方法"是一句能读懂的话，而不是一个通配符。
  let methods = [...DEFAULT_METHODS];
  if (meta.methods !== undefined) {
    const raw = meta.methods.trim();
    const parts = raw ? raw.split(',').map((s) => s.trim().toUpperCase()) : [];
    if (parts.length === 0 || parts.some((p) => !SUPPORTED_METHODS.includes(p))) {
      throw new ScriptParseError(
        'PARSE_BAD_METHODS',
        `@methods 只接受方法名列表（${SUPPORTED_METHODS.join(', ')}），不支持 * 或未知方法：${raw || '（空）'}`,
        lineOf.methods,
      );
    }
    methods = [...new Set(parts)];
  }

  // Schema 块：全文仅一个，必须位于元数据块之后。
  const schemaMatches = [...source.matchAll(SCHEMA_BLOCK_RE)];
  if (schemaMatches.length === 0) throw new ScriptParseError('PARSE_MISSING_SCHEMA', '缺少 /* @schema */ 块');
  if (schemaMatches.length > 1) throw new ScriptParseError('PARSE_MULTIPLE_SCHEMA', '只允许一个 @schema 块');
  const schemaMatch = schemaMatches[0];
  if (schemaMatch.index < metaEnd)
    throw new ScriptParseError('PARSE_SCHEMA_BEFORE_META', '@schema 块必须位于元数据块之后');
  // 元数据块与 @schema 块之间不允许有代码（只允许空白）
  const between = source.slice(metaEnd, schemaMatch.index).trim();
  if (between)
    throw new ScriptParseError('PARSE_CODE_BEFORE_SCHEMA', '元数据块与 @schema 块之间不允许有代码');
  const schemaText = schemaMatch[1];
  const schemaLine = source.slice(0, schemaMatch.index).split('\n').length;
  let schema;
  try {
    schema = JSON.parse(schemaText);
  } catch (e) {
    throw new ScriptParseError('PARSE_SCHEMA_BAD_JSON', `@schema 块不是合法 JSON：${e.message}`, schemaLine);
  }
  if (!schema.params || typeof schema.params !== 'object')
    throw new ScriptParseError('PARSE_SCHEMA_MISSING_PARAMS', '@schema 缺少 params', schemaLine);
  try {
    assertSchemaShape(schema.params, 'params');
    if (schema.returns != null) assertSchemaShape(schema.returns, 'returns');
  } catch (e) {
    if (e instanceof ScriptParseError) throw new ScriptParseError(e.code, `@schema 不是合法 JSON Schema：${e.message}`, schemaLine);
    throw e;
  }

  // @entry 占位符必须全部在 params 中声明
  const placeholders = [...meta.entry.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
  const declared = new Set(Object.keys(schema.params.properties ?? {}));
  for (const p of placeholders) {
    if (!declared.has(p))
      throw new ScriptParseError('PARSE_ENTRY_PLACEHOLDER_UNDECLARED', `@entry 占位符 {{${p}}} 未在 params 中声明`);
  }

  // 安装期探针（ADR-0015）：@entry 用占位值（全填 x）渲染后必须落在 @match 内，
  // 挡掉"装了也永远调不通"的脚本。这道检查不完备——参数组合是无穷的，它只能证明
  // "存在一个合法入口"；真正兜底的是运行期的两道检查。
  const probeUrl = renderEntry(meta.entry, Object.fromEntries(placeholders.map((p) => [p, 'x'])));
  if (!meta.matches.some((pattern) => urlMatchesPattern(probeUrl, pattern)))
    throw new ScriptParseError(
      'PARSE_ENTRY_OUTSIDE_MATCH',
      `@entry 渲染结果 ${probeUrl} 落在 @match 之外（占位值按 x 计）`,
      lineOf.entry,
    );
  if (excludes.some((pattern) => urlMatchesPattern(probeUrl, pattern)))
    throw new ScriptParseError(
      'PARSE_ENTRY_EXCLUDED',
      `@entry 渲染结果 ${probeUrl} 落在 @exclude 排除范围内（占位值按 x 计）`,
      lineOf.entry,
    );

  const body = source.slice(schemaMatch.index + schemaMatch[0].length).trim();
  if (!body) throw new ScriptParseError('PARSE_MISSING_BODY', '缺少脚本体');

  // @namespace 写成空值等同于没写：标识前缀留空，分组归「未分组」
  const namespace = meta.namespace?.trim() || null;
  // @updateURL 只接受合法 https 地址；缺失或非法都记为 null（非法值由 WARN_BAD_UPDATE_URL 警告）
  const updateUrl = meta.updateURL === undefined ? null : normalizeUpdateUrl(meta.updateURL);
  return {
    id: capabilityId(namespace, meta.name),
    name: meta.name,
    namespace,
    description: meta.description ?? '',
    version: meta.version ?? '',
    updateUrl,
    matches: meta.matches,
    excludes,
    entry: meta.entry,
    methods,
    timeoutSeconds,
    visible,
    contract: { params: schema.params, returns: schema.returns ?? null },
    body,
  };
}

// 能力标识 = 命名空间 + '/' + 名称（ADR-0007）。命名空间缺省时前缀留空，写作 `/name`，
// 这样"有没有命名空间"在字符串层面就分得清，不必让调用方猜分隔符。
export function capabilityId(namespace, name) {
  return `${namespace ? String(namespace) : ''}/${name}`;
}

// 调用方可能给全名（`ns/name`、`/name`），也可能只给短名。全名精确匹配；
// 短名只在"不含分隔符"时降级为按名称匹配——否则 `a/b` 会被误当成短名 b。
export function capabilityMatchesQuery(cap, query) {
  const id = cap.id ?? capabilityId(cap.namespace ?? null, cap.name);
  const q = String(query ?? '');
  if (id === q) return true;
  return !q.includes('/') && cap.name === q;
}

// 站点匹配沿用 Chrome match pattern 语法（Userscript 的 @match 以此为准，ADR-0015），
// 并按 ADR-0021 允许可选端口：<scheme>://<host>[:port]<path>。scheme 只允许 http/https/*，
// host 只允许 *、*.域名、域名；不写端口仍覆盖该主机所有端口（保留旧语义），
// 写了端口就只匹配该端口（默认端口按 scheme 归一：http 80 / https 443）。
const MATCH_RE = /^(https?|\*):\/\/([^/]+)(\/.*)$/i;
export const DEFAULT_METHODS = Object.freeze(['GET', 'HEAD']);
const SUPPORTED_METHODS = ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'];

// 拆分 authority 为 host + 可选端口；非法端口/IPv6 字面量返回 error 类别。
function splitAuthority(authority) {
  if (authority.includes('[')) return { error: 'host' };
  const idx = authority.indexOf(':');
  if (idx === -1) return { host: authority, port: null };
  if (authority.indexOf(':', idx + 1) !== -1) return { error: 'host' };
  const host = authority.slice(0, idx);
  const portStr = authority.slice(idx + 1);
  if (!/^\d+$/.test(portStr)) return { error: 'port' };
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: 'port' };
  return { host, port };
}

function effectivePort(u) {
  if (u.port) return u.port;
  if (u.protocol === 'http:') return '80';
  if (u.protocol === 'https:') return '443';
  return '';
}

export function validateMatchPattern(pattern, line = null, tag = 'match') {
  const raw = String(pattern);
  if (raw.trim().toLowerCase() === '<all_urls>')
    throw new ScriptParseError('PARSE_MATCH_ALL_URLS', `@${tag} 不支持 <all_urls>，请改用 *://*/*`, line);
  const m = MATCH_RE.exec(raw);
  if (!m) {
    // 认得出 scheme、而且是被有意排除的那几种，才说"协议不支持"；
    // `https://example.com`（少了路径）也认得 scheme，但它的问题是写残了，
    // 报成"不支持 https://"只会把人带偏。
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (scheme && !/^(https?|\*)$/i.test(scheme[1]))
      throw new ScriptParseError(
        'PARSE_MATCH_SCHEME',
        `@${tag} 只支持 http、https 与 * 三种 scheme，不支持 ${scheme[1].toLowerCase()}://：${raw}`,
        line,
      );
    throw new ScriptParseError(
      'PARSE_BAD_MATCH_PATTERN',
      `非法 @${tag} 模式（要写成 scheme://host[:port]/path，例如 https://example.com/*）：${raw}`,
      line,
    );
  }
  const authority = m[2];
  const parsed = splitAuthority(authority);
  if (parsed.error === 'host')
    throw new ScriptParseError(
      'PARSE_BAD_MATCH_HOST',
      `非法 @${tag} 主机（只允许主机名、* 或 *.域名；不支持 IPv6 字面量）：${raw}`,
      line,
    );
  if (parsed.error === 'port')
    throw new ScriptParseError(
      'PARSE_BAD_MATCH_PORT',
      `非法 @${tag} 端口：端口必须是 1–65535 的整数：${raw}`,
      line,
    );
  if (parsed.host !== '*' && !/^(\*\.)?[^*]+$/i.test(parsed.host))
    throw new ScriptParseError('PARSE_BAD_MATCH_HOST', `非法 @${tag} 主机：${raw}`, line);
}

export function urlMatchesPattern(url, pattern) {
  let u;
  try { u = new URL(url); } catch { return false; }
  const m = MATCH_RE.exec(String(pattern));
  if (!m) return false;
  const parsed = splitAuthority(m[2].toLowerCase());
  if (parsed.error) return false;
  const scheme = m[1].toLowerCase();
  const host = parsed.host.toLowerCase();
  const path = m[3];
  const hostname = u.hostname.toLowerCase();
  // *:// 仅匹配 http/https（WebExtension match pattern 语义）
  if (scheme === '*' && u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (scheme !== '*' && u.protocol !== `${scheme}:`) return false;
  if (host !== '*') {
    if (host.startsWith('*.')) {
      const base = host.slice(2);
      if (hostname !== base && !hostname.endsWith(`.${base}`)) return false;
    } else if (hostname !== host) return false;
  }
  if (parsed.port != null && effectivePort(u) !== String(parsed.port)) return false;
  const pathRe = new RegExp('^' + path.split('*').map(escapeRe).join('.*') + '$');
  return pathRe.test(u.pathname + u.search);
}

// 把站点匹配归成三档，供批准卡片呈现（ADR-0015）：任意站点最该被看见，
// 多站点次之，单站点是常态。`*://*/*` 与 `https://a.com/x/*` 在原文里长得一样无害，
// 差别必须由这里标出来，而不是留给用户逐字比对。
export function matchScope(matches) {
  const hosts = new Set();
  for (const raw of matches ?? []) {
    const m = MATCH_RE.exec(String(raw).trim());
    if (!m) continue;
    const parsed = splitAuthority(m[2].toLowerCase());
    if (parsed.error) continue;
    if (parsed.host === '*') return { level: 'any', hosts: [] };
    hosts.add(parsed.port != null ? `${parsed.host}:${parsed.port}` : parsed.host);
  }
  if (hosts.size === 0) return { level: 'none', hosts: [] };
  return { level: hosts.size > 1 ? 'multi' : 'single', hosts: [...hosts] };
}

const escapeRe = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

// 注入期断言要能在页面里跑，而页面里没有 core。这里把一组模式编成一条正则**源码**，
// 由执行器拼进包裹脚本（页面里只剩一句 regex.test）。匹配语义仍然只在 core 定义一次：
// 归一化后的比较串是 `scheme//host[:port]` + pathname + search（见 engine 的包裹头），
// 端口总是归一化成有效端口（http 默认 80 / https 默认 443）；测试里用 模式×URL 对照表
// 验证两者结论一致。
export function matchRegexSource(matches) {
  const parts = [];
  for (const raw of matches ?? []) {
    const m = MATCH_RE.exec(String(raw).trim());
    if (!m) continue;
    const parsed = splitAuthority(m[2].toLowerCase());
    if (parsed.error) continue;
    const scheme = m[1].toLowerCase();
    const host = parsed.host.toLowerCase();
    const hostPart = host === '*'
      ? '[^/]+'
      : host.startsWith('*.')
        ? `(?:[^/]+\\.)?${escapeRe(host.slice(2))}`
        : escapeRe(host);
    // 不写端口时匹配任意端口；归一化比较串总带 :port（含默认端口），故 (?::\d+)? 可匹配。
    const portPart = parsed.port != null ? `:${parsed.port}` : '(?::\\d+)?';
    const pathPart = m[3].split('*').map(escapeRe).join('.*');
    parts.push(`${scheme === '*' ? 'https?' : scheme}://${hostPart}${portPart}${pathPart}`);
  }
  // 一条可用模式都没有时给一个永不匹配的源码：宁可不执行，也不放开。
  return parts.length ? `^(?:${parts.join('|')})$` : '^$';
}

export function renderEntry(entry, params) {
  return entry.replace(/\{\{(\w+)\}\}/g, (_, key) => encodeURIComponent(String(params[key])));
}

import { Validator } from '@cfworker/json-schema';

// 校验器必须能在浏览器扩展页面里跑：MV3 的 CSP 禁止 eval/Function，
// 所以用纯解释执行的实现（Ajv 会 new Function 生成校验代码，安装时直接报
// “call to Function() blocked by CSP”）。

const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const SUBSCHEMA_KEYWORDS = ['properties', 'patternProperties', 'dependentSchemas'];
const SUBSCHEMA_LIST_KEYWORDS = ['anyOf', 'oneOf', 'allOf'];

// 安装时的形状检查：把作者写错 Schema 的情况挡在安装阶段，而不是等到调用时才怪。
// 校验器本身不会对 Schema 做严格检查（写错 type 会静默通过），这一步补上。
export function assertSchemaShape(schema, path = '') {
  const at = path || '(根)';
  if (schema === true || schema === false) return; // JSON Schema 允许布尔 Schema
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema))
    throw new ScriptParseError('SCHEMA_NOT_OBJECT', `${at} 必须是对象`);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (types.length === 0) throw new ScriptParseError('SCHEMA_TYPE_EMPTY', `${at}.type 不能为空数组`);
    for (const t of types) {
      if (!TYPES.has(t)) throw new ScriptParseError('SCHEMA_TYPE_INVALID', `${at}.type 取值非法：${JSON.stringify(t)}`);
    }
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.some((k) => typeof k !== 'string'))
      throw new ScriptParseError('SCHEMA_REQUIRED_INVALID', `${at}.required 必须是字符串数组`);
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0))
    throw new ScriptParseError('SCHEMA_ENUM_INVALID', `${at}.enum 必须是非空数组`);
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== 'string') throw new ScriptParseError('SCHEMA_PATTERN_NOT_STRING', `${at}.pattern 必须是字符串`);
    try {
      new RegExp(schema.pattern);
    } catch (e) {
      throw new ScriptParseError('SCHEMA_PATTERN_BAD_REGEX', `${at}.pattern 不是合法正则：${e.message}`);
    }
  }
  for (const key of ['minimum', 'maximum']) {
    if (schema[key] !== undefined && typeof schema[key] !== 'number')
      throw new ScriptParseError('SCHEMA_NUMBER_EXPECTED', `${at}.${key} 必须是数字`);
  }
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems']) {
    if (schema[key] !== undefined && (!Number.isInteger(schema[key]) || schema[key] < 0))
      throw new ScriptParseError('SCHEMA_INTEGER_EXPECTED', `${at}.${key} 必须是非负整数`);
  }
  for (const key of SUBSCHEMA_KEYWORDS) {
    if (schema[key] === undefined) continue;
    if (schema[key] === null || typeof schema[key] !== 'object' || Array.isArray(schema[key]))
      throw new ScriptParseError('SCHEMA_OBJECT_EXPECTED', `${at}.${key} 必须是对象`);
    for (const [k, sub] of Object.entries(schema[key])) assertSchemaShape(sub, `${at}.${key}.${k}`);
  }
  for (const key of SUBSCHEMA_LIST_KEYWORDS) {
    if (schema[key] === undefined) continue;
    if (!Array.isArray(schema[key]) || schema[key].length === 0)
      throw new ScriptParseError('SCHEMA_ARRAY_EXPECTED', `${at}.${key} 必须是非空数组`);
    schema[key].forEach((sub, i) => assertSchemaShape(sub, `${at}.${key}[${i}]`));
  }
  if (schema.items !== undefined) {
    if (Array.isArray(schema.items)) schema.items.forEach((sub, i) => assertSchemaShape(sub, `${at}.items[${i}]`));
    else assertSchemaShape(schema.items, `${at}.items`);
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean')
    assertSchemaShape(schema.additionalProperties, `${at}.additionalProperties`);
  if (schema.not !== undefined) assertSchemaShape(schema.not, `${at}.not`);
}

// 把校验器原始报错收敛成 Agent 读得懂的一句。
// additionalProperties:false 原生会报两句（"... does not match additional properties schema." 加
// "/x False boolean schema."），拼起来是噪声，改成直接点名哪个字段不被允许。
function formatValidationError(e) {
  if (e.keyword === 'additionalProperties') {
    const m = /Property "([^"]+)"/.exec(e.error);
    if (m) return `Property "${m[1]}" is not allowed (additionalProperties: false)`;
  }
  return `${e.instanceLocation === '#' ? '/' : e.instanceLocation.slice(1)} ${e.error}`;
}

export function validateParams(schema, params) {
  const validator = new Validator(schema, '2020-12', true); // 短路：只报第一个错，message 更好读
  const result = validator.validate(params);
  if (result.valid) return { valid: true, errors: [] };
  return {
    valid: false,
    // 过滤掉父级噪声：properties 的包裹报错，以及 boolean false schema 的伴生报错
    errors: result.errors
      .filter((e) => e.keyword !== 'properties' && e.keyword !== 'false')
      .slice(0, 5)
      .map(formatValidationError),
  };
}

// 调用前检查：参数校验 → 入口渲染 → 渲染 URL 匹配 @match 且不落在 @exclude 内。
export function checkInvocation(cap, params) {
  const p = validateParams(cap.contract.params, params);
  if (!p.valid)
    return { ok: false, error: { code: 'INVALID_PARAMS', message: p.errors.join('; ') } };
  const url = renderEntry(cap.entry, params);
  if (!cap.matches.some((pattern) => urlMatchesPattern(url, pattern)))
    return { ok: false, error: { code: 'URL_MISMATCH', message: `入口渲染结果 ${url} 不在 @match 范围内` } };
  if ((cap.excludes ?? []).some((pattern) => urlMatchesPattern(url, pattern)))
    return { ok: false, error: { code: 'URL_MISMATCH', message: `入口渲染结果 ${url} 落在 @exclude 排除范围内` } };
  return { ok: true, url };
}