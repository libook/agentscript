# 执行中用户关闭临时标签页/浏览器：可感知性与宿主提示粒度评估

- 调研日期：2026-12-26；对应 GitHub issue #6。代码基线 `origin/master` @ `f3250a1`。
- 只取一手来源：本仓库代码/ADR、Chromium 源码与官方文档/bug 追踪、MDN、Bugzilla、RFC 6455、Chromium Extensions 群组答复。
- 确定度：**高**＝一手材料直接支持；**中**＝由一手材料推断或来源版本有差异；**低**＝间接证据；**无法确认**＝无一手依据、需实测。

## 0. 结论速览

| # | 结论 | 确定度 |
|---|---|---|
| 1 | **不能区分「用户主动」。** `tabs.onRemoved(tabId, removeInfo)` 只有 `windowId`/`isWindowClosing`，无原因与发起方；该字段 Chrome 跨版本不可靠；Firefox 关最后窗口时可能来不及（bug 1342322）。 | 高 / 中 |
| 2 | 关临时页现状：`onRemoved` 只做直达安装去重（`background.js:154`）。Chrome 执行期 `userScripts.execute` 以 `Tab containing frame with ID 0 was removed.` 拒绝 → **`SCRIPT_ERROR`**（文案却称脚本自己抛错）；加载期 `tabs.get` 拒绝同样是 `SCRIPT_ERROR`；Firefox 无法确认，最坏挂到 `@timeout` → **`TIMEOUT`**。都不是 `INVOCATION_CANCELLED`/`UNKNOWN`。 | 高 / 无法确认 |
| 3 | 浏览器退出/扩展消失：宿主只见 WS 断开；`daemon.rs:761` 丢弃 Close code/reason，**无 ping/心跳**；10s 宽限后 `EXECUTOR_OFFLINE`（结果未知）；扩展记录下次启动 `UNKNOWN`。**不能区分**退浏览器、杀进程/崩溃、扩展重载/崩溃/停用。 | 高（代码）/ 中（close code） |
| 4 | 可达最细粒度：「**执行中临时页被关闭（很可能用户关了该标签页/窗口）**」＝在 `tabs.onRemoved` 上按 tabId 即时结算新码（如 `PAGE_CLOSED`）；再往下只有「扩展/浏览器消失→结果未知」。**"用户主动"本身不可达。** | 高 |

---

## 1. 问题①：能否区分「用户主动关闭」

### 1.1 关闭事件没有原因、没有发起方

