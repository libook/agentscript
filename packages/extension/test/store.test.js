import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { ScriptStore, HISTORY_LIMIT_BYTES } from '../src/store.js';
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

test('prepare 记录更新地址，能力摘要不向调用方暴露它', async () => {
  const source = src('todos', 'alice').replace(
    '// @entry',
    '// @updateURL https://example.com/scripts/todos.agent.js\n// @entry',
  );
  const { store } = setup();
  const prepared = store.prepare(source);
  assert.equal(prepared.updateUrl, 'https://example.com/scripts/todos.agent.js');
  await store.install(prepared);
  const rec = await store.get('alice/todos');
  assert.equal(rec.updateUrl, 'https://example.com/scripts/todos.agent.js');
  const [cap] = await store.capabilitySummaries();
  assert.equal(cap.updateUrl, undefined);
});

test('非法更新地址只给警告，不阻断安装或运行', async () => {
  const source = src('todos', 'alice').replace(
    '// @entry',
    '// @updateURL http://example.com/scripts/todos.agent.js\n// @entry',
  );
  const { store } = setup();
  const prepared = store.prepare(source);
  assert.equal(prepared.updateUrl, null);
  assert.ok(prepared.warnings.some((w) => w.code === 'WARN_BAD_UPDATE_URL'));
  await store.install(prepared);
  assert.equal((await store.list()).length, 1);
});

