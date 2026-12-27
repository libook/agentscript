import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ChannelClient, memoryStorage, RECONNECT_CAP_MS } from '../src/channel.js';
import { parseVersion, isVersionCompatible, INVOCATION_CANCELLED_RUNNING_MESSAGE } from '../src/protocol.js';
import { InvocationLog } from '../src/invocation-log.js';
import { createFakeDaemon as createDaemon } from './fake-host.js';
import WebSocket from 'ws';
import net from 'node:net';

const EXT_VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

// seam：ChannelClient 对真实宿主 daemon 的行为（配对认领、hello、掉线重连、凭据失效）。
// 浏览器 Origin 在 Node ws 客户端可自由设置，等效模拟扩展环境。

class OriginWebSocket extends WebSocket {
  constructor(url) { super(url, { origin: 'chrome-extension://testext' }); }
}

async function setup(t, { credential } = {}) {
  const daemon = await createDaemon({ port: 0, stateDir: null });
  t.after(() => daemon.close());
  const storage = memoryStorage(credential ? { credential } : {});
  const events = [];
  const client = new ChannelClient({
    port: daemon.port, storage, WebSocketImpl: OriginWebSocket, browser: 'chrome', version: EXT_VERSION,
    onStatus: (s, m) => events.push(['status', s, m]),
    onPaired: (n) => events.push(['paired', n]),
    onInvoke: (msg) => events.push(['invoke', msg]),
  });
  t.after(() => client.stop());
  return { daemon, storage, client, events };
}

const CAP = { name: 'get-item', timeoutSeconds: 30, contract: { params: {} } };
// 一个"肯定没人监听"的端口：先占住 0 号让系统分配，拿到号立刻放掉
const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
});
const waitFor = async (pred, ms = 5000) => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('无凭据：状态 needs_pairing，不发起连接', async (t) => {
  const { client } = await setup(t);
  await client.start();
  assert.equal(client.state, 'needs_pairing');
});

test('配对认领：用户页面确认后，扩展 claim 成功并上线', async (t) => {
  const { daemon, client, storage } = await setup(t);
  await client.start();
  client.setCapabilities([CAP], 4);
  const token = daemon.createPairToken();
  // 用户在配对页确认
  const page = new WebSocket(`ws://127.0.0.1:${daemon.port}/executor`, { origin: `http://127.0.0.1:${daemon.port}` });
  await new Promise((r) => page.on('open', r));
  page.send(JSON.stringify({ type: 'pair', token }));
  await new Promise((r) => page.on('message', r));
  page.close();
  // 扩展认领
  client.claimPairToken(token);
  await waitFor(() => client.state === 'online');
  const { credential } = await storage.get(['credential']);
  assert.ok(credential);
  assert.equal(daemon.status()[0].online, true);
  assert.equal(daemon.status()[0].extensionVersion, EXT_VERSION);
  assert.equal(daemon.status()[0].compatible, true);
});

test('掉线自动重连：宿主踢掉连接后客户端退避重连恢复 online', async (t) => {
  const { daemon, client } = await setup(t);
  await client.start();
  client.setCapabilities([CAP], 4);
  const token = daemon.createPairToken();
  const page = new WebSocket(`ws://127.0.0.1:${daemon.port}/executor`, { origin: `http://127.0.0.1:${daemon.port}` });
  await new Promise((r) => page.on('open', r));
  page.send(JSON.stringify({ type: 'pair', token }));
  await new Promise((r) => page.on('message', r));
  page.close();
  client.claimPairToken(token);
  await waitFor(() => client.state === 'online');
  // 宿主侧踢掉
  daemon.state.executors.get('chrome').ws.close();
  await waitFor(() => client.state !== 'online');
  await waitFor(() => client.state === 'online', 8000); // 退避 1s 后重连
  assert.equal(daemon.status()[0].online, true);
});

test('凭据失效：hello_rejected → 停止重试、状态 rejected、清凭据', async (t) => {
  const { daemon, client, storage } = await setup(t, { credential: 'bogus' });
  client.setCapabilities([CAP], 4);
  await client.start();
  await waitFor(() => client.state === 'rejected');
  const { credential } = await storage.get(['credential']);
  assert.equal(credential, undefined);
  // 不再重试
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(client.state, 'rejected');
});

test('invoke 转发到 onInvoke，结果回传宿主', async (t) => {
  const { daemon, client } = await setup(t);
  await client.start();
  client.setCapabilities([CAP], 4);
  const token = daemon.createPairToken();
  const page = new WebSocket(`ws://127.0.0.1:${daemon.port}/executor`, { origin: `http://127.0.0.1:${daemon.port}` });
  await new Promise((r) => page.on('open', r));
  page.send(JSON.stringify({ type: 'pair', token }));
  await new Promise((r) => page.on('message', r));
  page.close();
  client.claimPairToken(token);
  await waitFor(() => client.state === 'online');
  const runP = daemon.runCapability('get-item', {});
  await waitFor(() => daemon.state.pending.size > 0);
  const id = [...daemon.state.pending.keys()][0];
  client.sendResult(id, { done: true });
  assert.deepEqual(await runP, { ok: true, result: { done: true } });
});

