// 选项页：安装批准、脚本管理、连接状态、并发设置。
import { ScriptStore } from './store.js';
import { groupScripts, formatSubtitle } from './library.js';
import { NEW_SCRIPT_SKELETON, isRename, exportFileName } from './editor.js';
import { diffLines, toHunks, metaDiff, versionUnchanged } from './diff.js';
import { buildPack, packFileName, parsePack, FORMAT_VERSION } from './config-pack.js';
import { InvocationLog, logFileName } from './invocation-log.js';
import { EditorView, basicSetup } from 'codemirror';
import { javascript } from '@codemirror/lang-javascript';

const api = globalThis.browser ?? globalThis.chrome;
const storage = {
  async get(keys) { return api.storage.local.get(keys); },
  async set(obj) { return api.storage.local.set(obj); },
  async remove(keys) { return api.storage.local.remove(keys); },
};
const store = new ScriptStore(storage);
const $ = (id) => document.getElementById(id);
let prepared = null;
let pendingFilled = false; // 输入框里的内容是不是直达安装塞进来的（决定拒绝时该不该清空）
let scripts = []; // 最近一次读取的脚本库快照，供渲染与搜索过滤
let editorView = null; // CodeMirror 实例（复用，避免每次打开重建）
let editingId = null;  // 正在编辑的标识；null 表示新建

async function refreshStatus() {
  try {
    const r = await api.runtime.sendMessage({ type: 'status' });
    const el = $('conn');
    el.textContent = { online: '已连接', connecting: '连接中…', offline_wait: '等待重连（宿主未启动？运行任意 agentscript 命令拉起）', host_stopped: '宿主已停止（下次 CLI 调用会自动启动）', needs_pairing: '未配对：运行 agentscript pair 并打开链接', rejected: '凭据失效，请重新配对', idle: '未启动' }[r.state] ?? r.state;
    el.className = r.state === 'online' ? 'online' : 'offline';
    $('queue').textContent = String(r.queue?.length ?? 0);
  } catch { $('conn').textContent = '后台不可用'; }
}

async function refreshScripts() {
  scripts = await store.list();
  renderScripts();
}

// 分组渲染（票 09）：组按命名空间字母序、未分组置底；组内按名称字母序。
// 全部用 textContent 拼装——脚本元数据是外部内容，不能进 innerHTML。
function renderScripts() {
  const container = $('groups');
  container.textContent = '';
  const groups = groupScripts(scripts, $('search').value);
  for (const g of groups) {
    const details = document.createElement('details');
    details.className = 'group';
    details.open = true; // 默认全部展开
    const summary = document.createElement('summary');
    summary.textContent = g.label;
    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = ` · ${g.items.length}`;
    summary.appendChild(count);
    details.appendChild(summary);
    for (const s of g.items) details.appendChild(scriptRow(s));
    container.appendChild(details);
  }
  $('emptyHint').hidden = scripts.length > 0;
  $('scriptCount').textContent = scripts.length ? `（${scripts.length}）` : '';
}

