import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDaemon } from '../src/daemon.js';
import WebSocket from 'ws';
import { once } from 'node:events';

// seam：createDaemon({ port: 0 }) → { port, close }；执行器经真实 WebSocket 连入。
// 用 mock 执行器（本测试文件内的 ws 客户端）驱动宿主行为。

async function startDaemon(t) {
  const daemon = await createDaemon({ port: 0, stateDir: null });
  t.after(() => daemon.close());
  return daemon;
}

function connectExecutor(port, origin = 'chrome-extension://testext') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/executor`, { origin });
  return ws;
}

test('拒绝非扩展 Origin 的连接', async (t) => {
  const daemon = await startDaemon(t);
  const ws = connectExecutor(daemon.port, 'https://evil.example.com');
  const [err] = await once(ws, 'error').catch((e) => [e]);
  assert.ok(err); // 握手被拒
});

test('未凭据连接只能发起配对请求，不能调用能力', async (t) => {
  const daemon = await startDaemon(t);
  const ws = connectExecutor(daemon.port);
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'run', name: 'x', params: {} }));
  const [msg] = await once(ws, 'message');
  const reply = JSON.parse(msg);
  assert.equal(reply.type, 'error');
  assert.equal(reply.code, 'UNAUTHORIZED');
  ws.close();
});