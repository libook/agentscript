# 开发会话网络观测边界与采集层级

议题 #17 定下开发会话（Dev Session）是独立于 `invoke` 的显式只读观测模式：用户手动操作目标页，扩展在内存中采集页面结构与网络特征、脱敏后供 Agent 拉取/等待/在冻结快照上按分类清单选读。议题 #24 定下首期采集层级 L0+L1+L2、`webRequest` 放可选权限、会话缓冲用 `storage.session`、冻结快照按类别/条目选读，并要求用新 ADR 记录边界与排除项。本记录定下开发会话网络观测的边界（只读、不改变运行时权限、不落盘、非安全保证）、各层级的采集范围与降级、可选权限的申请与失败处理，以及排除 Chrome `debugger` 与 Firefox `filterResponseData`/`webRequestBlocking` 的理由。

## 决定

### 边界与适用范围

- **仅在显式、限时、可见的开发会话内生效**：由用户在扩展 UI（工具栏弹窗/选项页）主动开启，默认 15 分钟、可延长，同一时间只允许一个会话；绑定单个标签页与初始同源（scheme + host + port），其他标签页（即使同源新开）一律不记录；顶层导航到其他源、关页、到期、浏览器重启、扩展重载/更新、用户停止或清空即结束。Agent / CLI 不能开启会话（只能拉取、等待、在冻结快照上选读），未开启时返回 `DEV_SESSION_REQUIRED`。
- **独立旁路、只读**：不拦截、不阻塞、不修改任何请求或响应，不向脚本执行世界（`USER_SCRIPT`）注入任何东西，不放宽同源网络边界、`@methods`、临时页、批准模型；观测到的数据不能用来突破这些边界。观测能力不授予脚本额外网络能力。
- **数据只留在扩展内存**：原始页面与报文只存在于当前会话的 `storage.session` / Service Worker 内存；脱敏与形状推断在扩展内完成，只有脱敏 JSON 经宿主中转给 Agent；不写 `storage.local`、调用记录、daemon 日志或磁盘，不保留历史。会话停止/结束即清空；冻结交付的快照在读完、TTL 到期或被停止/清空时清除。原始报文不得写进日志或 stdout。
- **非安全保证**：`webRequest` 看不到页面 JS 层的伪造或重写；主世界包装对页面可见、可检测、可篡改；Service Worker / 内存缓存 / 注入前请求存在结构性缺口。输出必须带覆盖范围与缺口标志（清单条目带 `shapeSource`/缺口标记），不得表述为完整抓包，也不得作为安全审计证据（沿用 ADR-0004 的立场）。

### 采集层级：首期做 L0 + L1 + L2

- **L0（非阻塞 `webRequest` 只读元数据）**：方法、URL、资源类型、tab/frame/document、状态码/状态行、逐阶段时序、同一 `requestId` 的完整事件序列与重定向链、请求/响应头名称与安全值（`Cookie`/`Set-Cookie` 只保留名称与属性，值在回调内脱敏后立即丢弃）、`initiator`。覆盖页面导航、资源加载、页面与 Worker 的 fetch/XHR、`sendBeacon`、WebSocket 握手、EventSource 的 HTTP 请求、表单与重定向。
- **L1（`webRequest` 请求体形状）**：`requestBody` 的 `raw` 字节（POST/PUT 未解析的 JSON/文本/二进制）或 `formData`（urlencoded/multipart POST 的字段与值），只作为形状/字段推断输入，不保留原始请求体，不写入会话缓冲的详情之外内容。GET/HEAD 无体。
- **L2（会话页主世界包装，首期纳入、默认开启、用户可关闭）**：在已授权会话页用现有 `scripting` 权限与 host 权限（不新增 manifest 权限）在 `document_start` 向 `MAIN` world 注入只读包装，观察页面 `fetch`/XHR 的状态、可见响应头与响应体形状，以及 WebSocket/EventSource 的连接元数据与消息事件（只挂监听，不改页面收发）。响应体先 `clone()` 再限字节/时长读取，只产出形状与脱敏摘要，原文不进入扩展缓冲。开启会话时明示「会包装页面 fetch/XHR，页面可能检测到」，用户可手动关闭。
- **自动降级与缺口标注**：L2 注入失败或被页面检测/冻结内建对象导致包装不可用、页面 CSP 限制自身跨源 `connect-src`、请求来自 Worker / Service Worker（含 `respondWith` 合成响应）、非 fetch/XHR 的资源/表单/导航/`sendBeacon`、注入前已发出的请求、跨域不透明响应、流式响应等场景，自动降级到 L0/L1，并在清单中明确标注哪些条目缺少出参结构/缺哪些覆盖；不伪造、不承诺完整抓包或防检测。
- **首期不引入** Chrome `debugger`（CDP）、Firefox `filterResponseData`/`webRequestBlocking`/`webRequestFilterResponse`；未来有证据再评估且须另写 ADR。

