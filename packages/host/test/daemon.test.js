import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDaemon } from '../src/daemon.js';
import { HOST_VERSION, parseVersion } from '../src/protocol.js';
import WebSocket from 'ws';
import { once } from 'node:events';

const EXT_ORIGIN = 'chrome-extension://testext';

async function startDaemon(t) {
  const daemon = await createDaemon({ port: 0, stateDir: null });
  t.after(() => daemon.close());
  return daemon;
}

// 持续收集消息队列：once(ws,'message') 在消息已到达后会永久等待，必须常驻监听。
function attach(ws) {
  ws.__msgs = [];
  ws.__waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    // mock 执行器自动应答实时能力查询（ADR-0001）
    if (m.type === 'query_capabilities') {
      // includeDisabled 是"调不到时再问一次"的排障查询：真实执行器这时会把停用的也报上来
      const list = m.includeDisabled ? (ws.__capsAll ?? ws.__caps ?? [CAP]) : (ws.__caps ?? [CAP]);
      ws.send(JSON.stringify({ type: 'capabilities', requestId: m.requestId, capabilities: list }));
      return;
    }
    const w = ws.__waiters.shift();
    if (w) w(m); else ws.__msgs.push(m);
  });
  return ws;
}

async function openWs(port, origin = EXT_ORIGIN) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/executor`, { origin });
  await once(ws, 'open');
  attach(ws); // open 之后挂监听，确保与服务端 hello_ok 的时序可控
  return ws;
}

function nextMsg(ws) {
  if (ws.__msgs.length) return Promise.resolve(ws.__msgs.shift());
  return new Promise((resolve) => ws.__waiters.push(resolve));
}

const CAP = {
  name: 'get-item', matches: ['https://example.com/items/*'],
  entry: 'https://example.com/items/{{id}}', timeoutSeconds: 30, visible: false,
  contract: { params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, returns: null },
};

async function pairedExecutor(daemon, { name = 'chrome', capabilities = [CAP], concurrency = 4, version = HOST_VERSION, includeVersion = true } = {}) {
  const token = daemon.createPairToken();
  // 用户在配对页确认
  const page = await openWs(daemon.port, `http://127.0.0.1:${daemon.port}`);
  page.send(JSON.stringify({ type: 'pair', token }));
  assert.equal((await nextMsg(page)).type, 'pair_confirmed');
  // 扩展认领
  const ws = await openWs(daemon.port);
  ws.__caps = capabilities;
  ws.send(JSON.stringify({ type: 'pair', token, browser: 'chrome', name }));
  const paired = await nextMsg(ws);
  assert.equal(paired.type, 'paired');
  const helloMsg = { type: 'hello', credential: paired.credential, capabilities, concurrency };
  if (includeVersion) helloMsg.version = version;
  ws.send(JSON.stringify(helloMsg));
  let hello;
  if (includeVersion && version === HOST_VERSION) { hello = await nextMsg(ws); assert.equal(hello.type, 'hello_ok'); }
  else hello = await nextMsg(ws);
  page.close();
  return { ws, credential: paired.credential, name: paired.name, paired, hello };
}

test('完整配对流程：页面确认 → 扩展认领 → hello 上线', async (t) => {
  const daemon = await startDaemon(t);
  const { name } = await pairedExecutor(daemon);
  const status = daemon.status();
  assert.equal(status.length, 1);
  assert.equal(status[0].online, true);
  assert.equal(name, 'chrome');
});

test('未经页面确认的令牌，扩展认领被拒', async (t) => {
  const daemon = await startDaemon(t);
  const token = daemon.createPairToken();
  const ws = await openWs(daemon.port);
  ws.send(JSON.stringify({ type: 'pair', token, browser: 'chrome' }));
  assert.equal((await nextMsg(ws)).type, 'pair_rejected');
  ws.close();
});

test('list 实时返回已连接执行器的能力', async (t) => {
  const daemon = await startDaemon(t);
  await pairedExecutor(daemon);
  const caps = await daemon.listCapabilities();
  assert.equal(caps.length, 1);
  assert.equal(caps[0].name, 'get-item');
  assert.equal(caps[0].executor, 'chrome');
});

test('run：结果回传', async (t) => {
  const daemon = await startDaemon(t);
  const { ws } = await pairedExecutor(daemon);
  const resultP = daemon.runCapability('get-item', { id: 'a1' });
  const invoke = await nextMsg(ws);
  assert.equal(invoke.type, 'invoke');
  assert.equal(invoke.capability, '/get-item'); // 无命名空间的短名，标识前缀留空
  ws.send(JSON.stringify({ type: 'result', id: invoke.id, result: { title: 'hello' } }));
  const r = await resultP;
  assert.deepEqual(r, { ok: true, result: { title: 'hello' } });
});

