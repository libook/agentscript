import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { ScriptStore } from '../src/store.js';
import { memoryStorage } from '../src/channel.js';

// seam：仓库的标识语义（ADR-0007）与 1.0.0 前不做迁移的决定。
const src = (name, ns = null) => `// ==AgentScript==
// @name ${name}
${ns ? `// @namespace ${ns}\n` : ''}// @match https://example.com/*
// @entry https://example.com/x
// ==/AgentScript==
/* @schema
{ "params": { "type": "object", "properties": {}, "additionalProperties": false } }
*/
async () => ({ ok: true });
`;

const setup = () => {
  const storage = memoryStorage();
  return { storage, store: new ScriptStore(storage) };
};

test('同 name 不同 namespace 是两个脚本，互不覆盖', async () => {
  const { store } = setup();
  await store.install(store.prepare(src('todos', 'alice')));
  await store.install(store.prepare(src('todos', 'bob')));
  const all = await store.list();
  assert.deepEqual(all.map((s) => s.id).sort(), ['alice/todos', 'bob/todos']);
  // 无 namespace 的同一个 name 又是第三个
  await store.install(store.prepare(src('todos')));
  assert.equal((await store.list()).length, 3);
});

test('同标识再装是覆盖，且保留原有的启用状态', async () => {
  const { store } = setup();
  await store.install(store.prepare(src('todos', 'alice')));
  await store.setEnabled('alice/todos', false);
  const again = await store.install(store.prepare(src('todos', 'alice')));
  assert.equal(again.replacing, true);
  const rec = await store.get('alice/todos');
  assert.equal(rec.enabled, false, '覆盖是换代码，不是重置用户的选择');
});

test('停用的脚本不进能力摘要，但仍可查看与删除', async () => {
  const { store } = setup();
  await store.install(store.prepare(src('todos', 'alice')));
  await store.setEnabled('alice/todos', false);
  assert.equal((await store.capabilitySummaries()).length, 0);
  assert.equal((await store.list()).length, 1);
  assert.equal(await store.remove('alice/todos'), true);
  assert.equal((await store.list()).length, 0);
});

test('prepare 保留 @exclude 与 @methods；能力摘要不向调用方暴露这两个审批字段', async () => {
  const source = src('todos', 'alice').replace('// @entry', '// @exclude https://example.com/private/*\n// @methods POST, GET\n// @entry');
  const { store } = setup();
  const prepared = store.prepare(source);
  assert.deepEqual(prepared.excludes, ['https://example.com/private/*']);
  assert.deepEqual(prepared.methods, ['POST', 'GET']);
  await store.install(prepared);
  const [cap] = await store.capabilitySummaries();
  assert.equal(cap.excludes, undefined);
  assert.equal(cap.methods, undefined);
});

test('旧数据（以 name 为键、没有 id）整块清空，并留下一次性提示', async () => {
  // 1.0.0 之前不做迁移：宁可让用户重装，也不背一段只服务于开发期的迁移代码
  const { storage, store } = setup();
  await storage.set({ scripts: { 'old-script': { name: 'old-script', source: src('old-script') } } });
  assert.deepEqual(await store.list(), []);
  const { scripts } = await storage.get(['scripts']);
  assert.deepEqual(scripts, {});
  const notice = await store.takeLegacyResetNotice();
  assert.ok(notice, '应留下清空痕迹供选项页说明');
  assert.equal(await store.takeLegacyResetNotice(), null, '提示只消费一次');
});

test('能力摘要带 id / namespace / name 三个字段', async () => {
  const { store } = setup();
  await store.install(store.prepare(src('todos', 'alice')));
  const [cap] = await store.capabilitySummaries();
  assert.equal(cap.id, 'alice/todos');
  assert.equal(cap.namespace, 'alice');
  assert.equal(cap.name, 'todos');
  assert.equal(cap.source, undefined, '能力摘要默认不含源码（源码只在显式只读命令下按需返回）');
});

// 宿主查不到能力时会再问一次全量：只有这条路径能回答"是没有，还是被你停了"
test('停用的脚本：默认清单里没有，全量查询里带 enabled:false', async () => {
  const { store } = setup();
  const { id } = await store.install(store.prepare(src('todos', 'alice')));
  await store.setEnabled(id, false);

  assert.deepEqual(await store.capabilitySummaries(), [], '停用的不该进常规清单');
  const [all] = await store.capabilitySummaries({ includeDisabled: true });
  assert.equal(all.id, 'alice/todos');
  assert.equal(all.enabled, false);
  assert.equal(all.source, undefined);

  const { id: liveId } = await store.install(store.prepare(src('todos', 'bob')));
  await store.setEnabled(liveId, true);
  const all2 = await store.capabilitySummaries({ includeDisabled: true });
  assert.equal(all2.find((c) => c.id === 'bob/todos').enabled, true);
});

// ---- 按标识读取已安装源码（agentscript source 的扩展侧数据源）----

test('readInstalledSource 返回完整源码与元信息：UTF-8 字节长度、sha256、停用也可读', async () => {
  const { store } = setup();
  const source = src('todos', 'alice')
    .replace('// @match', '// @version 1.2.3\n// @match')
    + '// 中文注释：长度按 UTF-8 字节算\n';
  const { id } = await store.install(store.prepare(source));
  await store.setEnabled(id, false);

  const got = await store.readInstalledSource('alice/todos');
  const rec = await store.get('alice/todos');
  assert.equal(got.id, 'alice/todos');
  assert.equal(got.version, '1.2.3');
  assert.equal(got.installedAt, rec.installedAt);
  assert.equal(got.enabled, false, '停用的脚本也允许读取，带 enabled:false');
  assert.equal(got.source, source, '返回已安装原文，不做摘要或脱敏');
  assert.equal(got.length, Buffer.byteLength(source, 'utf8'));
  assert.notEqual(got.length, source.length, '含中文时字节长度应大于字符数');
  assert.equal(
    got.sha256,
    crypto.createHash('sha256').update(source, 'utf8').digest('hex'),
    'sha256 应是完整源码 UTF-8 字节的十六进制摘要',
  );
});

test('readInstalledSource 找不到标识时返回 null（不改动存储）', async () => {
  const { storage, store } = setup();
  await store.install(store.prepare(src('todos', 'alice')));
  const before = await storage.get(['scripts']);
  assert.equal(await store.readInstalledSource('nope/x'), null);
  assert.equal(await store.readInstalledSource(''), null);
  assert.deepEqual(await storage.get(['scripts']), before);
});
