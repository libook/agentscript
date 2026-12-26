// 临时页面执行引擎（票 05，ADR-0003）。
// 依赖注入 browser API 抽象，便于在 Node 中以 mock 测试全流程；
// 真实环境传 globalThis.chrome / browser。
import { checkInvocation, urlMatchesPattern, parseScript, matchRegexSource } from '@agentscript/core';
import { RESULT_LIMIT_BYTES, INVOCATION_CANCELLED_RUNNING_MESSAGE } from './protocol.js';

// 加载轮询间隔。判定"稳定"需要连续两次读到同一 URL，故实际比页面就绪多花一个间隔。
const LOAD_POLL_MS = 50;

// 注入期断言的失败哨兵：脚本自己也可能 throw，用一段够独特的前缀把两者分开。
// 后面跟的是实际 URL，报错时直接给用户看。
const NAVIGATED_SENTINEL = '__AGENTSCRIPT_PAGE_NAVIGATED__';
// 兼容性断言未通过的哨兵：和脚本普通报错分开，映射为 PAGE_INCOMPATIBLE。
const INCOMPATIBLE_SENTINEL = '__AGENTSCRIPT_PAGE_INCOMPATIBLE__';
// 网络权限越界的哨兵（ADR-0021）：跨域请求或未在 @methods 声明的方法，映射为 PERMISSION_DENIED。
const PERMISSION_DENIED_SENTINEL = '__AGENTSCRIPT_PERMISSION_DENIED__';

export class ExecutionEngine {
  constructor({ api, store, channel, logger = () => {} }) {
    this.api = api;         // { tabs, userScripts, webNavigation? }
    this.store = store;     // ScriptStore
    this.channel = channel; // ChannelClient（sendResult/sendError）
    this.log = logger;
    this.active = new Map(); // invocationId -> { tabId, timer, cancelled, settled, pageClosed }
    this.tabToInvocation = new Map(); // tabId -> invocationId：tabs.onRemoved 反查（L1）
  }

