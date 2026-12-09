import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAgentScriptUrl, isHtmlType, checkInstallable, installBannerPlan } from '../src/direct-install.js';

const SCRIPT = `// ==AgentScript==
// @name todos
// @match https://example.com/*
// @entry https://example.com/x
// ==/AgentScript==
/* @schema
{ "params": { "type": "object", "properties": {}, "additionalProperties": false } }
*/
async () => ({});
`;

test('URL 判定：只看路径是否以 .agent.js 结尾', () => {
  assert.equal(isAgentScriptUrl('https://x.dev/a.agent.js'), true);
  assert.equal(isAgentScriptUrl('https://x.dev/dir/a.agent.js?raw=1'), true); // 查询串不算路径
  assert.equal(isAgentScriptUrl('https://x.dev/a.agent.js.html'), false);
  assert.equal(isAgentScriptUrl('https://x.dev/a.js'), false);
  assert.equal(isAgentScriptUrl('about:blank'), false);
  assert.equal(isAgentScriptUrl('不是 URL'), false);
});

test('HTML 类型识别：带 charset 参数与 xhtml 都算网页', () => {
  assert.equal(isHtmlType('text/html; charset=utf-8'), true);
  assert.equal(isHtmlType('application/xhtml+xml'), true);
  assert.equal(isHtmlType('text/plain; charset=utf-8'), false);
  assert.equal(isHtmlType('application/javascript'), false);
  assert.equal(isHtmlType(undefined), false);
});

test('GitHub blob 页：URL 像脚本但渲染成 HTML → 不弹安装', () => {
  const v = checkInstallable({ url: 'https://github.com/u/r/blob/main/x.agent.js', contentType: 'text/html; charset=utf-8', text: SCRIPT });
  assert.deepEqual(v, { ok: false, reason: 'html-document' });
});

test('raw 链接：text/plain + 合法脚本 → 可安装', () => {
  const v = checkInstallable({ url: 'https://raw.githubusercontent.com/u/r/main/x.agent.js', contentType: 'text/plain; charset=utf-8', text: SCRIPT });
  assert.equal(v.ok, true);
});

test('披着 JS 外衣的网页（SPA 兜底返回 HTML 但声明 text/plain）→ 解析挡住', () => {
  const v = checkInstallable({ url: 'https://spa.dev/missing.agent.js', contentType: 'text/plain', text: '<!doctype html><html><body>Not found</body></html>' });
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'parse-failed');
  assert.ok(v.message, '要保留解析错误原文，便于排查');
  assert.ok(v.code, '要带上稳定错误码，界面才能按码本地化（ADR-0012）');
});

test('路径不匹配 / 内容为空：都不进安装流程', () => {
  assert.equal(checkInstallable({ url: 'https://x.dev/readme.md', contentType: 'text/plain', text: SCRIPT }).reason, 'not-agent-script-url');
  assert.equal(checkInstallable({ url: 'https://x.dev/a.agent.js', contentType: 'text/plain', text: '   ' }).reason, 'empty');
});

// 横幅策略：什么时候出声、出声说什么。沉默的两类必须沉默——GitHub blob 页、
// 普通网页里冒出一条"装不了"的横幅，比不出声更糟。
// 这里只判"出不出声、给不给按钮、属于哪一类"，不拼文案（文案由调用方走 i18n）。
test('横幅策略：该沉默的沉默，该解释的解释', () => {
  assert.deepEqual(installBannerPlan({ ok: true }), { show: true, installable: true });
  assert.deepEqual(installBannerPlan({ ok: false, reason: 'html-document' }), { show: false });
  assert.deepEqual(installBannerPlan({ ok: false, reason: 'not-agent-script-url' }), { show: false });

  const broken = installBannerPlan({ ok: false, reason: 'parse-failed', code: 'PARSE_MISSING_SCHEMA', message: '缺少 /* @schema */ 块\n   第 9 行' });
  assert.equal(broken.show, true);
  assert.equal(broken.installable, false, '装不了就不能给安装按钮，点了也只会失败');
  assert.equal(broken.reason, 'parse-failed');
  assert.equal(broken.code, 'PARSE_MISSING_SCHEMA', '码要原样带出去，界面按码取文案');
  assert.equal(broken.detail, '缺少 /* @schema */ 块', '详情只放一行');
  assert.ok(!broken.detail.includes('第 9 行'), '横幅只放一行');

  const empty = installBannerPlan({ ok: false, reason: 'empty' });
  assert.deepEqual(empty, { show: true, installable: false, reason: 'empty' });
});
