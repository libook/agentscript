import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseScript, scriptWarnings, stripJsComments, WARNING_CODES } from '../src/index.js';

const samples = JSON.parse(
  fs.readFileSync(new URL('./fixtures/warning-samples.json', import.meta.url), 'utf8'),
);

test('启发式警告：共享样例的警告码与预期一致', () => {
  for (const sample of samples) {
    const cap = parseScript(sample.source);
    const codes = scriptWarnings(sample.source, cap).map((w) => w.code);
    assert.deepEqual(codes, sample.expect, sample.name);
  }
});

test('警告码都在 WARNING_CODES 中且消息非空', () => {
  const known = new Set(Object.values(WARNING_CODES));
  for (const sample of samples) {
    const cap = parseScript(sample.source);
    for (const w of scriptWarnings(sample.source, cap)) {
      assert.ok(known.has(w.code), `未知警告码 ${w.code}`);
      assert.ok(w.message.trim().length > 0);
    }
  }
});

test('警告带行号时指向脚本体里的对应位置', () => {
  const sample = samples.find((s) => s.name === 'undeclared-write-method');
  const cap = parseScript(sample.source);
  const [warn] = scriptWarnings(sample.source, cap);
  assert.equal(warn.code, 'WARN_UNDECLARED_WRITE_METHOD');
  const lines = sample.source.split('\n');
  assert.match(lines[warn.line - 1], /fetch\('\/api\/save'/);
});

test('stripJsComments 保留字符串里的 // 与换行', () => {
  const out = stripJsComments("const u = 'http://x'; // c\n/* b\n*/ fetch('u')");
  assert.match(out, /'http:\/\/x'/);
  assert.doesNotMatch(out, /\/\/ c/);
  assert.match(out, /fetch\('u'\)/);
  assert.equal(out.split('\n').length, 3);
});
