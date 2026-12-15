// @match 按 Chrome match pattern 校验（ADR-0015）。这里钉两件事：
//   ① 解析期的取舍——什么收、什么拒、拒的理由是哪一个码；
//   ② 判定语义——宿主侧 urlMatchesPattern 与注入期用的正则源码必须同结论。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateMatchPattern, urlMatchesPattern, matchScope, matchRegexSource, parseScript, checkInvocation, ScriptParseError,
} from '../src/index.js';

const codeOf = (fn) => {
  try { fn(); } catch (e) {
    assert.ok(e instanceof ScriptParseError, `应当抛 ScriptParseError，实际是 ${e}`);
    return e.code;
  }
  return assert.fail('应当抛错');
};

test('合法的匹配模式一律收下（含可选端口）', () => {
  for (const p of [
    'https://example.com/*',
    'http://example.com/admin/*',
    '*://example.com/*',
    'https://*.example.com/*',
    '*://*/*',
    'https://example.com/a/b/*?x=*',
    'https://Example.COM/*', // scheme 与 host 大小写不敏感
    'http://127.0.0.1:8787/*', // 可选端口：写了端口只匹配该端口
    'https://example.com:443/*',
    'https://*.example.com:8443/*',
    '*://*:8080/*',
  ]) {
    assert.doesNotThrow(() => validateMatchPattern(p), p);
  }
});

test('拒绝的写法各自落到专门的码上，而不是笼统的「非法模式」', () => {
  // 端口必须是 1–65535 的整数（ADR-0021：端口可选，但只接受合法端口）
  assert.equal(codeOf(() => validateMatchPattern('http://example.com:0/*')), 'PARSE_BAD_MATCH_PORT');
  assert.equal(codeOf(() => validateMatchPattern('http://example.com:65536/*')), 'PARSE_BAD_MATCH_PORT');
  assert.equal(codeOf(() => validateMatchPattern('http://example.com:abc/*')), 'PARSE_BAD_MATCH_PORT');
  // IPv6 字面量仍不支持（非法的 host，而不是端口）
  assert.equal(codeOf(() => validateMatchPattern('http://[::1]/*')), 'PARSE_BAD_MATCH_HOST');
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
});

test('匹配语义：端口可选——没写端口覆盖该主机所有端口，写了就只匹配该端口', () => {
  const m = (url, p) => urlMatchesPattern(url, p);
  assert.ok(m('http://example.com:8080/x', 'http://example.com/*'));
  assert.ok(m('http://example.com:8080/x', 'http://example.com:8080/*'));
  assert.ok(!m('http://example.com:8081/x', 'http://example.com:8080/*'));
  // 默认端口按 scheme 归一：URL 里省略或显式写出 80/443 都算同一个端口
  assert.ok(m('https://example.com/x', 'https://example.com:443/*'));
  assert.ok(m('https://example.com:443/x', 'https://example.com:443/*'));
  assert.ok(m('http://example.com:80/x', 'http://example.com:80/*'));
  assert.ok(!m('https://example.com/x', 'https://example.com:8443/*'));
  assert.ok(m('https://example.com:8443/x', 'https://example.com:8443/*'));
});

