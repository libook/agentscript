import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateParams, renderEntry, urlMatchesPattern, checkInvocation } from '../src/index.js';

const contract = {
  params: {
    type: 'object',
    properties: { id: { type: 'string' }, page: { type: 'integer', minimum: 1 } },
    required: ['id'],
    additionalProperties: false,
  },
};
const cap = {
  contract,
  entry: 'https://example.com/items/{{id}}?page={{page}}',
  matches: ['https://example.com/items/*'],
};

test('参数校验：合法参数通过并返回错误列表为空', () => {
  const r = validateParams(contract.params, { id: 'a1', page: 2 });
  assert.equal(r.valid, true);
});

test('参数校验：缺必填、类型错、多余属性均拒绝', () => {
  assert.equal(validateParams(contract.params, {}).valid, false);
  assert.equal(validateParams(contract.params, { id: 42 }).valid, false);
  assert.equal(validateParams(contract.params, { id: 'a', extra: 1 }).valid, false);
  assert.equal(validateParams(contract.params, { id: 'a', page: 0 }).valid, false);
});

test('参数校验：多余属性的报错只留一句可读结论', () => {
  const { errors } = validateParams(contract.params, { id: 'a', extra: 1 });
  assert.equal(errors.length, 1, `应只剩一条：${JSON.stringify(errors)}`);
  assert.match(errors[0], /Property "extra" is not allowed/);
  assert.doesNotMatch(errors[0], /False boolean schema/);
});

test('入口渲染：占位符替换且 URL 编码', () => {
  assert.equal(
    renderEntry('https://example.com/items/{{id}}', { id: 'a/b?c' }),
    'https://example.com/items/a%2Fb%3Fc',
  );
});

test('URL 匹配：scheme/host/path 与通配', () => {
  assert.ok(urlMatchesPattern('https://example.com/items/1', 'https://example.com/items/*'));
  assert.ok(urlMatchesPattern('https://sub.example.com/x', 'https://*.example.com/*'));
  assert.ok(urlMatchesPattern('https://example.com/x', 'https://*.example.com/*'));
  assert.ok(!urlMatchesPattern('https://evil.com/items/1', 'https://example.com/items/*'));
  assert.ok(!urlMatchesPattern('http://example.com/items/1', 'https://example.com/items/*'));
  assert.ok(!urlMatchesPattern('https://example.com/login', 'https://example.com/items/*'));
});

test('调用检查：渲染越界返回 URL_MISMATCH', () => {
  // 渲染结果跳出 match 范围（entry 模板本身合法但参数使 host 变化不可能——用路径越界构造）
  const badCap = { ...cap, entry: 'https://example.com/{{id}}', matches: ['https://example.com/items/*'] };
  const r = checkInvocation(badCap, { id: 'login' });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'URL_MISMATCH');
});

test('调用检查：参数不合法返回 INVALID_PARAMS（先于 URL 检查）', () => {
  const r = checkInvocation(cap, {});
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'INVALID_PARAMS');
});

test('调用检查：合法调用返回渲染后的 URL', () => {
  const r = checkInvocation(cap, { id: 'a1', page: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.url, 'https://example.com/items/a1?page=2');
});