| 浏览器 | 事件参数 | 原因/发起方 | 出处 |
|---|---|---|---|
| Chrome/Edge | `chrome.tabs.onRemoved(tabId, removeInfo: {windowId, isWindowClosing})`，schema 描述只有 `"Fired when a tab is closed."`；全文件无 `closeReason` 或原因类型 | 无；`isWindowClosing` 仅表示"因父窗口关闭而关闭" | Chromium [`chrome/common/extensions/api/tabs.json`](https://raw.githubusercontent.com/chromium/chromium/main/chrome/common/extensions/api/tabs.json)；[Chrome 文档](https://developer.chrome.com/docs/extensions/reference/api/tabs?hl=zh-cn) |
| Firefox | `browser.tabs.onRemoved(tabId, removeInfo: {windowId, isWindowClosing})`，`isWindowClosing`: `true if the tab is being closed because its window is being closed` | 无 | [MDN tabs.onRemoved](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/tabs/onRemoved) |

- Chromium 2011 年就提过 [crbug 79873 "provide 'why' information to tab and window close events"](https://crbug.com/chromium/79873)，至今无 "why" 字段。**高**。
- 即使 `onRemoved` 送达，扩展也分不清用户点 ✕/Ctrl+W、其它扩展 `tabs.remove`、自动化还是浏览器退出。**高**。

### 1.2 `isWindowClosing` 连"关标签还是关窗口"都不可靠

- [crbug 871977](https://crbug.com/chromium/871977)：Chrome 68 起关窗口的最后一个标签时 `isWindowClosing` 也是 `true`；Chromium 开发者评论承认"关窗口会先为每个标签触发 onTabClosed，没有办法分辨用户显式关这个标签还是关整个窗口"。
- [issues.chromium.org/40710799](https://issues.chromium.org/40710799)（Chrome 84，Assigned 未修）：关窗口最后一个标签时 `isWindowClosing` 为 `false`、预期为 `true`。两条方向相反，说明跨版本语义不稳定。**中高**。

### 1.3 送达可靠性：SW / event page 会休眠，浏览器退出时可能来不及

**Chrome（MV3 SW，`manifest.chrome.json:18`）**
- 终止条件：空闲 30s（事件或扩展 API 调用重置）；单次请求（事件/API 调用）>5 分钟；`fetch()` >30s。Chrome 110 起所有事件/API 调用重置空闲计时器；116 起 WS 收发消息重置（[SW lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle)）；110 博客写明"30 秒无事件**且没有进行中的长任务**"才空闲终止（[longer esw lifetimes](https://developer.chrome.com/blog/longer-esw-lifetimes)）。**高**。
- 故 `await userScripts.execute()` 期间（`@timeout` <5 分钟）SW 大概率存活、`tabs.onRemoved` 也能唤醒；`@timeout` 无上限（`packages/core/src/index.js:66-70`），>5 分钟的单请求会被终止。**中高**。
- 仓库 alarm 24s（`background.js:84`）在打包版 Chrome 被钳到 30s（MDN：非 unpacked 最快 30s 一次、Chrome 120 前 1 分钟；[MDN alarms.create](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/alarms/create)），与空闲阈值相等，**单独不可靠**；官方 WebSocket 教程要求每 20s 收发消息（[WebSockets in SW](https://developer.chrome.com/docs/extensions/how-to/web-platform/websockets)）。SW 被终止会关闭 WebSocket：教程明确写（116 前）"30 秒内没有其它扩展事件时 SW 可能失活，**这会终止 SW 并关闭 WebSocket 连接**"。**中高 / 高**。
- 浏览器退出无"即将卸载"钩子：Chrome DevRel 确认 `runtime.onSuspend` 不支持 SW、"无法检测并响应终止"（[1](https://groups.google.com/a/chromium.org/g/chromium-extensions/c/gX8RVBQpyEM)、[2](https://groups.google.com/a/chromium.org/g/chromium-extensions/c/8R8ObmX7Ncc)）；退出瞬间 `onRemoved` 是否送达**无官方保证，需实测**。**中**。

**Firefox（MV3，`background.scripts` 为非持久 event page，`manifest.firefox.json:19`；[MDN Background scripts](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Background_scripts)）**
- 空闲超时默认 **30s**（pref `extensions.background.idle.timeout` 默认 30000ms：[bug 1901294](https://bugzilla.mozilla.org/show_bug.cgi?id=1901294)、[bug 1771203](https://bugzilla.mozilla.org/show_bug.cgi?id=1771203)）；扩展事件重置计时，Firefox 121 起 API 调用也重置（[bug 1844041](https://bugzilla.mozilla.org/show_bug.cgi?id=1844041)）。**高**。
- **进行中的异步工作不保活**：[bug 2088964](https://bugzilla.mozilla.org/show_bug.cgi?id=2088964)（Firefox 159，2026-12-22）：`runtime.onMessage` 待回复 40s 时 event page 在 30.0s 被挂起、回复丢失；推断长 `userScripts.execute()` 同样不保活。若 24s alarm 在 Firefox 未被钳制（MDN 只写 Chrome 限制），alarm 事件每 24s 重置空闲计时，可能正是长脚本目前没暴露问题的原因（**未验证，中低**）。**中（推断）**。
- **退浏览器/关最后窗口时 `onRemoved` 可能丢失**：[bug 1342322](https://bugzilla.mozilla.org/show_bug.cgi?id=1342322)（Windows 可复现，以非 bug 关闭）"关掉最后窗口的最后一个标签时，Firefox 在 `tabs.onRemoved` 回调触发前就退出了"；同报告 `windows.onRemoved` 也出现"事件在扩展上下文卸载后触发"。**中高**（历史版本，2026 未复测）。
- `runtime.onSuspend` 仅 event page 卸载前触发（异步不保证完成；[MDN](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/runtime/onSuspend)），Chrome SW 不支持；只对空闲卸载有意义，不是浏览器退出信号。**中**。

### 1.4 各场景表现矩阵

| 场景 | 扩展端事件 | 执行结果 / WebSocket / 宿主 | 能否区分 |
|---|---|---|---|
| 关临时标签页（浏览器还在） | `onRemoved(tabId,{isWindowClosing:false})`，Chrome 唤醒 SW / Firefox 唤醒 event page | Chrome：`ScriptExecutor::WebContentsDestroyed` 写 `Tab containing frame with ID %d was removed.` → `OnScriptExecuted` 单帧出错 `Respond(Error)` → promise 拒绝 → `SCRIPT_ERROR`（加载期 `tabs.get` 拒绝同）；连接保持，宿主只见 `SCRIPT_ERROR` | 不能直接区分；Chrome 凭英文原文可事后辨认，Firefox 文本无法确认 |
| 关所在窗口（还有别的窗口） | `onRemoved(..., isWindowClosing:true)`；Chrome 该字段不可靠 | 同上 | 不能仅凭 `isWindowClosing` 断言关的是窗口 |
| 退浏览器 / 杀进程 / 崩溃 | 退浏览器：不可靠（Chrome 无钩子；Firefox bug 1342322）；杀进程/崩溃：无事件 | 套接字关闭 → `WsClosed` → 10s 宽限 → `EXECUTOR_OFFLINE`；扩展记录下次启动 `UNKNOWN`（杀进程/崩溃无 `invoke_error`） | **不能**互相区分 |
| 系统休眠（宿主同机也睡） | 无，JS 定时器暂停 | 无 FIN、连接半开，宿主无心跳发现不了；唤醒后通常落 `TIMEOUT`（两侧先后**无法确认**）；休眠短于剩余 `@timeout` 则继续跑完 | 无信号，与"脚本慢"同表现 |
| 扩展重载/更新/停用/SW 被回收 | 旧 SW 直接消失 | 旧等待丢失；新 SW `settleStale`→`UNKNOWN`、`cleanupOrphans` 关遗留页（`background.js:279-286`、`engine.js:548-563`）；宿主 10s 后 `EXECUTOR_OFFLINE`（宽限内重连也不取消已排定定时器，`state.rs:552-562,1018-1021`） | 只能由"数秒内同 `hostSessionId` 重连"推断扩展又活了；不能与"很快重开浏览器"区分 |
| 宿主自身被杀/重启 | 扩展端 10s 会话宽限；不同 `hostSessionId` → `terminateAll`+`UNKNOWN`（`channel.js:254-274,296-310`、`background.js:62-65`） | 宿主 pending 随进程消失；两端各自可判，用户同为"结果未知" | —— |

**小结**：API 不提供"用户主动"；可确认的只有"临时 tab 消失了"。浏览器仍存活且非本扩展关页时，标成"很可能用户关闭"是合理推断（不能排除其它扩展/自动化）；退浏览器时连该事件都不可靠。

---

## 2. 问题②：降级评估——谁能感知"标签页关闭/浏览器关闭"、能否通知宿主

### 2.1 扩展能否在关闭前/后通知宿主

| 手段 | 可行性 | 依据与代价 |
|---|---|---|
| 后台 `tabs.onRemoved` → `invoke_error`（新码） | **可行，推荐** | `background.js:154` 已注册监听；浏览器还在时事件唤醒 SW/event page；Chrome 挂起 `execute` 期间 SW 存活；Firefox 依赖 alarm 未休眠（见 1.3） |
| 页面 `beforeunload` | 不可靠，不该作会话结束信号 | Chrome Page Lifecycle："Never add a `beforeunload` listener unconditionally or use it as an end-of-session signal"，部分浏览器需用户交互（[Page Lifecycle API](https://developer.chrome.com/docs/web-platform/page-lifecycle-api)） |
| 页面 `pagehide`/`visibilitychange` | 不可靠且语义不纯 | MDN：`pagehide` "not reliably fired by browsers, especially on mobile"；导航、刷新也触发（[MDN pagehide](https://developer.mozilla.org/en-US/docs/Web/API/Window/pagehide_event)）；Chrome 指南：`unload` 已弃用、移动端关标签/浏览器不触发 |
| 页面 `sendBeacon`/`fetch keepalive` 打宿主 | 代价大、收益低，**不推荐** | 脚本在 `USER_SCRIPT` world 无扩展 API，只能新开宿主 HTTP 端点并绕过网络守卫——`networkGuard` 已把 `fetch`/XHR/`sendBeacon`/`WebSocket`/`EventSource`/表单提交限为同源（`engine.js:247-411`，ADR-0021）；页面 CSP `connect-src` 也可能拦；崩溃/被杀仍丢。ISOLATED 监听 `pagehide` 同样不可靠、导航误触发、SW 已死无人接收 |

### 2.2 宿主侧观察面（现状代码）

- **Close 细节被丢弃**：`daemon.rs:729-770` `handle_socket` 见 `Message::Close(_)` 或流结束直接 `break`（`761`），`Err(_)` 直接 `break`（`763`），只发 `WsClosed { conn }`（`769`），**code/reason 从未传出**。**高**。
- **掉线处理不区分原因**：`handle_ws_closed`（`state.rs:962-996`）置 `online=false`、记 `executor_offline` 并 `on_executor_offline`（`998-1040`）：已派发 pending 启动 10s 宽限（`OFFLINE_GRACE_MS=10_000`，`protocol.rs:9`）；排队中 pending 立刻 `EXECUTOR_OFFLINE`「执行器离线，调用未执行」（`1031-1039`）。**高**。
- **宽限不因重连取消**：`tokio::spawn` 睡 10s 后发 `GraceExpired`（`1018-1021`）；`hello_ok` 只更新 `ex.conn/online`（`776-796`）；`GraceExpired` 时 pending 还在就 `finish` 为 `EXECUTOR_OFFLINE`「…宽限期内未恢复。结果未知：副作用可能已发生，请勿盲目重试写操作」（`552-562`）。宽限内重连并补交真实结果才提前 `finish`（测试 `daemon.rs:241`）。**高**。
- **无心跳**：全仓库无 Ping 发送；`"pong" => {}` 被忽略（`state.rs:902`）。宿主仅在 TCP FIN/RST（进程死亡）或浏览器主动 Close 帧时触发 `WsClosed`；半开连接（休眠/冻结）在发送超时前无感。宿主超时是 `timeout_seconds + 15s`（`state.rs:1177-1183`），到期 `handle_invocation_timeout` 以 `TIMEOUT` 收场并下发 `cancel {id}`（无 reason，`1077-1085`）。**高**。
- 宿主收到任意 `code` 会透传：`handle_invoke_error` 直接放进 `finish`（`state.rs:942-960`）；`ERROR_CODES`（`protocol.rs:22-40`）只是文档清单。扩展按 `TEXT_KEYS` 取文案（`error-text.js:9-68`），缺映射退回原文。

| 场景 | 宿主现状信号 | 若改造可得 |
|---|---|---|
| 关临时页/关窗口（浏览器在） | 仅 `invoke_error`；Chrome `SCRIPT_ERROR`+英文原文，Firefox 可能等到超时 | `tabs.onRemoved`→新码 `PAGE_CLOSED`；窗口信息只能作提示 |
| 退浏览器 / 杀进程 / 崩溃 | 连接断开（Close 帧有无/code 未知）→10s→`EXECUTOR_OFFLINE` | close code/reason 仅宜进诊断日志；各场景是否稳定无文档保证，实测前不可作用下发判据 |
| 扩展重载/崩溃/SW 回收 | 同上，通常数秒内重连同 `hostSessionId` | 启动上报"我重启了，这些调用结果未知"可提前收场，仍不能区分"浏览器重开" |
| 系统休眠 / 网络异常 | 休眠：无信号，唤醒后 `TIMEOUT`；回环无真实网络 | 应用层 ping/pong 可暴露半开（两侧同睡需容忍延迟）；可选 |

---

## 3. 问题③：现有相关行为盘点

### 3.1 代码路径

| 位置 | 现状 |
|---|---|
| `engine.js:61,64-67,539-547` | `deadline=now+timeout`；`tabs.create({active: visible===true})`；`rememberTab(id,tabId)` 维护 `storage.local.orphanTabs` |
| `engine.js:71,419-439` | `waitForLoad` 每 50ms `tabs.get(tabId)`，连续两次同 URL 且 `complete`；无 `onRemoved` 检查，关页靠 `tabs.get` 拒绝跳出 |
| `engine.js:74-99,451-490` | 注入前 URL 复核→`URL_MISMATCH`；`watchNavigation` 只听 `webNavigation.onCommitted`（tabId、`frameId===0`、`documentLifecycle` 空/`active`、`timeStamp>=since`）→`NAVIGATED`→`SCRIPT_ERROR`，`finally` 里 `watch.stop()`；`userScripts.execute({target,js,world:'USER_SCRIPT'})` 与 `Promise.race`（超时/导航/取消） |
| `engine.js:120-136,493-495` | `catch`：已取消返回；`e.code==='TIMEOUT'`→`TIMEOUT`；**其余一律 `SCRIPT_ERROR`，message 取 `String(e.message)`**；`finally`：清定时器、`tabs.remove`（吞错）、`forgetTab`、`active.delete`、`resolveDone`；`fail()`=`channel.sendError` |
| `engine.js:500-523,548-563` | `cancel`：清定时器/停监听/打断等待，等 `done` 后仅 `reason==='cancelled'` 发 `INVOCATION_CANCELLED`，`timeout/shutdown/session_lost` 不发；`terminateAll`；`cleanupOrphans` 用 `queueSnapshot()` 排除活跃调用后关账本页 |
| `background.js:62-69,137-154,279-286` | `onSessionLost`→`terminateAll`+逐个记 `UNKNOWN`；`onStatus('online')`→`cleanupOrphans`；`detected` 只服务直达安装横幅；`tabs.onRemoved.addListener(forgetTab)`（`154`）**不通知引擎**；启动 `settleStale`→`cleanupOrphans`→`refreshCapabilities`→`channel.start` |
| `background.js:84-91` | `alarms.create('keepalive',{periodInMinutes:0.4})`，到期仅 `needsConnection()` 时重连 |
| `channel.js:20,254-274,296-310,353-376,455-484` | `invoke` 先落 `pending`；结果/错误先写 `outbox` 再 `send` 并 `settleInvocation`；`cancel` 按 reason 分流（`cancelled`→引擎发 `INVOCATION_CANCELLED`，其它→先本地 `UNKNOWN` 再静默硬终止）；10s 会话宽限，同 `hostSessionId` 继续，否则 `onSessionLost`+清 `outbox` |
| `invocation-log.js:59-85,131-199` | 三态 `ok`/错误码/`UNKNOWN`；`pending` 内部态；`settle` 只改 `pending`；`settleStale` 把遗留 `pending` 改 `UNKNOWN` |
| `protocol.rs:9-17` | `OFFLINE_GRACE_MS=10s`、`SHUTDOWN_GRACE_MS=10s`、`CANCEL_CONFIRM_MS=5s` |

### 3.2 执行中关页当下会落成什么

1. **加载期关页**（两浏览器）：`tabs.get(tabId)` 拒绝（Chrome 惯例文本 `No tab with id: …`，具体串未验证）→ `catch` → **`SCRIPT_ERROR`**，不等 `@timeout`。**中高**。
2. **执行期关页（Chrome/Edge）**：`ScriptExecutor` 是 `WebContentsObserver`：`WebContentsDestroyed()` 写 `Tab containing frame with ID %d was removed.`，`RenderFrameDeleted()` 写 `Frame with ID %d was removed.`（[script_executor.cc](https://raw.githubusercontent.com/chromium/chromium/main/extensions/browser/script_executor.cc)）；[user_scripts_api.cc](https://raw.githubusercontent.com/chromium/chromium/main/extensions/browser/api/user_scripts/user_scripts_api.cc) `OnScriptExecuted` 单帧带 error 时 `Respond(Error(error))` → promise 拒绝 → `engine.js:120-123` → **`SCRIPT_ERROR`**，message ≈ `Tab containing frame with ID 0 was removed.`。**高**。渲染进程崩溃走 `RenderFrameDeleted` 给 `Frame with ID 0 was removed.`（映射未实测，**中**）。
3. **执行期关页（Firefox）**：`browser.userScripts.execute` 走 `tab.queryContent("Execute", options)`（[ExtensionUserScripts.sys.mjs](https://hg.mozilla.org/mozilla-central/raw-file/tip/toolkit/components/extensions/ExtensionUserScripts.sys.mjs)）；MDN 只写 resolve 的帧结果可带 `error`（[MDN](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/userScripts/execute)）。tab 销毁时是拒绝、带 error 还是永不 settle **无法确认**；分别落 `SCRIPT_ERROR` 或等满 `@timeout`→**`TIMEOUT`**（与导航漏洞同型，`engine.js:441-444`）。
4. **SW / event page 中途死亡**（Chrome 单请求 >5 分钟、Firefox 空闲 30s 且无事件/alarm、扩展崩溃/重载）：旧上下文连同等待消失；新上下文 `settleStale` 记 `UNKNOWN`、`cleanupOrphans` 关遗留页；宿主 10s 后 `EXECUTOR_OFFLINE`。不发 `invoke_error`，也不是 `INVOCATION_CANCELLED`。
5. **用户退出浏览器**：无扩展结算；宿主 10s 后 `EXECUTOR_OFFLINE`；下次启动扩展记 `UNKNOWN`。
6. `INVOCATION_CANCELLED` **只**来自宿主取消：用户取消（`channel.js:368-370`→`engine.cancel(reason:'cancelled')`）或排队中取消（`state.rs:1260-1269,1317-1323`）。

**现状结论**：Chrome 把用户关页报成 `SCRIPT_ERROR`，文案却是"脚本自己抛了错，打开『脚本』页编辑它"（`zh_CN/messages.json:202,305`）——**把浏览器侧中断归咎为脚本 bug**；Firefox 还可能是 `TIMEOUT`，诱导 Agent 调大 `@timeout`（`messages.json:197`）。与 ADR-0016 为"执行中导航"修掉的陷阱同型（`engine.js:441-444`）。

### 3.3 错误码与调用记录语义（ADR-0010 / ADR-0020）

| 码/状态 | 触发 | 调用记录 | 语义与 Agent 指引（ADR-0010 / ADR-0020） |
|---|---|---|---|
| `ok` | 脚本 resolve | `ok`+`resultBytes` | 成功 |
| `SCRIPT_ERROR` | 脚本抛错、入口形态错、导航中断、**Chrome 关临时页** | `SCRIPT_ERROR`（不存 message） | "脚本运行出错"→"编辑脚本"：对关页**误诊** |
| `TIMEOUT` | 引擎 `@timeout`（加载+断言+执行共享，`engine.js:61`）或宿主 `timeout+15s` | `TIMEOUT` | "调大 @timeout"：对关页挂起同样误诊 |
| `EXECUTOR_OFFLINE` | 宿主：10s 宽限到期、排队中掉线、stop 优雅期在途未完成 | 扩展端不写；下次启动 `UNKNOWN` | message 区分：未执行可重试 / 结果未知副作用可能已发生（`call.md:98,107-110`） |
| `INVOCATION_CANCELLED` | 宿主取消：排队中（未执行）/ 执行中硬终止，等 `record.done` 后结算（`engine.js:500-515`） | 记 `INVOCATION_CANCELLED`（不先记 `UNKNOWN`，`channel.test.js:601`） | message 区分；执行中取消"副作用可能已发生"（ADR-0020；`protocol.js:7`） |
| `UNKNOWN` | 仅记录：宿主放弃等待（`channel.js:371-375`）、`onSessionLost`（`background.js:62-65`）、`settleStale`（扩展被杀/退浏览器，`background.js:281`） | `pending`→`UNKNOWN`，界面单独配色 | "结果未知…先确认副作用是否已发生再决定要不要重跑" |

ADR-0010 把"扩展被杀、浏览器退出、宿主放弃等待"都归入 `UNKNOWN`。新码属于"**扩展确实结算了一次中断**"：能发 `PAGE_CLOSED` 即扩展还活着、脚本不会继续，比 `EXECUTOR_OFFLINE` 的开放陈述更强，与 `UNKNOWN` 互补。**高（语义推理）**。

---

## 4. 问题④：可实现的提示/结算粒度阶梯

### 4.1 阶梯总表

| 级别 | 宿主/Agent 结论 | 触发条件 | 误报 | 漏报 | 对 Agent 的文案含义与下一步 |
|---|---|---|---|---|---|
| **L0** "用户主动关闭" | 不可实现 | API 无原因/发起方 | — | — | 不承诺"用户主动"，只写"很可能是用户关了该标签页/窗口" |
| **L1（推荐）** "执行期间临时页被关闭，执行已中断；副作用可能已发生" | 新码如 `PAGE_CLOSED`；message 可含"可能你关了该标签页/窗口" | `tabs.onRemoved` 命中**本 SW 内存活跃**调用且非引擎自关：置 settled、清定时器/停监听、打断等待，等 `done` 后 `sendError`；加载期与执行期均即时结算 | 其它扩展/自动化关页也计"被关闭"（文案不写"你关的"）；把 `isWindowClosing` 当判据会误标 | SW/event page 已先死（Chrome >5min、Firefox 长脚本若 alarm 未救活、崩溃）→ 落 L3；退浏览器→事件可能不送达落 L4 | "执行中临时页面被关闭（常见于手动关该标签页或关窗口），脚本可能已执行一部分、不会再继续；**写操作先向用户确认是否已生效**，只读可重试"。不要改脚本、确认是否自己关了窗口/标签页。与 `SCRIPT_ERROR`（改脚本）、`TIMEOUT`（调大超时）明确区分 |
| **L1−（廉价版）** 按错误文本拆出 Chrome 关页 | 复用 `PAGE_CLOSED`/`PAGE_REMOVED` | 仅 Chrome：`engine.js:120-123`/`failDetail` 识别 `Tab containing frame with ID 0 was removed.`（加载期 `No tab with id`）→新码；`Frame with ID 0 was removed.` 可归 `PAGE_CRASHED`（需实测） | 绑定英文串；Firefox 无效 | 仍等 `execute` 拒绝；Firefox 全漏 | 同 L1，确定性低于 `onRemoved`；成本最低，可作竞态兜底 |
| **L2** 粗分"窗口/浏览器关闭"或"扩展重启" | `isWindowClosing` 只进 message；宿主宽限内见同 `hostSessionId` 重连可改说"扩展重启，结果未知" | 扩展端 `isWindowClosing===true` 时提示"窗口可能正在关闭（也可能只是关了最后一个标签）"；宿主见快速重连且 pending 仍在→可提前记 `EXECUTOR_OFFLINE` | Chrome `isWindowClosing` 不可靠；快速重连也可能是用户很快重开浏览器 | 关最后标签不置位、退浏览器丢事件 | 文案保持"可能"，不可作决策；处置同 L1/L4：先确认副作用 |
| **L3** "执行被中断、结果未知" | `EXECUTOR_OFFLINE`（结果未知）/本地 `UNKNOWN` | WS 断开且 10s 内无结果/错误（现状）；或扩展重启后主动上报遗留 pending | 合并扩展重载/退浏览器/被杀/崩溃/停用 | 休眠不触发，落 `TIMEOUT` | 现有文案已正确："执行器中途掉线…结果未知，副作用可能已发生"；先确认站点是否已生效，写操作不要自动重跑 |
| **L4（现状最粗）** "脚本出错/超时" | `SCRIPT_ERROR`/`TIMEOUT` | 现状关页：Chrome 落 `SCRIPT_ERROR`，Firefox 可能 `TIMEOUT` | 把浏览器侧中断归为脚本 bug/慢 | — | 误导：改脚本/调大 `@timeout` 都无效；应迁到 L1 |

### 4.2 原语与成本

| 原语 | 改动点 | 成本 | 说明 |
|---|---|---|---|
| **P1 `tabs.onRemoved` 接引擎（L1 核心）** | `background.js:154` 改调 `engine.handleTabRemoved(tabId, removeInfo)`；`engine.js`：① 维护 `tabId→invocationId` 反向索引；② `record.settled` 幂等位（`catch`/`finally` 不再二次结算）；③ 命中活跃调用且非自关→清定时器/停监听/`rejectCancel` 打断，等 `done` 后 `sendError(id,'PAGE_CLOSED',msg)`；④ `finally` 的 `tabs.remove` 前标 `selfClosing` 或移出活跃表，`cleanupOrphans` 同理 | **小到中**：约 40–70 行 + 单测（关页→新码；自关不误报；重复结算幂等；已结算后关页忽略；加载期关页；孤儿清理不误报） | 不改线协议：`invoke_error.code` 自由字符串，宿主 `state.rs:942-960` 透传 |
| **P2 新码文案与文档** | `error-text.js` `TEXT_KEYS`/`NEXT_STEP_KEYS`；`_locales/zh_CN`、`en`；`protocol.rs` `ERROR_CODES`（`error-text.test.js:35-41` 护栏要求有映射）；`docs/user-guide.md`、`skills/agentscript/references/{call,script}.md`、`SKILL.md` | **小** | 写操作先人工确认、不重试；绝不写"用户主动" |
| **P3 错误文本兜底（L1−）** | `engine.js:120-123` 识别 `Tab containing frame with ID 0 was removed.`/`No tab with id` → `PAGE_CLOSED`；`Frame with ID 0 was removed.` →（可选）`PAGE_CRASHED` | **很小**（几行+测试），绑定 Chromium 英文串 | 与 P1 并存作竞态兜底 |
| **P4 启动主动上报遗留 pending** | `settleStale`（`invocation-log.js:153-176`）返回被改 id（现只返回数量，`background.js:281-282`）；`channel` 连上后逐个 `sendError(id,'EXECUTOR_OFFLINE',msg)`（宿主只在 pending 存在时认，`state.rs:946`） | **小**：~15 行+测试 | 扩展重启不必干等 10s；语义仍是结果未知；宿主不在时无害 |
| **P5 宿主记录 Close code/reason（仅诊断）** | `daemon.rs:761` 匹配 `Message::Close(frame)` 取 code/reason，`WsClosed` 带字段，`state.rs:962` 写诊断日志 | **小到中** | 各场景 code 无文档保证，**先实测矩阵**（Chrome/Edge/Firefox × 关扩展/重载/停用/退浏览器/`kill -9`/休眠） |
| **P6 应用层心跳** | 宿主定时发 `Ping` + 超时判半开；浏览器自动回 Pong（RFC 6455 §5.5.2）；`state.rs:902` 现忽略 `pong` | **中**：双端+休眠唤醒误报调参 | 解决休眠后半开；无助判定"是否用户关页"；可选 |
| **P7 页面 `pagehide`/beacon；P8 `isWindowClosing`/`windows.onRemoved` 提示** | 见 2.1；P8 仅写 message 或记短暂"刚关窗"状态 | P7 **高、收益低**；P8 **小** | P7 不做；P8 只能提示"可能关的是窗口" |

### 4.3 建议组合

推荐：**首期 P1+P2**（新码 `PAGE_CLOSED`，message 如「执行期间临时页面被关闭（可能是你手动关闭了该标签页或窗口）；脚本可能已执行一部分，不会再继续。写操作请先人工确认副作用，只读可重试」），是唯一能把关页从"脚本出错/超时"真实拆出且三端通用（Chrome/Edge/Firefox）的做法。**同时做 P3** 兜底（`onRemoved` 与 `execute` 拒绝谁先到不确定，`settled` 保证只结算一次）；**P4 可并做**，扩展重启不必干等 10s。**P5 只记诊断**，实测后再评估公开；**P6 可选**；**P7 不做**。宿主无需新增"知道用户关页"的状态——感知点在扩展，宿主只接收新码。

---

## 5. 不确定项与需实测清单

| 项 | 现状 | 验证方式 |
|---|---|---|
| Firefox `userScripts.execute` 等待期关 tab：拒绝/带 error/永不 settle | **无法确认** | Firefox 136+ 临时扩展跑 10s 脚本，执行中关 tab，记结果与错误文本 |
| Chrome 退浏览器时 `tabs.onRemoved` 是否送达 | 无文档保证，**中低** | 执行中退出 Chrome/Edge，看 SW 是否收到、能否发 `invoke_error` |
| Firefox 关最后窗口/退浏览器送达 `onRemoved`（2026 版本） | 旧 bug 1342322 显示不送达，**中** | 同上，当前版本复测 |
| Firefox 24s alarm 是否按时触发并保住长脚本 event page | **中低**（MDN 只写 Chrome 钳制） | 跑 `@timeout 60` 无事件脚本，看 event page 是否 30s 被挂起 |
| Chrome `@timeout >300s` 时 SW 是否 5 分钟被杀、页是否残留孤儿 | 文档推断，**中** | 长脚本实测 |
| 各场景 WebSocket close code/reason | **无法确认**，宿主当前丢弃 | 加临时日志（P5）测矩阵 |
| 渲染进程崩溃是否对应 `Frame with ID 0 was removed.` | **中**（源码推断） | `chrome://crash` 或 DevTools 杀 renderer 实测 |
| 休眠唤醒后引擎与宿主定时器谁先到期 | **无法确认**（OS 单调时钟差异） | 用 `hold` 示例实测 |

---

## 6. 一手来源

**本仓库**：`engine.js`、`background.js`、`channel.js`、`invocation-log.js`、`error-text.js`、`_locales/zh_CN/messages.json`、`packages/core/src/index.js:66-70`、两个 manifest、`crates/host/src/{daemon,state,protocol}.rs`、`crates/host/tests/daemon.rs`、`packages/extension/test/{engine,channel,invocation-log,error-text}.test.js`、ADR 0002/0003/0010/0016/0020/0021、`skills/agentscript`、`docs/user-guide.md`（具体行号见正文）。

**外部**（完整链接见各节行内）：Chromium `tabs.json`/`script_executor.cc`/`user_scripts_api.cc`；crbug 79873、871977；issues.chromium.org/40710799；Chrome 文档（SW lifecycle、longer-esw-lifetimes、websockets、page-lifecycle-api、tabs）；Chromium Extensions 两帖；MDN（tabs.onRemoved、Background scripts、alarms.create、runtime.onSuspend、userScripts.execute、pagehide）；Bugzilla 1342322、1771203、1844041、1901294、2088964；`ExtensionUserScripts.sys.mjs`；RFC 6455 §7.4.1。
