// 宿主守护进程：WebSocket 通道 + 配对 + 调用路由 + 并发调度。
// 决策依据：docs/adr/0001（无契约缓存）、0002（通道/配对/重连/宽限）。
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { WebSocketServer } from 'ws';
import {
  DEFAULT_PORT, HOST_VERSION, RESULT_LIMIT_BYTES, DEFAULT_CONCURRENCY,
  OFFLINE_GRACE_MS, PAIR_TOKEN_TTL_MS, SHUTDOWN_GRACE_MS, CANCEL_CONFIRM_MS,
  INVOCATION_CANCELLED_QUEUED_MESSAGE,
  isVersionCompatible, versionIncompatibleReason,
} from './protocol.js';
import { pairPageHtml } from './pair-page.js';
import { ensureIpcToken, handleIpcRequest } from './ipc.js';
import { capabilityMatchesQuery, capabilityId } from '@agentscript/core';

const EXTENSION_ORIGIN_RE = /^(chrome-extension|moz-extension|safari-web-extension):\/\/[a-z0-9-]+$/i;

export function defaultStateDir() {
  return path.join(os.homedir(), '.agentscript');
}

// ---- 能力视图（ADR-0014）----
// 清单只要判断所需的最小信息：标识 + 描述；契约要调用所需的全部信息，
// 但**不含站点匹配**——那是执行器与审批者的字段，不进调用方视野。
const capId = (c) => c.id ?? capabilityId(c.namespace ?? null, c.name);

const briefView = (c) => ({ id: capId(c), description: c.description ?? '' });

const fullView = (c) => ({
  id: capId(c),
  description: c.description ?? '',
  contract: c.contract,
  entry: c.entry,
  timeoutSeconds: c.timeoutSeconds,
  visible: c.visible === true,
  version: c.version ?? '',
});

// 同一能力可能装在多个执行器上。投影之后行里没有浏览器字段，重复行看起来就是同一条，
// 所以按 id 去重；`run` 不带 --browser 时本来也是取第一个。
function dedupeById(caps) {
  const seen = new Set();
  const out = [];
  for (const c of caps) {
    const id = capId(c);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(c);
  }
  return out;
}

// 搜索就是清单的过滤：多词 AND、大小写折叠的子串、范围是 id 与描述、保持原顺序。
// 不做相关性排序——排序规则本身会变成调用方需要学习的隐藏知识。
function filterCapabilities(caps, keywords) {
  const terms = (keywords ?? []).map((k) => String(k).toLowerCase()).filter(Boolean);
  if (terms.length === 0) return caps;
  return caps.filter((c) => {
    const hay = `${capId(c)}\n${c.description ?? ''}`.toLowerCase();
    return terms.every((term) => hay.includes(term));
  });
}

// 三种"点不到"的情形各有各的下一步，措辞只在这里写一次，`run` 与 `describe` 共用。
// "有执行器离线"必须说出来：否则"没有这个能力"会把 Agent 推向"去装一个"，
// 而实际只差把浏览器唤醒（ADR-0007）。
function notFoundError(query, anyOffline) {
  return { code: 'CAPABILITY_NOT_FOUND', message: `没有已连接执行器提供能力 ${query}${anyOffline ? '（有执行器离线）' : ''}` };
}
function disabledError(caps) {
  const ids = [...new Set(caps.map(capId))];
  return { code: 'CAPABILITY_NOT_FOUND', message: `能力 ${ids.join('、')} 已停用，可在扩展选项页重新启用后调用` };
}
function ambiguousError(query, ids) {
  return { code: 'AMBIGUOUS_CAPABILITY', message: `短名 ${query} 对应多个能力：${ids.join('、')}，请用完整标识（命名空间/名称）指定` };
}

// 版本不兼容（ADR-0019）：要能清楚告诉 Agent「不要重试，去更新」，而不是混进离线/不存在。
function incompatibleError(executor) {
  return {
    code: 'EXECUTOR_INCOMPATIBLE',
    message: executor?.incompatibleReason
      ?? versionIncompatibleReason(executor?.extensionVersion ?? '', HOST_VERSION),
  };
}

function newExecutorRecord(rec) {
  return {
    name: rec.name, browser: rec.browser, online: false, ws: null,
    concurrency: DEFAULT_CONCURRENCY, running: 0, queue: [],
    extensionVersion: '', compatible: null, incompatibleReason: null,
  };
}

