import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkEntry, diagnoseScript, parseAndCheck, JS_ERROR_CODES } from '../src/script-check.js';
import { parseScriptEntry } from '../src/script-entry.js';
import { ScriptStore } from '../src/store.js';

// 元数据 7 行 + schema 3 行 = 10 行，脚本体从第 11 行开始
const BODY_START = 11;

function makeScript(body, { name = 'demo-check' } = {}) {
  return [
    '// ==AgentScript==',
    `// @name ${name}`,
    '// @description 验证脚本体静态检查的示例脚本',
    '// @version 1.0.0',
    '// @match https://example.com/*',
    '// @entry https://example.com/page',
    '// ==/AgentScript==',
    '/* @schema',
    '{ "params": { "type": "object", "properties": {}, "additionalProperties": false } }',
    '*/',
    body,
  ].join('\n');
}

test('合法入口形态：箭头函数、匿名函数、对象（含裸对象）都通过', () => {
  const bodies = [
    'async (params) => ({ ok: Boolean(params) });',
    '() => ({})',
    'async function () { return {}; }',
    '({ async run() { return {}; } })',
    '({ assertCompatible() { return true; }, async run(params) { return { params }; } })',
    '{ async run() { return {}; } }',
    'async (params) => {\n  return { ok: true };\n} // 末尾注释',
    '/* 前导注释 */ (async (params) => ({ ok: true })); // 尾随注释',
  ];
  for (const body of bodies) {
    const src = makeScript(body);
    const cap = parseAndCheck(src);
    assert.equal(cap.name, 'demo-check');
    assert.deepEqual(checkEntry(src, cap), [], body);
  }
});

test('语法错误：JS_SYNTAX_ERROR、行号落在脚本体，准备阶段即被拦住', () => {
  const src = makeScript('async () => {\n  const = 1;\n}');
  assert.throws(() => parseAndCheck(src), (err) => {
    assert.equal(err.code, JS_ERROR_CODES.SYNTAX);
    assert.equal(err.line, BODY_START + 1);
    assert.match(err.message, /不是合法的 JavaScript/);
    return true;
  });
  const diag = diagnoseScript(src);
  assert.equal(diag.cap, null);
  assert.deepEqual(diag.warnings, []);
  assert.equal(diag.errors.length, 1);
  assert.equal(diag.errors[0].code, 'JS_SYNTAX_ERROR');
  assert.equal(diag.errors[0].line, BODY_START + 1);
  // 带语法错的脚本不能进入批准卡片
  assert.throws(() => new ScriptStore(null).prepare(src), (err) => err.code === 'JS_SYNTAX_ERROR');
});

test('模块语法（export/import）不是脚本入口：按语法错误拦截', () => {
  const src = makeScript('export default async () => ({})');
  assert.throws(() => parseAndCheck(src), (err) => {
    assert.equal(err.code, JS_ERROR_CODES.SYNTAX);
    return true;
  });
});

test('入口形态错误：具名函数、多语句、非函数值、缺 run、assertCompatible 非函数', () => {
  const cases = [
    ['function main() { return {}; }', /具名函数/],
    ['async function main() {}', /具名函数/],
    ['(async function main() { return {}; })', /具名函数/],
    ['async () => ({});\nasync () => ({})', /单个表达式/],
    ['const f = async () => ({}); f();', /单个表达式/],
    ['123', /不能写成 Literal/],
    ['({})', /缺少 run/],
    ['({ async run() {}, assertCompatible: true })', /assertCompatible 必须是函数/],
    ['({ run: 42 })', /run 必须是函数/],
  ];
  for (const [body, pattern] of cases) {
    const src = makeScript(body);
    let error = null;
    try {
      parseAndCheck(src);
    } catch (e) {
      error = e;
    }
    assert.ok(error, `应拦截：${body}`);
    assert.equal(error.code, JS_ERROR_CODES.ENTRY_SHAPE, `${body}: ${error.message}`);
    assert.match(error.message, pattern, body);
    assert.equal(error.line, BODY_START, `${body} 的行号应指向脚本体首行`);
    const diag = diagnoseScript(src);
    assert.equal(diag.cap, null);
    assert.equal(diag.warnings.length, 0);
    assert.equal(diag.errors[0].code, 'JS_ENTRY_SHAPE');
  }
});

test('合法但缺兼容性断言：只出启发式警告，不算错误', () => {
  const src = makeScript('async () => ({})');
  const diag = diagnoseScript(src);
  assert.equal(diag.errors.length, 0);
  assert.ok(diag.cap);
  const codes = diag.warnings.map((w) => w.code);
  assert.ok(codes.includes('WARN_NO_ASSERT_COMPATIBLE'), codes.join(','));
  assert.ok(!codes.includes('WARN_DESCRIPTION'), '示例描述足够长，不应报描述警告');
  assert.ok(diag.warnings.every((w) => typeof w.message === 'string' && w.message.length > 0));

  // 准备批准卡片时附带警告，但不写入脚本库
  const prepared = new ScriptStore(null).prepare(src);
  assert.equal(prepared.id, '/demo-check');
  assert.deepEqual(prepared.warnings.map((w) => w.code), codes);
});

test('批量安装条目：坏脚本只标自己，错误码与文案保留在条目里', () => {
  const goodSrc = makeScript('({ assertCompatible() { return true; }, async run() { return {}; } })', { name: 'good-demo' });
  const badSrc = makeScript('function main() {}', { name: 'bad-demo' });
  const good = parseScriptEntry(goodSrc);
  assert.equal(good.error, null);
  assert.equal(good.id, '/good-demo');
  assert.deepEqual(good.warnings, []);
  const bad = parseScriptEntry(badSrc);
  assert.equal(bad.id, null);
  assert.equal(bad.errorCode, 'JS_ENTRY_SHAPE');
  assert.match(bad.error, /具名函数/);
  assert.equal(bad.source, badSrc);
});