test('matchScope：任意站点 / 多站点 / 单站点', () => {
  assert.deepEqual(matchScope(['*://*/*']), { level: 'any', hosts: [] });
  assert.deepEqual(matchScope(['https://a.com/*', 'http://*/*']), { level: 'any', hosts: [] });
  assert.deepEqual(matchScope(['https://a.com/*', 'https://b.com/*']), { level: 'multi', hosts: ['a.com', 'b.com'] });
  assert.deepEqual(matchScope(['https://a.com/*']), { level: 'single', hosts: ['a.com'] });
  assert.deepEqual(matchScope(['https://a.com:8080/*']), { level: 'single', hosts: ['a.com:8080'] });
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
    'http://127.0.0.1:8787/*',
    'https://example.com:8443/*',
    '*://*:8080/*',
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
    'https://example.com:8443/x',
    'https://example.com:8443/y?z=1',
    'http://example.com:8080/x',
    'https://example.com:8080/x',
  ];
  for (const p of patterns) {
    const re = new RegExp(matchRegexSource([p]));
    for (const u of urls) {
      const url = new URL(u);
      // 与引擎的包裹头同一口径：scheme//hostname[:port] + pathname + search（端口归一化）
      const port = url.port || (url.protocol === 'http:' ? '80' : url.protocol === 'https:' ? '443' : '');
      const subject = `${url.protocol.toLowerCase()}//${url.hostname.toLowerCase()}${port ? `:${port}` : ''}${url.pathname}${url.search}`;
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
  assert.equal(lineOfMatch(['https://example.com:0/*', 'https://example.com/*'], 'PARSE_BAD_MATCH_PORT'), 4);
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

const withMeta = (extra, { entry = 'https://example.com/items/{{id}}', match = ['https://example.com/*'] } = {}) => [
  '// ==AgentScript==',
  '// @name t',
  ...match.map((m) => `// @match ${m}`),
  ...extra,
  `// @entry ${entry}`,
  '// ==/AgentScript==',
  '/* @schema',
  '{ "params": { "type": "object", "properties": { "id": { "type": "string" } } } }',
  '*/',
  "async (p) => p;",
].join('\n');

test('@exclude 可多条、语法与 @match 相同（含可选端口）；非法条目行号指向那一条', () => {
  const cap = parseScript(withMeta([
    '// @exclude https://example.com/items/secret/*',
    '// @exclude http://127.0.0.1:8787/admin/*',
  ]));
  assert.deepEqual(cap.excludes, ['https://example.com/items/secret/*', 'http://127.0.0.1:8787/admin/*']);
  assert.deepEqual(cap.methods, ['GET', 'HEAD'], '未声明 @methods 时默认只读');

  try {
    parseScript(withMeta(['// @exclude https://example.com/*', '// @exclude https://example.com:99999/*']));
    assert.fail('应当抛错');
  } catch (e) {
    assert.equal(e.code, 'PARSE_BAD_MATCH_PORT');
    assert.equal(e.line, 5, '第 2 条 @exclude 在第 5 行（name + match = 2 行之后）');
    assert.match(e.message, /@exclude/);
  }
});

test('@methods：逗号分隔、大小写归一、去重；空或未知方法或 * 拒绝', () => {
  const cap = parseScript(withMeta(['// @methods post, PUT, post']));
  assert.deepEqual(cap.methods, ['POST', 'PUT']);

  for (const bad of ['*', 'GET, FETCH', '']) {
    try {
      parseScript(withMeta([`// @methods ${bad}`]));
      assert.fail(`应当拒绝 @methods ${bad}`);
    } catch (e) {
      assert.equal(e.code, 'PARSE_BAD_METHODS');
      assert.equal(e.line, 4, '@methods 行号应指向该标签所在行');
    }
  }
});

test('checkInvocation：入口渲染结果必须落在 @match 内且不在 @exclude 内', () => {
  const cap = parseScript(withMeta(['// @exclude https://example.com/items/sec*']));
  assert.deepEqual(checkInvocation(cap, { id: 'a1' }), { ok: true, url: 'https://example.com/items/a1' });
  const denied = checkInvocation(cap, { id: 'secret1' });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'URL_MISMATCH');
  assert.match(denied.error.message, /@exclude/);
});

test('@entry 落进 @exclude：PARSE_ENTRY_EXCLUDED，行号指向 @entry', () => {
  // 占位值按 x 计：https://example.com/items/x 被 @exclude 模式排除
  const source = withMeta(['// @exclude https://example.com/items/*']);
  try {
    parseScript(source);
    assert.fail('应当抛错');
  } catch (e) {
    assert.equal(e.code, 'PARSE_ENTRY_EXCLUDED');
    assert.equal(e.line, 5);
    assert.match(e.message, /第 5 行/);
  }
});
