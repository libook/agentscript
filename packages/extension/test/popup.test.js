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

test('权限申请只在用户手势（开始/授权按钮点击）里发起，且只申请 webRequest', () => {
  assert.match(js, /permissions\.request\(\{ permissions: \['webRequest'\] \}\)/, '必须申请 webRequest 可选权限');
  assert.ok(!/permissions\.request\([^)]*hosts/.test(js), '不得借机申请主机权限');
  assert.match(js, /\$\('popupStart'\)\.addEventListener\('click', startSession\)/, '开始按钮必须绑定 startSession');
  assert.match(js, /\$\('popupGrantNet'\)\.addEventListener\('click', grantNetwork\)/, '授权按钮必须绑定点击处理器');
  const reqIdx = js.indexOf('permissions.request');
  assert.ok(reqIdx >= 0 && reqIdx < js.indexOf('async function init'), 'permissions.request 只能在用户动作函数里，不能在初始化/轮询里');
  assert.match(js, /function startSession[\s\S]*?requestWebRequestPermission\(\)/, '开始会话要在点击链路里申请权限');
  assert.match(js, /function grantNetwork[\s\S]*?requestWebRequestPermission\(\)/, '授权按钮要在点击链路里申请权限');
  assert.match(js, /popup_denied_dom/, '拒绝授权后必须以仅 DOM 会话继续并提示');
});

test('未授权/待重载时给出授权与重载引导，按钮齐全且走点击处理器', () => {
  assert.match(html, /id="popupNetGuide"[^>]*hidden/, '提示默认隐藏，由状态渲染决定');
  assert.match(html, /id="popupGrantNet"[^>]*data-i18n="net_grant"/, '弹窗要有「授权网络观测」按钮');
  assert.match(html, /id="popupReloadExt"[^>]*data-i18n="net_reload"/, '弹窗要有「重新加载扩展」按钮');
  assert.match(js, /net_guide_unauthorized/, '未授权时要说明如何授权');
  assert.match(js, /net_guide_reload/, '已授权待重载时要说明如何生效');
  assert.match(js, /net_guide_session\b/, '会话中未授权要引导停止后授权');
  assert.match(js, /net_guide_session_ineffective/, '授权后尚未重载导致会话不生效要说明');
  assert.match(js, /net_authorized_pending/, '待重载状态不能仍显示为已生效');
  assert.match(js, /\$\('popupReloadExt'\)\.addEventListener\('click', reloadExtension\)/, '重载按钮要绑定点击处理器');
  assert.match(js, /api\.runtime\.reload\(\)/, '重载按钮调用扩展重载 API');
  assert.match(js, /DEV_NET_PENDING_KEY/, '授权后要记录待重载标记（storage.session，重载/重启清空）');
  assert.match(js, /netPendingReload/, '弹窗要读取后台返回的待重载状态');
});

