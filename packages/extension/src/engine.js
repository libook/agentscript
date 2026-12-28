// 临时页面执行引擎（票 05，ADR-0003）。
// 依赖注入 browser API 抽象，便于在 Node 中以 mock 测试全流程；
// 真实环境传 globalThis.chrome / browser。
import { checkInvocation, urlMatchesPattern, parseScript, matchRegexSource } from '@agentscript/core';
import { RESULT_LIMIT_BYTES, INVOCATION_CANCELLED_RUNNING_MESSAGE } from './protocol.js';
import { ObservationLog } from './envelope.js';
import { Redactor, redactText, redactHtml, redactUrl } from './redact.js';
import { DebugSnapshotStore, mapStackTrace, MAX_DEBUG_PAGE_HTML_CHARS, MAX_STACK_FRAMES, MAX_DEBUG_CONSOLE_ENTRIES, MAX_DEBUG_SELECTOR_MISSES } from './debug.js';
import { buildRequestObservation, NETWORK_COVERAGE, NETWORK_GAPS, MAX_DEBUG_REQUESTS } from './net-summary.js';

// 加载轮询间隔。判定"稳定"需要连续两次读到同一 URL，故实际比页面就绪多花一个间隔。
const LOAD_POLL_MS = 50;

// 注入期断言的失败哨兵：脚本自己也可能 throw，用一段够独特的前缀把两者分开。
// 后面跟的是实际 URL，报错时直接给用户看。
const NAVIGATED_SENTINEL = '__AGENTSCRIPT_PAGE_NAVIGATED__';
// 兼容性断言未通过的哨兵：和脚本普通报错分开，映射为 PAGE_INCOMPATIBLE。
const INCOMPATIBLE_SENTINEL = '__AGENTSCRIPT_PAGE_INCOMPATIBLE__';
// 网络权限越界的哨兵（ADR-0021）：跨域请求或未在 @methods 声明的方法，映射为 PERMISSION_DENIED。
const PERMISSION_DENIED_SENTINEL = '__AGENTSCRIPT_PERMISSION_DENIED__';

