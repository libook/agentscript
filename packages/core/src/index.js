// 脚本解析器与契约校验（票 01）。纯逻辑，宿主与执行器共用。
// 术语见根 GLOSSARY.md；规则见 .scratch/agentscript/spec.md「脚本形态」。

export class ScriptParseError extends Error {
  constructor(message, line = null) {
    super(line != null ? `${message}（第 ${line} 行）` : message);
    this.name = 'ScriptParseError';
    this.line = line;
  }
}

// 元数据块定界符：AgentScript 自有格式（定界符大小写不敏感），标签语义沿用 Userscript 规范。
const META_BLOCK_RE = /\/\/\s*==agentscript==([\s\S]*?)\/\/\s*==\/agentscript==/i;
const SCHEMA_BLOCK_RE = /\/\*\s*@schema\b([\s\S]*?)\*\//g;

function parseMetadata(blockText, blockStartLine) {
  const meta = {};
  const lines = blockText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*\/\/\s*@(\w+)\s*(.*)$/);
    if (!m) continue;
    const [, key, rawValue] = m;
    const value = rawValue.trim();
    if (key === 'match') {
      (meta.matches ??= []).push(value);
    } else if (key in meta) {
      throw new ScriptParseError(`元数据标签 @${key} 重复`, blockStartLine + i);
    } else {
      meta[key] = value;
    }
  }
  return meta;
}

export function parseScript(source) {
  const metaMatch = source.match(META_BLOCK_RE);
  if (!metaMatch)
    throw new ScriptParseError('缺少 ==AgentScript== 元数据块（从 Userscript 迁移时，把 ==UserScript== 定界符改成 ==AgentScript== 即可）');
  const metaEnd = metaMatch.index + metaMatch[0].length;
  const blockStartLine = source.slice(0, metaMatch.index).split('\n').length;
  const meta = parseMetadata(metaMatch[1], blockStartLine);

  if (!meta.name) throw new ScriptParseError('缺少 @name');
  if (!meta.matches?.length) throw new ScriptParseError('缺少 @match');
  if (!meta.entry) throw new ScriptParseError('缺少 @entry');
  for (const pattern of meta.matches) validateMatchPattern(pattern);

  let timeoutSeconds = 30;
  if (meta.timeout !== undefined) {
    timeoutSeconds = Number(meta.timeout);
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0)
      throw new ScriptParseError('@timeout 必须为正数（秒）');
  }
  const visible = meta.visible === 'true';

  // Schema 块：全文仅一个，必须位于元数据块之后。
  const schemaMatches = [...source.matchAll(SCHEMA_BLOCK_RE)];
  if (schemaMatches.length === 0) throw new ScriptParseError('缺少 /* @schema */ 块');
  if (schemaMatches.length > 1) throw new ScriptParseError('只允许一个 @schema 块');
  const schemaMatch = schemaMatches[0];
  if (schemaMatch.index < metaEnd)
    throw new ScriptParseError('@schema 块必须位于元数据块之后');
  // 元数据块与 @schema 块之间不允许有代码（只允许空白）
  const between = source.slice(metaEnd, schemaMatch.index).trim();
  if (between)
    throw new ScriptParseError('元数据块与 @schema 块之间不允许有代码');
  const schemaText = schemaMatch[1];
  const schemaLine = source.slice(0, schemaMatch.index).split('\n').length;
  let schema;
  try {
    schema = JSON.parse(schemaText);
  } catch (e) {
    throw new ScriptParseError(`@schema 块不是合法 JSON：${e.message}`, schemaLine);
  }
  if (!schema.params || typeof schema.params !== 'object')
    throw new ScriptParseError('@schema 缺少 params', schemaLine);
  try {
    ajv.compile(schema.params);
    if (schema.returns != null) ajv.compile(schema.returns);
  } catch (e) {
    throw new ScriptParseError(`@schema 不是合法 JSON Schema：${e.message}`, schemaLine);
  }

  // @entry 占位符必须全部在 params 中声明
  const placeholders = [...meta.entry.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
  const declared = new Set(Object.keys(schema.params.properties ?? {}));
  for (const p of placeholders) {
    if (!declared.has(p))
      throw new ScriptParseError(`@entry 占位符 {{${p}}} 未在 params 中声明`);
  }

  const body = source.slice(schemaMatch.index + schemaMatch[0].length).trim();
  if (!body) throw new ScriptParseError('缺少脚本体');

  return {
    name: meta.name,
    namespace: meta.namespace ?? null,
    description: meta.description ?? '',
    version: meta.version ?? '',
    matches: meta.matches,
    entry: meta.entry,
    timeoutSeconds,
    visible,
    contract: { params: schema.params, returns: schema.returns ?? null },
    body,
  };
}

// URL 匹配模式（WebExtension match pattern 子集）：<scheme>://<host><path>
export function validateMatchPattern(pattern) {
  const m = pattern.match(/^(https?|\*):\/\/([^/]+)(\/.*)$/);
  if (!m) throw new ScriptParseError(`非法 @match 模式：${pattern}`);
  const host = m[2];
  if (host !== '*' && !/^(\*\.)?[^*]+$/.test(host))
    throw new ScriptParseError(`非法 @match 主机：${host}`);
}

export function urlMatchesPattern(url, pattern) {
  let u;
  try { u = new URL(url); } catch { return false; }
  const m = pattern.match(/^(https?|\*):\/\/([^/]+)(\/.*)$/);
  if (!m) return false;
  const [, scheme, host, path] = m;
  // *:// 仅匹配 http/https（WebExtension match pattern 语义）
  if (scheme === '*' && u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (scheme !== '*' && u.protocol !== `${scheme}:`) return false;
  if (host !== '*') {
    if (host.startsWith('*.')) {
      const base = host.slice(2);
      if (u.hostname !== base && !u.hostname.endsWith(`.${base}`)) return false;
    } else if (u.hostname !== host) return false;
  }
  const pathRe = new RegExp('^' + path.split('*').map(escapeRe).join('.*') + '$');
  return pathRe.test(u.pathname + u.search);
}

const escapeRe = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

export function renderEntry(entry, params) {
  return entry.replace(/\{\{(\w+)\}\}/g, (_, key) => encodeURIComponent(String(params[key])));
}

import Ajv from 'ajv/dist/2020.js';
const ajv = new Ajv({ allErrors: true, strict: false });

export function validateParams(schema, params) {
  const validate = ajv.compile(schema);
  const valid = validate(params);
  return {
    valid,
    errors: valid ? [] : validate.errors.map((e) => `${e.instancePath || '/'} ${e.message}`),
  };
}

// 调用前检查：参数校验 → 入口渲染 → 渲染 URL 匹配 @match。
export function checkInvocation(cap, params) {
  const p = validateParams(cap.contract.params, params);
  if (!p.valid)
    return { ok: false, error: { code: 'INVALID_PARAMS', message: p.errors.join('; ') } };
  const url = renderEntry(cap.entry, params);
  if (!cap.matches.some((pattern) => urlMatchesPattern(url, pattern)))
    return { ok: false, error: { code: 'URL_MISMATCH', message: `入口渲染结果 ${url} 不在 @match 范围内` } };
  return { ok: true, url };
}