test('run：能力不存在 / 多执行器歧义', async (t) => {
  const daemon = await startDaemon(t);
  await pairedExecutor(daemon, { name: 'chrome' });
  const missing = await daemon.runCapability('nope', {});
  assert.equal(missing.error.code, 'CAPABILITY_NOT_FOUND');
  const { ws: fws } = await pairedExecutor(daemon, { name: 'firefox' });
  // 用客户端自己的 ws 引用（daemon 内部是服务端侧对象，不能挂客户端监听）
  const invP = nextMsg(fws);
  const okP = daemon.runCapability('get-item', { id: 'x' }, 'firefox');
  const amb = await daemon.runCapability('get-item', { id: 'x' });
  assert.equal(amb.error.code, 'AMBIGUOUS_CAPABILITY');
  const invoke = await invP;
  fws.send(JSON.stringify({ type: 'result', id: invoke.id, result: 1 }));
  assert.equal((await okP).ok, true);
});

test('run：执行器错误与超大结果', async (t) => {
  const daemon = await startDaemon(t);
  const { ws } = await pairedExecutor(daemon);
  const p1 = daemon.runCapability('get-item', { id: 'a' });
  const inv1 = await nextMsg(ws);
  ws.send(JSON.stringify({ type: 'invoke_error', id: inv1.id, code: 'URL_MISMATCH', message: '跳到登录页' }));
  assert.equal((await p1).error.code, 'URL_MISMATCH');
  const p2 = daemon.runCapability('get-item', { id: 'a' });
  const inv2 = await nextMsg(ws);
  ws.send(JSON.stringify({ type: 'result', id: inv2.id, result: 'x'.repeat(1024 * 1024 + 1) }));
  assert.equal((await p2).error.code, 'RESULT_TOO_LARGE');
});

test('宿主重启后、执行器重连前：status 仍列出配对过的执行器（离线）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentscript-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({
    'tok-chrome': { name: 'chrome', browser: 'chrome', createdAt: new Date().toISOString() },
    'tok-firefox': { name: 'firefox', browser: 'firefox', createdAt: new Date().toISOString() },
  }));
  const daemon = await createDaemon({ port: 0, stateDir: dir });
  t.after(() => daemon.close());

  const status = daemon.status();
  assert.equal(status.length, 2, '重启后不该"一个执行器都没有"');
  assert.ok(status.every((e) => e.online === false));

  // 对 Agent 的语义：这是"离线可等重连"，不是"没这个执行器"
  const r = await daemon.runCapability('get-item', { id: 'a' }, 'chrome');
  assert.equal(r.error.code, 'EXECUTOR_OFFLINE');
});

test('连接被粗暴掐断（ECONNRESET）不能带走守护进程', async (t) => {
  const daemon = await startDaemon(t);
  const { ws } = await pairedExecutor(daemon);
  // 模拟浏览器被关/扩展被禁用：TCP 直接 RST，而不是干净的 close 帧
  ws._socket.resetAndDestroy();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(daemon.status().length, 1);
  // 再模拟一个说胡话的连接端（非法帧 → ws 在服务端发 'error'）
  const junk = await openWs(daemon.port);
  junk._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  await new Promise((r) => setTimeout(r, 50));
  // 没有 error 监听时，ws 上的 'error' 会抛成 uncaught exception，整个进程会挂
  const again = await openWs(daemon.port);
  again.close();
  assert.equal(daemon.status().length, 1);
});

test('事件日志落盘：进程没了也能事后回溯', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'as-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const daemon = await createDaemon({ port: 0, stateDir: dir });
  t.after(() => daemon.close());

  const ws = await openWs(daemon.port);
  ws.send(JSON.stringify({ type: 'hello', credential: 'stale' }));
  await once(ws, 'message'); // hello_rejected
  ws.close();
  await new Promise((r) => setTimeout(r, 50));

  // 只写内存时，守护进程一退出这些事件就永久消失——恰恰是查故障时最需要的部分
  const logFile = path.join(dir, 'daemon.log');
  assert.ok(fs.existsSync(logFile), 'daemon.log 未生成');
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.ok(lines.some((l) => l.includes('hello_rejected')), `事件未落盘：${lines.join(' | ')}`);
});

