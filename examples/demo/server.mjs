// AgentScript 演示站点：一个只有几十行的本地假网站，让 examples/*.agent.js 开箱可跑。
// 启动：node examples/demo/server.mjs [--port 8787]（或 npm run demo）
// 它不是 AgentScript 的一部分，只用于试跑与验收示例脚本。

import http from 'node:http';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const DEFAULT_PORT = 8787;

const ITEMS = [
  { id: 'apple', title: '青苹果', price: '¥6.50', desc: '脆甜多汁，山东产地。' },
  { id: 'pear', title: '雪梨', price: '¥4.20', desc: '清甜润燥，河北产地。' },
  { id: 'plum', title: '西梅', price: '¥12.00', desc: '微酸带蜜，新疆产地。' },
];

const notes = [];

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function layout(title, body) {
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<title>${esc(title)}</title>
<style>
  body { font: 15px/1.6 system-ui, sans-serif; margin: 32px auto; max-width: 640px; color: #222; }
  h1 { font-size: 20px; }
  ul { padding-left: 20px; }
  a { color: #0b5fff; }
  .price { color: #c0392b; font-weight: 600; }
  textarea { width: 100%; height: 80px; }
</style>
${body}
</html>`;
}

const itemsPage = () =>
  layout(
    '商品列表',
    `<h1>商品列表</h1>
<ul>
${ITEMS.map((i) => `  <li><a class="item" href="/items/${i.id}">${esc(i.title)}</a> <span class="price">${esc(i.price)}</span></li>`).join('\n')}
</ul>
<p><a href="/slow">打开需要等待渲染的页面</a> · <a href="/notes">打开备注页面</a></p>`
  );

const itemPage = (item) =>
  layout(
    item.title,
    `<h1 class="title">${esc(item.title)}</h1>
<p class="price">${esc(item.price)}</p>
<p class="desc">${esc(item.desc)}</p>
<p><a href="/items">返回列表</a></p>`
  );

// 故意延迟 800ms 才渲染内容：用来演示脚本里自行轮询等待。
const slowPage = () =>
  layout(
    '稍后渲染',
    `<h1>稍后渲染</h1>
<div id="host">加载中…</div>
<script>
  setTimeout(function () {
    document.querySelector('#host').innerHTML = '<div id="late">渲染完成</div>';
  }, 800);
</script>`
  );

// 表单页面：填 textarea → 点提交 → 页面内 JS 发 POST → #status 出现「已保存」。
// 这是唯一会改站点数据的能力，用来验证写操作示例。
const notesPage = () =>
  layout(
    '备注',
    `<h1>备注</h1>
<form id="note-form">
  <textarea name="note" placeholder="写点什么"></textarea>
  <button type="submit">保存</button>
</form>
<p id="status"></p>
<script>
  document.querySelector('#note-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var text = this.querySelector('textarea[name="note"]').value;
    fetch('/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text }),
    })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        document.querySelector('#status').textContent = j.ok ? '已保存：' + text : '保存失败';
      })
      .catch(function () {
        document.querySelector('#status').textContent = '保存失败';
      });
  });
</script>`
);

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(data || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const path = url.pathname;
  const send = (status, type, body) => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
  };
  const html = (body) => send(200, 'text/html; charset=utf-8', body);
  const json = (obj, status = 200) => send(status, 'application/json; charset=utf-8', JSON.stringify(obj));

  if (path === '/' ) {
    res.writeHead(302, { Location: '/items' });
    return res.end();
  }
  if (path === '/items') return html(itemsPage());

  const itemMatch = path.match(/^\/items\/([\w-]+)$/);
  if (itemMatch) {
    const item = ITEMS.find((i) => i.id === itemMatch[1]);
    return item ? html(itemPage(item)) : html(layout('未找到', '<h1>未找到该条目</h1>'));
  }

  if (path === '/slow') return html(slowPage());
  if (path === '/notes' && req.method === 'GET') return html(notesPage());

  // 直达安装的三个对照：/scripts/*.agent.js 真的是一份脚本（应出现安装横幅），
  // /scripts/broken.agent.js 后缀与 MIME 都对但内容缺 @schema（应出一条说明横幅、
  // 没有安装按钮），/fake.agent.js 的 URL 后缀一样、内容其实是 HTML 页面（应全程无声）。
  const scriptMatch = path.match(/^\/scripts\/([\w.-]+\.agent\.js)$/);
  if (scriptMatch) {
    const from = scriptMatch[1] === 'broken.agent.js'
      ? new URL(`./fixtures/${scriptMatch[1]}`, import.meta.url)
      : new URL(`../${scriptMatch[1]}`, import.meta.url);
    try {
      const body = await fs.readFile(from, 'utf8');
      return send(200, 'text/javascript; charset=utf-8', body);
    } catch {
      return send(404, 'text/plain; charset=utf-8', '脚本不存在');
    }
  }
  if (path === '/fake.agent.js') return html(layout('只是一张网页', '<h1>这不是脚本</h1><p>URL 后缀像脚本，但浏览器把它当网页渲染。</p>'));
  if (path === '/install')
    return html(
      layout(
        '直达安装演示',
        `<h1>直达安装演示</h1>
<p><a href="/scripts/item-by-id.agent.js">打开一份真的 .agent.js</a>（应出现安装横幅）</p>
<p><a href="/scripts/broken.agent.js">打开一份缺 @schema 的 .agent.js</a>（应出说明横幅，没有安装按钮）</p>
<p><a href="/fake.agent.js">打开一个 URL 以 .agent.js 结尾的 HTML 页面</a>（不该出现横幅）</p>`
      )
    );

  if (path === '/api/notes' && req.method === 'POST') {
    const body = await readBody(req);
    const text = String(body.text ?? '').slice(0, 2000);
    if (!text) return json({ ok: false, error: 'text 为空' }, 400);
    notes.push({ text, at: new Date().toISOString() });
    return json({ ok: true, count: notes.length });
  }
  if (path === '/api/notes' && req.method === 'GET') return json({ ok: true, notes });

  return send(404, 'text/plain; charset=utf-8', 'not found');
}

export async function startDemoServer({ port = DEFAULT_PORT, host = '127.0.0.1' } = {}) {
  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('demo server error');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const actual = server.address().port;
  return {
    port: actual,
    url: `http://${host}:${actual}`,
    close: () => new Promise((r) => server.close(r)),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argPort = Number((process.argv.find((a) => a.startsWith('--port=')) ?? '').split('=')[1]);
  const flagIdx = process.argv.indexOf('--port');
  const port = argPort || (flagIdx > 0 ? Number(process.argv[flagIdx + 1]) : DEFAULT_PORT) || DEFAULT_PORT;
  const s = await startDemoServer({ port });
  console.log(`演示站点已启动：${s.url}/items`);
  console.log('把 examples/*.agent.js 装进扩展后即可试跑，见 docs/user-guide.md「5 分钟试跑」。');
  console.log('Ctrl+C 结束。');
}
