// 生成 GitHub Release 附带的扩展预构建产物（ADR-0026）：
//   - agentscript-extension-chrome-X.Y.Z.zip：解压后作为 Chrome/Edge「加载已解压的扩展程序」目录
//   - agentscript-extension-firefox-X.Y.Z.xpi：未签名 XPI，正式版 Firefox 仅能通过 about:debugging 临时加载
//
// 产物是内容位于压缩包根部的 ZIP（XPI 即 ZIP），用 Node 自带 zlib 生成确定性归档
// （文件按名称排序、固定 1980-01-01 时间戳、固定权限位），不依赖外部 zip 工具。
// 用法：node scripts/extension-assets.mjs --dir dist/release --version 0.7.1
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const TARGETS = [
  { target: 'chrome', ext: 'zip' },
  { target: 'firefox', ext: 'xpi' },
];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function collectFiles(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(abs, base, out);
    } else if (entry.isFile()) {
      out.push({ abs, name: path.relative(base, abs).split(path.sep).join('/') });
    }
  }
  return out;
}

// 把目录打包为确定性 ZIP Buffer：条目位于根目录、无目录项、UTF-8 文件名。
export function zipDirectory(dir) {
  const entries = collectFiles(dir).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (entries.length === 0) throw new Error(`目录为空，无法打包：${dir}`);

  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const data = fs.readFileSync(entry.abs);
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const payload = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // 文件名 UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // 固定时间 00:00:00
    local.writeUInt16LE(0x0021, 12); // 固定日期 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBytes, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);

    offset += local.length + nameBytes.length + payload.length;
  }

  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central directory disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...locals, ...centrals, eocd]);
}

export function buildExtensionAssets({
  distRoot = path.join(root, 'packages', 'extension', 'dist'),
  outDir = path.join(root, 'dist', 'release'),
  version,
  log = () => {},
} = {}) {
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) {
    throw new Error(`--version 必须是三段式 X.Y.Z，实际：${version ?? '(缺失)'}`);
  }
  const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (rootPkg.version !== version) {
    throw new Error(`根 package.json 版本 ${rootPkg.version} 与 --version ${version} 不一致`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  // 清掉此前生成的扩展产物，避免本地重复构建残留旧版本；其它发布资产不动。
  for (const name of fs.readdirSync(outDir)) {
    if (/^agentscript-extension-(chrome|firefox)-.*\.(zip|xpi)$/.test(name)) {
      fs.rmSync(path.join(outDir, name));
    }
  }

  const outputs = [];
  for (const { target, ext } of TARGETS) {
    const dir = path.join(distRoot, target);
    const manifestPath = path.join(dir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`缺少 ${manifestPath}（先运行 npm run build -w @agentscript/extension）`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.version !== version) {
      throw new Error(
        `${manifestPath} 的版本 ${manifest.version} 与 --version ${version} 不一致（请重新运行 npm run build -w @agentscript/extension）`
      );
    }
    const zip = zipDirectory(dir);
    const filename = `agentscript-extension-${target}-${version}.${ext}`;
    const outPath = path.join(outDir, filename);
    fs.writeFileSync(outPath, zip);
    const count = collectFiles(dir).length;
    log(`已生成 ${outPath}（${zip.length} 字节，${count} 个文件）`);
    outputs.push({ target, filename, path: outPath, bytes: zip.length });
  }
  return outputs;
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

export function runCli(argv) {
  const args = parseArgs(argv);
  const outDir = path.isAbsolute(args.dir ?? '') ? args.dir : path.join(root, args.dir ?? 'dist/release');
  return buildExtensionAssets({ outDir, version: args.version, log: (m) => console.log(m) });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
