import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseScript, checkInvocation } from '@agentscript/core';
import { startDemoServer, DEFAULT_PORT } from '../../../examples/demo/server.mjs';

// 示例脚本是文档的一部分：这里保证它们能被解析、能通过契约校验，
// 并且演示站点真的提供脚本要抓的元素。文档与示例一旦漂移，这些断言就会红。

const root = path.dirname(fileURLToPath(import.meta.url));
const examplesDir = path.join(root, '../../../examples');
const files = fs.readdirSync(examplesDir).filter((f) => f.endsWith('.agent.js')).sort();

const SAMPLE_PARAMS = {
  'list-items': {},
  'get-item': { id: 'apple' },
  'item-by-id': { id: 'pear' },
  'wait-late': {},
  'submit-note': { note: '一条测试备注' },
  hold: { ms: 100 },
  'hold-visible': { ms: 100 },
  limits: { mode: 'huge' },
};

test('示例脚本：全部可解析、必填标签齐全、@entry 占位符有声明', () => {
  assert.ok(files.length >= 4, '示例脚本数量不足');
  const namespaces = new Set();
  for (const file of files) {
    const script = parseScript(fs.readFileSync(path.join(examplesDir, file), 'utf8'));
    // 同一族命名空间即可；另有一个不同前缀的示例，用来演示分组
    assert.match(script.namespace ?? '', /^agentscript-examples/, `${file} 缺 @namespace`);
    namespaces.add(script.namespace);
    assert.ok(script.description, `${file} 缺 @description`);
    assert.ok(script.entry.startsWith(`http://127.0.0.1:${DEFAULT_PORT}/`), `${file} 的 @entry 没指向演示站点`);
  }
  assert.ok(namespaces.size >= 2, '示例里应至少有两个命名空间，用于验证分组');
});

test('示例脚本：用样例参数能通过参数校验与入口匹配', () => {
  for (const file of files) {
    const script = parseScript(fs.readFileSync(path.join(examplesDir, file), 'utf8'));
    const params = SAMPLE_PARAMS[script.name];
    assert.ok(params, `示例 ${script.name} 缺少样例参数`);
    const check = checkInvocation(script, params);
    assert.equal(check.ok, true, `${file}: ${JSON.stringify(check.error)}`);
  }
});

test('示例脚本：@entry 占位符未在 params 声明时，安装即被拒绝', () => {
  const source = fs.readFileSync(path.join(examplesDir, 'get-item.agent.js'), 'utf8');
  const broken = source.replace('/items/{{id}}', '/items/{{nope}}');
  assert.throws(() => parseScript(broken), /占位符 \{\{nope\}\} 未在 params 中声明/);
});

test('文档中的示例代码块本身可解析（可直接复制粘贴）', () => {
  const guide = fs.readFileSync(path.join(root, '../../../docs/user-guide.md'), 'utf8');
  const section = guide.split('## 编写脚本')[1];
  assert.ok(section, '用户指南缺少「编写脚本」章节');
  const blocks = [...section.matchAll(/```js\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.ok(blocks.length >= 1, '「编写脚本」章节下没有 js 代码块');
  for (const block of blocks) {
    const script = parseScript(block);
    assert.ok(script.name);
    assert.equal(checkInvocation(script, SAMPLE_PARAMS[script.name]).ok, true);
  }
});

test('演示站点：提供脚本需要的页面结构', async (t) => {
  const server = await startDemoServer({ port: 0 });
  t.after(() => server.close());

  const get = async (p) => {
    const r = await fetch(server.url + p);
    return { status: r.status, text: await r.text(), type: r.headers.get('content-type') ?? '' };
  };

  const list = await get('/items');
  assert.equal(list.status, 200);
  assert.match(list.text, /<a class="item" href="\/items\//); // list-items 靠 a.item
  assert.equal((list.text.match(/<a class="item"/g) ?? []).length, 3);

  const item = await get('/items/apple');
  assert.match(item.text, /<h1 class="title">/); // get-item 靠 h1.title
  assert.match(item.text, /class="price"/);

  const missing = await get('/items/nope');
  assert.doesNotMatch(missing.text, /<h1 class="title">/); // 不存在的条目不该装作有标题

  const slow = await get('/slow');
  assert.match(slow.text, /id="host"/); // wait-late 的落点是 #late，由页面脚本注入
  assert.match(slow.text, /setTimeout/);

  const notes = await get('/notes');
  assert.match(notes.text, /<form id="note-form">/); // submit-note 的三个选择器
  assert.match(notes.text, /<textarea name="note"/);
  assert.match(notes.text, /<button type="submit">/);
  assert.match(notes.text, /id="status"/);

  const post = await fetch(server.url + '/api/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '测试备注' }),
  });
  assert.equal(post.status, 200);
  assert.equal((await post.json()).ok, true);

  const stored = await (await fetch(server.url + '/api/notes')).json();
  assert.deepEqual(stored.notes.map((n) => n.text), ['测试备注']);

  const empty = await fetch(server.url + '/api/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '' }),
  });
  assert.equal(empty.status, 400);
});

test('示例配置包与 examples 目录同步（新增示例后忘了更新包就会红）', () => {
  const pack = JSON.parse(fs.readFileSync(path.join(examplesDir, 'config-pack-demo.json'), 'utf8'));
  assert.equal(pack.formatVersion, 1);
  assert.equal(pack.scripts.length, files.length);
  const sources = new Set(pack.scripts.map((s) => s.source));
  for (const file of files) {
    const src = fs.readFileSync(path.join(examplesDir, file), 'utf8');
    assert.ok(sources.has(src), `${file} 不在 config-pack-demo.json 里（重新生成一下）`);
  }
});

test('演示站点：直达安装的对照——真脚本是 JS，同名后缀的页面是 HTML', async (t) => {
  const server = await startDemoServer({ port: 0 });
  t.after(() => server.close());
  const get = async (p) => {
    const r = await fetch(server.url + p);
    return { status: r.status, text: await r.text(), type: r.headers.get('content-type') ?? '' };
  };

  const script = await get('/scripts/item-by-id.agent.js');
  assert.equal(script.status, 200);
  assert.match(script.type, /javascript/, '必须按脚本类型返回，否则直达安装的探针会把它当普通页面');
  assert.equal(parseScript(script.text).name, 'item-by-id');

  const fake = await get('/fake.agent.js');
  assert.equal(fake.status, 200);
  assert.match(fake.type, /text\/html/, '这是反例：URL 后缀一样，但浏览器按网页渲染');
  assert.throws(() => parseScript(fake.text), 'HTML 页面不可能解析成脚本');

  assert.equal((await get('/scripts/nope.agent.js')).status, 404);
});
