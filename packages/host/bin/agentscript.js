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
  if (await daemonAlive()) return true;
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
    if (await daemonAlive()) return true;
  }
  return false;
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) args[key] = argv[++i];
      else args[key] = true;
    } else args._.push(a);
  }
  return args;
}

const HELP = `agentscript — Agent 受控页面执行工具
用法:
  agentscript list                          列出所有已连接执行器的能力
  agentscript run <name> --params '<json>' [--browser <name>]
  agentscript pair                          生成配对链接（在浏览器打开并确认）
  agentscript status                        查看执行器连接与队列状态
  agentscript unpair <name>                 撤销配对
输出: stdout 单 JSON。退出码: 0 成功 / 1 能力错误 / 2 系统错误。
注意: EXECUTOR_OFFLINE（执行中掉线）语义为"结果未知"，写操作请勿盲目重试。`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd || args.help) {
    process.stdout.write(HELP + '\n');
    return cmd ? 0 : 2;
  }

  if (!(await ensureDaemon())) return fail('宿主守护进程启动失败（端口被占用？查看 ' + STATE_DIR + '）');

  let r;
  switch (cmd) {
    case 'list': r = await ipc('GET', '/ipc/list'); break;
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