  // 通道 onInvoke 入口
  async handleInvoke(msg) {
    if (msg.cancelled) return this.cancel(msg.id, msg);
    const { id, capability, name, params } = msg;
    // 宿主按能力标识派发；短名兜底只为兼容旧宿主（同一版本两端一起换）
    const scripts = await this.store.list();
    const script = capability
      ? scripts.find((s) => s.id === capability)
      : scripts.find((s) => s.name === name);
    const label = capability ?? name;
    if (!script) return this.channel.sendError(id, 'CAPABILITY_NOT_FOUND', `能力 ${label} 不存在`);
    // 停用的脚本不进能力清单，但可能有人拿着过期清单直接点名调用——按同样语义拒绝，
    // 并说明"已停用"，Agent 才能给出正确建议（去选项页启用，而不是去装一个）
    if (script.enabled === false)
      return this.channel.sendError(id, 'CAPABILITY_NOT_FOUND', `能力 ${script.id} 已停用，可在扩展选项页启用`);

    // 1-2. 参数校验 + 入口渲染 + match 校验（不开页）
    const check = checkInvocation(script, params);
    if (!check.ok) return this.channel.sendError(id, check.error.code, check.error.message);

    let tabId = null;
    // 取消信号（ADR-0020）：可打断正在等待的加载/执行，且 cancel() 能在 finally 收完页后
    // 等到 record.done，再按「页面已关闭」结算 INVOCATION_CANCELLED。
    let rejectCancel;
    const cancelPromise = new Promise((_, reject) => { rejectCancel = reject; });
    cancelPromise.catch(() => {}); // 取消的 rejection 由 record.cancelled 统一处理
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const record = {
      tabId: null, timer: null, cancelled: false, cancelReported: false,
      pageClosed: false, settled: false,
      stopWatch: null, cancelPromise, rejectCancel, done,
    };
    this.active.set(id, record);
    // 单一时间预算：页面加载等待与脚本执行共享 @timeout（spec：加载等待计入超时）
    const deadline = Date.now() + script.timeoutSeconds * 1000;
    try {
      // 3. 开 tab
      const tab = await this.api.tabs.create({ url: check.url, active: script.visible === true });
      tabId = tab.id;
      record.tabId = tabId;
      this.tabToInvocation.set(tabId, id);
      await this.rememberTab(id, tabId);
      if (record.cancelled || record.pageClosed) return;

      // 4. 等加载完成
      await this.waitForLoad(tabId, deadline, check.url, record);
      if (record.cancelled || record.pageClosed) return;

      // 注入前一刻复核实际 URL：必须在 @match 内，且不得落在 @exclude 内
      const current = await this.api.tabs.get(tabId);
      const currentUrl = current.url ?? '';
      if (!script.matches.some((p) => urlMatchesPattern(currentUrl, p))) {
        return this.fail(id, 'URL_MISMATCH', `页面实际 URL ${currentUrl} 不在 @match 范围内（可能被重定向到登录页）`);
      }
      if ((script.excludes ?? []).some((p) => urlMatchesPattern(currentUrl, p)))
        return this.fail(id, 'URL_MISMATCH', `页面实际 URL ${currentUrl} 落在 @exclude 排除范围内`);

      // 5. 注入执行，等 Promise。
      // 导航监听必须先挂、再注入：提交可能发生在 execute 返回之后、等待逻辑建立之前。
      const wrapped = this.wrapScript(script, params);
      const startedAt = Date.now();
      const watch = this.watchNavigation(tabId, startedAt);
      record.stopWatch = watch.stop;
      let results;
      try {
        const execPromise = this.api.userScripts.execute({
          target: { tabId },
          js: [{ code: wrapped }],
          world: 'USER_SCRIPT',
        });
        results = await this.waitExecution(execPromise, deadline, record, watch.promise);
      } finally {
        watch.stop();
      }
      if (record.cancelled || record.pageClosed) return;

      // 6. 结果处理
      const first = Array.isArray(results) ? results[0] : results;
      if (first?.error) return this.failDetail(id, first.error);
      const envelope = first?.result;
      // 包裹脚本把成功/失败都包成 resolved 的包络对象再交回来：Chrome 对 async 脚本的
      // Promise rejection 只返回空 result、不填 error（实测），不能让失败被报成成功 null。
      if (envelope && typeof envelope === 'object' && envelope.__agsEnvelope === 'error')
        return this.failDetail(id, envelope.error);
      const value = envelope && typeof envelope === 'object' && envelope.__agsEnvelope === 'ok'
        ? (envelope.value ?? null)
        : (first?.result ?? null);
      const json = JSON.stringify(value);
      if (json === undefined) return this.fail(id, 'SCRIPT_ERROR', '返回值不可 JSON 序列化');
      const bytes = new TextEncoder().encode(json).length;
      if (bytes > RESULT_LIMIT_BYTES)
        return this.fail(id, 'RESULT_TOO_LARGE', '结果超过 1 MiB 上限', bytes);
      if (!this.claimSettlement(record)) return;
      this.channel.sendResult(id, value, bytes); // 字节数进调用记录（出参不入库）
      this.active.delete(id);
    } catch (e) {
      if (record.cancelled || record.pageClosed) return;
      if (e?.code === 'TIMEOUT') return this.fail(id, 'TIMEOUT', `执行超过 ${script.timeoutSeconds}s 超时`);
      const text = String(e?.message ?? e);
      if (this.isChromePageGone(text)) {
        record.pageClosed = true;
        return this.fail(id, 'PAGE_CLOSED', this.pageClosedMessage({ detail: text }));
      }
      this.fail(id, 'SCRIPT_ERROR', text);
    } finally {
      // 7. 无论成败关页。先摘掉反查表：引擎自己关页（或被取消）触发的 onRemoved 不得误报成用户关页
      clearTimeout(record.timer);
      if (tabId != null) this.tabToInvocation.delete(tabId);
      try {
        if (tabId != null) {
          try { await this.api.tabs.remove(tabId); } catch {}
          await this.forgetTab(id);
        }
      } finally {
        this.active.delete(id);
        resolveDone();
      }
    }
  }

