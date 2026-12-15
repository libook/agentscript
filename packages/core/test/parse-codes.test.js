// 解析错误码是界面本地化的接口（ADR-0012）：界面按码取文案，原始中文 message 只作详情。
// 这些码一旦被界面引用就不能随手改，所以逐个钉住。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseScript, assertSchemaShape, ScriptParseError } from '../src/index.js';

const META = `// @name t
// @match https://example.com/*
// @entry https://example.com/x`;
const SCHEMA = `{ "params": { "type":"object", "properties": {} } }`;
const wrap = (meta, schema, body = 'async (p) => 1;') =>
  `// ==AgentScript==\n${meta}\n// ==/AgentScript==\n` +
  (schema == null ? '' : `/* @schema\n${schema}\n*/\n`) +
  `${body}\n`;

function codeOf(fn) {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ScriptParseError, `应当抛 ScriptParseError，实际是 ${e}`);
    return e.code;
  }
  assert.fail('应当抛错');
}

const PARSE_CASES = [
  ['PARSE_MISSING_META_BLOCK', () => parseScript('async (p) => 1;')],
  ['PARSE_DUPLICATE_TAG', () => parseScript(wrap(`${META}\n// @name t2`, SCHEMA))],
  ['PARSE_MISSING_NAME', () => parseScript(wrap('// @match https://e.com/*\n// @entry https://e.com/x', SCHEMA))],
  ['PARSE_MISSING_MATCH', () => parseScript(wrap('// @name t\n// @entry https://e.com/x', SCHEMA))],
  ['PARSE_MISSING_ENTRY', () => parseScript(wrap('// @name t\n// @match https://e.com/*', SCHEMA))],
  ['PARSE_BAD_MATCH_PATTERN', () => parseScript(wrap(META.replace('https://example.com/*', 'example.com/*'), SCHEMA))],
  ['PARSE_BAD_MATCH_HOST', () => parseScript(wrap(META.replace('https://example.com/*', 'https://*.*.com/*'), SCHEMA))],
  // @match 按 Chrome match pattern 校验（ADR-0015 / ADR-0021）：端口可选但须合法，
  // 非 http(s) 协议、<all_urls>、非法方法列表各有专门的码
  ['PARSE_BAD_MATCH_PORT', () => parseScript(wrap(META.replace('https://example.com/*', 'http://example.com:99999/*'), SCHEMA))],
  ['PARSE_MATCH_SCHEME', () => parseScript(wrap(META.replace('https://example.com/*', 'file://example.com/*'), SCHEMA))],
  ['PARSE_MATCH_ALL_URLS', () => parseScript(wrap(META.replace('https://example.com/*', '<all_urls>'), SCHEMA))],
  ['PARSE_BAD_METHODS', () => parseScript(wrap(`${META}\n// @methods *`, SCHEMA))],
  // 装了也永远调不通的脚本不该装得上：探针（占位值全填 x）渲染结果必须落在 @match 内、
  // 且不在 @exclude 内
  ['PARSE_ENTRY_OUTSIDE_MATCH', () => parseScript(wrap(
    '// @name t\n// @match https://example.com/*\n// @entry https://other.example/{{id}}',
    '{ "params": { "type":"object", "properties": { "id": {"type":"string"} } } }',
  ))],
  ['PARSE_ENTRY_EXCLUDED', () => parseScript(wrap(`${META}\n// @exclude https://example.com/x`, SCHEMA))],
  ['PARSE_BAD_TIMEOUT', () => parseScript(wrap(`${META}\n// @timeout 0`, SCHEMA))],
  ['PARSE_MISSING_SCHEMA', () => parseScript(wrap(META, null))],
  ['PARSE_MULTIPLE_SCHEMA', () => parseScript(`${wrap(META, SCHEMA)}/* @schema\n{}\n*/\n`)],
  ['PARSE_SCHEMA_BEFORE_META', () => parseScript(`/* @schema\n${SCHEMA}\n*/\n${wrap(META, null)}`)],
  ['PARSE_CODE_BEFORE_SCHEMA', () => parseScript(`// ==AgentScript==\n${META}\n// ==/AgentScript==\nconst x = 1;\n/* @schema\n${SCHEMA}\n*/\nasync (p) => 1;\n`)],
  ['PARSE_SCHEMA_BAD_JSON', () => parseScript(wrap(META, '{ "params": '))],
  ['PARSE_SCHEMA_MISSING_PARAMS', () => parseScript(wrap(META, '{}'))],
  ['PARSE_ENTRY_PLACEHOLDER_UNDECLARED', () => parseScript(wrap(META.replace('/x', '/{{id}}'), SCHEMA))],
  ['PARSE_MISSING_BODY', () => parseScript(wrap(META, SCHEMA, ''))],
];

for (const [code, fn] of PARSE_CASES) {
  test(`解析错误码 ${code}`, () => assert.equal(codeOf(fn), code));
}

const SHAPE_CASES = [
  ['SCHEMA_NOT_OBJECT', 'not-an-object'],
  ['SCHEMA_TYPE_EMPTY', { type: [] }],
  ['SCHEMA_TYPE_INVALID', { type: 'str' }],
  ['SCHEMA_REQUIRED_INVALID', { required: [1] }],
  ['SCHEMA_ENUM_INVALID', { enum: [] }],
  ['SCHEMA_PATTERN_NOT_STRING', { pattern: 1 }],
  ['SCHEMA_PATTERN_BAD_REGEX', { pattern: '(' }],
  ['SCHEMA_NUMBER_EXPECTED', { minimum: '1' }],
  ['SCHEMA_INTEGER_EXPECTED', { minLength: -1 }],
  ['SCHEMA_OBJECT_EXPECTED', { properties: [] }],
  ['SCHEMA_ARRAY_EXPECTED', { anyOf: [] }],
];

for (const [code, schema] of SHAPE_CASES) {
  test(`Schema 形状错误码 ${code}`, () => assert.equal(codeOf(() => assertSchemaShape(schema)), code));
}

test('parseScript 包住形状错误时保留内层码（界面要能说出具体哪一条）', () => {
  assert.equal(codeOf(() => parseScript(wrap(META, '{ "params": { "type": "str" } }'))), 'SCHEMA_TYPE_INVALID');
});

test('错误仍带行号与中文详情（详情用于排障，不能因为加了码就丢）', () => {
  try {
    parseScript(wrap(META, '{ "params": '));
    assert.fail('应当抛错');
  } catch (e) {
    assert.equal(e.code, 'PARSE_SCHEMA_BAD_JSON');
    assert.match(e.message, /第 \d+ 行/);
    assert.match(e.message, /不是合法 JSON/);
  }
});