test('开始/停止走开发会话消息，且不直接操作页面或引擎', () => {
  assert.match(js, /type: 'dev_session_start'/);
  assert.match(js, /type: 'dev_session_stop'/);
  assert.match(js, /type: 'dev_status'/);
  assert.ok(!/engine|channel|sendMessage\(\{ type: 'editor_trial/.test(js), '弹窗不得直接驱动执行引擎');
  assert.ok(!/chrome\.tabs\.(reload|update|remove)|\.executeScript/.test(js), '弹窗不得自行驱动标签页/注入');
});

test('L2 开关默认开启、只持久化偏好并随开始消息发送', () => {
  assert.match(html, /id="popupL2"[^>]*checked/, 'L2 默认开启');
  assert.match(js, /prefs\.devL2 !== false/, '未设置时默认开启');
  assert.match(js, /api\.storage\.local\.set\(\{ devL2: \$\('popupL2'\)\.checked \}\)/, '切换 L2 开关要持久化到 storage.local');
  assert.match(js, /l2Enabled: \$\('popupL2'\)\.checked/, '开始会话要带上 L2 开关');
  assert.ok(!/executeScript/.test(js), '弹窗不得自行执行注入');
});

test('采集降级提示：配额写满与 L2 注入失败要在弹窗可见，且提示不依赖 innerHTML', () => {
  assert.match(js, /capture\.storageFailed/, '必须读取采集状态里的写入失败标记');
  assert.match(js, /capture\.recording === false && capture\.stopReason === 'storage-limit'/, '配额写满停止记录后也要提示');
  assert.match(js, /dev_capture_storage_full/, 'storage.session 写满/失败要有明确文案键');
  assert.match(js, /l2Status === 'failed'/, 'L2 注入失败要显式提示');
  assert.match(js, /dev_capture_l2_failed/, 'L2 失败要有明确文案键');
  assert.match(js, /const noticeEl = \$\('popupNotice'\);[\s\S]*?noticeEl\.textContent = t\(notice\)/, '提示必须用 textContent');
  assert.match(js, /\$\('popupL2Row'\)\.hidden = !!session/, '会话进行中隐藏 L2 开关（需停止后重开）');
});

test('多标签：弹窗列出绑定标签、可接入当前标签页/移除单个标签', () => {
  assert.match(html, /id="popupTabsBlock"/, '弹窗要有绑定标签块');
  assert.match(html, /id="popupTabsList"/, '弹窗要有绑定标签列表');
  assert.match(html, /id="popupAddTab"[^>]*data-i18n="popup_add_tab"/, '弹窗要能接入当前标签页');
  assert.match(js, /function renderTabs\(session\)/);
  assert.match(js, /t\('popup_tabs_title', \{ count: tabs\.length \}\)/);
  assert.match(js, /t\('popup_tab_remove'\)/);
  assert.match(js, /rm\.addEventListener\('click', \(\) => removeTab\(bt\.tabId\)\)/);
  assert.match(js, /type: 'dev_session_add_tab', tabId: activeTab\.id/);
  assert.match(js, /type: 'dev_session_remove_tab', tabId/);
  assert.match(js, /\$\('popupAddTab'\)\.addEventListener\('click', addCurrentTab\)/);
  assert.match(js, /t\('popup_state_active', \{[\s\S]*?count: Array\.isArray\(session\.tabs\) \? session\.tabs\.length : 1/);
});

test('完成并交给 Agent：弹窗提供入口、冻结后展示冻结态与清除按钮（队列计数，textContent）', () => {
  assert.match(html, /id="popupDone"[^>]*data-i18n="popup_done"/, '会话进行中要有「完成并交给 Agent」按钮');
  assert.match(html, /id="popupFrozenClear"[^>]*data-i18n="popup_frozen_clear"/, '冻结态要有清除按钮');
  assert.match(js, /type: 'dev_session_freeze'/, '完成按钮走 dev_session_freeze 消息');
  assert.match(js, /\$\('popupDone'\)\.addEventListener\('click', finishSession\)/);
  assert.match(js, /\$\('popupFrozenClear'\)\.addEventListener\('click', clearFrozen\)/);
  assert.match(js, /t\('popup_frozen_state', \{ count: frozenCount \}\)/, '冻结态按队列条数展示');
  assert.match(js, /frozen: Array\.isArray\(res\.frozen\) \? res\.frozen : \[\]/, '状态要保存后台返回的冻结快照队列');
  assert.match(js, /\$\('popupDone'\)\.hidden = !session/);
  assert.match(js, /\$\('popupFrozenClear'\)\.hidden = frozenCount === 0/);
  assert.match(js, /\$\('popupFrozenClear'\)\.disabled = busy/);
  assert.ok(!/popup_frozen_state[\s\S]{0,80}remainingMs/.test(js), '冻结快照没有 TTL，不应显示剩余时间');
});

test('只用 textContent 渲染页面 URL/状态等不可信数据，禁用 innerHTML/confirm', () => {
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(js), '不得用 HTML 注入方式渲染');
  assert.ok(!/(?<![.\w])confirm\(/.test(js), '不得使用浏览器 confirm()');
  assert.match(js, /textContent/, '渲染必须走 textContent');
});