// 调用记录（ADR-0010）：写入点选在通道上，因为"每一个结局"都要经过 sendResult/sendError。
// 引擎内部有六七个 return 分支，逐个埋点迟早漏掉一个。
async function withLog(t) {
  const daemon = await createDaemon({ port: 0, stateDir: null });
  t.after(() => daemon.close());
  const storage = memoryStorage();
  const invLog = new InvocationLog(storage, { getExecutor: () => 'chrome' });
  const client = new ChannelClient({
    port: daemon.port, storage, WebSocketImpl: OriginWebSocket, browser: 'chrome', version: EXT_VERSION,
    invocationLog: invLog, onInvoke: () => {},
  });
  t.after(() => client.stop());
  await client.start();
  const CAP_ID = { id: 'agentscript-examples/get-item', name: 'get-item', version: '1.3.0', timeoutSeconds: 30, contract: { params: {} } };
  client.setCapabilities([CAP_ID], 4);
  const token = daemon.createPairToken();
  const page = new WebSocket(`ws://127.0.0.1:${daemon.port}/executor`, { origin: `http://127.0.0.1:${daemon.port}` });
  await new Promise((r) => page.on('open', r));
  page.send(JSON.stringify({ type: 'pair', token }));
  await new Promise((r) => page.on('message', r));
  page.close();
  client.claimPairToken(token);
  await waitFor(() => client.state === 'online');
  return { daemon, client, invLog };
}

test('调用记录：成功调用落一条 ok，带名称/版本/结果字节数', async (t) => {
  const { daemon, client, invLog } = await withLog(t);
  const runP = daemon.runCapability('get-item', { id: 'apple' });
  await waitFor(() => daemon.state.pending.size > 0);
  const id = [...daemon.state.pending.keys()][0];
  await client.sendResult(id, { name: '青苹果' }, 32);
  await runP;
  const [r] = (await invLog.list()).records;
  assert.equal(r.status, 'ok');
  assert.equal(r.id, id); // 与 daemon.log 同一个 id
  assert.equal(r.capability, 'agentscript-examples/get-item');
  assert.equal(r.name, 'get-item');
  assert.equal(r.version, '1.3.0');
  assert.equal(r.executor, 'chrome');
  assert.deepEqual(r.params, { id: 'apple' });
  assert.equal(r.resultBytes, 32);
  assert.equal(r.result, undefined, '出参不入库');
});

test('调用记录：失败调用记错误码而不是笼统的"失败"', async (t) => {
  const { daemon, client, invLog } = await withLog(t);
  const runP = daemon.runCapability('get-item', {});
  await waitFor(() => daemon.state.pending.size > 0);
  const id = [...daemon.state.pending.keys()][0];
  await client.sendError(id, 'RESULT_TOO_LARGE', '结果超过 1 MiB 上限');
  await runP;
  const [r] = (await invLog.list()).records;
  assert.equal(r.status, 'RESULT_TOO_LARGE');
  assert.equal(r.resultBytes, undefined);
});

test('调用记录：宿主放弃等待（cancel）记 UNKNOWN，不记成失败', async (t) => {
  const { client, invLog } = await withLog(t);
  // 直接走入站路径：invoke 到达 → 宿主在超时上放弃 → 发 cancel。结果永远不会回来。
  await client.handleMessage({ type: 'invoke', id: 'iv-cancel', capability: 'agentscript-examples/get-item', params: { a: 1 } });
  await client.handleMessage({ type: 'cancel', id: 'iv-cancel' });
  const [r] = (await invLog.list()).records;
  assert.equal(r.status, 'UNKNOWN');
  assert.equal(r.id, 'iv-cancel');
});

test('宿主主动停止：状态是 host_stopped，不是普通掉线', async (t) => {
  const { daemon, client } = await setup(t);
  await client.start();
  client.setCapabilities([CAP], 4);
  const token = daemon.createPairToken();
  const page = new WebSocket(`ws://127.0.0.1:${daemon.port}/executor`, { origin: `http://127.0.0.1:${daemon.port}` });
  await new Promise((r) => page.on('open', r));
  page.send(JSON.stringify({ type: 'pair', token }));
  await new Promise((r) => page.on('message', r));
  page.close();
  client.claimPairToken(token);
  await waitFor(() => client.state === 'online');

  daemon.requestStop();
  await waitFor(() => client.state === 'host_stopped');
  assert.equal(client.inHostStoppedWindow(), true);
  // 断线后 scheduleRetry 不得把它抹成 offline_wait：用户看到的应是"宿主已停止"
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(client.state, 'host_stopped');
});

// 手动「重新连接」的坑：宿主 stop 之后有加速重连窗口，窗口内 connect() 一律把状态
// 钉在 host_stopped（免得后台每 5 秒闪一次"正在连接"）。可用户点按钮时正在这个窗口里，
// 于是界面一个字符都不变——看起来就是按钮坏了。所以手动触发要能越过这条规矩。
test('手动重连在加速重连窗口内也如实显示 connecting', (t) => {
  const client = new ChannelClient({
    port: 1, storage: memoryStorage({ credential: { id: 'x', token: 'y' } }), WebSocketImpl: OriginWebSocket, browser: 'chrome', version: EXT_VERSION,
  });
  t.after(() => client.stop());
  client.setState('host_stopped');
  client.hostStoppedUntil = Date.now() + 60_000;      // 刚 stop 完，仍在窗口内
  assert.equal(client.inHostStoppedWindow(), true);

  client.connect();
  assert.equal(client.state, 'host_stopped', '窗口内的后台重试不该显示"正在连接"，那会每 5 秒闪一下');

  client.connect(true);
  assert.equal(client.state, 'connecting', '手动点击必须显示尝试过程，否则点了跟没点一样');
});

