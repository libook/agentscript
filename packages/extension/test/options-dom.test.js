// 选项页的 DOM 接缝护栏。
//
// options.html 与 options.js 是两份各自手写的东西，靠 id 粘在一起。重写其中一份时
// 最容易出的错不是崩溃，而是"某个按钮还在，点了没反应"——JS 拿不到节点，$() 返回
// null，赋值静默抛在事件处理器里，只有真机点到才看得见。
//
// 这里钉三件事：id 双向对得上、模态框有可访问性属性、破坏性按钮默认不可用。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const html = fs.readFileSync(path.join(src, 'options.html'), 'utf8');
const js = fs.readFileSync(path.join(src, 'options.js'), 'utf8');

const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
const jsIds = new Set([...js.matchAll(/\$\('([A-Za-z0-9_]+)'\)/g)].map((m) => m[1]));

test('options.js 引用的每个 id 都在 options.html 里（否则那个控件点了没反应）', () => {
  assert.ok(jsIds.size >= 60, `只扫到 ${jsIds.size} 个 id，扫描方式可能失效了`);
  const missing = [...jsIds].filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, [], `HTML 里没有这些 id：${missing.join(', ')}`);
});

test('options.html 的每个 id 都被用到（动态拼接的 tab/panel 除外）', () => {
  // 这两组由 tabEl()/panelEl() 按名字拼出来，不会以字面量出现在 $() 里
  const dynamic = ['tabScripts', 'tabLog', 'tabSettings', 'panelScripts', 'panelLog', 'panelSettings'];
  // 覆盖层的标题只做 aria-labelledby 的目标，不被 JS 读写
  const labelledBy = ['addTitle', 'approvalTitle', 'importTitle'];
  // 表单里的提交按钮由 form 的 submit 事件驱动，不需要单独绑定
  const formSubmit = ['emptyUrlGo'];
  const unused = [...htmlIds].filter((id) => !jsIds.has(id) && !dynamic.includes(id) && !labelledBy.includes(id) && !formSubmit.includes(id));
  assert.deepEqual(unused, [], `这些 id 没有任何引用，多半是漏接或忘了删：${unused.join(', ')}`);
});

test('覆盖层是模态：role=dialog + aria-modal + aria-labelledby', () => {
  for (const id of ['addOverlay', 'approvalOverlay', 'importOverlay']) {
    const block = new RegExp(`<div id="${id}"[\\s\\S]*?<div class="dialog[^"]*"([^>]*)>`).exec(html);
    assert.ok(block, `找不到 ${id} 的对话框`);
    assert.match(block[1], /role="dialog"/, `${id} 缺 role=dialog`);
    assert.match(block[1], /aria-modal="true"/, `${id} 缺 aria-modal`);
    assert.match(block[1], /aria-labelledby="/, `${id} 缺 aria-labelledby`);
  }
});

test('批准卡片默认聚焦「取消」而不是「批准」（回车误批是这里最贵的错误）', () => {
  assert.match(js, /openOverlay\(\$\('approvalOverlay'\), \{ focus: '#reject'/);
});

// ADR-0013：破坏性操作需要显式意图。静态写死的两个按钮必须初始 disabled，
// 并且由确认勾选的 change 事件来解锁——反过来（默认可用、点了才问）就等于没有护栏。
test('清空记录与清除凭据：按钮初始禁用，且由确认勾选解锁', () => {
  for (const [button, checkbox] of [['clearLog', 'clearLogConfirm'], ['clearCredential', 'clearCredConfirm']]) {
    const tag = new RegExp(`<button id="${button}"[^>]*>`).exec(html);
    assert.ok(tag, `找不到按钮 #${button}`);
    assert.match(tag[0], /\bdisabled\b/, `#${button} 必须初始 disabled`);
    assert.match(tag[0], /aria-disabled="true"/, `#${button} 必须同时带 aria-disabled`);
    assert.ok(
      new RegExp(`\\$\\('${checkbox}'\\)\\.addEventListener\\('change'`).test(js),
      `#${checkbox} 必须有 change 处理器来解锁 #${button}`,
    );
    assert.ok(
      new RegExp(`\\$\\('${button}'\\)\\.disabled = !e\\.target\\.checked`).test(js),
      `#${button} 的可用状态必须完全由勾选决定`,
    );
  }
});

test('每行的删除按钮同样由确认勾选解锁，且点击时再校验一次', () => {
  assert.match(js, /del\.disabled = true/, '删除按钮必须初始禁用');
  assert.match(js, /if \(!confirmCb\.checked\) return;/, '点击时必须再校验勾选，不能只靠 disabled');
});

// ADR-0013 明确否决了"二次确认弹窗"（会被习惯化，且把后果藏进一个不看字的对话框）。
// 浏览器原生 confirm() 在选项页里就是这种东西——它是全局的、样子由浏览器定、
// 也无法被键盘流与读屏流程验证。编辑器里的两个不可逆动作（放弃未保存改动、
// 改标识导致删旧脚本）现在走内联确认条，这里钉住"不许再退回去"。
test('选项页不使用浏览器 confirm()（改用内联确认条）', () => {
  // 先剥掉注释：否则连"不用 confirm()"这句说明本身都会被算成违规
  const code = js
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  const hits = [...code.matchAll(/(?<![.\w])confirm\(/g)].map((m) => m[0]);
  assert.deepEqual(hits, [], '出现了 confirm() 调用：不可逆动作要改用 #editorConfirm 内联确认条');
});

test('编辑器的内联确认条：按钮初始禁用，由勾选解锁，点了才执行', () => {
  const tag = /<button id="editorConfirmYes"[^>]*>/.exec(html);
  assert.ok(tag, '找不到 #editorConfirmYes');
  assert.match(tag[0], /\bdisabled\b/);
  assert.match(tag[0], /aria-disabled="true"/);
  assert.match(js, /\$\('editorConfirmCb'\)\.addEventListener\('change'/, '勾选必须解锁按钮');
  assert.match(js, /if \(!\$\('editorConfirmCb'\)\.checked \|\| !confirmAction\) return;/, '点击时必须再校验勾选');
});

// 导航型按钮的坑：selectTab 在已选中时是幂等的，用户在目标页再点一次就没有任何反应，
// 只会以为按钮坏了。而光靠 scrollIntoView + focus() 也不够——页面不长时滚动幅度看不出来，
// focus() 在鼠标点击后通常还不触发 :focus-visible。所以必须有第三个、看得见的反馈。
test('「配对管理」在已处于设置页时也有可见反馈（高亮目标区块）', () => {
  assert.match(js, /classList\.add\('located'\)/, '滚动之后要给目标区块加高亮，否则等于没反应');
  assert.match(js, /locatedTimer = setTimeout/, '高亮必须有定时器收掉');
  assert.match(js, /^let locatedTimer/m, '定时器要声明在模块级——状态区每 3 秒重绘，放函数里会丢引用、高亮不消失');
  assert.match(html, /\.settings-section\.located\s*\{[^}]*outline:/, '高亮用 outline（不占布局，不出跳）');
  assert.match(html, /id="pairingSection"/, '高亮目标必须是配对管理整节');
});
