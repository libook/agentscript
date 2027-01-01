import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  UPDATE_TIMEOUT_MS,
  UPDATE_MAX_BYTES,
  updateUrlOf,
  fetchUpdateSource,
  compareUpdate,
  checkUpdate,
} from '../src/update-check.js';

function makeSource({
  namespace = 'demo',
  name = 'get-item',
  version = '1.0.0',
  updateUrl = 'https://example.com/scripts/get-item.agent.js',
  body = 'async run() { return { ok: true }; }',
} = {}) {
  const ns = namespace ? `// @namespace   ${namespace}\n` : '';
  const up = updateUrl ? `// @updateURL   ${updateUrl}\n` : '';
  return `// ==AgentScript==
// @name        ${name}
${ns}// @description 读取示例站点的标题用于测试
// @version     ${version}
${up}// @match       https://example.com/*
// @entry       https://example.com/x
// ==/AgentScript==
/* @schema
{ "params": { "type": "object", "properties": {} } }
*/
({
  assertCompatible() { return true; },
  ${body}
})
`;
}

function makeInstalled(overrides = {}) {
  const source = makeSource(overrides);
  return {
    id: `${overrides.namespace === undefined ? 'demo' : overrides.namespace}/${overrides.name ?? 'get-item'}`,
    version: overrides.version ?? '1.0.0',
    updateUrl: overrides.updateUrl === undefined ? 'https://example.com/scripts/get-item.agent.js' : overrides.updateUrl,
    source,
  };
}

test('默认限制：15 秒超时、1 MiB 上限', () => {
  assert.equal(UPDATE_TIMEOUT_MS, 15_000);
  assert.equal(UPDATE_MAX_BYTES, 1024 * 1024);
});

test('updateUrlOf：读记录字段；旧记录从源码惰性解析；无效值返回 null', () => {
  assert.equal(
    updateUrlOf({ updateUrl: 'https://example.com/a.agent.js', source: '' }),
    'https://example.com/a.agent.js',
  );
  assert.equal(updateUrlOf({ updateUrl: null, source: 'garbage' }), null);
  // 旧记录没有 updateUrl 字段
  assert.equal(
    updateUrlOf({ source: makeSource() }),
    'https://example.com/scripts/get-item.agent.js',
  );
  // 旧记录源码带 http 地址 → 视为没有可用更新地址
  assert.equal(
    updateUrlOf({ source: makeSource({ updateUrl: 'http://example.com/a.agent.js' }) }),
    null,
  );
});

test('fetchUpdateSource：成功抓取并带上安全选项', async () => {
  let seen = null;
  const fetchImpl = async (url, options) => {
    seen = { url, options };
    return new Response('// script', { status: 200, headers: { 'content-type': 'text/plain' } });
  };
  const result = await fetchUpdateSource('https://example.com/a.agent.js', { fetchImpl });
  assert.deepEqual(result, { ok: true, source: '// script', url: 'https://example.com/a.agent.js' });
  assert.equal(seen.url, 'https://example.com/a.agent.js');
  assert.equal(seen.options.method, 'GET');
  assert.equal(seen.options.credentials, 'omit');
  assert.equal(seen.options.cache, 'no-store');
  assert.equal(seen.options.referrerPolicy, 'no-referrer');
  assert.equal(seen.options.redirect, 'follow');
  assert.ok(seen.options.signal instanceof AbortSignal);
});

test('fetchUpdateSource：拒绝非 https/非法地址，不发请求', async () => {
  let called = 0;
  const fetchImpl = async () => {
    called += 1;
    return new Response('x');
  };
  for (const url of ['http://example.com/a.agent.js', 'https://u:p@example.com/a.agent.js', '/rel', '']) {
    const result = await fetchUpdateSource(url, { fetchImpl });
    assert.deepEqual(result, { ok: false, reason: 'invalid-url' }, url);
  }
  assert.equal(called, 0);
});

test('fetchUpdateSource：HTTP 错误、网络错误、超时各自有明确原因', async () => {
  const notFound = await fetchUpdateSource('https://example.com/a.agent.js', {
    fetchImpl: async () => new Response('no', { status: 404 }),
  });
  assert.deepEqual(notFound, { ok: false, reason: 'http-error', status: 404 });

  const network = await fetchUpdateSource('https://example.com/a.agent.js', {
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(network.ok, false);
  assert.equal(network.reason, 'network-error');
  assert.match(network.detail, /offline/);

  const timeout = await fetchUpdateSource('https://example.com/a.agent.js', {
    timeoutMs: 20,
    fetchImpl: (url, options) =>
      new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      }),
  });
  assert.deepEqual(timeout, { ok: false, reason: 'timeout' });
});