// 实测踩到的死锁：宿主没在跑时，连接是在**建立阶段**失败的，浏览器只派发 error、
// 不派发 close（Firefox 与 undici 一致，readyState 一直停在 0）。原实现只靠 onclose
// 收场，于是扩展重载后遇到"宿主没起"就永远卡在「正在连接宿主…」——不重试、不报错，
// 点重新连接还是 connecting。alarm 也救不了：connecting 不在 needsConnection 名单里。
test('宿主不在时不会卡在 connecting：失败后转入 offline_wait 并且继续重试', async (t) => {
  const port = await freePort();
  const states = [];
  const wsAtOffline = [];
  // 这里必须用运行时的内置 WebSocket（undici），不能用测试里的 ws 包：ws 在连接失败后
  // 会补发 close，浏览器不会。用 ws 测这件事永远是绿的，等于没测。
  const client = new ChannelClient({
    port, storage: memoryStorage({ credential: { id: 'x', token: 'y' } }), WebSocketImpl: globalThis.WebSocket, browser: 'chrome', version: EXT_VERSION,
    onStatus: (s) => {
      states.push(s);
      // 取"正处于 offline_wait 这一刻"的 ws：等下一轮 connecting 开始后 this.ws 已指向新
      // socket，那时再看 null 会随机红（实测约三分之一）——断言点要放在失败刚收场那里。
      if (s === 'offline_wait') wsAtOffline.push(client.ws);
    },
  });
  t.after(() => client.stop());

  await client.start();
  // 至少两轮 connecting——说明第一次失败后确实又试了，而不是停在那儿
  await waitFor(() => states.filter((s) => s === 'connecting').length >= 2, 6000);
  assert.ok(states.includes('offline_wait'), `失败后必须退出 connecting，实际状态序列：${states.join(' → ')}`);
  assert.ok(wsAtOffline.length >= 1, '应当至少经历过一次 offline_wait');
  for (const ws of wsAtOffline)
    assert.equal(ws, null, '失败的连接不能留在 this.ws 上，否则下次 connect 的 onclose 全被去重吃掉');
});

// 退避上限和 CLI 的冷启动等待是一对必须配套的数字：封顶大于等待预算时，
// "宿主刚起来就 run" 会稳定地白失败一次，而重跑同一条命令又能过——最难查的那种。
test('重连退避上限必须落在 CLI 冷启动等待（10s）之内', () => {
  assert.ok(RECONNECT_CAP_MS <= 5000, `封顶 ${RECONNECT_CAP_MS}ms 会让冷启动的第一条命令白等一场`);
});

// 休眠唤醒的唯一救命绳：事件页被挂起时重连定时器一并蒸发，只有 alarm 能把它叫醒。
// alarm 若按"状态白名单"挑着连，一旦状态停在 host_stopped 就永远回不来（实测 Firefox）。
test('alarm 兜底：开着但没连上的状态都算"该连一下"', async (t) => {
  const { client } = await setup(t);
  for (const s of ['idle', 'offline_wait', 'host_stopped', 'incompatible']) {
    client.setState(s);
    assert.equal(client.needsConnection(), true, `${s} 被漏掉了，扩展会永久离线`);
  }
  for (const s of ['needs_pairing', 'rejected', 'online', 'connecting']) {
    client.setState(s);
    assert.equal(client.needsConnection(), false, `${s} 不该重连`);
  }
  client.stop();
  assert.equal(client.needsConnection(), false); // 用户/浏览器主动停掉的不算
});

// 宿主 stop 有个优雅期：在途调用还能跑完。这个宽限期在扩展这边必须"透明"——
// 收到 shutting_down 就抢先断线的话，跑完的结果无处可交，调用方只会等到一句
// "结果未知"，白白浪费掉本来可以准确收场的 10 秒。
test('宿主停止期间：不抢先断线，在途调用的结果仍能交回去', async (t) => {
  const daemon = await createDaemon({ port: 0, stateDir: null, stopGraceMs: 3000 });
  t.after(() => daemon.close());
  const storage = memoryStorage();
  const client = new ChannelClient({
    port: daemon.port, storage, WebSocketImpl: OriginWebSocket, browser: 'chrome', version: EXT_VERSION,
  });
  t.after(() => client.stop());
  await client.start();
  client.setCapabilities([CAP], 4);
  const token = daemon.createPairToken();
  const page = new WebSocket(`ws://127.0.0.1:${daemon.port}/executor`, { origin: `http://127.0.0.1:${daemon.port}` });
  await new Promise((r) => page.on('open', r));
  page.send(JSON.stringify({ type: 'pair', token }));
  await new Promise((r) => page.on('message', r));
  page.close();
  client.claimPairToken(token);
  await waitFor(() => client.state === 'online');

  const runP = daemon.runCapability('get-item', {});
  await waitFor(() => daemon.state.pending.size > 0);
  const id = [...daemon.state.pending.keys()][0];

  daemon.requestStop();
  await waitFor(() => client.state === 'host_stopped');
  assert.equal(client.ws?.readyState, 1, '收到 shutting_down 立刻断线，宽限期就形同虚设');
  client.sendResult(id, { done: true });
  assert.deepEqual(await runP, { ok: true, result: { done: true } });
});

// ---- 版本兼容（ADR-0019）----

