# 运行时调试信息与页面侦察数据获取边界（Chrome / Firefox 扩展 + `USER_SCRIPT` 隔离世界）

- 票：[#16 核查运行时调试信息与页面侦察数据获取边界](https://github.com/libook/agentscript/issues/16)（wayfinder 地图 #14「脚本编写体验优化探索」）
- 日期：2026-12-26
- 方法：仓库代码与 ADR 逐行核对（确定度：高）+ Chrome Extensions / MDN / V8 / Mozilla Bugzilla / Chromium 文档核对（确定度：高，逐条附链接）+ 平台行为推断（显式标「推断/待实测」）
- 结论：**调试数据分三层**——① 不新增权限、不改页面主世界、不触碰临时页不变量的「包裹层 + 只读隔离注入」可覆盖错误堆栈/行号映射、脚本自身 console、阶段时序、选择器未命中、失败 DOM 摘要；② 失败截图与页面 console 在现有架构下**不能**对后台临时页稳定取得；③ 页面点选和任何「作用于用户当前页」的能力不属于 `invoke` 临时页模型，只能是用户显式开启、限时、可见的独立开发会话（#17），不是本次 harness 的延长。建议按 ① → 条件性 ② → 显式会话 ③ 分层落地；凡依赖引擎未文档化行为的点（`sourceURL`、语法错误形态、后台 tab 截图等）先做小原型实测。

## 0. 结论摘要

1. **错误 message / stack / 行号映射：可行，但当前实现把堆栈丢了。** 包裹脚本在页面内 `catch` 只回传 `e.message`（`engine.js:214-216`），`failDetail` 只按哨兵切错误码（`engine.js:224-247`）。调试模式可把 `e.name/message/stack` 放进 debug 包络；`stack` 行号减去包裹前缀行数即可映射回 `.agent.js`（前缀行数由生成代码可静态算出；首行只有列偏移）。`//# sourceURL=` 在 Chrome DevTools 文档和 Firefox MDN 中用于给 eval 代码命名，**是否对 `userScripts.execute({js:[{code}]})` 生效待实测**；source map 只在 DevTools 面板内映射，**不能**用于运行时 `Error.stack` 回传（推断，官方只承诺 DevTools 面板）。语法错误整段编译失败、包裹 `try/catch` 不执行，只能从 `execute()` 的 error 文本兜底（形态待实测）。
2. **`console.*`：脚本自己的可抓，页面主世界的不行（跨浏览器）。** 无任何扩展 API 能读取标签页/world 的控制台输出；在包裹脚本里临时替换同 world 的 `console` 可捕获**本次脚本执行期间**的 `console.*`（只在 `USER_SCRIPT` world，页面主世界不可见，`finally` 还原）。页面自己的 console 必须 `MAIN` world 包装（受页面 CSP 约束、页面可探测，不推荐）或 Chrome `debugger` 权限走 CDP（Firefox 不支持 `chrome.debugger`，Mozilla bug 1241448 WONTFIX；Chrome 还会显示持久调试提示条）。
3. **阶段时序：全部可记，且零页面影响。** 引擎内打点（收到调用、`tabs.create` 返回、`waitForLoad` 返回、URL 复核完成、注入开始、执行结算、关页完成）+ 包裹内 `performance.now()` 的断言/主体起止 + 已有 `webNavigation.onCommitted` 的 `timeStamp`。注意 `waitForLoad` 是 50 ms 轮询且要连续两次同 URL（`engine.js:8,480-503`），时序精度只能到约 50–100 ms；`invocation-log` 现在只有 `at`/`durationMs`/`resultBytes`（`invocation-log.js:27,143`），无阶段、无错误 message、无出参；诊断数据不建议写入调用记录（ADR-0010）。
4. **选择器未命中插桩：可行且成本低，但只在调试运行启用。** 在 `USER_SCRIPT` world 包裹 `Document/Element/DocumentFragment.prototype` 的 `querySelector(All)` 等入口，只观察脚本自身调用，记录选择器文本与命中数；不进入页面主世界、`finally` 还原、临时页随后关闭，不污染页面；每次调用一次闭包开销，需要条数/长度上限和类型保护。页面主世界里框架自己的查询看不到。
5. **失败 DOM 摘要：可做，只读、隔离。** 失败后在关页前用 `scripting.executeScript({target:{tabId}})` 注入自包含纯读函数，汇总标题/URL/可见文本片段/结构特征/表单/iframe；结果在 Chrome 须 JSON 可序列化、Firefox 为 structured clone（MDN）。open shadow root 可直接读，closed shadow root 用 `chrome.dom.openOrClosedShadowRoot`（Chrome 88+，Firefox 无此 namespace，用 `element.openOrClosedShadowRoot`，Fx 63+）。它进不了 `USER_SCRIPT` world 的变量（ADR-0016 已确认 `scripting` 只能 `ISOLATED`/`MAIN`）。摘要是新增注入与延迟，但不改页面 DOM；须在扩展内脱敏/截断、不落盘。
6. **失败截图：现有权限只能截「当前活动标签页」。** `tabs.captureVisibleTab` 截的是指定窗口中**当前活动标签页**的可见区域，没有 `tabId` 参数（Chrome、Firefox 文档一致）；Chrome 限 2 次/秒。临时页默认后台（`active: script.visible === true`，`engine.js:66`），此时截图会截到**用户正在看的其他页**——绝不能做。可行路径只有：a) 仅当临时页本来就是/仍是活动页（`@visible true` 且用户没切走）才截，截前用 `tabs.query({active:true})` 核对 tabId；b) Chrome 专属 `debugger` 权限 + CDP `Page.captureScreenshot`（新权限、调试提示条、Firefox 无）。跨浏览器、后台临时页的失败截图不成立，降级为 DOM 摘要。
7. **页面元素点选 + iframe/shadow DOM：技术上大多可行，但越过了 ADR-0003。** 需要把 content script 注入**用户当前标签页**，与「Agent 的世界里没有 tab、每次调用开临时页」冲突；必须做成用户主动开启、限时、明显可见的独立开发会话（#17），结果只进本地编写/调试流程，不进 `invoke`。已有 `<all_urls>` + `scripting` 权限即可注入 http/https 页与跨域 iframe（`allFrames:true`）；浏览器内部页、其他扩展页、商店页不能注入。高亮层是注入 DOM，页面可检测/可移除；点选事件拦截无法保证页面已注册的捕获监听不先触发；closed shadow root 只有 content script 能经 `dom` API 读到，`USER_SCRIPT` world 里的脚本拿不到，因此**点选能给 closed shadow 生成定位，但普通脚本运行时操作不到它**（open shadow root 可用 `shadowRoot` 读）。
8. **当前页 / 指定 URL：** `invoke` 只能按 `@entry` 渲染新开页，URL 必须落在 `@match` 内且不在 `@exclude` 内，`@match` 只允许 `http`/`https`/`*`，占位符按 `encodeURIComponent` 填充（`core:210-248,322-324`）；不能打开 `chrome://`/`file://`/`data:`，也不能指定「当前页」。默认后台页受浏览器节流：`requestAnimationFrame` 在隐藏页不回调、定时器降到约 1 秒级（Chrome 88+ 还有 5 分钟后的每分钟级密集节流），会直接扭曲调试时的时序与依赖 rAF 的等待；`@visible true` 才前台。
9. **需要的新权限只有一个：** Chrome 的 `"debugger"`（仅用于 CDP 页面 console / 后台页截图，可选、默认不开）；其余能力用现有 `tabs`/`scripting`/`webNavigation`/`userScripts`/`<all_urls>` 即可。点选的阻力不是权限，而是产品边界与用户会话模型（#17）；诊断输出契约与脱敏归 #18，命令与产物治理归 #21。

