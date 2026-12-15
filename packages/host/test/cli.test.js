import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { once } from 'node:events';
import { HOST_VERSION } from '../src/protocol.js';

const exec = promisify(execFile);
const CLI = fileURLToPath(new URL('../bin/agentscript.js', import.meta.url));
const CAP = {
  name: 'get-item', description: '读取一个条目的标题与价格', version: '1.0.0',
  matches: ['https://example.com/items/*'],
  entry: 'https://example.com/items/{{id}}', timeoutSeconds: 30, visible: false,
  contract: { params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, returns: null },
};

async function cli(args, env) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, timeout: 30000 });
    return { json: JSON.parse(stdout), code: 0, stderr };
  } catch (e) {
    return { json: JSON.parse(e.stdout ?? '{}'), code: e.code, stderr: e.stderr ?? '' };
  }
}

test('validate：本地校验脚本，失败给出与安装同源的解析错误，不拉起宿主', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentscript-validate-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentscript-scripts-'));
  const env = { AGENTSCRIPT_STATE_DIR: stateDir, AGENTSCRIPT_PORT: String(20000 + Math.floor(Math.random() * 20000)) };
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 合法脚本：退出 0，输出标识与契约（不回显脚本体）
  const good = fileURLToPath(new URL('../../../examples/get-item.agent.js', import.meta.url));
  const ok = await cli(['validate', good], env);
  assert.equal(ok.code, 0);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.result.id, 'agentscript-examples/get-item');
  assert.deepEqual(ok.json.result.matches, ['http://127.0.0.1/*']);
  assert.equal(ok.json.result.contract.params.required[0], 'id');
  assert.equal('body' in ok.json.result, false);

  // 不合法的 @match：退出 1，错误码与行号来自 core 的解析器
  const badFile = path.join(dir, 'bad.agent.js');
  fs.writeFileSync(badFile, [
    '// ==AgentScript==',
    '// @name bad',
    '// @match http://127.0.0.1:8787/*',
    '// @entry http://127.0.0.1:8787/x',
    '// ==/AgentScript==',
    '/* @schema {"params":{"type":"object"}} */',
    'async () => ({})',
  ].join('\n'));
  const bad = await cli(['validate', badFile], env);
  assert.equal(bad.code, 1);
  assert.equal(bad.json.ok, false);
  assert.equal(bad.json.error.code, 'PARSE_MATCH_PORT');
  assert.equal(bad.json.error.line, 3);

  // 文件读不到：系统错误（退出 2）；缺参数也是
  const missing = await cli(['validate', path.join(dir, 'nope.agent.js')], env);
  assert.equal(missing.code, 2);
  assert.equal(missing.json.error.code, 'SYSTEM');
  const noArg = await cli(['validate'], env);
  assert.equal(noArg.code, 2);

  // 校验只是读文件：不该留下宿主进程或状态目录
  assert.equal(fs.existsSync(path.join(stateDir, 'daemon.pid')), false);
  assert.equal(ok.stderr, '');
});

