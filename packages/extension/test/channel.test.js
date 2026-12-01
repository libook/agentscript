import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelClient, memoryStorage } from '../src/channel.js';
import { createDaemon } from '../../host/src/daemon.js';
import WebSocket from 'ws';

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
    port: daemon.port, storage, WebSocketImpl: OriginWebSocket, browser: 'chrome',
    onStatus: (s, m) => events.push(['status', s, m]),
    onPaired: (n) => events.push(['paired', n]),
    onInvoke: (msg) => events.push(['invoke', msg]),
  });
  t.after(() => client.stop());
  return { daemon, storage, client, events };
}

const CAP = { name: 'get-item', timeoutSeconds: 30, contract: { params: {} } };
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