test('fetchUpdateSource：响应体超过上限直接报错（不截断）', async () => {
  const big = 'x'.repeat(2048);
  const byStream = await fetchUpdateSource('https://example.com/a.agent.js', {
    maxBytes: 1024,
    fetchImpl: async () => new Response(big, { status: 200 }),
  });
  assert.deepEqual(byStream, { ok: false, reason: 'too-large', maxBytes: 1024 });

  const byHeader = await fetchUpdateSource('https://example.com/a.agent.js', {
    maxBytes: 1024,
    fetchImpl: async () =>
      new Response(big, { status: 200, headers: { 'content-length': String(big.length) } }),
  });
  assert.deepEqual(byHeader, { ok: false, reason: 'too-large', maxBytes: 1024 });

  const exact = await fetchUpdateSource('https://example.com/a.agent.js', {
    maxBytes: 2048,
    fetchImpl: async () => new Response(big, { status: 200 }),
  });
  assert.equal(exact.ok, true);
  assert.equal(exact.source.length, 2048);
});

test('compareUpdate：内容相同为已是最新；内容不同为可更新（含版本未变提示）', () => {
  const installed = makeInstalled();
  assert.equal(compareUpdate(installed, installed.source).kind, 'up-to-date');

  const newer = makeSource({ version: '1.1.0', body: 'async run() { return { ok: 2 }; }' });
  const changed = compareUpdate(installed, newer);
  assert.equal(changed.kind, 'update-available');
  assert.equal(changed.installedVersion, '1.0.0');
  assert.equal(changed.version, '1.1.0');
  assert.equal(changed.versionUnchanged, false);
  assert.equal(changed.id, 'demo/get-item');

  // 版本号未变但内容变了
  const sameVer = compareUpdate(installed, makeSource({ body: 'async run() { return { ok: 3 }; }' }));
  assert.equal(sameVer.kind, 'update-available');
  assert.equal(sameVer.versionUnchanged, true);

  // 版本号变低（回滚）仍按内容变化提供更新
  const rollback = compareUpdate(makeInstalled({ version: '1.2.0' }), makeSource({ version: '1.1.0', body: 'async run() { return { ok: 4 }; }' }));
  assert.equal(rollback.kind, 'update-available');
  assert.equal(rollback.version, '1.1.0');
  assert.equal(rollback.installedVersion, '1.2.0');
});

test('compareUpdate：标识改变明确分类，不当作已是最新', () => {
  const installed = makeInstalled();
  const renamed = makeSource({ name: 'get-item-v2', version: '1.1.0' });
  const result = compareUpdate(installed, renamed);
  assert.equal(result.kind, 'identity-changed');
  assert.equal(result.fromId, 'demo/get-item');
  assert.equal(result.toId, 'demo/get-item-v2');

  // 仅改命名空间同样算标识改变
  const moved = makeSource({ namespace: 'other', version: '1.1.0' });
  const result2 = compareUpdate(installed, moved);
  assert.equal(result2.kind, 'identity-changed');
  assert.equal(result2.toId, 'other/get-item');
});

test('compareUpdate：返回 HTML、meta 文件、语法错误给 invalid-source 与稳定码', () => {
  const installed = makeInstalled();
  const html = compareUpdate(installed, '<!doctype html><html><body>GitHub blob</body></html>');
  assert.equal(html.kind, 'invalid-source');
  assert.equal(html.code, 'PARSE_MISSING_META_BLOCK');

  const metaOnly = compareUpdate(installed, '// ==AgentScript==\n// @name x\n// ==/AgentScript==\n');
  assert.equal(metaOnly.kind, 'invalid-source');
  assert.equal(metaOnly.code, 'PARSE_MISSING_MATCH');

  // 缺 @schema 的文本（完整元数据但无 schema 块）
  const noSchema = makeSource().replace(/\/\* @schema[\s\S]*?\*\//, '');
  const schemaMissing = compareUpdate(installed, noSchema);
  assert.equal(schemaMissing.kind, 'invalid-source');
  assert.equal(schemaMissing.code, 'PARSE_MISSING_SCHEMA');

  const badSyntax = compareUpdate(installed, makeSource({ body: 'async run( { return 1; }' }));
  assert.equal(badSyntax.kind, 'invalid-source');
  assert.equal(badSyntax.code, 'JS_SYNTAX_ERROR');
});

test('checkUpdate：无地址、抓取失败、可更新三种结果，并只在候选更新时带源码', async () => {
  const installed = makeInstalled();
  assert.equal((await checkUpdate({ ...installed, updateUrl: null })).kind, 'no-update-url');

  const failed = await checkUpdate(installed, {
    fetchImpl: async () => new Response('gone', { status: 410 }),
  });
  assert.equal(failed.kind, 'fetch-failed');
  assert.equal(failed.reason, 'http-error');
  assert.equal(failed.status, 410);

  const newer = makeSource({ version: '1.1.0', body: 'async run() { return { ok: 9 }; }' });
  const ok = await checkUpdate(installed, { fetchImpl: async () => new Response(newer, { status: 200 }) });
  assert.equal(ok.kind, 'update-available');
  assert.equal(ok.source, newer);
  assert.equal(ok.updateUrl, 'https://example.com/scripts/get-item.agent.js');

  const same = await checkUpdate(installed, { fetchImpl: async () => new Response(installed.source, { status: 200 }) });
  assert.equal(same.kind, 'up-to-date');
  assert.equal(same.source, undefined);
});