test('--browser 指向没配对过的名字：EXECUTOR_NOT_FOUND，不是 OFFLINE', async (t) => {
  const daemon = await startDaemon(t);
  const { ws } = await pairedExecutor(daemon, { name: 'chrome' });
  // 没配对过 safari：重试永远不会成功，必须区别于"配对过但掉线"
  const r = await daemon.runCapability('get-item', { id: 'a' }, 'safari');
  assert.equal(r.error.code, 'EXECUTOR_NOT_FOUND');
  assert.match(r.error.message, /chrome/); // 提示当前可用的执行器
  // 配对过但离线：仍是 EXECUTOR_OFFLINE（可等重连）
  ws.close();
  await new Promise((r2) => setTimeout(r2, 50));
  const r3 = await daemon.runCapability('get-item', { id: 'a' }, 'chrome');
  assert.equal(r3.error.code, 'EXECUTOR_OFFLINE');
});

test('并发上限：第 5 个调用排队，完成一个后出队', async (t) => {  const daemon = await startDaemon(t);
  const { ws } = await pairedExecutor(daemon, { concurrency: 4 });
  const promises = [];
  const invokes = [];
  for (let i = 0; i < 5; i++) {
    promises.push(daemon.runCapability('get-item', { id: String(i) }));
    if (i < 4) invokes.push(await nextMsg(ws));
  }
  await new Promise((r) => setTimeout(r, 50)); // 等第 5 个调用的异步路由入队
  assert.equal(daemon.status()[0].running, 4);
  assert.equal(daemon.status()[0].queued, 1);
  ws.send(JSON.stringify({ type: 'result', id: invokes[0].id, result: 0 }));
  const fifth = await nextMsg(ws); // 出队
  assert.equal(fifth.type, 'invoke');
  for (const inv of [...invokes.slice(1), fifth])
    ws.send(JSON.stringify({ type: 'result', id: inv.id, result: 1 }));
  const results = await Promise.all(promises);
  assert.ok(results.every((r) => r.ok));
});

test('执行中掉线：宽限期内重连补交结果则成功', async (t) => {
  const daemon = await startDaemon(t);
  const { ws, credential } = await pairedExecutor(daemon);
  const p = daemon.runCapability('get-item', { id: 'a' });
  const invoke = await nextMsg(ws);
  ws.close(); // 掉线
  await new Promise((r) => setTimeout(r, 100));
  const ws2 = await openWs(daemon.port);
  ws2.send(JSON.stringify({ type: 'hello', credential, version: HOST_VERSION, capabilities: [CAP] }));
  await nextMsg(ws2);
  ws2.send(JSON.stringify({ type: 'result', id: invoke.id, result: { late: true } }));
  assert.deepEqual(await p, { ok: true, result: { late: true } });
  ws2.close();
});

test('排队中掉线：立即 EXECUTOR_OFFLINE（未执行）', async (t) => {
  const daemon = await startDaemon(t);
  const { ws } = await pairedExecutor(daemon, { concurrency: 1 });
  const p1 = daemon.runCapability('get-item', { id: '1' });
  await nextMsg(ws);
  const p2 = daemon.runCapability('get-item', { id: '2' }); // 排队
  await new Promise((r) => setTimeout(r, 50)); // 等异步路由入队
  ws.close();
  const r2 = await p2;
  assert.equal(r2.error.code, 'EXECUTOR_OFFLINE');
  assert.match(r2.error.message, /未执行/);
  // p1 走宽限，直接等它超时太久——用 unpair 之外的方式：等宽限（测试里缩短不了，跳过等待，标记清理）
  daemon.state.pending.forEach((pend) => { clearTimeout(pend.timer); clearTimeout(pend.graceTimer); pend.resolve({ ok: false, error: { code: 'EXECUTOR_OFFLINE', message: 'test cleanup' } }); });
  daemon.state.pending.clear();
});

test('unpair：凭据失效，重连被拒', async (t) => {
  const daemon = await startDaemon(t);
  const { credential, name } = await pairedExecutor(daemon);
  assert.equal(daemon.unpair(name), true);
  const ws = await openWs(daemon.port);
  ws.send(JSON.stringify({ type: 'hello', credential, version: HOST_VERSION, capabilities: [] }));
  assert.equal((await nextMsg(ws)).type, 'hello_rejected');
  ws.close();
});

