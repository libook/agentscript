// 错误码 → 界面文案键（ADR-0012）。界面按码取文案，原始 message 只作详情。
// 这张表是"码表"与"文案"之间的唯一接缝：新增错误码而忘了加映射，护栏测试会红。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEXT_KEYS, describeError, statusTextKey } from '../src/error-text.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// 线协议的码表在宿主侧（扩展只复制了用得到的常量），所以从源码里读，避免两份清单各自漂移。
function protocolCodes() {
  const block = /pub const ERROR_CODES: &\[&str\] = &\[([\s\S]*?)\];/.exec(read('crates/host/src/protocol.rs'));
  assert.ok(block, '宿主 crates/host/src/protocol.rs 里应当有 ERROR_CODES');
  return [...block[1].matchAll(/"([A-Z][A-Z_]+)"/g)].map((m) => m[1]);
}

test('线协议里的每个错误码都有文案键', () => {
  const codes = protocolCodes();
  assert.ok(codes.length >= 10, `扫到的码只有 ${codes.length} 个，扫描方式可能失效了`);
  for (const code of codes) {
    assert.ok(TEXT_KEYS[code], `缺少 ${code} 的文案键`);
  }
});

test('解析器的每个错误码都有文案键（扫扩展 core 与 Rust 宿主源码，新增抛出点忘了加映射就会红）', () => {
  const coreSrc = read('packages/core/src/index.js');
  const coreCodes = [...coreSrc.matchAll(/new ScriptParseError\('([A-Z][A-Z_]+)'/g)].map((m) => m[1]);
  assert.ok(coreCodes.length >= 25, `core 扫到的码只有 ${coreCodes.length} 个，扫描方式可能失效了`);
  const hostSrc = read('crates/host/src/script.rs');
  const hostCodes = [...hostSrc.matchAll(/ScriptParseError::new\(\s*"([A-Z][A-Z_]+)"/g)].map((m) => m[1]);
  assert.ok(hostCodes.length >= 20, `宿主解析器扫到的码只有 ${hostCodes.length} 个，扫描方式可能失效了`);
  for (const code of new Set([...coreCodes, ...hostCodes])) {
    assert.ok(TEXT_KEYS[code], `解析错误码 ${code} 没有文案键`);
  }
});

test('宿主里直接写出来的错误码也有文案键', () => {
  const dir = path.join(root, 'crates', 'host', 'src');
  const codes = new Set();
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.rs'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of src.matchAll(/ErrorObj::new\("([A-Z][A-Z_]+)"/g)) codes.add(m[1]);
    for (const m of src.matchAll(/"code":\s*"([A-Z][A-Z_]+)"/g)) codes.add(m[1]);
  }
  assert.ok(codes.size > 0, '没扫到任何码，扫描方式可能失效了');
  for (const code of codes) assert.ok(TEXT_KEYS[code], `宿主错误码 ${code} 没有文案键`);
});

test('调用记录的两种非错误状态有文案键', () => {
  assert.equal(statusTextKey('ok'), 'status_ok');
  assert.equal(statusTextKey('UNKNOWN'), 'status_unknown');
  assert.equal(statusTextKey('TIMEOUT'), TEXT_KEYS.TIMEOUT);
});

test('describeError：有映射时给本地化文案 + 原文详情；没映射时只给详情', () => {
  const t = (key) => `T(${key})`;
  const mapped = describeError(t, 'PARSE_MISSING_NAME', '缺少 @name');
  assert.equal(mapped.text, 'T(err_parse_missing_name)');
  assert.equal(mapped.detail, '缺少 @name');

  const unmapped = describeError(t, 'SOMETHING_NEW', 'raw message');
  assert.equal(unmapped.text, null, '没有映射就不编文案，调用方退回显示原文');
  assert.equal(unmapped.detail, 'raw message');
});