  wrapScript(script, params) {
    // 脚本体约定：async (params) => result，或 { assertCompatible?, run } 对象。
    // 入库的是完整 source；执行时重新解析取脚本体与权限声明（@exclude/@methods），
    // 并去掉尾随分号避免 (expr;) 语法错误。
    const parsed = parseScript(script.source);
    const body = parsed.body.replace(/;\s*$/, '');
    const sentinel = JSON.stringify(INCOMPATIBLE_SENTINEL);
    // 说明实际值用，不直接 JSON.stringify 整个值：循环引用会抛，超长对象会淹没报错。
    // 所有结果/异常都包进 resolved 的包络对象：Chrome 对 async 脚本的 rejection 只给空
    // result 不填 error，直接 reject 会让失败在 Chrome 上变成 ok:true / result:null。
    return `(async () => {
  let __agsRestoreNet = () => {};
  try {
    ${this.navigationGuard(parsed.matches, parsed.excludes)}
    __agsRestoreNet = ${this.networkGuard(parsed.methods)};
    const __agsDescribe = (v) => {
      if (v === undefined) return 'undefined';
      if (v === null) return 'null';
      const t = typeof v;
      if (t === 'number' || t === 'boolean' || t === 'bigint' || t === 'symbol') return String(v);
      if (t === 'function') return 'function';
      let s;
      try { s = JSON.stringify(v); } catch { s = undefined; }
      if (s === undefined) return Array.isArray(v) ? 'array' : t === 'string' ? 'string' : 'object';
      return s.length > 120 ? s.slice(0, 117) + '...' : s;
    };
    const __agsIncompatible = (reason) => {
      throw new Error(${sentinel} + reason);
    };
    const __agsEntry = (${body});
    let __agsRun;
    let __agsAssert = null;
    if (typeof __agsEntry === 'function') {
      __agsRun = __agsEntry;
    } else if (__agsEntry !== null && typeof __agsEntry === 'object') {
      if (typeof __agsEntry.run !== 'function') {
        throw new Error('脚本体必须求值为函数，或 { assertCompatible, run } 对象：run ' +
          ('run' in __agsEntry ? '必须是函数，实际是 ' + __agsDescribe(__agsEntry.run) : '缺失'));
      }
      if ('assertCompatible' in __agsEntry && typeof __agsEntry.assertCompatible !== 'function') {
        throw new Error('assertCompatible 必须是函数，实际是 ' + __agsDescribe(__agsEntry.assertCompatible));
      }
      __agsRun = __agsEntry.run;
      __agsAssert = 'assertCompatible' in __agsEntry ? __agsEntry.assertCompatible : null;
    } else {
      throw new Error('脚本体必须求值为函数，或 { assertCompatible, run } 对象，实际是 ' + __agsDescribe(__agsEntry));
    }
    const __agsParams = ${JSON.stringify(params)};
    if (__agsAssert) {
      let __agsResult;
      try {
        __agsResult = await __agsAssert.call(__agsEntry, __agsParams);
      } catch (e) {
        if (e instanceof Error) {
          const m = typeof e.message === 'string' ? e.message.trim() : '';
          __agsIncompatible(m || '兼容性断言未通过（抛出了 Error，但没有 message）');
        }
        __agsIncompatible('兼容性断言未通过（抛出了 ' + __agsDescribe(e) + '）');
      }
      if (__agsResult !== true) {
        __agsIncompatible('兼容性断言未通过（返回 ' + __agsDescribe(__agsResult) + '）');
      }
    }
    const __agsValue = await __agsRun.call(__agsEntry, __agsParams);
    return { __agsEnvelope: 'ok', value: __agsValue };
  } catch (e) {
    return { __agsEnvelope: 'error', error: e && typeof e.message === 'string' ? e.message : String(e) };
  } finally {
    // 还原页面内被替换的请求入口：每页独立执行，恢复是为了不污染脚本前后同世界的环境
    try { __agsRestoreNet(); } catch (__agsRestoreNetErr) {}
  }
})()`;
  }

  // 把页面返回的错误串映射成协议错误码：兼容性断言未通过、网络权限越界、注入期导航、其余脚本报错。
  failDetail(id, detail) {
    const text = String(detail ?? '');
    if (text.includes(INCOMPATIBLE_SENTINEL)) {
      const idx = text.indexOf(INCOMPATIBLE_SENTINEL);
      const reason = text.slice(idx + INCOMPATIBLE_SENTINEL.length).trim();
      return this.fail(id, 'PAGE_INCOMPATIBLE', reason || '兼容性断言未通过');
    }
    if (text.includes(PERMISSION_DENIED_SENTINEL)) {
      const idx = text.indexOf(PERMISSION_DENIED_SENTINEL);
      const reason = text.slice(idx + PERMISSION_DENIED_SENTINEL.length).trim();
      return this.fail(id, 'PERMISSION_DENIED', reason || '脚本的网络请求超出同源或 @methods 允许范围');
    }
    // 注入那一刻页面已经不在允许范围内了：这不是脚本的错，重试才有意义
    if (text.includes(NAVIGATED_SENTINEL)) {
      const actual = text.split(NAVIGATED_SENTINEL)[1].trim();
      return this.fail(id, 'PAGE_NAVIGATED', `注入时页面已跳走，实际地址 ${actual} 不在 @match 范围内或落在 @exclude 排除范围内`);
    }
    if (this.isChromePageGone(text)) {
      const record = this.active.get(id);
      if (record) record.pageClosed = true;
      return this.fail(id, 'PAGE_CLOSED', this.pageClosedMessage({ detail: text }));
    }
    return this.fail(id, 'SCRIPT_ERROR', text);
  }