test('stop：执行器收到 shutting_down，新调用被拒，在途调用按"结果未知"收场', async (t) => {
  const daemon = await createDaemon({ port: 0, stateDir: null, stopGraceMs: 200 });
  t.after(() => daemon.close());
  const { ws } = await pairedExecutor(daemon);
  const inflight = daemon.runCapability('get-item', { id: 'a' });
  const invoke = await nextMsg(ws);
  assert.equal(invoke.type, 'invoke');

  assert.deepEqual(daemon.requestStop(), { stopped: true, graceSeconds: 0 });
  // 执行器必须先被告知"是用户主动停的"，否则它只会看到一次普通掉线
  assert.equal((await nextMsg(ws)).type, 'shutting_down');
  // 停止中再接活会变成"派发了但没人接"，比直接拒更危险
  const rejected = await daemon.runCapability('get-item', { id: 'b' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'HOST_STOPPING');
  assert.match(rejected.error.message, /未执行/);

  const r = await inflight;
  assert.equal(r.error.code, 'EXECUTOR_OFFLINE');
  assert.match(r.error.message, /结果未知/);
});

test('stop：排队中的调用立即失败并明示可安全重试', async (t) => {
  const daemon = await createDaemon({ port: 0, stateDir: null, stopGraceMs: 100 });
  t.after(() => daemon.close());
  const { ws } = await pairedExecutor(daemon, { concurrency: 1 });
  const p1 = daemon.runCapability('get-item', { id: '1' });
  await nextMsg(ws);
  const p2 = daemon.runCapability('get-item', { id: '2' }); // 排队，尚未派发
  await new Promise((r) => setTimeout(r, 50));

  daemon.requestStop();
  const r2 = await p2;
  assert.equal(r2.error.code, 'HOST_STOPPING');
  assert.match(r2.error.message, /未执行/);
  // 排队的没跑，正在跑的必须给"未知"——两者对 Agent 的行动建议相反
  const r1 = await p1;
  assert.equal(r1.error.code, 'EXECUTOR_OFFLINE');
  assert.match(r1.error.message, /结果未知/);
});
test('短名歧义：两个命名空间都有同名能力 → 列出全部标识，全名可消歧', async (t) => {
  const daemon = await startDaemon(t);
  const capOf = (name, ns) => ({ ...CAP, id: `${ns ?? ''}/${name}`, namespace: ns ?? null, name });
  const { ws } = await pairedExecutor(daemon, { capabilities: [capOf('todos', 'alice'), capOf('todos', 'bob')] });

  const amb = await daemon.runCapability('todos', {});
  assert.equal(amb.error.code, 'AMBIGUOUS_CAPABILITY');
  assert.match(amb.error.message, /alice\/todos/);
  assert.match(amb.error.message, /bob\/todos/);

  const p = daemon.runCapability('bob/todos', { id: 'x' });
  const invoke = await nextMsg(ws);
  assert.equal(invoke.capability, 'bob/todos');
  ws.send(JSON.stringify({ type: 'result', id: invoke.id, result: { ok: 1 } }));
  assert.deepEqual(await p, { ok: true, result: { ok: 1 } });
});

// 停用的脚本不在常规清单里。只说"没有这个能力"，Agent 会去装一个同名的；
// 真相是"你把它停了"，该做的是去选项页打开开关。两条行动建议相反。
test('调用已停用的能力：说"已停用"，不是"没有这个能力"', async (t) => {
  const daemon = await startDaemon(t);
  const disabledCap = { ...CAP, id: 'alice/todos', namespace: 'alice', name: 'todos', enabled: false };
  const { ws } = await pairedExecutor(daemon, { capabilities: [] });
  ws.__capsAll = [disabledCap]; // 全量查询时才看得见它

  const r = await daemon.runCapability('todos', {});
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'CAPABILITY_NOT_FOUND');
  assert.match(r.error.message, /已停用/);
  assert.match(r.error.message, /alice\/todos/);

  // 真的不存在的能力，仍然说"没有提供"
  const none = await daemon.runCapability('nope', {});
  assert.match(none.error.message, /没有已连接执行器提供能力/);
});

// ---- 版本兼容（ADR-0019）----

function versionWith(patchDelta = 0, minorDelta = 0, majorDelta = 0) {
  const v = parseVersion(HOST_VERSION);
  return `${v.major + majorDelta}.${v.minor + minorDelta}.${Math.max(0, v.patch + patchDelta)}`;
}

test('握手：paired / hello_ok 带 hostVersion（不再有 protocol），status 记录扩展版本与兼容状态', async (t) => {
  const daemon = await startDaemon(t);
  const { paired, hello } = await pairedExecutor(daemon);
  assert.equal(paired.type, 'paired');
  assert.equal(paired.hostVersion, HOST_VERSION);
  assert.equal('protocol' in paired, false);
  assert.equal(hello.type, 'hello_ok');
  assert.equal(hello.hostVersion, HOST_VERSION);
  assert.equal('protocol' in hello, false);
  const [s] = daemon.status();
  assert.equal(s.online, true);
  assert.equal(s.extensionVersion, HOST_VERSION);
  assert.equal(s.compatible, true);
  assert.equal(s.incompatibleReason, null);
});

