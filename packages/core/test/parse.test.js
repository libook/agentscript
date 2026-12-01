import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseScript } from '../src/index.js';

const MINIMAL = `// ==AgentScript==
// @name    get-item
// @match   https://example.com/items/*
// @entry   https://example.com/items/{{id}}
// @schema -placeholder
// ==/AgentScript==
/* @schema
{ "params": { "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"], "additionalProperties": false } }
*/
async (params) => ({ id: params.id });
`;

const minimal = () => MINIMAL.replace('// @schema -placeholder\n', '');

test('解析最小合法脚本：元数据、契约、脚本体', () => {
  const cap = parseScript(minimal());
  assert.equal(cap.name, 'get-item');
  assert.deepEqual(cap.matches, ['https://example.com/items/*']);
  assert.equal(cap.entry, 'https://example.com/items/{{id}}');
  assert.equal(cap.timeoutSeconds, 30); // 默认
  assert.equal(cap.visible, false); // 默认后台
  assert.equal(cap.contract.params.required[0], 'id');
  assert.match(cap.body, /async \(params\)/);
});