function originOf(rawUrl) {
  try {
    const u = new URL(String(rawUrl));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

export class ExecutionEngine {
  constructor({ api, store, channel, logger = () => {}, debugStore = null, browser = null, now = () => Date.now() }) {
    this.api = api;         // { tabs, userScripts, webNavigation? }
    this.store = store;     // ScriptStore
    this.channel = channel; // ChannelClient（sendResult/sendError）
    this.log = logger;
    this.debugStore = debugStore ?? new DebugSnapshotStore({ logger });
    this.browser = browser ?? channel?.browser ?? 'unknown';
    this.now = now;
    this.active = new Map(); // invocationId -> { tabId, timer, cancelled, settled, pageClosed }
    this.tabToInvocation = new Map(); // tabId -> invocationId：tabs.onRemoved 反查（L1）
  }

  // 通道 onInvoke 入口
  async handleInvoke(msg) {
    if (msg.cancelled) return this.cancel(msg.id, msg);
    const { id, capability, name, params } = msg;
    const debug = msg.debug === true;
    const dbg = debug ? this.newDebugCtx({ capability: capability ?? name ?? null, receivedAt: this.now() }) : null;
    const deliver = {
      result: (value, bytes, summary) => this.channel.sendResult(id, value, bytes, summary),
      error: (code, message, bytes, summary) => this.channel.sendError(id, code, message, bytes, summary),
    };
    const earlyError = async (code, message, stage, capabilityId) => {
      let summary = null;
      if (dbg) {
        if (capabilityId != null) dbg.capability = capabilityId;
        this.debugError(dbg, { code, stage, message });
        summary = await this.settleDebugCtx(dbg, { error: { code, stage, message } });
      }
      return deliver.error(code, message, undefined, summary);
    };
    // 宿主按能力标识派发；短名兜底只为兼容旧宿主（同一版本两端一起换）
    const scripts = await this.store.list();
    const script = capability
      ? scripts.find((s) => s.id === capability)
      : scripts.find((s) => s.name === name);
    const label = capability ?? name;
    if (!script) return earlyError('CAPABILITY_NOT_FOUND', `能力 ${label} 不存在`, 'lookup', label);
    // 停用的脚本不进能力清单，但可能有人拿着过期清单直接点名调用——按同样语义拒绝，
    // 并说明"已停用"，Agent 才能给出正确建议（去选项页启用，而不是去装一个）
    if (script.enabled === false)
      return earlyError('CAPABILITY_NOT_FOUND', `能力 ${script.id} 已停用，可在扩展选项页启用`, 'lookup', script.id);
    return this.startInvocation({ id, script, params, debug, dbg, deliver, trial: false });
  }

  // 选项页编辑器「试跑」（议题 #19 / #21）：当前编辑器内容（含未保存修改）走同一引擎、
  // 同一临时页/同源/@methods 边界与同一诊断采集；不写脚本库、不写调用记录、不经通道/Agent。
  // 诊断快照不写入 debugStore（不会覆盖 Agent 的 `run --debug` 快照），直接随结果返回给编辑器。
  async runTrial({ source, params = {}, id = null } = {}) {
    let prepared;
    try {
      prepared = this.store.prepare(typeof source === 'string' ? source : '');
    } catch (e) {
      const error = { code: e?.code ?? 'SYSTEM', message: e?.message ?? String(e) };
      if (Number.isInteger(e?.line) && e.line > 0) error.line = e.line;
      return { ok: false, error, debug: null };
    }
    const script = {
      ...prepared,
      source: typeof prepared.source === 'string' ? prepared.source : String(source ?? ''),
      enabled: true,
    };
    const trialId = id ?? `trial-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const dbg = this.newDebugCtx({ capability: script.id, receivedAt: this.now() });
    dbg.persist = false;
    return new Promise((resolve) => {
      let delivered = null;
      let runSettled = false;
      let resolved = false;
      // 等「结果已投递」且「临时页收尾完成」两件事都发生后再返回：成功/失败路径的投递
      // 发生在收尾之前，取消/关页路径的投递发生在收尾之后，两边都要覆盖。
      const tryResolve = () => {
        if (resolved || !delivered || !runSettled) return;
        resolved = true;
        resolve(delivered);
      };
      const deliver = {
        result: (value, bytes, summary) => {
          delivered = { ok: true, result: value, debug: summary ?? null };
          tryResolve();
        },
        error: (code, message, bytes, summary) => {
          delivered = { ok: false, error: { code, message }, debug: summary ?? null };
          tryResolve();
        },
      };
      this.startInvocation({ id: trialId, script, params, debug: true, dbg, deliver, trial: true })
        .then(
          () => { runSettled = true; tryResolve(); },
          (e) => {
            if (!delivered) delivered = { ok: false, error: { code: 'SYSTEM', message: e?.message ?? String(e) }, debug: null };
            runSettled = true;
            tryResolve();
          },
        );
    });
  }

  // 参数校验 + 开页执行（正常调用与编辑器试跑共用）；结果/错误经 deliver 回调送出。
  async startInvocation({ id, script, params, debug, dbg, deliver, trial = false }) {
    // 1-2. 参数校验 + 入口渲染 + match 校验（不开页）
    if (dbg) dbg.stage = 'validate';
    const check = checkInvocation(script, params);
    if (!check.ok) {
      let summary = null;
      if (dbg) {
        this.debugError(dbg, { code: check.error.code, stage: 'validate', message: check.error.message });
        summary = await this.settleDebugCtx(dbg, { error: { code: check.error.code, stage: 'validate', message: check.error.message } });
      }
      return await deliver.error(check.error.code, check.error.message, undefined, summary);
    }
    if (dbg) {
      dbg.capability = script.id;
      dbg.name = script.name;
      dbg.log.meta.origin = originOf(check.url);
      this.debugStage(dbg, 'validated');
    }
    await this.executeInvocation({ id, script, params, check, debug, dbg, deliver, trial });
  }

  async executeInvocation({ id, script, params, check, debug, dbg, deliver, trial = false }) {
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
      debug: dbg,
      deliver,
      trial: trial === true,
      url: check.url,
      currentUrl: null,
    };
    this.active.set(id, record);
    // 单一时间预算：页面加载等待与脚本执行共享 @timeout（spec：加载等待计入超时）
    const deadline = Date.now() + script.timeoutSeconds * 1000;
    try {
      // 3. 开 tab
      if (dbg) dbg.stage = 'open_tab';
      const tab = await this.api.tabs.create({ url: check.url, active: script.visible === true });
      tabId = tab.id;
      record.tabId = tabId;
      this.tabToInvocation.set(tabId, id);
      await this.rememberTab(id, tabId);
      if (dbg) this.debugStage(dbg, 'tab_created');
      if (record.cancelled || record.pageClosed) return;

      // 4. 等加载完成
      if (dbg) dbg.stage = 'load';
      await this.waitForLoad(tabId, deadline, check.url, record);
      if (dbg) this.debugStage(dbg, 'load_complete');
      if (record.cancelled || record.pageClosed) return;

      // 注入前一刻复核实际 URL：必须在 @match 内，且不得落在 @exclude 内
      if (dbg) dbg.stage = 'url_check';
      const current = await this.api.tabs.get(tabId);
      const currentUrl = current.url ?? '';
      record.currentUrl = currentUrl;
      if (!script.matches.some((p) => urlMatchesPattern(currentUrl, p))) {
        return await this.fail(id, 'URL_MISMATCH', `页面实际 URL ${currentUrl} 不在 @match 范围内（可能被重定向到登录页）`);
      }
      if ((script.excludes ?? []).some((p) => urlMatchesPattern(currentUrl, p)))
        return await this.fail(id, 'URL_MISMATCH', `页面实际 URL ${currentUrl} 落在 @exclude 排除范围内`);
      if (dbg) {
        this.debugStage(dbg, 'url_checked');
        const pageOrigin = originOf(currentUrl);
        if (pageOrigin) dbg.log.meta.origin = pageOrigin;
      }

      // 5. 注入执行，等 Promise。
      // 导航监听必须先挂、再注入：提交可能发生在 execute 返回之后、等待逻辑建立之前。
      const built = this.buildWrapped(script, params, { debug });
      const wrapped = built.code;
      if (dbg) {
        dbg.bodyLine = built.bodyLine;
        dbg.bodySourceLine = built.bodySourceLine;
        dbg.bodyLineCount = built.bodyLineCount;
        this.debugStage(dbg, 'inject_started');
        dbg.stage = 'run';
      }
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
      if (dbg) {
        this.debugStage(dbg, 'executed');
        dbg.stage = 'result';
      }

      // 6. 结果处理
      const first = Array.isArray(results) ? results[0] : results;
      if (first?.error) return await this.failDetail(id, first.error);
      const envelope = first?.result;
      if (envelope && typeof envelope === 'object' && envelope.__agsDebug)
        this.ingestPageDebug(dbg, envelope.__agsDebug);
      // 包裹脚本把成功/失败都包成 resolved 的包络对象再交回来：Chrome 对 async 脚本的
      // Promise rejection 只返回空 result、不填 error（实测），不能让失败被报成成功 null。
      if (envelope && typeof envelope === 'object' && envelope.__agsEnvelope === 'error')
        return await this.failDetail(id, envelope.error, envelope.errorInfo);
      const value = envelope && typeof envelope === 'object' && envelope.__agsEnvelope === 'ok'
        ? (envelope.value ?? null)
        : (first?.result ?? null);
      const json = JSON.stringify(value);
      if (json === undefined) return await this.fail(id, 'SCRIPT_ERROR', '返回值不可 JSON 序列化');
      const bytes = new TextEncoder().encode(json).length;
      if (bytes > RESULT_LIMIT_BYTES)
        return await this.fail(id, 'RESULT_TOO_LARGE', '结果超过 1 MiB 上限', bytes);
      if (!this.claimSettlement(record)) return;
      const summary = dbg ? await this.settleDebugCtx(dbg, { ok: true }) : null;
      await deliver.result(value, bytes, summary); // 字节数进调用记录（出参不入库）
      this.active.delete(id);
    } catch (e) {
      if (record.cancelled || record.pageClosed) return;
      if (e?.code === 'TIMEOUT') return await this.fail(id, 'TIMEOUT', `执行超过 ${script.timeoutSeconds}s 超时`);
      const text = String(e?.message ?? e);
      if (this.isChromePageGone(text)) {
        record.pageClosed = true;
        return await this.fail(id, 'PAGE_CLOSED', this.pageClosedMessage({ detail: text }));
      }
      return await this.fail(id, 'SCRIPT_ERROR', text);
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

  // ---- 调试诊断（P1.2，议题 #21 / #18）----
  newDebugCtx({ capability = null, receivedAt = this.now() } = {}) {
    const log = new ObservationLog({
      browser: this.browser,
      origin: null,
      startedAt: new Date(receivedAt).toISOString(),
      layers: ['page', 'request', 'runtime'],
      coverage: [
        'page.renderedHtml',
        ...NETWORK_COVERAGE,
        'runtime.stages',
        'runtime.errors',
        'runtime.console',
        'runtime.selectorMisses',
      ],
      gaps: [...NETWORK_GAPS],
    });
    return {
      capability,
      name: null,
      startedAtMs: receivedAt,
      stages: [{ name: 'received', at: receivedAt, sinceStartMs: 0, durationMs: 0 }],
      lastStageAt: receivedAt,
      stage: 'received',
      log,
      redactor: new Redactor(),
      pageStages: [],
      consoleEntries: [],
      selectorMisses: [],
      netEntries: [],
      netTruncated: false,
      page: null,
      bodyLine: null,
      bodySourceLine: null,
      bodyLineCount: 0,
      error: null,
      settled: false,
      summary: null,
      // persist=false：编辑器试跑用，不写入 debugStore，摘要直接携带 details 返回编辑器
      persist: true,
    };
  }

  debugStage(dbg, name) {
    if (!dbg) return;
    const at = this.now();
    dbg.stages.push({
      name,
      at,
      sinceStartMs: at - dbg.startedAtMs,
      durationMs: Math.max(0, at - dbg.lastStageAt),
    });
    dbg.lastStageAt = at;
    dbg.stage = name;
  }

  debugError(dbg, fields = {}) {
    if (!dbg) return;
    const err = dbg.error ?? { code: null, stage: null, name: null, rawMessage: '', rawStack: '', line: null };
    if (fields.code != null) err.code = fields.code;
    if (fields.stage != null) err.stage = fields.stage;
    if (fields.name != null) err.name = fields.name;
    if (fields.message != null) err.rawMessage = String(fields.message);
    if (fields.stack != null) err.rawStack = String(fields.stack);
    if ('line' in fields) err.line = fields.line;
    dbg.error = err;
  }

  // 接收页面内包裹代码交回的调试素材（阶段、console、选择器未命中、错误、页面 HTML）
  ingestPageDebug(dbg, info) {
    if (!dbg || !info || typeof info !== 'object') return;
    if (Array.isArray(info.stages)) {
      for (const s of info.stages.slice(0, 30)) {
        if (!s || typeof s.name !== 'string' || !Number.isFinite(Number(s.startedAt))) continue;
        dbg.pageStages.push({
          name: s.name,
          at: Number(s.startedAt),
          durationMs: Number.isFinite(Number(s.durationMs)) ? Math.max(0, Number(s.durationMs)) : 0,
        });
      }
    }
    if (Array.isArray(info.console)) {
      for (const c of info.console.slice(0, MAX_DEBUG_CONSOLE_ENTRIES)) {
        if (!c || typeof c !== 'object') continue;
        dbg.consoleEntries.push({
          level: String(c.level ?? 'log'),
          at: Number.isFinite(Number(c.at)) ? Number(c.at) : null,
          text: String(c.text ?? ''),
        });
      }
    }
    if (Array.isArray(info.selectorMisses)) {
      for (const m of info.selectorMisses.slice(0, MAX_DEBUG_SELECTOR_MISSES)) {
        if (!m || typeof m !== 'object') continue;
        dbg.selectorMisses.push({
          method: String(m.method ?? ''),
          selector: String(m.selector ?? ''),
          at: Number.isFinite(Number(m.at)) ? Number(m.at) : null,
        });
      }
    }
    if (info.error && typeof info.error === 'object') {
      this.debugError(dbg, {
        name: info.error.name ?? null,
        message: info.error.message ?? '',
        stack: info.error.stack ?? '',
        stage: info.error.phase ?? null,
      });
    }
    if (Array.isArray(info.net)) {
      for (const r of info.net.slice(0, MAX_DEBUG_REQUESTS)) {
        if (r && typeof r === 'object') dbg.netEntries.push(r);
      }
      if (info.net.length > MAX_DEBUG_REQUESTS) dbg.netTruncated = true;
    }
    if (info.netTruncated === true) dbg.netTruncated = true;
    if (info.page && typeof info.page === 'object') {
      dbg.page = {
        url: String(info.page.url ?? ''),
        title: String(info.page.title ?? ''),
        readyState: info.page.readyState ?? null,
        visibilityState: info.page.visibilityState ?? null,
        html: String(info.page.html ?? ''),
      };
    }
  }

  // 把本次调试素材组装成观测信封（脱敏后）存入诊断快照，返回附在结果/错误上的摘要。
  async settleDebugCtx(dbg, outcome = {}) {
    if (!dbg) return null;
    if (dbg.settled) return dbg.summary ?? null;
    dbg.settled = true;
    try {
      const log = dbg.log;
      const redactor = dbg.redactor;
      const failure = outcome.error ?? null;
      if (failure) {
        this.debugError(dbg, {
          code: failure.code ?? null,
          stage: failure.stage ?? dbg.error?.stage ?? dbg.stage,
          message: failure.message ?? null,
        });
      }
      // 引擎阶段与页面内阶段合并到同一时间轴（同一进程时钟，按 epoch 毫秒排序）
      const merged = [
        ...dbg.stages.map((s) => ({ ...s, source: 'engine' })),
        ...dbg.pageStages.map((s) => ({
          name: s.name,
          at: s.at,
          sinceStartMs: s.at - dbg.startedAtMs,
          durationMs: s.durationMs,
          source: 'page',
        })),
      ].sort((a, b) => a.at - b.at);
      for (const s of merged) {
        const atIso = new Date(s.at).toISOString();
        const sinceStartMs = Math.max(0, Math.round(s.sinceStartMs));
        const durationMs = Math.max(0, Math.round(s.durationMs));
        log.addRuntime('stage', {
          name: s.name,
          at: atIso,
          sinceStartMs,
          durationMs,
          summary: `${s.name} (${durationMs}ms)`,
        }, {
          name: s.name,
          source: s.source,
          at: atIso,
          sinceStartMs,
          durationMs,
        });
      }
      if (dbg.error) {
        const err = dbg.error;
        const mapped = mapStackTrace(err.rawStack, {
          bodyLine: dbg.bodyLine,
          bodySourceLine: dbg.bodySourceLine,
          bodyLineCount: dbg.bodyLineCount,
          maxFrames: MAX_STACK_FRAMES,
        });
        const message = redactText(err.rawMessage ?? '', redactor);
        const stack = mapped.stack ? redactText(mapped.stack, redactor) : '';
        const line = err.line ?? mapped.line ?? null;
        const stage = err.stage ?? dbg.stage;
        const name = err.name || 'Error';
        const code = err.code || null;
        const clipped = message.length > 160 ? `${message.slice(0, 159)}…` : message;
        const catalog = { stage, name, summary: code ? `${code}: ${clipped}` : clipped };
        if (code) catalog.code = code;
        if (line != null) catalog.line = line;
        const detail = { name, message, stage };
        if (code) detail.code = code;
        if (line != null) detail.line = line;
        if (stack) detail.stack = stack;
        log.addRuntime('error', catalog, detail);
      }
      for (const c of dbg.consoleEntries.slice(0, MAX_DEBUG_CONSOLE_ENTRIES)) {
        const text = redactText(c.text, redactor);
        const atIso = c.at != null ? new Date(c.at).toISOString() : null;
        const clipped = text.length > 120 ? `${text.slice(0, 119)}…` : text;
        const catalog = { level: c.level, summary: `${c.level}: ${clipped}` };
        if (atIso) catalog.at = atIso;
        const detail = { level: c.level, text };
        if (atIso) detail.at = atIso;
        log.addRuntime('console', catalog, detail);
      }
      for (const m of dbg.selectorMisses.slice(0, MAX_DEBUG_SELECTOR_MISSES)) {
        const selector = redactText(m.selector, redactor);
        const atIso = m.at != null ? new Date(m.at).toISOString() : null;
        const catalog = { method: m.method, selector, summary: `${m.method}(${selector})` };
        if (atIso) catalog.at = atIso;
        const detail = { method: m.method, selector };
        if (atIso) detail.at = atIso;
        log.addRuntime('selector', catalog, detail);
      }
      if (dbg.page) {
        const rawHtml = dbg.page.html.slice(0, MAX_DEBUG_PAGE_HTML_CHARS);
        const origin = originOf(dbg.page.url);
        if (origin) log.meta.origin = origin;
        log.addPage({
          phase: 'final',
          url: redactUrl(dbg.page.url, redactor),
          title: redactText(dbg.page.title, redactor),
          readyState: dbg.page.readyState,
          visibilityState: dbg.page.visibilityState,
          html: redactHtml(rawHtml, redactor),
        });
      } else {
        if (!log.meta.gaps.includes('page')) log.meta.gaps.push('page');
      }
      // 脚本自身 fetch/XHR/WS/ES 的网络摘要（P1.3）：与页面/console 共用同一个 Redactor 会话
      for (const raw of dbg.netEntries) {
        const obs = buildRequestObservation(raw, { redactor, defaultOrigin: log.meta.origin });
        log.addRequest(obs.timeline, obs.detail);
      }
      if (dbg.netTruncated && !log.meta.gaps.includes('request.truncated')) {
        log.meta.gaps.push('request.truncated');
      }
      const envelope = log.finish(new Date(this.now()).toISOString());
      const details = log.exportDetails();
      if (dbg.persist === false) {
        dbg.summary = { meta: envelope.meta, catalog: envelope.catalog, details };
      } else {
        const stored = await this.debugStore.put({
          capability: dbg.capability,
          name: dbg.name,
          browser: this.browser,
          envelope,
          details,
        });
        dbg.summary = {
          debugId: stored.debugId,
          expiresAt: stored.expiresAt,
          meta: envelope.meta,
          catalog: envelope.catalog,
        };
      }
    } catch (e) {
      this.log(`debug snapshot failed: ${e?.message ?? e}`);
      dbg.summary = null;
    }
    return dbg.summary;
  }

  wrapScript(script, params) {
    return this.buildWrapped(script, params, { debug: false }).code;
  }

  // 生成注入页面的包裹脚本；debug=true 时额外挂上 console 捕获、选择器未命中插桩、
  // 阶段计时与最终页面 HTML 采集（全部在 finally 中还原/收尾）。
  // 返回的 bodyLine 是脚本体在生成代码里的起始行（1-based），用于把错误栈映射回 .agent.js。
  buildWrapped(script, params, { debug = false } = {}) {
    // 脚本体约定：async (params) => result，或 { assertCompatible?, run } 对象。
    // 入库的是完整 source；执行时重新解析取脚本体与权限声明（@exclude/@methods），
    // 并去掉尾随分号避免 (expr;) 语法错误。
    const parsed = parseScript(script.source);
    const body = parsed.body.replace(/;\s*$/, '');
    const bodyIndex = script.source.lastIndexOf(parsed.body);
    const bodySourceLine = bodyIndex >= 0 ? script.source.slice(0, bodyIndex).split('\n').length : 1;
    const bodyLineCount = Math.max(1, parsed.body.split('\n').length);
    const sentinel = JSON.stringify(INCOMPATIBLE_SENTINEL);
    // 说明实际值用，不直接 JSON.stringify 整个值：循环引用会抛，超长对象会淹没报错。
    // 所有结果/异常都包进 resolved 的包络对象：Chrome 对 async 脚本的 rejection 只给空
    // result 不填 error，直接 reject 会让失败在 Chrome 上变成 ok:true / result:null。
    const head = `(async () => {
  let __agsRestoreNet = () => {};
  let __agsEnvelope;
${debug ? this.debugPageHelpers() : ''}  try {
    ${this.navigationGuard(parsed.matches, parsed.excludes)}
    __agsRestoreNet = ${this.networkGuard(parsed.methods)};
${debug ? `    __agsDbg.instrumentNetwork();\n    __agsDbg.beginPhase('entry');\n` : ''}    const __agsDescribe = (v) => {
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
    const __agsEntry = (`;
    const bodyLine = head.split('\n').length;
    const tail = `);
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
${debug ? `      __agsDbg.beginPhase('assert_compatible');\n` : ''}      try {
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
${debug ? `    __agsDbg.beginPhase('run');\n` : ''}    const __agsValue = await __agsRun.call(__agsEntry, __agsParams);
    __agsEnvelope = { __agsEnvelope: 'ok', value: __agsValue };
  } catch (e) {
    const __agsErrorText = e && typeof e.message === 'string' ? e.message : String(e);
    __agsEnvelope = { __agsEnvelope: 'error', error: __agsErrorText };
${debug ? `    __agsDbg.captureError(e);\n` : ''}  } finally {
${debug ? `    try { __agsDbg.flush(); } catch (__agsDbgFlushErr) {}\n    try { await __agsDbg.finishNetwork(); } catch (__agsDbgNetErr) {}\n    try { __agsDbg.restore(); } catch (__agsDbgRestoreErr) {}\n` : ''}    // 还原页面内被替换的请求入口：每页独立执行，恢复是为了不污染脚本前后同世界的环境
    try { __agsRestoreNet(); } catch (__agsRestoreNetErr) {}
${debug ? `    if (__agsEnvelope && __agsEnvelope.__agsEnvelope === 'error' && __agsDbg.error) {\n      __agsEnvelope.errorInfo = {\n        name: __agsDbg.error.name,\n        message: __agsDbg.error.message,\n        stack: __agsDbg.error.stack,\n        phase: __agsDbg.error.phase\n      };\n    }\n    __agsDbg.capturePage();\n    if (__agsEnvelope) __agsEnvelope.__agsDebug = __agsDbg.snapshot();\n` : ''}  }
  return __agsEnvelope;
})()`;
    return { code: head + body + tail, bodyLine, bodySourceLine, bodyLineCount };
  }

  // 页面内调试采集器：只在 run --debug 时进入包裹脚本。所有采集点自带 try/catch，
  // 保证诊断逻辑不影响脚本自身结果；console 与 DOM 查询方法在 finally 统一还原。
  debugPageHelpers() {
    return `  const __agsDbg = (function () {
    var dbg = {
      phase: null,
      phaseStart: null,
      stages: [],
      console: [],
      selectorMisses: [],
      net: [],
      _pending: [],
      _netDropped: false,
      error: null,
      page: null,
      _restoreFns: [],
      stringify: function (v) {
        try {
          if (v === undefined) return 'undefined';
          if (v === null) return 'null';
          var t = typeof v;
          if (t === 'string') return v;
          if (t === 'number' || t === 'boolean' || t === 'bigint' || t === 'symbol') return String(v);
          if (t === 'function') return '[function]';
          if (v instanceof Error) return (v.name || 'Error') + ': ' + String(v.message || '');
          var s = JSON.stringify(v);
          if (s === undefined) return Object.prototype.toString.call(v);
          return s;
        } catch (e) { return '[unserializable]'; }
      },
      beginPhase: function (name) {
        try { this.flush(); this.phase = String(name); this.phaseStart = Date.now(); } catch (e) {}
      },
      flush: function () {
        try {
          if (this.phaseStart != null) {
            this.stages.push({ name: this.phase, startedAt: this.phaseStart, durationMs: Math.max(0, Date.now() - this.phaseStart) });
            this.phaseStart = null;
          }
        } catch (e) {}
      },
      restore: function () {
        for (var i = this._restoreFns.length - 1; i >= 0; i--) {
          try { this._restoreFns[i](); } catch (e) {}
        }
        this._restoreFns = [];
      },
      captureError: function (e) {
        try {
          this.flush();
          var obj = e && typeof e === 'object' ? e : null;
          this.error = {
            name: obj && obj.name ? String(obj.name) : 'Error',
            message: obj && typeof obj.message === 'string' ? obj.message : String(e),
            stack: obj && typeof obj.stack === 'string' ? obj.stack : '',
            phase: this.phase || null
          };
        } catch (x) { this.error = { name: 'Error', message: String(e), stack: '', phase: this.phase || null }; }
      },
      capturePage: function () {
        try {
          var doc = typeof document !== 'undefined' ? document : null;
          var loc = typeof location !== 'undefined' ? location : null;
          var root = doc && (doc.documentElement || doc.body);
          this.page = {
            url: loc && loc.href ? String(loc.href) : '',
            title: doc && typeof doc.title === 'string' ? doc.title : '',
            readyState: doc && doc.readyState ? String(doc.readyState) : null,
            visibilityState: doc && doc.visibilityState ? String(doc.visibilityState) : null,
            html: root && typeof root.outerHTML === 'string' ? root.outerHTML.slice(0, 524288) : ''
          };
        } catch (e) {}
      },
      byteLength: function (text) {
        try {
          if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(text == null ? '' : text)).length;
          return unescape(encodeURIComponent(String(text == null ? '' : text))).length;
        } catch (e) { return String(text == null ? '' : text).length; }
      },
      clipText: function (text, max) {
        var s = String(text == null ? '' : text);
        return s.length <= max ? s : s.slice(0, max) + '…';
      },
      captureHeaders: function (headers) {
        var out = {};
        try {
          if (!headers) return out;
          if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
            headers.forEach(function (value, name) { out[String(name).toLowerCase()] = String(value); });
          } else if (Object.prototype.toString.call(headers) === '[object Array]') {
            for (var i = 0; i < headers.length; i++) {
              var pair = headers[i];
              if (pair && pair.length >= 2) out[String(pair[0]).toLowerCase()] = String(pair[1]);
            }
          } else if (typeof headers === 'object') {
            for (var k in headers) {
              if (Object.prototype.hasOwnProperty.call(headers, k)) {
                var v = headers[k];
                out[String(k).toLowerCase()] = Object.prototype.toString.call(v) === '[object Array]' ? v.join(', ') : String(v);
              }
            }
          }
        } catch (e) {}
        return out;
      },
      resolveNetUrl: function (raw) {
        try {
          var base = typeof location !== 'undefined' && location && location.href ? String(location.href) : undefined;
          return new URL(String(raw), base);
        } catch (e) { return null; }
      },
      isSameOriginUrl: function (u) {
        try {
          if (!u) return false;
          var p = String(u.protocol || '').toLowerCase();
          if (p !== 'http:' && p !== 'https:') return false;
          if (typeof location === 'undefined' || !location) return false;
          var lp = String(location.protocol || '').toLowerCase();
          if (p !== lp) return false;
          if (String(u.hostname || '').toLowerCase() !== String(location.hostname || '').toLowerCase()) return false;
          var def = function (proto) { return proto === 'http:' ? '80' : '443'; };
          var up = u.port ? String(u.port) : def(p);
          var lport = location.port ? String(location.port) : def(lp);
          return up === lport;
        } catch (e) { return false; }
      },
      newNetEntry: function (api, method, rawUrl, startedAt) {
        var u = this.resolveNetUrl(rawUrl);
        return {
          api: api,
          method: String(method == null || method === '' ? 'GET' : method).trim().toUpperCase() || 'GET',
          url: u ? u.href : String(rawUrl == null ? '' : rawUrl),
          sameOrigin: this.isSameOriginUrl(u),
          startedAt: startedAt || Date.now(),
          durationMs: null,
          status: null,
          requestHeaders: {},
          requestBody: null,
          responseHeaders: {},
          responseBody: null,
          redirected: false,
          finalUrl: null,
          error: null,
          coverage: { requestBody: 'none', responseBody: 'pending' }
        };
      },
      describeRequestBodyForNet: function (body, contentType) {
        try {
          if (body == null) return null;
          if (typeof body === 'string') {
            if (this.byteLength(body) > 262144) return { kind: 'too-large', bytes: this.byteLength(body) };
            return { kind: 'text', text: body, contentType: '' };
          }
          if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
            var s = body.toString();
            var sb = this.byteLength(s);
            if (sb > 262144) return { kind: 'too-large', bytes: sb };
            return { kind: 'text', text: s, contentType: 'application/x-www-form-urlencoded' };
          }
          if (typeof FormData !== 'undefined' && body instanceof FormData) {
            var entries = [];
            try {
              body.forEach(function (value, key) {
                if (entries.length >= 100) return;
                if (typeof value === 'string') {
                  entries.push([String(key), value.length > 8192 ? value.slice(0, 8192) + '…' : value]);
                } else {
                  entries.push([String(key), { __file: true, size: Number(value && value.size) || 0, type: value && value.type ? String(value.type) : '' }]);
                }
              });
            } catch (e) {}
            return { kind: 'form-data', entries: entries, contentType: '' };
          }
          if (typeof Blob !== 'undefined' && body instanceof Blob) {
            return { kind: 'binary', bytes: Number(body.size) || 0, contentType: body.type ? String(body.type) : '' };
          }
          if (typeof ArrayBuffer !== 'undefined' && (body instanceof ArrayBuffer || (typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(body)))) {
            return { kind: 'binary', bytes: Number(body.byteLength) || 0, contentType: '' };
          }
          if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
            return { kind: 'stream', contentType: '' };
          }
          return { kind: 'text', text: this.clipText(String(body), 65536), contentType: '' };
        } catch (e) { return null; }
      },
      describeResponseTextForNet: function (text, contentType) {
        try {
          var s = String(text == null ? '' : text);
          var bytes = this.byteLength(s);
          var ct = String(contentType || '');
          if (bytes > 262144) return { kind: 'too-large', bytes: bytes, contentType: ct };
          var norm = ct.split(';')[0].trim().toLowerCase();
          var looksJson = /^\\s*[{[]/.test(s);
          if (norm.indexOf('json') !== -1 || (!norm && looksJson)) {
            return { kind: 'response-text', text: s, contentType: ct, bytes: bytes };
          }
          return { kind: 'response-summary', contentType: ct, bytes: bytes };
        } catch (e) { return null; }
      },
      onFetchError: function (entry, err) {
        entry.durationMs = Date.now() - entry.startedAt;
        entry.status = null;
        entry.coverage.responseBody = 'error';
        entry.error = {
          name: err && err.name ? String(err.name) : 'Error',
          message: err && typeof err.message === 'string' ? err.message : String(err)
        };
      },
      onFetchResponse: function (entry, res) {
        entry.durationMs = Date.now() - entry.startedAt;
        if (!res || typeof res !== 'object') { entry.coverage.responseBody = 'unavailable'; return; }
        try { entry.status = Number(res.status) || 0; } catch (e) { entry.status = 0; }
        try { entry.responseHeaders = this.captureHeaders(res.headers); } catch (e) {}
        try {
          if (res.redirected) {
            entry.redirected = true;
            if (res.url && String(res.url) !== entry.url) entry.finalUrl = String(res.url);
          }
        } catch (e) {}
        var ct = (entry.responseHeaders && entry.responseHeaders['content-type']) || '';
        var lenHeader = entry.responseHeaders && entry.responseHeaders['content-length'];
        var len = lenHeader && /^\\d+$/.test(String(lenHeader).trim()) ? Number(lenHeader) : null;
        if (res.type === 'opaque' || res.type === 'opaqueredirect') {
          entry.coverage.responseBody = 'opaque';
          return;
        }
        if (len != null && len > 262144) {
          entry.responseBody = { kind: 'too-large', bytes: len, contentType: ct };
          entry.coverage.responseBody = 'too-large';
          return;
        }
        var normCt = String(ct || '').split(';')[0].trim().toLowerCase();
        var textual = !normCt || normCt.indexOf('json') !== -1 || normCt.indexOf('text/') === 0
          || normCt.indexOf('xml') !== -1 || normCt.indexOf('javascript') !== -1
          || normCt.indexOf('x-www-form-urlencoded') !== -1;
        if (!textual) {
          entry.responseBody = { kind: 'binary', bytes: len || 0, contentType: ct };
          entry.coverage.responseBody = 'summary';
          return;
        }
        var reader = null;
        try { reader = typeof res.clone === 'function' ? res.clone() : null; } catch (e) { reader = null; }
        if (!reader || typeof reader.text !== 'function') {
          entry.coverage.responseBody = 'unavailable';
          return;
        }
        var dbg = this;
        var p = reader.text().then(function (text) {
          entry.responseBody = dbg.describeResponseTextForNet(text, ct);
          entry.coverage.responseBody = entry.responseBody ? entry.responseBody.kind : 'unavailable';
        }, function () { entry.coverage.responseBody = 'unavailable'; });
        this._pending.push(p);
      },
      onXhrError: function (entry, err) {
        entry.durationMs = Date.now() - entry.startedAt;
        entry.status = 0;
        entry.coverage.responseBody = 'error';
        entry.error = {
          name: err && err.name ? String(err.name) : 'Error',
          message: err && typeof err.message === 'string' ? err.message : String(err)
        };
      },
      onXhrComplete: function (entry, xhr) {
        entry.durationMs = Date.now() - entry.startedAt;
        var status = 0;
        try { status = Number(xhr.status) || 0; } catch (e) {}
        entry.status = status;
        var rawHeaders = '';
        try { rawHeaders = xhr.getAllResponseHeaders ? String(xhr.getAllResponseHeaders() || '') : ''; } catch (e) {}
        var headers = {};
        try {
          var lines = rawHeaders.split(/\\r?\\n/);
          for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            if (!line) continue;
            var idx = line.indexOf(':');
            if (idx <= 0) continue;
            var key = line.slice(0, idx).trim().toLowerCase();
            var val = line.slice(idx + 1).trim();
            headers[key] = headers[key] ? headers[key] + ', ' + val : val;
          }
        } catch (e) {}
        entry.responseHeaders = headers;
        try {
          var responseUrl = xhr.responseURL ? String(xhr.responseURL) : '';
          if (responseUrl && responseUrl !== entry.url) {
            entry.redirected = true;
            entry.finalUrl = responseUrl;
          }
        } catch (e) {}
        if (status === 0) {
          entry.coverage.responseBody = 'error';
          return;
        }
        var ct = headers['content-type'] || '';
        var type = '';
        try { type = String(xhr.responseType || ''); } catch (e) {}
        if (type === '' || type === 'text') {
          var text = '';
          try { text = xhr.responseText; } catch (e) {}
          entry.responseBody = this.describeResponseTextForNet(text, ct);
        } else if (type === 'json') {
          try {
            var j = xhr.response;
            var jt = j === undefined || j === null ? '' : JSON.stringify(j);
            entry.responseBody = this.describeResponseTextForNet(jt, ct || 'application/json');
          } catch (e) { entry.responseBody = null; }
        } else if (type === 'arraybuffer') {
          var len = 0;
          try { len = xhr.response ? Number(xhr.response.byteLength) || 0 : 0; } catch (e) {}
          entry.responseBody = { kind: 'binary', bytes: len, contentType: ct };
        } else if (type === 'blob') {
          var blen = 0;
          try { blen = xhr.response ? Number(xhr.response.size) || 0 : 0; } catch (e) {}
          entry.responseBody = { kind: 'binary', bytes: blen, contentType: ct };
        } else if (type === 'document') {
          entry.responseBody = { kind: 'binary', bytes: 0, contentType: ct || 'text/html' };
        } else {
          entry.responseBody = null;
        }
        entry.coverage.responseBody = entry.responseBody ? entry.responseBody.kind : 'unavailable';
      },
      finishNetwork: function () {
        try {
          var pending = this._pending.slice();
          if (!pending.length) return Promise.resolve();
          return new Promise(function (resolve) {
            var done = false;
            var timer = null;
            var finish = function () {
              if (done) return;
              done = true;
              if (timer != null) clearTimeout(timer);
              resolve();
            };
            timer = setTimeout(finish, 300);
            var settled = Promise.all(pending.map(function (p) {
              return p && typeof p.then === 'function' ? p.then(function () {}, function () {}) : null;
            }));
            settled.then(finish, finish);
          });
        } catch (e) { return Promise.resolve(); }
      },
      instrumentNetwork: function () {
        var dbg = this;
        var G = typeof globalThis !== 'undefined' ? globalThis : null;
        if (!G) return;
        // ---- fetch ----
        if (typeof G.fetch === 'function') {
          var origFetch = G.fetch;
          var wrappedFetch = function fetch(input, init) {
            var out = origFetch.apply(this, arguments);
            try {
              if (dbg.net.length >= 50) { dbg._netDropped = true; return out; }
              var isReq = typeof Request !== 'undefined' && input instanceof Request;
              var method = init && init.method ? init.method : (isReq && input.method ? input.method : 'GET');
              var rawUrl = isReq ? input.url : input;
              var entry = dbg.newNetEntry('fetch', method, rawUrl, Date.now());
              var h1 = isReq && input.headers ? dbg.captureHeaders(input.headers) : {};
              var h2 = init && init.headers ? dbg.captureHeaders(init.headers) : {};
              for (var k in h1) if (Object.prototype.hasOwnProperty.call(h1, k)) entry.requestHeaders[k] = h1[k];
              for (var k2 in h2) if (Object.prototype.hasOwnProperty.call(h2, k2)) entry.requestHeaders[k2] = h2[k2];
              var contentType = entry.requestHeaders['content-type'] || '';
              if (init && init.body != null) {
                entry.requestBody = dbg.describeRequestBodyForNet(init.body, contentType);
                entry.coverage.requestBody = entry.requestBody ? entry.requestBody.kind : 'none';
              } else if (isReq && input.body != null) {
                entry.requestBody = { kind: 'stream' };
                entry.coverage.requestBody = 'stream';
                try {
                  var clonedReq = input.clone();
                  if (clonedReq && typeof clonedReq.text === 'function') {
                    dbg._pending.push(clonedReq.text().then(function (t) {
                      var d = dbg.describeRequestBodyForNet(t, contentType);
                      entry.requestBody = d;
                      entry.coverage.requestBody = d ? d.kind : 'none';
                    }, function () {}));
                  }
                } catch (eReq) {}
              }
              dbg.net.push(entry);
              if (out && typeof out.then === 'function') {
                out.then(function (res) {
                  try { dbg.onFetchResponse(entry, res); } catch (e) {}
                }, function (err) {
                  try { dbg.onFetchError(entry, err); } catch (e) {}
                });
              } else {
                entry.coverage.responseBody = 'none';
              }
            } catch (e) {}
            return out;
          };
          G.fetch = wrappedFetch;
          dbg._restoreFns.push(function () { G.fetch = origFetch; });
        }
        // ---- XMLHttpRequest ----
        var XHR = G.XMLHttpRequest;
        if (XHR && XHR.prototype && typeof XHR.prototype.open === 'function' && typeof XHR.prototype.send === 'function') {
          var xhrProto = XHR.prototype;
          var xhrStates = typeof WeakMap === 'function' ? new WeakMap() : null;
          var stateKey = '__agsDbgNetState';
          var getState = function (xhr) { return xhrStates ? xhrStates.get(xhr) : xhr[stateKey]; };
          var setState = function (xhr, state) { if (xhrStates) xhrStates.set(xhr, state); else xhr[stateKey] = state; };
          var origOpen = xhrProto.open;
          xhrProto.open = function open(method, url) {
            var out = origOpen.apply(this, arguments);
            try {
              setState(this, dbg.newNetEntry('xhr', method, url, Date.now()));
            } catch (e) {}
            return out;
          };
          dbg._restoreFns.push(function () { xhrProto.open = origOpen; });
          if (typeof xhrProto.setRequestHeader === 'function') {
            var origSetHeader = xhrProto.setRequestHeader;
            xhrProto.setRequestHeader = function setRequestHeader(name, value) {
              var out = origSetHeader.apply(this, arguments);
              try {
                var entry = getState(this);
                if (entry) {
                  var key = String(name).toLowerCase();
                  var val = String(value);
                  entry.requestHeaders[key] = entry.requestHeaders[key] ? entry.requestHeaders[key] + ', ' + val : val;
                }
              } catch (e) {}
              return out;
            };
            dbg._restoreFns.push(function () { xhrProto.setRequestHeader = origSetHeader; });
          }
          var origSend = xhrProto.send;
          xhrProto.send = function send(body) {
            var entry = null;
            try { entry = getState(this); } catch (e) {}
            if (entry) {
              try {
                if (dbg.net.length >= 50) {
                  dbg._netDropped = true;
                  entry = null;
                } else {
                  entry.startedAt = Date.now();
                  entry.requestBody = dbg.describeRequestBodyForNet(body, entry.requestHeaders['content-type'] || '');
                  entry.coverage.requestBody = entry.requestBody ? entry.requestBody.kind : 'none';
                  var xhr = this;
                  var onEnd = function () {
                    try { dbg.onXhrComplete(entry, xhr); } catch (e) {}
                    try { xhr.removeEventListener('loadend', onEnd); } catch (e) {}
                  };
                  try { xhr.addEventListener('loadend', onEnd); } catch (e) {}
                  dbg.net.push(entry);
                }
              } catch (e) { entry = null; }
            }
            try {
              return origSend.apply(this, arguments);
            } catch (err) {
              if (entry) { try { dbg.onXhrError(entry, err); } catch (e) {} }
              throw err;
            }
          };
          dbg._restoreFns.push(function () { xhrProto.send = origSend; });
        }
        // ---- WebSocket / EventSource（尽力：只记录连接请求元数据）----
        var wrapStream = function (name, api) {
          var Orig = G[name];
          if (typeof Orig !== 'function' || typeof Proxy !== 'function') return;
          try {
            var Wrapped = new Proxy(Orig, {
              construct: function (target, args) {
                var instance = Reflect.construct(target, args, target);
                try {
                  if (dbg.net.length >= 50) {
                    dbg._netDropped = true;
                  } else {
                    var entry = dbg.newNetEntry(api, 'GET', args && args[0], Date.now());
                    entry.coverage.requestBody = 'none';
                    entry.coverage.responseBody = 'stream';
                    entry.stream = true;
                    dbg.net.push(entry);
                  }
                } catch (e) {}
                return instance;
              }
            });
            G[name] = Wrapped;
            dbg._restoreFns.push(function () { G[name] = Orig; });
          } catch (e) {}
        };
        wrapStream('WebSocket', 'websocket');
        wrapStream('EventSource', 'eventsource');
      },
      snapshot: function () {
        try { this.flush(); } catch (e) {}
        return {
          phase: this.phase || null,
          stages: this.stages.slice(),
          console: this.console.slice(),
          selectorMisses: this.selectorMisses.slice(),
          net: this.net.slice(),
          netTruncated: Boolean(this._netDropped),
          error: this.error,
          page: this.page
        };
      }
    };
    try {
      var con = typeof console !== 'undefined' ? console : null;
      if (con) {
        var levels = ['log', 'info', 'warn', 'error', 'debug'];
        for (var i = 0; i < levels.length; i++) {
          (function (level) {
            try {
              var orig = con[level];
              if (typeof orig !== 'function') return;
              var hadOwn = Object.prototype.hasOwnProperty.call(con, level);
              con[level] = function () {
                try {
                  if (dbg.console.length < 100) {
                    var parts = [];
                    for (var j = 0; j < arguments.length && parts.length < 8; j++) parts.push(dbg.stringify(arguments[j]));
                    var text = parts.join(' ');
                    if (text.length > 1000) text = text.slice(0, 1000) + '…';
                    dbg.console.push({ level: level, at: Date.now(), text: text });
                  }
                } catch (e) {}
                try { return orig.apply(con, arguments); } catch (e) {}
              };
              dbg._restoreFns.push(function () {
                if (hadOwn) con[level] = orig;
                else { try { delete con[level]; } catch (e) { con[level] = orig; } }
              });
            } catch (e) {}
          })(levels[i]);
        }
      }
    } catch (e) {}
    try {
      var targets = [];
      if (typeof Document !== 'undefined' && Document.prototype) targets.push(Document.prototype);
      if (typeof Element !== 'undefined' && Element.prototype) targets.push(Element.prototype);
      if (typeof DocumentFragment !== 'undefined' && DocumentFragment.prototype) targets.push(DocumentFragment.prototype);
      var names = ['querySelector', 'querySelectorAll', 'getElementById', 'getElementsByClassName', 'getElementsByTagName'];
      for (var t = 0; t < targets.length; t++) {
        (function (proto) {
          for (var n = 0; n < names.length; n++) {
            (function (method) {
              try {
                var orig = proto[method];
                if (typeof orig !== 'function') return;
                proto[method] = function () {
                  var out = orig.apply(this, arguments);
                  try {
                    var miss = out == null || (typeof out.length === 'number' && out.length === 0);
                    if (miss && dbg.selectorMisses.length < 50) {
                      dbg.selectorMisses.push({
                        method: method,
                        selector: arguments.length ? String(arguments[0]) : '',
                        at: Date.now()
                      });
                    }
                  } catch (e) {}
                  return out;
                };
                dbg._restoreFns.push(function () { proto[method] = orig; });
              } catch (e) {}
            })(names[n]);
          }
        })(targets[t]);
      }
    } catch (e) {}
    return dbg;
  })();
`;
  }

  // 执行器是否仍拥有目标页面的主机权限（用于区分真实权限缺失与 Firefox 执行瞬间导航的瞬时错误）
  async hasHostPermissionFor(record) {
    const url = record?.currentUrl || record?.url || '';
    const origin = originOf(url);
    const probes = [];
    if (origin) probes.push([`${origin}/*`]);
    probes.push(['<all_urls>']);
    for (const origins of probes) {
      try {
        if (await this.api.permissions?.contains?.({ origins })) return true;
      } catch { /* 不支持/查询失败按无权限处理 */ }
    }
    return false;
  }

  // 把页面返回的错误串映射成协议错误码：兼容性断言未通过、网络权限越界、注入期导航、
  // 主机权限缺失（含 Firefox 执行瞬间导航的瞬时同文案错误）、隔离 world 已知差异、其余脚本报错。
  async failDetail(id, detail, errorInfo = null) {
    const text = String(detail ?? '');
    const record = this.active.get(id);
    const dbg = record?.debug ?? null;
    const info = errorInfo && typeof errorInfo === 'object' ? errorInfo : null;
    const note = (code, message, stage) => {
      if (!dbg) return;
      this.debugError(dbg, {
        code,
        stage: stage ?? info?.phase ?? dbg.stage,
        message,
        name: info?.name ?? null,
        stack: info?.stack ?? null,
      });
    };
    // Firefox：userScripts.execute 在缺少站点访问权限时给出 "Missing host permission for the tab"；
    // 同一文案也可能只是执行瞬间页面正在导航（Bug 2047009）——查一次权限把两者分开。
    if (/Missing host permission for the tab/i.test(text)) {
      const granted = await this.hasHostPermissionFor(record);
      if (granted) {
        const message = '注入时页面正在导航，浏览器暂时拒绝访问该标签页（Missing host permission for the tab），可重试';
        note('PAGE_NAVIGATED', message, 'inject');
        return await this.fail(id, 'PAGE_NAVIGATED', message);
      }
      const origin = originOf(record?.currentUrl || record?.url || '') || '目标页面';
      const where = this.browser === 'firefox'
        ? 'Firefox：打开 about:addons → 扩展 → AgentScript → 权限，开启站点访问（「访问您在所有网站上的数据」或对应站点）后重试'
        : 'Chrome：打开扩展详情页 → 网站访问权限，允许在所需站点上运行（或重新安装扩展恢复 <all_urls> 权限）后重试';
      const message = `扩展缺少 ${origin} 的站点访问权限（${text}）。${where}`;
      note('HOST_PERMISSION_MISSING', message, 'inject');
      return await this.fail(id, 'HOST_PERMISSION_MISSING', message);
    }
    // 已知差异：Firefox 内容脚本/隔离 world 的 Xray 包装下，URLSearchParams 等迭代器不可直接 for..of 迭代
    if (/is not iterable/i.test(text) && !text.includes(PERMISSION_DENIED_SENTINEL)) {
      const message = `${text}（已知差异：Firefox 隔离 world 的 Xray 包装下 URLSearchParams.entries() 等迭代器不可迭代，改用 forEach 或手工累积参数；见技能参考 docs）`;
      note('SCRIPT_ERROR', message, info?.phase ?? dbg?.stage);
      return await this.fail(id, 'SCRIPT_ERROR', message);
    }
    if (text.includes(INCOMPATIBLE_SENTINEL)) {
      const idx = text.indexOf(INCOMPATIBLE_SENTINEL);
      const reason = text.slice(idx + INCOMPATIBLE_SENTINEL.length).trim();
      note('PAGE_INCOMPATIBLE', reason || '兼容性断言未通过', 'assert_compatible');
      return this.fail(id, 'PAGE_INCOMPATIBLE', reason || '兼容性断言未通过');
    }
    if (text.includes(PERMISSION_DENIED_SENTINEL)) {
      const idx = text.indexOf(PERMISSION_DENIED_SENTINEL);
      const reason = text.slice(idx + PERMISSION_DENIED_SENTINEL.length).trim();
      note('PERMISSION_DENIED', reason || '脚本的网络请求超出同源或 @methods 允许范围', info?.phase ?? 'run');
      return this.fail(id, 'PERMISSION_DENIED', reason || '脚本的网络请求超出同源或 @methods 允许范围');
    }
    // 注入那一刻页面已经不在允许范围内了：这不是脚本的错，重试才有意义
    if (text.includes(NAVIGATED_SENTINEL)) {
      const actual = text.split(NAVIGATED_SENTINEL)[1].trim();
      const message = `注入时页面已跳走，实际地址 ${actual} 不在 @match 范围内或落在 @exclude 排除范围内`;
      note('PAGE_NAVIGATED', message, 'inject');
      return this.fail(id, 'PAGE_NAVIGATED', message);
    }
    if (this.isChromePageGone(text)) {
      const rec = this.active.get(id);
      if (rec) rec.pageClosed = true;
      const message = this.pageClosedMessage({ detail: text });
      note('PAGE_CLOSED', message, dbg?.stage);
      return this.fail(id, 'PAGE_CLOSED', message);
    }
    note('SCRIPT_ERROR', text, info?.phase ?? dbg?.stage);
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
    const message = this.pageClosedMessage({ windowClosing: removeInfo?.isWindowClosing === true });
    if (record.debug) {
      // 调试模式：快照异步组装后再结算（不阻塞 onRemoved 回调）
      this.debugError(record.debug, { code: 'PAGE_CLOSED', stage: record.debug.stage, message });
      this.settleDebugCtx(record.debug, { error: { code: 'PAGE_CLOSED', message, stage: record.debug.stage } })
        .then((summary) => {
          if (record.deliver) record.deliver.error('PAGE_CLOSED', message, undefined, summary);
          else this.channel.sendError(id, 'PAGE_CLOSED', message, undefined, summary);
        });
    } else if (record.deliver) {
      record.deliver.error('PAGE_CLOSED', message);
    } else {
      this.channel.sendError(id, 'PAGE_CLOSED', message);
    }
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
  async fail(id, code, message, bytes) {
    const record = this.active.get(id);
    if (record && !this.claimSettlement(record)) return;
    let summary = null;
    if (record?.debug) {
      if (!record.debug.error) {
        this.debugError(record.debug, { code, stage: record.debug.stage, message });
      } else {
        this.debugError(record.debug, {
          code,
          stage: record.debug.error.stage ?? record.debug.stage,
          message: record.debug.error.rawMessage || message,
        });
      }
      summary = await this.settleDebugCtx(record.debug, {
        error: { code, message, stage: record.debug.error?.stage ?? record.debug.stage },
      });
    }
    if (record?.deliver) await record.deliver.error(code, message, bytes, summary);
    else await this.channel.sendError(id, code, message, bytes, summary);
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
    if ((opts.reason === 'cancelled' || record.trial) && !record.cancelReported) {
      record.cancelReported = true;
      if (this.claimSettlement(record)) {
        const message = opts.message ?? INVOCATION_CANCELLED_RUNNING_MESSAGE;
        let summary = null;
        if (record.debug) {
          const stage = record.debug.stage;
          this.debugError(record.debug, { code: 'INVOCATION_CANCELLED', stage, message });
          summary = await this.settleDebugCtx(record.debug, { error: { code: 'INVOCATION_CANCELLED', message, stage } });
        }
        if (record.deliver) await record.deliver.error('INVOCATION_CANCELLED', message, undefined, summary);
        else await this.channel.sendError?.(id, 'INVOCATION_CANCELLED', message, undefined, summary);
      }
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
    const live = new Set([...this.active.values()].map((r) => r.tabId).filter((tabId) => tabId != null));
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
    // 编辑器试跑不是宿主调用：不进状态区的在途列表，也不经通道暴露
    return [...this.active.entries()]
      .filter(([, r]) => !r.trial)
      .map(([id, r]) => ({ id, tabId: r.tabId }));
  }
}