import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseScript, scriptWarnings, normalizeUpdateUrl } from '../src/index.js';

function src(lines) {
  return [
    '// ==AgentScript==',
    '// @name update-demo',
    '// @description 读取页面标题并声明更新地址',
    ...lines,
    '// @match https://example.com/*',
    '// @entry https://example.com/x',
    '// ==/AgentScript==',
    '/* @schema',
    '{ "params": { "type": "object", "properties": {} } }',
    '*/',
    '({',
    '  assertCompatible() { return true; },',
    '  async run() { return { ok: true }; },',
    '})',
  ].join('\n');
}

test('@updateURL：合法 https 地址进入解析结果的 updateUrl', () => {
  const source = src(['// @updateURL https://example.com/scripts/demo.agent.js']);
  const cap = parseScript(source);
  assert.equal(cap.updateUrl, 'https://example.com/scripts/demo.agent.js');
  assert.deepEqual(scriptWarnings(source, cap), []);

  for (const value of [
    'https://example.com:8443/x.agent.js?v=1',
    'HTTPS://Example.com/x.agent.js',
    'https://127.0.0.1/x.agent.js',
    'https://[::1]/x.agent.js',
    'https://example.com/x.agent.js#frag',
  ]) {
    assert.equal(normalizeUpdateUrl(value), value, value);
  }
});

test('@updateURL：缺失时为 null 且无警告', () => {
  const cap = parseScript(src([]));
  assert.equal(cap.updateUrl, null);
  assert.deepEqual(scriptWarnings(src([]), cap), []);
});

test('@updateURL：http/相对/凭据/占位符/空值/非法端口均不采用并给警告', () => {
  const cases = [
    'http://example.com/x.agent.js',
    '/relative/x.agent.js',
    'example.com/x.agent.js',
    'https://user:secret@example.com/x.agent.js',
    'https://@example.com/x.agent.js',
    'ftp://example.com/x.agent.js',
    'https://example.com/{{id}}.agent.js',
    'https://example.com:0/x.agent.js',
    'https://example.com:70000/x.agent.js',
    'https://example.com/a b.agent.js',
    'https:///no-host',
    '',
  ];
  for (const value of cases) {
    const source = src([`// @updateURL ${value}`]);
    const cap = parseScript(source);
    assert.equal(cap.updateUrl, null, value);
    const warnings = scriptWarnings(source, cap);
    assert.deepEqual(warnings.map((w) => w.code), ['WARN_BAD_UPDATE_URL'], value);
    // @updateURL 在第 4 行（1-based）
    assert.equal(warnings[0].line, 4, value);
    assert.ok(warnings[0].message.length > 0);
  }
});

test('@updateURL：空标签只给警告，不阻断解析', () => {
  const source = src(['// @updateURL']);
  const cap = parseScript(source);
  assert.equal(cap.updateUrl, null);
  const [warn] = scriptWarnings(source, cap);
  assert.equal(warn.code, 'WARN_BAD_UPDATE_URL');
  assert.match(warn.message, /为空/);
});

test('@updateURL：重复标签仍是解析错误', () => {
  const source = src([
    '// @updateURL https://example.com/a.agent.js',
    '// @updateURL https://example.com/b.agent.js',
  ]);
  assert.throws(() => parseScript(source), (err) => err.code === 'PARSE_DUPLICATE_TAG');
});
