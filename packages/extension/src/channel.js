// 执行器通道客户端：连接、配对认领、hello、指数退避重连（ADR-0002）。
// 与宿主协议见 packages/host/src/protocol.js（常量在此复制，扩展不依赖 npm 包）。
import { HOST_STOPPED_RETRY_MS, HOST_STOPPED_FAST_MS } from './protocol.js';

export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_CAP_MS = 30_000;

export function detectBrowser() {
  const ua = globalThis.navigator?.userAgent ?? '';
  if (/Edg\//.test(ua)) return 'edge';
  if (/Firefox\//.test(ua)) return 'firefox';
  if (/Chrome\//.test(ua)) return 'chrome';
  return 'unknown';
}

// storage 抽象：chrome.storage.local 的 Promise 包装（测试可注入内存实现）
export function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    async get(keys) {
      const out = {};
      for (const k of [].concat(keys)) if (k in data) out[k] = data[k];
      return out;
    },
    async set(obj) { Object.assign(data, obj); },
    async remove(keys) { for (const k of [].concat(keys)) delete data[k]; },
  };
}

export class ChannelClient {
  constructor({ port = 19420, storage, WebSocketImpl = WebSocket, browser = detectBrowser(), onInvoke, onStatus, onPaired, logger = () => {} }) {
    this.port = port;
    this.storage = storage;
    this.WebSocketImpl = WebSocketImpl;
    this.browser = browser;
    this.onInvoke = onInvoke ?? (() => {});
    this.onStatus = onStatus ?? (() => {});
    this.onPaired = onPaired ?? (() => {});
    this.log = logger;
    this.ws = null;
    this.state = 'idle'; // idle | connecting | online | needs_pairing | rejected | host_stopped
    this.retryDelay = RECONNECT_BASE_MS;
    this.retryTimer = null;
    // 宿主被用户主动停止后的加速重连窗口（见 scheduleRetry）
    this.hostStoppedUntil = 0;
    this.capabilities = [];
    this.concurrency = 4;
    this.stopped = false;
    this.onQueryCapabilities = null; // 注入：实时返回能力摘要（ADR-0001 宿主无镜像）
  }

  async start() {
    this.stopped = false;
    const { credential } = await this.storage.get(['credential']);
    if (!credential) { this.setState('needs_pairing'); return; }
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.ws?.close();
    this.setState('idle');
  }

  setState(s) { this.state = s; this.onStatus(s); }

  setCapabilities(capabilities, concurrency) {
    this.capabilities = capabilities;
    if (concurrency) this.concurrency = concurrency;
    if (this.state === 'online') this.sendHello();
  }

  // 宿主主动停止后的一段时间内，用固定短间隔重试而不是指数退避：宿主随时可能被下一条
  // CLI 命令叫回来，"停掉后马上又用"是最常见的序列。窗口过了再回到常规退避。
  inHostStoppedWindow() {
    return this.hostStoppedUntil > Date.now();
  }

  connect() {
    if (this.stopped) return;
    this.setState(this.inHostStoppedWindow() ? 'host_stopped' : 'connecting');
    let ws;
    try {
      ws = new this.WebSocketImpl(`ws://127.0.0.1:${this.port}/executor`);
    } catch (e) { this.scheduleRetry(); return; }
    this.ws = ws;
    ws.onopen = () => { this.retryDelay = RECONNECT_BASE_MS; this.sendHello(); };
    ws.onmessage = async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      await this.handleMessage(msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.state === 'rejected') return; // 凭据失效：停止重试，等人重新配对
      if (!this.stopped) this.scheduleRetry();
    };
    ws.onerror = () => { try { ws.close(); } catch {} };
  }

  scheduleRetry() {
    if (this.stopped || this.state === 'rejected' || this.state === 'needs_pairing') return;
    const hostStopped = this.inHostStoppedWindow();
    this.setState(hostStopped ? 'host_stopped' : 'offline_wait');
    if (hostStopped) {
      this.log(`host stopped, retry in ${HOST_STOPPED_RETRY_MS}ms`);
      this.retryTimer = setTimeout(() => this.connect(), HOST_STOPPED_RETRY_MS);
      return;
    }
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, RECONNECT_CAP_MS);
    this.log(`reconnect in ${delay}ms`);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  async sendHello() {
    const { credential } = await this.storage.get(['credential']);
    if (!credential) { this.setState('needs_pairing'); this.ws?.close(); return; }
    this.send({ type: 'hello', credential, capabilities: this.capabilities, concurrency: this.concurrency });
  }

  send(msg) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg));
  }

  async handleMessage(msg) {
    switch (msg.type) {
      case 'hello_ok':
        this.hostStoppedUntil = 0;
        this.setState('online');
        await this.storage.set({ executorName: msg.name });
        await this.flushOutbox(); // 重连补交在途结果
        break;
      case 'shutting_down':
        // 用户主动停止了宿主（不是掉线）：显示可解释的状态，并把重连调快（ADR-0008）
        this.log('host stopped by user');
        this.hostStoppedUntil = Date.now() + HOST_STOPPED_FAST_MS;
        this.setState('host_stopped');
        this.ws?.close();
        break;
      case 'hello_rejected':
        this.log('credential rejected');
        await this.storage.remove(['credential']);
        this.setState('rejected');
        this.ws?.close();
        break;
      case 'paired':
        await this.storage.set({ credential: msg.credential, executorName: msg.name });
        this.onPaired(msg.name);
        this.sendHello();
        break;
      case 'pair_rejected':
        this.log('pair rejected: ' + msg.message);
        this.onStatus('pair_failed', msg.message);
        break;
      case 'invoke':
        this.onInvoke(msg);
        break;
      case 'query_capabilities': {
        const caps = this.onQueryCapabilities ? await this.onQueryCapabilities() : this.capabilities;
        this.send({ type: 'capabilities', requestId: msg.requestId, capabilities: caps });
        break;
      }
      case 'cancel':
        this.onInvoke({ ...msg, cancelled: true });
        break;
    }
  }

  // 认领用户已在配对页确认的令牌（扩展侧发起，Origin 为扩展）
  claimPairToken(token) {
    const doClaim = () => this.send({ type: 'pair', token, browser: this.browser });
    if (this.state === 'online' || this.ws?.readyState === 1) { doClaim(); return; }
    // 未连接（尚无凭据）时先建连接
    const ws = new this.WebSocketImpl(`ws://127.0.0.1:${this.port}/executor`);
    this.ws = ws;
    ws.onopen = doClaim;
    ws.onmessage = async (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      await this.handleMessage(msg);
    };
    ws.onclose = () => { if (this.ws === ws) { this.ws = null; if (!this.stopped && this.state !== 'rejected') this.scheduleRetry(); } };
    ws.onerror = () => { try { ws.close(); } catch {} };
  }

  // 掉线补交：结果先落盘再发送；重连成功后重发未确认的在途结果（ADR-0002 宽限语义）。
  async sendResult(id, result) { await this.rememberOutbox(id, { type: 'result', id, result }); }
  async sendError(id, code, message) { await this.rememberOutbox(id, { type: 'invoke_error', id, code, message }); }

  async rememberOutbox(id, msg) {
    const { outbox = {} } = await this.storage.get(['outbox']);
    outbox[id] = msg;
    await this.storage.set({ outbox });
    this.send(msg);
  }

  async flushOutbox() {
    const { outbox = {} } = await this.storage.get(['outbox']);
    for (const msg of Object.values(outbox)) this.send(msg);
    // 宿主收到后会 finish 并回 ack；无 ack 协议时保守清空（宿主宽限期内已收到即达成目的）
    await this.storage.set({ outbox: {} });
  }
}