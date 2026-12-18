// 生成 GitHub Release 资产里的 latest.json 与 SHA256SUMS（ADR-0026）。
//
// 输入目录里应有：
//   - agentscript-windows-x64-setup.exe（Inno Setup 产物）
//   - THIRD_PARTY_NOTICES.md（可选，随发布资产分发）
// 生成：
//   - latest.json：schemaVersion / version / tag / assets["windows-x64"]
//   - SHA256SUMS：目录内除自身外所有文件的 "<sha256>  <filename>" 列表
//
// 用法：node scripts/release-assets.mjs --dir dist/release --version 0.7.0 --tag v0.7.0
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const INSTALLER_NAME = 'agentscript-windows-x64-setup.exe';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`不认识的参数：${arg}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`参数 ${arg} 缺少值`);
    out[arg.slice(2)] = value;
    i += 1;
  }
  return out;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const args = parseArgs(process.argv.slice(2));
const version = args.version;
const tag = args.tag ?? (version ? `v${version}` : undefined);
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  throw new Error(`--version 必须是三段式 X.Y.Z，实际：${version ?? '(缺失)'}`);
}
if (tag !== `v${version}`) {
  throw new Error(`--tag 必须等于 v${version}，实际：${tag ?? '(缺失)'}`);
}

const dir = path.isAbsolute(args.dir ?? '') ? args.dir : path.join(root, args.dir ?? 'dist/release');
const installer = path.join(dir, INSTALLER_NAME);
if (!fs.existsSync(installer)) {
  throw new Error(`找不到安装器：${installer}（先运行 Inno Setup 编译 installer/agentscript.iss）`);
}

const installerHash = sha256File(installer);
const latest = {
  schemaVersion: 1,
  version,
  tag,
  assets: {
    'windows-x64': {
      installer: INSTALLER_NAME,
      sha256: installerHash,
    },
  },
};
fs.writeFileSync(path.join(dir, 'latest.json'), `${JSON.stringify(latest, null, 2)}\n`);

const files = fs
  .readdirSync(dir)
  .filter((name) => name !== 'SHA256SUMS' && fs.statSync(path.join(dir, name)).isFile())
  .sort((a, b) => a.localeCompare(b, 'en'));
const sums = files.map((name) => `${sha256File(path.join(dir, name))}  ${name}`);
fs.writeFileSync(path.join(dir, 'SHA256SUMS'), `${sums.join('\n')}\n`);

console.log(`已生成 ${path.join(dir, 'latest.json')} 与 SHA256SUMS（${files.length} 个文件）`);
