import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseScript, capabilityId, capabilityMatchesQuery } from '../src/index.js';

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
test('能力标识：命名空间参与身份，缺省时前缀留空', () => {
  assert.equal(parseScript(minimal()).id, '/get-item');
  const withNs = parseScript(minimal().replace('// @match', '// @namespace alice\n// @match'));
  assert.equal(withNs.id, 'alice/get-item');
  assert.equal(withNs.namespace, 'alice');
});

test('CRLF 行尾的脚本与 LF 解析结果一致（Windows 文件）', () => {
  const lf = minimal();
  const crlf = lf.replace(/\n/g, '\r\n');
  const a = parseScript(lf);
  const b = parseScript(crlf);
  assert.equal(b.id, a.id);
  assert.deepEqual(b.matches, a.matches);
  assert.equal(b.entry, a.entry);
  assert.deepEqual(b.contract, a.contract);
  // 报错行号不因 CRLF 偏移
  const bad = crlf.replace('// @match   https://example.com/items/*', '// @match   https://example.com:99999/*');
  assert.throws(
    () => parseScript(bad),
    (err) => err.code === 'PARSE_BAD_MATCH_PORT' && err.line === 3,
  );
});

test('寻址：全名精确匹配，短名只在唯一时降级', () => {
  const bare = parseScript(minimal());
  const alice = parseScript(minimal().replace('// @match', '// @namespace alice\n// @match'));
  assert.equal(capabilityMatchesQuery(alice, 'alice/get-item'), true);
  assert.equal(capabilityMatchesQuery(alice, 'get-item'), true);   // 短名可用
  assert.equal(capabilityMatchesQuery(alice, '/get-item'), false); // /get-item 是另一个能力
  assert.equal(capabilityMatchesQuery(bare, '/get-item'), true);
  assert.equal(capabilityMatchesQuery(bare, 'get-item'), true);
  // 带分隔符的查询不得被当成短名
  assert.equal(capabilityMatchesQuery(alice, 'bob/get-item'), false);
  assert.equal(capabilityId(null, 'x'), '/x');
  assert.equal(capabilityId('', 'x'), '/x');
  assert.equal(capabilityId('ns', 'x'), 'ns/x');
});
