import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseScriptFiles } from '../src/file-import.js';
import {
  markDuplicates,
  setEntrySelected,
  selectAllEntries,
  selectNoneEntries,
} from '../src/batch-approval.js';

const src = (name, ns = null) => `// ==AgentScript==
// @name ${name}
${ns ? `// @namespace ${ns}\n` : ''}// @match https://example.com/*
// @entry https://example.com/x
// ==/AgentScript==
/* @schema
{ "params": { "type": "object", "properties": {}, "additionalProperties": false } }
*/
async () => ({});
`;

const file = (name, text) => ({ name, text: async () => text });

test('多文件解析：保留文件名与顺序，逐条给出能力标识', async () => {
  const entries = await parseScriptFiles([
    file('first.agent.js', src('a', 'alice')),
    file('second.agent.js', src('b')),
  ]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].index, 0);
  assert.equal(entries[0].fileName, 'first.agent.js');
  assert.equal(entries[0].id, 'alice/a');
  assert.equal(entries[0].error, null);
  assert.equal(entries[1].index, 1);
  assert.equal(entries[1].fileName, 'second.agent.js');
  assert.equal(entries[1].id, '/b');
  assert.equal(entries[1].error, null);
});

test('多文件解析：坏文件只标记自己，保留文件名与 errorCode，其余仍可用', async () => {
  const entries = await parseScriptFiles([
    file('good.agent.js', src('good')),
    file('broken.agent.js', 'console.log(1)'),
  ]);
  assert.equal(entries[0].error, null);
  assert.equal(entries[0].id, '/good');
  assert.ok(entries[1].error);
  assert.equal(entries[1].id, null);
  assert.equal(entries[1].fileName, 'broken.agent.js');
  assert.ok(entries[1].errorCode);
});

test('多文件解析：读取失败的文件同样隔离，不拖垮其他文件', async () => {
  const failing = { name: 'unreadable.agent.js', text: async () => { throw new Error('disk error'); } };
  const entries = await parseScriptFiles([failing, file('ok.agent.js', src('ok'))]);
  assert.equal(entries[0].fileName, 'unreadable.agent.js');
  assert.match(entries[0].error, /disk error/);
  assert.equal(entries[1].error, null);
  assert.equal(entries[1].id, '/ok');
});

test('同批重复：只有有效且同标识的条目被标为重复，坏条目不参与', async () => {
  const entries = markDuplicates(await parseScriptFiles([
    file('one.agent.js', src('same')),
    file('two.agent.js', src('same')),
    file('other.agent.js', src('other')),
    file('broken.agent.js', 'nope'),
  ]));
  assert.deepEqual(entries.map((e) => e.duplicate), [true, true, false, false]);
});

test('同批重复：勾选一个自动取消同标识其他条目', () => {
  const entries = markDuplicates([
    { id: '/same', error: null, selected: false },
    { id: '/same', error: null, selected: false },
    { id: '/other', error: null, selected: false },
  ]);
  setEntrySelected(entries, entries[0], true);
  assert.equal(entries[0].selected, true);
  setEntrySelected(entries, entries[1], true);
  assert.equal(entries[1].selected, true);
  assert.equal(entries[0].selected, false, '同标识的另一个必须被自动取消');
  setEntrySelected(entries, entries[2], true);
  assert.equal(entries[2].selected, true);
  assert.equal(entries[1].selected, true, '不同标识互不影响');
});

test('同批重复：全选跳过冲突组与坏条目，全不选清空', () => {
  const entries = markDuplicates([
    { id: '/same', error: null, selected: false },
    { id: '/same', error: null, selected: false },
    { id: '/ok', error: null, selected: false },
    { id: null, error: 'bad', selected: false },
  ]);
  selectAllEntries(entries);
  assert.deepEqual(entries.map((e) => e.selected), [false, false, true, false]);
  // 用户手动从冲突组里选一个
  setEntrySelected(entries, entries[1], true);
  assert.deepEqual(entries.map((e) => e.selected), [false, true, true, false]);
  selectNoneEntries(entries);
  assert.deepEqual(entries.map((e) => e.selected), [false, false, false, false]);
});
