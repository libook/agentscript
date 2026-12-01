import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseScript, ScriptParseError } from '../src/index.js';

const wrap = (meta, schema, body = 'async (p) => 1;') =>
  `// ==AgentScript==\n${meta}\n// ==/AgentScript==\n/* @schema\n${schema}\n*/\n${body}\n`;

const BASE_META = `// @name t
// @match https://example.com/*
// @entry https://example.com/{{id}}`;
const BASE_SCHEMA = `{ "params": { "type":"object", "properties": { "id": {"type":"string"} } } }`;

test('拒绝：多个 @schema 块', () => {
  const src = wrap(BASE_META, BASE_SCHEMA) + '/* @schema\n{}\n*/';
  assert.throws(() => parseScript(src), /只允许一个/);
});

test('拒绝：@schema 块在元数据块之前', () => {
  const src = `/* @schema\n${BASE_SCHEMA}\n*/\n` + wrap(BASE_META, BASE_SCHEMA).replace(/\/\* @schema[\s\S]*?\*\/\n/, '');
  assert.throws(() => parseScript(src), /只允许一个|必须位于元数据块之后/);
});

test('拒绝：schema 非法 JSON，报错带行号', () => {
  const src = wrap(BASE_META, '{ "params": ');
  try {
    parseScript(src);
    assert.fail('应当抛错');
  } catch (e) {
    assert.ok(e instanceof ScriptParseError);
    assert.match(e.message, /第 \d+ 行/);
  }
});

test('拒绝：缺 params', () => {
  assert.throws(() => parseScript(wrap(BASE_META, '{ "returns": {} }')), /缺少 params/);
});

test('拒绝：@entry 占位符未在 params 声明', () => {
  assert.throws(
    () => parseScript(wrap(BASE_META, '{ "params": { "type":"object", "properties": {} } }')),
    /占位符 \{\{id\}\} 未在 params 中声明/,
  );
});

test('拒绝：缺 @name / @match / @entry', () => {
  assert.throws(() => parseScript(wrap('// @match https://e.com/*\n// @entry https://e.com/', BASE_SCHEMA)), /缺少 @name/);
  assert.throws(() => parseScript(wrap('// @name t\n// @entry https://e.com/', BASE_SCHEMA)), /缺少 @match/);
  assert.throws(() => parseScript(wrap('// @name t\n// @match https://e.com/*', BASE_SCHEMA)), /缺少 @entry/);
});

test('拒绝：非法 @timeout 与非法 @match', () => {
  assert.throws(() => parseScript(wrap(BASE_META + '\n// @timeout abc', BASE_SCHEMA)), /@timeout/);
  assert.throws(() => parseScript(wrap('// @name t\n// @match not-a-url\n// @entry https://e.com/', BASE_SCHEMA)), /非法 @match/);
});

test('拒绝：params 不是合法 JSON Schema', () => {
  assert.throws(
    () => parseScript(wrap(BASE_META, '{ "params": { "type": "strng" } }')),
    /不是合法 JSON Schema/,
  );
});

test('接受：@visible true 与自定义 @timeout', () => {
  const cap = parseScript(wrap(BASE_META + '\n// @timeout 5\n// @visible true', BASE_SCHEMA));
  assert.equal(cap.timeoutSeconds, 5);
  assert.equal(cap.visible, true);
});
test('拒绝：Userscript 定界符不再接受，报错提示迁移', () => {
  const src = wrap(BASE_META, BASE_SCHEMA)
    .replace('== AgentScript', '== UserScript')
    .replace('==AgentScript==', '==UserScript==')
    .replace('==/AgentScript==', '==/UserScript==');
  try {
    parseScript(src);
    assert.fail('应当抛错');
  } catch (e) {
    assert.ok(e instanceof ScriptParseError);
    assert.match(e.message, /缺少 ==AgentScript== 元数据块/);
    assert.match(e.message, /==UserScript==/); // 明确告诉用户怎么迁移
  }
});

test('接受：定界符大小写不敏感', () => {
  for (const tag of ['Agentscript', 'agentscript', 'AGENTSCRIPT']) {
    const src = wrap(BASE_META, BASE_SCHEMA)
      .replace(/==AgentScript==/g, `==${tag}==`)
      .replace(/==\/AgentScript==/g, `==/${tag}==`);
    assert.equal(parseScript(src).name, 't');
  }
});