### 权限与授权

- **`webRequest` 放 `optional_permissions`**：只在用户的显式点击手势里（工具栏弹窗或选项页的授权/开始入口）调用 `chrome.permissions.request({permissions:["webRequest"]})`；从 Service Worker 或非手势上下文调用会被浏览器以 `This function must be called during a user gesture` 拒绝。Agent / CLI 不能触发弹窗或伪造授权。
- **拒绝时仍可开启仅 DOM 观测的会话**：不阻止会话开始，界面与清单明确标注「网络观测未授权」并只产出页面结构条目。
- **后台顶层注册与容错**：`webRequest` 监听器必须在后台脚本顶层同步注册（MV3 后台被事件唤醒时才会派发事件）。未授权时 `chrome.webRequest` 为 undefined，`addListener` 会抛错并中断后台脚本首跑，导致后续事件无法唤醒后台——注册必须 try/catch 容错、记录失败原因且不影响其余初始化；授权后同一浏览器会话内注册的监听不会开始派发（见「进展」），需要扩展重载/重启后生效，界面与设计须据此处理（明示重启生效、或引导重新加载扩展、或在下一次开启会话时自然生效）。
- **过滤在回调内完成**：监听器按全量 URL 顶层注册，回调内按会话绑定的 `tabId` 与初始同源过滤，未命中事件直接丢弃（不写缓冲）；不依赖注册时的 `tabId`/`urls` 过滤（Chrome 对 Service Worker 请求 `tabId` 为 `-1`，且顶层全量注册可避免 SW 重启丢监听与会话跨源导航后漏事件）。
- **头处理**：Chrome 注册 `onBeforeSendHeaders`/`onHeadersReceived`/`onSendHeaders`/`onBeforeRedirect` 时带 `extraHeaders` 以取得 `Cookie`/`Set-Cookie`/`Origin`/`Referer` 等；敏感头只在同一回调内解析为名称/属性/安全枚举/占位标签并立即脱敏，原始值不进入会话缓冲、不写日志。不能因某头未见而反推「未携带」（各浏览器与版本可见集合不同，见「进展」）。
- **会话缓冲**：只用 `storage.session`（浏览器配额约 10 MB，不落盘、浏览器/扩展重载即清空）；不设人为的条数/字节小上限；写入需批量/合并以降低开销；配额写满或写入失败必须显式表现为错误/降级状态（保留既有可读清单并标注缺失，不静默丢数据）并提示用户；停止/结束即清空；SW 被挂起后由 `storage.session` 中的会话状态恢复，过期检查在事件处理与读取入口进行并结束会话。

### 排除项理由

- **Chrome `debugger`（CDP）**：不能作为可选权限（安装期即固定新增警告），附加期间每个浏览器窗口显示调试警告条且用户打开 DevTools 会断开；权限足以读取与修改所有请求与页面，与「最小权限 + 显式可见会话」不符。留待有明确需求与证据时单独评估。
- **Firefox `filterResponseData` / `webRequestBlocking` / `webRequestFilterResponse`**：MV3 下需额外权限，是阻塞流且必须原样写回才有页面输出，有性能/流式风险，且是单浏览器分叉；首期不做。
- **`webRequestBlocking`（两浏览器）**：只读观察不需要阻塞或改头；启用它会改变运行时边界。

## 考虑过的方案

