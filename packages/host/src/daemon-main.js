// 守护进程入口：由 CLI detached 拉起。单实例靠端口占用天然保证。
import fs from 'node:fs';
import path from 'node:path';
import { createDaemon, defaultStateDir } from './daemon.js';
import { DEFAULT_PORT, SHUTDOWN_GRACE_MS } from './protocol.js';

const stateDir = process.env.AGENTSCRIPT_STATE_DIR || defaultStateDir();
const port = Number(process.env.AGENTSCRIPT_PORT || DEFAULT_PORT);

fs.mkdirSync(stateDir, { recursive: true });
const logFile = path.join(stateDir, 'daemon.log');
const log = (line) => fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);

try {
  // 主动停止（IPC /ipc/stop 或信号）走同一条优雅路径：拒绝新调用 → 等在途 → 通知执行器 → 关端口。
  // 停止走完才退出进程；超时兜底，避免优雅期被卡住的连接拖住。
  const daemon = await createDaemon({
    port, stateDir,
    onStop: () => { log('daemon stopping'); process.exit(0); },
  });
  fs.writeFileSync(path.join(stateDir, 'daemon.pid'), String(process.pid));
  log(`daemon started on 127.0.0.1:${daemon.port}`);
  // 没记录的崩溃最难查：守护进程死了而日志一片干净，只能靠猜。任何未捕获错误都留痕。
  process.on('uncaughtException', (e) => {
    log(`uncaught exception: ${e?.stack ?? e}`);
    process.exit(1);
  });
  process.on('unhandledRejection', (e) => {
    log(`unhandled rejection: ${e?.stack ?? e}`);
  });
  const stop = () => {
    daemon.requestStop();
    setTimeout(() => { log('daemon forced exit'); process.exit(0); }, SHUTDOWN_GRACE_MS + 2000);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} catch (e) {
  log(`daemon failed to start: ${e.message}`);
  process.exit(1);
}