## 1. 现状与约束基线（代码事实，确定度：高）

### 1.1 一次调用的实际阶段（`packages/extension/src/engine.js`）

| 阶段 | 代码位置 | 可观测点 / 备注 |
|---|---|---|
| 收到 invoke、查脚本、停用检查 | `:29-42` | 通道在收到 invoke 时已写调用记录 `begin`（`channel.js:482`），记录只存状态码/耗时/字节 |
| 参数与 `@entry` 校验（不开页） | `:44-46`，`core:419-428` | 失败码 `INVALID_PARAMS` / `URL_MISMATCH` |
| `tabs.create({url, active: visible===true})` | `:65-66` | Promise 在标签页创建时即返回，不代表加载完成 |
| 等加载 `waitForLoad` | `:480-503` | 每 50 ms `tabs.get`；要求 `status==='complete'`、离开 `about:blank`、连续两次读到同一 URL；误差约 50–100 ms |
| 注入前 URL 复核 | `:78-84` | `tabs.get` 再查 `@match` / `@exclude`，失败 `URL_MISMATCH` |
| 组装包裹脚本、挂导航监听、注入 | `:86-102` | `startedAt = Date.now()`（`:89`）；`userScripts.execute({target:{tabId}, js:[{code: wrapped}], world:'USER_SCRIPT'})`（`:94-98`）；未传 `worldId`、未传 `allFrames`（仅顶层帧） |
| 执行期导航 / 超时 / 取消 / 关页 | `:515-534`、`:536-554`、`:260-293`、`:566-590`、`:133-146` | `finally` 中 `tabs.remove`，再清孤儿账本 |
| 结果结算 | `:106-123`、`channel.js:499-506` | `sendResult(id, value, bytes)` / `sendError(id, code, message, bytes)` |

### 1.2 包裹脚本与错误（`engine.js:149-221`、`:224-247`）

- 脚本体是整份 source 中 `@schema` 块之后的文本经 `parseScript(...).body.trim()` 得到（`core:144`），再嵌入模板 `const __agsEntry = (${body});`（`engine.js:178`）并执行。
- 成功/失败都包成 **resolved 的包络对象**：`{__agsEnvelope:'ok', value}` 或 `{__agsEnvelope:'error', error: <string>}`（`:212-216`）。注释说明原因：Chrome 对 async 脚本的 Promise rejection 只返回空 `result`、不填 `error`（`:109-110,157-158`）。
- 错误在包裹内被压成字符串：`e?.message`（Error）或 `String(e)`；**name、stack、cause、抛出的原值全部不进结果**（`:214-216`）。
- 注入器把错误串映射为协议码：`PAGE_INCOMPATIBLE`（兼容断言哨兵）、`PERMISSION_DENIED`（网络守卫哨兵）、`PAGE_NAVIGATED`（注入期 URL 断言哨兵）、`PAGE_CLOSED`（Chrome 关页英文串）、其余 `SCRIPT_ERROR`（`:224-247`）。兼容断言抛出的原始错误只提取 message 拼进新 `Error`（`:201-206`），原堆栈丢失。
- 安装与 `validate` 只静态解析（不执行 JS、无语法解析）：仓库中没有 `new Function`/`eval` 的 JS 语法校验（全局搜索仅见注释），MV3 扩展页 CSP 也不允许 `eval`/`Function`（ADR-0005、`core:328-330` 注释）。入口形态错误（非函数、`run` 缺失等）在运行时由包裹代码抛 `Error`（`:183-195`）；**脚本体语法错误**则在整段编译时就失败，包裹内 `try/catch` 不会执行。

### 1.3 调用记录、权限与后台注入先例

- 调用记录字段固定顺序：`id, at, status, capability, name, version, executor, params, paramsTruncated, paramsRedacted, resultBytes, durationMs`（`invocation-log.js:27`）；错误只记码，不记 message；不记出参（ADR-0010）。写入只发生在扩展后台（`background.js:51` 唯一实例）。
- 权限（`manifest.chrome.json:13-14`）：`tabs, storage, alarms, userScripts, scripting, webNavigation` + `<all_urls>` host permissions；Firefox（`manifest.firefox.json:13-15`）相同但 `userScripts` 是 `optional_permissions`。
- 现有后台已用 `scripting.executeScript` 向页面注入只读探针（`background.js:162-172`，返回 `{contentType, text}`）和安装横幅（`background.js:209-275`），证明「后台对指定 tabId 做隔离注入并取回结果」的通道已是既有能力；横幅只注 DOM、不执行页面脚本。
- 安装横幅注入是「扩展在用户页面留下 DOM 痕迹」的既有先例，但它的定位是 best-effort 提示；ADR-0016 明确否决过「给页面留下可探测标记」的做法（导航检测的 DOM 令牌）。

### 1.4 临时页与隔离世界的平台事实（文档，确定度：高）

