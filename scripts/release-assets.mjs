// 生成 GitHub Release 资产里的 latest.json（schemaVersion 2）与 SHA256SUMS（ADR-0027）。
//
// 输入目录里应包含（发版流水线负责产出）：
//   - agentscript-windows-x64-setup.exe
//   - agentscript-macos-arm64.tar.gz
//   - agentscript-linux-{x64,arm64}-{gnu,musl}.tar.gz
//   - agentscript_<version>_amd64.deb、agentscript_<version>_arm64.deb
//   - agentscript-skill.tar.gz、install.sh
//   - agentscript-extension-chrome-X.Y.Z.zip、agentscript-extension-firefox-X.Y.Z.xpi（可选）
//   - THIRD_PARTY_NOTICES.md（可选，随发布资产分发）
// 生成：
//   - latest.json：schemaVersion / version / tag / artifacts{<platform>: {file, sha256}}
//   - SHA256SUMS：目录内除自身外所有文件的 "<sha256>  <filename>" 列表
//
// 用法：node scripts/release-assets.mjs --dir dist/release --version 0.7.4 --tag v0.7.4
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function expectedArtifacts(version) {
  return {
    'windows-x64': 'agentscript-windows-x64-setup.exe',
    'macos-arm64': 'agentscript-macos-arm64.tar.gz',
    'linux-x64-gnu': 'agentscript-linux-x64-gnu.tar.gz',
    'linux-x64-musl': 'agentscript-linux-x64-musl.tar.gz',
    'linux-arm64-gnu': 'agentscript-linux-arm64-gnu.tar.gz',
    'linux-arm64-musl': 'agentscript-linux-arm64-musl.tar.gz',
    'linux-x64-deb': `agentscript_${version}_amd64.deb`,
    'linux-arm64-deb': `agentscript_${version}_arm64.deb`,
  };
}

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

export function generateReleaseAssets(dir, version, tag) {
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`--version 必须是三段式 X.Y.Z，实际：${version ?? '(缺失)'}`);
  }
  if (tag !== `v${version}`) {
    throw new Error(`--tag 必须等于 v${version}，实际：${tag ?? '(缺失)'}`);
  }
  const artifactsSpec = expectedArtifacts(version);
  const artifacts = {};
  for (const [key, filename] of Object.entries(artifactsSpec)) {
    const file = path.join(dir, filename);
    if (!fs.existsSync(file)) {
      throw new Error(`找不到 ${key} 资产：${file}`);
    }
    artifacts[key] = { file: filename, sha256: sha256File(file) };
  }
  for (const extra of ['agentscript-skill.tar.gz', 'install.sh']) {
    if (!fs.existsSync(path.join(dir, extra))) {
      throw new Error(`找不到发版资产：${path.join(dir, extra)}`);
    }
  }

  const latest = { schemaVersion: 2, version, tag, artifacts };
  fs.writeFileSync(path.join(dir, 'latest.json'), `${JSON.stringify(latest, null, 2)}\n`);

  const files = fs
    .readdirSync(dir)
    .filter((name) => name !== 'SHA256SUMS' && fs.statSync(path.join(dir, name)).isFile())
    .sort((a, b) => a.localeCompare(b, 'en'));
  const sums = files.map((name) => `${sha256File(path.join(dir, name))}  ${name}`);
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), `${sums.join('\n')}\n`);
  return latest;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const version = args.version;
  const tag = args.tag ?? (version ? `v${version}` : undefined);
  const dir = path.isAbsolute(args.dir ?? '') ? args.dir : path.join(root, args.dir ?? 'dist/release');
  const latest = generateReleaseAssets(dir, version, tag);
  const files = fs
    .readdirSync(dir)
    .filter((name) => name !== 'SHA256SUMS' && fs.statSync(path.join(dir, name)).isFile());
  console.log(
    `已生成 ${path.join(dir, 'latest.json')}（${Object.keys(latest.artifacts).length} 个平台产物）与 SHA256SUMS（${files.length} 个文件）`
  );
}