test('版本兼容：主/次版本一致即兼容（patch 可不同）', async (t) => {
  const daemon = await startDaemon(t);
  const { hello } = await pairedExecutor(daemon, { version: versionWith(7) });
  assert.equal(hello.type, 'hello_ok');
  const [s] = daemon.status();
  assert.equal(s.online, true);
  assert.equal(s.compatible, true);
  assert.equal(s.extensionVersion, versionWith(7));
});

test('版本不兼容：发 incompatible（不是 hello_rejected）、关闭连接、status 给出原因', async (t) => {
  const daemon = await startDaemon(t);
  const bad = versionWith(0, 1);
  const { ws, paired, hello } = await pairedExecutor(daemon, { version: bad });
  // 配对不额外拦截：paired 照常返回新凭据与宿主版本
  assert.equal(paired.type, 'paired');
  assert.equal(hello.type, 'incompatible');
  assert.equal(hello.hostVersion, HOST_VERSION);
  assert.equal(hello.extensionVersion, bad);
  await new Promise((r) => setTimeout(r, 50));

  const [s] = daemon.status();
  assert.equal(s.online, false);
  assert.equal(s.compatible, false);
  assert.equal(s.extensionVersion, bad);
  assert.match(s.incompatibleReason, new RegExp(`扩展版本 ${bad.replace(/\./g, '\\.')}`));
  assert.match(s.incompatibleReason, new RegExp(`宿主版本 ${HOST_VERSION.replace(/\./g, '\\.')}`));
  assert.match(s.incompatibleReason, /主版本和次版本一致/);
  ws.close();
});

test('版本不兼容：缺少 version（旧扩展）或格式非法一律不兼容，凭据仍保留', async (t) => {
  const daemon = await startDaemon(t);
  // 旧扩展：hello 不带 version
  const a = await pairedExecutor(daemon, { includeVersion: false });
  assert.equal(a.hello.type, 'incompatible');
  assert.equal(a.hello.extensionVersion, '');
  assert.match(daemon.status()[0].incompatibleReason, /扩展版本未上报/);
  assert.equal(daemon.state.credentials.has(a.credential), true, '不兼容不得删除凭据');

  // 格式非法
  const b = await pairedExecutor(daemon, { name: 'firefox', version: 'v1.2' });
  assert.equal(b.hello.type, 'incompatible');
  assert.equal(daemon.status().find((e) => e.name === 'firefox').compatible, false);
});

test('不兼容执行器：run / list / describe 报 EXECUTOR_INCOMPATIBLE', async (t) => {
  const daemon = await startDaemon(t);
  const bad = versionWith(0, 0, 1);
  await pairedExecutor(daemon, { version: bad });
  assert.equal(daemon.state.executors.get('chrome').compatible, false);

  const listR = await daemon.capabilityList();
  assert.equal(listR.ok, false);
  assert.equal(listR.error.code, 'EXECUTOR_INCOMPATIBLE');
  assert.match(listR.error.message, /主版本和次版本一致/);

  const runR = await daemon.runCapability('get-item', { id: 'a' });
  assert.equal(runR.ok, false);
  assert.equal(runR.error.code, 'EXECUTOR_INCOMPATIBLE');

  const targeted = await daemon.runCapability('get-item', { id: 'a' }, 'chrome');
  assert.equal(targeted.ok, false);
  assert.equal(targeted.error.code, 'EXECUTOR_INCOMPATIBLE');

  const desc = await daemon.describeCapabilities(['get-item', 'nope']);
  assert.equal(desc.length, 2);
  for (const item of desc) {
    assert.equal(item.ok, false);
    assert.equal(item.error.code, 'EXECUTOR_INCOMPATIBLE');
  }
});

test('不兼容并存兼容执行器：list 照常、按名字调用报不兼容、无名字调用走兼容执行器', async (t) => {
  const daemon = await startDaemon(t);
  const { ws: chromeWs } = await pairedExecutor(daemon, { name: 'chrome' });
  await pairedExecutor(daemon, { name: 'firefox', version: versionWith(0, 1), capabilities: [CAP] });

  const listR = await daemon.capabilityList();
  assert.equal(listR.ok, true);
  assert.equal(listR.result.length, 1);

  const targeted = await daemon.runCapability('get-item', { id: 'a' }, 'firefox');
  assert.equal(targeted.ok, false);
  assert.equal(targeted.error.code, 'EXECUTOR_INCOMPATIBLE');

  // 无 --browser 时由兼容的 chrome 提供并执行
  const invP = nextMsg(chromeWs);
  const runP = daemon.runCapability('get-item', { id: 'a' });
  const invoke = await invP;
  assert.equal(invoke.type, 'invoke');
  chromeWs.send(JSON.stringify({ type: 'result', id: invoke.id, result: 'ok' }));
  assert.deepEqual(await runP, { ok: true, result: 'ok' });

  // chrome 掉线后只剩不兼容执行器：list 报不兼容而不是空数组
  chromeWs.close();
  await new Promise((r) => setTimeout(r, 50));
  const after = await daemon.capabilityList();
  assert.equal(after.ok, false);
  assert.equal(after.error.code, 'EXECUTOR_INCOMPATIBLE');
});

