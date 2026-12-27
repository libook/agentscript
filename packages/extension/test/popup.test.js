// 工具栏弹窗（P2.2，议题 #17 / ADR-0028）的静态护栏：
// DOM id 双向对应、权限只在点击处理器里按用户手势申请、只用 textContent 渲染结果。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const html = fs.readFileSync(path.join(src, 'popup.html'), 'utf8');
const js = fs.readFileSync(path.join(src, 'popup.js'), 'utf8');

const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
const jsIds = new Set([...js.matchAll(/\$\('([A-Za-z0-9_]+)'\)/g)].map((m) => m[1]));

test('popup.js 引用的每个 id 都在 popup.html 里', () => {
  const missing = [...jsIds].filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, [], `popup.html 里没有这些 id：${missing.join(', ')}`);
});

test('popup.html 的每个 id 都被 popup.js 用到', () => {
  const unused = [...htmlIds].filter((id) => !jsIds.has(id));
  assert.deepEqual(unused, [], `这些 id 没有任何引用：${unused.join(', ')}`);
});

test('权限申请只在用户手势（开始按钮点击）里发起，且只申请 webRequest', () => {
  assert.match(js, /permissions\.request\(\{ permissions: \['webRequest'\] \}\)/, '必须申请 webRequest 可选权限');
  assert.ok(!/permissions\.request\([^)]*hosts/.test(js), '不得借机申请主机权限');
  const startIdx = js.indexOf('function startSession');
  const reqIdx = js.indexOf('permissions.request');
  assert.ok(startIdx >= 0 && reqIdx > startIdx, 'permissions.request 必须在开始会话的点击处理链路里');
  assert.match(js, /\$\('popupStart'\)\.addEventListener\('click', startSession\)/, '开始按钮必须绑定 startSession');
  assert.match(js, /popup_denied_dom/, '拒绝授权后必须以仅 DOM 会话继续并提示');
});

test('开始/停止走开发会话消息，且不直接操作页面或引擎', () => {
  assert.match(js, /type: 'dev_session_start'/);
  assert.match(js, /type: 'dev_session_stop'/);
  assert.match(js, /type: 'dev_status'/);
  assert.ok(!/engine|channel|sendMessage\(\{ type: 'editor_trial/.test(js), '弹窗不得直接驱动执行引擎');
  assert.ok(!/chrome\.tabs\.(reload|update|remove)|\.executeScript/.test(js), '弹窗不得自行驱动标签页/注入');
});

test('只用 textContent 渲染页面 URL/状态等不可信数据，禁用 innerHTML/confirm', () => {
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(js), '不得用 HTML 注入方式渲染');
  assert.ok(!/(?<![.\w])confirm\(/.test(js), '不得使用浏览器 confirm()');
  assert.match(js, /textContent/, '渲染必须走 textContent');
});
