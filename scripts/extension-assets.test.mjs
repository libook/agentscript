// scripts/extension-assets.mjs 的单元测试：ZIP 结构可解压、确定性输出、版本校验与旧产物清理。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { buildExtensionAssets, zipDirectory } from './extension-assets.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repoVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

function tempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agentscript-ext-assets-${tag}-`));
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function makeDist(tag, version = repoVersion) {
  const distRoot = tempDir(tag);
  writeFile(
    path.join(distRoot, 'chrome', 'manifest.json'),
    JSON.stringify({ manifest_version: 3, name: 'AgentScript', version })
  );
  writeFile(path.join(distRoot, 'chrome', 'background.js'), 'console.log("chrome");');
  writeFile(path.join(distRoot, 'chrome', '_locales', 'zh_CN', 'messages.json'), '{"ext_name":{"message":"AgentScript"}}');
  writeFile(
    path.join(distRoot, 'firefox', 'manifest.json'),
    JSON.stringify({ manifest_version: 3, name: 'AgentScript', version })
  );
  writeFile(path.join(distRoot, 'firefox', 'background.js'), 'console.log("firefox");');
  return distRoot;
}

// 独立于写入实现的最小 ZIP 读取器：按本地文件头顺序解析并解压，最后确认中央目录魔数。
function readZip(buffer) {
  const files = new Map();
  let offset = 0;
  while (buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const compSize = buffer.readUInt32LE(offset + 18);
    const size = buffer.readUInt32LE(offset + 22);
    const nameLen = buffer.readUInt16LE(offset + 26);
    const extraLen = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const data = buffer.subarray(dataStart, dataStart + compSize);
    const content = method === 8 ? zlib.inflateRawSync(data) : data;
    assert.equal(content.length, size, `${name} 解压后大小应一致`);
    assert.equal(files.has(name), false, `不应有重复条目 ${name}`);
    files.set(name, content);
    offset = dataStart + compSize;
  }
  assert.equal(buffer.readUInt32LE(offset), 0x02014b50, '本地条目后应紧跟中央目录');
  const eocdOffset = buffer.length - 22;
  assert.equal(buffer.readUInt32LE(eocdOffset), 0x06054b50, '缺少 EOCD');
  assert.equal(buffer.readUInt16LE(eocdOffset + 10), files.size, 'EOCD 条目数应与实际条目一致');
  return files;
}

test('zipDirectory 生成可解压的确定性 ZIP，文件位于根目录', () => {
  const distRoot = makeDist('zip');
  const dir = path.join(distRoot, 'chrome');
  const buffer = zipDirectory(dir);
  const files = readZip(buffer);
  assert.deepEqual([...files.keys()].sort(), ['_locales/zh_CN/messages.json', 'background.js', 'manifest.json']);
  assert.equal(files.get('background.js').toString('utf8'), 'console.log("chrome");');
  assert.equal(JSON.parse(files.get('manifest.json').toString('utf8')).version, repoVersion);
  assert.ok(buffer.includes(Buffer.from('manifest.json')), 'manifests 应位于压缩包根目录');
  assert.ok(!buffer.includes(Buffer.from('chrome/manifest.json')), '条目名不应带 dist/chrome 前缀');
  assert.deepEqual(zipDirectory(dir), buffer, '同一输入应生成逐字节相同的归档');
});

test('buildExtensionAssets 产出带版本号的 chrome zip 与 firefox xpi，并清理旧产物', () => {
  const distRoot = makeDist('build');
  const outDir = tempDir('out');
  writeFile(path.join(outDir, 'agentscript-extension-chrome-0.0.1.zip'), 'stale');
  writeFile(path.join(outDir, 'agentscript-extension-firefox-0.0.1.xpi'), 'stale');
  writeFile(path.join(outDir, 'agentscript-windows-x64-setup.exe'), 'keep');
  writeFile(path.join(outDir, 'SHA256SUMS'), 'keep');

  const logs = [];
  const outputs = buildExtensionAssets({ distRoot, outDir, version: repoVersion, log: (m) => logs.push(m) });
  assert.equal(outputs.length, 2);
  assert.deepEqual(
    outputs.map((o) => o.filename),
    [`agentscript-extension-chrome-${repoVersion}.zip`, `agentscript-extension-firefox-${repoVersion}.xpi`]
  );
  assert.deepEqual(fs.readdirSync(outDir).sort(), [
    `agentscript-extension-chrome-${repoVersion}.zip`,
    `agentscript-extension-firefox-${repoVersion}.xpi`,
    'agentscript-windows-x64-setup.exe',
    'SHA256SUMS',
  ].sort());
  assert.equal(logs.length, 2);

  const xpi = readZip(fs.readFileSync(outputs[1].path));
  assert.deepEqual([...xpi.keys()].sort(), ['background.js', 'manifest.json']);
  assert.equal(JSON.parse(xpi.get('manifest.json').toString('utf8')).version, repoVersion);
});

test('buildExtensionAssets 拒绝非法版本、版本不一致或缺失的构建产物', () => {
  const distRoot = makeDist('errors');
  const outDir = tempDir('out-errors');
  assert.throws(() => buildExtensionAssets({ distRoot, outDir, version: '0.7' }), /三段式/);
  assert.throws(() => buildExtensionAssets({ distRoot, outDir }), /三段式/);
  assert.throws(
    () => buildExtensionAssets({ distRoot, outDir, version: `${repoVersion}-beta` }),
    /三段式/
  );
  const wrongRoot = '99.99.99';
  assert.throws(
    () => buildExtensionAssets({ distRoot, outDir, version: wrongRoot }),
    /根 package\.json 版本/
  );

  const staleDist = makeDist('stale');
  writeFile(
    path.join(staleDist, 'chrome', 'manifest.json'),
    JSON.stringify({ manifest_version: 3, name: 'AgentScript', version: '0.0.0' })
  );
  assert.throws(
    () => buildExtensionAssets({ distRoot: staleDist, outDir, version: repoVersion }),
    /不一致.*重新运行 npm run build/
  );

  const emptyDist = tempDir('empty');
  assert.throws(
    () => buildExtensionAssets({ distRoot: emptyDist, outDir, version: repoVersion }),
    /缺少 .*manifest\.json.*先运行 npm run build/
  );
});