  // 结算幂等位：同一次调用只发一个终态。用户关页、引擎自关、取消、超时可能同时发生，
  // 没有这个位就会先发 PAGE_CLOSED 再发 TIMEOUT，宿主那边只能任选其一。
  claimSettlement(record) {
    if (!record || record.settled) return false;
    record.settled = true;
    return true;
  }

  // 执行期间临时页面被关闭（L1）：很可能用户关了该标签页/窗口。
  // 由 background 的 tabs.onRemoved 转发进来。引擎自己关页前已摘除 tabToInvocation，
  // 已结算/已取消的调用不匹配，因此只会命中"执行途中被外部关掉"这一种情况。
  handleTabRemoved(tabId, removeInfo = {}) {
    const id = this.tabToInvocation.get(tabId);
    if (id == null) return false;
    const record = this.active.get(id);
    if (!record || record.tabId !== tabId) return false;
    // 取消已在进行（马上由引擎自己关页）或已经结算过：都不要再报 PAGE_CLOSED
    if (record.cancelled || !this.claimSettlement(record)) return false;
    record.pageClosed = true;
    clearTimeout(record.timer);
    record.stopWatch?.();
    // 打断正在等待的加载/执行：waitExecution 直接竞争 cancelPromise，waitForLoad 轮询检查 pageClosed
    const e = new Error('page closed');
    e.code = 'PAGE_CLOSED';
    record.rejectCancel?.(e);
    this.channel.sendError(
      id,
      'PAGE_CLOSED',
      this.pageClosedMessage({ windowClosing: removeInfo?.isWindowClosing === true }),
    );
    return true;
  }

  // Chrome 关页/关窗时给出的英文错误串（P3 兜底）：onRemoved 事件漏投或 execute 先一步失败时，
  // 靠它把错误认成 PAGE_CLOSED，而不是一个像脚本写坏的 SCRIPT_ERROR。
  isChromePageGone(text) {
    return /Tab containing frame with ID 0 was removed\.|No tab with id/.test(String(text ?? ''));
  }

  // PAGE_CLOSED 的 message。isWindowClosing 只体现在文案上（P8），错误码语义一致。
  pageClosedMessage({ windowClosing = false, detail = '' } = {}) {
    const target = windowClosing ? '窗口' : '标签页';
    const base = `执行期间临时页面被关闭（很可能你关了该${target}），脚本可能已执行一部分、不会再继续；写操作请先向用户确认是否已生效，只读可重试`;
    return detail ? `${base}（${detail}）` : base;
  }

  // 注入期再断言一次实际落点（ADR-0015 / ADR-0021）：@match 内且不在 @exclude 内。
  // 宿主侧那道检查到注入之间有个窗口，页面可能已经跳走（重定向到登录页是最常见的）；
  // 判断放在页面里做——core 的匹配语义已经编译成正则源码，这里只 test 一下，
  // 不把第二份匹配实现带进页面。比较串带归一化端口（http 80 / https 443），
  // 与 urlMatchesPattern 的口径一致。
  navigationGuard(matches, excludes = []) {
    const re = JSON.stringify(matchRegexSource(matches));
    const excludeRe = JSON.stringify(matchRegexSource(excludes));
    const url = '((function(){var p=String(location.protocol).toLowerCase();var h=String(location.hostname).toLowerCase();var t=location.port||(p==="http:"?"80":p==="https:"?"443":"");return p+"//"+h+(t?":"+t:"")+location.pathname+location.search;})())';
    // 报错用真实地址（location.href）给用户看，比较串保留归一化端口只供匹配
    return `{var __agsUrl=${url};if(!new RegExp(${re}).test(__agsUrl)||new RegExp(${excludeRe}).test(__agsUrl))throw new Error(${JSON.stringify(NAVIGATED_SENTINEL)}+" "+String(location.href));}`;
  }

