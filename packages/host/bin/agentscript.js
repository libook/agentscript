#!/usr/bin/env node
// agentscript CLI：任何命令自动拉起宿主守护进程（单实例），经本地 IPC 调用。
// 输出契约：stdout 单 JSON；退出码 0 成功 / 1 能力错误 / 2 系统错误。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT } from '../src/protocol.js';
import { defaultStateDir } from '../src/daemon.js';
import { ensureIpcToken } from '../src/ipc.js';
import { parseScript, ScriptParseError } from '@agentscript/core';

const STATE_DIR = process.env.AGENTSCRIPT_STATE_DIR || defaultStateDir();
const PORT = Number(process.env.AGENTSCRIPT_PORT || DEFAULT_PORT);

// 输出后不调用 process.exit()：Windows 上在 stdout 尚未刷出、句柄仍在关闭时
// 强制退出会触发 libuv 断言（async.c: !(handle->flags & UV_HANDLE_CLOSING)）。
// 改为返回退出码、由事件循环自然收尾——这要求没有残留句柄，见 ipc() 的 agent:false。
function emit(obj, exitCode) {
  process.stdout.write(JSON.stringify(obj) + '\n');
  return exitCode;
}
const fail = (message, code = 2) => emit({ ok: false, error: { code: 'SYSTEM', message } }, code);

function ipc(method, pathname, body) {
  const token = ensureIpcToken(STATE_DIR);
  const payload = body ? JSON.stringify(body) : null;
  const headers = { 'Content-Type': 'application/json', 'x-agentscript-ipc': token };
  if (payload) headers['Content-Length'] = Buffer.byteLength(payload);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        method,
        path: pathname,
        headers,
        agent: false, // 每次新建连接并随即关闭，不留 keep-alive 句柄
        timeout: 120_000,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try { resolve(JSON.parse(data)); }
          catch (e) { reject(new Error(`IPC 返回非 JSON：${e.message}`)); }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('IPC 超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function daemonAlive() {
  try {
    const r = await ipc('GET', '/ipc/status');
    return r.ok === true;
  } catch { return false; }
}

async function ensureDaemon() {
  if (await daemonAlive()) return { alive: true, spawned: false };
  fs.mkdirSync(STATE_DIR, { recursive: true });
  ensureIpcToken(STATE_DIR); // 先写令牌，守护进程启动时读同一份
  const daemonEntry = fileURLToPath(new URL('../src/daemon-main.js', import.meta.url));
  const child = spawn(process.execPath, [daemonEntry], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, AGENTSCRIPT_STATE_DIR: STATE_DIR, AGENTSCRIPT_PORT: String(PORT) },
  });
  child.unref();
  // 等宿主就绪（最多 5s）
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (await daemonAlive()) return { alive: true, spawned: true };
  }
  return { alive: false, spawned: true };
}

// 冷启动补偿（ADR-0008）：宿主刚被本次命令拉起时，执行器可能还在退避窗口里。
// 不等这一下，"stop 之后的第一次 run" 会撞上假离线，而它看起来和真离线一模一样。
async function waitForExecutor(browser, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await ipc('GET', '/ipc/status');
      const list = r?.result ?? [];
      if (list.length === 0) return; // 一个都没配对过，等也不会有人来
      // 名字压根不存在（配对过但没有/从未配对）时不必等：那是 EXECUTOR_NOT_FOUND 的活
      if (browser && !list.some((e) => e.name === browser || e.browser === browser)) return;
      // 目标执行器明确版本不兼容：等也不会好，直接交给 run 报 EXECUTOR_INCOMPATIBLE
      if (browser && list.some((e) => (e.name === browser || e.browser === browser) && e.compatible === false)) return;
      if (!browser && list.every((e) => e.compatible === false)) return;
      const online = browser
        ? list.some((e) => e.online && (e.name === browser || e.browser === browser))
        : list.some((e) => e.online);
      if (online) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
}