- **把 `webRequest` 直接放安装期 `permissions`**：否决（按 #24 决议优先可选权限降低授权侵入；实测 Chrome 159 加不加 `webRequest` 安装警告文案相同，仅现有 `<all_urls>` 的「读取和更改您在所有网站上的所有数据」）。若稳定版/另一浏览器实测可选授权体验不可接受，再退回安装期权限并同步商店说明与隐私文档。
- **只用主世界包装作为采集主路**：否决。只覆盖注入后的页面 `fetch`/XHR/WS/ES，看不到资源加载、表单、导航、注入前请求与 Worker 内部，且可被页面检测/覆盖；而 `webRequest` 拿不到响应体。两层互补。
- **只用 `webRequest` 不做 L2**：否决。响应体形状是脚本编写（出参结构）的主要输入，两浏览器 `webRequest` 都拿不到响应体，只能靠 L2 的页面 `fetch`/XHR 子集尽力补齐并标注缺口。
- **用 `storage.local`/IndexedDB 持久化会话数据或保留历史**：否决，违背「限时会话 + 不落盘 + 停止即清空」；会话缓冲用 `storage.session`，冻结交付用带 TTL 的快照。
- **用 `debugger` 作为可选权限或转用 `declarativeNetRequest`**：前者 Chrome 不允许且体验不可接受；后者面向拦截/改写而非只读观察，观测不到响应体。
- **把响应体原文或请求体原文留在缓冲/交付给 Agent**：否决。L1/L2 只产出形状与脱敏摘要；原文只存在于页面或回调局部变量中，读完即丢。

## 代价

- 可选权限授予后在本机 Chromium 159 实测：同一浏览器会话内即使重新注册监听也不派发 `webRequest` 事件，需扩展重载或下次浏览器启动才生效；同一 profile 重启浏览器后捕获正常。用户授权后的「立即生效」体验有损，需要在 UI 明示或在下次会话生效；品牌版 Chrome / Firefox 的实际表现待人工复验。
- 授权界面在 Chromium 159 自动化中未见阻塞性确认框（手势点击后约 52 ms 返回 `granted:true`）；真实稳定版与 Firefox 是否弹确认框、撤销权限后的行为需要人工验收；拒绝分支必须始终可用（仅 DOM 会话）。
- `storage.session` 约 10 MB 配额在高流量页面容易被写满；高频逐事件写入有性能开销与丢尾部事件的风险（SW 挂起前未刷盘），P2.3 需要合并/批量写入与显式配额失败状态。
- L2 包装对页面可见可检测（实测最朴素的包装使 `fetch.toString()` 不再是 `[native code]`、`name` 变为 `wrapped`、`length` 变为 2），也可被页面覆盖或伪造 postMessage 事件；桥接消息需标记来源并按不可信数据处理，不能承诺防检测。
- 内容脚本注册按 URL 模式对所有标签页生效且不能在注册层按 tab 限定；注销只阻止后续文档注入，已注入文档保留包装直到重载/关页。
- `webRequest` 结构性缺口：页面 Service Worker 发起的请求 `tabId` 为 `-1`，按会话 `tabId` 过滤会漏（需按来源标注或忽略）；SW `respondWith` 合成响应不产生任何 `webRequest` 事件；扩展自身 Service Worker 的 fetch 也不产生事件。这些只能由 L2 补页面可见部分。
- 头与请求体的可见集合随浏览器/版本变化（`Authorization` 在 Chrome 159 实测无论是否 `extraHeaders` 都可见，与旧文档清单不一致）；脱敏矩阵与文档不能假定固定清单，需按版本复核。

## 进展