  // 脚本网络权限守卫（ADR-0021）：同源边界 + @methods 白名单，在页面内包裹请求入口。
  // 这不是防蓄意恶意脚本的沙箱（脚本仍可经 img.src 等旁路发请求，无法在页面内全堵），
  // 而是对已批准脚本的运行时护栏；越界请求抛带哨兵的错，由 failDetail 映射为 PERMISSION_DENIED。
  // 为什么不用 userScripts.configureWorld 的 connect-src 'self'：USER_SCRIPT 世界的 CSP
  // self-origin 是扩展自身（chrome-extension://<id>），不是宿主页面；写 'self' 会把同源页面
  // 请求一起拦掉（见 ADR-0021）。
  networkGuard(methods) {
    const allowed = JSON.stringify(methods ?? ['GET', 'HEAD']);
    const sentinel = JSON.stringify(PERMISSION_DENIED_SENTINEL);
    return `(function () {
    var __agsDeny = function (reason) { throw new Error(${sentinel} + reason); };
    var __agsLoc = typeof location !== 'undefined' ? location : null;
    var __agsProto = __agsLoc && __agsLoc.protocol ? String(__agsLoc.protocol).toLowerCase() : '';
    var __agsHost = __agsLoc && __agsLoc.hostname ? String(__agsLoc.hostname).toLowerCase() : '';
    var __agsDefaultPort = __agsProto === 'http:' ? '80' : __agsProto === 'https:' ? '443' : '';
    var __agsPort = __agsLoc && __agsLoc.port ? String(__agsLoc.port) : __agsDefaultPort;
    var __agsOrigin = __agsProto + '//' + __agsHost + (__agsPort ? ':' + __agsPort : '');
    var __agsBase = __agsLoc && __agsLoc.href ? String(__agsLoc.href) : (__agsOrigin + '/');
    var __agsMethods = ${allowed};
    var __agsRestore = [];
    var __agsUrl = function (raw) {
      if (raw && typeof raw === 'object' && typeof raw.url === 'string') raw = raw.url;
      try { return new URL(String(raw), __agsBase); } catch (e) { return null; }
    };
    var __agsSameOrigin = function (u) {
      var p = String(u.protocol).toLowerCase();
      if (p !== 'http:' && p !== 'https:') return false;
      if (p !== __agsProto) return false;
      if (String(u.hostname).toLowerCase() !== __agsHost) return false;
      var port = u.port ? String(u.port) : (p === 'http:' ? '80' : '443');
      return port === __agsPort;
    };
    var __agsCheckMethod = function (method, api, raw) {
      var m = String(method == null || method === '' ? 'GET' : method).trim().toUpperCase();
      if (__agsMethods.indexOf(m) === -1)
        __agsDeny('请求方法 ' + m + ' 未在 @methods 声明（' + api + ' ' + String(raw) + '）');
    };
    var __agsCheckHttp = function (raw, api) {
      var u = __agsUrl(raw);
      if (u && !__agsSameOrigin(u))
        __agsDeny('跨域请求被拒绝：' + api + ' ' + u.href + ' 与当前页面 ' + __agsOrigin + ' 不同源');
      return u;
    };
    var __agsOrigFetch = typeof globalThis !== 'undefined' ? globalThis.fetch : null;
    if (typeof __agsOrigFetch === 'function') {
      globalThis.fetch = function fetch(input, init) {
        var raw = input && typeof input === 'object' && typeof input.url === 'string' ? input.url : input;
        __agsCheckHttp(raw, 'fetch');
        var method = init && init.method != null ? init.method
          : (input && typeof input === 'object' && input.method ? input.method : 'GET');
        __agsCheckMethod(method, 'fetch', raw);
        return __agsOrigFetch.apply(this, arguments);
      };
      __agsRestore.push(function () { globalThis.fetch = __agsOrigFetch; });
    }
    var __agsXHR = typeof globalThis !== 'undefined' ? globalThis.XMLHttpRequest : null;
    if (__agsXHR && __agsXHR.prototype && typeof __agsXHR.prototype.open === 'function') {
      var __agsOrigOpen = __agsXHR.prototype.open;
      __agsXHR.prototype.open = function open(method, url) {
        __agsCheckHttp(url, 'XMLHttpRequest');
        __agsCheckMethod(method, 'XMLHttpRequest', url);
        return __agsOrigOpen.apply(this, arguments);
      };
      __agsRestore.push(function () { __agsXHR.prototype.open = __agsOrigOpen; });
    }
    var __agsNav = typeof globalThis !== 'undefined' ? globalThis.navigator : null;
    if (__agsNav && typeof __agsNav.sendBeacon === 'function') {
      var __agsBeaconHost = Object.getPrototypeOf(__agsNav) || __agsNav;
      var __agsOrigBeacon = __agsNav.sendBeacon;
      __agsBeaconHost.sendBeacon = function sendBeacon(url) {
        __agsCheckHttp(url, 'sendBeacon');
        __agsCheckMethod('POST', 'sendBeacon', url);
        return __agsOrigBeacon.apply(this, arguments);
      };
      __agsRestore.push(function () { __agsBeaconHost.sendBeacon = __agsOrigBeacon; });
    }
    var __agsOrigWS = typeof globalThis !== 'undefined' ? globalThis.WebSocket : null;
    if (typeof __agsOrigWS === 'function') {
      var __agsCheckWs = function (raw) {
        var u = __agsUrl(raw);
        if (!u) return;
        var expected = __agsProto === 'https:' ? 'wss:' : __agsProto === 'http:' ? 'ws:' : '';
        var p = String(u.protocol).toLowerCase();
        var port = u.port ? String(u.port) : (p === 'ws:' ? '80' : p === 'wss:' ? '443' : '');
        if (p !== expected || String(u.hostname).toLowerCase() !== __agsHost || port !== __agsPort)
          __agsDeny('跨域 WebSocket 被拒绝：' + u.href + ' 与当前页面 ' + __agsOrigin + ' 不同源');
      };
      var __agsGuardedWS = new Proxy(__agsOrigWS, {
        construct: function (target, args) {
          __agsCheckWs(args[0]);
          __agsCheckMethod('GET', 'WebSocket', args[0]);
          return Reflect.construct(target, args, target);
        },
      });
      globalThis.WebSocket = __agsGuardedWS;
      __agsRestore.push(function () { globalThis.WebSocket = __agsOrigWS; });
    }
    var __agsOrigES = typeof globalThis !== 'undefined' ? globalThis.EventSource : null;
    if (typeof __agsOrigES === 'function') {
      var __agsGuardedES = new Proxy(__agsOrigES, {
        construct: function (target, args) {
          __agsCheckHttp(args[0], 'EventSource');
          __agsCheckMethod('GET', 'EventSource', args[0]);
          return Reflect.construct(target, args, target);
        },
      });
      globalThis.EventSource = __agsGuardedES;
      __agsRestore.push(function () { globalThis.EventSource = __agsOrigES; });
    }
    var __agsFormProto = typeof globalThis !== 'undefined' && typeof globalThis.HTMLFormElement === 'function'
      ? globalThis.HTMLFormElement.prototype : null;
    if (__agsFormProto) {
      var __agsCheckForm = function (form, submitter) {
        var action = (form && form.action) || __agsBase;
        var method = (form && form.method) || 'get';
        if (submitter && typeof submitter.getAttribute === 'function') {
          var fa = submitter.getAttribute('formaction');
          var fm = submitter.getAttribute('formmethod');
          if (fa) action = fa;
          if (fm) method = fm;
        }
        if (String(method).toLowerCase() === 'dialog') return;
        __agsCheckHttp(action, '表单提交');
        __agsCheckMethod(method, '表单提交', action);
      };
      var __agsOrigSubmit = __agsFormProto.submit;
      if (typeof __agsOrigSubmit === 'function') {
        __agsFormProto.submit = function submit() {
          __agsCheckForm(this, null);
          return __agsOrigSubmit.apply(this, arguments);
        };
        __agsRestore.push(function () { __agsFormProto.submit = __agsOrigSubmit; });
      }
      var __agsOrigRequestSubmit = __agsFormProto.requestSubmit;
      if (typeof __agsOrigRequestSubmit === 'function') {
        __agsFormProto.requestSubmit = function requestSubmit(submitter) {
          __agsCheckForm(this, arguments.length ? arguments[0] : null);
          return __agsOrigRequestSubmit.apply(this, arguments);
        };
        __agsRestore.push(function () { __agsFormProto.requestSubmit = __agsOrigRequestSubmit; });
      }
      var __agsDoc = typeof document !== 'undefined' ? document : null;
      if (__agsDoc && typeof __agsDoc.addEventListener === 'function') {
        var __agsOnSubmit = function (ev) {
          var form = ev && ev.target;
          if (!form || typeof form.action !== 'string') return;
          try { __agsCheckForm(form, ev.submitter || null); } catch (e) {
            if (typeof ev.preventDefault === 'function') ev.preventDefault();
            if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
            throw e;
          }
        };
        __agsDoc.addEventListener('submit', __agsOnSubmit, true);
        __agsRestore.push(function () {
          if (typeof __agsDoc.removeEventListener === 'function') __agsDoc.removeEventListener('submit', __agsOnSubmit, true);
        });
      }
    }
    return function () {
      for (var i = __agsRestore.length - 1; i >= 0; i--) {
        try { __agsRestore[i](); } catch (e) {}
      }
    };
  })()`;
  }