test('不兼容执行器重连兼容版本后恢复 online', async (t) => {
  const daemon = await startDaemon(t);
  const bad = versionWith(0, 1);
  const { credential } = await pairedExecutor(daemon, { version: bad });
  assert.equal(daemon.status()[0].online, false);

  const ws = await openWs(daemon.port);
  ws.send(JSON.stringify({ type: 'hello', credential, version: HOST_VERSION, capabilities: [CAP], concurrency: 4 }));
  const hello = await nextMsg(ws);
  assert.equal(hello.type, 'hello_ok');
  const [s] = daemon.status();
  assert.equal(s.online, true);
  assert.equal(s.compatible, true);
  assert.equal(s.incompatibleReason, null);
  assert.equal(s.extensionVersion, HOST_VERSION);
  ws.close();
});

// ---- 任务与取消（ADR-0020）----

test('握手：paired 与 hello_ok 下发同一个 hostSessionId，不同宿主进程不同', async (t) => {
  const daemon = await startDaemon(t);
  const { paired, hello } = await pairedExecutor(daemon);
  assert.match(paired.hostSessionId, /^[0-9a-f]{32}$/);
  assert.equal(hello.hostSessionId, paired.hostSessionId);
  assert.equal(daemon.state.hostSessionId, paired.hostSessionId);

  const other = await startDaemon(t);
  const second = await pairedExecutor(other);
  assert.notEqual(second.hello.hostSessionId, paired.hostSessionId, '宿主每次进程启动都要生成新的会话标识');
});

test('tasks：列出排队中与执行中调用，按入队时间排序，不含参数；--browser 过滤', async (t) => {
  const daemon = await startDaemon(t);
  const { ws } = await pairedExecutor(daemon, { concurrency: 1 });
  const p1 = daemon.runCapability('get-item', { id: 'a' });
  const inv1 = await nextMsg(ws);
  const p2 = daemon.runCapability('get-item', { id: 'b' });
  await new Promise((r) => setTimeout(r, 50)); // 等第二个调用异步寻址并入队

  const tasks = daemon.tasks();
  assert.equal(tasks.length, 2);
  assert.deepEqual(Object.keys(tasks[0]).sort(), ['capability', 'executor', 'id', 'queuedAt', 'startedAt', 'state']);
  assert.equal(tasks[0].id, inv1.id);
  assert.equal(tasks[0].capability, '/get-item');
  assert.equal(tasks[0].executor, 'chrome');
  assert.equal(tasks[0].state, 'running');
  assert.equal(typeof tasks[0].queuedAt, 'number');
  assert.equal(typeof tasks[0].startedAt, 'number');
  assert.ok(tasks[0].startedAt >= tasks[0].queuedAt);
  assert.equal('params' in tasks[0], false, '任务列表不得暴露调用参数');

  assert.deepEqual(Object.keys(tasks[1]).sort(), ['capability', 'executor', 'id', 'queuedAt', 'state']);
  assert.equal(tasks[1].state, 'queued');
  assert.equal('startedAt' in tasks[1], false);
  assert.ok(tasks[1].queuedAt >= tasks[0].queuedAt);

  assert.equal(daemon.tasks({ browser: 'chrome' }).length, 2);
  assert.equal(daemon.tasks({ browser: 'firefox' }).length, 0);

  ws.send(JSON.stringify({ type: 'result', id: inv1.id, result: 1 }));
  const inv2 = await nextMsg(ws);
  assert.equal(inv2.type, 'invoke');
  ws.send(JSON.stringify({ type: 'result', id: inv2.id, result: 2 }));
  assert.deepEqual(await p1, { ok: true, result: 1 });
  assert.deepEqual(await p2, { ok: true, result: 2 });
  assert.deepEqual(daemon.tasks(), []);
});

