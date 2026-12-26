import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryStorage } from '../src/channel.js';
import { InvocationLog, dayOf, PARAMS_LIMIT_CHARS, logFileName } from '../src/invocation-log.js';

// 调用记录（ADR-0010）：写入语义、淘汰、状态收敛。

const DAY_MS = 86_400_000;
const mk = (storage, opts = {}) => new InvocationLog(storage, { getExecutor: () => 'chrome', ...opts });

// 直接造一个旧桶：模拟"前几天的记录"，不必真的等时间过去
async function seed(storage, day, records) {
  const { logMeta = { days: [], droppedCount: 0 } } = await storage.get(['logMeta']);
  logMeta.days.push({ day, count: records.length });
  logMeta.days.sort((a, b) => a.day.localeCompare(b.day));
  await storage.set({ [`log:${day}`]: records, logMeta });
}

const rec = (id, at) => ({ id, at, status: 'ok', capability: 'ns/' + id, executor: 'chrome', durationMs: 5 });

test('begin 落 pending，settle 改成终态并补耗时', async () => {
  const storage = memoryStorage();
  const log = mk(storage);
  await log.begin({ id: 'i1', capability: 'alice/checkout', name: 'checkout', version: '1.2.0', params: { sku: 'a1' } });
  // pending 是内部态：不展示
  assert.equal((await log.list()).total, 0);
  assert.equal(await log.settle('i1', { status: 'ok', resultBytes: 42 }), true);
  const { records } = await log.list();
  assert.equal(records.length, 1);
  const r = records[0];
  assert.equal(r.status, 'ok');
  assert.equal(r.capability, 'alice/checkout');
  assert.equal(r.name, 'checkout');
  assert.equal(r.version, '1.2.0');
  assert.equal(r.executor, 'chrome');
  assert.deepEqual(r.params, { sku: 'a1' });
  assert.equal(r.resultBytes, 42);
  assert.equal(typeof r.durationMs, 'number');
});

test('入参超 2 KB：截断成前缀并标记，不静默丢', async () => {
  const storage = memoryStorage();
  const log = mk(storage);
  const params = { note: 'x'.repeat(PARAMS_LIMIT_CHARS + 500) };
  await log.begin({ id: 'i1', capability: 'ns/big', params });
  await log.settle('i1', { status: 'ok' });
  const [r] = (await log.list()).records;
  assert.equal(r.params, undefined);
  assert.equal(r.paramsTruncated.length, PARAMS_LIMIT_CHARS);
  assert.ok(r.paramsTruncated.startsWith('{"note":"xxx'));
});

test('关闭参数记录：只留标记，不留下参数内容', async () => {
  const storage = memoryStorage({ logParams: false });
  const log = mk(storage);
  await log.begin({ id: 'i1', capability: 'ns/login', params: { password: 'hunter2' } });
  await log.settle('i1', { status: 'ok' });
  const [r] = (await log.list()).records;
  assert.equal(r.paramsRedacted, true);
  assert.equal(r.params, undefined);
  assert.equal(JSON.stringify(r).includes('hunter2'), false);
});

test('并发追加不丢记录（storage 整块读改写必须串行）', async () => {
  const storage = memoryStorage();
  const log = mk(storage, { maxRecords: 100 });
  await Promise.all(Array.from({ length: 20 }, (_, i) => log.begin({ id: `c${i}`, capability: 'ns/c', params: { i } })));
  // 直接数桶里的条目：此时全是 pending，list 看不见它们
  const key = `log:${dayOf(Date.now())}`;
  const bucket = (await storage.get([key]))[key];
  assert.equal(bucket.length, 20);
  assert.equal(new Set(bucket.map((r) => r.id)).size, 20);
  const { logMeta } = await storage.get(['logMeta']);
  assert.equal(logMeta.days.find((d) => d.day === dayOf(Date.now())).count, 20);
});

test('超条数上限：从最旧的桶淘汰，并记 droppedCount', async () => {
  const storage = memoryStorage();
  const log = mk(storage, { maxRecords: 3 });
  const old = dayOf(Date.now() - DAY_MS);
  await seed(storage, old, [rec('a', 1), rec('b', 2)]);
  for (const id of ['c', 'd']) {
    await log.begin({ id, capability: 'ns/c' });
    await log.settle(id, { status: 'ok' });
  }
  // 2(旧) + 2(新) = 4 > 3 → 淘汰最旧一条
  const r = await log.list();
  assert.equal(r.total, 3);
  assert.equal(r.droppedCount, 1);
  assert.equal(r.records.some((x) => x.id === 'a'), false);
});

test('单日暴涨：裁桶头而不是整桶丢弃', async () => {
  const storage = memoryStorage();
  const log = mk(storage, { maxRecords: 3 });
  for (const id of ['a', 'b', 'c', 'd', 'e']) {
    await log.begin({ id, capability: 'ns/burst' });
    await log.settle(id, { status: 'ok' });
  }
  const r = await log.list();
  assert.equal(r.total, 3);
  assert.equal(r.droppedCount, 2);
  assert.deepEqual(r.records.map((x) => x.id).sort(), ['c', 'd', 'e']);
});