// 取值型参数吃掉了下一个词之后，`list --full foo` 会变成 full="foo"、搜索词丢了。
// 所以布尔开关单独列出：它们不消费后面的位置参数。
const BOOLEAN_FLAGS = new Set(['full', 'help', 'queued']);

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (!BOOLEAN_FLAGS.has(key) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) args[key] = argv[++i];
      else args[key] = true;
    } else args._.push(a);
  }
  return args;
}

const HELP = `agentscript — Agent 受控页面执行工具
用法:
  agentscript list [关键词...] [--full]      能力清单：默认只给 id 与 description，够判断该不该调
  agentscript describe <name...>             一次取一个或多个能力的完整契约（怎么调）
  agentscript run <name> --params '<json>' [--browser <name>]
  agentscript validate <file>               本地校验 .agent.js（不连宿主、不安装），通过时输出标识与契约
  agentscript pair                          生成配对链接（在浏览器打开并确认）
  agentscript status                        查看执行器连接与队列状态（不自动启动宿主）
  agentscript tasks [--browser <name>]      列出排队中与执行中的调用（不自动启动宿主）
  agentscript cancel <id...>                取消指定调用（排队中直接取消；执行中硬终止并等确认）
  agentscript cancel --queued [--browser <name>]  清空尚未派发的排队调用（不碰执行中）
  agentscript stop                          结束宿主守护进程（下次实际调用会自动启动）
  agentscript unpair <name>                 撤销配对
输出: stdout 单 JSON。退出码: 0 成功 / 1 能力错误 / 2 系统错误。
     describe 与 run 的寻址规则相同：完整标识唯一，短名只在全库唯一时可用。
     describe 与 cancel 逐项返回：某项失败不影响其他项，整体仍是"命令成功"（退出码 0）。
注意: EXECUTOR_OFFLINE（执行中掉线）语义为"结果未知"，写操作请勿盲目重试。
     EXECUTOR_INCOMPATIBLE 表示扩展与宿主主/次版本不一致：请更新扩展或 CLI，勿重试。
     INVOCATION_CANCELLED：排队中取消＝未执行可重试；执行中取消＝页面已强制关闭、副作用可能已发生。
     PERMISSION_DENIED：脚本请求超出同源边界或 @methods 方法白名单（请求未发出），需改脚本后重新批准。`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd || args.help) {
    process.stdout.write(HELP + '\n');
    // 明确要了帮助就不算失败；什么都没给才是用法错误（退出码 2）
    return cmd || args.help ? 0 : 2;
  }

  // 观察不该有副作用（ADR-0008）：status 若也自动拉起，用户想确认"停了没有"的那一下
  // 就把宿主叫回来了，stop 看起来像没生效。
  if (cmd === 'status') {
    if (!(await daemonAlive()))
      return emit({
        ok: false,
        error: { code: 'HOST_NOT_RUNNING', message: '宿主未运行。下一次实际调用（list/run/pair/unpair）会自动启动' },
      }, 1);
    const r = await ipc('GET', '/ipc/status');
    return emit(r, r.ok ? 0 : 1);
  }

  if (cmd === 'stop') {
    if (!(await daemonAlive())) return emit({ ok: true, result: { stopped: false, note: '宿主未运行' } }, 0);
    const r = await ipc('POST', '/ipc/stop');
    return emit(r, r.ok ? 0 : 1);
  }

  // 任务列表与取消同样不自动拉起宿主：没在跑的宿主没有任务可看/可取消，
  // 把它叫起来再回答"没有任务"既多余又掩盖了"宿主没运行"这个事实。
  if (cmd === 'tasks') {
    if (!(await daemonAlive()))
      return emit({
        ok: false,
        error: { code: 'HOST_NOT_RUNNING', message: '宿主未运行，没有可查看的任务。下一次实际调用（list/run/pair/unpair）会自动启动' },
      }, 1);
    const qs = new URLSearchParams();
    if (typeof args.browser === 'string') qs.set('browser', args.browser);
    const q = qs.toString();
    const r = await ipc('GET', `/ipc/tasks${q ? `?${q}` : ''}`);
    return emit(r, r.ok ? 0 : 1);
  }

  if (cmd === 'cancel') {
    const queued = args.queued === true;
    const ids = args._.slice(1);
    if (!queued && ids.length === 0)
      return fail('用法: agentscript cancel <id...> 或 agentscript cancel --queued [--browser <name>]');
    if (!(await daemonAlive()))
      return emit({
        ok: false,
        error: { code: 'HOST_NOT_RUNNING', message: '宿主未运行，没有可取消的调用。下一次实际调用（list/run/pair/unpair）会自动启动' },
      }, 1);
    const body = queued
      ? { queued: true, browser: typeof args.browser === 'string' ? args.browser : undefined }
      : { ids };
    const r = await ipc('POST', '/ipc/cancel', body);
    return emit(r, r.ok ? 0 : 1);
  }

  // 本地校验：不拉起宿主、不碰状态目录。写脚本的一方要在交给用户安装前拿到
  // 与安装同源的解析结论（同一个 parseScript），否则只能装一次才知道哪行写错。
  if (cmd === 'validate') {
    const file = args._[1];
    if (!file) return fail('用法: agentscript validate <file>');
    let source;
    try { source = fs.readFileSync(file, 'utf8'); }
    catch (e) { return fail(`读取文件失败：${e.message}`); }
    try {
      const { body, ...cap } = parseScript(source);
      return emit({ ok: true, result: { file, ...cap } }, 0);
    } catch (e) {
      if (e instanceof ScriptParseError) {
        const error = { code: e.code, message: e.message };
        if (e.line != null) error.line = e.line;
        return emit({ ok: false, error }, 1);
      }
      return fail(String(e?.message ?? e));
    }
  }

  const { alive, spawned } = await ensureDaemon();
  if (!alive) return fail('宿主守护进程启动失败（端口被占用？查看 ' + STATE_DIR + '）');
  if (spawned && cmd === 'run') await waitForExecutor(args.browser);

  let r;
  switch (cmd) {
    case 'list': {
      const qs = new URLSearchParams();
      for (const kw of args._.slice(1)) qs.append('q', kw);
      if (args.full === true) qs.set('full', 'true');
      const q = qs.toString();
      r = await ipc('GET', `/ipc/list${q ? `?${q}` : ''}`);
      break;
    }
    case 'describe': {
      const ids = args._.slice(1);
      if (ids.length === 0) return fail("用法: agentscript describe <name...>");
      r = await ipc('POST', '/ipc/describe', { ids });
      break;
    }
    case 'status': r = await ipc('GET', '/ipc/status'); break;
    case 'pair': r = await ipc('POST', '/ipc/pair'); break;
    case 'unpair':
      if (!args._[1]) return fail('用法: agentscript unpair <name>');
      r = await ipc('POST', '/ipc/unpair', { name: args._[1] });
      break;
    case 'run': {
      if (!args._[1]) return fail("用法: agentscript run <name> --params '<json>'");
      let params = {};
      if (args.params) {
        try { params = JSON.parse(args.params); }
        catch { return emit({ ok: false, error: { code: 'INVALID_PARAMS', message: '--params 不是合法 JSON' } }, 1); }
      }
      r = await ipc('POST', '/ipc/run', { name: args._[1], params, browser: args.browser });
      break;
    }
    default: return fail(`未知命令 ${cmd}，运行 agentscript --help`);
  }
  return emit(r, r.ok ? 0 : (r.error?.code === 'SYSTEM' ? 2 : 1));
}

main().then(
  (code) => { process.exitCode = code ?? 0; },
  (e) => { process.exitCode = fail(String(e?.message ?? e)); },
);