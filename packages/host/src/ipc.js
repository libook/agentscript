// CLI 与宿主的本地 IPC：HTTP over 127.0.0.1，与 WebSocket 同端口。
// 仅回环 + 随机 IPC 令牌（stateDir/ipc-token，CLI 与宿主同用户可读）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function ensureIpcToken(stateDir) {
  const file = path.join(stateDir, 'ipc-token');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const token = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(file, token, { mode: 0o600 });
  return token;
}

// 挂到 createDaemon 返回的 http server 上（在 daemon.js 内调用）
export function handleIpcRequest(req, res, url, daemon, ipcToken) {
  if (req.headers['x-agentscript-ipc'] !== ipcToken) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: { code: 'SYSTEM', message: 'IPC 令牌无效' } }));
    return true;
  }
  const reply = (obj) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  const replyBodyError = (e) => reply({ ok: false, error: { code: 'SYSTEM', message: String(e.message ?? e) } });
  if (url.pathname === '/ipc/stop' && req.method === 'POST') {
    // 先应答再关：优雅期在后台跑，CLI 不必等满 10 秒
    reply({ ok: true, result: daemon.requestStop() });
    return true;
  }
  if (url.pathname === '/ipc/list' && req.method === 'GET') {
    // 搜索就是清单的过滤（ADR-0014）：关键词走查询串，多个关键词 AND。
    daemon.capabilityList({
      full: url.searchParams.get('full') === 'true',
      keywords: url.searchParams.getAll('q'),
    }).then(reply).catch(replyBodyError);
    return true;
  }
  if (url.pathname === '/ipc/describe' && req.method === 'POST') {
    // 逐项返回：顶层仍是 ok（宿主答上来了），单项成败在数组里。
    readBody(req).then(async (body) => {
      reply({ ok: true, result: await daemon.describeCapabilities(body.ids ?? []) });
    }).catch(replyBodyError);
    return true;
  }
  if (url.pathname === '/ipc/status' && req.method === 'GET') {
    reply({ ok: true, result: daemon.status() });
    return true;
  }
  // 任务视图与取消是观察/收尾性质：宿主停止过程中仍可用，故放在 isStopping 拦截之前
  if (url.pathname === '/ipc/tasks' && req.method === 'GET') {
    reply({ ok: true, result: daemon.tasks({ browser: url.searchParams.get('browser') || undefined }) });
    return true;
  }
  if (url.pathname === '/ipc/cancel' && req.method === 'POST') {
    readBody(req).then(async (body) => {
      if (body.queued === true) {
        reply({ ok: true, result: daemon.cancelQueued({ browser: body.browser || undefined }) });
        return;
      }
      const ids = Array.isArray(body.ids) ? body.ids : [];
      reply({ ok: true, result: await daemon.cancelInvocations(ids) });
    }).catch(replyBodyError);
    return true;
  }
  // 停止过程中不再接新活：这些调用根本没派发，给一个能安全重试的码（ADR-0008）
  if (daemon.isStopping?.()) {
    reply({ ok: false, error: { code: 'HOST_STOPPING', message: '宿主正在停止，调用未执行，可安全重试（下一条实际命令会自动重新拉起）' } });
    return true;
  }
  if (url.pathname === '/ipc/pair' && req.method === 'POST') {
    const token = daemon.createPairToken();
    reply({ ok: true, result: { url: daemon.pairUrl(token), expiresInMinutes: 5 } });
    return true;
  }
  if (url.pathname === '/ipc/unpair' && req.method === 'POST') {
    readBody(req).then((body) => {
      const removed = daemon.unpair(body.name);
      // 名字打错不是系统故障：给 SYSTEM 会把 Agent 引去翻 daemon.log
      const known = daemon.status().map((e) => e.name);
      const hint = known.length ? `可用：${known.join(', ')}` : '尚未配对任何浏览器';
      reply(removed
        ? { ok: true, result: { unpaired: body.name } }
        : { ok: false, error: { code: 'EXECUTOR_NOT_FOUND', message: `没有名为 ${body.name} 的配对，${hint}` } });
    }).catch(replyBodyError);
    return true;
  }
  if (url.pathname === '/ipc/run' && req.method === 'POST') {
    readBody(req).then(async (body) => {
      const r = await daemon.runCapability(body.name, body.params ?? {}, body.browser);
      reply(r);
    }).catch(replyBodyError);
    return true;
  }
  if (url.pathname === '/ipc/concurrency' && req.method === 'POST') {
    readBody(req).then((body) => {
      const ok = daemon.setConcurrency(body.name, body.concurrency);
      reply(ok ? { ok: true, result: true } : { ok: false, error: { code: 'SYSTEM', message: '执行器不存在' } });
    }).catch(replyBodyError);
    return true;
  }
  return false;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let aborted = false;
    req.on('data', (c) => {
      data += c;
      if (data.length > 4 * 1024 * 1024) { aborted = true; req.destroy(); reject(new Error('请求体过大')); }
    });
    req.on('end', () => { if (!aborted) { try { resolve(JSON.parse(data || '{}')); } catch (e) { reject(e); } } });
    req.on('error', reject);
  });
}