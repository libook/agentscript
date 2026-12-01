// 守护进程入口：由 CLI detached 拉起。单实例靠端口占用天然保证。
import fs from 'node:fs';
import path from 'node:path';
import { createDaemon, defaultStateDir } from './daemon.js';
import { DEFAULT_PORT } from './protocol.js';

const stateDir = process.env.AGENTSCRIPT_STATE_DIR || defaultStateDir();
const port = Number(process.env.AGENTSCRIPT_PORT || DEFAULT_PORT);

fs.mkdirSync(stateDir, { recursive: true });
const logFile = path.join(stateDir, 'daemon.log');
const log = (line) => fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);

try {
  const daemon = await createDaemon({ port, stateDir });
  fs.writeFileSync(path.join(stateDir, 'daemon.pid'), String(process.pid));
  log(`daemon started on 127.0.0.1:${daemon.port}`);
  const shutdown = async () => { log('daemon stopping'); await daemon.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (e) {
  log(`daemon failed to start: ${e.message}`);
  process.exit(1);
}