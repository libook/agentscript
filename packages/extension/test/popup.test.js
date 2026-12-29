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

test('开发会话统计行与空标签页开始（ADR-0032）', () => {
  assert.match(html, /id="popupStats"/, '弹窗要有统计行元素');
  assert.match(js, /popup_stats/, '统计行走 i18n 文案');
  assert.match(js, /\$\('popupStart'\)\.disabled = busy \|\| !activeTab;/, '非 http(s) 标签页也允许开始（等待导航）');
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

// ADR-0031：弹窗默认是通用状态与入口，开发会话折叠在底部。
test('弹窗默认展示宿主连接状态、当前页匹配脚本与「打开选项页」，内容顺序固定', () => {
  for (const id of ['popupVersion', 'popupStatusArea', 'popupStatusText', 'popupStatusMeta', 'popupPageScripts', 'popupPageEmpty', 'popupPageDisabled', 'popupOpenOptions']) {
    assert.ok(htmlIds.has(id), `popup.html 缺少 #${id}`);
  }
  const idxStatus = html.indexOf('id="popupStatusArea"');
  const idxPage = html.indexOf('id="popupPageScripts"');
  const idxOptions = html.indexOf('id="popupOpenOptions"');
  const idxDev = html.indexOf('id="popupDevToggle"');
  assert.ok(idxStatus > 0 && idxStatus < idxPage && idxPage < idxOptions && idxOptions < idxDev, '顺序应为：状态 → 当前页脚本 → 打开选项页 → 开发会话');
  assert.match(html, /id="popupOpenOptions"[^>]*class="[^"]*primary[^"]*"[^>]*data-i18n="popup_open_options"/, '「打开选项页」是主按钮');
  assert.match(html, /data-i18n="popup_title"/, '标题走本地化');
  assert.match(js, /type: 'status'/, '弹窗要读取宿主连接状态');
  assert.match(js, /status_meta_online/, '在线时展示执行器与在途数');
  assert.match(js, /renderStatus\(\)/, '要渲染宿主连接状态');
  assert.match(js, /data-tone|dataset\.tone/, '状态圆点按状态 tone 着色');
  assert.match(js, /\(\) => api\.runtime\.openOptionsPage\(\)|openOptionsPage\(\)/, '打开选项页按钮调用 openOptionsPage');
});

test('当前页脚本概览只读：匹配 http(s) 页面的已启用脚本，最多 5 个并提示禁用数', () => {
  assert.match(js, /matchPageScripts\(scripts, activeTab\.url/, '按当前标签页 URL 匹配脚本');
  assert.match(js, /POPUP_MATCH_LIMIT/, '最多展示固定条数');
  assert.match(js, /popup_page_more/, '超出部分提示还有 N 个');
  assert.match(js, /popup_page_disabled/, '匹配但已禁用的脚本要注明数量');
  assert.match(js, /popup_page_none_enabled/, '只有禁用脚本匹配时不能误报没有匹配');
  assert.match(js, /popup_page_unsupported/, '非 http(s) 页面说明不适用');
  assert.match(js, /popup_page_empty/, '没有任何匹配时说明当前页没有匹配脚本');
  assert.match(js, /storage\.get\(\['scripts'\]\)/, '从本地脚本库只读读取已安装脚本');
  assert.ok(!/setEnabled|removeScript/.test(js), '弹窗不提供脚本启用/禁用或删除操作');
});

test('弹窗打开时仅在 idle/offline_wait/host_stopped 触发一次立即重连', () => {
  assert.match(js, /shouldAutoReconnect\(hostStatus\.state\)/, '复用自动重连状态判定');
  assert.match(js, /initialStatusFetched/, '只对首次状态读取触发，不能随轮询反复重连');
  assert.match(js, /type: 'reconnect'/, '立即连接走与选项页相同的 reconnect 消息');
  assert.ok(!/type: 'reconnect'/.test(js.slice(js.indexOf('function startSession'))), '会话操作里不得触发重连');
});

test('开发会话折叠区：空闲默认折叠可手动展开；活跃或冻结队列非空时保持展开且不可折叠', () => {
  assert.match(html, /id="popupDevToggle"[^>]*aria-expanded="false"[^>]*aria-controls="popupDevPanel"/, '折叠按钮初始收起');
  assert.match(html, /id="popupDevPanel"[^>]*hidden/, '开发会话面板初始隐藏');
  assert.match(js, /devSectionView\(\{ session, frozenCount, manualOpen: devManualOpen \}\)/, '展开规则由纯逻辑决定');
  assert.match(js, /toggle\.setAttribute\('aria-expanded', String\(dev\.expanded\)\)/, '同步 aria-expanded');
  assert.match(js, /if \(dev\.mustExpand\) toggle\.setAttribute\('aria-disabled', 'true'\)/, '强制展开时不可折叠');
  assert.match(js, /\$\('popupDevChevron'\)\.hidden = dev\.mustExpand/, '强制展开时隐藏折叠箭头');
  assert.match(js, /\$\('popupDevToggle'\)\.addEventListener\('click', toggleDevSection\)/, '折叠按钮绑定点击处理器');
  assert.match(js, /function toggleDevSection\(\)[\s\S]*?if \(dev\.mustExpand\) return;[\s\S]*?devManualOpen = !devManualOpen;/, '强制展开时点击不折叠，空闲时本次打开内可切换');
  assert.match(js, /devManualOpen = false/, '手动展开不持久化，每次打开重新开始');
  assert.match(js, /\$\('popupDevSummary'\)\.textContent = devSummaryText\(session, frozenCount\)/, '折叠区标题行显示会话/冻结摘要');
});