test('版本规则：严格三段式解析，主版本与次版本一致即兼容', () => {
  assert.deepEqual(parseVersion('1.2.3'), { major: 1, minor: 2, patch: 3 });
  for (const bad of ['', '1.2', '1.2.3.4', 'v1.2.3', '1.2.3-beta', '1.2.x', null, undefined, 123])
    assert.equal(parseVersion(bad), null, `${String(bad)} 不应解析成功`);
  assert.equal(isVersionCompatible('1.2.3', '1.2.99'), true, 'patch 可不同');
  assert.equal(isVersionCompatible('1.2.3', '1.3.0'), false);
  assert.equal(isVersionCompatible('1.2.3', '2.2.0'), false);
  assert.equal(isVersionCompatible('1.2.3', ''), false);
  assert.equal(isVersionCompatible(undefined, '1.2.3'), false);
});

test('收到 incompatible：进入 incompatible、保留凭据、安排自动重试', async (t) => {
  const { client, storage } = await setup(t, { credential: 'cred-1' });
  await client.handleMessage({ type: 'incompatible', hostVersion: '9.9.9', extensionVersion: EXT_VERSION });
  assert.equal(client.state, 'incompatible');
  assert.equal(client.hostVersion, '9.9.9');
  assert.equal((await storage.get(['credential'])).credential, 'cred-1', '不兼容不得清除仍有效的凭据');
  assert.ok(client.retryTimer, '应当排一次自动重试');
  client.stop();
});

test('hello_ok 宿主版本不匹配或缺失（旧宿主）→ incompatible', async (t) => {
  const { client, storage } = await setup(t, { credential: 'cred-1' });
  await client.handleMessage({ type: 'hello_ok', name: 'chrome', hostVersion: '9.9.9' });
  assert.equal(client.state, 'incompatible');
  assert.equal((await storage.get(['credential'])).credential, 'cred-1');
  client.stop();

  const { client: oldHostClient, storage: oldStorage } = await setup(t, { credential: 'cred-2' });
  await oldHostClient.handleMessage({ type: 'hello_ok', name: 'chrome' });
  assert.equal(oldHostClient.state, 'incompatible', '旧宿主不带 hostVersion 也要按不兼容处理');
  assert.equal(oldHostClient.hostVersion, '');
  assert.equal((await oldStorage.get(['credential'])).credential, 'cred-2');
  oldHostClient.stop();
});

test('paired 宿主版本不匹配（旧宿主）：保存凭据但进入 incompatible，不发 hello', async (t) => {
  const { client, storage } = await setup(t);
  let sent = 0;
  client.send = () => { sent++; };
  await client.handleMessage({ type: 'paired', credential: 'new-cred', name: 'chrome', hostVersion: '9.9.9' });
  assert.equal(client.state, 'incompatible');
  assert.equal((await storage.get(['credential'])).credential, 'new-cred');
  assert.equal(sent, 0, '不兼容时不得再发 hello');
  client.stop();
});

test('incompatible 自动重试不闪回 connecting / offline_wait', async (t) => {
  const port = await freePort();
  const states = [];
  const client = new ChannelClient({
    port, storage: memoryStorage({ credential: { id: 'x', token: 'y' } }), WebSocketImpl: OriginWebSocket, browser: 'chrome', version: EXT_VERSION,
    onStatus: (s) => states.push(s),
  });
  t.after(() => client.stop());
  client.setState('incompatible');
  states.length = 0;
  client.connect(); // 自动重试
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(client.state, 'incompatible', '自动重试失败后仍保持 incompatible');
  assert.equal(states.includes('connecting'), false, '自动重试不得闪回 connecting');
  assert.equal(states.includes('offline_wait'), false, '自动重试不得闪回 offline_wait');
});

test('不兼容恢复：对方升级后下一次握手成功自动回到 online', async (t) => {
  const { daemon, client, storage } = await setup(t);
  await client.start();
  client.setCapabilities([CAP], 4);
  const token = daemon.createPairToken();
  const page = new WebSocket(`ws://127.0.0.1:${daemon.port}/executor`, { origin: `http://127.0.0.1:${daemon.port}` });
  await new Promise((r) => page.on('open', r));
  page.send(JSON.stringify({ type: 'pair', token }));
  await new Promise((r) => page.on('message', r));
  page.close();
  client.claimPairToken(token);
  await waitFor(() => client.state === 'online');

  // 模拟对端版本不匹配（例如宿主被换回旧版本），随后自动重试连上当前兼容宿主
  await client.handleMessage({ type: 'incompatible', hostVersion: '9.9.9', extensionVersion: EXT_VERSION });
  assert.equal(client.state, 'incompatible');
  assert.ok((await storage.get(['credential'])).credential, '凭据仍保留');
  await waitFor(() => client.state === 'online', 4000);
  assert.equal(daemon.status()[0].online, true);
});
// ---- 任务、取消与会话校验（ADR-0020）----

import os from 'node:os';
import path from 'node:path';

async function onlineChannel(t, { daemonOptions = {}, clientOptions = {}, concurrency = 4, name = 'chrome' } = {}) {
  const daemon = await createDaemon({ port: 0, stateDir: null, ...daemonOptions });
  t.after(() => daemon.close());
  const storage = clientOptions.storage ?? memoryStorage();
  const events = [];
  const client = new ChannelClient({
    port: daemon.port, WebSocketImpl: OriginWebSocket, browser: name, version: EXT_VERSION,
    ...clientOptions,
    storage,
    onStatus: clientOptions.onStatus ?? ((s) => events.push(['status', s])),
  });
  t.after(() => client.stop());
  await client.start();
  client.setCapabilities([CAP], concurrency);
  const token = daemon.createPairToken();
  const page = new WebSocket(`ws://127.0.0.1:${daemon.port}/executor`, { origin: `http://127.0.0.1:${daemon.port}` });
  await new Promise((r) => page.on('open', r));
  page.send(JSON.stringify({ type: 'pair', token }));
  await new Promise((r) => page.on('message', r));
  page.close();
  client.claimPairToken(token);
  await waitFor(() => client.state === 'online');
  return { daemon, client, storage, events };
}

