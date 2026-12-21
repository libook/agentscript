// release-assets.mjs 的回归测试：schemaVersion 2 清单、缺资产报错、SHA256SUMS 覆盖。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { generateReleaseAssets } from './release-assets.mjs';

const VERSION = '9.8.7';

function makeDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agentscript-release-assets-${tag}-`));
  for (const name of [
    'agentscript-windows-x64-setup.exe',
    'agentscript-macos-arm64.tar.gz',
    'agentscript-linux-x64-gnu.tar.gz',
    'agentscript-linux-x64-musl.tar.gz',
    'agentscript-linux-arm64-gnu.tar.gz',
    'agentscript-linux-arm64-musl.tar.gz',
    `agentscript_${VERSION}_amd64.deb`,
    `agentscript_${VERSION}_arm64.deb`,
    'agentscript-skill.tar.gz',
    'install.sh',
    'agentscript-extension-chrome-9.8.7.zip',
    'agentscript-extension-firefox-9.8.7.xpi',
    'THIRD_PARTY_NOTICES.md',
  ]) {
    fs.writeFileSync(path.join(dir, name), `payload:${name}`);
  }
  return dir;
}

test('生成 schemaVersion 2 的 latest.json 与完整 SHA256SUMS', () => {
  const dir = makeDir('ok');
  try {
    const latest = generateReleaseAssets(dir, VERSION, `v${VERSION}`);
    assert.equal(latest.schemaVersion, 2);
    assert.equal(latest.version, VERSION);
    assert.equal(latest.tag, `v${VERSION}`);
    assert.deepEqual(Object.keys(latest.artifacts), [
      'windows-x64',
      'macos-arm64',
      'linux-x64-gnu',
      'linux-x64-musl',
      'linux-arm64-gnu',
      'linux-arm64-musl',
      'linux-x64-deb',
      'linux-arm64-deb',
    ]);
    for (const entry of Object.values(latest.artifacts)) {
      assert.match(entry.sha256, /^[0-9a-f]{64}$/);
      assert.ok(fs.existsSync(path.join(dir, entry.file)));
    }
    assert.equal(latest.artifacts['linux-x64-deb'].file, `agentscript_${VERSION}_amd64.deb`);

    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf8'));
    assert.deepEqual(parsed, latest);

    const sums = fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8').trim().split('\n');
    const names = sums.map((line) => line.slice(66));
    assert.ok(names.includes('latest.json'));
    assert.ok(names.includes('install.sh'));
    assert.ok(names.includes('agentscript-skill.tar.gz'));
    assert.ok(!names.includes('SHA256SUMS'));
    assert.ok(names.includes(`agentscript_${VERSION}_arm64.deb`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('缺少平台产物或必附资产时拒绝生成', () => {
  const dir = makeDir('missing');
  try {
    fs.rmSync(path.join(dir, 'agentscript-linux-arm64-musl.tar.gz'));
    assert.throws(() => generateReleaseAssets(dir, VERSION, `v${VERSION}`), /linux-arm64-musl/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const dir2 = makeDir('missing-skill');
  try {
    fs.rmSync(path.join(dir2, 'install.sh'));
    assert.throws(() => generateReleaseAssets(dir2, VERSION, `v${VERSION}`), /install\.sh/);
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('tag 与 version 不一致或版本号非法时报错', () => {
  const dir = makeDir('bad');
  try {
    assert.throws(() => generateReleaseAssets(dir, VERSION, 'v1.2.3'), /--tag/);
    assert.throws(() => generateReleaseAssets(dir, '9.8', 'v9.8'), /三段式/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
