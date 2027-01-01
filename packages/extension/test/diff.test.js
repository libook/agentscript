import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffLines, toHunks, metaDiff, versionUnchanged, splitLines } from '../src/diff.js';

const base = (patch = {}) => ({
  id: '/todos', namespace: null, name: 'todos', version: '1.0.0',
  matches: ['https://example.com/*'], excludes: [], methods: ['GET', 'HEAD'],
  entry: 'https://example.com/x',
  timeoutSeconds: 30, visible: false, contract: { params: { type: 'object' } },
  source: 'a\nb\nc\n', ...patch,
});

test('相同源码：没有差异，也不产生 hunk', () => {
  const lines = diffLines('a\nb', 'a\nb');
  assert.deepEqual(lines.map((l) => l.type), ['same', 'same']);
  assert.deepEqual(toHunks(lines), []);
});

test('改一行：产生一对删/增，其余为 same', () => {
  const lines = diffLines('a\nb\nc\n', 'a\nB\nc\n');
  assert.deepEqual(lines.map((l) => l.type), ['same', 'del', 'add', 'same', 'same']);
  assert.equal(lines[1].oldNo, 2);
  assert.equal(lines[2].newNo, 2);
});

test('未变区块按上下文折叠：变化点前后各留 3 行', () => {
  const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
  const after = Array.from({ length: 20 }, (_, i) => `r${i}`).join('\n');
  const hunks = toHunks(diffLines(`${before}\nx\n${after}`, `${before}\ny\n${after}`));
  assert.deepEqual(hunks.map((h) => h.type), ['fold', 'change', 'fold']);
  // 3 行上文 + del + add + 3 行下文
  assert.equal(hunks[1].lines.length, 8);
  assert.equal(hunks[0].lines.length, 20 - 3);
});

test('元数据对比只列变化项，权限面（@match/@exclude/@methods）变化单独标出', () => {
  const changed = metaDiff(base(), base({ matches: ['https://example.com/*', 'https://other.com/*'] }));
  assert.equal(changed.length, 1);
  assert.equal(changed[0].label, '@match');
  assert.equal(changed[0].important, true);
  assert.deepEqual(metaDiff(base(), base()), []);
  const ns = metaDiff(base(), base({ namespace: 'alice', id: 'alice/todos' }));
  assert.deepEqual(ns.map((d) => d.label), ['@namespace']);
  assert.equal(ns[0].important, true, '改命名空间等于换标识，必须高亮');

  for (const [label, patch] of [
    ['@name', { name: 'todos-v2', id: '/todos-v2' }],
    ['@updateURL', { updateUrl: 'https://example.com/scripts/todos.agent.js' }],
    ['@exclude', { excludes: ['https://example.com/secret/*'] }],
    ['@methods', { methods: ['GET', 'HEAD', 'POST'] }],
  ]) {
    const diffs = metaDiff(base(), base(patch));
    assert.deepEqual(diffs.map((d) => d.label), [label]);
    assert.equal(diffs[0].important, true, `${label} 的变化必须标为 important`);
  }
  // 旧记录没有 excludes/methods 字段时按默认值读：与显式默认值比较不算变化
  const legacy = base();
  delete legacy.excludes;
  delete legacy.methods;
  assert.deepEqual(metaDiff(legacy, base()), []);
});

test('版本号未变而源码变了 → 提示，但不替作者改版本', () => {
  assert.equal(versionUnchanged(base(), base({ source: 'a\nb\nc\nd' })), true);
  assert.equal(versionUnchanged(base(), base({ version: '1.0.1', source: 'x' })), false);
  assert.equal(versionUnchanged(base(), base()), false, '源码没变就不提示');
});

test('超长文件退化为整块替换，不建 O(n·m) 表', () => {
  const big = Array.from({ length: 1300 }, (_, i) => `line ${i}`).join('\n');
  const lines = diffLines(big, `${big}\nextra`);
  assert.equal(lines.filter((l) => l.type === 'del').length, 1300);
  assert.equal(lines.filter((l) => l.type === 'add').length, 1301);
  assert.equal(splitLines('a\r\nb').length, 2, 'CRLF 归一化');
});