test('任务查询与清空排队：经已认证执行器连接往返；未连接时如实报 offline', async (t) => {
  const offline = await setup(t);
  await offline.client.start();
  assert.deepEqual(await offline.client.listTasks(), { ok: false, reason: 'offline' });

  const { daemon, client } = await onlineChannel(t, { concurrency: 1 });
  assert.equal(client.hostSessionId, daemon.state.hostSessionId);

  const p1 = daemon.runCapability('get-item', { id: '1' });
  await waitFor(() => daemon.state.pending.size === 1);
  const p2 = daemon.runCapability('get-item', { id: '2' });
  await waitFor(() => daemon.state.pending.size === 2);

  const list = await client.listTasks();
  assert.equal(list.ok, true);
  assert.equal(list.tasks.length, 2);
  assert.equal(list.tasks[0].state, 'running');
  assert.equal(list.tasks[1].state, 'queued');
  assert.equal('params' in list.tasks[0], false);

  const cleared = await client.cancelQueued();
  assert.equal(cleared.ok, true);
  assert.equal(cleared.result.cancelled, 1);
  assert.deepEqual(cleared.result.ids, [list.tasks[1].id]);
  const r2 = await p2;
  assert.equal(r2.error.code, 'INVOCATION_CANCELLED');
  assert.match(r2.error.message, /未执行/);

  await client.sendResult(list.tasks[0].id, { done: true });
  assert.deepEqual(await p1, { ok: true, result: { done: true } });
});

test('取消执行中调用：通道把 cancel 交给引擎，引擎关闭页面并结算后宿主才返回', async (t) => {
  let engineCancel = null;
  const { daemon, client } = await onlineChannel(t, {
    daemonOptions: { cancelConfirmMs: 300 },
    clientOptions: {
      onInvoke: (msg) => {
        if (!msg.cancelled) return;
        engineCancel = msg;
        // 模拟引擎：关闭临时页后再以 INVOCATION_CANCELLED 结算
        setTimeout(() => {
          client.sendError(msg.id, 'INVOCATION_CANCELLED', INVOCATION_CANCELLED_RUNNING_MESSAGE);
        }, 40);
      },
    },
  });
  const runP = daemon.runCapability('get-item', {});
  await waitFor(() => daemon.state.pending.size === 1);
  const id = [...daemon.state.pending.keys()][0];
  const r = await client.cancelInvocations([id]);
  assert.deepEqual(r, { ok: true, result: [{ id, cancelled: true }] });
  assert.equal(engineCancel?.type, 'cancel');
  assert.equal(engineCancel?.reason, 'cancelled');
  const runRes = await runP;
  assert.equal(runRes.error.code, 'INVOCATION_CANCELLED');
  assert.match(runRes.error.message, /页面已强制关闭/);
});

test('断联宽限：宽限内重连到同一宿主会话则继续，不终止执行中调用，结果照常补交', async (t) => {
  let lost = 0;
  const { daemon, client } = await onlineChannel(t, {
    clientOptions: { sessionGraceMs: 5000, onSessionLost: () => { lost++; } },
  });
  const runP = daemon.runCapability('get-item', {});
  await waitFor(() => daemon.state.pending.size === 1);
  const id = [...daemon.state.pending.keys()][0];

  daemon.state.executors.get('chrome').ws.close();
  await waitFor(() => client.state !== 'online');
  assert.equal(client.sessionAtRisk, true);
  await waitFor(() => client.state === 'online', 4500);
  assert.equal(lost, 0, '同一宿主会话重连不得终止执行中调用');
  assert.equal(client.sessionAtRisk, false);
  assert.equal(client.hostSessionId, daemon.state.hostSessionId);

  await client.sendResult(id, { late: true });
  assert.deepEqual(await runP, { ok: true, result: { late: true } });
});

test('断联后重连到不同宿主会话：立即终止执行中调用，旧会话 outbox 作废', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentscript-session-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({
    'cred-1': { name: 'chrome', browser: 'chrome', createdAt: new Date().toISOString() },
  }));
  const storage = memoryStorage({
    credential: 'cred-1',
    outbox: { old: { type: 'result', id: 'old', result: 1 } },
  });
  let lost = 0;
  const daemon1 = await createDaemon({ port: 0, stateDir: dir });
  const port = daemon1.port;
  let daemon2 = null;
  t.after(async () => { await daemon1.close().catch(() => {}); await daemon2?.close().catch(() => {}); });

  const client = new ChannelClient({
    port, storage, WebSocketImpl: OriginWebSocket, browser: 'chrome', version: EXT_VERSION,
    sessionGraceMs: 5000, onSessionLost: () => { lost++; },
  });
  t.after(() => client.stop());
  await client.start();
  client.setCapabilities([CAP], 4);
  await waitFor(() => client.state === 'online');

  const runP = daemon1.runCapability('get-item', {});
  await waitFor(() => daemon1.state.pending.size === 1);
  const pending1 = [...daemon1.state.pending.values()];
  const sid1 = daemon1.state.hostSessionId;

  // 宿主重启：旧连接断开、同一端口起新会话
  await daemon1.close();
  for (const p of pending1) {
    clearTimeout(p.timer); clearTimeout(p.graceTimer);
    p.resolve({ ok: false, error: { code: 'SYSTEM', message: 'test cleanup' } });
  }
  daemon1.state.pending.clear();
  await waitFor(() => client.state !== 'online');
  daemon2 = await createDaemon({ port, stateDir: dir });
  assert.notEqual(daemon2.state.hostSessionId, sid1);

  await waitFor(() => lost === 1, 5000);
  await waitFor(() => client.state === 'online', 5000);
  assert.equal(client.hostSessionId, daemon2.state.hostSessionId);
  const { outbox } = await storage.get(['outbox']);
  assert.deepEqual(outbox, {}, '旧会话的补交结果不得带进新会话');
  void runP;
});

