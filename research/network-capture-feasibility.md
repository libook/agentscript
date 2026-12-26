# 扩展内网络观测与脱敏采集的可行边界

- 票：[#15 核查扩展内网络观测与脱敏采集的可行边界](https://github.com/libook/agentscript/issues/15)（地图 [#14 AgentScript 脚本编写体验优化探索](https://github.com/libook/agentscript/issues/14)）
- 日期：2026-12-26
- 方法：仓库代码与 ADR 核对（确定度高）+ 两浏览器官方文档 / MDN 与 browser-compat-data / Chrome DevTools Protocol / Chromium 与 Bugzilla issue 核对（确定度高）+ 推断与待原型实测项显式标注
- 结论：**可行，但只能定位为「尽力而为的元数据 + 形状观察」，不能承诺跨浏览器完整抓包、防篡改或反检测。** 两浏览器共同、成本最低的基线是**非阻塞 `webRequest` 只读观察**（Chrome 需新增 `webRequest` 权限，但该权限无安装警告文案；Firefox 同样支持），拿方法、URL、状态、时序、重定向、头名称与值、Cookie/Set-Cookie 名称与属性、请求体形状；**响应体形状没有跨浏览器统一 API**：页面 `fetch`/XHR 可用现有 `scripting` 权限在会话内动态注册 **MAIN world 包装**拿一个子集（Chrome 102+ / Firefox 128+，不新增 manifest 权限），Chrome 的 `debugger`（CDP）与 Firefox 的 `filterResponseData` 都是重权限、强副作用的单浏览器分叉，**不建议进首期**。所有采集只在显式、限时、可见的开发会话内生效；脱敏/形状推断在扩展内完成，原始报文只留在扩展本地内存，不落盘、不进调用记录、不过宿主。

## 0. 结论摘要

1. **「元数据 + 头 + 请求体形状」两浏览器都能做，且路径相同。** `webRequest`（非阻塞）给出方法、URL、资源类型、tab/frame/document、状态码/状态行、逐阶段 `timeStamp`、同 `requestId` 的重定向链、请求/响应头、`requestBody`；Chrome 需 `extraHeaders` 才能看到 `Cookie`、`Set-Cookie`、`Referer` 等，且按 Chromium 文档 `Authorization` 目前不在 `onBeforeSendHeaders` 提供之列；Firefox 文档示例按 `Cookie`/`Set-Cookie` 可读描述。响应体两浏览器 `webRequest` 都拿不到。
2. **「响应体形状」没有统一答案，必须降级或分叉。** 跨浏览器能用的是 MAIN world 包装 `fetch`/XHR：只覆盖注入之后、该帧主世界里页面 JS 发起的 `fetch`/XHR（以及可顺带包装的 WebSocket/EventSource）；看不到 Worker/Service Worker 内部请求、资源加载（img/script/iframe/表单/beacon）、注入前的请求，响应头还受 CORS 过滤。Chrome 完整响应体/WS 帧/EventSource 消息只能走 `debugger`（CDP `Network`）——`debugger` **不能作为可选权限**、安装期就要加两条警告、附加时每个浏览器窗口都出现警告条、用户打开 DevTools 会被踢；Firefox 无对应 API，只能 `filterResponseData`（MV3 还要 `webRequestBlocking` + `webRequestFilterResponse`，且是阻塞流、必须原样写回，有性能/流式风险）。
3. **观测不到的东西是结构性的，不是实现细节。** Chrome 不派发 Service Worker `respondWith` 合成响应、不派发内存缓存响应（长期已知缺口，需在当前版本复核）；SW 发起的请求没有 tab 归属（通常 `tabId` 为 `-1`，待实测）；MAIN world 包装对页面可见、可检测、可篡改；`webRequest` 看不到页面 JS 层的伪造/重写。因此输出必须标注覆盖范围与缺口，不能写成「抓到了全部请求」，也不能作为安全审计证据（与 ADR-0004 的立场一致）。
4. **不改脚本运行时权限。** 观测是独立旁路：不向 `USER_SCRIPT` world 引入任何东西、不放宽 `networkGuard`/`@methods`/同源，不拦截或修改任何请求；`webRequest`/`debugger` 只读使用；MAIN world 包装只读观察（不应调用 `block`/改请求）。基线允许的结论是「观察不改边界」，不是「观察到的数据可用于绕过边界」。
5. **会话生命周期与存储有坑。** MV3 后台（Chrome SW / Firefox event page）会被挂起：`webRequest` 监听器必须在顶层同步注册（用 `storage.session` 中的会话开关判断是否记录）；动态注册的 MAIN world 脚本按 URL 模式生效、**不能只针对某个 tab**，会话结束/扩展重启要对账注销；`storage.session` 在内存中、不落盘（两浏览器文档均如此），适合做会话缓冲（Chrome 配额 10 MB），但不能替代「上限 + 采样 + 会话结束清空」。
6. **推荐路径（详见 §8）**：首期只做 P0/P1——`webRequest` 只读元数据（L0）+ 请求体形状（L1）+ 会话内可选的 MAIN world 包装（L2，仅页面 `fetch`/XHR 的响应体形状与 WS/ES 事件，明确覆盖范围）；L3（完整报文/帧）不做基线。权限侧只评估把 `webRequest` 加入 `permissions` 或 `optional_permissions`；**不加入 `debugger`/`webRequestBlocking`**，把 Chrome `debugger` 与 Firefox `filterResponseData` 留作以后有证据再评估的单浏览器增强，并须新 ADR 记录「会话级只读、不落盘、非安全保证、不改运行时权限」。

## 1. 范围与基线约束

来自地图 #14 的安全基线与 #17 的待决问题：

- 仅在**显式开启、限时、可见**的开发会话内生效；不是常驻采集，也不是脚本运行时的一部分。
- **只读**；脱敏与形状推断在扩展内完成，只有脱敏结果交给 Agent；**原始报文/完整页面数据不落盘、不进日志**，完整内容只在扩展本地可见。
- **不改变脚本运行时权限**：同源边界、`@methods`、ADR-0003 临时页、ADR-0006 批准事件都不动。观测不授予脚本额外网络能力。
- 本笔记只回答「技术上看得到什么、要什么权限/实现、代价与边界」。会话的开启入口、UI、授权粒度、采集上限与脱敏规则分别留给 #17、#18 与原型。

需要区分两类被观测对象，它们的可观测性不同：

| 对象 | 含义 | 主要观察手段 |
|---|---|---|
| **页面自身流量** | 开发会话目标标签页里页面/用户操作产生的请求（加载资源、点击触发的 `fetch`/XHR/表单/WS 等） | `webRequest`；MAIN world 包装页面 `fetch`/XHR/WS/ES；Resource Timing；Chrome `debugger`；Firefox `filterResponseData` |
| **被观测脚本自身请求** | 正常 `invoke` 的草稿脚本在临时页 `USER_SCRIPT` world 里发出的请求 | `webRequest`（元数据/头/请求体）；响应体需 Chrome `debugger`、Firefox `filterResponseData`，或脚本侧插桩（属 #16 运行时调试域，本票不设计）；**MAIN world 包装看不到 `USER_SCRIPT` world 的 `fetch`**（两套全局对象） |

## 2. 仓库现状与约束（确定度：高）

| 事实 | 位置 |
|---|---|
| Chrome manifest 权限：`tabs`、`storage`、`alarms`、`userScripts`、`scripting`、`webNavigation`；主机权限 `<all_urls>`；无 `webRequest`/`debugger` | `packages/extension/src/manifest.chrome.json:13-14` |
| Firefox manifest 同上，`userScripts` 为 `optional_permissions`，`<all_urls>` 在 `host_permissions`，`gecko.strict_min_version` 136，`data_collection_permissions.required: ["none"]` | `packages/extension/src/manifest.firefox.json:13-15,36-41` |
| 扩展页 CSP：`script-src 'self'; object-src 'self'; connect-src` 仅 `'self'` + 回环（`ws/http` 127.0.0.1 / localhost） | `manifest.chrome.json:15-17`、`manifest.firefox.json:16-18` |
| 引擎每次 `invoke` 新开 tab → 等加载 → URL 复核 → `userScripts.execute({target:{tabId}, js:[{code}], world:'USER_SCRIPT'})` → 关页；临时页执行完即关 | `packages/extension/src/engine.js:65-147`（注入 `:94-98`） |
| 脚本网络护栏 `networkGuard` 在 `USER_SCRIPT` world 内包裹 `fetch`/XHR/`sendBeacon`/`WebSocket`/`EventSource`/表单，只放行当前页面同源 + `@methods`，`finally` 还原；ADR-0021 明言不是防蓄意恶意代码的沙箱 | `engine.js:159-219,314-472`；`docs/adr/0021-script-network-boundary-and-method-whitelist.md:18-26` |
| 现有 `scripting.executeScript` 仅用于直达安装探针与页面横幅（`ISOLATED` 世界默认）；没有 `world: 'MAIN'`、`registerContentScripts` 的使用 | `packages/extension/src/background.js:162-186,209-275` |
| 后台是 MV3 service worker（Chrome）/ event page（Firefox）；`alarms` 每 0.4 分钟保活，`runtime.onMessage` 只处理选项页/横幅消息 | `background.js:82-133`；`manifest.*.json:18-19` |
| 调用记录只记元数据与结果字节数，不记返回值；`RESULT_LIMIT_BYTES` 1 MiB；`storage.local` 保存脚本/日志/设置 | `packages/extension/src/invocation-log.js:1-34`；`protocol.js:1-3`；`PRIVACY.md:19-28` |
| 隐私政策现有承诺：页面内容仅在临时页内处理、不落盘；扩展只连接回环；网站内容仅由批准脚本在其站点范围与方法范围内读取 | `PRIVACY.md:19-28,38,52-55`；`SECURITY.md:25-29` |
| 商店说明：权限用途写为「`<all_urls>`、标签页、存储等」，并明确功能变化要同步 README/用户指南/本页 | `docs/agents/store-listings.md:81,146-149,162` |
| 现有回归护栏：manifest 断言 `scripting`/`webNavigation`/`userScripts` 存在、CSP、`data_collection_permissions.required: ["none"]`；没有禁止新增权限的断言 | `packages/extension/test/manifest.test.js:13-42,59-71,79-90` |

推论（确定度高）：`webRequest` 需要的 `<all_urls>` 主机权限**已经在手**；`scripting` 与 `userScripts` 权限也已在手。新增 `webRequest` 不会改变主机权限提示；新增 `debugger` 会改变安装/更新提示（见 §5）。

## 3. 特征 × 手段矩阵

标记：✓ 可得；◐ 部分/有前提；✗ 不可得。「C」= Chrome，「F」= Firefox 136。

| 特征 | 非阻塞 `webRequest`（C/F） | MAIN world 包装（C/F） | Chrome `debugger`（CDP） | Firefox `filterResponseData` | Resource Timing |
|---|---|---|---|---|---|
| 请求方法、URL、资源类型、initiator、tab/frame/document | ✓ 全部网络请求（含资源加载、WS 握手）；SW 合成响应与 Chrome 内存缓存不可见（需复核）；SW 发起请求无 tab 归属（通常 `tabId=-1`，待实测） | ◐ 仅注入后该帧页面 JS 的 `fetch`/XHR/WS/ES/`sendBeacon`；方法、URL 可得 | ✓ 含 `type`、`frameId`、`initiator`、`fromServiceWorker`、`fromDiskCache`；worker 需另附加 target | 依赖同一 `webRequest` 事件 | ◐ 仅 URL 与 `initiatorType`；无方法 |
| 状态码/状态行 | ✓ `statusCode`/`statusLine` | ◐ `fetch` 的 `Response.status`/`statusText`、XHR `status` | ✓ `response.status`/`statusText` | 依赖 `webRequest` | ◐ `responseStatus` 仅同源或通过 CORS 检查的资源 |
| 时序 | ✓ 各事件 `timeStamp`（请求前→发头→收头→首字节→完成/错误），同 `requestId` 串联 | ◐ 包装处记开始/结束（粗粒度），无 DNS/连接/TLS/首字节 | ✓ `response.timing` 细分 + 事件时间戳 | 依赖 `webRequest` | ✓ 细分（DNS/connect/TLS/TTFB）；跨域默认归零，除非 `Timing-Allow-Origin` |
| 重定向链 | ✓ `onBeforeRedirect` 给 `redirectUrl` 与响应头，`requestId` 跨重定向保持 | ◐ 仅最终 `Response.url`/`redirected` 或 XHR `responseURL` | ✓ `requestWillBeSent.redirectResponse` | 依赖 `webRequest` | ◐ 仅 `redirectStart/End`（且常被跨域限制归零） |
| 请求头名称与值 | ✓ `requestHeaders`；Chrome 必须 `extraHeaders` 才给 `Cookie`/`Referer`/`Accept-Language`/`Accept-Encoding`/`Origin` 等，且文档列出 `Authorization` 目前**不提供**给 `onBeforeSendHeaders`；Firefox 文档提示「实际发送的头并非总是全部包含」（缓存类头永不出现） | ◐ 仅页面 JS 通过 `fetch init.headers`/XHR `setRequestHeader` 设置的头；`Cookie`/`Host` 等禁止头设置不了也看不到 | ✓ `requestWillBeSentExtraInfo.headers` 为线上原始请求头（含 Cookie；`request.postDataEntries` 见下） | 依赖 `webRequest` | ✗ |
| 响应头名称与值 | ✓ `responseHeaders`；Chrome `Set-Cookie` 必须 `extraHeaders`，其他缓存类头「不可见」；Firefox 文档示例显示 `Set-Cookie` 可读 | ◐ 同源请求全部；跨域仅 CORS 允许暴露的头（`Access-Control-Expose-Headers`），且 `Set-Cookie` 永远不可见 | ✓ `responseReceivedExtraInfo.headers`/`headersText` 为线上原始响应头（重复头以 `\n` 连接） | 依赖 `webRequest` | ◐ 仅 `contentType`/`contentEncoding` 等少量 |
| Cookie / `Set-Cookie` 名称与属性 | ✓ 从 `Cookie`/`Set-Cookie` 头解析名称、`Path`/`Domain`/`Expires`/`Max-Age`/`Secure`/`HttpOnly`/`SameSite`/`Partitioned` 等属性（Chrome 需 `extraHeaders`） | ✗ | ✓ `requestWillBeSentExtraInfo.associatedCookies`、`requestWillBeSentExtraInfo.headers`、`responseReceivedExtraInfo.headers`（含 `Set-Cookie`） | 依赖 `webRequest` | ✗ |
| 请求体形状 | ✓ `requestBody`（`extraInfoSpec` 含 `requestBody`）：`formData`（仅 POST 的 urlencoded/multipart）或 `raw`（PUT/POST 未解析字节；文件项只给路径/名称）；GET 无体 | ◐ `fetch init.body` / `Request` / XHR `send(body)`；字符串、URLSearchParams、FormData、Blob、ArrayBuffer 可读，流需另克隆（有副作用/异步） | ✓ `request.postData`/`postDataEntries`（`maxPostDataSize` 截断；`Network.getRequestPostData` 可补取） | 依赖 `webRequest` | ✗ |
| 响应体形状 | ✗（两浏览器均无） | ◐ `fetch`：`response.clone()` 后读；XHR：`responseText`/`response`。仅覆盖注入后的页面 JS 请求；大响应/流式（SSE）要限字节与时长；二进制只给类型/大小 | ✓ `Network.getResponseBody`（按请求缓冲；受 `maxTotalBufferSize`/`maxResourceBufferSize` 限制，被逐出则失败） | ✓ 流式拿全部 HTTP 响应体，**但必须 `write()` 原样写回**，否则页面空白/挂起 | ✗（仅 `encodedBodySize`/`decodedBodySize`/`transferSize`） |
| WebSocket | ◐ 仅握手（`type: "websocket"`），**不拦截消息与关闭**，不支持重定向观察后的修改 | ◐ 可包构造器拿 URL/子协议；可在实例上挂 `message` 监听看帧（不改页面收发） | ✓ `webSocketCreated`/`webSocketFrameSent`/`webSocketFrameReceived`/`webSocketClosed` | 仅握手（同 `webRequest`） | ✗ |
| EventSource | ◐ HTTP 请求本身可见（资源类型归类待实测），流内容不可见 | ◐ 可包构造器并挂 `message`/`error` 监听看事件（不消费页面流） | ✓ `eventSourceMessageReceived`（`eventName`/`eventId`/`data`） | ◐ 流式响应体可经过滤器看到（SSE 文本） | ✗ |
| 资源加载（img/script/css/iframe/表单/beacon） | ✓ | ✗（除非另行包装 `sendBeacon`；img/script/iframe/表单不经过 `fetch`/XHR） | ✓ | ✓（经 `filterResponseData`） | ✓（URL/类型/时序/大小，字段受限） |
| Service Worker 合成响应 / 内存缓存 | ✗；Chrome 文档明言内存缓存响应不可见，Chromium issue 记录 SW `respondWith` 不触发；Firefox 同类缺口需实测 | ◐ 页面 `fetch` 若由 SW 应答，包装能看到页面拿到的 Response（响应头/体），但看不到 SW 内部那次 `fetch` | ✓ `fromServiceWorker` 标记；SW 内部请求需通过 `Target.setAutoAttach` 附加 worker target（Chrome 125+ 扁平会话） | 依赖 `webRequest` 事件，SW 合成响应是否可见待实测 | ◐ 页面可见的 resource 条目（`workerStart` 可提示 SW） |
| 对页面可见/可检测 | 否 | **是**（与页面同全局；可被 `Function.prototype.toString`、属性描述符、行为差异、异常栈检测；可被覆盖/污染） | **是**（浏览器警告条；打开 DevTools 会断开；页面侧反调试检测需实测） | 基本不可见，但可能改变流式/缓存行为 | 否（读取页面自身时间线；页面可 `clearResourceTimings` 清缓冲） |

补充：Chrome `webRequest` 的资源类型枚举没有 `eventsource`，EventSource 请求落在哪一类（通常 `xmlhttprequest` 或 `other`）需原型实测；`ws://`/`wss://` 只观察握手；WebTransport over HTTP/3 只观察握手、建立后不可见；Chrome 列表还明确不暴露 `chrome-extension://` 其他扩展、部分浏览器核心请求等。

## 4. 各实现方式的权限、机制与限制

### 4.1 非阻塞 `webRequest`（两浏览器共同基线）

官方事实：

- Chrome：`"webRequest"` 权限 + 主机权限是必需；MV3 下除 `"webRequestBlocking"` 外 API 不变，普通扩展只能观察、不能阻塞/改头；`extraInfoSpec` 仍支持 `requestBody`（`onBeforeRequest`）与 `requestHeaders`/`responseHeaders`/`extraHeaders`、`securityInfo` 等。Chrome 从 72 起未声明 `extraHeaders` 时 `Cookie`、`Referer`、`Accept-Language`、`Accept-Encoding` 不提供，`Set-Cookie` 不提供；`extraHeaders` 有性能成本；`Authorization` 在文档列出的「目前不提供给 `onBeforeSendHeaders`」清单中。扩展只能拦截「对请求 URL 与发起方都有主机权限」的请求（`<all_urls>` 已满足）。内存缓存响应不可见。
- Firefox：`webRequest` 权限 + 主机权限；MV3 **继续支持 `webRequestBlocking`**（Mozilla 官方博客与 MDN 均明确），本方案不用 blocking；`onBeforeRequest` 支持 `"requestBody"`；`RequestFilter` 支持 `urls`/`types`/`tabId`/`windowId`/`incognito`（Chrome 同）。
- 事件序列（两浏览器同构）：`onBeforeRequest` → `onBeforeSendHeaders` → `onSendHeaders` → `onHeadersReceived` → `onResponseStarted` → `onCompleted`/`onErrorOccurred`，重定向插入 `onBeforeRedirect`；`requestId` 在浏览器会话内唯一且跨重定向/认证保持（Firefox 文档明言；Chrome 同样）。

能拿到：见 §3 第一列。重点是**不需要进入页面主世界**，页面无法感知；不改请求/响应。

限制与代价：

1. **响应体为零**；Chrome 永远没有（无 `filterResponseData`）；Firefox 需另走 §4.4。
2. **事件范围大于目标 tab**：监听器若按 `<all_urls>` 注册会收到全浏览器事件。可以用 `RequestFilter.tabId` 在注册时限定到会话标签页（两浏览器均支持 `tabId`），或用 `urls` 收窄到会话起始 origin；但会话中整页导航到别的 origin 时，`urls` 过滤会漏，`tabId` 不会。无论哪种，能力本身来自 `<all_urls>`，必须在会话开始才注册监听、结束即移除，并记录为临时内存数据。
3. **Cookie/Set-Cookie 值会进入扩展上下文**：Chrome 开 `extraHeaders` 后值可见；Firefox 头本来就带值。必须在同一回调内立刻解析「名称 + 属性（+ 安全枚举值）」并丢弃值，不能把原始头存入会话缓冲、更不能写日志。Chrome 文档明确 `extraHeaders` 可能影响性能，只在需要 Cookie/Referer/Origin 这类头时声明。
4. **头不可见集要如实标注**：Chrome 看不到 `Authorization`（文档列表）与缓存类头；Firefox 不保证列出所有实际发送的头。脱敏规则（#18）不能假定「没看到 Authorization 就等于没带」。
5. **SW / 缓存缺口**：Chrome 的 `webRequest` 不派发 SW `respondWith` 合成响应（Chromium issue 40540617 记录的历史行为；2026 年 issue 495471295 仍显示 worker 请求无 frame 归属；当前版本行为需原型复核），不派发内存缓存响应；SW 自己发起的请求没有 tab 归属（通常 `tabId` 为 `-1`，待实测），按 `tabId` 过滤的会话会漏。现代 PWA/Workbox 站点会因此少掉一批 API 响应，需在输出中标注「网络层未命中可能来自 SW/缓存」。
6. **MV3 后台挂起**：监听器要在后台脚本**顶层同步注册**才能被事件唤醒；会话是否记录由 `storage.session` 里的会话状态决定。「会话中才 `addListener`」的写法在 SW 被回收后会丢监听。Chrome SW 与 Firefox event page 都要按此实现并实测。
7. **会话缓冲**：Chrome `storage.session` 与 Firefox `storage.session` 都是内存存储、不落盘（Chrome 10 MB；Firefox 10 MB），浏览器/扩展停止或重载即清空，适合「限时会话 + 不落盘」；但高频 `set` 有开销，应做批量/上限/采样。

权限提示：Chrome 权限清单里 `webRequest` **没有**警告文案；Firefox 权限页把它列为可选权限且属「静默授予」清单。Chrome 不能把 `debugger` 设成可选（见 §4.3），`webRequest` 可以。

### 4.2 MAIN world 注入包装 `fetch`/XHR/WebSocket/EventSource（两浏览器共同的响应体子集路径）

机制（官方事实）：

- Chrome `scripting.registerContentScripts()` 支持 `world: "MAIN"`（Chrome 102+；`registerContentScripts` 自 96），`runAt` 可设 `document_start`，`allFrames` 可设，`persistAcrossSessions` 默认 true（会话脚本应设 false 并显式注销）；`scripting.executeScript()` 也支持 `world: "MAIN"`（Chrome 95+）与 `injectImmediately`。需要 `scripting` 权限 + 目标主机权限（都已在手）。
- Firefox：`scripting.registerContentScripts` 自 Firefox 101/102，`world: "MAIN"` 自 **Firefox 128**（BCD）；同样需 `scripting` + 主机权限（已在手）。另有 `userScripts.register({world:'MAIN'})`（MDN 文档列出 `USER_SCRIPT`/`MAIN`；但 Firefox 的 `userScripts` 是可选权限且 BCD 对 `userScripts.execute` 的版本标注与仓库现状有出入，见 §10），本方案**优先用 `scripting.registerContentScripts`**，不依赖 `userScripts`。
- Chrome 官方文档：**「内容脚本注入主世界时，页面 CSP 适用」**；MDN 对 `scripting.ExecutionWorld.MAIN` 的警告：主世界无隔离，页面可检测并干扰注入代码。主世界代码拿不到扩展 API，需经 `window.postMessage`/`CustomEvent` 与同扩展的 `ISOLATED` 世界内容脚本通信（Chrome 文档的推荐模式）——这意味着**消息对页面可见，页面也可伪造消息**。
- 主世界包装与 `USER_SCRIPT` world 无关：它拦不到草稿脚本在 `USER_SCRIPT` world 里调用的 `fetch`/XHR（两套全局），也拦不到 Worker/Service Worker 的全局。

能拿到：页面 JS 在注入之后发起的 `fetch`、XHR、可选的 `sendBeacon`/`WebSocket`/`EventSource` 调用：方法、URL、页面设置的请求头、请求体（字符串/`FormData`/`URLSearchParams`/`Blob`/`ArrayBuffer`；流要异步读克隆）、状态、同源/CORS 暴露的响应头、响应体（`clone()`/`responseText`）、调用起止时间；WS 帧与 EventSource 消息靠给实例挂监听（不改页面收发）。
限制：

1. **覆盖窄**：看不到注入前已发出的请求（已加载页面尤其明显）、页面在注入前缓存的原生引用（`const f = fetch`）、Worker/SW、资源加载与导航请求、`<img>`/`<script>`/`<iframe>`/表单。
2. **时序竞态**：`document_start` 注册通常早于页面脚本，但动态注册只对**注册之后的文档**生效；已打开的可见页只能覆盖后续调用（要完整覆盖需重载页面，重载本身是产品决定，属 #17）。对单个 tab 无法用内容脚本注册限定（注册按 URL 模式）；要严格按 tab 只能在 `webNavigation.onCommitted` 后 `executeScript({world:'MAIN', injectImmediately:true})`，同样有竞态、会漏最早请求。
3. **页面可见、可检测、可篡改**：包装函数的 `toString`/属性描述符/行为差异可被反爬、指纹与完整性检查发现；页面可以覆盖包装、伪造 `postMessage` 数据。这不是安全边界，采集结果必须标注「来自页面主世界，可能不完整或被污染」。
4. **不能破坏页面**：包装必须透明（保留 `this`、参数、返回、错误、`Request` 对象、`AbortSignal`、流式响应）；读取响应体要 `clone()` 且限字节/时长，遇到 `text/event-stream`、`ReadableStream`、大二进制要跳过或只记类型与首事件；任何包装异常必须吞掉。读克隆体会增加内存与延迟。
5. **CORS 限制响应头/体**：跨域 `fetch` 只有 CORS 暴露的头可见；`Set-Cookie`、`Cookie` 永远不可见；`response.type === 'opaque'` 时连状态与体都不可读。响应体对跨域请求只要 CORS 允许即可读（`cors` 模式）。
6. **CSP 与页面环境**：Chrome 文档说主世界内容脚本适用页面 CSP；`script-src 'none'`/Trusted Types/沙箱页面上，注入是否被拦截、哪些语言特性受限（`eval`/动态 `import`）需实测。页面冻结内建对象（`Object.freeze`）会让包装失败或抛错，必须降级为「仅 webRequest」。
7. **清理不可逆**：注销内容脚本只阻止后续文档注入；已经注入到现存文档里的包装会一直留到该文档销毁（重载/关页）。会话结束必须关闭/重载会话页，或接受残留包装直到页面卸载。

权限提示：无需新增 manifest 权限（`scripting` 与 `<all_urls>` 已有）；Chrome/Firefox 都不新增安装警告。商店审核会看代码：不是远程代码（脚本随包），但属于在页面主世界修改内建对象的用途，需在说明里写清只读、限会话。

### 4.3 Chrome `debugger`（CDP `Network`，仅 Chrome）

官方事实：

- `"debugger"` 权限；`chrome.debugger` 是 Chrome DevTools Protocol 的扩展传输，可附加到 tab/target 并 `sendCommand`；受限域列表**包含 `Network`**（含 `Fetch` 等）。`Network.enable` 可配 `maxTotalBufferSize`/`maxResourceBufferSize`/`maxPostDataSize`；`requestWillBeSent`（含 `request.postData`/`postDataEntries`、`redirectResponse`）、`requestWillBeSentExtraInfo`（原始请求头、`associatedCookies`）、`responseReceived`（`status`、`headers`、`fromServiceWorker`、`fromDiskCache`、`timing`）、`responseReceivedExtraInfo`（原始响应头、`headersText`）、`loadingFinished`、`loadingFailed`、`Network.getResponseBody`、`getRequestPostData`、`webSocketFrameSent/Received`、`eventSourceMessageReceived` 均可用。
- 附加后 Chrome 在**当前 profile 的每个浏览器窗口**显示警告条，用户只能点「取消」关闭，点取消即结束调试会话；`onDetach` 会在 tab 关闭或**用户对该 tab 打开 Chrome DevTools** 时触发（即会与用户自己的 DevTools 冲突）；企业策略 `runtime_blocked_hosts` 可阻止附加。
- 权限清单：`debugger` 警告为 **「Access the page debugger backend.」+「Read and change all your data on all websites.」**；Chrome `permissions` 文档明确 `debugger` **不能**放进 `optional_permissions`（必须安装期声明）。
- Firefox 未实现 Chrome 的 `debugger` API（MDN Chrome incompatibilities 明列）。

能拿到：§3 第四列——最完整：原始头（含 Cookie/Set-Cookie/Authorization 若发送）、请求体（截断到 `maxPostDataSize`）、响应体（缓冲内）、状态与细分 timing、重定向、WS 帧、EventSource 消息、`fromServiceWorker`/缓存标记；worker 请求可通过 `Target.setAutoAttach` + 扁平会话（Chrome 125+）附加。响应体受缓冲区大小限制，被逐出或未缓冲会失败；`Network.enable` 的 `enableDurableMessages` 会把响应体存到 renderer 之外，不应为此需求开启。
限制与代价：

1. 安装期权限 + 两条警告，不能按需申请；与「只在会话内使用」的基线有张力（权限常驻，但只在会话内 `attach`）。
2. 每个窗口的浏览器警告条 + 用户点取消/打开 DevTools 即断开；对用户操作有侵入感。
3. 页面可检测调试会话（反爬/反调试站点风险高；具体检测面需实测）；扩展 SW 挂起时 `onEvent` 唤醒与缓冲丢失需实测。
4. 仅 Chrome；Firefox 无对等物 → 跨浏览器输出会分叉；只有 Chrome 用户能拿到响应体全量。
5. 商店：`debugger` 是强权限，Chrome Web Store「Use of Permissions」要求最小权限、不得为未实现功能预先申请；远程代码政策把 Debugger API 列为可执行外部逻辑的受认可 API，但也意味着审阅更严。需更新隐私政策/商店说明。
6. 只在调试会话中只读使用 `Network`：不得用 `Fetch` 域拦截/改包、不得注入脚本（`Runtime.evaluate` 等），否则违背只读基线，也扩大攻击面。

结论：工程上能拿到最多，但**不适合作为首期默认路径**；只作为将来「Chrome-only 完整报文增强」的候选，需新 ADR 与用户研究。

### 4.4 Firefox `filterResponseData`（仅 Firefox，响应体全量流）

官方事实：

- `webRequest.filterResponseData(requestId)` 返回 `StreamFilter`，可查看/修改响应流；**必须**有 `webRequest` + `webRequestBlocking` 权限与主机权限；**Firefox 110 起 MV3 还必须 `webRequestFilterResponse`**；拦截 service worker 脚本加载还需 `webRequestFilterResponse.serviceWorkerScript`（Firefox 95+）。Firefox MV3 保留 `webRequestBlocking`（与 Chrome 不同）。
- 行为：给自定义事件处理器后，响应数据只经 `filter.write()` 写回；**只监听不写会把页面变空白**；`ondata` 期间请求被阻塞；结束时 `disconnect()` 让剩余响应正常处理或 `close()`。每个请求在 `onBeforeRequest` 建 filter 可避开 Firefox 对脚本请求的优化字节缓存。适合在 `onBeforeRequest`（或 `onHeadersReceived`）创建。
- Firefox 可选权限页：`webRequestBlocking`、`webRequestFilterResponse` 都在可选权限清单中，且与 `webRequest` 一起列在「静默授予」权限组；但 `permissions.request` 仍需用户手势（产品上可与「开启开发会话」点击合并）。

能拿到：全部经 `webRequest` 事件链可见的 HTTP(S) 响应体字节（含资源加载、JSON API、XHR/fetch——只要该响应穿越网络栈并被过滤器看到），配合 `webRequest` 的头/状态/重定向得到完整度接近 Chrome debugger 的响应体。限制：

1. **阻塞流**：每个字节都要经扩展写回，增加延迟与内存；流式/大文件/下载会受影响；必须实现严格的「暂停-写回-超时降级」防页面卡死；会话外绝不能装 blocking 监听。
2. 只对 `webRequest` 能看到的响应生效——SW 合成响应、缓存响应是否可见待实测；SW 内部 `fetch` 同样归属问题。
3. 仅 Firefox；需要额外 2–3 个权限（`webRequestBlocking`、`webRequestFilterResponse`，可能 `serviceWorkerScript`），商店/用户信任成本高于 `webRequest`。
4. 需要 Firefox 专属分支与测试；`disconnect()`/`close()` 收尾、异常路径都要覆盖。

结论：与 `debugger` 对称——**单浏览器、重权限、强副作用**，不进首期。

### 4.5 Resource Timing / `PerformanceObserver`（补充，不改环境之外的东西）

- `PerformanceResourceTiming` 给 URL、`initiatorType`、`startTime`/`duration`、各阶段时间戳、`transferSize`/`encodedBodySize`/`decodedBodySize`、`responseStatus`、`nextHopProtocol`、`deliveryType`、`workerStart` 等；默认只缓存 **250** 条资源条目；跨域条目的多数时间/大小字段默认归零（需 `Timing-Allow-Origin`），`responseStatus`/大小需 CORS 通过。
- 不含方法、请求/响应头、Cookie、请求/响应体；重定向只以 `redirectStart/End` 体现；不含 WS/ES 帧。页面可调用 `clearResourceTimings()`。
- 用法：在 MAIN world 包装脚本里同时注册 `PerformanceObserver({type:'resource', buffered:true})`，作为「img/script/css/iframe 等非 fetch/XHR 资源」的 URL + 类型 + 粗细时序补充，与 `webRequest` 对账。是否在 `ISOLATED` 内容脚本里也能读到页面时间线需实测；放 MAIN world 更稳妥。

### 4.6 已排除的替代方式

| 方式 | 为什么不用 |
|---|---|
| `declarativeNetRequest` | 只能声明规则阻断/改写，不能读取请求/响应值，无法做观测 |
| `chrome.devtools.network` / Firefox `devtools.network.onRequestFinished` | 只存在于打开 DevTools 的页面上下文，需用户保持 DevTools 面板打开；与「可见开发会话」不同，也不是可自动化会话 API |
| 隔离 world（`ISOLATED`/`USER_SCRIPT`）里包装 `fetch`/XHR | 看不到页面全局的 `fetch`/XHR（各世界独立全局）；只能看脚本自己的调用，且 `USER_SCRIPT` 现有 `networkGuard` 只在脚本运行期存在并会还原 |
| 系统代理 / MITM 证书 / 原生消息 | 超出扩展权限与本地隐私基线，改变系统网络、需要证书；否决 |
| `chrome.cookies` 权限 | 只读 cookie 名称/属性本可从 `Cookie`/`Set-Cookie` 头解析（Chrome `extraHeaders`、Firefox 头），新增权限无必要且扩大权限面 |
| `chrome.webRequest` 的 `webRequestBlocking`（Chrome） | 普通 MV3 扩展不可用，仅策略安装扩展可用 |
| 扩展页面/选项页直接读 CDP HTTP 端点（`--remote-debugging-port`） | 需要浏览器启动参数、不能假定，且绕过扩展权限模型；否决 |

## 5. 影响面评估

| 方案 | 页面行为/性能 | 反爬/检测 | 商店审核与隐私叙事 | 权限提示 | 现有测试/代码 |
|---|---|---|---|---|---|
| `webRequest` 只读 | 不改请求/响应；监听器每事件一次回调，成本与流量量级相关；Chrome `extraHeaders` 官方提示可能有性能负面影响（仅需要时加） | **不可见**（扩展进程侧；页面无痕迹） | 需在 `PRIVACY.md` 增加「开发会话内临时处理网络元数据、仅内存、不落盘」；商店说明权限用途补 `webRequest`；仍属最小权限需论证（为观察全站页面流量必须） | Chrome：`webRequest` 无警告文案；主机权限 `<all_urls>` 已有；可选放 `optional_permissions` 在开启会话时请求。Firefox：`webRequest` 无新主机权限，可选权限文档列为静默授予 | `manifest.test.js` 可加断言；新增 observer 模块用 mock 测；顶层注册 + `storage.session` 会话状态回归；`engine.js` 不动 |
| MAIN world 包装 | **可能改页面行为**（不透明包装、`clone()` 读体内存/延迟、异常）；注册到所有匹配 URL 的文档，成本随会话范围；会话结束前已注入文档仍有残留 | **易被检测/干扰/伪造**；反爬站点高风险；页面也可反过来污染采集 | 无需新权限；需说明「仅在会话内、只读、主世界、可检测、结果非可信」；仍是包内代码，不触远程代码政策；商店可能审视「改写页面内建对象」的用途 | 无新增提示 | 需要真实浏览器 E2E（两浏览器、严格 CSP、SPA、流式响应、WS/ES）；单测只覆盖包装纯逻辑；需处理注销与已注入文档残留 |
| Chrome `debugger` | `Network.enable` 仅观察；浏览器警告条占满每窗；打开 DevTools 断开；缓冲有内存成本；页面可检测 | **高**：浏览器级警告条；反调试站点可能识别 | **安装期两条新警告**；必须 `permissions` 不可 optional；Chrome Web Store 最小权限与强权限审查、隐私政策/商店说明较大改写；远程代码政策下 Debugger API 受关注 | 新增「Access the page debugger backend.」「Read and change all your data on all websites.」；已有 `<all_urls>` 警告重合 | 仅 Chrome E2E + CDP mock；Firefox 不适用；需处理 `onDetach`（用户取消/DevTools/关页）、会话恢复、SW 唤醒 |
| Firefox `filterResponseData` | **阻塞响应流**；须原样写回；大/流式响应风险；可能影响缓存优化；会话外不得安装 | 基本不可见，但缓存/时延差异可能被察觉（推断） | 需 `webRequestBlocking` + `webRequestFilterResponse`（MV3）；Firefox 可选权限但会显示权限用途；隐私叙事同样需更新 | Firefox 可选权限；若放安装期会有权限提示 | 仅 Firefox E2E；需流式/大响应/断流降级测试与 `disconnect/close` 收尾 |
| Resource Timing（补充） | 无侵入；一次性读页面时间线 | 不可见 | 无新权限 | 无 | 与 `webRequest` 对账测试；注意 250 条溢出与跨域归零 |

与现有测试的关系（确定度：高）：

- 单元测试全部在 Node 中用 mock API（`engine.test.js`/`e2e.test.js` 注入 fake `tabs`/`userScripts`/`webNavigation`），新增 observer 建议同样以依赖注入 + mock 编写，**不应改动 `engine.js` 的 `networkGuard`**。
- `manifest.test.js` 目前只断言若干权限存在与 CSP/数据收集声明，可追加 `webRequest` 断言（若采纳）；不会因新增权限自动失败。
- 真实浏览器行为（`webRequest`、`scripting.registerContentScripts({world:'MAIN'})`、`storage.session` 跨 SW 重启、Chrome `debugger`、Firefox `filterResponseData`）**不在现有自动化覆盖内**，必须原型 E2E；#16 的运行时时序数据可与本方案的网络时间线共享会话时钟与上限（但两票各自实现边界）。

## 6. 响应体形状采集：可行性与降级阶梯

| 层级 | 内容 | Chrome | Firefox | 新增 manifest 权限 | 覆盖/缺口 |
|---|---|---|---|---|---|
| **L0 仅元数据** | 方法、URL（脱敏后模板）、资源类型、状态、重定向、阶段时序、头名称 + 安全枚举值、Cookie/Set-Cookie 名称与属性、Content-Type | ✓ `webRequest` | ✓ `webRequest` | `webRequest`（Chrome 读 Cookie/Set-Cookie 需 `extraHeaders`） | 不看体；SW 合成/内存缓存缺口；`Authorization` 可能不可见（Chrome 文档） |
| **L1 + 请求体形状** | 对 `requestBody` 的 `formData` 字段名/值类型/长度，`raw` 解码后推断 JSON/文本 schema（键名、类型、长度、数组长度、深度、截断标记）；不保留值 | ✓ | ✓ | 同上 | POST/PUT 的 urlencoded/multipart/raw；文件只知路径名；流式/超大请求体可能缺失；GET 无体 |
| **L2 + 页面 fetch/XHR 响应体形状** | 仅会话内注入后的页面 JS `fetch`/XHR：状态、CORS 暴露的响应头、响应体形状（JSON schema / 文本长度 / 二进制类型与大小）、WS/ES 事件计数与首帧形状 | ✓ MAIN world 包装 | ✓ MAIN world 包装 | 无（现有 `scripting` + `<all_urls>`） | 未覆盖：SW/Worker 内部、注入前、资源加载、表单/导航、页面缓存的原生引用；跨域仅 CORS 暴露头；页面可见可篡改；流式/大响应按上限跳过 |
| **L2F Firefox 全量响应体** | 所有 `webRequest` 可见 HTTP 响应的字节流（限类型/大小） | ✗ | ✓ `filterResponseData` | `webRequestBlocking`、`webRequestFilterResponse`（+ 可选 `serviceWorkerScript`） | 阻塞流风险；SW 合成/缓存响应待实测；仅 Firefox |
| **L3 完整报文** | 原始头（含 Cookie/Set-Cookie/Authorization）、请求体、响应体、WS 帧、EventSource 消息、SW/Worker 请求、细分 timing | ✓ `debugger`（CDP Network） | ✗（无 `debugger`；`filterResponseData` 只补响应体，不含 WS 帧/ES 消息） | Chrome：`debugger`（不可 optional）；Firefox：见 L2F | Chrome 缓冲限制/警告条/DevTools 冲突；跨浏览器不对等；非首期 |

**推荐的降级规则**（供 #18 细化）：

- 统一以 **L0 为必有层**，任何会话都能给出「请求时间线 + 方法/URL 模板/状态/时序/重定向/头名/Cookie 名与属性」。
- **L1** 在 `requestBody` 存在时附加；拿不到就标 `requestBodyShape: null, reason`（如 `not-applicable`/`unavailable`），不阻塞其他字段。
- **L2** 只在会话开启了主世界观察且确实观察到该请求时附加；每条记录标注 `source: "main-world"` 与 `coverage: "partial"`，并保留 `webRequest` 侧的同一请求作为对账锚点（可按 方法+URL+时间窗 对齐；对齐不确定时分开展示，不要强行合并）。
- 响应体只做**形状**（JSON schema/首层键/类型/长度/数组长度/深度上限），默认不保留字符串原值；只对 `application/json`、`+json`、`text/*`（截断）尝试形状，`text/event-stream` 只记事件数/首事件字段，二进制只记字节数与 MIME；单响应硬上限（如 64–256 KiB 采样后截断，具体值由 #18 定）。
- 草稿脚本**自身请求**的响应体形状：基线不承诺（`USER_SCRIPT` world 不在 MAIN 包装范围；`webRequest` 无体）；若要，需单浏览器重路径（Chrome `debugger` / Firefox `filterResponseData`）或 #16 的脚本侧运行时插桩；在契约中明确标注 `bodyShapeAvailableFor: ["page-fetch-xhr"]`。

## 7. 可做 / 不可做清单

### 可做（在显式、限时、可见会话内）

1. 只读观察会话标签页的全部 HTTP(S) 请求元数据：方法、URL、资源类型、发起者、状态、重定向链、事件级时序（`webRequest`）。
2. 观察请求/响应头名称与值、`Cookie`/`Set-Cookie` 名称与属性、安全枚举头值；**在扩展内即时解析并丢弃敏感值**（Chrome 用 `extraHeaders` 仅取需要的头）。
3. 请求体形状（`webRequest` `requestBody`：formData/raw；`webRequest` 原生，不改页面）。
4. 会话内对页面 `fetch`/XHR（及可选 WS/ES）做主世界只读包装，拿响应体形状与 WS/ES 帧级计数/形状；用现有 `scripting` 权限动态注册，会话结束注销（并接受已注入文档的残留至卸载）。
5. 用 Resource Timing 补充非 fetch/XHR 资源的 URL/类型/粗细时序（同源或带 `Timing-Allow-Origin`）。
6. 全程在扩展内做脱敏与形状推断：原始报文只存在扩展进程内存/`storage.session`（内存、不落盘），不写 `storage.local`、不写调用记录、不写控制台日志；只把脱敏投影交给宿主/Agent；完整内容只在扩展本地 UI 可见。
7. 会话生命周期控制：显式开启 → 注册所需监听/脚本 → 计时器到期或用户结束 → 移除监听、注销动态脚本、清空内存缓冲；后台挂起后按 `storage.session` 状态重建；可见提示（扩展自有横幅/badge；若用 `debugger` 则有浏览器警告条）。
8. 观测不改变脚本运行时边界：脚本仍受 `networkGuard`、同源、`@methods`、临时页与批准模型约束；观测数据不回传给脚本运行时。

### 不可做 / 不能承诺

1. **不能承诺跨浏览器「完整抓包」**：Chrome 的 `webRequest` 看不到 SW 合成响应与内存缓存；两浏览器都看不到 SW 内部请求的 tab 归属；Firefox 没有 `debugger`；Chrome 没有 `filterResponseData`。
2. **不能用 `webRequest` 拿响应体**（Chrome 永远不行；Firefox 需 `filterResponseData` 且阻塞流）。
3. **不能保证响应体形状覆盖率**：MAIN world 包装漏 Worker/SW、注入前请求、非 fetch/XHR 资源、页面缓存引用；跨域响应头受 CORS 限制；流式/大响应需放弃或截断。
4. **不能把主世界观测当作可信数据或安全证据**：页面可检测、可伪造、可干扰；输出必须注明来源与覆盖缺口（ADR-0004）。
5. **不能用观测绕过或放宽脚本运行时权限**：不向 `USER_SCRIPT` 注入观察器、不把观测到的 Cookie/头/体交给脚本或宿主原始值、不借此允许跨域/新方法/新 `@connect`；不得用 Chrome `Fetch` 域拦截/改包或 `Runtime.evaluate` 注入页面。
6. **不能静默常驻**：不在会话外保持监听、不把原始报文/完整页面数据落盘或写日志、不在扩展重载后恢复采集；`storage.session` 仅内存缓冲且会话结束即清。
7. **不能把 Chrome `debugger` 当会话级轻量权限**：它必须安装期声明、不可 optional、产生两条持久警告、每窗警告条、与 DevTools 冲突；Firefox 无此 API。不能承诺两浏览器在「响应体/WS 帧/ES 消息」上同等完整。
8. **不能承诺在严格 CSP/沙箱页注入成功**：主世界内容脚本适用页面 CSP（Chrome 文档），注入是否被拒、哪些特性受限需实测；失败时降级为仅 `webRequest`。
9. 不做 `declarativeNetRequest` 观察、不依赖打开 DevTools、不改系统代理/装证书。

## 8. 推荐路径

### 8.1 首期（P0）：`webRequest` 只读 L0 + L1

- 在 manifest 增加 `webRequest`（两浏览器同路径）。**权限声明方式**建议在 #17 定：优先评估 `optional_permissions` 里加 `webRequest`，在用户点击「开启开发会话」的用户手势里 `permissions.request`（Chrome 该权限无警告文案；Firefox 文档列为可选静默授予），避免把网络观察能力带进安装期；若实测两浏览器可选权限请求/提示/恢复体验不佳（如提示不清、后台挂起后权限状态核对复杂），再退回安装期 `permissions`（Chrome 不新增警告，Firefox 不新增主机范围）。
- 会话状态放 `storage.session`（内存、不落盘；Chrome/Firefox 均 10 MB），记录 `{sessionId, tabId, windowId, startedAt, expiresAt, scopes}`；后台顶层 `webRequest` 监听器只在会话有效时记录，按 `RequestFilter.tabId` 限定会话标签页（新开临时页在 `tabs.create` 拿到 tabId 后注册；若用 `tabId` 过滤需先知道 tabId，存在极短的首请求竞态，可在创建前临时按目标 origin 过滤并去重）。
- 用 `onBeforeRequest`（`extraInfoSpec: ['requestBody']`，Chrome 需要 Cookie/Referer/Origin 时加 `'extraHeaders'`）、`onBeforeSendHeaders`/`onSendHeaders`（`requestHeaders` + Chrome `extraHeaders`）、`onHeadersReceived`/`onResponseStarted`（`responseHeaders` + Chrome `extraHeaders`）、`onCompleted`/`onErrorOccurred`、`onBeforeRedirect` 组装时间线；`requestId` 关联重定向。
- 在回调内**立即**做：头名称规范化、Cookie/Set-Cookie 解析为名称+属性、请求体形状推断、URL 脱敏（query/path 模板由 #18 定义）；原始值不进入会话缓冲。会话缓冲只存「已脱敏记录 + 形状」，体积可控；上限/采样/去重由 #18 定。
- 输出每条记录的 `coverage` 标记：`webRequest` 可见、SW/缓存可能遗漏、`authorizationHeader: visible|possibly-hidden`（Chrome 标 hidden 可能）。

### 8.2 首期可选（P1）：会话内 MAIN world 包装 L2（两浏览器同一代码）

- 复用已在手的 `scripting` 权限；会话开始时 `scripting.registerContentScripts([{id: 'ags-dev-net-<session>', matches: [<会话页 origin/路径范围>], js: ['dev-net-main.js'], world: 'MAIN', runAt: 'document_start', allFrames: true, persistAcrossSessions: false}, {id: 'ags-dev-net-relay-<session>', matches: [...], js: ['dev-net-relay.js'], runAt: 'document_start', allFrames: true, persistAcrossSessions: false}])`，结束/超时/启动对账时 `unregisterContentScripts`。
- `dev-net-main.js`：先保存原生引用并标记包装函数 `toString`（尽量降低明显检测，但不承诺隐身）；包装 `fetch`、`XMLHttpRequest.prototype.open/send`、可选 `WebSocket`/`EventSource` 构造器（挂实例监听不改页面收发）、`navigator.sendBeacon`；读响应体用 `clone()` + 字节/时长上限 + `AbortSignal.timeout` 类超时，异常全部吞掉；用不可猜测的 `postMessage` 通道名 + `event.source === window` 校验向 `relay` 发送已裁剪的形状数据（明确：页面可见/可伪造，仅作尽力而为）。启动即注册 `PerformanceObserver({type:'resource', buffered:true})` 作为资源加载补充。
- 只在会话页/会话文档生效的折中：由于动态内容脚本不能按 tab 限定，可把 `matches` 收窄到会话起始页的 origin（或精确 URL 前缀）；若 #17 决定只对「当前可见标签页」采集，则改为在会话开启时对已加载页面 `executeScript({world:'MAIN', injectImmediately:true})`（覆盖不到注入前请求，需在 UI 说明「已加载页面只观察后续调用」），并在下次整页导航时再按需注入；两条路都需原型验证。
- 该层不默认开启或至少在 UI 标明「会修改页面内建对象、页面可检测」；对反爬/强 CSP 站点自动降级（注入失败/包装抛错 → 仅 L0/L1）。

### 8.3 不做（留待以后有新证据再评估，需要新 ADR）

- Chrome `debugger`：仅当真实证据表明「必须拿到响应体全量/WS 帧/SW 请求，且 Chrome 用户愿意接受安装期 `debugger` 警告与每窗警告条」时再考虑；必须先新 ADR 说明安装期权限与只读约束。可作为未来 Chrome-only 增强，不做首期。
- Firefox `filterResponseData`：仅当 Firefox 侧响应体全量成为硬需求且能接受 `webRequestBlocking`+`webRequestFilterResponse` 与阻塞流风险时再考虑。
- 草稿脚本自身请求的响应体形状（#16 域）：本票不设计，跨票明确「基线不提供」。

### 8.4 需要同步的面（若立项实施）

- 新 ADR：开发会话内网络观察的边界（显式/限时/可见、只读、不落盘、不改运行时权限、非安全保证、主世界结果的局限性、权限声明方式）。与 ADR-0003（临时页）、ADR-0004（不可强制效果不声明）、ADR-0006（批准事件）、ADR-0021（网络边界）的关系写清；不修改它们。
- 文档：`PRIVACY.md`/`PRIVACY.zh-CN.md` 增加开发会话临时网络数据处理条目（内存、不落盘、不外传、会话结束清除）；`docs/user-guide.md`、`docs/agents/store-listings.md` 权限说明；`SECURITY.md` 边界说明（观测非安全证据）。
- 测试：新增 observer 单元测试（mock `webRequest`/`scripting`/`storage.session`）；`manifest.test.js` 权限断言；两浏览器真机 E2E（见 §9）；脱敏测试矩阵归 #18。

## 9. 待原型实测项

### P0（决定首期范围与契约）

1. **`webRequest` 覆盖实测（Chrome + Firefox 136）**：对 fetch、XHR、`sendBeacon`、`<img>`/`<script>`/`<iframe>`、表单提交、WebSocket 握手、EventSource、重定向、错误（CORS/网络失败）分别验证事件序列、`requestId` 关联、`type` 归类（尤其 EventSource）、`statusCode`/`statusLine`、`timeStamp` 粒度与跨事件时钟一致性。
2. **头可见性实测**：Chrome 加/不加 `extraHeaders` 时 `Cookie`、`Set-Cookie`、`Referer`、`Origin`、`Authorization`、自定义 `X-*` 头的实际可见性（文档说 `Authorization` 不提供，需确认 `onSendHeaders`/`onCompleted` 是否也缺）；Firefox 对应头与多值 `Set-Cookie` 条目形态；两浏览器对 HTTP/2 重复头、大小写、二进制值的表示。
3. **`requestBody` 实测**：fetch JSON 字符串、`URLSearchParams`、`FormData`（含文件）、`Blob`/`ArrayBuffer`、`Request` 对象、流式 body、XHR `send` 字符串/FormData/Blob；Chrome/Firefox 的 `formData` vs `raw` 分界、`error` 字段、文件条目内容（确认不含文件字节）、大 body 是否缺失。
4. **SW/缓存缺口实测**：Workbox/缓存优先 PWA 页面中，`webRequest` 能看到哪些请求、SW 合成响应是否完全不触发、SW 内部 `fetch` 的 `tabId`/可过滤性；Chrome 前进/后退缓存、磁盘缓存 `fromCache` 行为；Firefox 对应情况。
5. **MV3 后台挂起**：Chrome SW 在会话静默 30s 左右被回收后，顶层 `webRequest` 监听器能否被事件唤醒、`storage.session` 会话状态是否完好、时间线是否丢事件；Firefox event page 同样；会话超时 alarm 在后台挂起后的触发精度。
6. **MAIN world 包装实测**：Chrome 102+/Firefox 128+（以当前版本）`scripting.registerContentScripts({world:'MAIN', runAt:'document_start', allFrames:true, persistAcrossSessions:false})` 是否先于页面脚本执行；严格 CSP（`script-src 'none'`、Trusted Types、sandbox iframe）下能否注入/运行、失败表现；`fetch`/XHR 包装对常见库（axios、原生 `Request`/`AbortSignal`/流式响应）的透明性；页面 `Function.prototype.toString` 检测表现（包装前后对比）；`clone()` 读 JSON/大响应/SSE 的内存与延迟；页面用缓存原生引用时漏抓比例；会话结束注销后已注入文档的残留行为与重载清除；`window.postMessage`  relays 是否被页面观察到/伪造。
7. **登录态与跨域**：会话页跨域 `fetch` 的响应头可见范围（CORS 暴露）、`opaque` 响应处理；重定向到登录页后 `tabId` 过滤是否仍工作、`@match`/URL 复核（观测不等于授权，需在会话层定义范围，属 #17）。
8. **脱敏与形状推断的边界用例**（与 #18 联测）：1 MB JSON 的形状推断耗时与内存；深度嵌套/循环引用（`JSON.parse` 后无循环但形状推断需限深）；二进制/压缩/多部分响应；含 PII 的键名（键名本身敏感时的策略）；确保原始值不出扩展、不落日志。

### P1（只影响可选增强或后续决策）

9. **Chrome `debugger`**：`attach`/`detach` 生命周期（用户点警告条取消、打开 DevTools、关 tab、跨导航、chrome:// 与商店页失败）；`Network.enable` 后 `getResponseBody` 对 XHR/fetch/文档/大响应/被逐出的失败率与 `maxTotalBufferSize` 调参；`responseReceivedExtraInfo` 的 `Set-Cookie` 与 `requestWillBeSentExtraInfo` 原始头；WS 帧/EventSource 消息；SW/worker 的 `Target.setAutoAttach` 附加与 `sessionId` 路由；扩展 SW 挂起时 `onEvent` 唤醒；页面侧反调试可检测性。
10. **Firefox `filterResponseData`**：MV3 下 `webRequestBlocking` + `webRequestFilterResponse` 的权限申请/提示；流式与分块响应的透传延迟、超时降级、页面卡死风险；`disconnect`/`close` 收尾；缓存脚本优化字节缓存与 `onBeforeRequest` 建 filter 的效果；SW 合成响应是否可过滤。
11. **Resource Timing 补充**：MAIN world 内 `PerformanceObserver` 对 img/script/css/iframe 的覆盖与 250 条溢出；跨域归零对脱敏输出字段的影响；`responseStatus` 在两浏览器的可用性。
12. **权限与提示 UX**：`optional_permissions` 加 `webRequest` 时 Chrome/Firefox 的实际提示文案与授权持久性、用户拒绝后的降级、会话结束是否撤销（`permissions.remove`）；Chrome 安装期加 `webRequest` 是否完全不改变现有安装/更新提示（对照现有 `<all_urls>` 提示）。

## 10. 未核实项与确定度

- **高（官方文档/规范/仓库代码直接证实）**：仓库权限与引擎现状；`webRequest` MV3 非阻塞、`requestBody`、`extraHeaders` 对 Cookie/Set-Cookie/Referer 的门控、内存缓存不可见、WS 仅握手、WebTransport 握手后不可见；Chrome `Authorization` 不在 `onBeforeSendHeaders` 提供清单；Firefox MV3 仍支持 `webRequestBlocking`；`filterResponseData` 的权限与「必须写回」语义；`debugger` 的权限/警告条/不可 optional/受限域含 `Network`；Chrome 无 `debugger` 的 Firefox 版本；`scripting.registerContentScripts` `world: MAIN` 的版本（Chrome 102 / Firefox 128）；主世界内容脚本适用页面 CSP（Chrome 文档）；`storage.session` 内存不落盘与配额；权限警告清单文案；`data_collection_permissions` 定义。
- **中（文档提及但细节需实测）**：Firefox 实际可见的请求头集合（是否总含 `Cookie`/`Authorization`）；Chrome `Authorization` 在 `onSendHeaders` 是否同样缺失；两浏览器 EventSource 的 webRequest 资源类型；`requestBody` 对 `Blob`/`ReadableStream`/`Request` 体的覆盖；`webRequest` 事件在 SW 唤醒后的完整性与时序；`storage.session` 高频写入性能；主世界注入在严格 CSP/Trusted Types 下是「注入被拒」还是「注入成功但部分特性受限」；已注入主世界脚本在注销后的实际残留时长。
- **推断（无官方明示，需原型）**：MAIN world 包装很可能被主流反爬/完整性脚本通过 `Function.prototype.toString`、属性描述符、请求时序差异检测到；Chrome `debugger` 附加/`Network.enable` 可被高级反调试页面察觉；`filterResponseData` 的流水线可能让站点观察到缓存/时延差异；`performance` 时间线在主世界读取页面条目与在隔离世界读取的差异。
- **未做实际浏览器原型**：本笔记只做代码与文档级调研，§9 全部留给后续原型票。
- **旁注（不在本票结论内）**：MDN browser-compat-data 当前把 `userScripts.execute` 的 Firefox 支持标注为 153，而仓库 `manifest.firefox.json` 最低版本为 136 且 `engine.js` 直接调用 `userScripts.execute`；另 `userScripts` 的 `world: MAIN` 在 Firefox 136 的可用性也未在 BCD 单独列出。本方案不依赖 `userScripts` 做主世界观察（用 `scripting.registerContentScripts`），但该版本标注差异值得在 #16 或实现前单独核对。

## 11. 一手出处与仓库锚点

### 平台文档（Chrome / Chromium）

- [Chrome Extensions: `chrome.webRequest`](https://developer.chrome.com/docs/extensions/reference/api/webRequest)（MV3 仅 `webRequestBlocking` 受限、`requestBody`、`extraHeaders`、Cookie/Set-Cookie、Authorization 不提供、WebSocket/WebTransport、内存缓存不可见、事件与 `RequestFilter`）
- [Chrome Extensions: `chrome.debugger`](https://developer.chrome.com/docs/extensions/reference/api/debugger)（CDP 传输、警告条与取消、受限域含 Network、Chrome 125+ 扁平会话/附加相关 target）
- [Chrome Extensions: `chrome.scripting`](https://developer.chrome.com/docs/extensions/reference/api/scripting)（`world: MAIN`、`registerContentScripts`、`injectImmediately`、`persistAcrossSessions`）
- [Chrome Extensions: Content scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts)（隔离世界、通信、主世界内容脚本适用页面 CSP）
- [Chrome Extensions: `chrome.userScripts`](https://developer.chrome.com/docs/extensions/reference/api/userScripts)（`MAIN`/`USER_SCRIPT` 世界、用户开关）
- [Chrome Extensions: `chrome.storage`](https://developer.chrome.com/docs/extensions/reference/api/storage)（`storage.session` 内存、不落盘、10 MB）
- [Chrome Extensions: Permissions list](https://developer.chrome.com/docs/extensions/reference/permissions-list)（`debugger` 警告文案、`webRequest` 无警告、`userScripts` 说明）
- [Chrome Extensions: `chrome.permissions`](https://developer.chrome.com/docs/extensions/reference/api/permissions)（`debugger` 不可作为可选权限）
- [Chrome Web Store Program Policies: Use of Permissions](https://developer.chrome.com/docs/webstore/program-policies/permissions)
- [Chrome DevTools Protocol: Network domain](https://chromedevtools.github.io/devtools-protocol/tot/Network/)（`Network.enable` 缓冲参数、`getResponseBody`、`requestWillBeSentExtraInfo`、`responseReceivedExtraInfo`、`webSocketFrame*`、`eventSourceMessageReceived`、`fromServiceWorker`）
- [Chromium issue 40540617（旧 766433）：webRequest 与 Service Worker 响应](https://issues.chromium.org/issues/40540617)
- [Chromium issue 495471295：webview/Service Worker 请求在 webRequest 中无 frame 归属（2026）](https://issues.chromium.org/issues/495471295)
- [Chromium issue 1137396：MV3 下 DOM 注入内联脚本受页面 CSP 限制、官方改为 scripting API](https://crbug.com/1137396)

### 平台文档（Firefox / MDN）

- [MDN: `webRequest`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/webRequest)（事件序列、阻塞语义、filterResponseData、`requestId` 跨重定向）
- [MDN: `webRequest.onBeforeRequest`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/webRequest/onBeforeRequest)（`requestBody`、`formData`/`raw`、`extraInfoSpec`）
- [MDN: `webRequest.onBeforeSendHeaders`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/webRequest/onBeforeSendHeaders)（头可见性限制说明）
- [MDN: `webRequest.onHeadersReceived`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/webRequest/onHeadersReceived)（`responseHeaders`、`blocking`、`Set-Cookie` 示例）
- [MDN: `webRequest.filterResponseData`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/webRequest/filterResponseData)（权限 `webRequestBlocking`、MV3 `webRequestFilterResponse`、`serviceWorkerScript`）
- [MDN: `webRequest.StreamFilter`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/webRequest/StreamFilter)（必须写回、`disconnect`/`close`）
- [MDN: `webRequest.RequestFilter`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/webRequest/RequestFilter)（`urls`/`types`/`tabId`/`windowId`）
- [MDN: `webRequest.onAuthRequired`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/webRequest/onAuthRequired)（「Firefox continues to support webRequestBlocking in Manifest V3」）
- [Mozilla Add-ons Blog: Manifest V3 & Manifest V2 (March 2024 update)](https://blog.mozilla.org/addons/2024/03/13/manifest-v3-manifest-v2-march-2024-update/)（Firefox 继续支持 blocking webRequest）
- [MDN: Chrome incompatibilities](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Chrome_incompatibilities)（Firefox 未实现 Chrome `debugger` API；webRequest 差异）
- [MDN: `scripting.ExecutionWorld`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/scripting/ExecutionWorld) / [MDN BCD `scripting.json`](https://raw.githubusercontent.com/mdn/browser-compat-data/main/webextensions/api/scripting.json)（`world: MAIN` Chrome 102 / Firefox 128）
- [MDN: `userScripts`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/userScripts) / [MDN BCD `userScripts.json`](https://raw.githubusercontent.com/mdn/browser-compat-data/main/webextensions/api/userScripts.json)
- [MDN: `manifest.json/permissions`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/permissions) / [optional_permissions](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/optional_permissions)（Firefox 可选权限与静默授予清单；`userScripts` optional-only）
- [MDN: `storage.session`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/storage/session)（内存、不落盘、10 MB、浏览器/扩展停止清空）
- [MDN: `browser_specific_settings`](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/browser_specific_settings)（`data_collection_permissions` 定义）
- [MDN: `PerformanceResourceTiming`](https://developer.mozilla.org/en-US/docs/Web/API/PerformanceResourceTiming)（字段、250 条默认缓冲、跨域归零规则）
- [Bugzilla 1432311 / 1267119：Service Worker 发起的 fetch 在 DevTools 网络面板的可见性](https://bugzilla.mozilla.org/show_bug.cgi?id=1432311)（旁证 SW 请求归属的长期困难，非 `webRequest` 直接结论）

### 仓库锚点

- `packages/extension/src/manifest.chrome.json:13-17`、`manifest.firefox.json:13-18,36-41`
- `packages/extension/src/engine.js:65-147`、`:159-219`、`:314-472`
- `packages/extension/src/background.js:82-133`、`:162-186`、`:209-275`
- `packages/extension/src/invocation-log.js:1-34`、`packages/extension/src/protocol.js:1-3`
- `packages/extension/test/manifest.test.js:13-42,59-71,79-90`
- `docs/adr/0003-ephemeral-page-execution.md`、`0006-approval-is-an-event-not-a-state.md`、`0021-script-network-boundary-and-method-whitelist.md`
- `PRIVACY.md:19-28,38,52-55`、`SECURITY.md:25-29`、`docs/user-guide.md:198-199`、`docs/agents/store-listings.md:81,146-149,162`