- `userScripts.execute()` 返回 `Promise<InjectionResult[]>`；`InjectionResult` 含 `documentId`、`frameId`、`result`，以及可选 `error: string`，且「`error` 与 `result` 互斥」（[Chrome userScripts](https://developer.chrome.com/docs/extensions/reference/api/userScripts)、[MDN userScripts.execute](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/userScripts/execute)）。**同步抛错 / Promise reject / 语法错误时究竟返回 `error` 还是让 `execute()` reject、`error` 文本长什么样，两页都未说明**；仓库注释只有 Chrome async rejection 一条实测（`engine.js:109-110`）。→ 待实测。
- `InjectionResult.result`：Firefox 要求 structured-cloneable，Chrome 要求 JSON-serializable（MDN `scripting.executeScript` 页；`scripting` 与 `userScripts.execute` 共用同一结果模型）。所以调试数据必须先在页面内转成纯 JSON（栈是字符串、console 参数要自己转、DOM 节点不能直接回传）。
- `USER_SCRIPT` world：对宿主页面与其他扩展不可见；**不能访问扩展 API**（[MDN userScripts](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/userScripts)）；不受页面 CSP 约束；默认 CSP 为 ISOLATED world 的 CSP（Chrome 文档；Chrome 内容脚本隔离世界 CSP 为 `script-src 'self' 'wasm-unsafe-eval' 'inline-speculation-rules' chrome-extension://<id>`，不允许 `eval`——见[内容脚本 CSP 段](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts)）。`worldId` 可隔离同扩展的用户脚本世界（Chrome 133+；BCD：Firefox 136+），当前未使用。
- `configureWorld({ messaging: true })`（默认 `false`）后用户脚本可通过 `runtime.sendMessage/connect` 与扩展通信，扩展用专门事件 `runtime.onUserScriptMessage` / `onUserScriptConnect` 接收（Chrome 文档、MDN 均载）。这是「脚本运行中实时回传日志/阶段」的官方通道，但需要改 world 配置；当前引擎是「一次性 execute 等结果」，实时流属 #21 的设计。
- 隔离世界的 JS 原型是每 world 独立的：内容脚本可改 DOM、但变量与 JS 环境对页面和其他扩展不可见（[Chrome Content scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts)）。→ 在 `USER_SCRIPT` world 包装 `console` / DOM 查询原型不影响页面主世界（推断其同样适用于 `USER_SCRIPT` world；需原型确认 Firefox Xray 行为）。
- 后台标签页：隐藏页 `requestAnimationFrame` 不回调；定时器被节流（约 1 秒级）；Chrome 88 起隐藏超 5 分钟、链式定时器且静音 30 秒后进入每分钟一次的密集节流（[MDN Page Visibility API](https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API)、[Chrome 博客：Chrome 88 定时器节流](https://developer.chrome.com/blog/timer-throttling-in-chrome-88)；仓库 `docs/user-guide.md:428` 已记录 1 秒级现象）。
- `scripting.executeScript`：Firefox 在 `InjectionResult.error` 放脚本抛出/拒绝的原值，Chrome **尚未支持** `error` 字段（[crbug 1271527](https://crbug.com/1271527)，见 [MDN scripting.executeScript](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/scripting/executeScript)）；未捕获错误只报进目标标签页控制台。向 `MAIN` world 注入时**页面的 CSP 生效**（Chrome 内容脚本文档）。`allFrames:true` 可按标签页注入全部帧，每帧独立校验 URL 权限；`about:`/`blob:`/`filesystem:` 帧要用 `match_origin_as_fallback`（内容脚本文档与 scripting 文档）。

## 2. 逐项分析与可行性

### 2.1 脚本错误的 message / stack / 行号映射

**现状（代码事实）**：只回传 `e.message` 字符串（`engine.js:214-216`），`SCRIPT_ERROR` / `PAGE_INCOMPATIBLE` 的 message 就是它；`name` 与 `stack` 全部丢失；调用记录不存 message（ADR-0010）。Agent 现在能拿到的最多是一句作者写的 `throw new Error('…')` 文本（skill 也这样教作者，`skills/agentscript/references/script.md:130`）。

**平台事实**：
- V8 默认 `error.stack` 字符串格式 `at fn (file:line:col)`，默认只收 10 帧（`Error.stackTraceLimit` 可调），`Error.prepareStackTrace` + `CallSite`（`getFileName/getLineNumber/getColumnNumber`）是 **V8 专有**、其他引擎不保证支持（[V8 Stack trace API](https://v8.dev/docs/stack-trace-api)）。
- SpiderMonkey 的 `Error.stack` 格式是 `fn@file:line:col`（[MDN Error.prototype.stack](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error/stack)）；`Error.stack` 本身是非标准属性，格式因引擎而异。
- `//# sourceURL=...`：Chrome DevTools 文档说明它用于给 `eval()` 代码命名、便于在 Sources/调用栈显示（[Chrome DevTools source maps / Name eval calls with #sourceURL](https://developer.chrome.com/docs/devtools/javascript/source-maps)）；MDN 说明 Firefox 可用 `//# sourceURL` 给 eval 源命名。**没有文档说明 `userScripts.execute({js:[{code}]})` 中的 `code` 是否按 eval 处理、是否认 `sourceURL` 并反映到 `Error.stack` 的文件名** → 待实测。
- source map：Chrome DevTools 只承诺在 **Sources 面板**内映射错误/日志/断点；没有扩展 API 能把 `Error.stack` 按 source map 重写。→ 运行时回传堆栈**不能依赖 source map**（推断，符合 V8 文档：栈字符串由引擎生成）。

**可行方案（不新增权限、不改页面）**：
1. 调试模式下包裹内捕获 `e`：若 `e instanceof Error`（或 `e && typeof e.stack === 'string'`），记录 `{ name, message, stack, phase }`；`phase` 由包裹内状态机给出（`prelude` / `assertCompatible` / `run` / `entry-shape`），这是现有哨兵串无法区分的。非 Error 抛值仍记录序列化后的原值。
2. 行号映射：包裹模板里 `${body}` 的起始行由生成后的 `wrapped` 前缀换行数确定（网络守卫 `networkGuard()` 本身是多行，所以不要靠手数常量，运行时算 `wrapped.slice(0, wrapped.indexOf(body)).split('\n').length` 或放一个显式标记注释）。原脚本中 body 的起始行由 source 前缀换行数得出（`parseScript` 目前返回 trim 后的 body，不返回行号，需要补算）。映射公式：`源行 = body 起始行 + (栈行 − wrapped 中 body 起始行)`。**准确度边界**：body 首行与 `const __agsEntry = (` 同行，首行只有列号偏了前缀长度；其余行 1:1；堆栈里落在包裹前缀（导航断言、网络守卫、入口形态检查）的帧应标为「扩展护栏」而不是脚本行；`assertCompatible` 抛出的原始错误被重新包装成哨兵 `Error`（`:201-206`），调试模式要单独保留原错误堆栈才能映射到断言内行号。
3. 可选的 `//# sourceURL=agentscript://<capability>/<version>` 追加到 `wrapped` 末尾：纯注释不改语义；若实测生效，栈帧文件名统一可识别、行号仍是包裹内行号（还需减偏移）。不生效则回退到解析 `<anonymous>:line:col`。
4. 语法错误（整段编译失败）无法走包裹内 catch：只能读 `execute()` 的 rejection `message` 或 `InjectionResult.error`（形态待实测），原样作为诊断的「引擎编译错误」返回；第三方 JS 解析器或 DevTools 都超出本仓库边界，不建议为调试引入 parser。

**限制/风险**：堆栈可能含带 query 的 URL 或页面路径（脱敏归 #18）；不同浏览器格式需分别解析（或用 `Error.prepareStackTrace` 仅 Chrome）；`Error.stackTraceLimit` 默认 10，调试时可临时调高（只影响本 world）；行号映射只在脚本用原始 source（未做压缩/转译）时成立——`.agent.js` 本身即原文，成立。

**降级**：不信任栈格式时，至少回传 `{phase, name, message}` 并附 `wrapped` 行偏移，让 Agent/人按行数核对；仍失败则只给「断言阶段失败（原因）」与代码面板，不假装有行号。

### 2.2 `console.*` 捕获

**平台事实**：
- 扩展 API（`scripting`、`userScripts`、`tabs`、`runtime`）**没有读取控制台输出的接口**；`scripting.executeScript` 文档明确结果「excluding any `console.log()` output」（MDN），未捕获错误只是报进目标标签页控制台（MDN）。控制台内容只在 DevTools / 浏览器控制台供人看。
- 唯一能程序化读取任意页面/世界控制台输出的是 Chrome `chrome.debugger`（CDP），可用域含 `Runtime`、`Log`、`Console`（[Chrome debugger](https://developer.chrome.com/docs/extensions/reference/api/debugger)）；需声明 `"debugger"` 权限（安装/更新时有权限警告），附加期间 Chrome 在每个浏览器窗口显示「正在调试此浏览器」提示条，用户点 Cancel 即断开并结束会话；用户打开 DevTools 调试同一标签页也会触发 `onDetach`。**Firefox 不实现 `chrome.debugger`**（[Mozilla Bug 1241448](https://bugzilla.mozilla.org/show_bug.cgi?id=1241448)，RESOLVED WONTFIX；Firefox 的 `devtools.*` 只面向扩展自己的开发者工具面板）。
- 页面主世界的 `console` 只能通过 `MAIN` world 注入临时替换；`MAIN` world 受页面 CSP 约束（Chrome 内容脚本文档），且 `window.console` 被改对页面与其他扩展可见、可检测、可能影响页面自身逻辑。

**可行方案（按推荐顺序）**：
1. **包裹内包装 `console`（跨浏览器，默认推荐）**：在运行 `assertCompatible`/`run` 前，把当前 `USER_SCRIPT` world 的 `console.debug/info/log/warn/error`（按需含 `assert/count/time/timeEnd`）替换为「先转成可序列化记录，再调用原方法」，`finally` 还原。它捕获**脚本自己**的 `console.*`（断言与主体都算），看不到页面脚本的 console；不进入页面主世界；不新增权限。参数在页面内序列化：Error→`{name,message}`、DOM 节点→`<tag#id.class>` 摘要、函数→`[Function name]`、对象做带深度/长度上限的安全 JSON（循环引用标 `[Circular]`）、总条数与总字符数封顶（例如 200 条 / 32 KiB），随 debug 包络返回。**副作用**：脚本若在运行中检查 `console.log.toString()` 或保存原函数引用，会看到包装；脚本自己覆盖 `console` 会绕过；运行结束后异步回调里的 `console` 调用（包裹已还原、临时页随后关闭）抓不到；仅同 world 生效。若改为流式回传可用 `configureWorld({messaging:true})` + `runtime.onUserScriptMessage`（需配置 world、改引擎通道；留作 #21 选项）。
2. **`debugger` + CDP（Chrome 可选档）**：附加到临时页 tabId，收 `Runtime.consoleAPICalled` / `Log.entryAdded` / `Runtime.exceptionThrown`，能同时看到页面主世界与脚本的日志、未捕获异常，且不受「运行返回后」限制；代价是新权限、权限警告、全局提示条、DevTools 冲突、Firefox 无。只应作为显式调试会话的 Chrome 增强，不能作为默认或跨浏览器路径。
3. **不推荐**：`MAIN` world 包装页面 `console`——改页面环境、受 CSP 限制、可被探测；且只覆盖注入所在帧，页面 CSP 严格时直接失败。
4. **人工兜底**：选项页/文档提示「打开 DevTools 控制台可见脚本日志」，仅作为人查看，不进 Agent 结果。

**风险**：console 参数可能含敏感值（令牌、用户输入），默认只回传脱敏/截断摘要，完整原文仅限用户在本地 DevTools 看（对齐地图安全基线）。

### 2.3 阶段时序（开页 / 加载 / `assertCompatible` / `run`）

**现状（代码事实）**：调用记录只有 `at`（收到 invoke 的时刻）与 `durationMs`（结算时刻 − `at`，`invocation-log.js:65-70,143`），以及成功/超限时的 `resultBytes`；没有阶段拆分，没有失败时的耗时构成（实际有 `durationMs`，但无法区分慢在加载还是执行）。

**可行方案（不新增权限、不改页面）**：
- **引擎侧打点（内存，随结果返回）**：`t_received`（`handleInvoke` 入口）、`t_created`（`tabs.create` resolve 后）、`t_loaded`（`waitForLoad` 返回）、`t_url_checked`（URL 复核完成）、`t_injected`（`startedAt`，现已有，`engine.js:89`）、`t_executed`（`execute` 结算，`waitForExecution` 返回处）、`t_closed`（`finally` 里 `tabs.remove` 完成）。调试时把差值放进结果旁的 diagnostics（协议字段变更需主/次版本同步，ADR-0019）。
- **加载精度**：`waitForLoad` 的判定有 50 ms 轮询 + 连续两次同 URL 的量化，`t_loaded` 可比真实 `complete` 晚约 50–100 ms。更准的做法是在 `waitForLoad` 期间同时挂 `webNavigation.onCommitted`/`onDOMContentLoaded`/`onCompleted`（权限已有；`timeStamp` 是浏览器给的提交时刻，ADR-0016 实测 Firefox 162 接收延迟 0–3 ms，且监听不向页面写任何标记）；事件可能丢失/迟到，所以只作参考值，以轮询值为准。
- **脚本内阶段**：在包裹里记录 `performance.now()` 于断言开始、断言结束、主体开始、主体结束（同一文档时间轴，`performance.now` 在隔离世界可用）；以 `{ assertMs, runMs }` 回传，同时记录 `visibilityState`（后台/前台）与是否发生节流。断言失败时也要在抛哨兵前把断言耗时写入 debug 字段。
- **注意**：后台页的定时器节流会让 `performance.now()` 测到的 `setTimeout` 等待明显长于名义值，这是环境事实而非脚本缺陷，时序里应连同 `document.visibilityState` 一起给出；流式阶段推送（开始/结束即时回报）只能靠 `onUserScriptMessage` 或 CDP，当前一次性返回即可满足「失败后看各阶段耗时」。

**风险**：阶段数据只在内存与本次结果里，不写调用记录（否则破坏 ADR-0010 的字段/容量/隐私边界，也不够放 stack/console）；协议扩字段需按 ADR-0019 同步主/次版本。

### 2.4 选择器未命中的插桩成本

**可行方案**：调试运行时在包裹内（`USER_SCRIPT` world）替换查询入口并记录未命中：
- 覆盖 `Document.prototype`、`Element.prototype`、`DocumentFragment.prototype`（`ShadowRoot` 走 `DocumentFragment` 原型）上的 `querySelector` / `querySelectorAll`，按需加 `getElementById` / `getElementsByClassName` / `getElementsByTagName` / `closest` / `matches`；`document.evaluate`（XPath）与 `element.shadowRoot.querySelector` 会经上述原型覆盖到。
- 包装只做观察后原样调用原方法、原样返回结果（不改返回类型），记录 `{api, selector, count, at}`；**只留 `count === 0` 的项**（再加可选的调用总数），选择器截断 300 字符，最多 100–200 条、数组总长封顶，超限置 `truncated: true`；`finally` 逆序还原。返回前把记录随 debug 包络带回。
- **成本**：每次查询多一层 JS 闭包调用与计数（微秒级，对几十次查询的脚本可忽略；对循环里上千次 `querySelectorAll` 的脚本会放大，需条数上限）；生成包裹代码略长；无网络、无 DOM 变更。
- **页面影响**：只影响 `USER_SCRIPT` world 自己的原型；页面主世界的 `document.querySelector` 不变，页面脚本、框架、其他扩展都看不到（隔离世界模型；Firefox Xray 行为待原型确认）。临时页随后关闭，也不存在跨调用残留。
- **可见性**：脚本若比较 `document.querySelector === Document.prototype.querySelector` 之外的调用形态（如保存了原生引用、按函数 `toString()` 判断），理论上可感知被包了一层；属调试模式可接受副作用，生产运行不启用即无。
- **看不到的**：页面主世界里框架自己的查询、CSS 选择器（样式未命中）、非查询类失败（元素存在但不可见/被禁用/文本不匹配）；这些要靠 DOM 摘要或断言报错。也无法替代脚本内 `waitFor` 逻辑问题（超时仍以 `TIMEOUT` 呈现，但调试信息可带最后一次未命中的选择器与轮询次数）。
- **零侵入替代**：仅对失败脚本做 DOM 摘要 + 让作者在断言里写清缺失元素；或从源码静态抽取选择器字符串再逐个在页面里测（启发式、误报多、不能区分实际执行路径）——只作无插桩时的降级。

### 2.5 失败时的 DOM 摘要

**平台事实**：`scripting.executeScript({target:{tabId, allFrames?}, func, args})` 从后台向指定标签页注入内容脚本并返回每帧 `InjectionResult[]`（Chrome：`{result, frameId, documentId}`，结果须 JSON 可序列化，**不支持** `error` 字段；Firefox：再加上 `error`，结果须 structured clone）；需要 `scripting` 权限与目标 URL 的主机权限（均有）；不能注入扩展页面（MDN）。`scripting` 只能进 `ISOLATED`/`MAIN`，进不了 `USER_SCRIPT` world（ADR-0016 已实测结论）。

**可行方案**：
- 在 `finally` 关页之前（仅调试且调用失败时），后台对临时页 tabId 执行 `scripting.executeScript`，注入一个**自包含、纯读**函数：`location.href`、`document.title`、`document.readyState`、`document.visibilityState`、`document.contentType`、可见文本片段（`innerText` 截断，如 2–8 KiB）、`<form>`/`<input>`/`<button>`/`<a>` 的简要清单（tag、id、name、type、aria、文本截断）、`iframe` 数量/src、open shadow root 数量、`documentElement` 是否存在等；内部先做大小/深度/节点数封顶，只回传摘要。
- 多帧：`target:{tabId, allFrames:true}` 可拿到跨域 iframe（主机权限 `<all_urls>` 覆盖 http/https 子帧）；`about:blank`/`srcdoc`/`data:`/`blob:` 帧是否被 `executeScript` 的 `allFrames` 覆盖**未文档化，待实测**；拿不到就只回顶层并标 `framesMissing`。每帧结果带 `frameId`（可与 `webNavigation` 的帧 URL 对照）。
- shadow DOM：open 的 `el.shadowRoot` 可读；closed 的用 `chrome.dom.openOrClosedShadowRoot(el)`（Chrome 88+，内容脚本可用的 `dom` API，[Chrome dom](https://developer.chrome.com/docs/extensions/reference/api/dom)）或 Firefox 的 `element.openOrClosedShadowRoot`（Fx 63+，[MDN dom.openOrClosedShadowRoot](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/dom/openOrClosedShadowRoot) 注释；BCD `webextensions/api/dom` 标 Firefox 不支持 `browser.dom` namespace、改用该元素属性）。在注入函数里对 `dom` API 的存在性做特性检测，缺了就只给 open shadow root。
- 时机与不变量：此时临时页已失败、脚本已结束（或已超时/被取消；取消与 `PAGE_CLOSED` 情况下页面已关或正在关，直接跳过）；摘要在关页前完成，页面仍被关闭，不改变 ADR-0003 的「执行后关页」。会多花一次注入的几十到几百毫秒。
- 只读保证：函数不写 DOM、不触发聚焦/滚动（`innerText` 读取可能触发布局但无可见变化）、不调 `focus()`；读取 `iframe.contentDocument` 对跨域会抛，必须 try/catch，不能进入子帧 DOM（跨域子帧要另行 `allFrames` 注入）。

**风险/降级**：DOM 文本可能含 PII、令牌、订单号等，**必须在扩展内按 #18 的脱敏规则裁剪后才交给宿主/Agent**，完整内容只留本地（或干脆不提供完整内容）；页面可能因登录跳转或脚本自身写操作而处于中间态，摘要要标注 `readyState`/`location.href`；若注入失败（页面已关、被策略禁止、帧已移除）就跳过并标原因，不影响原错误码。

### 2.6 失败截图

**平台事实**：
- `tabs.captureVisibleTab(windowId?, options?)`：「Captures the visible area of the currently active tab in the specified window」（[Chrome tabs](https://developer.chrome.com/docs/extensions/reference/api/tabs)；[MDN captureVisibleTab](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/tabs/captureVisibleTab) 同样写 active tab in the specified window）。**没有 `tabId` 参数**。调用权限：扩展须有 `<all_urls>` 或 `activeTab`（本扩展有 `<all_urls>` host 权限，满足）；返回 data URL；Chrome 限流 `MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND = 2`；`chrome:` 页、其他扩展页、`data:` URL 等敏感站点只有 `activeTab` 才能截，`file://` 需已授予文件访问；MDN 注明 Firefox 125 及更早仅 `<all_urls>` 可用，之后才允许 `activeTab` 替代（本扩展始终有 `<all_urls>`）。
- 后台标签页/最小化窗口：文档只说「指定窗口的当前活动标签页」，未保证后台页可截；非聚焦窗口、最小化窗口是否得到内容或报错**未文档化，待实测**（推断：非活动 tab 不能截）。
- Chrome `debugger` + CDP `Page.captureScreenshot` 可针对具体 tabId 截图（CDP 能力，不依赖 `captureVisibleTab` 的活动页限制；后台 tab 是否真正有可截画面取决于渲染/合成状态，**待实测**）；代价是 `debugger` 权限、权限警告、全局调试提示条、Firefox 无。
- 后台页（扩展自己的 options 页面）截图：`captureVisibleTab` 仍只截当前窗口活动标签页，不因调用方是选项页而改变；选项页要展示某页面的缩略图，同样只能截它自己变成活动页时的可见区。没有「截 options 里的隐藏 iframe」的 API。

**可行路径与判定**：
1. **仅当临时页已是活动页时截图（不新增权限，安全默认）**：即 `@visible true` 打开的页且执行/失败时用户没有切走。截前 `tabs.query({active:true, windowId})` 核对返回的 tabId === 临时页 tabId，不符就跳过（否则会截到用户的私人页）。每条调用最多 1 张（限流 2/s 足够），PNG/JPEG 与 quality 走 `ImageDetails`（如 JPEG q≈60 控制体积），回传/展示前按 #18 裁剪，不写调用记录，默认不入宿主持久文件（产物治理归 #21）。
2. **背景临时页截图**：跨浏览器**不可行**。Chrome 可选 `debugger`（新权限、提示条、仅显式调试会话）；Firefox 没有等价 API，只能 `tabs.update(tabId,{active:true})` 把临时页切到前台再截——这会让失败瞬间抢用户焦点、改变 `@visible` 语义与用户正在做的操作，**不建议**，除非用户明确开启的调试会话预先说明并接受。
3. **重开页面重演**：失败后无法重演脚本（可能含写操作），不做。

**降级**：默认无截图；`@visible true` 且临时页仍活动时附一张；后台场景以 DOM 摘要 + 选择器未命中 + 断言 message 为替代。文档应明确告知「后台调试运行通常没有截图」。

### 2.7 页面元素点选与 iframe / shadow DOM 遍历

**定位**：点选发生在**用户当前正在看的页面**，不是扩展开的临时页。ADR-0003 明确 Agent 的世界里没有 tab、每次调用新开页；引擎里也没有任何「对既有 tab 注入」的入口。所以点选不能做成 `invoke` 的参数或调试模式，必须是**用户在扩展 UI 里主动开启、限时、可见、可一键取消的独立开发会话**（交互与授权见 #17），采集结果只用于本地编写脚本/生成选择器建议，不进调用记录、不经宿主给 Agent 的普通能力清单。地图安全基线（新增注入仅限显式开启、限时、可见，只读）正好约束这一形态。

**技术可行性（代码/文档）**：
- 注入：现有 `scripting` + `<all_urls>` 已足够；后台 `scripting.executeScript({target:{tabId, allFrames:true}, files/func})` 或临时 `registerContentScripts`。`allFrames:true` 让跨域 http/https iframe 各自运行（每帧独立权限校验，内容脚本文档）；`about:blank`/`srcdoc`/`data:` 帧的覆盖需 `match_origin_as_fallback`/`match_about_blank`（声明式内容脚本文档有；`executeScript` 的 `allFrames` 对这些帧的行为待实测）。不能注入 `chrome://`、`about:`、其他扩展页、商店页、PDF 查看器等（MDN 明确扩展页不可注入；其余为浏览器受限页）。Firefox 同样限制浏览器内部页与 AMO。
- 高亮层：每帧在 `document.documentElement` 追加一个 `position:fixed`、高 z-index、`pointer-events:none` 的描边/标签浮层（仓库安装横幅 `background.js:231-275` 是同类 DOM 注入先例，z-index 用 2147483647）。它是注入 DOM：页面脚本可经 `MutationObserver` 看见/移除，页面 CSS 可遮挡；缺少 `document.documentElement` 的文档（纯文本、XML 错误页）无法挂载 → 跳过样式、只回报 mode。
- 点选事件：用户真实点击/移动本身带用户激活（user activation），不需要扩展再申请手势；但扩展的 action popup 在用户点击页面时会关闭，所以点选必须由页面内监听器/浮层 + 后台或侧栏状态承载（需另选能在点选期间保持可见的 UI 载体，如侧栏或状态页；属 UI 决策，#17）。
- **拦截副作用**：要让页面不响应点击，需要 `pointerdown/mousedown/pointerup/mouseup/click` 的捕获阶段监听 + `preventDefault/stopPropagation`，或盖一层 `pointer-events:auto` 的全屏浮层。前者不能保证页面更早注册在 `window` 上的捕获监听不先收到事件（同节点监听按注册顺序）；后者会挡住 iframe 内的鼠标事件，需要逐帧各自维护浮层并在浮层上按坐标取元素（临时把浮层 `pointer-events:none` 调 `elementFromPoint`）。悬停 `mousemove` 仍可能触发页面 hover 逻辑/埋点；`keydown` Escape 取消需逐帧监听。结论：**点选期间可能触发页面的只读类交互（hover、埋点、焦点变化），不能承诺零副作用**；不得触发会提交/导航的默认动作（对 click/pointerdown 做 preventDefault 并尽量避免在表单按钮上拾取，或以「确认选择」两步走）。
- iframe：每帧独立浮层 + 监听；点击命中子帧时只有子帧收到事件，由子帧生成「帧内选择器 + 帧路径」（父帧能看到的只是 iframe 元素）；父帧不能跨域读子帧 DOM，但 `allFrames` 注入后子帧自己上报。跨域 iframe 的选择器建议要带帧地址/帧序号，脚本运行时若只注入顶层帧（`engine.js:94-98` 无 `allFrames`），需要脚本自己 `iframe.contentDocument`——跨域做不到，这是现有单页单帧运行边界的延伸提醒，不因点选而改变。
- shadow DOM：在文档层监听时 `event.target` 被重定向到宿主，要用 `event.composedPath()[0]` 取 open shadow root 内的真实元素；closed shadow root 不在外部 `composedPath` 中，需用 `chrome.dom.openOrClosedShadowRoot(host)`（Chrome）或 `host.openOrClosedShadowRoot`（Firefox）从宿主向下遍历（事件发生前就能拿到根，也可在 `composedPath` 的宿主处展开）。**关键边界**：`dom` API 只属于 content script（隔离世界可用的扩展 API 列表见 Chrome 内容脚本文档），而 `USER_SCRIPT` world **不能访问扩展 API**（MDN userScripts），`element.shadowRoot` 对 closed 返回 `null`；因此点选能为 closed shadow root 生成「宿主选择器 → shadow 内部选择器」定位，但**用 `USER_SCRIPT` 运行时的脚本主体拿不到 closed 根**，只能操作 open shadow root。选择器建议应明确标注 closed 段是脚本不可达的，避免给出跑不通的建议。
- 选择器生成：优先 `id`/`data-testid`/`name`/`aria-label` 等稳定属性，退回短路径 `tag:nth-of-type`；shadow 段用 `>>>`/` >> ` 之类人类可读记号或 JSON 链表示（脚本运行时用 `shadowRoot` 逐段进入）；iframe 段记录帧 URL/路径。算法属实现难点（成本 S–M），不涉及新权限。

**风险/降级**：
- 触碰 ADR-0003：必须独立会话、显式启动、限时自动结束、全程可见（工具栏 badge/页面边框/选项页状态）、退出清理浮层与监听；不写入脚本库或调用记录，不把页面内容自动交给 Agent（脱敏与用户确认后经 #18 契约输出）。
- 若要求绝对零页面副作用，则点选只能做成「用户手动在 DevTools 里用元素检查器复制选择器，粘贴到编辑器」的零注入流程；或只提供「当前页只读 DOM 摘要」而不提供点击拾取。这是最终的降级档。

### 2.8 当前页 / 指定 URL 打开的约束

**代码事实**：
- `invoke` 只有 `{id, capability, params}`（宿主/协议），没有 tab 参数；`@entry` 是带 `{{占位符}}` 的 URL 模板，渲染时对每个参数值做 `encodeURIComponent`（`core:322-324`），且占位符必须在 `@schema` 的 `params` 中声明（`core:119-125`）。`@match`/`@exclude` 只接受 `http`、`https`、`*` 三种 scheme（`core:210-248`），`<all_urls>` 写法被 parser 拒绝。安装探针用 `x` 占位校验必须落在 `@match` 内且不在 `@exclude` 内（`core:129-141`）。
- 运行期三道检查：调用前 `checkInvocation`（`core:419-428`）、注入前对 `tabs.get` 实际 URL 复核（`engine.js:78-84`，失败 `URL_MISMATCH`）、注入时页面内 `navigationGuard` 再测一次（`engine.js:300-306`，失败映射 `PAGE_NAVIGATED`）。重定向到登录/验证页或任何 `@match` 外的地址都会在这些关口失败；不能通过放宽到 `chrome://`、`file://`、`data:` 绕过。
- 每次调用必新开标签页并在 `finally` 关闭（`engine.js:65-66,133-146`），执行期间顶层帧导航即中断（`engine.js:515-534`，`SCRIPT_ERROR` 带新地址）；页面关闭即 `PAGE_CLOSED`（`:260-293`）。页面之间无共享状态。
- `@visible true` 才把新页开成前台（`engine.js:66`），默认后台。后台隐藏页：浏览器节流定时器到约 1 秒级，`requestAnimationFrame` 不回调（MDN Page Visibility、Chrome 88 定时器博客；仓库 `docs/user-guide.md:428`、`skills/agentscript/references/script.md:134`）；依赖页面自身动画/懒加载/可见性判断的逻辑在后台可能不执行或变慢，调试时观察到的「等待慢/超时」可能只是 `hidden` 状态造成。

**对调试的含义**：
- 「调试我当前打开的这一页」不能通过 `invoke` 实现；只能走 §2.7 的开发会话（用户显式授权、限时注入当前 tab）或让用户用 `@entry` 的同一 URL 重开临时页（新 tab，不一定带当前页的未保存状态/SPA 内存状态）。
- 「打开指定 URL」受 `@match`/`@exclude` 约束，且 URL 只能来自 `@entry` 静态模板 + 已校验参数；不能调试脚本去访问 `@match` 以外的 URL（隔离世界的同源边界与 `@methods` 不受影响，ADR-0021）。
- 时序调试建议：需要真实加载节奏/动画/定时器的调试运行用 `@visible true`（并在工具/文档里提示用户会看到前台标签页）；后台运行要在报告里标注 `visibilityState: 'hidden'` 与「定时器被节流」提示，避免把环境造成的慢误判为脚本问题。

## 3. 汇总矩阵

| 数据 | Chrome | Firefox | 所需 API / 权限 | 成本 | 改变页面环境？ | 触碰临时页不变量？ | 降级 |
|---|---|---|---|---|---|---|---|
| 错误 message + phase | ✅ 现在已有 message；加 phase 是包裹内小改 | ✅ 同左 | 无新权限 | S | 否 | 否 | 现状 message |
| 错误 stack + 映射到 `.agent.js` 行 | ✅ 可行（V8 格式，行号偏移；`sourceURL` 生效性待测） | ✅ 可行（SpiderMonkey 格式另解析；`sourceURL` 待测） | 无新权限；`Error.prepareStackTrace` 仅 Chrome | S–M | 否（仅字符串回传） | 否 | 只给 phase + message；或行号偏移提示人工核对 |
| `console.*`（脚本自身，执行期内） | ✅ 包裹 world 内包装 | ✅ 同左 | 无新权限 | S | 仅 `USER_SCRIPT` world 的 `console`（脚本可感知）；页面主世界不受影响 | 否 | 仅 DevTools 人工查看 |
| `console.*`（页面主世界） | ⚠️ `debugger` + CDP（新权限、提示条）或 MAIN 包装（改页面、CSP） | ❌ 无 `debugger` API；MAIN 包装同样受限 | Chrome `"debugger"`（可选档） | M | MAIN 包装会改页面 `window.console` | 否（CDP 不改页面） | 只抓脚本自身 console；页面日志由用户在 DevTools 看 |
| 阶段时序（开页/加载/断言/主体/关页） | ✅ 引擎打点 + 包裹 `performance.now`；加载精度受 50 ms 轮询限制 | ✅ 同左 | 无新权限（`webNavigation` 已有） | S | 否 | 否 | 仅 `durationMs` + `visibilityState` |
| 选择器未命中 | ✅ world 内包装查询原型，只记录未命中 | ✅ 同左（Xray 行为待测） | 无新权限 | S | 仅 `USER_SCRIPT` world 内；页面主世界不可见 | 否 | 失败时 DOM 摘要 + 人工看断言 |
| 失败 DOM 摘要 | ✅ `scripting.executeScript`（ISOLATED，只读；JSON 结果；无 `error` 字段→自带 try/catch） | ✅（structured clone，含 `error`） | 现有 `scripting` + `<all_urls>` | S–M | 否（只读隔离注入，不写 DOM） | 否（仍在关页前完成，页面最终关闭） | 仅标题/URL/readyState |
| 失败截图 | ⚠️ 仅当临时页是活动页（`captureVisibleTab`）；或 `debugger` + CDP 取后台页（新权限） | ⚠️ 仅当临时页是活动页（Firefox 无 debugger） | 现有权限（`<all_urls>`）；CDP 需 `"debugger"` | S（截图本身）；M（CDP） | 前台化会抢焦点（只在已是活动页时无影响） | 不破坏「最终关页」；后台页需切前台才可截则改变可见性语义 | 不截图，改 DOM 摘要 |
| 页面元素点选（当前页） | ⚠️ 技术可行；需显式开发会话 | ⚠️ 同左（closed shadow 用 `element.openOrClosedShadowRoot`；其余同 Chrome） | 无新权限；越 ADR-0003 边界 | M–L | 是：注入浮层 DOM、监听/拦截事件（页面可探测；无法保证页面捕获监听不触发） | 是：不属于临时页模型，需独立会话授权 | 不注入：DevTools 手动取选择器 / 只读 DOM 摘要 |
| iframe / shadow DOM 遍历（点选或摘要） | ✅ `allFrames` 跨域 http(s) 帧；open 直接读，closed 用 `chrome.dom.openOrClosedShadowRoot`（Chrome 88+） | ✅ `allFrames`；closed 用 `element.openOrClosedShadowRoot`（Fx 63+，BCD）；`browser.dom` namespace 不支持 | 现有权限 | M（帧/影子路径与选择器生成） | 点选会；摘要只读 | 仅摘要不触碰 | 只遍历顶层 + open shadow |
| 当前页 / 任意 URL 通过 `invoke` 打开 | ❌ 设计不允许（无 tab、`@entry` + `@match` 约束） | ❌ 同左 | 不适用 | — | — | 若放开即违反 ADR-0003 | 用 `@entry` 同 URL 重开临时页；当前页走显式会话 |
| 诊断写入调用记录 | ❌ 不建议 | ❌ 同左 | 不适用 | — | 否 | 否（但违反 ADR-0010 隐私/容量边界） | 仅本次返回/内存；用户显式导出时另存（#21） |

## 4. 推荐路径与分层落地

### 4.1 第一层：调试运行的内置诊断（无新权限、无页面暴露，可先做）
- 包裹内：错误 `{phase, name, message, stack}`、断言/主体耗时、`visibilityState`、脚本自身 `console` 缓冲（条目与字节封顶）、选择器未命中记录（debug 开关开启时）；全部先在页面内转成可序列化摘要，沿现有 `__agsEnvelope` 的调试扩展字段回传（或作为结果旁的诊断对象，不动成功返回值）。
- 引擎内：阶段时间戳（收到/开页/加载完成/URL 复核/注入/执行结算/关页），`waitForLoad` 可加 `webNavigation` 提交/完成时刻作参考；`@visible` 与 `visibilityState` 写进诊断；诊断只存在本次调用内存/结果里，不写调用记录。
- 行号映射：包裹前缀行数运行时计算；`//# sourceURL` 作为可选项，默认不依赖；语法错误走兜底文本。
- 仿真：这些都不改页面主世界，也不改「执行后关页」。

### 4.2 第二层：失败时只读摘要 + 条件截图
- 失败（`SCRIPT_ERROR` / `PAGE_INCOMPATIBLE` / `TIMEOUT` 等，页面仍存在且在关闭前）时，后台 `scripting.executeScript` 注入纯读摘要函数；在扩展内按 #18 规则脱敏、截断后再进结果/界面。
- 截图只在 `tabs.query({active:true, windowId})` 确认临时页仍是活动页时做，一次一张、限速 2/s、体积封顶；否则跳过并标 `screenshot: 'skipped-not-active'`。
- 后台页截图/页面主世界日志若确有必要，单列为 Chrome-only 的可选 `"debugger"` 增强档，默认关闭，开启前明示权限警告与全局调试提示条；Firefox 明确不支持，文档写清。

### 4.3 第三层：独立开发会话（#17）里的页面侦察
- 元素点选、当前页 DOM 摘要、对当前页的只读采集：由用户显式开启、限时、可见、可一键取消的会话承载；不接入 `invoke`、不写调用记录、不自动把页面原文交 Agent（结构化摘要经 #18 脱敏）。
- iframe/shadow 遍历在注入的 content script（隔离世界，可用 `dom` API）里做；结果标注 closed shadow 段是「脚本运行时不可达，仅作定位说明」；iframe 内跨域只读由 `allFrames` 各自注入、各自上报。
- 浮层/事件拦截如实告知副作用；提供「零注入」降级（人工用 DevTools 取选择器）。

### 4.4 明确不建议
- 用 source map 映射运行时 `Error.stack`（浏览器不做，DevTools 面板映射是另一回事）。
- 在 `MAIN` world 长期包装页面 `console` 或 DOM 原型。
- 后台临时页调 `captureVisibleTab`（会截用户当前页）；为截图把后台临时页切到前台（抢焦点、改变 `@visible` 语义）。
- 把 stack/console/DOM 摘要/截图写入调用记录或宿主持久文件（违反 ADR-0010 与地图脱敏基线）。
- 通过放宽 `@match` scheme 或增加 tab 参数来「调试当前页」。

## 5. 待原型实测清单（按优先级）

1. **栈格式与映射**：Chrome/Firefox 下 `userScripts.execute` 注入多行包裹代码后，`Error.stack` 的原始格式；在包裹末尾追加 `//# sourceURL=agentscript://debug.js` 是否改变栈里的文件名；同步抛错、async 拒绝、断言抛错三处按偏移公式映射到的源行是否准确（含首行）；`Error.prepareStackTrace` 在 Chrome 的隔离世界是否可用。
2. **语法错误形态**：脚本体含语法错误时，Chrome/Firefox 的 `userScripts.execute` 是 reject 还是返回 `InjectionResult.error`，`error` 文本是否含行号/列号；捕获后能否稳定映射。
3. **console 包装**：在 `USER_SCRIPT` world 替换 `console.log` 是否拦截到脚本调用、是否影响同页 `ISOLATED`/`MAIN` world 的 console；脚本运行结束后的异步 `console`/未捕获异常（世界内 `error`/`unhandledrejection` 监听）是否还能被监听到；`configureWorld({messaging:true})` 是否在本扩展当前配置下可用（若走实时流）。
4. **DOM 摘要注入**：`scripting.executeScript` 在 `USER_SCRIPT` 执行失败后、关页前对同一 tabId 注入是否稳定；`allFrames:true` 是否覆盖 `about:blank`/`srcdoc`/`data:`/`blob:` 帧；`chrome.dom.openOrClosedShadowRoot` 与 Firefox `element.openOrClosedShadowRoot` 在 `ISOLATED` 注入函数里是否可用（Firefox 用特性检测兜底）。
5. **截图**：`@visible true` 时临时页是否始终是 `tabs.query({active:true})` 的活动页（用户切走后核对逻辑）；非聚焦窗口、最小化窗口下 `captureVisibleTab` 的行为；`captureVisibleTab` 引用的权限检查在已装版本上是否只需 `<all_urls>`；Chrome `debugger` 对后台 tab `Page.captureScreenshot` 是否成功（仅评估用）。
6. **点选**：`scripting.executeScript({allFrames:true})` 注入跨域 iframe 的表现；`composedPath()[0]` 与 `openOrClosedShadowRoot` 取 closed 根是否可行；页面已有 `window` 捕获监听时点击拦截能否生效；浮层在高 z-index 页面是否可见/被页面 CSS 影响。
7. **后台节流基线**：当前 Chrome/Firefox 后台临时页里 `setTimeout(0)/setTimeout(1000)` 与 `requestAnimationFrame` 的实际表现，供时序报告标注。

## 6. 确定度与未核实项

- **高（代码/官方文档）**：引擎阶段、错误只回传 message、哨兵映射、`userScripts.execute` 的 `InjectionResult` 字段（`error`/`result` 互斥）、Firefox `scripting.executeScript` 填 `error` 而 Chrome 不填、`captureVisibleTab` 针对活动标签页与 `<all_urls>`/`activeTab` 权限及 2 次/秒上限、Chrome `debugger` 的权限/提示条/可用 CDP 域与 Firefox 不实现（Bug 1241448）、`dom.openOrClosedShadowRoot`（Chrome 88+/Firefox 用元素属性）、`USER_SCRIPT` world 不可见且无扩展 API、`MAIN` world 受页面 CSP 约束、后台页定时器节流与 rAF 暂停、V8 `prepareStackTrace` 专有。
- **推断（需原型确认）**：在 `USER_SCRIPT` world 包装 `console`/查询原型不影响页面主世界（由隔离世界模型推出，Firefox Xray 需实测）；`//# sourceURL` 对 `userScripts.execute` 的 `code` 生效；后台/最小化窗口截图行为；Chrome `debugger` 对后台 tab 截图；`allFrames` 对 `about:`/`data:` 等帧的覆盖；点选事件拦截的边界；`waitForLoad` 时序量化误差（50–100 ms 为由代码推理，非实测分布）。
- **本轮未做**：未在真实浏览器里跑原型；未改任何产品代码；未新增权限。

## 7. 一手出处与仓库锚点

**平台文档 / 一手来源**
- [Chrome userScripts API（execute / InjectionResult / configureWorld / messaging）](https://developer.chrome.com/docs/extensions/reference/api/userScripts)
- [MDN userScripts（Firefox MV3；world 隔离、消息、权限）](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/userScripts)
- [MDN userScripts.execute()](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/userScripts/execute)
- [Chrome scripting API（executeScript / InjectionTarget / allFrames）](https://developer.chrome.com/docs/extensions/reference/api/scripting)
- [MDN scripting.executeScript()（InjectionResult.error、结果克隆规则、crbug 1271527）](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/scripting/executeScript)
- [Chrome Content scripts（隔离世界、CSP、all_frames、match_origin_as_fallback）](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts)
- [Chrome tabs API（captureVisibleTab、create/update active、MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND）](https://developer.chrome.com/docs/extensions/reference/api/tabs)
- [MDN tabs.captureVisibleTab()（Firefox）](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/tabs/captureVisibleTab)
- [Chrome debugger API（debugger 权限、提示条、可用 CDP 域、限制）](https://developer.chrome.com/docs/extensions/reference/api/debugger)
- [Mozilla Bug 1241448：Support chrome.debugger（RESOLVED WONTFIX）](https://bugzilla.mozilla.org/show_bug.cgi?id=1241448)
- [Chrome dom API（openOrClosedShadowRoot）](https://developer.chrome.com/docs/extensions/reference/api/dom)
- [MDN dom.openOrClosedShadowRoot()（Firefox 用 element.openOrClosedShadowRoot）](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/dom/openOrClosedShadowRoot)
- [MDN Page Visibility API（rAF 暂停、后台定时器节流）](https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API)
- [Chrome 博客：Heavy throttling of chained JS timers beginning in Chrome 88](https://developer.chrome.com/blog/timer-throttling-in-chrome-88)
- [MDN Error.prototype.stack（V8/SpiderMonkey 格式、非标准、Firefox 支持 `//# sourceURL`）](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error/stack)
- [V8 Stack trace API（prepareStackTrace/CallSite、默认 10 帧、仅 V8）](https://v8.dev/docs/stack-trace-api)
- [Chrome DevTools：source maps 与 `#sourceURL` 命名 eval 代码](https://developer.chrome.com/docs/devtools/javascript/source-maps)
- [mdn/browser-compat-data：webextensions/api/dom.json（dom namespace Firefox 不支持、element.openOrClosedShadowRoot Fx 63+）](https://github.com/mdn/browser-compat-data/blob/main/webextensions/api/dom.json)

**仓库锚点**
- `packages/extension/src/engine.js`：阶段 `:29-147`；开页 `:65-66`；URL 复核 `:78-84`；注入 `:86-102`；包裹/错误串 `:149-221`（错误压缩 `:214-216`）；`failDetail` `:224-247`；`navigationGuard` `:300-306`；`networkGuard` `:314-472`；`waitForLoad` `:480-503`；`watchNavigation` `:515-534`；取消/终止 `:566-590`；孤儿账本 `:595-630`。
- `packages/extension/src/background.js`：调用记录唯一入口 `:50-51`；通道/引擎 `:54-72`；保活 alarm `:82-92`；`tabs.onUpdated` 直达安装检测 `:140-186`；只读探针注入 `:162-172`；安装横幅注入 `:209-275`。
- `packages/extension/src/invocation-log.js`：字段顺序 `:27`；`begin` `:59-85`；`settle`（追加 `durationMs`）`:133-149`。
- `packages/extension/src/channel.js`：`invocationLog.begin` `:478-490`；`settleInvocation`/`sendResult`/`sendError` `:492-506`。
- `packages/core/src/index.js`：`@match` scheme 限制 `:210-248`；`renderEntry` `encodeURIComponent` `:322-324`；`checkInvocation` `:419-428`；body 提取 `:144`。
- `packages/extension/src/manifest.chrome.json`（`:13-14`）、`manifest.firefox.json`（`:13-15`，`userScripts` 为 optional）。
- `docs/adr/0003-ephemeral-page-execution.md`、`0005-csp-safe-core-no-eval.md`、`0006-approval-is-an-event-not-a-state.md`、`0010-invocation-log-lives-in-executor.md`、`0016-execution-navigation-by-commit-events.md`、`0018-compatibility-assertion.md`、`0019-version-compatibility-by-major-minor.md`、`0020-cancel-invocation-and-host-session-grace.md`、`0021-script-network-boundary-and-method-whitelist.md`。
- `docs/user-guide.md:416-430`（已知边界：后台节流 1 秒级、`@visible`、无 MAIN world）；`skills/agentscript/references/script.md:122-136`（错误写法、断言、后台节流）；`PRIVACY.md`（诊断数据脱敏基线）。