test('断联宽限到期仍未重连：立即终止扩展端全部执行中调用', async (t) => {
  let lost = 0;
  const { daemon, client } = await onlineChannel(t, {
    clientOptions: { sessionGraceMs: 120, onSessionLost: () => { lost++; } },
  });
  const runP = daemon.runCapability('get-item', {});
  await waitFor(() => daemon.state.pending.size === 1);
  const pend = [...daemon.state.pending.values()][0];

  client.ws.close(); // 断联
  await waitFor(() => client.sessionAtRisk, 500);
  await waitFor(() => lost === 1, 1000);

  clearTimeout(pend.timer); clearTimeout(pend.graceTimer);
  pend.resolve({ ok: false, error: { code: 'SYSTEM', message: 'test cleanup' } });
  daemon.state.pending.clear();
  void runP;
});

test('收到 shutting_down 不算断联失败：宿主停止流程不触发会话丢失终止', async (t) => {
  let lost = 0;
  const { daemon, client } = await onlineChannel(t, {
    daemonOptions: { stopGraceMs: 80 },
    clientOptions: { sessionGraceMs: 60, onSessionLost: () => { lost++; } },
  });
  daemon.requestStop();
  await waitFor(() => client.state === 'host_stopped');
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(lost, 0);
  assert.equal(client.sessionAtRisk, false);
});

test('调用记录：用户取消由执行器以 INVOCATION_CANCELLED 结算，不先记 UNKNOWN', async (t) => {
  const { client, invLog } = await withLog(t);
  client.onInvoke = async (msg) => {
    if (msg.cancelled) await client.sendError(msg.id, 'INVOCATION_CANCELLED', '取消');
  };
  await client.handleMessage({ type: 'invoke', id: 'iv-user-cancel', capability: 'agentscript-examples/get-item', params: {} });
  await client.handleMessage({ type: 'cancel', id: 'iv-user-cancel', reason: 'cancelled' });
  const [r] = (await invLog.list()).records;
  assert.equal(r.status, 'INVOCATION_CANCELLED');
});

test('query_source：回传已安装源码与元信息；找不到时回 CAPABILITY_NOT_FOUND，不写 outbox', async () => {
  const storage = memoryStorage();
  const client = new ChannelClient({
    port: 0, storage, WebSocketImpl: WebSocket, browser: 'chrome', version: EXT_VERSION,
  });
  const sent = [];
  client.ws = { readyState: 1, send: (text) => sent.push(JSON.parse(text)) };
  const found = {
    id: 'alice/todos', version: '1.2.3', installedAt: '2026-12-26T00:00:00.000Z', enabled: false,
    length: 14, sha256: 'ab'.repeat(32), source: 'const x = 1;\n',
  };
  client.onQuerySource = async (id) => (id === 'alice/todos' ? found : null);

  await client.handleMessage({ type: 'query_source', requestId: 'r1', id: 'alice/todos' });
  assert.deepEqual(sent[0], { type: 'source', requestId: 'r1', ok: true, ...found });

  await client.handleMessage({ type: 'query_source', requestId: 'r2', id: 'nope/x' });
  assert.equal(sent[1].type, 'source');
  assert.equal(sent[1].requestId, 'r2');
  assert.equal(sent[1].ok, false);
  assert.equal(sent[1].error.code, 'CAPABILITY_NOT_FOUND');
  assert.ok(sent[1].error.message.includes('nope/x'));
  assert.equal(sent[1].source, undefined);

  // 注入回调抛错也按未找到回，不让查询挂死
  client.onQuerySource = async () => { throw new Error('storage unavailable'); };
  await client.handleMessage({ type: 'query_source', requestId: 'r3', id: 'alice/todos' });
  assert.equal(sent[2].ok, false);
  assert.equal(sent[2].error.code, 'CAPABILITY_NOT_FOUND');

  assert.deepEqual(await storage.get(['outbox']), {}, '只读查询不写 outbox');
});