  // 4. 等加载完成。
  // 坑：新建 tab 的初始 about:blank 文档本身也是 status='complete'。只判 status 的话，
  // 轮询一旦抢在导航提交之前读到它，就会误判"已加载"，紧接着的 URL 复核读到 about:blank，
  // 报出一个假的 URL_MISMATCH（并发开页时几乎必现）。故要求同时满足：
  //   ① 已离开 about:blank —— 导航确实提交了；
  //   ② 连续两次轮询读到同一 URL —— 不把重定向链的中间页当成终点。
  async waitForLoad(tabId, deadline, expectedUrl, record) {
    let settledUrl = null;
    while (Date.now() < deadline) {
      if (record?.cancelled) {
        const e = new Error('cancelled'); e.code = 'CANCELLED'; throw e;
      }
      if (record?.pageClosed) {
        const e = new Error('page closed'); e.code = 'PAGE_CLOSED'; throw e;
      }
      const tab = await this.api.tabs.get(tabId);
      const url = tab.url ?? '';
      const committed = url !== '' && (url !== 'about:blank' || expectedUrl === 'about:blank');
      if (tab.status === 'complete' && committed) {
        if (url === settledUrl) return; // 同一 URL 连续两次都 complete：判定稳定
        settledUrl = url;
      } else {
        settledUrl = null; // 又开始加载了（重定向/新导航），重新计数
      }
      await new Promise((r) => setTimeout(r, LOAD_POLL_MS));
    }
    const e = new Error('页面加载超时');
    e.code = 'TIMEOUT';
    throw e;
  }

