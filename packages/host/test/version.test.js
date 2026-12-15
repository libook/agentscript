// 版本同步护栏（ADR-0019）：宿主端与扩展端靠三段式版本号的主/次版本判定兼容，
// 四处版本号必须同步，否则发布后会立刻互拒。dist/ 是构建产物，不参与。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_VERSION, parseVersion, isVersionCompatible, versionIncompatibleReason } from '../src/protocol.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));

test('宿主 package、扩展 package 与两份 manifest 版本完全一致且为三段式', () => {
  const files = [
    'packages/host/package.json',
    'packages/extension/package.json',
    'packages/extension/src/manifest.chrome.json',
    'packages/extension/src/manifest.firefox.json',
  ];
  const versions = files.map((f) => [f, readJson(f).version]);
  for (const [file, version] of versions) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${file} 的 version 必须是三段式 X.Y.Z，实际 ${version}`);
  }
  const [firstFile, first] = versions[0];
  for (const [file, version] of versions.slice(1)) {
    assert.equal(version, first, `${file} 版本 ${version} 与 ${firstFile} 版本 ${first} 不一致`);
  }
  assert.equal(HOST_VERSION, first, '宿主运行时读取的版本必须与 package.json 一致');
});

test('版本规则：主/次版本一致即兼容，修订号可不同；缺失或非法不兼容', () => {
  assert.deepEqual(parseVersion('1.2.3'), { major: 1, minor: 2, patch: 3 });
  for (const bad of ['', '1.2', '1.2.3.4', 'v1.2.3', '1.2.3-beta', '1.2.x', null, undefined, 123])
    assert.equal(parseVersion(bad), null, `${String(bad)} 不应解析成功`);
  assert.equal(isVersionCompatible('1.2.3', '1.2.9'), true);
  assert.equal(isVersionCompatible('1.2.3', '1.3.0'), false);
  assert.equal(isVersionCompatible('1.2.3', '2.2.0'), false);
  assert.equal(isVersionCompatible('1.2.3', ''), false);
  assert.equal(isVersionCompatible(undefined, '1.2.3'), false);
});

test('不兼容原因写明双方版本与规则', () => {
  assert.equal(
    versionIncompatibleReason('0.5.0', '0.6.0'),
    '扩展版本 0.5.0 与宿主版本 0.6.0 不兼容：要求主版本和次版本一致',
  );
  assert.equal(
    versionIncompatibleReason('', '0.6.0'),
    '扩展版本未上报，与宿主版本 0.6.0 不兼容：要求主版本和次版本一致',
  );
});