test('cancel 排队中：直接以 INVOCATION_CANCELLED（未执行可重试）结算；失效 id 幂等返回 not_found', async (t) => {
  const daemon = await startDaemon(t);
  const { ws } = await pairedExecutor(daemon, { concurrency: 1 });
  const p1 = daemon.runCapability('get-item', { id: 'a' });
  const inv1 = await nextMsg(ws);
  const p2 = daemon.runCapability('get-item', { id: 'b' });
  await new Promise((r) => setTimeout(r, 50));
  const queuedId = daemon.tasks().find((task) => task.state === 'queued').id;

  const results = await daemon.cancelInvocations([queuedId, 'no-such-id']);
  assert.deepEqual(results, [
    { id: queuedId, cancelled: true },
    { id: 'no-such-id', cancelled: false, reason: 'not_found' },
  ]);
  const r2 = await p2;
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'INVOCATION_CANCELLED');
  assert.match(r2.error.message, /未执行/);
  assert.match(r2.error.message, /可安全重试/);

  // 再次取消已结束的 id：幂等 not_found，不报错
  assert.deepEqual(await daemon.cancelInvocations([queuedId]), [{ id: queuedId, cancelled: false, reason: 'not_found' }]);
  assert.deepEqual(daemon.tasks().map((task) => task.id), [inv1.id]);

  ws.send(JSON.stringify({ type: 'result', id: inv1.id, result: 'ok' }));
  assert.deepEqual(await p1, { ok: true, result: 'ok' });
});

test('cancel 执行中：发 cancel(reason=cancelled) 并等执行器以 INVOCATION_CANCELLED 结算后才返回', async (t) => {
  const daemon = await startDaemon(t);
  const { ws } = await pairedExecutor(daemon);
  const runP = daemon.runCapability('get-item', { id: 'a' });
  const invoke = await nextMsg(ws);

  let cancelResolved = false;
  const cancelP = daemon.cancelInvocations([invoke.id]).then((r) => { cancelResolved = true; return r; });
  const cancelMsg = await nextMsg(ws);
  assert.equal(cancelMsg.type, 'cancel');
  assert.equal(cancelMsg.id, invoke.id);
  assert.equal(cancelMsg.reason, 'cancelled');

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(cancelResolved, false, '执行器未确认前取消命令不得返回成功');
  assert.equal(daemon.tasks().length, 1, '确认前调用仍在任务列表里');

  ws.send(JSON.stringify({
    type: 'invoke_error', id: invoke.id, code: 'INVOCATION_CANCELLED',
    message: '调用执行中被取消：临时页面已强制关闭',
  }));
  assert.deepEqual(await cancelP, [{ id: invoke.id, cancelled: true }]);
  const runRes = await runP;
  assert.equal(runRes.ok, false);
  assert.equal(runRes.error.code, 'INVOCATION_CANCELLED');
  assert.match(runRes.error.message, /页面已强制关闭/);
  assert.equal(daemon.tasks().length, 0);
});

test('cancel 执行中：执行器 5 秒内未确认 → 如实报未确认，不谎报成功；调用仍可正常收场', async (t) => {
  const daemon = await createDaemon({ port: 0, stateDir: null, cancelConfirmMs: 80 });
  t.after(() => daemon.close());
  const { ws } = await pairedExecutor(daemon);
  const runP = daemon.runCapability('get-item', { id: 'a' });
  const invoke = await nextMsg(ws);
  const cancelP = daemon.cancelInvocations([invoke.id]);
  assert.equal((await nextMsg(ws)).type, 'cancel');
  assert.deepEqual(await cancelP, [{ id: invoke.id, cancelled: false, reason: 'unconfirmed' }]);
  // 调用仍在：之后正常交结果应成功
  assert.equal(daemon.tasks()[0].state, 'running');
  ws.send(JSON.stringify({ type: 'result', id: invoke.id, result: 'done' }));
  assert.deepEqual(await runP, { ok: true, result: 'done' });
});

test('cancel 执行中：执行器已离线（无法送达）→ 如实报未确认', async (t) => {
  const daemon = await startDaemon(t);
  const { ws } = await pairedExecutor(daemon);
  const runP = daemon.runCapability('get-item', { id: 'a' });
  const invoke = await nextMsg(ws);
  ws.close();
  await new Promise((r) => setTimeout(r, 50)); // 等宿主感知离线（仍在 10s 宽限内，pending 未收场）
  assert.deepEqual(await daemon.cancelInvocations([invoke.id]), [{ id: invoke.id, cancelled: false, reason: 'unconfirmed' }]);
  // 清理宽限定时器与未决调用，避免测试进程被挂住
  const pend = daemon.state.pending.get(invoke.id);
  if (pend) { clearTimeout(pend.timer); clearTimeout(pend.graceTimer); }
  daemon.state.pending.clear();
  void runP;
});

