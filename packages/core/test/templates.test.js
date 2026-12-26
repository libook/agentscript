import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseScript, buildTemplate, scriptWarnings, TEMPLATE_NAMES, deriveEntry } from '../src/index.js';

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/templates/${name}`, import.meta.url), 'utf8');

test('四个模板生成的文件都与共享夹具一致，且通过 parseScript、没有警告', () => {
  for (const tpl of TEMPLATE_NAMES) {
    const source = buildTemplate({ template: tpl, name: 'demo' });
    assert.equal(source, fixture(`${tpl}.agent.js`), `${tpl} 模板与夹具不一致`);
    const cap = parseScript(source);
    assert.equal(cap.name, 'demo');
    assert.deepEqual(scriptWarnings(source, cap), []);
    if (tpl === 'visible') {
      assert.equal(cap.visible, true);
      assert.equal(cap.timeoutSeconds, 180);
    } else {
      assert.equal(cap.visible, false);
    }
  }
});

test('带 namespace/match/entry 的模板同样通过并注入占位参数声明', () => {
  const source = buildTemplate({
    template: 'write',
    name: 'save-note',
    namespace: 'demo',
    match: 'http://127.0.0.1:8787/notes/*',
    entry: 'http://127.0.0.1:8787/notes/{{id}}',
  });
  assert.equal(source, fixture('custom.agent.js'));
  const cap = parseScript(source);
  assert.equal(cap.id, 'demo/save-note');
  assert.equal(cap.entry, 'http://127.0.0.1:8787/notes/{{id}}');
  assert.deepEqual(cap.contract.params.properties.id, { type: 'string' });
  assert.deepEqual(cap.contract.params.required, ['id']);
  assert.deepEqual(scriptWarnings(source, cap), []);
});

test('占位说明标明需要替换：默认 match/entry/namespace/description 都有提示', () => {
  const source = buildTemplate({ template: 'read', name: 'demo' });
  assert.match(source, /未设置 @namespace/);
  assert.match(source, /未指定 --match/);
  assert.match(source, /未指定 --entry/);
  assert.match(source, /TODO：/);
  assert.ok(parseScript(source).matches.includes('https://example.com/*'));
});

test('deriveEntry 从 @match 派生合法入口', () => {
  assert.equal(deriveEntry('https://example.com/*'), 'https://example.com/page');
  assert.equal(deriveEntry('http://127.0.0.1:8787/items/*'), 'http://127.0.0.1:8787/items/page');
  assert.equal(deriveEntry('https://*.example.com/a*'), 'https://www.example.com/apage');
  assert.equal(deriveEntry('https://*/*'), 'https://example.com/page');
  assert.equal(deriveEntry('not-a-pattern'), 'https://example.com/page');
});

test('未知模板被拒绝', () => {
  assert.throws(() => buildTemplate({ template: 'nope', name: 'x' }));
});
