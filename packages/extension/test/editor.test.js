import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseScript } from '@agentscript/core';
import { NEW_SCRIPT_SKELETON, isRename, exportFileName } from '../src/editor.js';

test('新建骨架本身是合法脚本，可直接保存', () => {
  const cap = parseScript(NEW_SCRIPT_SKELETON);
  assert.equal(cap.name, 'my-script');
  assert.equal(cap.namespace, null, '@namespace 留空等同于未分组');
  assert.equal(cap.id, '/my-script');
  assert.deepEqual(cap.matches, ['https://example.com/*']);
  assert.equal(cap.visible, false);
});

test('标识变更判定：只有"已存在且标识变了"才算改名', () => {
  assert.equal(isRename('/a', '/a'), false);
  assert.equal(isRename('/a', '/b'), true);
  assert.equal(isRename('alice/x', 'bob/x'), true);
  assert.equal(isRename(null, '/b'), false); // 新建
  assert.equal(isRename(undefined, '/b'), false);
});

test('导出文件名不含路径分隔符', () => {
  assert.equal(exportFileName('todos'), 'todos.agent.js');
  assert.equal(exportFileName('a/b'), 'a_b.agent.js');
});
