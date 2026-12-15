// @match 按 Chrome match pattern 校验（ADR-0015）。这里钉两件事：
//   ① 解析期的取舍——什么收、什么拒、拒的理由是哪一个码；
//   ② 判定语义——宿主侧 urlMatchesPattern 与注入期用的正则源码必须同结论。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateMatchPattern, urlMatchesPattern, matchScope, matchRegexSource, parseScript, ScriptParseError,
} from '../src/index.js';

const codeOf = (fn) => {
  try { fn(); } catch (e) {
    assert.ok(e instanceof ScriptParseError, `应当抛 ScriptParseError，实际是 ${e}`);
    return e.code;
  }
  return assert.fail('应当抛错');
};

test('合法的匹配模式一律收下', () => {
  for (const p of [
    'https://example.com/*',
    'http://example.com/admin/*',
    '*://example.com/*',
    'https://*.example.com/*',
    '*://*/*',
    'https://example.com/a/b/*?x=*',
    'https://Example.COM/*', // scheme 与 host 大小写不敏感
  ]) {
    assert.doesNotThrow(() => validateMatchPattern(p), p);
  }
});

test('拒绝的写法各自落到专门的码上，而不是笼统的「非法模式」', () => {
  // 端口在规范里不属于匹配模式：放行等于装上一个永远匹配不上的脚本
  assert.equal(codeOf(() => validateMatchPattern('http://127.0.0.1:8787/*')), 'PARSE_MATCH_PORT');
  assert.equal(codeOf(() => validateMatchPattern('http://[::1]/*')), 'PARSE_MATCH_PORT');
  // 非 http(s) 协议是**有意**排除的，得说清是哪一种被排除
  assert.equal(codeOf(() => validateMatchPattern('file://example.com/*')), 'PARSE_MATCH_SCHEME');
  assert.equal(codeOf(() => validateMatchPattern('ftp://example.com/*')), 'PARSE_MATCH_SCHEME');
  // 用例都写 <all_urls>，指回 *://*/* 比只说「非法」有用
  assert.equal(codeOf(() => validateMatchPattern('<all_urls>')), 'PARSE_MATCH_ALL_URLS');
  assert.equal(codeOf(() => validateMatchPattern('example.com/*')), 'PARSE_BAD_MATCH_PATTERN');
  assert.equal(codeOf(() => validateMatchPattern('https://example.com')), 'PARSE_BAD_MATCH_PATTERN');
  assert.equal(codeOf(() => validateMatchPattern('https://*.*.com/*')), 'PARSE_BAD_MATCH_HOST');
});

test('匹配语义：scheme、主机通配、路径通配', () => {
  const m = (url, p) => urlMatchesPattern(url, p);
  assert.ok(m('https://example.com/items/1?x=1', 'https://example.com/items/*'));
  assert.ok(m('https://sub.example.com/x', 'https://*.example.com/*'));
  assert.ok(m('https://example.com/x', 'https://*.example.com/*'), '*.域名 要包含裸域名本身');
  assert.ok(m('https://example.com/x', '*://example.com/*'), '* 同时代表 http 与 https');
  assert.ok(m('http://example.com/x', '*://example.com/*'));
  assert.ok(!m('wss://example.com/x', '*://example.com/*'));
  assert.ok(!m('http://example.com/x', 'https://example.com/*'));
  assert.ok(!m('https://evil.com/items/1', 'https://example.com/items/*'));
  assert.ok(!m('https://example.com/login', 'https://example.com/items/*'));
  // 大小写：规范对 scheme 与 host 不敏感，路径敏感
  assert.ok(m('HTTPS://Example.COM/items/1', 'https://example.com/items/*'));
  assert.ok(!m('https://example.com/Items/1', 'https://example.com/items/*'));
  // 端口不参与比较（模式里也不允许写端口），所以同一主机的任意端口都算通过
  assert.ok(m('http://example.com:8080/x', 'http://example.com/*'));
});

test('matchScope：任意站点 / 多站点 / 单站点', () => {
  assert.deepEqual(matchScope(['*://*/*']), { level: 'any', hosts: [] });
  assert.deepEqual(matchScope(['https://a.com/*', 'http://*/*']), { level: 'any', hosts: [] });
  assert.deepEqual(matchScope(['https://a.com/*', 'https://b.com/*']), { level: 'multi', hosts: ['a.com', 'b.com'] });
  assert.deepEqual(matchScope(['https://a.com/*']), { level: 'single', hosts: ['a.com'] });
  assert.deepEqual(matchScope([]), { level: 'none', hosts: [] });
  assert.deepEqual(matchScope(['garbage']), { level: 'none', hosts: [] });
});

