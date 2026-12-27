// 执行器通道客户端：连接、配对认领、hello、指数退避重连（ADR-0002）。
// 与宿主协议见 crates/host/src/protocol.rs（常量在此复制，扩展不依赖宿主）。
import {
  HOST_STOPPED_RETRY_MS, HOST_STOPPED_FAST_MS, isVersionCompatible,
} from './protocol.js';

export const RECONNECT_BASE_MS = 1000;
// 封顶 5s，不是 30s：对端是回环上的本地守护进程，连不上是"它没起"，不是"网络不好"。
// 封顶 30s 时，宿主刚被拉起的那条命令有相当概率撞进退避空档——同一条命令过 20 秒再跑
// 就成功，看起来像随机失败（实测 Firefox 重载后 45s 才回线）。失败连接在回环上一次是
// 微秒级，5s 一轮的代价可以忽略；真正需要休眠时靠 alarms 唤醒。
export const RECONNECT_CAP_MS = 5000;
// 宿主优雅期 10s（SHUTDOWN_GRACE_MS）+ 余量：万一宿主没按剧本关连接，我们也不能一直干等
export const STOP_WATCHDOG_MS = 15_000;
// 建连阶段的上限。回环上握手是微秒级，8 秒还没 open 就是出事了（端口被僵尸进程占着、
// 防火墙丢包）。没有这条上限时会永远停在"正在连接宿主…"，见 connect() 的 lost()。
export const HANDSHAKE_TIMEOUT_MS = 8000;
// 宿主断联后的会话宽限（ADR-0020）：与宿主 OFFLINE_GRACE_MS 对齐。宽限内继续重连；
// 重连到同一宿主会话（hostSessionId 相同）则继续，会话变了或宽限到期就立即终止执行中调用。
export const SESSION_LOST_GRACE_MS = 10_000;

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
  constructor({ port = 19420, storage, WebSocketImpl = WebSocket, browser = detectBrowser(), version = '', onInvoke, onStatus, onPaired, onSessionLost = null, logger = () => {}, invocationLog = null, sessionGraceMs = SESSION_LOST_GRACE_MS }) {
    this.port = port;
    this.storage = storage;
    this.WebSocketImpl = WebSocketImpl;
    this.browser = browser;
    this.version = version; // 扩展 manifest 版本，hello 时上报；与宿主版本按主/次版本判定兼容（ADR-0019）
    this.hostVersion = '';  // 宿主最近一次在 paired / hello_ok / incompatible 里上报的版本
    this.hostSessionId = ''; // 宿主本次进程的会话标识（hello_ok 下发，用于断联重连时判断会话是否还在，ADR-0020）
    this.onSessionLost = onSessionLost;
    this.sessionGraceMs = sessionGraceMs;
    this.sessionAtRisk = false;      // 连接断开后处于会话宽限期
    this.sessionGraceTimer = null;
    this.shuttingDown = false;       // 当前连接已收到 shutting_down（不算断联失败）
    this.onInvoke = onInvoke ?? (() => {});
    this.onStatus = onStatus ?? (() => {});
    this.onPaired = onPaired ?? (() => {});
    this.log = logger;
    this.invocationLog = invocationLog; // 调用记录（ADR-0010）
    this.executorName = browser;
    this.ws = null;
    this.state = 'idle'; // idle | connecting | online | needs_pairing | rejected | incompatible | host_stopped
    this.retryDelay = RECONNECT_BASE_MS;
    this.retryTimer = null;
    this.stopWatchdog = null;
    this.connectTimer = null;   // 建连阶段的超时（见 connect）
    // 宿主被用户主动停止后的加速重连窗口（见 scheduleRetry）
    this.hostStoppedUntil = 0;
    this.capabilities = [];
    this.concurrency = 4;
    this.stopped = false;
    this.onQueryCapabilities = null; // 注入：实时返回能力摘要（ADR-0001 宿主无镜像）
    this.onQuerySource = null; // 注入：按标识读取已安装源码（`agentscript source` 只读查询）
    this.onQueryFind = null; // 注入：只读检索已装脚本（`agentscript find`）
    this.onQueryDebug = null; // 注入：读取/清除调试快照（`agentscript debug show/clear`）
    this.onQueryCapture = null; // 注入：读取/等待/清除开发会话观测快照（`agentscript capture`）
    this.onOfferInstall = null; // 注入：接收宿主转发的待审草稿（`agentscript install` 预填批准卡片）
    // 选项页查询任务/取消控制消息的请求-响应台账（ADR-0020）
    this.pendingRequests = new Map();
    this.requestSeq = 0;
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
    clearTimeout(this.stopWatchdog);
    clearTimeout(this.connectTimer);
    this.clearSessionGrace();
    this.failPendingRequests('offline');
    this.ws?.close();
    this.setState('idle');
  }

  // 用户在设置页明确要求"清除本机凭据"（ADR-0013：先勾选才可点）。
  // 之后既不能重连（没有凭据，连上只会被拒），也不能停在 offline_wait 让人以为宿主没起。
  async clearCredential() {
    this.stopped = true; // 先停重连：close 触发的 onclose 不得又排一次重试
    clearTimeout(this.retryTimer);
    clearTimeout(this.stopWatchdog);
    clearTimeout(this.connectTimer);
    this.clearSessionGrace();
    this.failPendingRequests('offline');
    try { this.ws?.close(); } catch { /* 连接可能已经没了 */ }
    this.ws = null;
    try {
      await this.storage.remove(['credential']);
    } finally {
      // 无论删凭据成败都要恢复 stopped：留着 true 的话扩展再也连不回宿主，
      // 而"存储写不进去"这种故障恰恰最需要用户能重新配对来救。
      this.setState('needs_pairing');
      this.stopped = false;
    }
  }

  // 收到 shutting_down 后等宿主自己收起连接；等不到就自救（宿主僵死/被强杀）
  armStopWatchdog() {
    clearTimeout(this.stopWatchdog);
    this.stopWatchdog = setTimeout(() => {
      if (this.state !== 'host_stopped') return;
      this.log('host did not close the connection, closing it ourselves');
      try { this.ws?.close(); } catch {}
    }, STOP_WATCHDOG_MS);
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

  // "现在该去连一下"的状态集合。宿主被 stop 过之后状态会停在 host_stopped——
  // 若把它排除在外，事件页被浏览器挂起、重连定时器随之蒸发之后，扩展就再也
  // 走不回线上（实测 Firefox：宿主重启后 firefox 永久离线，只能靠点图标救命）。
  needsConnection() {
    if (this.stopped) return false;
    return this.state === 'idle' || this.state === 'offline_wait' || this.state === 'host_stopped' || this.state === 'incompatible';
  }

  // manual：由用户点「重新连接」触发。加速重连窗口内默认不显示「正在连接」——那是宿主
  // 被 stop 之后每 5 秒一次的后台重试，界面上闪一下反而吵。但手动点击是明确的"现在就连"，
  // 必须如实表现出这次尝试，否则点了跟没点一样（用户原话：点了前端无反应）。
  connect(manual = false) {
    if (this.stopped) return;
    // 已经排好的重试作废：手动重连会走到这里，而 host_stopped 期间本来就挂着一个 5s
    // 的重试定时器。不清掉的话它到点又建一条连接，前一条就成了没人管的野 socket。
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    // 不兼容状态的自动重试保持原状态，不闪回「正在连接」；手动点击才如实显示尝试过程
    if (!(this.state === 'incompatible' && !manual))
      this.setState(this.inHostStoppedWindow() && !manual ? 'host_stopped' : 'connecting');
    this.shuttingDown = false; // 新连接尚未收到 shutting_down
    let ws;
    try {
      ws = new this.WebSocketImpl(`ws://127.0.0.1:${this.port}/executor`);
    } catch (e) { this.scheduleRetry(); return; }
    this.ws = ws;

    // 这次尝试失败后的一次性收场。必须幂等：浏览器对失败的连接可能先后派发 error 和
    // close（也可能只派发其中一个，见下面的注释），两条路都走到这里。
    const lost = () => {
      if (this.ws !== ws) return;      // 已经收过场，或已被更新的连接顶替
      this.ws = null;
      this.failPendingRequests('offline');
      clearTimeout(this.connectTimer);
      if (this.state === 'rejected') return;   // 凭据失效：停止重试，等人重新配对
      // 在线连接意外断开（不是收到 shutting_down）：启动会话宽限，等重连确认宿主会话是否还在；
      // 宽限期间不停止执行中的脚本（ADR-0020）。
      if (!this.stopped && this.state === 'online' && !this.shuttingDown) this.startSessionGrace();
      if (!this.stopped) this.scheduleRetry();
    };

    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(lost, HANDSHAKE_TIMEOUT_MS);

    // 退避在握手成功（hello_ok 兼容）时才归零：对端可达但不兼容时也要维持 1s→5s 退避
    ws.onopen = () => { clearTimeout(this.connectTimer); this.sendHello(); };
    ws.onmessage = async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      await this.handleMessage(msg);
    };
    ws.onclose = lost;
    // 宿主没起时连接是在建立阶段失败的：实测（Firefox 与 undici 一致）这种失败**只派发
    // error，不派发 close**，readyState 一直停在 0。原先只靠 onclose 收场，于是扩展
    // 重载后遇到"宿主没在跑"就永远卡在「正在连接宿主…」：不重试、不报错、点重新连接
    // 也没用（点了还是 connecting）。
    // 但收场必须在 close() **之前**：对着还在 CONNECTING 的 socket 调 close() 会同步再派发
    // 一次 error，于是 onerror → close() → onerror …… 直接爆栈，后台脚本当场死掉。
    // 先 lost() 把 this.ws 置空，再进来的一轮就会在 lost() 的第一行返回。
    ws.onerror = () => {
      const wasCurrent = this.ws === ws;
      lost();
      if (wasCurrent) { try { ws.close(); } catch {} }
    };
  }

  scheduleRetry() {
    if (this.stopped || this.state === 'rejected' || this.state === 'needs_pairing') return;
    // 版本不兼容：保持 incompatible 状态（不闪回 offline_wait/connecting），按常规退避继续重试，
    // 对端升级后下一次握手成功即自动恢复 online。
    if (this.state === 'incompatible') {
      const delay = this.retryDelay;
      this.retryDelay = Math.min(this.retryDelay * 2, RECONNECT_CAP_MS);
      this.log(`host incompatible, retry in ${delay}ms`);
      clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => this.connect(), delay);
      return;
    }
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
    this.send({ type: 'hello', credential, version: this.version, capabilities: this.capabilities, concurrency: this.concurrency });
  }

  hostVersionCompatible(hostVersion) {
    return isVersionCompatible(hostVersion, this.version);
  }

  // 进入版本不兼容：保留凭据（仍有效，不触发重新配对），断开当前连接并排一次自动重试。
  clearSessionGrace() {
    clearTimeout(this.sessionGraceTimer);
    this.sessionGraceTimer = null;
    this.sessionAtRisk = false;
  }

  // 断联后保留会话 10 秒：期间自动重连；重连到同一 hostSessionId 就继续，
  // 会话变了（宿主重启，pending 丢失）或到期仍没重连上，立即硬终止扩展端全部执行中调用。
  startSessionGrace() {
    if (this.sessionAtRisk || this.stopped) return;
    this.sessionAtRisk = true;
    clearTimeout(this.sessionGraceTimer);
    this.sessionGraceTimer = setTimeout(() => {
      this.sessionGraceTimer = null;
      if (!this.sessionAtRisk) return;
      this.endHostSession('grace expired').catch((e) => this.log(`endHostSession failed: ${e?.message ?? e}`));
    }, this.sessionGraceMs);
    this.log(`host connection lost, holding active invocations for up to ${this.sessionGraceMs}ms`);
  }

  async endHostSession(reason) {
    this.clearSessionGrace();
    this.failPendingRequests('offline');
    this.log(`host session lost: ${reason}`);
    try { await this.onSessionLost?.(); }
    catch (e) { this.log(`onSessionLost failed: ${e?.message ?? e}`); }
    // 旧宿主的 pending 已经没了，旧会话的结果/错误补交不进新会话，留着只会越积越多
    try { await this.storage.set({ outbox: {} }); } catch { /* 存储不可用不影响终止执行 */ }
  }

  enterIncompatible(hostVersion) {
    this.hostVersion = typeof hostVersion === 'string' ? hostVersion : '';
    this.hostStoppedUntil = 0;
    clearTimeout(this.stopWatchdog);
    clearTimeout(this.connectTimer);
    this.failPendingRequests('incompatible');
    this.log(`incompatible with host: host=${this.hostVersion || '?'} extension=${this.version || '?'}`);
    this.setState('incompatible');
    const ws = this.ws;
    this.ws = null;
    try { ws?.close(); } catch {}
    this.scheduleRetry();
  }

  send(msg) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg));
  }

  async handleMessage(msg) {
    switch (msg.type) {
      case 'hello_ok': {
        // 宿主版本也要校验：旧宿主不认识版本校验，仍会回不带 hostVersion 的 hello_ok
        if (!this.hostVersionCompatible(msg.hostVersion)) { this.enterIncompatible(msg.hostVersion); break; }
        const sessionId = typeof msg.hostSessionId === 'string' ? msg.hostSessionId : '';
        // 会话宽限期内重连：同一宿主会话→继续会话；会话变了（宿主重启）或没带会话标识→立即终止执行
        if (this.sessionAtRisk) {
          if (sessionId !== '' && sessionId === this.hostSessionId) {
            clearTimeout(this.sessionGraceTimer);
            this.sessionGraceTimer = null;
            this.sessionAtRisk = false;
            this.log('reconnected to the same host session, continuing');
          } else {
            await this.endHostSession('host session changed');
          }
        }
        if (sessionId) this.hostSessionId = sessionId;
        this.hostStoppedUntil = 0;
        this.retryDelay = RECONNECT_BASE_MS;
        this.hostVersion = msg.hostVersion;
        clearTimeout(this.stopWatchdog);
        this.executorName = msg.name ?? this.executorName;
        this.setState('online');
        await this.storage.set({ executorName: msg.name });
        await this.flushOutbox(); // 重连补交在途结果
        break;
      }
      case 'shutting_down':
        // 用户主动停止了宿主（不是掉线）：显示可解释的状态，并把重连调快（ADR-0008）。
        // 但**不主动断线**——宿主那边还有优雅期，在途调用正等着把结果交回去；
        // 我们先断，结果就无处可投，调用方只能等到一句"结果未知"。
        // 连接由宿主在优雅期满后关闭，onclose 会走 host_stopped 的加速重连。
        this.shuttingDown = true;
        this.log('host stopped by user');
        this.hostStoppedUntil = Date.now() + HOST_STOPPED_FAST_MS;
        this.setState('host_stopped');
        this.armStopWatchdog();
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
        // 新扩展面对旧宿主：paired 不带 hostVersion，同样按不兼容处理（保留刚保存的凭据）
        if (!this.hostVersionCompatible(msg.hostVersion)) { this.enterIncompatible(msg.hostVersion); break; }
        this.sendHello();
        break;
      case 'incompatible':
        this.enterIncompatible(msg.hostVersion);
        break;
      case 'pair_rejected':
        this.log('pair rejected: ' + msg.message);
        this.onStatus('pair_failed', msg.message);
        break;
      case 'invoke':
        await this.openInvocation(msg);
        this.onInvoke(msg);
        break;
      case 'query_capabilities': {
        // 透传请求参数：includeDisabled 用于"调不到时再问一次"，把停用说清楚
        const caps = this.onQueryCapabilities ? await this.onQueryCapabilities(msg) : this.capabilities;
        this.send({ type: 'capabilities', requestId: msg.requestId, capabilities: caps });
        break;
      }
      case 'query_source': {
        // 显式只读查询：只回给宿主，不写调用记录/outbox（宿主也不落盘）
        const id = typeof msg.id === 'string' ? msg.id : '';
        let found = null;
        try {
          found = this.onQuerySource ? await this.onQuerySource(id) : null;
        } catch (e) {
          this.log('source query failed: ' + (e?.message ?? e));
        }
        if (found) {
          this.send({ type: 'source', requestId: msg.requestId, ok: true, ...found });
        } else {
          this.send({
            type: 'source',
            requestId: msg.requestId,
            ok: false,
            error: { code: 'CAPABILITY_NOT_FOUND', message: `没有已安装的脚本 ${id}` },
          });
        }
        break;
      }
      case 'query_find': {
        // 只读检索（`agentscript find`）：只回给宿主，不写调用记录/outbox（宿主也不落盘）
        let result;
        try {
          result = this.onQueryFind
            ? await this.onQueryFind(msg)
            : { ok: false, error: { code: 'SYSTEM', message: '执行器未配置检索处理' } };
        } catch (e) {
          result = { ok: false, error: { code: 'SYSTEM', message: e?.message ?? String(e) } };
          this.log('find query failed: ' + (e?.message ?? e));
        }
        if (!result || typeof result !== 'object') {
          result = { ok: false, error: { code: 'SYSTEM', message: '执行器未返回检索结果' } };
        }
        this.send({ type: 'find_result', requestId: msg.requestId, ...result });
        break;
      }
      case 'query_debug': {
        // 调试快照读取/清除（`agentscript debug show/clear`）：只回给宿主，不写调用记录/outbox
        let result;
        try {
          result = this.onQueryDebug
            ? await this.onQueryDebug(msg)
            : { ok: false, error: { code: 'SYSTEM', message: '执行器未配置调试查询处理' } };
        } catch (e) {
          result = { ok: false, error: { code: 'SYSTEM', message: e?.message ?? String(e) } };
          this.log('debug query failed: ' + (e?.message ?? e));
        }
        if (!result || typeof result !== 'object') {
          result = { ok: false, error: { code: 'SYSTEM', message: '执行器未返回调试数据' } };
        }
        this.send({ type: 'debug_result', requestId: msg.requestId, ...result });
        break;
      }
      case 'query_capture': {
        // 开发会话观测（`agentscript capture`）：只读中转脱敏快照/等待/清除，不写调用记录/outbox
        let result;
        try {
          result = this.onQueryCapture
            ? await this.onQueryCapture(msg)
            : { ok: false, error: { code: 'SYSTEM', message: '执行器未配置开发会话采集处理' } };
        } catch (e) {
          result = { ok: false, error: { code: 'SYSTEM', message: e?.message ?? String(e) } };
          this.log('capture query failed: ' + (e?.message ?? e));
        }
        if (!result || typeof result !== 'object') {
          result = { ok: false, error: { code: 'SYSTEM', message: '执行器未返回开发会话采集数据' } };
        }
        this.send({ type: 'capture_result', requestId: msg.requestId, ...result });
        break;
      }
      case 'offer_install': {
        // 宿主转发的待审草稿（`agentscript install`）：扩展解析校验、打开批准卡片后确认接收。
        // 回复只表示「已接收并展示」，不是批准——用户点击批准才入库（ADR-0006）。
        let result;
        try {
          result = this.onOfferInstall
            ? await this.onOfferInstall(msg)
            : { ok: false, error: { code: 'SYSTEM', message: '执行器未配置安装处理' } };
        } catch (e) {
          result = { ok: false, error: { code: 'SYSTEM', message: e?.message ?? String(e) } };
        }
        if (!result || typeof result !== 'object') {
          result = { ok: false, error: { code: 'SYSTEM', message: '执行器未返回安装结果' } };
        }
        this.send({ type: 'install_offer', requestId: msg.requestId, ...result });
        break;
      }
      case 'tasks':
      case 'cancel_result':
        this.resolveRequest(msg);
        break;
      case 'cancel':
        if (msg.reason === 'cancelled') {
          // 用户取消：由引擎硬终止（关临时页、清定时器与导航监听），关闭后发 INVOCATION_CANCELLED 结算
          await this.onInvoke({ ...msg, cancelled: true });
        } else {
          // 宿主在自身超时/停止上放弃等待：宿主已按 TIMEOUT / EXECUTOR_OFFLINE 收场，
          // 执行器只负责硬终止，不另发一个宿主不会认的结果；调用记录记 UNKNOWN（不知道结果）
          await this.settleInvocation(msg.id, { status: 'UNKNOWN' });
          await this.onInvoke({ ...msg, cancelled: true });
        }
        break;
    }
  }

  // ---- 选项页任务视图与取消（ADR-0020）----
  // 请求-响应走同一条已认证执行器连接；宿主按 requestId 回 tasks / cancel_result。
  sendRequest(msg, timeoutMs) {
    if (this.ws?.readyState !== 1) return Promise.resolve({ ok: false, reason: 'offline' });
    const requestId = `req-${++this.requestSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pendingRequests.has(requestId)) return;
        this.pendingRequests.delete(requestId);
        resolve({ ok: false, reason: 'timeout' });
      }, timeoutMs);
      this.pendingRequests.set(requestId, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
      });
      this.send({ ...msg, requestId });
    });
  }

  resolveRequest(msg) {
    const waiter = this.pendingRequests.get(msg.requestId);
    if (!waiter) return;
    this.pendingRequests.delete(msg.requestId);
    waiter.resolve(msg);
  }

  failPendingRequests(reason) {
    const waiters = [...this.pendingRequests.values()];
    this.pendingRequests.clear();
    for (const w of waiters) w.resolve({ ok: false, reason });
  }

  async listTasks({ timeoutMs = 3000 } = {}) {
    const r = await this.sendRequest({ type: 'query_tasks' }, timeoutMs);
    if (r.ok === false) return r;
    return { ok: true, tasks: Array.isArray(r.tasks) ? r.tasks : [] };
  }

  async cancelInvocations(ids, { timeoutMs = 8000 } = {}) {
    const r = await this.sendRequest({ type: 'cancel_invocations', ids }, timeoutMs);
    if (r.ok === false) return r;
    return { ok: true, result: Array.isArray(r.result) ? r.result : [] };
  }

  async cancelQueued({ timeoutMs = 3000 } = {}) {
    const r = await this.sendRequest({ type: 'cancel_queued' }, timeoutMs);
    if (r.ok === false) return r;
    return { ok: true, result: r.result ?? { cancelled: 0, ids: [] } };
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
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.failPendingRequests('offline');
      if (!this.stopped && this.state === 'online' && !this.shuttingDown) this.startSessionGrace();
      if (!this.stopped && this.state !== 'rejected') this.scheduleRetry();
    };
    ws.onerror = () => { try { ws.close(); } catch {} };
  }

  // ---- 调用记录（ADR-0010）----
  // 名称与版本取自 hello 上报的能力快照：记录里只有标识的话，脚本改名覆盖之后
  // 三个月前那条记录就没法读了。
  async openInvocation(msg) {
    if (!this.invocationLog) return;
    const id = msg.capability ?? msg.name ?? '';
    const cap = this.capabilities.find((c) => c.id === id);
    try {
      await this.invocationLog.begin({
        id: msg.id,
        capability: id,
        name: cap?.name,
        version: cap?.version,
        params: msg.params,
      });
    } catch (e) { this.log('invocation log begin failed: ' + (e?.message ?? e)); }
  }

  async settleInvocation(id, patch) {
    if (!this.invocationLog) return;
    try { await this.invocationLog.settle(id, patch); }
    catch (e) { this.log('invocation log settle failed: ' + (e?.message ?? e)); }
  }

  // 掉线补交：结果先落盘再发送；重连成功后重发未确认的在途结果（ADR-0002 宽限语义）。
  // debug 仅在 `run --debug` 时附带（debugId/expiresAt/清单摘要），诊断明细不进调用记录。
  async sendResult(id, result, bytes, debug) {
    const msg = { type: 'result', id, result };
    if (debug) msg.debug = debug;
    await this.rememberOutbox(id, msg);
    await this.settleInvocation(id, bytes == null ? { status: 'ok' } : { status: 'ok', resultBytes: bytes });
  }
  async sendError(id, code, message, bytes, debug) {
    const msg = { type: 'invoke_error', id, code, message };
    if (debug) msg.debug = debug;
    await this.rememberOutbox(id, msg);
    await this.settleInvocation(id, bytes == null ? { status: code } : { status: code, resultBytes: bytes });
  }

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