  // 执行期间盯住本标签页的导航。页面被换掉时，脚本所在的执行上下文一起销毁，
  // userScripts.execute 返回的 Promise 从此永远不 settle —— 只靠 @timeout 收场的话，
  // "环境被换掉了"会被报成 TIMEOUT（"跑得太慢"），Agent 会据此调大超时重试，
  // 而这条路永远不会成功。导航一提交就当场收场，语义准确、也不必干等。
  //
  // 依据只用 webNavigation.onCommitted：它只在真的文档提交时触发一次，不像 tabs.onUpdated
  // 在 Firefox 上会把同一 URL 的 loading/url/complete 重复投递（Mozilla bug 1405603），
  // 也不像 DOM 标记那样会在页面里留下可被探测的痕迹、还要求页面必须有 DOM 可写。
  // 事件投递可能晚于提交，所以比的是提交时刻 details.timeStamp，而不是收到时刻；
  // 初始加载的提交早于注入（waitForLoad 已看到 complete），即便迟到也不会误报。
  watchNavigation(tabId, since) {
    const onCommitted = this.api.webNavigation?.onCommitted;
    if (!onCommitted?.addListener) return { promise: new Promise(() => {}), stop() {} };
    let rejectNav;
    const promise = new Promise((_, reject) => { rejectNav = reject; });
    const listener = (details) => {
      if (details?.tabId !== tabId) return;
      if (details.frameId !== 0) return; // 子框架导航不销毁顶层执行上下文
      if (details.documentLifecycle && details.documentLifecycle !== 'active') return; // 预渲染提交不影响当前文档
      if (!(details.timeStamp >= since)) return;
      const e = new Error(`脚本执行期间页面发生导航，执行上下文已销毁（当前地址 ${details.url}）`);
      e.code = 'NAVIGATED';
      rejectNav(e);
    };
    onCommitted.addListener(listener);
    return {
      promise,
      stop() { onCommitted.removeListener(listener); },
    };
  }