- 2026-12-27：完成本 ADR 与原型验证（临时目录 `.workbuddy/proto/p2.1/`：本地 Node 测试页 + MV3 原型扩展 + Playwright `playwright-core` 驱动 Chromium 159 打包版 `chromium-1228`；未入库）。结论 **go**：按 L0+L1+L2、可选权限 + 降级实施 P2.2–P2.5。实测记录：
  - **权限与授权**：`optional_permissions` 的安装警告列表与未声明 `webRequest` 时相同（仅 `<all_urls>` 文案）。未授权时 `chrome.webRequest` 为 `undefined`，顶层 `addListener` 抛 `Cannot read properties of undefined (reading 'onBeforeRequest')` 并中断后台首跑（若容错注册则其余功能正常，且后台事件可正常唤醒）。弹窗手势内 `permissions.request` 约 52 ms 返回 `granted:true`，`permissions.contains` 变真；后台非手势调用报 `This function must be called during a user gesture`。授予后同一浏览器会话内（含手动停止后台后重新唤醒的新 SW、注册成功 `wrRegistered:true`）调用均未捕获到 `webRequest` 事件；关闭浏览器后以同一 profile 重启（`contains:true`）捕获正常（一次页面操作 96 条事件）。自动化环境里 `chrome.runtime.reload()` 后扩展页被 `ERR_BLOCKED_BY_CLIENT` 阻断，重载路径未验证。
  - **L0/L1（Chrome 159，`<all_urls>` + `webRequest` + `extraHeaders`）**：一次测试页操作产生 19 个请求（100 条事件）：页面/脚本/图片/`fetch`/XHR/302 重定向（同 `requestId` 连续事件并在 `redirect` 事件给出跳转 URL）/`sendBeacon`（`type:"ping"`）/WebSocket 握手（`type:"websocket"`、状态 101）/EventSource（归类 `type:"xmlhttprequest"`，流关闭后记 `net::ERR_FAILED` 错误事件）/Worker 内 fetch/CORS 预检 `OPTIONS` + `POST`/`/report`。带头 `extraHeaders` 时 `Cookie`、`Set-Cookie`（名称与属性）、`Origin`、`Referer`、自定义请求头、响应头均可见；去掉 `extraHeaders` 后 `Cookie`/`Origin`/`Referer`/`Set-Cookie` 不可见，但 `Authorization` 在两种配置下都可见（与调研笔记引用的文档清单不符，需按版本复核）。请求体：JSON/文本 POST 以 `requestBody.raw` 字节给出（94 字节 JSON 可取到原文预览）；urlencoded XHR 给 `requestBody.formData` 键值表；`sendBeacon` 给 `raw`；GET 无体。按会话 `tabId` 过滤：同源另一标签页的请求服务端返回 200 但被丢弃、未入缓冲。
  - **L2（`registerContentScripts`：`document_start` + `world:"MAIN"` 包装脚本，配 `ISOLATED` 桥）**：严格 CSP 页面（`default-src 'self'; script-src 'self'; connect-src 'self' ws://127.0.0.1:<port>; worker-src 'self'`）上注入成功，页面 fetch/XHR/WS/ES 全部正常工作；捕获到 fetch 方法/状态/响应头/响应体（JSON 文本）、XHR 状态/响应头/响应文本、WebSocket 消息（`hi`）、EventSource 消息（`hello`）、跨域 CORS 响应只暴露 `Access-Control-Expose-Headers` 列出的头（`x-expose`），`Set-Cookie` 即使同源也不可见；严格 CSP 下页面自身跨域 fetch 被页面 `connect-src` 拦截（与本功能无关，L2 在此页的跨域与缺口即由此产生）。页面侧检测：`fetch.toString()` 非 `[native code]`、`name:"wrapped"`、`length:2`，XHR/WS/ES 原型方法同样非原生（朴素包装，未做伪装）。内容脚本按 URL 模式注册后，同模式的其他标签页同样被注入（验证注册不能按 tab 限定）。注销后已加载文档仍保留包装，重载后与新开页面不再注入。已加载的严格 CSP 页面上用 `scripting.executeScript`（一次 `ISOLATED` 注入桥、一次 `world:"MAIN"` 注入包装，`injectImmediately:true`）可补注入并捕获注入后的调用（注入前请求缺失）。
  - **SW 生命周期与 `storage.session`**：用 CDP `ServiceWorker.stopWorker` 停止后台 SW 后，旧 Worker 的求值超时（已终止）；页面再发请求时顶层监听被唤醒并新建后台，`storage.session` 中会话恢复（旧内存标记丢失、日志出现 `restored`，停止前与停止后的请求都保留）。`storage.session` 写入 512 KiB × 19 成功、第 20 次抛 `Error: Session storage quota bytes exceeded. Values were not stored.`（`getBytesInUse` 正常，清理后回落）。短 TTL（250 ms）下过期后的请求被丢弃并记录过期标记，会话被置空。
  - **Service Worker 请求的归属**：页面 Service Worker 发起的 fetch（服务端返回 200）被 `webRequest` 捕获但 `tabId:-1`，被会话 `tabId` 过滤丢弃；其 `respondWith` 返回的合成响应没有任何 `webRequest` 事件（页面 fetch 正常拿到 200 与响应体）；扩展自身后台发起的 fetch（服务端返回 200）不产生任何 `webRequest` 事件。
  - **待人工复验**：稳定版 Chrome（品牌版）与 Firefox 的可选权限确认框/持久化/重载生效行为与撤销权限；Firefox 的 `webRequest` 头可见性（含 `Authorization`/`Cookie`/`Set-Cookie`）与 `scripting.registerContentScripts({world:"MAIN"})`、`storage.session` 配额表现；两浏览器真实页面上的包装透明性与性能。
  - **对后续票的影响**：P2.2 需实现「授权后重载生效或明示下次生效」的交互与未授权时 `webRequest` 容错注册；P2.3 的缓冲写入需合并/批量并显式处理 `storage.session` 配额失败，L2 清单需标注 `shapeSource`/缺口（SW、缓存、Worker、非 fetch/XHR、注入前、跨域不透明）；P2.4 的清单/选读沿用 `ObservationLog` 与 `Redactor`。