// describe 是逐项的：一个标识打错只影响那一项，其余照常返回。

function describeOne(query, { caps, allCaps, anyOffline, incompatible }) {
  const q = String(query ?? '');
  const hits = caps.filter((c) => capabilityMatchesQuery(c, q));
  if (hits.length === 0) {
    // "被停用"和"不存在"对 Agent 的行动建议正好相反（去选项页启用 vs 去装一个）
    const off = allCaps.filter((c) => c.enabled === false && capabilityMatchesQuery(c, q));
    if (off.length) return { id: q, ok: false, error: disabledError(off) };
    if (incompatible) return { id: q, ok: false, error: incompatible };
    return { id: q, ok: false, error: notFoundError(q, anyOffline) };
  }
  const ids = [...new Set(hits.map(capId))];
  if (ids.length > 1) return { id: q, ok: false, error: ambiguousError(q, ids) };
  return { ok: true, ...fullView(hits[0]) };
}

export async function createDaemon({ port = DEFAULT_PORT, stateDir = defaultStateDir(), onStop = () => {}, stopGraceMs = SHUTDOWN_GRACE_MS, cancelConfirmMs = CANCEL_CONFIRM_MS } = {}) {
  const state = {
    hostSessionId: crypto.randomBytes(16).toString('hex'), // 本次宿主进程的会话标识（ADR-0020）
    credentials: new Map(), // token -> { name, browser, createdAt }
    pairTokens: new Map(),  // token -> expiresAt
    pendingPairs: new Map(), // token -> { expiresAt }（页面已确认、等扩展认领）
    pairedByToken: new Map(), // token -> { name }（供配对页轮询确认）
    executors: new Map(),   // name -> executor record
    pending: new Map(),     // invocationId -> pending record
    stopping: false,        // 正在停止：拒绝新调用（ADR-0008）
    log: [],
  };
  if (stateDir) {
    fs.mkdirSync(stateDir, { recursive: true });
    const credFile = path.join(stateDir, 'credentials.json');
    if (fs.existsSync(credFile)) {
      for (const [token, rec] of Object.entries(JSON.parse(fs.readFileSync(credFile, 'utf8'))))
        state.credentials.set(token, rec);
    }
  }
  // 配对过的执行器先登记为"离线"：宿主重启后到执行器重连之间有个窗口，
  // 这时 status 应该显示"配过但没连上"，而不是让人以为一个执行器都没有。
  for (const rec of state.credentials.values()) {
    if (state.executors.has(rec.name)) continue;
    state.executors.set(rec.name, newExecutorRecord(rec));
  }
  const saveCredentials = () => {
    if (!stateDir) return;
    fs.writeFileSync(
      path.join(stateDir, 'credentials.json'),
      JSON.stringify(Object.fromEntries(state.credentials), null, 2),
    );
  };
  // 事件同时进内存环形缓冲和磁盘。只写内存时，"进程死了/刚才发生过什么"这类事后回溯
  // 完全无从查起（内存随进程消失），而这正是最难查的一类故障。落盘失败不能影响主流程。
  const logFile = stateDir ? path.join(stateDir, 'daemon.log') : null;
  const log = (event, detail) => {
    const at = new Date().toISOString();
    state.log.push({ at, event, detail });
    if (state.log.length > 500) state.log.shift();
    if (logFile) {
      try {
        fs.appendFileSync(logFile, `${at} ${event}${detail == null ? '' : ' ' + detail}\n`);
      } catch {}
    }
  };

  const ipcToken = stateDir ? ensureIpcToken(stateDir) : null;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/ipc/')) {
      if (!ipcToken) { res.writeHead(404).end(); return; }
      if (handleIpcRequest(req, res, url, daemonApi, ipcToken)) return;
      res.writeHead(404).end();
      return;
    }
    if (url.pathname === '/pair-status') {
      const token = req.headers['x-agentscript-pair-token'] ?? '';
      const rec = state.pairedByToken.get(token);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rec ? { paired: true, name: rec.name } : { paired: false }));
    } else if (url.pathname === '/pair') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "frame-ancestors 'none'; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
        'X-Frame-Options': 'DENY',
      });
      res.end(pairPageHtml());
    } else {
      res.writeHead(404).end();
    }
  });

  const wss = new WebSocketServer({
    server,
    path: '/executor',
    // 配对连接来自宿主自己的配对页（http://127.0.0.1），仅可发 pair 消息；
    // 认证后的执行器连接必须来自扩展 Origin。
    verifyClient: ({ origin }) =>
      EXTENSION_ORIGIN_RE.test(origin ?? '') || /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin ?? ''),
  });

  wss.on('error', (e) => log('wss_error', e?.message ?? String(e)));

  wss.on('connection', (ws, req) => {
    const origin = req.headers.origin ?? '';

    // 必须挂 error 监听：执行器被禁用/浏览器被关时通常是 ECONNRESET 而不是干净的 close，
    // 而 EventEmitter 上没人听的 'error' 会直接抛出，把整个守护进程带走（静默退出，日志无痕迹）。
    ws.on('error', (e) => log('ws_error', e?.message ?? String(e)));

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      handleMessage(ws, msg, origin).catch((e) => log('handler_error', String(e)));
    });
    ws.on('close', () => {
      const ex = ws.__executor;
      if (ex && ex.ws === ws) {
        ex.ws = null;
        ex.online = false;
        log('executor_offline', ex.name);
        onExecutorOffline(ex);
      }
    });

    async function handleMessage(ws, msg, origin) {
      const fromPairPage = /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin);
      if (fromPairPage && msg.type !== 'pair')
        return send(ws, { type: 'error', code: 'UNAUTHORIZED', message: '配对页连接只能发起配对' });
      switch (msg.type) {
        case 'pair': return handlePair(ws, msg, origin);
        case 'hello': return handleHello(ws, msg);
        case 'result': return handleResult(msg);
        case 'invoke_error': return handleInvokeError(msg);
        case 'query_tasks':
          if (!ws.__executor) return send(ws, { type: 'error', code: 'UNAUTHORIZED', message: '未认证连接不能查询任务' });
          return send(ws, { type: 'tasks', requestId: msg.requestId, tasks: listTasks() });
        case 'cancel_invocations':
          if (!ws.__executor) return send(ws, { type: 'error', code: 'UNAUTHORIZED', message: '未认证连接不能取消调用' });
          return send(ws, {
            type: 'cancel_result',
            requestId: msg.requestId,
            result: await cancelInvocations(msg.ids),
          });
        case 'cancel_queued':
          if (!ws.__executor) return send(ws, { type: 'error', code: 'UNAUTHORIZED', message: '未认证连接不能清空排队' });
          return send(ws, {
            type: 'cancel_result',
            requestId: msg.requestId,
            result: cancelQueued(),
          });
        case 'capabilities': return; // 由 queryCapabilities 的临时 listener 处理
        case 'pong': return;
        default:
          if (!ws.__executor) return send(ws, { type: 'error', code: 'UNAUTHORIZED', message: '未认证连接只能发起配对' });
          return send(ws, { type: 'error', code: 'UNKNOWN_MESSAGE', message: msg.type });
      }
    }
  });

  function send(ws, msg) {
    if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  // ---- 配对 ----
  function createPairToken() {
    const token = crypto.randomBytes(24).toString('base64url');
    state.pairTokens.set(token, Date.now() + PAIR_TOKEN_TTL_MS);
    return token;
  }

  function handlePair(ws, msg, origin) {
    const fromPairPage = /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin);
    if (fromPairPage) {
      // 第一步：人在配对页确认。令牌保持有效，转入"待扩展认领"。
      const expires = state.pairTokens.get(msg.token);
      if (!expires || expires < Date.now())
        return send(ws, { type: 'pair_rejected', message: '配对令牌无效或已过期，请重新运行 agentscript pair' });
      state.pendingPairs.set(msg.token, { expiresAt: expires });
      log('pair_confirmed_by_user', null);
      return send(ws, { type: 'pair_confirmed' });
    }
    // 第二步：扩展认领已确认的令牌。
    const pending = state.pendingPairs.get(msg.token);
    if (!pending || pending.expiresAt < Date.now()) {
      log('pair_rejected', '令牌未经用户确认或已过期');
      return send(ws, { type: 'pair_rejected', message: '配对令牌未经确认或已过期。请先在浏览器打开 agentscript pair 给出的链接并点击确认' });
    }
    state.pendingPairs.delete(msg.token);
    state.pairTokens.delete(msg.token); // 一次性
    const credential = crypto.randomBytes(32).toString('base64url');
    const browser = String(msg.browser ?? 'unknown').slice(0, 32);
    let name = String(msg.name ?? browser).slice(0, 64);
    let n = 2;
    const taken = new Set([...state.credentials.values()].map((c) => c.name));
    while (taken.has(name)) name = `${browser}-${n++}`;
    state.credentials.set(credential, { name, browser, createdAt: new Date().toISOString() });
    state.pairedByToken.set(msg.token, { name });
    saveCredentials();
    log('paired', name);
    send(ws, { type: 'paired', credential, name, hostVersion: HOST_VERSION, hostSessionId: state.hostSessionId });
  }

  function handleHello(ws, msg) {
    const rec = state.credentials.get(msg.credential);
    if (!rec) {
      log('hello_rejected', '凭据无效');
      return send(ws, { type: 'hello_rejected', message: '凭据已失效，请重新配对' });
    }
    const extensionVersion = typeof msg.version === 'string' ? msg.version : '';
    const existing = state.executors.get(rec.name);
    const executor = existing ?? newExecutorRecord(rec);
    // 版本不兼容（ADR-0019）：发 incompatible 而不是 hello_rejected——后者会让扩展删掉仍有效的凭据。
    // 不进入在线队列；保留记录供 status 展示原因，扩展升级后重连握手成功即恢复。
    if (!isVersionCompatible(HOST_VERSION, extensionVersion)) {
      const oldWs = existing?.ws && existing.ws !== ws ? existing.ws : null;
      if (existing) existing.ws = null;
      if (oldWs) { try { oldWs.close(); } catch {} }
      executor.extensionVersion = extensionVersion;
      executor.compatible = false;
      executor.incompatibleReason = versionIncompatibleReason(extensionVersion, HOST_VERSION);
      executor.online = false;
      executor.ws = null;
      state.executors.set(rec.name, executor);
      log('executor_incompatible', `${rec.name}: ${executor.incompatibleReason}`);
      send(ws, { type: 'incompatible', hostVersion: HOST_VERSION, extensionVersion });
      try { ws.close(); } catch {}
      return;
    }
    if (existing?.ws && existing.ws !== ws) existing.ws.close();
    executor.ws = ws;
    executor.online = true;
    executor.concurrency = clampConcurrency(msg.concurrency);
    executor.extensionVersion = extensionVersion;
    executor.compatible = true;
    executor.incompatibleReason = null;
    state.executors.set(rec.name, executor);
    // 反查：ws -> executor（闭包绑定）
    bindExecutor(ws, executor);
    log('executor_online', rec.name);
    send(ws, { type: 'hello_ok', name: rec.name, hostVersion: HOST_VERSION, hostSessionId: state.hostSessionId });
    pumpQueue(executor);
  }

  function bindExecutor(ws, executor) {
    // 将 executor 绑定到 connection 闭包：通过 ws 上的标记
    ws.__executor = executor;
  }

  function clampConcurrency(v) {
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 && n <= 64 ? n : DEFAULT_CONCURRENCY;
  }

  // ---- 调用 ----
  // ADR-0001：宿主不维护契约镜像。list 实时向在线执行器查询。
  function queryCapabilities(executor, { timeoutMs = 3000, includeDisabled = false } = {}) {
    return new Promise((resolve) => {
      if (!executor.online || !executor.ws) return resolve([]);
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => {
        executor.ws?.removeListener('message', listener);
        resolve([]); // 查询超时按空处理，list 不阻塞
      }, timeoutMs);
      const listener = (raw) => {
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        if (msg.type === 'capabilities' && msg.requestId === requestId) {
          clearTimeout(timer);
          executor.ws.removeListener('message', listener);
          resolve(Array.isArray(msg.capabilities) ? msg.capabilities : []);
        }
      };
      executor.ws.on('message', listener);
      send(executor.ws, { type: 'query_capabilities', requestId, includeDisabled });
    });
  }

  async function listCapabilities({ includeDisabled = false } = {}) {
    const out = [];
    const online = [...state.executors.values()].filter((e) => e.online);
    const lists = await Promise.all(online.map((e) => queryCapabilities(e, { includeDisabled })));
    for (let i = 0; i < online.length; i++) {
      for (const cap of lists[i]) out.push({ ...cap, browser: online[i].browser, executor: online[i].name });
    }
    return out;
  }

  // ---- Agent 视野下的能力视图（ADR-0014）----
  // 清单回答"该不该调"，契约回答"怎么调"。两者的投影只在这里定义一次，
  // `list --full` 与 `describe` 共用同一份字段，避免长成两种形状。
  // 版本不兼容（ADR-0019）：没有任何兼容在线执行器、却存在不兼容执行器时，
  // 整个清单直接报错——回答「没有能力」会让 Agent 误以为该去装脚本。
  async function capabilityList({ full = false, keywords = [] } = {}) {
    const anyOnline = [...state.executors.values()].some((e) => e.online);
    const incompatible = [...state.executors.values()].filter((e) => e.compatible === false);
    if (!anyOnline && incompatible.length) return { ok: false, error: incompatibleError(incompatible[0]) };
    const caps = dedupeById(await listCapabilities());
    return { ok: true, result: filterCapabilities(caps, keywords).map(full ? fullView : briefView) };
  }

  async function describeCapabilities(queries) {
    // 一次问全量（含停用），再在内存里分成"能调的"和"停用的"：
    // 两趟查询会把往返次数翻倍，而 describe 本来就是一次问一批。
    const all = dedupeById(await listCapabilities({ includeDisabled: true }));
    const executors = [...state.executors.values()];
    const incompatible = executors.filter((e) => e.compatible === false);
    const ctx = {
      caps: all.filter((c) => c.enabled !== false),
      allCaps: all,
      anyOffline: executors.some((e) => !e.online),
      incompatible: !executors.some((e) => e.online) && incompatible.length ? incompatibleError(incompatible[0]) : null,
    };
    return (queries ?? []).map((q) => describeOne(q, ctx));
  }

  // 能力寻址（ADR-0007）：调用方给的可能是完整标识，也可能是短名。
  // 完整标识唯一；短名只在全库唯一时可用，重名就报歧义并列出全部候选，
  // 绝不"随便挑一个"——那会让 Agent 调到别人的脚本。
  async function resolveExecutor(query, browser) {
    const all = [...state.executors.values()];
    const online = all.filter((e) => e.online);
    const targets = browser ? online.filter((e) => e.name === browser || e.browser === browser) : online;
    // 版本不兼容且没有可用兼容执行器：说清楚「去更新，不要重试」
    if (browser && targets.length === 0) {
      const incompatible = all.find(
        (e) => e.compatible === false && (e.name === browser || e.browser === browser),
      );
      if (incompatible) return { error: incompatibleError(incompatible) };
    }
    if (!browser && online.length === 0) {
      const incompatible = all.find((e) => e.compatible === false);
      if (incompatible) return { error: incompatibleError(incompatible) };
    }
    if (browser && targets.length === 0) {
      // "没配对过这个名字"和"配对过但掉线了"对 Agent 是两件事：前者重试永远失败，
      // 不该给一个 EXECUTOR_OFFLINE 让它以为等一会儿就好。
      const known = [...state.credentials.values()].some((c) => c.name === browser || c.browser === browser);
      if (!known) {
        const names = [...state.credentials.values()].map((c) => c.name);
        const hint = names.length ? `可用：${names.join(', ')}` : '尚未配对任何浏览器';
        return { error: { code: 'EXECUTOR_NOT_FOUND', message: `没有名为 ${browser} 的执行器，${hint}` } };
      }
      // 浏览器挂起扩展后只能靠 alarm 唤醒（约 25s 一轮），冷启动等不到它很正常。
      // 明说是"唤醒问题"，别让调用方把它当脚本/网络故障去重试。
      return { error: { code: 'EXECUTOR_OFFLINE', message: `执行器 ${browser} 未连接。若浏览器开着，扩展可能正在重连或已被挂起：点一下浏览器里的 AgentScript 图标即可立刻唤醒` } };
    }
    const lists = await Promise.all(targets.map((e) => queryCapabilities(e)));
    const hits = [];
    targets.forEach((executor, i) => {
      for (const cap of lists[i]) if (capabilityMatchesQuery(cap, query)) hits.push({ executor, caps: lists[i], cap });
    });

    if (hits.length === 0) {
      // 停用的脚本不在常规清单里，光看清单只能说"没有这个能力"，所以要再问一次全量，
      // 把"已停用"从"不存在"里分出来。
      const disabledLists = await Promise.all(targets.map((e) => queryCapabilities(e, { includeDisabled: true })));
      const disabled = [];
      targets.forEach((executor, i) => {
        for (const cap of disabledLists[i])
          if (cap.enabled === false && capabilityMatchesQuery(cap, query)) disabled.push(cap);
      });
      if (disabled.length) return { error: disabledError(disabled) };
      return { error: notFoundError(query, [...state.executors.values()].some((e) => !e.online)) };
    }
    const ids = [...new Set(hits.map((h) => capId(h.cap)))];
    if (ids.length > 1) return { error: ambiguousError(query, ids) };
    const executors = [...new Set(hits.map((h) => h.executor))];
    if (executors.length > 1)
      return {
        error: {
          code: 'AMBIGUOUS_CAPABILITY',
          message: `能力 ${ids[0]} 在多个执行器上可用：${executors.map((e) => e.name).join(', ')}，请用 --browser 指定`,
        },
      };
    return { executor: hits[0].executor, caps: hits[0].caps, cap: hits[0].cap };
  }

  function runCapability(query, params, browser) {
    return new Promise(async (resolve) => {
      // 停止过程中接受的调用会变成"派发了但没人接"，比直接拒绝危险
      if (state.stopping)
        return resolve({ ok: false, error: { code: 'HOST_STOPPING', message: '宿主正在停止，调用未执行，可安全重试' } });
      const { executor, error, cap } = await resolveExecutor(query, browser);
      if (error) return resolve({ ok: false, error });
      const id = crypto.randomUUID();
      const capability = cap.id ?? capabilityId(cap.namespace ?? null, cap.name);
      const pending = {
        id, capability, name: cap.name, params, executor, resolve,
        timer: null, graceTimer: null, dispatched: false, timeoutSeconds: cap.timeoutSeconds ?? 30,
        queuedAt: Date.now(), startedAt: null, cancelWaiters: [],
      };
      state.pending.set(id, pending);
      executor.queue.push(pending);
      pumpQueue(executor);
    });
  }

  function pumpQueue(executor) {
    while (executor.online && executor.running < executor.concurrency && executor.queue.length > 0) {
      const pending = executor.queue.shift();
      pending.dispatched = true;
      pending.startedAt = Date.now();
      executor.running++;
      pending.timer = setTimeout(() => {
        finish(pending.id, { ok: false, error: { code: 'TIMEOUT', message: `能力执行超过超时上限` } });
        send(executor.ws, { type: 'cancel', id: pending.id });
      }, (pending.timeoutSeconds ?? 30) * 1000 + 15_000); // 页面开销余量
      send(executor.ws, { type: 'invoke', id: pending.id, capability: pending.capability, params: pending.params });
    }
  }

  function finish(id, reply) {
    const pending = state.pending.get(id);
    if (!pending) return;
    state.pending.delete(id);
    clearTimeout(pending.timer);
    clearTimeout(pending.graceTimer);
    if (pending.dispatched) pending.executor.running = Math.max(0, pending.executor.running - 1);
    else pending.executor.queue = pending.executor.queue.filter((p) => p.id !== id);
    pumpQueue(pending.executor);
    // 等确认的取消命令在调用收场这一刻拿到结局：拿到 INVOCATION_CANCELLED 才算取消成功
    const waiters = pending.cancelWaiters ?? [];
    pending.cancelWaiters = [];
    for (const cb of waiters) cb(reply);
    pending.resolve(reply);
  }

  // ---- 任务视图与取消（ADR-0020）----
  // 只暴露排队/执行中的调用元信息，不含 params：列出任务不需要把参数敞开给界面或旁观终端。
  function listTasks({ browser } = {}) {
    const out = [];
    for (const p of state.pending.values()) {
      if (browser && p.executor.name !== browser && p.executor.browser !== browser) continue;
      const task = {
        id: p.id,
        capability: p.capability,
        executor: p.executor.name,
        state: p.dispatched ? 'running' : 'queued',
        queuedAt: p.queuedAt,
      };
      if (p.dispatched) task.startedAt = p.startedAt;
      out.push(task);
    }
    out.sort((a, b) => a.queuedAt - b.queuedAt);
    return out;
  }

  // 等执行器确认结算该调用。取消返回时目标调用必须已经收场，原 run 也在同一刻拿到
  // INVOCATION_CANCELLED；执行器 5 秒内没确认就如实说「未确认」，不能谎报成功。
  function waitCancelOutcome(pending) {
    return new Promise((resolve) => {
      let settled = false;
      const waiter = (reply) => {
        const cancelled = reply?.ok === false && reply.error?.code === 'INVOCATION_CANCELLED';
        done(cancelled
          ? { id: pending.id, cancelled: true }
          : { id: pending.id, cancelled: false, reason: 'not_found' });
      };
      const timer = setTimeout(() => {
        const idx = pending.cancelWaiters.indexOf(waiter);
        if (idx >= 0) pending.cancelWaiters.splice(idx, 1);
        done({ id: pending.id, cancelled: false, reason: 'unconfirmed' });
      }, cancelConfirmMs);
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      pending.cancelWaiters.push(waiter);
    });
  }

  async function cancelOne(id) {
    const pending = state.pending.get(id);
    if (!pending) return { id, cancelled: false, reason: 'not_found' };
    if (!pending.dispatched) {
      finish(id, {
        ok: false,
        error: { code: 'INVOCATION_CANCELLED', message: INVOCATION_CANCELLED_QUEUED_MESSAGE },
      });
      return { id, cancelled: true };
    }
    if (!pending.executor.online || !pending.executor.ws)
      return { id, cancelled: false, reason: 'unconfirmed' };
    const outcome = waitCancelOutcome(pending);
    send(pending.executor.ws, { type: 'cancel', id, reason: 'cancelled' });
    return outcome;
  }

  // 逐项返回：失效的 id 归为 not_found 而不整体报错，方便照着过期列表批量取消。
  async function cancelInvocations(ids) {
    const list = Array.isArray(ids) ? ids.map((x) => String(x)) : [];
    const unique = [...new Set(list)];
    const results = await Promise.all(unique.map((id) => cancelOne(id)));
    const byId = new Map(results.map((r) => [r.id, r]));
    return list.map((id) => byId.get(id));
  }

  function cancelQueued({ browser } = {}) {
    const targets = [...state.pending.values()]
      .filter((p) => !p.dispatched && (!browser || p.executor.name === browser || p.executor.browser === browser))
      .sort((a, b) => a.queuedAt - b.queuedAt);
    const ids = [];
    for (const p of targets) {
      ids.push(p.id);
      finish(p.id, {
        ok: false,
        error: { code: 'INVOCATION_CANCELLED', message: INVOCATION_CANCELLED_QUEUED_MESSAGE },
      });
    }
    return { cancelled: ids.length, ids };
  }

  function handleResult(msg) {
    const pending = state.pending.get(msg.id);
    if (!pending) return;
    const json = JSON.stringify(msg.result ?? null);
    if (Buffer.byteLength(json, 'utf8') > RESULT_LIMIT_BYTES)
      return finish(msg.id, { ok: false, error: { code: 'RESULT_TOO_LARGE', message: '结果超过 1 MiB 上限' } });
    finish(msg.id, { ok: true, result: msg.result ?? null });
  }

  function handleInvokeError(msg) {
    finish(msg.id, { ok: false, error: { code: msg.code ?? 'SCRIPT_ERROR', message: msg.message ?? '' } });
  }

  function onExecutorOffline(executor) {
    // 执行中掉线：10s 宽限等重连补交结果（ADR-0002）
    for (const pending of state.pending.values()) {
      if (pending.executor !== executor || !pending.dispatched || pending.graceTimer) continue;
      pending.graceTimer = setTimeout(() => {
        finish(pending.id, {
          ok: false,
          error: { code: 'EXECUTOR_OFFLINE', message: '执行器掉线且宽限期内未恢复。结果未知：副作用可能已发生，请勿盲目重试写操作' },
        });
      }, OFFLINE_GRACE_MS);
    }
    // 排队中的调用直接失败
    for (const pending of [...executor.queue]) {
      finish(pending.id, { ok: false, error: { code: 'EXECUTOR_OFFLINE', message: '执行器离线，调用未执行' } });
    }
  }

  // ---- 主动停止（ADR-0008）----
  // 先拒绝新调用 → 排队中的（一定没执行）立刻告诉调用方可重试 → 在途的给优雅期 →
  // 期满仍没结果按"结果未知"收场 → 通知执行器 → 关端口。不落停止标记：
  // 下一条实际调用会把宿主重新拉起，"stop" 是退出而不是关机。
  function requestStop() {
    if (state.stopping) return { stopped: false, alreadyStopping: true };
    state.stopping = true;
    log('daemon_stopping', `pending=${state.pending.size}`);
    for (const ex of state.executors.values()) {
      for (const pending of [...ex.queue])
        finish(pending.id, { ok: false, error: { code: 'HOST_STOPPING', message: '宿主正在停止，调用未执行，可安全重试' } });
    }
    runStopSequence().catch((e) => log('stop_error', String(e)));
    return { stopped: true, graceSeconds: Math.round(stopGraceMs / 1000) };
  }

  async function runStopSequence() {
    // 先说是"用户主动停的"，否则扩展只看到一次普通掉线，无从区分
    for (const ws of wss.clients) send(ws, { type: 'shutting_down' });
    const deadline = Date.now() + stopGraceMs;
    const inFlight = () => [...state.pending.values()].some((p) => p.dispatched);
    while (Date.now() < deadline && inFlight()) await new Promise((r) => setTimeout(r, 50));
    // 期满仍没结果的在途调用：发取消让执行器硬终止（关闭临时页、清定时器与导航监听），
    // 调用结果仍按「结果未知」收场——用户停宿主时已经太晚，不能替调用方断言"没执行"
    for (const pending of [...state.pending.values()]) {
      if (pending.dispatched && pending.executor.ws)
        send(pending.executor.ws, { type: 'cancel', id: pending.id, reason: 'shutdown' });
      finish(pending.id, {
        ok: false,
        error: { code: 'EXECUTOR_OFFLINE', message: '宿主停止时调用仍未完成。结果未知：副作用可能已发生，请勿盲目重试写操作' },
      });
    }
    await new Promise((r) => setTimeout(r, 80)); // 让 shutting_down 帧飞出去再断
    // 主动收起连接，别指望"进程马上就退了"：执行器要靠这次 close 才知道可以走
    // host_stopped 的加速重连（扩展侧只在收到 close 后才安排重试）。
    for (const ws of wss.clients) { try { ws.close(); } catch {} }
    try { await daemonApi.close(); } catch {}
    log('daemon_stopped', `pid=${process.pid}`);
    onStop();
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const actualPort = server.address().port;

  let closed = false;
  const daemonApi = {
    port: actualPort,
    state,
    listCapabilities,
    capabilityList,
    describeCapabilities,
    runCapability,
    tasks: listTasks,
    cancelInvocations,
    cancelQueued,
    createPairToken,
    requestStop,
    isStopping: () => state.stopping,
    pairUrl: (token) => `http://127.0.0.1:${actualPort}/pair#token=${token}`,
    status: () => [...state.executors.values()].map((e) => ({
      name: e.name, browser: e.browser, online: e.online,
      running: e.running, queued: e.queue.length, concurrency: e.concurrency,
      extensionVersion: e.extensionVersion ?? '',
      compatible: e.compatible ?? null,
      incompatibleReason: e.incompatibleReason ?? null,
    })),
    unpair: (name) => {
      let removed = false;
      for (const [token, rec] of state.credentials) {
        if (rec.name === name) { state.credentials.delete(token); removed = true; }
      }
      if (removed) {
        saveCredentials();
        const ex = state.executors.get(name);
        if (ex?.ws) ex.ws.close();
        state.executors.delete(name);
        log('unpaired', name);
      }
      return removed;
    },
    setConcurrency: (name, n) => {
      const ex = state.executors.get(name);
      if (!ex) return false;
      ex.concurrency = clampConcurrency(n);
      pumpQueue(ex);
      return true;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      state.stopping = true;
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await new Promise((r) => server.close(r));
    },
  };
  return daemonApi;
}