test('cancel --queued：只清空未派发队列，不碰执行中；返回数量与 ids（按入队顺序）', async (t) => {
  const daemon = await startDaemon(t);
  const { ws } = await pairedExecutor(daemon, { concurrency: 1 });
  const p1 = daemon.runCapability('get-item', { id: 'a' });
  const inv1 = await nextMsg(ws);
  const p2 = daemon.runCapability('get-item', { id: 'b' });
  const p3 = daemon.runCapability('get-item', { id: 'c' });
  await new Promise((r) => setTimeout(r, 60));
  const before = daemon.tasks();
  const queuedIds = before.filter((x) => x.state === 'queued').map((x) => x.id);
  assert.equal(queuedIds.length, 2);

  assert.deepEqual(daemon.cancelQueued({ browser: 'firefox' }), { cancelled: 0, ids: [] });
  assert.deepEqual(daemon.cancelQueued({ browser: 'chrome' }), { cancelled: 2, ids: queuedIds });

  for (const p of [p2, p3]) {
    const r = await p;
    assert.equal(r.error.code, 'INVOCATION_CANCELLED');
    assert.match(r.error.message, /排队中.*未执行/);
  }
  assert.deepEqual(daemon.tasks().map((x) => [x.id, x.state]), [[inv1.id, 'running']], '执行中的调用不受清空排队影响');

  ws.send(JSON.stringify({ type: 'result', id: inv1.id, result: 'still running' }));
  assert.deepEqual(await p1, { ok: true, result: 'still running' });
});

test('stop 期满：对未完成在途调用发 cancel(shutdown) 硬终止，结果仍按 EXECUTOR_OFFLINE「结果未知」', async (t) => {
  const daemon = await createDaemon({ port: 0, stateDir: null, stopGraceMs: 120 });
  t.after(() => daemon.close());
  const { ws } = await pairedExecutor(daemon);
  const runP = daemon.runCapability('get-item', { id: 'a' });
  const invoke = await nextMsg(ws);
  daemon.requestStop();
  assert.equal((await nextMsg(ws)).type, 'shutting_down');
  const cancelMsg = await nextMsg(ws);
  assert.equal(cancelMsg.type, 'cancel');
  assert.equal(cancelMsg.id, invoke.id);
  assert.equal(cancelMsg.reason, 'shutdown');
  const r = await runP;
  assert.equal(r.error.code, 'EXECUTOR_OFFLINE');
  assert.match(r.error.message, /结果未知/);
});

test('未认证连接不能查询任务或取消调用', async (t) => {
  const daemon = await startDaemon(t);
  const ws = await openWs(daemon.port);
  ws.send(JSON.stringify({ type: 'query_tasks', requestId: 'r1' }));
  const a = await nextMsg(ws);
  assert.equal(a.type, 'error');
  assert.equal(a.code, 'UNAUTHORIZED');
  ws.send(JSON.stringify({ type: 'cancel_invocations', requestId: 'r2', ids: ['x'] }));
  assert.equal((await nextMsg(ws)).code, 'UNAUTHORIZED');
  ws.send(JSON.stringify({ type: 'cancel_queued', requestId: 'r3' }));
  assert.equal((await nextMsg(ws)).code, 'UNAUTHORIZED');
  ws.close();
});

test('执行器连接上的任务查询与取消消息：query_tasks / cancel_invocations / cancel_queued', async (t) => {
  const daemon = await startDaemon(t);
  const { ws } = await pairedExecutor(daemon, { concurrency: 1 });
  const p1 = daemon.runCapability('get-item', { id: 'a' });
  const inv1 = await nextMsg(ws);
  const p2 = daemon.runCapability('get-item', { id: 'b' });
  await new Promise((r) => setTimeout(r, 50));

  ws.send(JSON.stringify({ type: 'query_tasks', requestId: 'q1' }));
  const q = await nextMsg(ws);
  assert.equal(q.type, 'tasks');
  assert.equal(q.requestId, 'q1');
  assert.equal(q.tasks.length, 2);

  ws.send(JSON.stringify({ type: 'cancel_queued', requestId: 'q2' }));
  const cq = await nextMsg(ws);
  assert.equal(cq.type, 'cancel_result');
  assert.equal(cq.requestId, 'q2');
  assert.equal(cq.result.cancelled, 1);
  assert.equal((await p2).error.code, 'INVOCATION_CANCELLED');

  ws.send(JSON.stringify({ type: 'cancel_invocations', requestId: 'q3', ids: [inv1.id] }));
  const cancelMsg = await nextMsg(ws);
  assert.equal(cancelMsg.type, 'cancel');
  assert.equal(cancelMsg.reason, 'cancelled');
  ws.send(JSON.stringify({ type: 'invoke_error', id: inv1.id, code: 'INVOCATION_CANCELLED', message: '已取消' }));
  const cr = await nextMsg(ws);
  assert.equal(cr.type, 'cancel_result');
  assert.equal(cr.requestId, 'q3');
  assert.deepEqual(cr.result, [{ id: inv1.id, cancelled: true }]);
  await p1;
});
