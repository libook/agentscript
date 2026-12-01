import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupScripts, filterScripts, formatSubtitle, UNGROUPED } from '../src/library.js';

const s = (namespace, name, extra = {}) => ({ id: `${namespace ?? ''}/${name}`, namespace, name, ...extra });

const LIB = [
  s('bob', 'todos', { description: '鲍勃的待办' }),
  s(null, 'zeta'),
  s('alice', 'todos', { version: '1.2.0', description: '爱丽丝的待办' }),
  s('alice', 'alpha'),
];

test('分组：命名空间字母序，未分组置底，组内按名称排序', () => {
  const groups = groupScripts(LIB);
  assert.deepEqual(groups.map((g) => g.label), ['alice', 'bob', UNGROUPED]);
  assert.deepEqual(groups[0].items.map((x) => x.name), ['alpha', 'todos']);
  assert.equal(groups[2].items[0].name, 'zeta');
});

test('搜索：命中 name / namespace / description，且保留分组结构', () => {
  assert.deepEqual(filterScripts(LIB, 'todos').map((x) => x.id), ['bob/todos', 'alice/todos']);
  assert.deepEqual(filterScripts(LIB, 'ALICE').map((x) => x.id), ['alice/todos', 'alice/alpha']); // 大小写不敏感
  assert.deepEqual(filterScripts(LIB, '鲍勃').map((x) => x.id), ['bob/todos']); // 只命中描述
  assert.equal(groupScripts(LIB, '鲍勃').length, 1);
  assert.equal(groupScripts(LIB, '鲍勃')[0].label, 'bob');
  assert.equal(groupScripts(LIB, '不存在的词').length, 0);
  assert.equal(groupScripts(LIB, '').length, 3); // 空查询不过滤
});

test('副标题：版本与描述按需拼接，都没有时为空串', () => {
  assert.equal(formatSubtitle({ version: '1.2.0', description: '待办' }), 'v1.2.0 · 待办');
  assert.equal(formatSubtitle({ version: '', description: '待办' }), '待办');
  assert.equal(formatSubtitle({ version: '1.0', description: '' }), 'v1.0');
  assert.equal(formatSubtitle({}), '');
});