test('offer_install：转发待审草稿给执行器回调并回 install_offer；解析错误带行号原样回传', async () => {
  const storage = memoryStorage();
  const client = new ChannelClient({
    port: 0, storage, WebSocketImpl: WebSocket, browser: 'chrome', version: EXT_VERSION,
  });
  const sent = [];
  client.ws = { readyState: 1, send: (text) => sent.push(JSON.parse(text)) };
  const received = [];
  client.onOfferInstall = async (msg) => {
    received.push(msg);
    if (msg.filename === 'bad.agent.js') {
      return { ok: false, error: { code: 'JS_SYNTAX_ERROR', message: '脚本体不是合法的 JavaScript：Unexpected token', line: 12 } };
    }
    return { ok: true, id: '/notes', name: 'notes', namespace: null };
  };

  await client.handleMessage({
    type: 'offer_install', requestId: 'r1', source: '/* body */', filename: 'notes.agent.js', size: 42,
  });
  assert.equal(received[0].filename, 'notes.agent.js');
  assert.deepEqual(sent[0], {
    type: 'install_offer', requestId: 'r1', ok: true, id: '/notes', name: 'notes', namespace: null,
  });

  // 解析失败：错误码与行号原样回传给宿主（命令行据此报错且不开卡）
  await client.handleMessage({
    type: 'offer_install', requestId: 'r2', source: 'bad', filename: 'bad.agent.js', size: 3,
  });
  assert.deepEqual(sent[1], {
    type: 'install_offer',
    requestId: 'r2',
    ok: false,
    error: { code: 'JS_SYNTAX_ERROR', message: '脚本体不是合法的 JavaScript：Unexpected token', line: 12 },
  });

  // 回调抛错 / 未注入：按 SYSTEM 失败返回，不能让宿主一直等
  client.onOfferInstall = async () => { throw new Error('store unavailable'); };
  await client.handleMessage({ type: 'offer_install', requestId: 'r3', source: 'x', filename: 'x.agent.js', size: 1 });
  assert.equal(sent[2].ok, false);
  assert.equal(sent[2].error.code, 'SYSTEM');
  assert.match(sent[2].error.message, /store unavailable/);

  client.onOfferInstall = null;
  await client.handleMessage({ type: 'offer_install', requestId: 'r4', source: 'x', filename: 'x.agent.js', size: 1 });
  assert.equal(sent[3].ok, false);
  assert.equal(sent[3].error.code, 'SYSTEM');

  assert.deepEqual(await storage.get(['outbox']), {}, '预填草稿不写 outbox / 不落盘');
});

test('query_find：只读检索回 find_result（同 requestId），不写 outbox；出错与未注入按失败回', async () => {
  const storage = memoryStorage();
  const client = new ChannelClient({
    port: 0, storage, WebSocketImpl: WebSocket, browser: 'chrome', version: EXT_VERSION,
  });
  const sent = [];
  client.ws = { readyState: 1, send: (text) => sent.push(JSON.parse(text)) };
  const queries = [];
  client.onQueryFind = async (msg) => {
    queries.push({ mode: msg.mode, value: msg.value });
    if (msg.mode === 'method') {
      return { ok: true, matches: [{ id: 'alice/todos', methods: ['GET', 'POST'] }], truncated: false };
    }
    return { ok: false, error: { code: 'INVALID_PARAMS', message: '检索值不能为空' } };
  };

  await client.handleMessage({ type: 'query_find', requestId: 'f1', mode: 'method', value: 'POST' });
  assert.deepEqual(queries[0], { mode: 'method', value: 'POST' });
  assert.deepEqual(sent[0], {
    type: 'find_result',
    requestId: 'f1',
    ok: true,
    matches: [{ id: 'alice/todos', methods: ['GET', 'POST'] }],
    truncated: false,
  });

  await client.handleMessage({ type: 'query_find', requestId: 'f2', mode: 'text', value: ' ' });
  assert.equal(sent[1].type, 'find_result');
  assert.equal(sent[1].requestId, 'f2');
  assert.equal(sent[1].ok, false);
  assert.equal(sent[1].error.code, 'INVALID_PARAMS');
  assert.equal(sent[1].matches, undefined);

  client.onQueryFind = async () => { throw new Error('storage unavailable'); };
  await client.handleMessage({ type: 'query_find', requestId: 'f3', mode: 'text', value: 'x' });
  assert.equal(sent[2].ok, false);
  assert.equal(sent[2].error.code, 'SYSTEM');
  assert.match(sent[2].error.message, /storage unavailable/);

  client.onQueryFind = null;
  await client.handleMessage({ type: 'query_find', requestId: 'f4', mode: 'text', value: 'x' });
  assert.equal(sent[3].ok, false);
  assert.equal(sent[3].error.code, 'SYSTEM');

  assert.deepEqual(await storage.get(['outbox']), {}, '只读检索不写 outbox');
});

test('query_debug：调试快照查询回 debug_result（同 requestId），不写 outbox；出错与未注入按失败回', async () => {
  const storage = memoryStorage();
  const client = new ChannelClient({
    port: 0, storage, WebSocketImpl: WebSocket, browser: 'chrome', version: EXT_VERSION,
  });
  const sent = [];
  client.ws = { readyState: 1, send: (text) => sent.push(JSON.parse(text)) };
  const queries = [];
  client.onQueryDebug = async (msg) => {
    queries.push({ action: msg.action, debugId: msg.debugId, section: msg.section, ids: msg.ids });
    if (msg.action === 'show') {
      return {
        ok: true,
        result: {
          debugId: msg.debugId, capability: '/get-item', meta: { browser: 'chrome' },
          catalog: { page: [], request: [], runtime: [] }, details: { page: [], request: [], runtime: [] }, missing: [],
        },
      };
    }
    return { ok: false, error: { code: 'DEBUG_SNAPSHOT_EXPIRED', message: '调试快照已过期' } };
  };

  await client.handleMessage({ type: 'query_debug', requestId: 'd1', action: 'show', debugId: 'dbg-1', section: 'runtime', ids: ['runtime:error:1'] });
  assert.deepEqual(queries[0], { action: 'show', debugId: 'dbg-1', section: 'runtime', ids: ['runtime:error:1'] });
  assert.equal(sent[0].type, 'debug_result');
  assert.equal(sent[0].requestId, 'd1');
  assert.equal(sent[0].ok, true);
  assert.equal(sent[0].result.debugId, 'dbg-1');

  await client.handleMessage({ type: 'query_debug', requestId: 'd2', action: 'clear', debugId: 'dbg-1' });
  assert.equal(sent[1].type, 'debug_result');
  assert.equal(sent[1].ok, false);
  assert.equal(sent[1].error.code, 'DEBUG_SNAPSHOT_EXPIRED');

  client.onQueryDebug = async () => { throw new Error('snapshot store unavailable'); };
  await client.handleMessage({ type: 'query_debug', requestId: 'd3', action: 'show', debugId: 'dbg-1' });
  assert.equal(sent[2].ok, false);
  assert.equal(sent[2].error.code, 'SYSTEM');
  assert.match(sent[2].error.message, /snapshot store unavailable/);

  client.onQueryDebug = null;
  await client.handleMessage({ type: 'query_debug', requestId: 'd4', action: 'show', debugId: 'dbg-1' });
  assert.equal(sent[3].ok, false);
  assert.equal(sent[3].error.code, 'SYSTEM');

  assert.deepEqual(await storage.get(['outbox']), {}, '调试查询不写 outbox');
});