function scriptRow(s) {
  const row = document.createElement('div');
  row.className = 'row' + (s.enabled === false ? ' disabled' : '');

  const main = document.createElement('div');
  main.className = 'main';
  const title = document.createElement('div');
  title.className = 'title';
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = s.name;
  title.appendChild(name);
  if (s.visible === true) {
    const b = document.createElement('span');
    b.className = 'badge on';
    b.textContent = '@visible';
    b.title = '执行时会在前台打开页面';
    title.appendChild(b);
  }
  if (s.enabled === false) {
    const b = document.createElement('span');
    b.className = 'badge';
    b.textContent = '已停用';
    title.appendChild(b);
  }
  main.appendChild(title);

  const sub = formatSubtitle(s);
  if (sub) {
    const el = document.createElement('div');
    el.className = 'sub';
    el.textContent = sub;
    el.title = sub; // 截断后悬停看全文
    main.appendChild(el);
  }
  const site = document.createElement('div');
  site.className = 'site';
  site.textContent = s.matches.join(', ');
  site.title = s.matches.join(', ');
  main.appendChild(site);
  row.appendChild(main);

  const edit = document.createElement('button');
  edit.className = 'small';
  edit.textContent = '编辑';
  edit.onclick = () => openEditor({ id: s.id, source: s.source });
  row.appendChild(edit);

  // 启用/停用：停用即从能力清单消失，但仍留在库里
  const toggle = document.createElement('label');
  toggle.className = 'toggle';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = s.enabled !== false;
  cb.onchange = async () => {
    await store.setEnabled(s.id, cb.checked);
    await api.runtime.sendMessage({ type: 'refresh' });
    await refreshScripts();
  };
  toggle.append(cb, document.createTextNode('启用'));
  row.appendChild(toggle);

  // 删除：行内二次确认，避免误点
  const del = document.createElement('button');
  del.className = 'small danger';
  del.textContent = '删除';
  del.onclick = () => {
    const original = del.textContent;
    del.textContent = '确认删除';
    del.disabled = true;
    const cancel = document.createElement('button');
    cancel.className = 'small';
    cancel.textContent = '取消';
    cancel.onclick = () => { cancel.remove(); del.disabled = false; del.textContent = original; };
    del.replaceWith(del, cancel); // 保持顺序：确认删除 取消
    const timer = setTimeout(() => { cancel.remove(); del.disabled = false; del.textContent = original; }, 5000);
    del.onclick = async () => {
      clearTimeout(timer);
      await store.remove(s.id);
      await api.runtime.sendMessage({ type: 'refresh' });
      await refreshScripts();
    };
  };
  row.appendChild(del);
  return row;
}

$('search').addEventListener('input', renderScripts);

// ---- 编辑器（票 10）：保存即生效，只校验格式，不走批准（ADR-0006）----
function mountEditor(text) {
  if (!editorView) {
    editorView = new EditorView({ doc: text, extensions: [basicSetup, javascript()], parent: $('editorHost') });
  } else {
    editorView.dispatch({ changes: { from: 0, to: editorView.state.doc.length, insert: text } });
  }
}