test('改名更新：不删旧脚本时新旧并存；删除时原子删旧并继承启用状态、清掉旧版本快照', async () => {
  const { storage, store } = setup();
  const oldSrc = src('todos', 'alice');
  await store.install(store.prepare(oldSrc));
  // 先制造一份旧版本快照
  await store.install(store.prepare(oldSrc.replace('async () => ({ ok: true });', 'async () => ({ v: 2 });')));
  await store.setEnabled('alice/todos', false);

  // 保留旧脚本
  const renamed = src('todos-v2', 'alice');
  const keep = await store.install(store.prepare(renamed));
  assert.equal(keep.replacing, false);
  assert.equal(keep.removedId, undefined);
  assert.deepEqual((await store.list()).map((s) => s.id).sort(), ['alice/todos', 'alice/todos-v2']);
  assert.equal((await store.get('alice/todos')).enabled, false, '旧脚本原样保留');
  assert.equal((await store.get('alice/todos-v2')).enabled, true, '新脚本默认启用');

  // 再改名一次并勾选删除旧脚本：alice/todos-v2 -> alice/todos-v3
  await store.setEnabled('alice/todos-v2', false);
  const renamed3 = src('todos-v3', 'alice');
  const removed = await store.install(store.prepare(renamed3), { removeId: 'alice/todos-v2' });
  assert.equal(removed.removedId, 'alice/todos-v2');
  const ids = (await store.list()).map((s) => s.id).sort();
  assert.deepEqual(ids, ['alice/todos', 'alice/todos-v3']);
  assert.equal((await store.get('alice/todos-v3')).enabled, false, '删除旧脚本时继承其停用状态');
  assert.equal(await store.getHistory('alice/todos-v2'), null);

  // 再改名并删除带旧版本快照的 alice/todos：快照随旧脚本一并清掉
  await store.install(store.prepare(src('todos-v4', 'alice')), { removeId: 'alice/todos' });
  assert.deepEqual((await store.list()).map((s) => s.id).sort(), ['alice/todos-v3', 'alice/todos-v4']);
  assert.equal(await store.getHistory('alice/todos'), null);
  assert.equal((await storage.get(['scriptHistory'])).scriptHistory?.['alice/todos'], undefined);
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

// ---- 最小回滚：每脚本保留最近 1 个被覆盖前的源码（P0.6 / 议题 #22）----

const withBody = (name, body, ns = 'alice') => src(name, ns).replace('async () => ({ ok: true });', body);
const padded = (name, tag, pad = 0) => withBody(name, `async () => ({ tag: '${tag}' });\n// ${'x'.repeat(pad)}`);

test('首次安装不产生旧版本；覆盖后只保留最近 1 个旧版本源码', async () => {
  const { store } = setup();
  await store.install(store.prepare(withBody('todos', 'async () => ({ v: 1 });')));
  assert.equal(await store.getHistory('alice/todos'), null, '首次安装没有旧版本');
  assert.deepEqual(await store.historyMap(), {});

  await store.install(store.prepare(withBody('todos', 'async () => ({ v: 2 });')));
  const h1 = await store.getHistory('alice/todos');
  assert.ok(h1, '覆盖后应留下旧版本');
  assert.match(h1.source, /\{ v: 1 \}/);
  assert.equal(h1.id, 'alice/todos');
  assert.ok(h1.replacedAt);

  await store.install(store.prepare(withBody('todos', 'async () => ({ v: 3 });')));
  const h2 = await store.getHistory('alice/todos');
  assert.match(h2.source, /\{ v: 2 \}/, '第二次覆盖后只保留刚被替换的那一版');
  assert.doesNotMatch(h2.source, /\{ v: 1 \}/, '更老的版本不再保留');
  assert.equal((await store.get('alice/todos')).source.includes("{ v: 3 }"), true);
});

test('同源码重复安装不产生也不刷新旧版本', async () => {
  const { store } = setup();
  const v1 = withBody('todos', 'async () => ({ v: 1 });');
  await store.install(store.prepare(v1));
  await store.install(store.prepare(v1));
  assert.equal(await store.getHistory('alice/todos'), null);
});

test('旧版本总大小受配额限制：超限按最旧 replacedAt 淘汰，单条超限时降级不保留', async () => {
  assert.ok(HISTORY_LIMIT_BYTES > 0, '默认配额应存在');
  const aOld = padded('a', 'a1');
  const bOld = padded('b', 'b1');
  const limit = Buffer.byteLength(aOld, 'utf8') + Buffer.byteLength(bOld, 'utf8') - 1;
  const store = new ScriptStore(memoryStorage(), { historyLimitBytes: limit });
  await store.install(store.prepare(aOld));
  await store.install(store.prepare(bOld));
  await store.install(store.prepare(padded('a', 'a2')));
  await store.install(store.prepare(padded('b', 'b2')));
  const map = await store.historyMap();
  assert.deepEqual(Object.keys(map), ['alice/b'], '超限时淘汰更早的旧版本，保留最新一条');
  assert.match(map['alice/b'].source, /b1/);

  const small = new ScriptStore(memoryStorage(), { historyLimitBytes: 200 });
  await small.install(small.prepare(padded('big', 'big1', 400)));
  const r = await small.install(small.prepare(padded('big', 'big2', 400)));
  assert.equal(r.replacing, true);
  assert.equal(await small.getHistory('alice/big'), null, '单条超出总配额时降级为不保留');
  assert.match((await small.get('alice/big')).source, /big2/, '安装本身照常成功');
});

test('旧版本存储失败时降级：安装/保存照常成功', async () => {
  const base = memoryStorage();
  const storage = {
    async get(keys) { return base.get(keys); },
    async set(obj) {
      if ('scriptHistory' in obj) throw new Error('quota');
      return base.set(obj);
    },
    async remove(keys) { return base.remove(keys); },
  };
  const store = new ScriptStore(storage);
  await store.install(store.prepare(withBody('todos', 'async () => ({ v: 1 });')));
  const r = await store.install(store.prepare(withBody('todos', 'async () => ({ v: 2 });')));
  assert.equal(r.replacing, true);
  assert.match((await store.get('alice/todos')).source, /\{ v: 2 \}/, '新版本正常落盘');
  assert.equal(await store.getHistory('alice/todos'), null, '快照写失败只影响回滚');
});

test('清理规则：删除清除旧版本，停用保留，改名不继承旧标识快照，旧数据重置一并清空', async () => {
  const { storage, store } = setup();
  const v1 = withBody('todos', 'async () => ({ v: 1 });');
  const v2 = withBody('todos', 'async () => ({ v: 2 });');
  await store.install(store.prepare(v1));
  await store.install(store.prepare(v2));
  await store.setEnabled('alice/todos', false);
  assert.match((await store.getHistory('alice/todos')).source, /\{ v: 1 \}/, '停用不改动脚本与旧版本');

  await store.remove('alice/todos');
  assert.equal(await store.getHistory('alice/todos'), null, '删除时旧版本随之清除');
  assert.equal((await storage.get(['scriptHistory'])).scriptHistory, undefined);

  await store.install(store.prepare(v1));
  await store.install(store.prepare(v2));
  await store.remove('alice/todos');
  await store.install(store.prepare(withBody('todos2', 'async () => ({ v: 2 });')));
  assert.equal(await store.getHistory('alice/todos2'), null, '改名（删旧建新）后新标识不继承旧快照');

  const storage2 = memoryStorage();
  const store2 = new ScriptStore(storage2);
  await store2.install(store2.prepare(v1));
  await store2.install(store2.prepare(v2));
  await storage2.set({ scripts: { legacy: { name: 'legacy', source: 'x' } } });
  assert.deepEqual(await store2.list(), []);
  assert.equal((await storage2.get(['scriptHistory'])).scriptHistory, undefined, '旧数据重置时旧版本一起清空');
});

test('historyMap 清理已不存在脚本的孤儿旧版本', async () => {
  const { storage, store } = setup();
  await store.install(store.prepare(withBody('todos', 'async () => ({ v: 1 });')));
  await storage.set({ scriptHistory: { 'ghost/x': { source: 'x', replacedAt: '2020-01-01T00:00:00.000Z' } } });
  assert.deepEqual(await store.historyMap(), {});
  assert.equal((await storage.get(['scriptHistory'])).scriptHistory, undefined);
});

test('恢复流程：把旧源码重新安装后，被替换的当前源码成为新的旧版本（可来回恢复）', async () => {
  const { store } = setup();
  const v1 = store.prepare(withBody('todos', 'async () => ({ v: 1 });'));
  const v2 = store.prepare(withBody('todos', 'async () => ({ v: 2 });'));
  await store.install(v1);
  await store.install(v2);
  const h = await store.getHistory('alice/todos');
  assert.match(h.source, /\{ v: 1 \}/);
  // 「恢复」= 旧源码载入编辑器后用户点保存：再走一次 install
  await store.install(store.prepare(h.source));
  assert.match((await store.get('alice/todos')).source, /\{ v: 1 \}/, '当前版本回到 v1');
  assert.match((await store.getHistory('alice/todos')).source, /\{ v: 2 \}/, '被替换的 v2 成为新的旧版本，可再恢复回去');
});

// 连续批准多个脚本（各自在独立选项页标签）时，每个页面的 ScriptStore 都会读-改-写
// storage.local 的 scripts；Web Locks 锁住整个写入过程，后写才不会盖掉先写。
test('并发批准多个脚本：跨页面写入经 Web Locks 串行化，不会互相覆盖', async () => {
  const backing = {};
  const tick = () => new Promise((r) => setImmediate(r));
  // 模拟 chrome.storage.local：读写都返回深拷贝，且是异步的，放大读-改-写窗口
  const asyncStorage = {
    async get(keys) {
      await tick();
      const out = {};
      for (const k of [].concat(keys)) if (k in backing) out[k] = structuredClone(backing[k]);
      return out;
    },
    async set(obj) {
      await tick();
      for (const [k, v] of Object.entries(obj)) backing[k] = structuredClone(v);
    },
    async remove(keys) { for (const k of [].concat(keys)) delete backing[k]; },
  };
  let tail = Promise.resolve();
  const locks = {
    request(_name, fn) {
      const run = tail.then(() => fn());
      tail = run.then(() => {}, () => {});
      return run;
    },
  };
  const pageA = new ScriptStore(asyncStorage, { locks });
  const pageB = new ScriptStore(asyncStorage, { locks });
  await Promise.all([
    pageA.install(pageA.prepare(src('alpha', 'shop'))),
    pageB.install(pageB.prepare(src('beta', 'shop'))),
  ]);
  const ids = (await pageA.list()).map((s) => s.id).sort();
  assert.deepEqual(ids, ['shop/alpha', 'shop/beta'], '两张批准卡片各自写入一份，不能只留下一个');
});
