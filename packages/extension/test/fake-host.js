// 扩展测试用的内存假宿主：只模拟 ChannelClient 直接依赖的线协议行为。
// 真实宿主（crates/host）的行为由 Rust 集成测试与双宿主对拍覆盖；这里刻意不依赖宿主源码。
import { WebSocketServer } from 'ws';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONCURRENCY, isVersionCompatible } from '../src/protocol.js';

const EXT_VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

const EXT_ORIGIN_RE = /^(chrome-extension|moz-extension|safari-web-extension):\/\/[a-z0-9-]+$/i;
const PAIR_PAGE_ORIGIN_RE = /^http:\/\/127\.0\.0\.1(:\d+)?$/;
const QUEUED_CANCEL_MESSAGE = '调用在排队中被取消，尚未执行，可安全重试';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clampConcurrency = (v) => (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 64 ? Number(v) : DEFAULT_CONCURRENCY);
const versionIncompatibleReason = (extensionVersion, hostVersion) =>
  extensionVersion
    ? `扩展版本 ${extensionVersion} 与宿主版本 ${hostVersion} 不兼容：要求主版本和次版本一致`
    : `扩展版本未上报，与宿主版本 ${hostVersion} 不兼容：要求主版本和次版本一致`;

export function createFakeDaemon({
  port = 0, stateDir = null, stopGraceMs = 10_000, cancelConfirmMs = 5000, hostVersion = EXT_VERSION,
} = {}) {
  const credentials = new Map();
  if (stateDir) {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'credentials.json'), 'utf8'));
      for (const [token, rec] of Object.entries(saved)) credentials.set(token, rec);
    } catch { /* 首次启动无凭据文件 */ }
  }
  const state = {
    credentials,
    executors: new Map(),
    pending: new Map(),
    pairTokens: new Map(),
    pendingPairs: new Map(),
    hostSessionId: crypto.randomBytes(16).toString('hex'),
    stopping: false,
  };
  let closed = false;
  let wss;

  function saveCredentials() {
    if (!stateDir) return;
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'credentials.json'), JSON.stringify(Object.fromEntries(credentials)));
  }

  function createPairToken() {
    const token = crypto.randomBytes(24).toString('base64url');
    state.pairTokens.set(token, Date.now() + 300_000);
    return token;
  }

  function handlePair(ws, msg, origin) {
    if (PAIR_PAGE_ORIGIN_RE.test(origin)) {
      const expires = state.pairTokens.get(msg.token);
      if (!expires || expires < Date.now())
        return send(ws, { type: 'pair_rejected', message: '配对令牌无效或已过期，请重新运行 agentscript pair' });
      state.pendingPairs.set(msg.token, { expiresAt: expires });
      return send(ws, { type: 'pair_confirmed' });
    }
    const pending = state.pendingPairs.get(msg.token);
    if (!pending || pending.expiresAt < Date.now())
      return send(ws, { type: 'pair_rejected', message: '配对令牌未经确认或已过期。请先在浏览器打开 agentscript pair 给出的链接并点击确认' });
    state.pendingPairs.delete(msg.token);
    state.pairTokens.delete(msg.token);
    const credential = crypto.randomBytes(32).toString('base64url');
    const browser = String(msg.browser ?? 'unknown').slice(0, 32);
    let name = String(msg.name ?? browser).slice(0, 64);
    let n = 2;
    const taken = new Set([...credentials.values()].map((c) => c.name));
    while (taken.has(name)) name = `${browser}-${n++}`;
    credentials.set(credential, { name, browser, createdAt: new Date().toISOString() });
    saveCredentials();
    send(ws, { type: 'paired', credential, name, hostVersion, hostSessionId: state.hostSessionId });
  }

  function handleHello(ws, msg) {
    const rec = credentials.get(msg.credential);
    if (!rec) return send(ws, { type: 'hello_rejected', message: '凭据已失效，请重新配对' });
    const extensionVersion = typeof msg.version === 'string' ? msg.version : '';
    const existing = state.executors.get(rec.name);
    const concurrency = clampConcurrency(msg.concurrency);
    if (!isVersionCompatible(hostVersion, extensionVersion)) {
      const record = existing ?? {
        name: rec.name, browser: rec.browser, online: false, ws: null, running: 0, queue: [], concurrency,
      };
      record.extensionVersion = extensionVersion;
      record.compatible = false;
      record.incompatibleReason = versionIncompatibleReason(extensionVersion, hostVersion);
      record.online = false;
      record.ws = null;
      state.executors.set(rec.name, record);
      send(ws, { type: 'incompatible', hostVersion, extensionVersion });
      try { ws.close(); } catch {}
      return;
    }
    if (existing?.ws && existing.ws !== ws) existing.ws.close();
    const executor = existing ?? {
      name: rec.name, browser: rec.browser, online: false, ws: null, running: 0, queue: [], concurrency,
    };
    executor.ws = ws;
    executor.online = true;
    executor.concurrency = concurrency;
    executor.extensionVersion = extensionVersion;
    executor.compatible = true;
    executor.incompatibleReason = null;
    state.executors.set(rec.name, executor);
    ws.__executor = executor;
    send(ws, { type: 'hello_ok', name: rec.name, hostVersion, hostSessionId: state.hostSessionId });
    pumpQueue(executor);
  }

  function queryCapabilities(executor, includeDisabled = false, timeoutMs = 3000) {
    return new Promise((resolve) => {
      if (!executor.online || !executor.ws) return resolve([]);
      const requestId = crypto.randomUUID();
      const ws = executor.ws;
      const waiter = (caps) => {
        clearTimeout(timer);
        ws.__capWaiters?.delete(requestId);
        resolve(caps);
      };
      const timer = setTimeout(() => waiter([]), timeoutMs);
      ws.__capWaiters ??= new Map();
      ws.__capWaiters.set(requestId, waiter);
      send(ws, { type: 'query_capabilities', requestId, includeDisabled });
    });
  }

  async function listCapabilities({ includeDisabled = false } = {}) {
    const out = [];
    const online = [...state.executors.values()].filter((e) => e.online);
    const lists = await Promise.all(online.map((e) => queryCapabilities(e, includeDisabled)));
    for (let i = 0; i < online.length; i++)
      for (const cap of lists[i]) out.push({ ...cap, browser: online[i].browser, executor: online[i].name });
    return out;
  }

  function send(ws, msg) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
  }

  async function resolveExecutor(query, browser) {
    const online = [...state.executors.values()].filter((e) => e.online);
    const candidates = browser
      ? online.filter((e) => e.name === browser || e.browser === browser)
      : online;
    const lists = await Promise.all(candidates.map((e) => queryCapabilities(e)));
    const hits = [];
    for (let i = 0; i < candidates.length; i++)
      for (const cap of lists[i])
        if (cap.id === query || cap.name === query) hits.push({ executor: candidates[i], cap });
    if (!hits.length) {
      const error = { code: 'CAPABILITY_NOT_FOUND', message: `没有名为 ${query} 的能力` };
      return { error };
    }
    if (hits.length > 1) {
      const error = { code: 'AMBIGUOUS_CAPABILITY', message: `能力 ${query} 在多个能力或执行器上可用` };
      return { error };
    }
    return { executor: hits[0].executor, cap: hits[0].cap };
  }

  function pumpQueue(executor) {
    while (executor.online && executor.running < executor.concurrency && executor.queue.length > 0) {
      const pending = executor.queue.shift();
      pending.dispatched = true;
      pending.startedAt = Date.now();
      executor.running++;
      pending.timer = setTimeout(() => {
        finish(pending.id, { ok: false, error: { code: 'TIMEOUT', message: '能力执行超过超时上限' } });
        send(executor.ws, { type: 'cancel', id: pending.id });
      }, (pending.timeoutSeconds ?? 30) * 1000 + 15_000);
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
    const waiters = pending.cancelWaiters ?? [];
    pending.cancelWaiters = [];
    for (const cb of waiters) cb(reply);
    pending.resolve(reply);
  }

  function runCapability(query, params, browser) {
    return new Promise(async (resolve) => {
      if (state.stopping)
        return resolve({ ok: false, error: { code: 'HOST_STOPPING', message: '宿主正在停止，调用未执行，可安全重试' } });
      const { executor, error, cap } = await resolveExecutor(query, browser);
      if (error) return resolve({ ok: false, error });
      const id = crypto.randomUUID();
      const capability = cap.id ?? cap.name;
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

  function listTasks({ browser } = {}) {
    const out = [];
    for (const p of state.pending.values()) {
      if (browser && p.executor.name !== browser && p.executor.browser !== browser) continue;
      const task = {
        id: p.id, capability: p.capability, executor: p.executor.name,
        state: p.dispatched ? 'running' : 'queued', queuedAt: p.queuedAt,
      };
      if (p.dispatched) task.startedAt = p.startedAt;
      out.push(task);
    }
    out.sort((a, b) => a.queuedAt - b.queuedAt);
    return out;
  }

  function waitCancelOutcome(pending) {
    return new Promise((resolve) => {
      let settled = false;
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
      const waiter = (reply) => {
        const cancelled = reply?.ok === false && reply.error?.code === 'INVOCATION_CANCELLED';
        done(cancelled ? { id: pending.id, cancelled: true } : { id: pending.id, cancelled: false, reason: 'not_found' });
      };
      pending.cancelWaiters.push(waiter);
    });
  }

  async function cancelOne(id) {
    const pending = state.pending.get(id);
    if (!pending) return { id, cancelled: false, reason: 'not_found' };
    if (!pending.dispatched) {
      finish(id, { ok: false, error: { code: 'INVOCATION_CANCELLED', message: QUEUED_CANCEL_MESSAGE } });
      return { id, cancelled: true };
    }
    if (!pending.executor.online || !pending.executor.ws)
      return { id, cancelled: false, reason: 'unconfirmed' };
    const outcome = waitCancelOutcome(pending);
    send(pending.executor.ws, { type: 'cancel', id, reason: 'cancelled' });
    return outcome;
  }

  async function cancelInvocations(ids) {
    const list = Array.isArray(ids) ? ids.map((x) => String(x)) : [];
    const unique = [...new Set(list)];
    const results = await Promise.all(unique.map((id) => cancelOne(id)));
    const byId = new Map(results.map((r) => [r.id, r]));
    return list.map((id) => byId.get(id));
  }

  function cancelQueued() {
    const targets = [...state.pending.values()].filter((p) => !p.dispatched).sort((a, b) => a.queuedAt - b.queuedAt);
    const ids = [];
    for (const p of targets) {
      ids.push(p.id);
      finish(p.id, { ok: false, error: { code: 'INVOCATION_CANCELLED', message: QUEUED_CANCEL_MESSAGE } });
    }
    return { cancelled: ids.length, ids };
  }

  function requestStop() {
    if (state.stopping) return { stopped: false, alreadyStopping: true };
    state.stopping = true;
    for (const ex of state.executors.values()) {
      for (const pending of [...ex.queue])
        finish(pending.id, { ok: false, error: { code: 'HOST_STOPPING', message: '宿主正在停止，调用未执行，可安全重试' } });
    }
    runStopSequence().catch(() => {});
    return { stopped: true, graceSeconds: Math.round(stopGraceMs / 1000) };
  }

  async function runStopSequence() {
    for (const ws of wss.clients) send(ws, { type: 'shutting_down' });
    const deadline = Date.now() + stopGraceMs;
    const inFlight = () => [...state.pending.values()].some((p) => p.dispatched);
    while (Date.now() < deadline && inFlight()) await sleep(50);
    for (const pending of [...state.pending.values()]) {
      if (pending.dispatched && pending.executor.ws)
        send(pending.executor.ws, { type: 'cancel', id: pending.id, reason: 'shutdown' });
      finish(pending.id, {
        ok: false,
        error: { code: 'EXECUTOR_OFFLINE', message: '宿主停止时调用仍未完成。结果未知：副作用可能已发生，请勿盲目重试写操作' },
      });
    }
    await sleep(50);
    for (const ws of wss.clients) { try { ws.close(); } catch {} }
    await closeServer();
  }

  async function closeServer() {
    if (closed) return;
    closed = true;
    for (const pending of state.pending.values()) {
      clearTimeout(pending.timer);
      clearTimeout(pending.graceTimer);
    }
    for (const ws of wss?.clients ?? []) { try { ws.terminate(); } catch {} }
    await new Promise((resolve) => wss.close(() => resolve()));
  }

  return new Promise((resolve, reject) => {
    wss = new WebSocketServer({
      port,
      host: '127.0.0.1',
      path: '/executor',
      verifyClient: ({ origin }) => EXT_ORIGIN_RE.test(origin ?? '') || PAIR_PAGE_ORIGIN_RE.test(origin ?? ''),
    });
    wss.on('error', reject);
    wss.on('listening', () => {
      const actualPort = wss.address().port;
      wss.on('connection', (ws, req) => {
        ws.on('error', () => {});
        ws.on('message', (raw) => {
          let msg;
          try { msg = JSON.parse(raw); } catch { return; }
          handle(ws, msg, req.headers.origin ?? '').catch(() => {});
        });
        ws.on('close', () => {
          const ex = ws.__executor;
          if (ex && ex.ws === ws) {
            ex.ws = null;
            ex.online = false;
          }
        });
      });

      async function handle(ws, msg, origin) {
        const fromPairPage = PAIR_PAGE_ORIGIN_RE.test(origin);
        if (fromPairPage && msg.type !== 'pair')
          return send(ws, { type: 'error', code: 'UNAUTHORIZED', message: '配对页连接只能发起配对' });
        switch (msg.type) {
          case 'pair': return handlePair(ws, msg, origin);
          case 'hello': return handleHello(ws, msg);
          case 'result': {
            const pending = state.pending.get(msg.id);
            if (pending) finish(msg.id, { ok: true, result: msg.result ?? null });
            return;
          }
          case 'invoke_error': {
            const pending = state.pending.get(msg.id);
            if (pending)
              finish(msg.id, { ok: false, error: { code: msg.code ?? 'SCRIPT_ERROR', message: msg.message ?? '' } });
            return;
          }
          case 'capabilities': {
            const waiter = ws.__capWaiters?.get(msg.requestId);
            if (waiter) waiter(Array.isArray(msg.capabilities) ? msg.capabilities : []);
            return;
          }
          case 'query_tasks':
            if (!ws.__executor) return send(ws, { type: 'error', code: 'UNAUTHORIZED', message: '未认证连接不能查询任务' });
            return send(ws, { type: 'tasks', requestId: msg.requestId, tasks: listTasks() });
          case 'cancel_invocations':
            if (!ws.__executor) return send(ws, { type: 'error', code: 'UNAUTHORIZED', message: '未认证连接不能取消调用' });
            return send(ws, { type: 'cancel_result', requestId: msg.requestId, result: await cancelInvocations(msg.ids) });
          case 'cancel_queued':
            if (!ws.__executor) return send(ws, { type: 'error', code: 'UNAUTHORIZED', message: '未认证连接不能清空排队' });
            return send(ws, { type: 'cancel_result', requestId: msg.requestId, result: cancelQueued() });
          case 'pong': return;
          default:
            if (!ws.__executor) return send(ws, { type: 'error', code: 'UNAUTHORIZED', message: '未认证连接只能发起配对' });
            return send(ws, { type: 'error', code: 'UNKNOWN_MESSAGE', message: msg.type });
        }
      }

      resolve({
        port: actualPort,
        state,
        listCapabilities,
        runCapability,
        tasks: listTasks,
        cancelInvocations,
        cancelQueued,
        createPairToken,
        requestStop,
        status: () => [...state.executors.values()].map((e) => ({
          name: e.name, browser: e.browser, online: e.online,
          running: e.running, queued: e.queue.length, concurrency: e.concurrency,
          extensionVersion: e.extensionVersion ?? '',
          compatible: e.compatible ?? null,
          incompatibleReason: e.incompatibleReason ?? null,
        })),
        close: async () => {
          state.stopping = true;
          await closeServer();
        },
      });
    });
  });
}