function openEditor({ id, source }) {
  editingId = id ?? null;
  $('editorTitle').textContent = editingId ? `编辑 ${editingId}` : '新建脚本';
  $('editorHint').textContent = editingId
    ? '保存即生效，不需要重新批准——这是你自己的笔。保存时会校验格式。'
    : '从骨架开始写。保存时会校验格式，不通过则不入库。';
  $('editorError').hidden = true;
  $('editorSection').hidden = false;
  mountEditor(source);
  $('editorSection').scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function closeEditor() {
  editingId = null;
  $('editorSection').hidden = true;
}

function editorError(message) {
  const el = $('editorError');
  el.textContent = message;
  el.hidden = false;
}

$('newScript').addEventListener('click', () => openEditor({ source: NEW_SCRIPT_SKELETON }));
$('cancelEdit').addEventListener('click', closeEditor);

$('saveScript').addEventListener('click', async () => {
  const source = editorView.state.doc.toString();
  let preparedScript;
  try {
    preparedScript = store.prepare(source);
  } catch (e) {
    editorError(`解析失败：${e.message}`);
    return;
  }
  // 标识变了 = 换了身份，不是改内容。删旧建新必须过用户这一关，否则库里会留下
  // 一个永远不会再被调用的旧脚本。
  if (isRename(editingId, preparedScript.id)) {
    if (!confirm(`标识从 ${editingId} 改为 ${preparedScript.id}，将删除旧脚本并新建，继续？`)) return;
    await store.remove(editingId);
  }
  const r = await store.install(preparedScript);
  await api.runtime.sendMessage({ type: 'refresh' });
  $('installMsg').textContent = r.replacing ? `已更新 ${r.id}` : `已保存 ${r.id}`;
  closeEditor();
  await refreshScripts();
});

$('exportScript').addEventListener('click', () => {
  const source = editorView.state.doc.toString();
  if (!source.trim()) return;
  let name = 'script';
  try { name = store.prepare(source).name; } catch { /* 源码不合法也允许导出，用兜底名 */ }
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = exportFileName(name);
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$('file').addEventListener('change', async (ev) => {
  const file = ev.target.files[0];
  if (file) {
    $('source').value = await file.text();
    pendingFilled = false; // 内容换成用户自己选的了，拒绝时不该连它一起清
  }
});
// 用户一动手改，输入框就不再"属于"那次直达安装了
$('source').addEventListener('input', () => { pendingFilled = false; });

$('parse').addEventListener('click', () => {
  $('installMsg').textContent = '';
  try {
    prepared = store.prepare($('source').value);
  } catch (e) {
    $('approval').hidden = true;
    $('installMsg').textContent = '解析失败：' + e.message;
    return;
  }
  const rows = [
    ['名称', prepared.name], ['描述', prepared.description || '（无）'], ['版本', prepared.version || '（无）'],
    ['匹配站点', prepared.matches.join(', ')], ['入口模板', prepared.entry],
    ['超时', prepared.timeoutSeconds + ' 秒'],
    ['参数契约', JSON.stringify(prepared.contract.params)],
    ['返回契约', prepared.contract.returns ? JSON.stringify(prepared.contract.returns) : '（未声明）'],
  ];
  const table = $('approvalTable');
  table.innerHTML = '';
  for (const [k, v] of rows) {
    const tr = document.createElement('tr');
    const th = document.createElement('th'); th.textContent = k;
    const td = document.createElement('td'); td.textContent = v;
    tr.append(th, td); table.appendChild(tr);
  }
  $('visibleWarn').hidden = !prepared.visible;
  $('approvalCode').textContent = prepared.source;
  // 覆盖安装才显示差异；全新安装没有"旧版本"可比（票 11）
  const area = $('diffArea');
  area.textContent = '';
  const existing = scripts.find((s) => s.id === prepared.id);
  if (existing) area.appendChild(buildDiffArea(existing, prepared));
  $('approval').hidden = false;
});

// 覆盖安装的差异视图：元数据逐项对比在上（@match 变化高亮），脚本体用行级 diff。
// 返回节点而不是写进固定容器——导入配置包时每一行都要嵌一份（票 13）。
function buildDiffArea(existing, next) {
  const area = document.createElement('div');

  const heading = document.createElement('h4');
  heading.textContent = '与已安装版本的差异';
  area.appendChild(heading);

  const table = document.createElement('table');
  table.className = 'metaDiff';
  const head = document.createElement('tr');
  for (const label of ['项', '原值', '新值']) {
    const th = document.createElement('th');
    th.textContent = label;
    head.appendChild(th);
  }
  table.appendChild(head);
  const changes = metaDiff(existing, next);
  for (const d of changes) {
    const tr = document.createElement('tr');
    if (d.important) tr.className = 'important';
    for (const text of [d.label, d.from, d.to]) {
      const td = document.createElement('td');
      td.textContent = text === '' ? '（空）' : text;
      tr.appendChild(td);
    }
    table.appendChild(tr);
  }
  if (changes.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 3;
    td.textContent = '元数据无变化';
    tr.appendChild(td);
    table.appendChild(tr);
  }
  area.appendChild(table);

  if (versionUnchanged(existing, next)) {
    const note = document.createElement('p');
    note.className = 'muted';
    note.textContent = '版本号未变，但源码已改动。';
    area.appendChild(note);
  }

  const host = document.createElement('div');
  host.className = 'diff';
  const hunks = toHunks(diffLines(existing.source, next.source));
  if (hunks.length === 0) host.textContent = '源码完全相同（元数据或格式可能有变化）';
  for (const hunk of hunks) {
    if (hunk.type === 'fold') {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.className = 'diff-fold';
      summary.textContent = `⋯ ${hunk.lines.length} 行未变更`;
      details.appendChild(summary);
      for (const line of hunk.lines) details.appendChild(diffLine(line));
      host.appendChild(details);
      continue;
    }
    for (const line of hunk.lines) host.appendChild(diffLine(line));
  }
  area.appendChild(host);
  return area;
}

function diffLine(line) {
  const row = document.createElement('div');
  row.className = `diff-line ${line.type}`;
  for (const no of [line.oldNo, line.newNo]) {
    const span = document.createElement('span');
    span.className = 'ln';
    span.textContent = no ?? '';
    row.appendChild(span);
  }
  const text = document.createElement('span');
  text.textContent = (line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ') + line.text;
  row.appendChild(text);
  return row;
}

$('approve').addEventListener('click', async () => {
  if (!prepared) return;
  const r = await store.install(prepared);
  await storage.remove(['pendingInstall']);
  pendingFilled = false;
  await api.runtime.sendMessage({ type: 'refresh' });
  $('approval').hidden = true;
  $('installMsg').textContent = r.replacing ? `已更新 ${r.id}（重新批准）` : `已安装 ${r.id}`;
  prepared = null;
  refreshScripts();
});
$('reject').addEventListener('click', async () => {
  $('approval').hidden = true;
  prepared = null;
  // 拒绝就是拒绝。不清 pendingInstall 的话，下次带 #install 打开选项页会把刚被
  // 拒掉的源码原样填回来、又自动进批准流程——用户以为点了取消，其实只是延后。
  await storage.remove(['pendingInstall']);
  if (pendingFilled) {
    $('source').value = ''; // 只有直达安装塞进来的内容才清；自己粘进来改到一半的不动
    pendingFilled = false;
  }
  $('installMsg').textContent = '';
});

$('reconnect').addEventListener('click', async () => {
  await api.runtime.sendMessage({ type: 'reconnect' });
  setTimeout(refreshStatus, 500);
});
$('openPair').addEventListener('click', () => {
  api.tabs.create({ url: 'http://127.0.0.1:19420/pair' });
});

$('saveConcurrency').addEventListener('click', async () => {
  const n = Number($('concurrency').value);
  if (Number.isInteger(n) && n >= 1 && n <= 64) {
    await storage.set({ concurrency: n });
    await api.runtime.sendMessage({ type: 'refresh' });
  }
});

// ---- 调用记录（票 15 / ADR-0010）----
// 只读：写入在后台（Service Worker）里排队，选项页直接改会和追加撞车。
const log = new InvocationLog(storage);
const LOG_PAGE = 200;
const STATUS_TEXT = { ok: '成功', UNKNOWN: '结果未知' };
const knownStatuses = new Set(['ok', 'UNKNOWN']);
let logLimit = LOG_PAGE;
let lastLogSig = '';

const fmtTime = (ts) => {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

function fmtDuration(ms) {
  if (ms == null) return '—';
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

// 被拒收的超限结果动辄上百万字节，原始数字读不出量级
function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// 参数列：截断过就显示前缀并标省略号，脱敏过就明说"未记录"——不能让人把
// "没记参数"读成"这次调用没带参数"。
function paramsSummary(r) {
  if (r.paramsRedacted) return '（按规定未记录参数）';
  if (r.paramsTruncated !== undefined) return r.paramsTruncated + '…';
  if (r.params === undefined) return '—';
  try { return JSON.stringify(r.params); } catch { return '—'; }
}

function statusOptionLabel(s) { return STATUS_TEXT[s] ?? s; }

function syncStatusOptions() {
  const sel = $('logStatus');
  const current = sel.value;
  if (current) knownStatuses.add(current);
  const all = [...knownStatuses].sort((a, b) => {
    const rank = (s) => (s === 'ok' ? 0 : s === 'UNKNOWN' ? 1 : 2);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  const sig = all.join(',');
  if (sel.dataset.sig === sig) return;
  sel.textContent = '';
  const head = document.createElement('option');
  head.value = '';
  head.textContent = '全部状态';
  sel.appendChild(head);
  for (const s of all) {
    const o = document.createElement('option');
    o.value = s;
    o.textContent = statusOptionLabel(s);
    sel.appendChild(o);
  }
  sel.dataset.sig = sig;
  sel.value = all.includes(current) ? current : '';
}

async function refreshLog({ force = false } = {}) {
  const capability = $('logSearch').value.trim();
  const status = $('logStatus').value;
  let r;
  try { r = await log.list({ capability, status, limit: logLimit }); }
  catch { $('logHint').textContent = '读取记录失败'; return; }

  const newest = r.records[0];
  // 数据没变就不重绘：3 秒一次轮询，重绘会打断正在看的行与悬停提示
  const sig = [r.total, r.matched, newest?.id, newest?.status, newest?.durationMs, capability, status, logLimit].join('|');
  if (!force && sig === lastLogSig) return;
  lastLogSig = sig;

  for (const rec of r.records) knownStatuses.add(rec.status);
  syncStatusOptions();

  $('logCount').textContent = r.total ? `（共 ${r.total} 条）` : '';
  const bits = [`保留最近 30 天或 1000 条，先到先淘汰`];
  if (r.total && r.matched !== r.total) bits.push(`筛出 ${r.matched} 条`);
  if (r.droppedCount) bits.push(`已因容量淘汰 ${r.droppedCount} 条`);
  $('logHint').textContent = bits.join('　·　');

  const tbody = $('logRows');
  tbody.textContent = '';
  for (const rec of r.records) tbody.appendChild(logRow(rec));
  $('logEmpty').hidden = r.total > 0;
  $('moreLog').hidden = r.matched <= r.records.length;
  $('moreLog').textContent = `再显示 ${LOG_PAGE} 条`;
}

function logRow(rec) {
  const tr = document.createElement('tr');
  if (rec.status === 'UNKNOWN') tr.className = 'unknown';

  const time = document.createElement('td');
  time.className = 'time';
  time.textContent = fmtTime(rec.at);
  if (rec.executor) time.title = `执行器：${rec.executor}`;

  const cap = document.createElement('td');
  cap.textContent = rec.capability || rec.name || '—';
  if (rec.name && rec.capability && rec.capability !== rec.name) cap.title = rec.name;
  if (rec.version) {
    const v = document.createElement('span');
    v.className = 'badge';
    v.textContent = rec.version;
    cap.append(' ', v);
  }
  if (rec.id) cap.title = [cap.title, `调用 ${rec.id}`].filter(Boolean).join('　');

  const params = document.createElement('td');
  params.className = 'params';
  const summary = paramsSummary(rec);
  params.textContent = summary;
  params.title = summary;

  const status = document.createElement('td');
  const st = document.createElement('span');
  st.className = rec.status === 'ok' ? 'st-ok' : rec.status === 'UNKNOWN' ? 'st-unknown' : 'st-err';
  st.textContent = statusOptionLabel(rec.status);
  if (rec.status === 'UNKNOWN') st.title = '调用跑起来了但结果没回来（扩展被中断或宿主放弃等待）——副作用可能已发生，需要人工确认';
  status.appendChild(st);
  if (rec.resultBytes != null) {
    const bytes = document.createElement('span');
    bytes.className = 'muted';
    bytes.textContent = ' · ' + formatBytes(rec.resultBytes);
    status.appendChild(bytes);
  }

  const dur = document.createElement('td');
  dur.className = 'time';
  dur.textContent = fmtDuration(rec.durationMs);

  tr.append(time, cap, params, status, dur);
  return tr;
}

$('logSearch').addEventListener('input', () => { logLimit = LOG_PAGE; refreshLog({ force: true }); });
$('logStatus').addEventListener('change', () => { logLimit = LOG_PAGE; refreshLog({ force: true }); });
$('moreLog').addEventListener('click', () => { logLimit += LOG_PAGE; refreshLog({ force: true }); });

$('exportLog').addEventListener('click', async () => {
  const text = await log.exportJsonl({
    capability: $('logSearch').value.trim(),
    status: $('logStatus').value,
  });
  if (!text) { $('logMsg').textContent = '没有可导出的记录'; return; }
  const url = URL.createObjectURL(new Blob([text], { type: 'application/x-ndjson' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = logFileName();
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  $('logMsg').textContent = `已导出 ${text.trimEnd().split('\n').length} 条（JSONL：一行一条，可直接用 jq 读）`;
});

$('clearLog').addEventListener('click', async () => {
  if (!confirm('清空本机全部调用记录？导出的文件不受影响，此操作不可撤销。')) return;
  await api.runtime.sendMessage({ type: 'log_clear' });
  $('logMsg').textContent = '已清空';
  logLimit = LOG_PAGE;
  await refreshLog({ force: true });
});

$('logParams').addEventListener('change', async () => {
  await storage.set({ logParams: $('logParams').checked });
  $('logMsg').textContent = $('logParams').checked ? '之后的调用将记录参数' : '之后的新调用不再记录参数（已有记录不变）';
});

window.addEventListener('focus', () => refreshLog());

// 浏览器用户脚本 API（userScripts）可用性探测：这是平台的注入能力，与 AgentScript 脚本格式无关。
// Chrome 需 Allow User Scripts / 开发者模式；Firefox 为 optional permission，运行时请求。
async function checkSetup() {
  try {
    const us = api.userScripts;
    if (!us) throw new Error('no api');
    await us.getScripts();
  } catch {
    // Firefox：userScripts 是 optional permission，尝试运行时请求
    if (api.permissions?.request) {
      try {
        const granted = await api.permissions.request({ permissions: ['userScripts'] });
        if (granted) { $('setupHint').hidden = true; return; }
      } catch {}
    }
    const hint = $('setupHint');
    hint.hidden = false;
    hint.textContent = '浏览器的用户脚本 API（userScripts）不可用——这是执行器需要的平台能力，与脚本格式无关。Chrome/Edge 138+：扩展详情页开启「允许用户脚本」；旧版本：开启开发者模式。Firefox：在扩展权限中允许用户脚本。';
  }
}

// ---- 配置包（票 13）：导出全部源码与启用状态；导入时逐条或批量批准 ----
let importEntries = [];
let importSettings = {};

$('exportPack').addEventListener('click', async () => {
  const { concurrency = 4 } = await storage.get(['concurrency']);
  const pack = buildPack(await store.list(), { concurrency });
  const url = URL.createObjectURL(new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = packFileName();
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  $('packMsg').textContent = `已导出 ${pack.scripts.length} 个脚本`;
});

$('packFile').addEventListener('change', async (ev) => {
  const file = ev.target.files[0];
  ev.target.value = ''; // 允许连续选同一个文件
  if (!file) return;
  const parsed = parsePack(await file.text());
  if (!parsed.ok) {
    $('packMsg').textContent = parsed.reason === 'unsupported-version'
      ? `配置包格式版本 ${parsed.got ?? '未知'} 不受支持（当前只认 ${FORMAT_VERSION}）`
      : '不是合法的配置包（JSON 解析失败或结构不对）';
    return;
  }
  importSettings = parsed.settings ?? {};
  // 默认全不勾选：批量批准必须是显式动作，不能是导入的默认结果
  importEntries = parsed.entries.map((e) => ({ ...e, selected: false }));
  $('packMsg').textContent = '';
  renderImportList();
});

function renderImportList() {
  $('importArea').hidden = false;
  const host = $('importList');
  host.textContent = '';
  const bad = importEntries.filter((e) => e.error).length;
  $('importSummary').textContent = `包内 ${importEntries.length} 个脚本`
    + (bad ? `，其中 ${bad} 个无法解析（已标红，不参与批准）` : '')
    + '。默认全不勾选——勾选谁就批准谁，批准后才进能力清单。';
  for (const entry of importEntries) host.appendChild(importRow(entry));
  updateApproveButton();
}

function importRow(entry) {
  const wrap = document.createElement('div');
  wrap.className = 'importEntry' + (entry.error ? ' bad' : '');

  const head = document.createElement('div');
  head.className = 'head';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.disabled = Boolean(entry.error);
  cb.checked = entry.selected;
  cb.onchange = () => { entry.selected = cb.checked; updateApproveButton(); };
  entry.checkbox = cb;
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = entry.error ? `第 ${entry.index + 1} 项（无法解析）` : entry.id;
  head.append(cb, name);
  if (!entry.error) {
    const existing = scripts.find((s) => s.id === entry.id);
    const tag = document.createElement('span');
    tag.className = 'badge';
    tag.textContent = existing ? '覆盖' : '新增';
    head.appendChild(tag);
    if (entry.enabled === false) {
      const off = document.createElement('span');
      off.className = 'badge';
      off.textContent = '导入后停用';
      head.appendChild(off);
    }
  }
  wrap.appendChild(head);

  const detail = document.createElement('div');
  detail.className = 'detail';
  if (entry.error) {
    const p = document.createElement('p');
    p.className = 'warn';
    p.textContent = entry.error;
    detail.appendChild(p);
  } else {
    const existing = scripts.find((s) => s.id === entry.id);
    if (existing) {
      detail.appendChild(buildDiffArea(existing, entry));
    } else {
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = [entry.description || '（无描述）', entry.matches.join(', ')].join(' · ');
      detail.appendChild(p);
    }
  }
  wrap.appendChild(detail);
  return wrap;
}

function updateApproveButton() {
  const n = importEntries.filter((e) => e.selected && !e.error).length;
  const btn = $('approveSelected');
  btn.textContent = `批准选中（${n}）`; // 数量写在按钮上，误点也点不出"我批准了 N 个"
  btn.disabled = n === 0;
}

function cancelImport() {
  importEntries = [];
  importSettings = {};
  $('importArea').hidden = true;
  $('importList').textContent = '';
}

$('selectAll').addEventListener('click', () => {
  for (const e of importEntries) { if (!e.error) { e.selected = true; e.checkbox.checked = true; } }
  updateApproveButton();
});
$('selectNone').addEventListener('click', () => {
  for (const e of importEntries) { e.selected = false; e.checkbox.checked = false; }
  updateApproveButton();
});
$('cancelImport').addEventListener('click', cancelImport);

$('approveSelected').addEventListener('click', async () => {
  const chosen = importEntries.filter((e) => e.selected && !e.error);
  if (chosen.length === 0) return;
  for (const e of chosen) {
    await store.install({
      id: e.id, namespace: e.namespace, name: e.name, description: e.description,
      version: e.version, matches: e.matches, entry: e.entry,
      timeoutSeconds: e.timeoutSeconds, visible: e.visible, contract: e.contract, source: e.source,
    }, { enabled: e.enabled }); // 导入覆盖本机状态（导出带状态、导入覆盖）
  }
  if (Number.isInteger(importSettings?.concurrency)) {
    await storage.set({ concurrency: importSettings.concurrency });
    $('concurrency').value = importSettings.concurrency;
  }
  await api.runtime.sendMessage({ type: 'refresh' });
  $('packMsg').textContent = `已批准并安装 ${chosen.length} 个脚本`;
  cancelImport();
  await refreshScripts();
});

(async () => {
  const { concurrency = 4, logParams = true } = await storage.get(['concurrency', 'logParams']);
  $('concurrency').value = concurrency;
  $('logParams').checked = logParams !== false;
  await checkSetup();
  const legacyResetAt = await store.takeLegacyResetNotice();
  if (legacyResetAt) $('installMsg').textContent = '检测到旧版本脚本数据（缺少命名空间标识），已按 1.0.0 之前的策略清空，请重新安装脚本。';
  await refreshScripts();
  await refreshStatus();
  await refreshLog({ force: true });
  setInterval(refreshStatus, 3000);
  setInterval(() => refreshLog(), 3000); // 数据变了才重绘（见 refreshLog 的签名判断）

  // 直达安装（ADR-0009）：横幅按钮打开的页面带 #install，取出后台暂存的源码直接进批准流程
  if (location.hash === '#install') {
    const { pendingInstall } = await storage.get(['pendingInstall']);
    if (pendingInstall?.source) {
      $('source').value = pendingInstall.source;
      pendingFilled = true;
      $('parse').click();
    }
  }
})();