// 注入期的断言在页面里跑，页面里没有 core：core 把模式编成正则源码，页面只 test。
// 这条测试就是两份实现不许分家的护栏——表里每一项都是一次真实判定。
test('正则源码与原判定逐项一致（注入期断言不能比宿主侧松或紧）', () => {
  const patterns = [
    'https://example.com/*',
    'https://example.com/admin/*',
    '*://example.com/*',
    'https://*.example.com/*',
    'https://*.example.com/a/*/b',
    '*://*/*',
    'http://127.0.0.1/*',
  ];
  const urls = [
    'https://example.com/',
    'https://example.com/x?y=1',
    'https://example.com/admin/users',
    'https://example.com/Admin/users',
    'http://example.com/x',
    'https://sub.example.com/x',
    'https://a.b.example.com/a/1/b',
    'https://example.com/a/1/b',
    'http://127.0.0.1:8787/items/apple',
    'https://evil.com/x',
    'https://example.com.evil.com/x',
  ];
  for (const p of patterns) {
    const re = new RegExp(matchRegexSource([p]));
    for (const u of urls) {
      const url = new URL(u);
      // 与引擎的包裹头同一口径：scheme//hostname + pathname + search
      const subject = `${url.protocol.toLowerCase()}//${url.hostname.toLowerCase()}${url.pathname}${url.search}`;
      assert.equal(re.test(subject), urlMatchesPattern(u, p), `${p} × ${u}`);
    }
  }
});

test('一条可用模式都没有时，正则源码谁都不匹配（宁可不跑）', () => {
  const re = new RegExp(matchRegexSource([]));
  assert.equal(re.test('https://example.com/x'), false);
  assert.equal(new RegExp(matchRegexSource(['garbage'])).test('https://example.com/x'), false);
});

// 多条 @match 里只有一条写错时，光说"模式不合法"不够——作者得逐条删着试才知道是哪一条。
// 实测过：删掉报错那条还看到同样的提示主体，很容易以为校验没更新。
test('多条 @match 只有一条写错：报错行号指向那一条', () => {
  const src = (matches) => [
    '// ==AgentScript==',
    '// @name wide',
    '// @description 测试',
    ...matches.map((m) => `// @match ${m}`),
    '// @entry https://example.com/',
    '// ==/AgentScript==',
    '/* @schema',
    '{ "params": { "type": "object", "properties": {} } }',
    '*/',
    "async () => 'ok';",
  ].join('\n');
  const lineOfMatch = (matches, expectCode) => {
    try { parseScript(src(matches)); } catch (e) {
      assert.equal(e.code, expectCode);
      return e.line;
    }
    return assert.fail('应当抛错');
  };
  // 第 1 条写错 → 第 4 行；第 2 条写错 → 第 5 行（行号跟着那条走，不是固定值）
  assert.equal(lineOfMatch(['http://127.0.0.1:8787/*', 'https://example.com/*'], 'PARSE_MATCH_PORT'), 4);
  assert.equal(lineOfMatch(['https://example.com/*', 'https://example.com'], 'PARSE_BAD_MATCH_PATTERN'), 5);
  assert.equal(lineOfMatch(['https://example.com/*', '<all_urls>'], 'PARSE_MATCH_ALL_URLS'), 5);
});

test('@entry 落在 @match 之外：行号指向 @entry 那一行', () => {
  const source = [
    '// ==AgentScript==',
    '// @name wide',
    '// @description 测试',
    '// @match https://example.com/*',
    '// @entry https://other.example/',
    '// ==/AgentScript==',
    '/* @schema',
    '{ "params": { "type": "object", "properties": {} } }',
    '*/',
    "async () => 'ok';",
  ].join('\n');
  try {
    parseScript(source);
    assert.fail('应当抛错');
  } catch (e) {
    assert.equal(e.code, 'PARSE_ENTRY_OUTSIDE_MATCH');
    assert.equal(e.line, 5);
    assert.match(e.message, /第 5 行/);
  }
});