  async waitExecution(promise, deadline, record, navigated) {
    try {
      return await Promise.race([this.withTimeout(promise, deadline, record), navigated, record.cancelPromise]);
    } finally {
      clearTimeout(record.timer);
    }
  }

  withTimeout(promise, deadline, record) {
    return new Promise((resolve, reject) => {
      const ms = Math.max(0, deadline - Date.now());
      record.timer = setTimeout(() => {
        const e = new Error('timeout'); e.code = 'TIMEOUT';
        reject(e);
      }, ms);
      promise.then((v) => { clearTimeout(record.timer); resolve(v); },
                   (e) => { clearTimeout(record.timer); reject(e); });
    });
  }

  // bytes 只在"结果算出来了但被拒收"（RESULT_TOO_LARGE）时给：那时大小本身就是答案
  fail(id, code, message, bytes) {
    const record = this.active.get(id);
    if (record && !this.claimSettlement(record)) return;
    this.channel.sendError(id, code, message, bytes);
  }

  // 硬终止（ADR-0020）：置取消标记、停定时器与导航监听、打断等待，等 finally 关掉临时页
  // 并清完记账后才返回。reason='cancelled' 时（用户取消）在页面关闭后以
  // INVOCATION_CANCELLED 结算；宿主超时/停止触发的 cancel 由宿主自己收场，这里不发结果。
  async cancel(id, opts = {}) {
    const record = this.active.get(id);
    if (!record) return false;
    if (!record.cancelled) {
      record.cancelled = true;
      clearTimeout(record.timer);
      record.stopWatch?.();
      record.rejectCancel?.(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }));
    }
    await record.done;
    if (opts.reason === 'cancelled' && !record.cancelReported) {
      record.cancelReported = true;
      if (this.claimSettlement(record))
        await this.channel.sendError?.(id, 'INVOCATION_CANCELLED', opts.message ?? INVOCATION_CANCELLED_RUNNING_MESSAGE);
    }
    return true;
  }

  // 宿主会话丢失（重连到不同 hostSessionId 或宽限到期）：立即硬终止全部执行中调用。
  // 宿主已丢失 pending，结果无处可投，因此只终止不发送结算。
  async terminateAll() {
    const ids = [...this.active.keys()];
    await Promise.all(ids.map((id) => this.cancel(id, { reason: 'session_lost' })));
    return ids;
  }

  // 孤儿 tab 记账：重连后清理（ADR-0002）。
  // storage 是整块读改写，并发开页时必须串行，否则后写覆盖先写：账本丢条目，
  // 掉线重连后就收拾不掉那些孤儿页（实测 4 个并发只记住 1 个）。
  updateLedger(mutate) {
    const run = (this.ledgerChain ?? Promise.resolve()).then(async () => {
      const { orphanTabs = {} } = await this.store.storage.get(['orphanTabs']);
      const next = mutate({ ...orphanTabs });
      await this.store.storage.set({ orphanTabs: next });
      return next;
    });
    this.ledgerChain = run.catch(() => {}); // 一次失败不阻断后续记账
    return run;
  }

  async rememberTab(id, tabId) {
    await this.updateLedger((tabs) => ({ ...tabs, [id]: tabId }));
  }
  async forgetTab(id) {
    await this.updateLedger((tabs) => {
      delete tabs[id];
      return tabs;
    });
  }
  async cleanupOrphans() {
    const { orphanTabs = {} } = await this.store.storage.get(['orphanTabs']);
    // 在途调用认领的页不算孤儿。重连清理把它们一起关掉，正在跑的脚本会当场炸成
    // SCRIPT_ERROR——调用方以为脚本写坏了，实际只是我们自己把页面抽走了。
    const live = new Set(this.queueSnapshot().map((r) => r.tabId).filter((tabId) => tabId != null));
    const ids = Object.keys(orphanTabs).filter((id) => !live.has(orphanTabs[id]));
    for (const id of ids) {
      try { await this.api.tabs.remove(orphanTabs[id]); } catch {}
    }
    if (ids.length) {
      await this.updateLedger((tabs) => {
        for (const id of ids) delete tabs[id]; // 只删清掉的那批，保留期间新记的
        return tabs;
      });
    }
  }

  queueSnapshot() {
    return [...this.active.entries()].map(([id, r]) => ({ id, tabId: r.tabId }));
  }
}