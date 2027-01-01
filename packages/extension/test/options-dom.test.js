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
  const dynamic = ['tabScripts', 'tabTasks', 'tabDev', 'tabLog', 'tabSettings', 'panelScripts', 'panelTasks', 'panelDev', 'panelLog', 'panelSettings'];
  // 覆盖层的标题只做 aria-labelledby 的目标，不被 JS 读写
  const labelledBy = ['addTitle', 'approvalTitle', 'importTitle', 'historyTitle', 'trialTitle'];
  // 表单里的提交按钮由 form 的 submit 事件驱动，不需要单独绑定
  const formSubmit = ['emptyUrlGo'];
  const unused = [...htmlIds].filter((id) => !jsIds.has(id) && !dynamic.includes(id) && !labelledBy.includes(id) && !formSubmit.includes(id));
  assert.deepEqual(unused, [], `这些 id 没有任何引用，多半是漏接或忘了删：${unused.join(', ')}`);
});

test('覆盖层是模态：role=dialog + aria-modal + aria-labelledby', () => {
  for (const id of ['addOverlay', 'approvalOverlay', 'importOverlay', 'historyOverlay', 'trialOverlay']) {
    const block = new RegExp(`<div id="${id}"[\\s\\S]*?<div class="dialog[^"]*"([^>]*)>`).exec(html);
    assert.ok(block, `找不到 ${id} 的对话框`);
    assert.match(block[1], /role="dialog"/, `${id} 缺 role=dialog`);
    assert.match(block[1], /aria-modal="true"/, `${id} 缺 aria-modal`);
    assert.match(block[1], /aria-labelledby="/, `${id} 缺 aria-labelledby`);
  }
});

// 选项页会出现在 AMO/商店版本里，关于区的外链是用户找到源码、反馈渠道与隐私政策的入口。
// 扩展页面里同标签跳走会把选项页顶掉，所以外链必须新标签打开并带 noopener noreferrer。
test('设置页「关于」区链接到 GitHub 源码、问题反馈与隐私政策', () => {
  const about = /<h3 data-i18n="settings_about_title"><\/h3>([\s\S]*?)<\/section>/.exec(html);
  assert.ok(about, '找不到设置页关于区');
  const block = about[1];
  for (const url of ['https://github.com/libook/agentscript', 'https://github.com/libook/agentscript/issues']) {
    assert.ok(block.includes(`href="${url}"`), `关于区缺少链接 ${url}`);
  }
  assert.match(block, /id="aboutPrivacy"[^>]*href="https:\/\/github\.com\/libook\/agentscript\/blob\/master\/PRIVACY\.md"/);
  for (const m of block.matchAll(/<a\b[^>]*>/g)) {
    assert.match(m[0], /target="_blank"/, `外链 ${m[0]} 必须新标签打开`);
    assert.match(m[0], /rel="noopener noreferrer"/, `外链 ${m[0]} 必须带 noopener noreferrer`);
  }
  assert.match(js, /i18n\.lang === 'zh_CN' \? PRIVACY_ZH_URL : PRIVACY_EN_URL/, '隐私政策链接需随界面语言切换');
});

test('批准卡片默认聚焦「取消」而不是「批准」（回车误批是这里最贵的错误）', () => {
  assert.match(js, /openOverlay\(\$\('approvalOverlay'\), \{ focus: '#reject'/);
});

// ADR-0013：破坏性操作需要显式意图。静态写死的两个按钮必须初始 disabled，
// 并且由确认勾选的 change 事件来解锁——反过来（默认可用、点了才问）就等于没有护栏。
test('清空记录、清除凭据与清空排队：按钮初始禁用，且由确认勾选解锁', () => {
  for (const [button, checkbox] of [['clearLog', 'clearLogConfirm'], ['clearCredential', 'clearCredConfirm'], ['clearQueue', 'clearQueueConfirm']]) {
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

// 「配对管理」的镜像问题：动作型按钮点了之后，如果状态文字恰好一个字符都不变，
// 用户同样会以为按钮坏了。宿主停着时正是这种情况——状态本来就是「宿主已停止」，
// 重连后还是它，界面上什么都没动。所以点击后必须由按钮自己给出两段反馈：
// 先是"进行中"（换文案 + 禁用），再是"试过了、还是没起来"（状态行一句小字）。
test('「重新连接」点击后有两段可见反馈：进行中 + 结果', () => {
  assert.match(js, /^let reconnecting = false/m, '进行中标志要放模块级——状态区每 3 秒重绘，局部变量会被下一次重绘丢掉');
  assert.match(js, /t\('action_connecting'\)/, '进行中必须换按钮文案，否则和没点一样');
  assert.match(js, /\.disabled = busy/, '进行中必须禁用按钮，避免连点');
  assert.match(js, /await refreshStatus\(\);[^\n]*\n\s*reconnecting = false;/, '要等状态刷新回来再收掉进行中态，否则按钮先复原、结果后到，中间是空窗');
  assert.match(js, /reconnectedAt = Date\.now\(\)/, '结束后要记下时刻，供状态行显示结果');
  assert.match(js, /t\('status_retried'\)/, '结果要落在状态行，不能只让按钮闪一下');
  assert.match(js, /RECONNECT_NOTE_MS/, '结果小字必须会过期，不能一直挂着');
});

// 空状态三步引导的第 1 步（配对）打不打勾，取决于连接状态。这条依赖很容易漏：
// 页面启动时是先渲染脚本、后拿到状态的，而空状态只在"脚本列表重绘"时才算一遍，
// 于是脚本本来就为 0 的时候，引导会永远停在"请先配对"——明明早配对好了。
// 所以状态重绘必须顺带把空状态也算一遍。
test('状态变化要顺带重绘空状态引导（否则已配对也一直停在第 1 步）', () => {
  const body = /function renderStatus\(\) \{[\s\S]*?\n\}/.exec(js);
  assert.ok(body, '找不到 renderStatus');
  assert.match(body[0], /renderEmptyState\(\)/, 'renderStatus 里没重绘空状态，配对完成后引导不会前进');
  assert.match(js, /const paired = lastStatus && lastStatus\.state !== 'needs_pairing'/, '配对态的判据要在 lastStatus 缺失时按"未配对"处理，不能直接报错');
});

// 状态区的两个按钮是复用的 DOM 节点，**角色会随状态变**：未连接时左边是「复制命令」、
// 右边是「重新连接」；而自动重连会每几秒走一次 connecting。两件事一起埋了两个坑：
//  1）connecting 若用另一组按钮，界面就在两种布局间来回跳——复制命令消失、重新连接
//     从右边移到左边，看起来像"复制命令点多了把重新连接挤走了"；
//  2）「已复制」若用"先改文案、到点再改回来"的写法，那个定时器回来时按钮可能已经变成
//     「重新连接」了，于是把"复制命令"写进了重新连接按钮。
test('connecting 与未连接共用同一组按钮（自动重连时界面不许来回跳）', () => {
  assert.match(
    js,
    /\['offline_wait', 'host_stopped', 'connecting', 'idle'\]/,
    'connecting 必须和未连接走同一分支，否则复制命令会消失、重新连接会换位置',
  );
  assert.match(js, /const busy = reconnecting \|\| s\.state === 'connecting'/, '自动重连期间按钮必须自知"正在连"，不能看着像空闲');
});

test('「已复制」提示走状态重绘，不直接改按钮文案（改错按钮的根源）', () => {
  const code = js
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  assert.doesNotMatch(code, /primary\.textContent = t\('action_copied'\)/, '直接改按钮文案再定时改回来，按钮角色一变就写错地方');
  assert.match(js, /^let copiedAt = 0/m, '"已复制"要作为状态参与重绘，和 reconnecting 一样放模块级');
  assert.match(js, /copiedAt \? t\('action_copied'\) : t\('action_copy_cmd'\)/, '文案必须由状态推导，不能有两处各写一遍');
});

// 版本不兼容（ADR-0019）：凭据仍有效，所以不能把用户引向配对页/重新配对；
// 但自动重试之外要保留手动重试，并如实给出双方版本与规则。
test('版本不兼容状态：危险色、提示双方版本、保留手动重试、不显示配对按钮', () => {
  assert.match(
    js,
    /s\.state === 'rejected' \|\| s\.state === 'incompatible' \|\| s\.state === 'background_unavailable' \? 'danger'/,
    '不兼容要与 rejected 同用危险色',
  );
  const body = /function renderStatus\(\) \{[\s\S]*?\n\}/.exec(js);
  assert.ok(body, '找不到 renderStatus');
  const incompatibleAt = body[0].indexOf("} else if (s.state === 'incompatible')");
  const pairingAt = body[0].indexOf("} else if (s.state === 'needs_pairing' || s.state === 'rejected')");
  assert.ok(incompatibleAt > 0, '缺少 incompatible 状态分支');
  assert.ok(pairingAt > 0 && incompatibleAt < pairingAt, 'incompatible 分支必须在配对分支之前，否则会掉进「打开配对页」按钮');
  const branch = body[0].slice(incompatibleAt, pairingAt);
  assert.match(branch, /t\('status_hint_incompatible', \{[^}]*extensionVersion[^}]*hostVersion/, '提示必须带双方版本');
  assert.match(branch, /primary\.textContent = reconnectLabel\(\)/, '要保留手动重新连接');
  assert.doesNotMatch(branch, /openPair/, '凭据仍有效，不得出现打开配对页');
});

// 宿主未安装/未运行（ADR-0027）：扩展区分不了这两者，所以宿主不可达时状态区按平台
// 引导到 README 对应安装章节（受支持平台）或项目主页（不支持的平台），再给三步说明；
// 扩展本身不下载、不安装宿主，也不内置安装命令。
test('宿主不可达时状态区按平台引导到 README 安装章节或项目主页', () => {
  assert.match(html, /<div id="installGuide"[^>]*\bhidden\b/, '安装引导要初始隐藏，等状态确认不可达才显示');
  assert.match(html, new RegExp('id="installStep1"[^>]*></li>[\\s\\S]*?data-i18n="status_install_step2"[\\s\\S]*?data-i18n="status_install_step3"'), '三步说明要按顺序各占一行');
  assert.match(html, /<button id="statusDownload"[^>]*\bhidden\b/, '引导入口先隐藏，由状态重绘决定显示');
  assert.match(js, /\['idle', 'connecting', 'offline_wait', 'host_stopped'\]\.includes\(s\.state\)/, '宿主不可达（含重连中的过渡态）才显示安装引导，避免自动重连时反复闪烁');
  assert.match(js, /const supported = hostPlatform\.key !== null/, '要按当前系统是否受支持决定引导目标与文案');
  assert.match(js, /status_install_step1/, '支持平台文案要指向安装说明');
  assert.match(js, /status_install_unsupported/, '不支持平台要明说暂无官方安装包并指向项目页');
  assert.match(js, /status_install_download_guide/, '支持平台显示「打开安装说明」入口');
  assert.match(js, /status_install_download_project/, '不支持平台退到项目主页');
  assert.match(js, /api\.tabs\.create\(\{ url: supported \? docsUrl\(hostPlatform\.key\) : REPO_URL \}\)/, '点击入口在新标签页打开 README 或项目主页，扩展不自行下载');
});

test('平台识别用 runtime.getPlatformInfo，并按平台给出带完整路径的人工命令', () => {
  assert.match(js, /api\.runtime\.getPlatformInfo\(\)/, '优先用 getPlatformInfo 取 os/arch，别只靠 UA 嗅探');
  assert.match(js, /os === 'win' && arch === 'x86-64'/, 'Windows 只支持 x64');
  assert.match(js, /os === 'mac' && arch === 'arm64'/, 'macOS 只支持 Apple Silicon');
  assert.match(js, /os === 'linux' && \(arch === 'x86-64' \|\| arch === 'arm64'\)/, 'Linux 支持 x64 与 arm64');
  assert.match(js, /README_ANCHORS/, 'README 章节锚点要集中登记，跟文档标题保持一致');
  assert.match(js, /& "\$env:LOCALAPPDATA\\\\Programs\\\\AgentScript\\\\agentscript\.exe"/, 'Windows 命令给安装器落地的完整路径（PATH 里没有）');
  assert.match(js, /~\/\.local\/bin\/agentscript/, 'macOS/Linux 命令给 install.sh 的完整路径');
});

test('配对态改复制带完整路径的 pair 命令，不再打开无令牌的 /pair', () => {
  assert.doesNotMatch(js, /127\.0\.0\.1:19420\/pair/, '没有令牌的 /pair 页面是死路，不得再作为入口');
  assert.doesNotMatch(js, /action_open_pair/, '旧「打开配对页」文案与路径一并移除');
  assert.match(js, /primary\.textContent = copiedAt \? t\('action_copied'\) : t\('action_copy_pair_cmd'\)/, '配对按钮要给复制反馈');
  assert.match(js, /primary\.onclick = copyPairCmd/, '配对按钮复制 pair 命令');
  assert.match(js, /t\('status_hint_pairing', \{ command: pairCommand \}\)/, '配对提示要给出完整 pair 命令');
  assert.match(js, /const copyPairCmd = \(\) => copyText\(pairCommand\)/, '配对命令由平台前缀拼出');
});

// @match 原文对读者几乎不设防：`*://*/*` 和 `https://a.com/x/*` 都只是几个符号。
// 批准卡片的这一格如果只把模式原样列出来，用户就得自己逐字判断"这脚本能碰我多少东西"。
// ADR-0015 要求分三档呈现，其中「任意站点」必须显眼——它不是提醒，是警告。
test('批准卡片要判读 @match 范围，任意站点用危险色', () => {
  assert.match(js, /import \{[^}]*\bmatchScope\b[^}]*\} from '@agentscript\/core'/, '范围判读必须复用 core 的 matchScope，别在界面里另写一套');
  assert.match(js, /\['approval_meta_matches', scopeCell\(p\.matches\)\]/, '@match 那一格必须走 scopeCell，不能退回 p.matches.join');
  assert.match(js, /scope\.level === 'any'/, '任意站点要单独成一档');
  assert.match(js, /note\.className = 'hint danger'/, '任意站点不能用普通提示色');
  assert.match(js, /t\('approval_scope_any'\)/, '任意站点必须有一句话说明后果，不能只靠颜色');
  assert.match(js, /t\('approval_scope_multi'/, '跨多站点也要说出来');
  assert.match(html, /\.hint\.danger \{[^}]*--danger/, '缺 .hint.danger 样式：危险提示会退化成普通提示');
});

test('批准卡片展示 @exclude 与 @methods（非只读方法必须警告）', () => {
  assert.match(js, /\['approval_meta_excludes', excludesCell\(p\.excludes\)\]/);
  assert.match(js, /\['approval_meta_methods', methodsCell\(p\.methods\)\]/);
  assert.match(js, /WRITE_METHODS = new Set\(\['POST', 'PUT', 'PATCH', 'DELETE'\]\)/);
  assert.match(js, /t\('approval_methods_write_warn', \{ methods: writable\.join\(', '\) \}\)/);
  assert.match(js, /t\('approval_methods_readonly_note', \{ methods: list\.join\(', '\) \}\)/);
  assert.match(js, /t\('import_methods_write_summary'/);
  assert.match(js, /t\('import_excludes_summary'/);
  // 配置包导入真正落库时必须带上两个字段，否则审批看到的与执行时生效的不是一回事
  assert.match(js, /matches: e\.matches, excludes: e\.excludes, methods: e\.methods/);
});

// 多文件导入：文件选择框支持多选；明确选了本地文件就不再走粘贴编辑框。
test('添加脚本的文件选择支持多选，且选完文件直接解析（不填 textarea）', () => {
  assert.match(html, /<input type="file" id="file"[^>]*\bmultiple\b/, '#file 必须支持多选');
  assert.match(js, /files\.length === 1/, '单个文件应保留单脚本路径');
  assert.match(js, /store\.prepare\(source\)/, '单文件应直接解析并进批准卡片');
  assert.match(js, /parseScriptFiles\(files\)/, '多文件应逐文件解析成批量批准条目');
  assert.match(js, /openBatchApproval\('files', entries\)/, '多文件应进入批量批准列表');
  assert.doesNotMatch(js, /\$\('source'\)\.value = await files?\[0\]\.text\(\)/, '选文件后不应再往粘贴框里塞内容');
  assert.doesNotMatch(js, /\$\('source'\)\.value = await file\.text\(\)/, '选文件后不应再往粘贴框里塞内容');
});

// 单脚本批准卡片与批量批准列表行的审计内容同源：同一份元数据/契约/差异/源码。
test('批准卡片与批量列表共用同一套审计详情渲染', () => {
  assert.match(js, /function buildAuditDetails\(/, '必须抽出共享的审计详情渲染器');
  assert.match(js, /function renderApproval\(\)[\s\S]*?buildAuditDetails\(prepared, approvalOrigin, existingOverride\)/, '批准卡片必须复用 buildAuditDetails');
  assert.match(js, /audit\.appendChild\(buildAuditDetails\(entry\)\)/, '批量列表行必须复用 buildAuditDetails');
  assert.match(js, /import \{ markDuplicates, setEntrySelected, selectAllEntries, selectNoneEntries \} from '\.\/batch-approval\.js'/, '批量勾选规则必须走纯函数模块（可单测）');
  assert.match(js, /openBatchApproval\('pack', parsed\.entries, parsed\.settings \?\? \{\}\)/, '配置包导入必须走同一个批量批准入口');
  assert.match(js, /audit\.open = Boolean\(existing\)/, '覆盖行默认展开审计详情，新增行默认折叠');
  assert.match(js, /t\('import_badge_duplicate'\)/, '同批重复必须显示徽标');
  assert.match(html, /\.importEntry \.audit > summary/, '批量行的审计详情需要有可识别的展开样式');
});

// 覆盖已安装脚本时，配置包导入沿用包内启用状态；文件导入保留本机启停。
test('批量批准：配置包覆盖启用状态，文件导入保留本机启停', () => {
  assert.match(js, /importKind === 'pack' \? \{ enabled: e\.enabled \} : undefined/, '两种来源的启用状态语义必须区分');
  assert.match(js, /importKind === 'pack' && Number\.isInteger\(importSettings\?\.concurrency\)/, '并发设置只能由配置包导入应用');
});

// CLI 预填审批（`agentscript install <file>`）：卡片标明来源并显示文件名与大小；
// 草稿只存在后台内存（不落盘）且按 offerId 保留多份，连续推送不互相覆盖；每张卡片
// 带自己的 offerId 打开，批准/取消后只清除对应草稿；关闭对应标签页也清除。
test('CLI 预填审批：来源行展示文件名与大小，多份草稿按 offerId 互不覆盖', () => {
  const bg = fs.readFileSync(path.join(src, 'background.js'), 'utf8');
  assert.match(js, /approval_meta_source/, '批准卡片要标明来源');
  assert.match(js, /approval_source_cli/, '来源文案要区分本机 CLI 请求');
  assert.match(js, /fmtBytes\(origin\.size \?\? 0\)/, '来源行要显示文件大小');
  assert.match(js, /location\.hash === '#cli-install' \|\| location\.hash\.startsWith\('#cli-install='\)/, 'CLI 预填按带 offerId 的 hash 打开');
  assert.match(js, /type: 'get_cli_offer', offerId/, '选项页按 offerId 读取对应的待审草稿');
  assert.match(js, /function rejectApproval\(\)[\s\S]*?clearCliOffer\(approvalOrigin\)/, '取消审批要清除后台草稿');
  assert.match(js, /\$\('approve'\)\.addEventListener\('click'[\s\S]*?clearCliOffer\(approvalOrigin\)/, '批准后也要清除后台草稿');
  assert.doesNotMatch(js, /storage\.set\(\{ pendingCliOffer/, 'CLI 待审草稿不写 storage.local');
  assert.match(bg, /const pendingCliOffers = new Map\(\)/, '待审草稿按 offerId 存在后台内存，可同时保留多份');
  assert.match(bg, /pendingCliOffers\.set\(offerId, offer\)/, '每份草稿用它自己的 offerId 入表');
  assert.match(bg, /options\.html#cli-install=\$\{encodeURIComponent\(offerId\)\}/, '后台打开批准页面时带上对应 offerId');
  assert.match(bg, /store\.prepare\(source\)[\s\S]*?return \{ ok: false, error \}/, '解析失败直接返回错误不开卡');
  assert.match(bg, /error\.line = line/, '解析错误带行号');
  assert.match(bg, /case 'get_cli_offer'[\s\S]*?pendingCliOffers\.get\(offerId\)/, '选项页可按 offerId 精确读取待审草稿');
  assert.match(bg, /case 'clear_cli_offer'[\s\S]*?pendingCliOffers\.delete\(offerId\)/, '选项页可按 offerId 精确清除待审草稿');
  assert.match(bg, /offer\.tabId === tabId[\s\S]*?pendingCliOffers\.delete\(id\)/, '关闭批准标签页要清掉对应的待审草稿');
});

// 最小回滚（P0.6）：旧版本只在覆盖前留 1 份，选项页能看差异并「恢复」。
// 恢复必须是"载入编辑器 + 用户显式保存"，不能静默替换脚本库。
test('旧版本快照：仅覆盖后出现入口，预览差异，恢复只载入编辑器并要求显式保存', () => {
  assert.match(html, /id="historyOverlay"[\s\S]*?aria-labelledby="historyTitle"/, '旧版本预览必须是模态对话框');
  assert.match(html, /data-i18n="history_restore"/, '要有恢复按钮');
  assert.match(js, /Promise\.all\(\[store\.list\(\), store\.historyMap\(\)\]\)/, '列表刷新要同时取旧版本索引');
  assert.match(js, /if \(scriptHistory\[s\.id\]\)[\s\S]*?t\('row_history'\)[\s\S]*?openHistory\(s\.id\)/, '仅在有旧版本时显示入口');
  assert.match(js, /function buildHistoryDiff\(entry, current\)[\s\S]*?store\.prepare\(entry\.source\)[\s\S]*?buildSourceDiff\(entry\.source, current\.source\)/, '预览要展示元数据与源码差异');
  assert.match(js, /store\.getHistory\(id\)/, '从扩展本地存储读取旧版本');
  assert.match(js, /openOverlay\(\$\('historyOverlay'\), \{ focus: '#historyBack'/, '预览默认聚焦关闭而不是恢复');
  assert.match(js, /openEditor\(\{ id, source: entry\.source, baseline: current\.source \}\)/, '恢复只把旧源码载入编辑器，并以当前源码为脏检测基准');
  const restoreBlock = /\/\/ 旧版本预览：[\s\S]*?\$\('historyRestore'\)\.addEventListener\('click'[\s\S]*?\n\}\);/.exec(js);
  assert.ok(restoreBlock, '找不到旧版本恢复处理器');
  assert.doesNotMatch(restoreBlock[0], /store\.install\(|commitSave\(/, '恢复不能静默替换脚本库，必须走编辑器保存');
  assert.match(js, /function saveEditor\(\)[\s\S]*?commitSave\(/, '编辑器保存仍走 store.install（保存后当前源码成为新的旧版本）');
});

// 批量批准是一长串脚本的勾选页：复选框混在名称/徽标里时，一眼扫不出哪些选中了。
// 要求选择列独立成列、选中整行高亮；批量对话框也要给审计内容留出视野。
test('批量批准列表的复选框独占一列，选中状态整行可见', () => {
  assert.match(html, /<div class="dialog wide batch"[^>]*aria-labelledby="importTitle"/, '批量批准对话框要有独立的宽版尺寸');
  assert.match(html, /\.dialog\.batch \{[\s\S]*?display: flex; flex-direction: column/, '批量对话框要让列表区单独滚动');
  assert.match(html, /\.importEntry \{[\s\S]*?grid-template-columns: 2\.75rem minmax\(0, 1fr\)/, '每行是「选择列 + 内容区」两列');
  assert.match(html, /\.import-list \{[\s\S]*?grid-auto-rows: max-content/, '列表行按内容高度排布，展开的审计详情不能被压扁裁掉');
  assert.doesNotMatch(html, /\.importEntry \{[^}]*overflow: hidden/, '审批卡片不能裁切内容或定死高度');
  assert.match(html, /\.importEntry \.select \{[\s\S]*?border-right/, '选择列要有分隔线，视觉上独占一列');
  assert.match(html, /\.importEntry\.selected \{[^}]*--accent-weak/, '选中行要有整行高亮');
  assert.match(js, /select\.className = 'select'/, '复选框要包在独立的选择列里');
  assert.match(js, /wrap\.append\(select, body\)/, '选择列与内容区必须分别挂进行容器');
  assert.match(js, /e\.wrap\.classList\.toggle\('selected', e\.selected\)/, '全选/取消全选也要同步选中高亮');
});

// 任务标签页（ADR-0020）：排队中可直接取消；执行中取消必须先看副作用提示并勾选确认；
// 清空排队是危险操作，沿用确认勾选解锁（上面已由护栏覆盖初始禁用与解锁）。
test('任务标签页：独立标签与面板、执行中取消行内确认、清空排队确认勾选', () => {
  assert.match(html, /id="tabTasks"[^>]*aria-controls="panelTasks"[^>]*data-tab="tasks"/, '任务标签必须控制自己的面板');
  assert.match(html, /id="panelTasks"[^>]*role="tabpanel"[^>]*aria-labelledby="tabTasks"/, '任务面板要带正确的可访问性关联');
  assert.match(js, /const TABS = \['scripts', 'tasks', 'dev', 'log', 'settings'\]/, '任务页与开发会话页必须加入标签切换');
  assert.match(js, /if \(name === 'tasks'\) refreshTasks\(\{ force: true \}\)/, '切到任务页要立刻刷新');
  assert.match(js, /if \(running\) \{\s*confirmingTaskId = task\.id;/, '执行中取消必须先展开行内确认');
  assert.match(js, /t\('task_cancel_running_text'\)/, '行内确认必须写明副作用可能已发生');
  assert.match(js, /yes\.disabled = !cb\.checked/, '确认取消按钮要由勾选解锁');
  assert.match(js, /if \(!cb\.checked\) return;/, '点击确认取消时必须再校验勾选');
  assert.match(html, /<button id="clearQueue"[^>]*\bdisabled\b[^>]*aria-disabled="true"/, '清空排队按钮必须初始禁用');
});

// 编辑器试跑（P1.4，议题 #19）：用未保存内容走后台同一引擎，不写库、不写调用记录，
// 结果与诊断只显示在模态里；页面 HTML/console 等不可信内容必须用 textContent 渲染。
test('编辑器试跑：按钮/模态齐全，经后台试跑消息执行，不写库，诊断用 textContent 渲染', () => {
  assert.match(html, /<button id="trialScript"[^>]*data-i18n="editor_trial"/, '编辑器头部要有试跑按钮');
  assert.match(html, /id="trialOverlay"[\s\S]*?aria-labelledby="trialTitle"/, '试跑模态要有可访问性标题');
  assert.match(html, /id="trialParams"/, '试跑要有参数输入');
  assert.match(js, /api\.runtime\.sendMessage\(\{ type: 'editor_trial_run', id, source, params: checked\.params \}\)/, '试跑要把当前源码与参数发给后台');
  assert.match(js, /api\.runtime\.sendMessage\(\{ type: 'editor_trial_cancel', id \}\)/, '关闭或取消时要中止后台试跑');
  assert.match(js, /editorView\.state\.doc\.toString\(\)/, '试跑必须用编辑器当前内容（含未保存修改）');
  const trialCode = js.slice(js.indexOf('// ---------- 编辑器试跑'));
  const trialEnd = trialCode.indexOf('// ---------- 启动');
  const trial = trialCode.slice(0, trialEnd);
  assert.doesNotMatch(trial, /store\.install\(|store\.remove\(|refreshScripts\(|commitSave\(/, '试跑不得写入脚本库或刷新列表');
  assert.doesNotMatch(trial, /innerHTML/, '诊断内容是不可信数据，不得使用 innerHTML');
  assert.match(trial, /\.textContent =/, '诊断内容必须经 textContent 写入');
  assert.match(trial, /JSON\.parse\(raw\)/, '参数在本地解析并提示非法 JSON');
  assert.match(trial, /trial_params_not_object/, '参数必须是 JSON 对象');
  assert.match(js, /function closeTrial\(\)[\s\S]*?openOverlay\(\$\('editorOverlay'\), \{ focus: '#trialScript', onEscape: closeEditor \}\)/, '关闭试跑后恢复编辑器模态语义');
});


// 开发会话（P2.2，议题 #17 / ADR-0028）：独立标签与状态面板；只能查看/停止/清空，不能开启会话。
test('开发会话标签页：独立标签与面板、默认按钮禁用、面板不提供开启入口', () => {
  assert.match(html, /id="tabDev"[^>]*aria-controls="panelDev"[^>]*data-tab="dev"/, '开发会话标签必须控制自己的面板');
  assert.match(html, /id="panelDev"[^>]*role="tabpanel"[^>]*aria-labelledby="tabDev"/, '开发会话面板要带正确的可访问性关联');
  assert.match(js, /if \(name === 'dev'\) refreshDev\(\)/, '切到开发会话页要立刻刷新');
  for (const id of ['devDone', 'devStop', 'devClear', 'devFrozenClear']) {
    const tag = new RegExp(`<button id="${id}"[^>]*>`).exec(html);
    assert.ok(tag, `找不到 #${id}`);
    assert.match(tag[0], /\bdisabled\b/, `#${id} 必须初始禁用`);
    assert.match(tag[0], /aria-disabled="true"/, `#${id} 必须同时带 aria-disabled`);
  }
  assert.match(js, /\$\('devStop'\)\.addEventListener\('click', \(\) => endDevSession\('dev_session_stop'\)\)/, '停止按钮必须走后台消息');
  assert.match(js, /\$\('devClear'\)\.addEventListener\('click', stopAndClearDev\)/, '停止并清空按钮先停会话再清队列');
  assert.match(js, /async function stopAndClearDev\(\)[\s\S]*?endDevSession\('dev_session_stop'\)[\s\S]*?endDevSession\('dev_session_clear'\)/, '停止并清空的两步顺序');
  assert.match(js, /\$\('devStop'\)\.setAttribute\('aria-disabled', String\(!session\)\)/, '停用状态要同步 aria-disabled，否则读屏与自动化仍视为禁用');
  assert.match(js, /\$\('devClear'\)\.setAttribute\('aria-disabled', String\(!session\)\)/, '停用状态要同步 aria-disabled');
  assert.match(js, /\$\('devDone'\)\.addEventListener\('click', freezeDevSession\)/, '完成按钮走冻结消息');
  assert.match(js, /type: 'dev_session_freeze'/, '冻结走 dev_session_freeze 后台消息');
  assert.match(js, /\$\('devDone'\)\.setAttribute\('aria-disabled', String\(!session\)\)/, '完成按钮同步 aria-disabled');
  assert.match(js, /\$\('devFrozenClear'\)\.addEventListener\('click', \(\) => endDevSession\('dev_session_clear'\)\)/, '冻结队列清除走清空消息');
  assert.match(js, /\$\('devFrozenClear'\)\.setAttribute\('aria-disabled', String\(frozenCount === 0\)\)/, '冻结清除按钮同步 aria-disabled');
  assert.match(js, /dev_panel_frozen/, '冻结态展示队列条数');
  assert.match(js, /t\('dev_panel_active', \{ count: tabCount, remaining: fmtDevClock\(session\.remainingMs\) \}\)/, '活跃态展示绑定标签数与剩余时间');
  assert.match(js, /frozen: Array\.isArray\(res\.frozen\) \? res\.frozen : \[\]/, '面板状态要保存后台返回的冻结快照队列');
  assert.match(js, /\$\('devFrozenInfo'\)\.textContent = frozen\.map\(\(f\) => t\('dev_frozen_item', \{[\s\S]*?id: f\.snapshotId/, '冻结队列逐条展示');
  assert.match(js, /\$\('devFrozenInfo'\)\.hidden = frozenCount === 0/, '无冻结快照时隐藏队列信息');
  assert.match(html, /id="devExclude"[^>]*>[\s\S]*?id="devExcludeSave"[^>]*data-i18n="dev_exclude_save"/, '排除列表编辑与保存入口');
  assert.match(js, /async function loadDevExcludes\(\)[\s\S]*?api\.storage\.local\.get\(\['devExclude'\]\)/, '排除列表从 storage.local 读取');
  assert.match(js, /async function saveDevExcludes\(\)[\s\S]*?api\.storage\.local\.set\(\{ devExclude: list \}\)/, '排除列表按行去重保存');
  assert.match(js, /\$\('devExcludeSave'\)\.addEventListener\('click', saveDevExcludes\)/);
  assert.match(js, /type: 'approval_done'/, '批准/拒绝后通知后台关闭审批标签');
  assert.ok(!/dev_session_start/.test(js), '选项页不能开启开发会话（只有用户手势的弹窗能开启）');
  const devBlock = js.slice(js.indexOf('// ---------- 开发会话'), js.indexOf('// ---------- 启动 ----------'));
  assert.match(html, /id="devNetGuide"/, '开发会话面板要有网络观测授权引导');
  assert.match(html, /<button id="devGrantNet"[^>]*data-i18n="net_grant"/, '开发会话面板要有「授权网络观测」按钮');
  assert.match(html, /<button id="devReloadExt"[^>]*data-i18n="net_reload"/, '开发会话面板要有「重新加载扩展」按钮');
  assert.match(devBlock, /permissions\.request\(\{ permissions: \['webRequest'\] \}\)/, '按钮点击时申请 webRequest 可选权限');
  assert.match(js, /\$\('devGrantNet'\)\.addEventListener\('click', grantDevNet\)/, '授权按钮必须绑定点击处理器');
  assert.match(js, /\$\('devReloadExt'\)\.addEventListener\('click', reloadDevExtension\)/, '重载按钮必须绑定点击处理器');
  assert.match(devBlock, /net_guide_unauthorized/, '未授权时面板要说明如何授权');
  assert.match(devBlock, /net_guide_reload/, '已授权待重载时面板要说明如何生效');
  assert.match(devBlock, /netPendingReload/, '面板要读取后台返回的待重载状态');
  assert.match(js, /api\.runtime\.reload\(\)/, '重载按钮调用扩展重载 API');
  assert.ok(!/innerHTML/.test(devBlock), '状态面板渲染不得使用 innerHTML');
  assert.match(devBlock, /capture\.storageFailed/, '面板要显示存储写入失败提示');
  assert.match(devBlock, /dev_capture_storage_full/);
  assert.match(devBlock, /l2Status === 'failed'/);
  assert.match(devBlock, /dev_capture_l2_failed/);
  assert.match(devBlock, /capture: res\.capture \?\? null/, '面板状态要保存后台返回的采集状态');
});

// 脚本更新地址（ADR-0033）：手动检查更新、全部检查（并发 2）、结果只放内存。
test('脚本行与「全部检查」：仅带可用更新地址的脚本有入口，结果行内显示', () => {
  assert.match(html, /<button id="updateAll" hidden><\/button>/, '「全部检查」要先隐藏，由列表渲染决定是否出现');
  assert.match(js, /import \{ checkUpdate, updateUrlOf \} from '\.\/update-check\.js'/);
  assert.match(js, /const updateUrl = updateUrlOf\(s\);[\s\S]*?if \(updateUrl\) \{[\s\S]*?t\('row_check_update'\)/, '检查按钮只在有可用更新地址时出现');
  assert.match(js, /line\.className = `update-status\$\{view\.tone \? ` \$\{view\.tone\}` : ''\}`/, '行内状态区');
  assert.match(js, /line\.textContent = view\.text/);
  assert.match(js, /updateState\.status === 'renamed' && !scripts\.some\(\(x\) => x\.id === updateState\.result\.toId\)/, '改名更新在目标标识冲突时不提供入口');
  assert.match(js, /const CHECK_CONCURRENCY = 2;/);
  assert.match(js, /\$\('updateAll'\)\.addEventListener\('click', \(\) => \{ checkAllUpdates\(\); \}\)/, '「全部检查」按钮必须绑定处理器');
  assert.match(js, /function renderUpdateAllButton\(\)[\s\S]*?const checkable = scripts\.some\(\(s\) => updateUrlOf\(s\)\)[\s\S]*?btn\.hidden = !checkable[\s\S]*?btn\.disabled = checkingAll/, '无可用更新地址时隐藏，进行中禁用');
  assert.match(js, /Math\.min\(CHECK_CONCURRENCY, ids\.length\)/);
});

test('检查结果只放内存：不写 storage，刷新即清空', () => {
  assert.match(js, /^let updateStates = new Map\(\);/m);
  const block = js.slice(js.indexOf('// ---------- 更新检查'), js.indexOf('function scriptRow(s)'));
  assert.ok(block.length > 500, '找不到更新检查代码段');
  assert.doesNotMatch(block, /storage\.(set|local)|localStorage|sessionStorage/, '检查结果不得落盘');
});

test('更新批准卡片：同标识覆盖改叫「批准更新」，更新入口提示替换本地改动，差异以旧脚本为基准', () => {
  assert.match(html, /<p id="approvalUpdateHint" class="hint warn" hidden><\/p>/);
  assert.match(js, /function isUpdateMode\(\)[\s\S]*?approvalOrigin\?\.kind === 'update' \|\| scripts\.some\(\(s\) => s\.id === prepared\.id\)/, '所有同标识覆盖场景都按更新呈现');
  assert.match(js, /t\('approval_title_update'\)/);
  assert.match(js, /t\('approval_approve_update'\)/);
  assert.match(js, /t\('approval_update_replace_hint'\)/);
  assert.match(js, /\['approval_meta_update_url', p\.updateUrl \|\| t\('approval_none'\)\]/);
  assert.match(js, /\['approval_meta_version'[^\n]*\n\s*\['approval_meta_update_url'/, '元数据表要列出更新地址');
  assert.match(js, /const existingOverride = approvalOrigin\?\.kind === 'update' \? approvalOrigin\.existing : null/);
  assert.match(js, /buildAuditDetails\(prepared, approvalOrigin, existingOverride\)/);
  assert.match(js, /t\('approval_diff_title_old'\)/, '改名更新时差异标题写「与旧脚本的差异」');
});

test('改名更新走批准卡片：默认保留旧脚本，勾选才删除；目标标识已存在则不给批准', () => {
  assert.match(html, /<div id="approvalRename"[^>]*hidden>[\s\S]*?<input type="checkbox" id="approvalRenameRemove">[\s\S]*?id="approvalRenameRemoveLabel"/, '改名提示与复选框默认隐藏，未勾选');
  assert.match(js, /\$\('approvalRenameRemove'\)\.checked = false;/, '每次打开批准卡片都要清掉上次的勾选');
  assert.match(js, /function approvalRenameInfo\(\)[\s\S]*?approvalOrigin\?\.kind !== 'update'[\s\S]*?from: approvalOrigin\.existing\.id, to: prepared\.id/);
  assert.match(js, /t\('approval_rename_banner', \{ from: rename\.from, to: rename\.to \}\)/);
  assert.match(js, /t\('approval_rename_remove_label', \{ id: rename\.from \}\)/);
  assert.match(js, /\$\('approvalRenameRemove'\)\.addEventListener\('change', syncApprovalPresentation\)/, '按钮文案必须随勾选变化');
  assert.match(js, /t\('approval_approve_rename_remove'\)[\s\S]*?t\('approval_approve_rename_keep'\)/);
  assert.match(js, /const removeId = rename && \$\('approvalRenameRemove'\)\.checked \? rename\.from : undefined;/);
  assert.match(js, /store\.install\(prepared, removeId \? \{ removeId \} : \{\}\)/, '只有勾选才把旧脚本一并删掉');
  assert.match(js, /if \(rename && scripts\.some\(\(s\) => s\.id === rename\.to\)\)[\s\S]*?update_identity_conflict/, '目标标识已存在时拒绝批准');
  assert.match(js, /if \(next\.id !== existing\.id && scripts\.some\(\(s\) => s\.id === next\.id\)\)/, '从更新入口打开时就拦住冲突');
});