test('CLI 全链路：自动拉起宿主 → pair → 执行器接入 → list → run', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentscript-test-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = { AGENTSCRIPT_STATE_DIR: stateDir, AGENTSCRIPT_PORT: String(port) };
  t.after(async () => {
    // 停掉守护进程
    try {
      const pid = Number(fs.readFileSync(path.join(stateDir, 'daemon.pid'), 'utf8'));
      process.kill(pid);
    } catch {}
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  // status 不拉起宿主（观察不该有副作用）：这里是 HOST_NOT_RUNNING，而不是悄悄起一个
  const cold = await cli(['status'], env);
  assert.equal(cold.code, 1);
  assert.equal(cold.json.error.code, 'HOST_NOT_RUNNING');
  assert.equal(fs.existsSync(path.join(stateDir, 'daemon.pid')), false, 'status 不得拉起宿主');

  // list 拉起宿主（stderr 必须干净：process.exit 与 keep-alive 句柄
  // 在 Windows 上会在退出时打 libuv 断言，这里把它钉住）
  const st = await cli(['list'], env);
  assert.equal(st.code, 0);
  assert.deepEqual(st.json.result, []);
  assert.equal(st.stderr, '', 'CLI 不应向 stderr 输出任何内容');

  // pair 生成链接
  const pair = await cli(['pair'], env);
  assert.equal(pair.code, 0);
  const url = new URL(pair.json.result.url);
  const token = new URLSearchParams(url.hash.slice(1)).get('token');
  assert.ok(token);

  // 模拟用户页面确认 + 扩展认领 + hello
  const page = new WebSocket(`ws://127.0.0.1:${port}/executor`, { origin: `http://127.0.0.1:${port}` });
  await once(page, 'open');
  page.send(JSON.stringify({ type: 'pair', token }));
  await once(page, 'message');
  const ws = new WebSocket(`ws://127.0.0.1:${port}/executor`, { origin: 'chrome-extension://testext' });
  await once(ws, 'open');
  const msgs = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type === 'query_capabilities') {
      ws.send(JSON.stringify({ type: 'capabilities', requestId: m.requestId, capabilities: [CAP] }));
      return;
    }
    const w = waiters.shift(); if (w) w(m); else msgs.push(m);
  });
  const next = () => msgs.length ? Promise.resolve(msgs.shift()) : new Promise((r) => waiters.push(r));
  ws.send(JSON.stringify({ type: 'pair', token, browser: 'chrome', name: 'chrome' }));
  const paired = await next();
  assert.equal(paired.type, 'paired');
  assert.equal(paired.hostVersion, HOST_VERSION);
  ws.send(JSON.stringify({ type: 'hello', credential: paired.credential, version: HOST_VERSION, capabilities: [CAP], concurrency: 4 }));
  await next();
  page.close();

  // status 列出扩展版本与兼容状态（ADR-0019）
  const status = await cli(['status'], env);
  assert.equal(status.code, 0);
  assert.equal(status.json.result.length, 1);
  assert.equal(status.json.result[0].extensionVersion, HOST_VERSION);
  assert.equal(status.json.result[0].compatible, true);
  assert.equal(status.json.result[0].incompatibleReason, null);

  // list：默认只给判断所需的最小信息（ADR-0014）
  const list = await cli(['list'], env);
  assert.equal(list.code, 0);
  assert.deepEqual(list.json.result, [{ id: '/get-item', description: '读取一个条目的标题与价格' }]);

  // 搜索：多词 AND，命中 id 或描述；不命中的空数组不是错误
  assert.equal((await cli(['list', '条目的标题'], env)).json.result.length, 1);
  assert.deepEqual((await cli(['list', 'get-item', '价格'], env)).json.result.length, 1);
  assert.deepEqual((await cli(['list', 'get-item', '无关词'], env)).json.result, []);

  // --full：字段与 describe 的成功项一致，且不含站点匹配（那是执行器与审批者的字段）
  const full = (await cli(['list', '--full'], env)).json.result[0];
  assert.deepEqual(
    Object.keys(full).sort(),
    ['contract', 'description', 'entry', 'id', 'timeoutSeconds', 'version', 'visible'],
  );
  assert.equal(full.id, '/get-item');

  // describe：逐项返回，打错的那个不影响另一个，整体仍算命令成功（退出码 0）
  const desc = await cli(['describe', '/get-item', 'nope'], env);
  assert.equal(desc.code, 0);
  assert.equal(desc.json.ok, true);
  // 成功项 = 能力字段（与 --full 一致）+ 逐项状态 ok。ok 是"这一项拿到了没有"，
  // 不属于能力字段，所以 --full 的行里没有它。
  assert.deepEqual(desc.json.result[0], { ok: true, ...full });
  assert.equal(desc.json.result[1].ok, false);
  assert.equal(desc.json.result[1].error.code, 'CAPABILITY_NOT_FOUND');

  // run（异步回结果）
  const runP = cli(['run', 'get-item', '--params', '{"id":"a1"}'], env);
  const invoke = await next();
  assert.equal(invoke.type, 'invoke');
  ws.send(JSON.stringify({ type: 'result', id: invoke.id, result: { title: 'T' } }));
  const run = await runP;
  assert.equal(run.code, 0);
  assert.deepEqual(run.json, { ok: true, result: { title: 'T' } });

  // 参数非法 JSON → INVALID_PARAMS 退出码 1
  const bad = await cli(['run', 'get-item', '--params', '{oops'], env);
  assert.equal(bad.code, 1);
  assert.equal(bad.json.error.code, 'INVALID_PARAMS');

  // 能力不存在 → 退出码 1
  const missing = await cli(['run', 'nope'], env);
  assert.equal(missing.code, 1);
  assert.equal(missing.json.error.code, 'CAPABILITY_NOT_FOUND');

  // 未知命令 → 退出码 2
  const unknown = await cli(['nope'], env);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.json.error.code, 'SYSTEM');

  // 版本不兼容（ADR-0019）：第二个执行器以不兼容版本握手 → 被记录但不进在线队列
  const pair2 = await cli(['pair'], env);
  const token2 = new URLSearchParams(new URL(pair2.json.result.url).hash.slice(1)).get('token');
  const page2 = new WebSocket(`ws://127.0.0.1:${port}/executor`, { origin: `http://127.0.0.1:${port}` });
  await once(page2, 'open');
  page2.send(JSON.stringify({ type: 'pair', token: token2 }));
  await once(page2, 'message');
  const ws2 = new WebSocket(`ws://127.0.0.1:${port}/executor`, { origin: 'chrome-extension://testext' });
  await once(ws2, 'open');
  const msgs2 = [];
  const waiters2 = [];
  ws2.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type === 'query_capabilities') {
      ws2.send(JSON.stringify({ type: 'capabilities', requestId: m.requestId, capabilities: [CAP] }));
      return;
    }
    const w = waiters2.shift(); if (w) w(m); else msgs2.push(m);
  });
  const next2 = () => msgs2.length ? Promise.resolve(msgs2.shift()) : new Promise((r) => waiters2.push(r));
  ws2.send(JSON.stringify({ type: 'pair', token: token2, browser: 'firefox', name: 'firefox' }));
  const paired2 = await next2();
  assert.equal(paired2.type, 'paired');
  const v = HOST_VERSION.split('.').map(Number);
  const badVersion = `${v[0]}.${v[1] + 1}.0`;
  ws2.send(JSON.stringify({ type: 'hello', credential: paired2.credential, version: badVersion, capabilities: [CAP], concurrency: 4 }));
  const incompatible = await next2();
  assert.equal(incompatible.type, 'incompatible');
  assert.equal(incompatible.hostVersion, HOST_VERSION);
  assert.equal(incompatible.extensionVersion, badVersion);
  page2.close();
  ws2.close();

  // status 如实列出不兼容执行器与原因
  const st2 = await cli(['status'], env);
  assert.equal(st2.code, 0);
  const firefox = st2.json.result.find((e) => e.name === 'firefox');
  assert.equal(firefox.online, false);
  assert.equal(firefox.compatible, false);
  assert.equal(firefox.extensionVersion, badVersion);
  assert.match(firefox.incompatibleReason, /主版本和次版本一致/);

  // 仍有兼容的 chrome：list 照常成功
  const listStill = await cli(['list'], env);
  assert.equal(listStill.code, 0);
  assert.equal(listStill.json.result.length, 1);

  // 明确点名不兼容执行器：退出码 1 + EXECUTOR_INCOMPATIBLE
  const targeted = await cli(['run', 'get-item', '--params', '{"id":"x"}', '--browser', 'firefox'], env);
  assert.equal(targeted.code, 1);
  assert.equal(targeted.json.ok, false);
  assert.equal(targeted.json.error.code, 'EXECUTOR_INCOMPATIBLE');
  assert.match(targeted.json.error.message, /主版本和次版本一致/);

  // unpair：名字打错是能力错误（退出码 1），不是系统故障
  const unMissing = await cli(['unpair', 'nosuch'], env);
  assert.equal(unMissing.code, 1);
  assert.equal(unMissing.json.error.code, 'EXECUTOR_NOT_FOUND');
  assert.match(unMissing.json.error.message, /chrome/);

  // unpair
  const un = await cli(['unpair', 'chrome'], env);
  assert.equal(un.code, 0);
  assert.equal(un.stderr, '');
  ws.close();

  // stop：优雅退出，且此后 status 不会把它叫回来（观察无副作用）
  const stop = await cli(['stop'], env);
  assert.equal(stop.code, 0);
  assert.equal(stop.json.result.stopped, true);
  let after = null;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    after = await cli(['status'], env);
    if (after.code === 1) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(after.json.error.code, 'HOST_NOT_RUNNING', 'stop 之后 status 必须是 HOST_NOT_RUNNING');
  assert.equal(after.stderr, '');

  // 幂等：已经停了再 stop 一次，退出码 0
  const stopAgain = await cli(['stop'], env);
  assert.equal(stopAgain.code, 0);
  assert.equal(stopAgain.json.result.stopped, false);

  // 下一次实际调用照常拉起（stop 是退出，不是关机）
  const relist = await cli(['list'], env);
  assert.equal(relist.code, 0);
  assert.deepEqual(relist.json.result, []);
});