- 2026-12-27：P2.2 按本 ADR 落地工具栏弹窗、`DevSessionManager`、badge/页顶横幅与选项页「开发会话」面板；`webRequest` 声明为 `optional_permissions`，首次开始在用户手势内申请，拒绝仍可开启仅 DOM 会话，授予后提示需重载扩展/重启浏览器。采集（L0+L1+L2）与 Agent 侧交付在 P2.3/P2.4 接入。
- 2026-12-27：P2.2 之后按本 ADR 落地 **P2.3 采集**（`dev-capture.js` + `DevSessionManager`/`background.js` 接线；测试 12 项，真实 Chromium 冒烟 29 项全通过）：
  - **L0/L1**：后台顶层 try/catch 注册非阻塞 `webRequest`（匹配模式 `http/https/ws/wss`；不支持时退回 `http/https`）。实测 Chromium 159 接受 `ws://*/*`/`wss://*/*` 过滤并能以 `type:"websocket"`、状态 101 捕获同源 WebSocket 握手；`fetch`/EventSource 在 `webRequest` 统一报成 `xmlhttprequest`，由 L2 记录细化为 `fetch` / `eventsource`（XHR 保持 `xmlhttprequest`）。回调内按 `tabId` + 同源过滤（`ws(s)://` 归一为 http(s) 后比较 host:port；跨源重定向链对同 `requestId` 放行以记录脱敏后的 `finalUrl`），头/`Set-Cookie`/URL/请求体形状即时脱敏。
  - **L2**：`executeScript` 隔离世界桥 + `world:"MAIN"` 只读包装 `fetch`/`XHR`/`WS`/`ES`，token + `sender.tab.id` + `frameId === 0` 校验，默认开启、弹窗可关（偏好 `storage.local.devL2`）；按 `method + URL + 10 秒`与网络层合并（页面世界先到或网络层后到均合并为同一条，重复上报忽略；无网络条目时作为 `page-world` 独立记录，网络层后到会并入该条），`shapeSource` 区分 `network` / `page-world` / `mixed`，`coverage.scope` 区分 `dev-session-network` / `dev-session-page`。注入失败自动降级并标 `request.l2-failed`，标签页加载完成时重试。实测同源导航后 `tabs.onUpdated` 加载完成时重注入 L2，新文档请求继续捕获响应体形状；跨源 CORS 请求与页面被过滤。
  - **缓冲与生命周期**：观测存 `storage.session` 的 `devCapture` 键（约 250 ms 防抖合并写入；写满/失败保留内存并在状态标 `storageFailed` 与 `capture.storage-limit`，弹窗/选项页提示；恢复写入后清除失败态）；停止/到期/关页/跨源导航清空；SW 重启从缓冲恢复 token、观测与 `Redactor.maxTag` 续号，`webRequest` 事件可唤醒 SW 并在恢复会话后按序处理（确认无会话后不再重复唤醒/读存储）。`_gapsNow()` 在网络层授权时始终列出 `request.response-body`（响应体形状依赖 L2 或摘要，Service Worker/Worker 等入口仍缺）、`request.cross-origin`、`request.service-worker` 等静态缺口，L2 激活时另有 `request.streams`、`request.before-injection`。
  - **实测修补**：`redactHeaders` 数组入参曾被当作 `entries()` 拆散（先判数组修复）；`Redactor` 支持 `{startAt}`/`maxTag`；PII/凭据正则限长并加 `@`/数字前置判断，避免大段 HTML（超长连续字母）二次回溯卡顿。
  - **遗留约束**：L2 为朴素包装，页面可检测；`storage.session` 配额约 10 MB，写满即降级；未授权或注入失败时响应体形状缺失并记缺口；Firefox 上的 `webRequest` 头可见性、L2 与 `extraHeaders` 行为仍待人工复验。Agent 侧拉取/等待/冻结快照与 `DEV_SESSION_REQUIRED` 在 P2.4 接入。