test('query_capture：开发会话观测查询回 capture_result（同 requestId），不写 outbox；出错与未注入按失败回', async () => {
  const storage = memoryStorage();
  const client = new ChannelClient({
    port: 0, storage, WebSocketImpl: WebSocket, browser: 'chrome', version: EXT_VERSION,
  });
  const sent = [];
  client.ws = { readyState: 1, send: (text) => sent.push(JSON.parse(text)) };
  const queries = [];
  client.onQueryCapture = async (msg) => {
    queries.push({ action: msg.action, section: msg.section, ids: msg.ids, waitMs: msg.waitMs });
    if (msg.action === 'show') {
      return {
        ok: true, state: 'frozen', snapshotId: 'cap-1', sessionId: 'sess-1',
        envelope: { kind: 'observation', version: 1, meta: {}, catalog: { page: [], request: [], runtime: [] } },
        details: { page: [], request: [], runtime: [] }, missing: [],
      };
    }
    if (msg.action === 'wait') return { ok: false, error: { code: 'WAIT_TIMEOUT', message: '没有新观测' } };
    return { ok: true, cleared: true };
  };

  await client.handleMessage({ type: 'query_capture', requestId: 'q1', action: 'show', section: 'page', ids: ['page:1'] });
  assert.deepEqual(queries[0], { action: 'show', section: 'page', ids: ['page:1'], waitMs: undefined });
  assert.equal(sent[0].type, 'capture_result');
  assert.equal(sent[0].requestId, 'q1');
  assert.equal(sent[0].ok, true);
  assert.equal(sent[0].state, 'frozen');
  assert.equal(sent[0].snapshotId, 'cap-1');

  await client.handleMessage({ type: 'query_capture', requestId: 'q2', action: 'wait', waitMs: 5000 });
  assert.equal(sent[1].type, 'capture_result');
  assert.equal(sent[1].ok, false);
  assert.equal(sent[1].error.code, 'WAIT_TIMEOUT');

  await client.handleMessage({ type: 'query_capture', requestId: 'q3', action: 'clear' });
  assert.equal(sent[2].ok, true);
  assert.equal(sent[2].cleared, true);

  client.onQueryCapture = async () => { throw new Error('delivery store unavailable'); };
  await client.handleMessage({ type: 'query_capture', requestId: 'q4', action: 'show' });
  assert.equal(sent[3].ok, false);
  assert.equal(sent[3].error.code, 'SYSTEM');
  assert.match(sent[3].error.message, /delivery store unavailable/);

  client.onQueryCapture = null;
  await client.handleMessage({ type: 'query_capture', requestId: 'q5', action: 'show' });
  assert.equal(sent[4].ok, false);
  assert.equal(sent[4].error.code, 'SYSTEM');

  assert.deepEqual(await storage.get(['outbox']), {}, '开发会话采集查询不写 outbox');
});

test('sendResult / sendError：仅当传入 debug 摘要时附带 debug 字段（线消息与 outbox 一致）', async () => {
  const storage = memoryStorage();
  const client = new ChannelClient({
    port: 0, storage, WebSocketImpl: WebSocket, browser: 'chrome', version: EXT_VERSION,
  });
  const sent = [];
  client.ws = { readyState: 1, send: (text) => sent.push(JSON.parse(text)) };
  const summary = {
    debugId: 'dbg-1', expiresAt: '2026-01-01T00:05:00.000Z',
    meta: { browser: 'chrome' }, catalog: { page: [], request: [], runtime: [] },
  };

  await client.sendResult('r1', { ok: true });
  assert.equal(sent[0].type, 'result');
  assert.equal('debug' in sent[0], false);
  assert.equal('debug' in (await storage.get(['outbox'])).outbox.r1, false);

  await client.sendResult('r2', { ok: true }, 12, summary);
  assert.equal(sent[1].type, 'result');
  assert.deepEqual(sent[1].debug, summary);
  assert.deepEqual((await storage.get(['outbox'])).outbox.r2.debug, summary, '掉线补交也带上 debug 摘要');

  await client.sendError('r3', 'SCRIPT_ERROR', 'boom', undefined, summary);
  assert.equal(sent[2].type, 'invoke_error');
  assert.deepEqual(sent[2].debug, summary);
  assert.deepEqual((await storage.get(['outbox'])).outbox.r3.debug, summary);
});