test('超龄淘汰：整桶删并计入 droppedCount', async () => {
  const storage = memoryStorage();
  const log = mk(storage, { maxAgeDays: 1 });
  await seed(storage, dayOf(Date.now() - 3 * DAY_MS), [rec('old1', 1), rec('old2', 2)]);
  await log.begin({ id: 'new', capability: 'ns/x' });
  await log.settle('new', { status: 'ok' });
  const r = await log.list();
  assert.equal(r.total, 1);
  assert.equal(r.droppedCount, 2);
  assert.equal((await storage.get([`log:${dayOf(Date.now() - 3 * DAY_MS)}`]))[`log:${dayOf(Date.now() - 3 * DAY_MS)}`], undefined);
});

test('重复 settle 不改写已定案的记录', async () => {
  const storage = memoryStorage();
  const log = mk(storage);
  await log.begin({ id: 'i1', capability: 'ns/x' });
  await log.settle('i1', { status: 'ok', resultBytes: 7 });
  // 掉线补交之后的迟到超时，不能把"成功"改成"超时"
  assert.equal(await log.settle('i1', { status: 'TIMEOUT' }), false);
  const [r] = (await log.list()).records;
  assert.equal(r.status, 'ok');
  assert.equal(r.resultBytes, 7);
});

test('settleStale：上一轮遗留的 pending 一律变 UNKNOWN，并返回被改写的 id', async () => {
  const storage = memoryStorage();
  const log = mk(storage);
  await log.begin({ id: 'i1', capability: 'ns/x' });
  await log.begin({ id: 'i2', capability: 'ns/y' });
  await log.settle('i2', { status: 'ok' });
  assert.equal((await log.list()).total, 1); // i1 还是 pending，不出现
  assert.deepEqual(await log.settleStale(), ['i1']);
  const r = await log.list();
  assert.equal(r.total, 2);
  assert.equal(r.records.find((x) => x.id === 'i1').status, 'UNKNOWN');
  assert.equal(r.records.find((x) => x.id === 'i2').status, 'ok');
  assert.deepEqual(await log.settleStale(), [], '没有遗留 pending 时返回空数组，可安全重复调用');
});

test('列表：按时间倒序、支持能力与状态筛选', async () => {
  const storage = memoryStorage();
  const log = mk(storage);
  for (const [id, cap, status] of [['a', 'alice/get-item', 'ok'], ['b', 'bob/checkout', 'TIMEOUT'], ['c', 'alice/submit', 'ok']]) {
    await log.begin({ id, capability: cap });
    await log.settle(id, { status });
    await new Promise((r) => setTimeout(r, 2)); // 拉开时间戳
  }
  const all = await log.list();
  assert.deepEqual(all.records.map((r) => r.id), ['c', 'b', 'a']);
  assert.equal((await log.list({ capability: 'alice' })).matched, 2);
  assert.equal((await log.list({ status: 'TIMEOUT' })).matched, 1);
  assert.equal((await log.list({ capability: 'alice', status: 'TIMEOUT' })).matched, 0);
});

test('导出 JSONL：一行一条、时间正序、可逐行解析', async () => {
  const storage = memoryStorage();
  const log = mk(storage);
  for (const id of ['a', 'b']) {
    await log.begin({ id, capability: 'ns/' + id, params: { id } });
    await log.settle(id, { status: 'ok' });
    await new Promise((r) => setTimeout(r, 2));
  }
  const text = await log.exportJsonl();
  const lines = text.trimEnd().split('\n');
  assert.equal(lines.length, 2);
  const rows = lines.map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => r.id), ['a', 'b']);
  assert.deepEqual(rows[0].params, { id: 'a' });
});

test('导出字段顺序固定：Chrome 的 storage 把键读成字典序也不影响', async () => {
  const storage = memoryStorage();
  const log = mk(storage);
  await log.begin({ id: 'x', capability: 'ns/x', params: { a: 1 } });
  await log.settle('x', { status: 'ok', resultBytes: 10 });

  // Chrome 的 storage.local 用按 key 排序的字典存储，读回来的键序是字典序；
  // Firefox 保留写入序。导出若直接 stringify，同一个版本两个浏览器导出的文件不一样。
  const key = `log:${dayOf(Date.now())}`;
  const { [key]: bucket } = await storage.get([key]);
  const reorder = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
  await storage.set({ [key]: bucket.map(reorder) });

  const [line] = (await log.exportJsonl()).trimEnd().split('\n');
  assert.ok(line.startsWith('{"id":"x"'), line);
  assert.deepEqual(Object.keys(JSON.parse(line)), ['id', 'at', 'status', 'capability', 'executor', 'params', 'resultBytes', 'durationMs']);
});

test('清空：键全部消失，元数据归零', async () => {
  const storage = memoryStorage();
  const log = mk(storage);
  await log.begin({ id: 'i1', capability: 'ns/x' });
  await log.settle('i1', { status: 'ok' });
  await log.clear();
  assert.equal((await log.list()).total, 0);
  const { logMeta } = await storage.get(['logMeta']);
  assert.equal(logMeta, undefined);
});

test('导出文件名带本地时间戳', () => {
  assert.equal(logFileName(new Date(2026, 11, 1, 9, 5)), 'agentscript-log-20261201-0905.jsonl');
});