- 2026-12-27：按本 ADR 落地 **P2.4 观测交付**（`dev-delivery.js` 冻结快照存储/选读/视图组装、`DevCapture.snapshot({endedAt})` 与 `revision()`、`DevSessionManager` 的 `showCapture` / `waitForCapture` / `freeze` / `clearCapture` / `handleCaptureQuery`、弹窗与选项页「完成并交给 Agent」「清除冻结快照」、宿主 `capture` 协议与 CLI `agentscript capture [show|wait|clear]`；测试与真实 Chromium 冒烟全部通过）：
  - **清单与选读**：`show` 默认只回 `meta` + `catalog`（`envelope`），按 `--section`（`page`/`request`/`runtime`）或 `--id` 才附 `details` 与 `missing`；未知 id 进 `missing` 不报错，指定 `section` 时 id 只在该类别内查；结果都是深拷贝，避免修改冻结副本。
  - **有界等待**：`waitForCapture` 默认/上限 90 秒、约 150 ms 轻量轮询（不阻塞宿主事件循环），新观测返回 `reason:"observations"` 的活跃清单，用户冻结返回冻结清单，用户停止/到期返回 `DEV_SESSION_ENDED`，超时返回可重试的 `WAIT_TIMEOUT`；无会话且无冻结快照立即 `DEV_SESSION_REQUIRED`。
  - **冻结交付**：仅用户点「完成并交给 Agent」经 `dev_session_freeze` 触发 `freeze()`：`snapshot({endedAt})` 后存入独立 `storage.session` 键 `devFrozen`（单槽、TTL 5 分钟、写失败保留内存），同时结束会话与采集、清 badge/横幅/会话记录；冻结后内容不再增长。TTL 到期、用户停止/清空、开始新会话、`capture clear`、扩展重载/浏览器重启即清除；过期/已清除返回 `DEV_SESSION_ENDED`（`frozen_expired`/`cleared`/停止原因），从未开启返回 `DEV_SESSION_REQUIRED`。
  - **只读中转**：`query_capture` → `capture_result` 复用 `find`/`debug` 查询台账模式，不写 outbox/调用记录/宿主日志；宿主多执行器并行查询，`show`/`wait` 取命中者、错误按 `DEV_SESSION_ENDED` > `WAIT_TIMEOUT` > `DEV_SESSION_REQUIRED` 优先，`clear` 任一 `cleared=true` 即 true；执行器断开立即 `EXECUTOR_OFFLINE`，`CAPTURE_QUERY_TIMEOUT_MS=100000` 兜底超时；参数非法在 CLI 本地或 `/ipc/capture` 拒绝（`INVALID_PARAMS`）。Agent/CLI 仍然无法开启/冻结会话。
  - **遗留**：冻结快照只存在扩展会话内存（`storage.session`），TTL 5 分钟；单槽只保留最近一次交付；`capture` 的观测内容仍为不可信数据，按文档与 skill 规则按需选读。
- 2026-12-27：**P2.5 文档与合规**：`SECURITY*.md` 增开发会话边界/权限/非安全保证；`PRIVACY*.md` 信息安全章节补尽力脱敏与非完整抓包声明；`docs/user-guide.md` 增脱敏与安全边界及按钮/已知边界说明；`docs/agents/store-listings.md` 中英文商店文案增功能条目、可选 `webRequest` 权限说明与开发会话边界；README 与 skill 同步。文档明确：开发会话是限时只读排障旁路、不是安全边界/防检测/完整抓包承诺，L2 与横幅可被页面检测或移除，脱敏为尽力而为，冻结快照最多 5 分钟且观测只留 `storage.session`。
- 2026-12-28：本记录中「单标签 + 同源过滤」「冻结快照单槽 + TTL 5 分钟」「响应体只留形状摘要」三项决定已由 ADR-0030（多标签观测与冻结快照队列）修订；其余边界仍沿用本记录。
