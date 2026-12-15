import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPack, parsePack, packFileName, FORMAT_VERSION } from '../src/config-pack.js';

const src = (name, ns = null) => `// ==AgentScript==
// @name ${name}
${ns ? `// @namespace ${ns}\n` : ''}// @match https://example.com/*
// @entry https://example.com/x
// ==/AgentScript==
/* @schema
{ "params": { "type": "object", "properties": {}, "additionalProperties": false } }
*/
async () => ({});
`;

test('往返：导出再导入，源码与启用状态逐条一致', () => {
  const scripts = [
    { source: src('a', 'alice'), enabled: true, installedAt: '2026-12-01T00:00:00.000Z' },
    { source: src('b'), enabled: false },
  ];
  const pack = buildPack(scripts, { concurrency: 6 });
  const parsed = parsePack(JSON.stringify(pack));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0].source, scripts[0].source); // 逐字节
  assert.equal(parsed.entries[0].id, 'alice/a');
  assert.equal(parsed.entries[1].id, '/b');
  assert.equal(parsed.entries[1].enabled, false);
  assert.equal(parsed.settings.concurrency, 6);
});

test('导入条目带上 @exclude 与 @methods（批量审计要按它们显示权限范围）', () => {
  const source = src('a').replace('// @entry', '// @exclude https://example.com/private/*\n// @methods PUT, GET\n// @entry');
  const parsed = parsePack(JSON.stringify({ formatVersion: FORMAT_VERSION, scripts: [{ source }] }));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.entries[0].error, null);
  assert.deepEqual(parsed.entries[0].excludes, ['https://example.com/private/*']);
  assert.deepEqual(parsed.entries[0].methods, ['PUT', 'GET']);
});

test('包里不含宿主端信息，也不含批准标记', () => {
  const pack = buildPack([{ source: src('a'), enabled: true }], {});
  assert.deepEqual(Object.keys(pack).sort(), ['exportedAt', 'formatVersion', 'scripts', 'settings']);
  assert.equal(pack.formatVersion, FORMAT_VERSION);
  const text = JSON.stringify(pack);
  for (const forbidden of ['credential', 'stateDir', 'pairToken', 'approved']) {
    assert.equal(text.includes(forbidden), false, `不应包含 ${forbidden}`);
  }
  assert.deepEqual(Object.keys(pack.scripts[0]).sort(), ['enabled', 'installedAt', 'source']);
});

test('不认识的格式版本被拒绝——硬读会造出半个配置', () => {
  const bad = parsePack(JSON.stringify({ formatVersion: 99, scripts: [] }));
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'unsupported-version');
  assert.equal(bad.got, 99);
});

test('非法 JSON 与结构错误都被拒', () => {
  assert.equal(parsePack('{oops').reason, 'invalid-json');
  assert.equal(parsePack(JSON.stringify({ formatVersion: 1 })).reason, 'invalid-json');
  assert.equal(parsePack('[]').reason, 'invalid-json');
});

test('一条坏脚本不影响其他条：坏项带 error、无 id', () => {
  const pack = buildPack([
    { source: src('good'), enabled: true },
    { source: 'console.log(1)', enabled: true },
  ], {});
  const parsed = parsePack(pack);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.entries[0].error, null);
  assert.equal(parsed.entries[0].id, '/good');
  assert.ok(parsed.entries[1].error);
  assert.equal(parsed.entries[1].id, null);
});

// 上面那条用的是内联拼出来的包——它永远长成"我们以为的样子"。这份夹具是**真实导出**下来的
// 文件（带 exportedAt、installedAt: null、一条缺 @schema 的坏脚本），从盘上读，钉住三件事：
// 真实格式吃得下；坏条目不会拖垮整包；坏条目必须带出稳定的 errorCode——界面是按码取文案的，
// 只剩一句中文 error 的话，英文界面就会漏中文。
test('夹具：真实导出包能被吃下，坏条目带出 errorCode', () => {
  const text = readFileSync(new URL('./fixtures/pack-with-broken.json', import.meta.url), 'utf8');
  const parsed = parsePack(text);
  assert.equal(parsed.ok, true, '一条坏脚本不该让整包失败，否则用户没法只导好的那些');
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0].id, '/verify-good');
  assert.equal(parsed.entries[0].error, null);
  assert.equal(parsed.entries[1].id, null);
  assert.equal(parsed.entries[1].errorCode, 'PARSE_MISSING_SCHEMA');
  assert.equal(parsed.settings.concurrency, 6);
});

test('导出文件名带时间戳且可排序', () => {
  assert.equal(packFileName(new Date(2026, 11, 1, 9, 5)), 'agentscript-config-20261201-0905.json');
});
