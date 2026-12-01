// 选项页：安装批准、脚本管理、连接状态、并发设置。
import { ScriptStore } from './store.js';

const api = globalThis.browser ?? globalThis.chrome;
const storage = {
  async get(keys) { return api.storage.local.get(keys); },
  async set(obj) { return api.storage.local.set(obj); },
  async remove(keys) { return api.storage.local.remove(keys); },
};
const store = new ScriptStore(storage);
const $ = (id) => document.getElementById(id);
let prepared = null;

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
  const scripts = await store.list();
  const tbody = $('scripts').querySelector('tbody');
  tbody.innerHTML = '';
  for (const s of scripts) {
    const tr = document.createElement('tr');
    for (const text of [s.id, s.matches.join(', '), s.entry, s.timeoutSeconds + 's']) {
      const td = document.createElement('td'); td.textContent = text; tr.appendChild(td);
    }
    const td = document.createElement('td');
    const btn = document.createElement('button');
    btn.textContent = '删除';
    btn.onclick = async () => {
      await store.remove(s.id);
      await api.runtime.sendMessage({ type: 'refresh' });
      refreshScripts();
    };
    td.appendChild(btn); tr.appendChild(td);
    tbody.appendChild(tr);
  }
}

$('file').addEventListener('change', async (ev) => {
  const file = ev.target.files[0];
  if (file) $('source').value = await file.text();
});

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
  $('approval').hidden = false;
});

$('approve').addEventListener('click', async () => {
  if (!prepared) return;
  const r = await store.install(prepared);
  await api.runtime.sendMessage({ type: 'refresh' });
  $('approval').hidden = true;
  $('installMsg').textContent = r.replacing ? `已更新 ${r.name}（重新批准）` : `已安装 ${r.name}`;
  prepared = null;
  refreshScripts();
});
$('reject').addEventListener('click', () => { $('approval').hidden = true; prepared = null; });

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

(async () => {
  const { concurrency = 4 } = await storage.get(['concurrency']);
  $('concurrency').value = concurrency;
  await checkSetup();
  const legacyResetAt = await store.takeLegacyResetNotice();
  if (legacyResetAt) $('installMsg').textContent = '检测到旧版本脚本数据（缺少命名空间标识），已按 1.0.0 之前的策略清空，请重新安装脚本。';
  await refreshScripts();
  await refreshStatus();
  setInterval(refreshStatus, 3000);
})();