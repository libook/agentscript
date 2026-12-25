# 可强制安全边界的技术可行性核查（issue #4）

- 仓库：`libook/agentscript`，基线 `master` @ `f3250a1`（0.7.4）；日期：2026-12-25。
- 方法：逐项对照仓库代码/ADR 与浏览器、规范一手资料；只评估技术可行性，不做采纳决策，不改代码。
- 图例：**可强制**＝不依赖作者/Agent 配合、调用方绕不过；**部分可强制**＝机制中一段是机械的，另一段只能提示；**不可强制**＝只能靠作者自述或调用方自觉。
- `readOnlyHint` / `consequentialHint` / `untrustedContentHint` 沿用 issue 命名。它们是 MCP/WebMCP 风格**注解（hint）**：MCP 规范要求客户端「MUST consider tool annotations to be untrusted unless they come from trusted servers」；WebMCP 草案对应的 `effect hint`/`output trust hint` 也只是提示（草案字段名仍在变，见文末）。

## 0. 现有基线

- **信任模型**：代码只经用户批准进入执行器，调用通道只有「能力名 + JSON 参数」（ADR-0001）；批准是安装时的事件（ADR-0006）；ADR-0004 已否决「运行时无法强制的声明」。
- **执行**：每次调用开临时页、在 `USER_SCRIPT` world 注入、结束关页（`packages/extension/src/engine.js:64`、`:91-95`、`:128-130`；ADR-0003）。该 world 与页面 JS 隔离、豁免页面 CSP，但共享同一 DOM 与同源 Cookie/存储（Chrome/MDN `userScripts` 文档）。
- **边界**：`@match`/`@exclude` 四道检查（安装探针、调用前、注入前、`navigationGuard`；`core/src/index.js:127-142`、`:419-428`；`engine.js:44`、`:75-81`、`:239-245`）。`@methods` 默认 `GET, HEAD`（`core/src/index.js:74-88`、`:186-187`）；页面内包装 `fetch`/XHR/`sendBeacon`/`WebSocket`/`EventSource`/表单提交（`engine.js:253-411`），越界→`PERMISSION_DENIED`（`:221-225`）。ADR-0021 自述**不是安全沙箱**：挡不住 `img.src`、动态 `<script>`、Worker 等。
- **状态机**：宿主排队/并发/`timeout*1000+15s` 计时器（`crates/host/src/state.rs:1103-1194`、`:1177-1183`），超时 `finish(TIMEOUT)` 后发 `cancel`（`:1077-1086`）；取消是硬终止（ADR-0020；`state.rs:1249-1300`；`engine.js:500-523`）。扩展 deadline 在开页前算，加载与执行共享 `@timeout`（`engine.js:61`）；会话宽限见 `channel.js:254-274`、`:367-377`。
- **结果**：必须可 JSON 序列化且 ≤1 MiB（`engine.js:113-117`、`protocol.js:3`；宿主复检 `state.rs:931-937`）。调用记录不记出参、只记 `resultBytes`（ADR-0010；`invocation-log.js:27`）；但结果会在扩展 `storage.local` 的 `outbox` 短暂暂存以便重连补交（`channel.js:486-498`），别宣传成「出参从不落盘」。
- **扩展面**：权限仅 `tabs, storage, alarms, userScripts, scripting, webNavigation`（`manifest.chrome.json:13`）；无 `externally_connectable`、无 `notifications`；从未 `configureWorld({messaging:true})`，脚本 world 默认无消息 API（Chrome 文档：`messaging` 默认 `false`）。Chrome SW 30s 空闲卸载、单事件 5 分钟上限、WebSocket 收发重置空闲；Firefox MV3 是非持久事件页（MDN）。
- **发现**：`list` 只给 `{id, description}`，`describe`/`--full` 给契约，搜索为 id+description 的 AND 子串（ADR-0014；`daemon.rs:60-135`）。仓库**没有** MCP 适配代码。

---

## 1. 只读声明（`readOnlyHint`）

**结论：不可强制**（作为「脚本只读」的安全属性）。**部分可强制**的只有窄事实：「脚本自己直接发出的请求方法都在批准时展示的 `@methods` 内且同源」。批准卡片已按事实口径展示（`options.js:663-681`：写方法警告 / 「仅读取：只允许 GET, HEAD 请求」）。把它升级为「只读能力」是提示性滑坡，重演 ADR-0004 否决的虚假安全感。

**能拦的**：`@methods` 默认 `GET, HEAD`，声明即完整白名单（`core/src/index.js:74-88`）；脚本在自己 world 里直接调 `fetch`/`XHR.open`/`sendBeacon`/`WebSocket`/`EventSource`/`form.submit()`/`requestSubmit()`，跨域或未声明方法在发出前被拒（`engine.js:290-404`）。`@methods ∩ {POST,PUT,PATCH,DELETE}` 为空可由 `options.js:663` 的 `WRITE_METHODS` 机械算出，无需作者配合。

**拦不住的（为什么不能叫只读）**：
1. **页面 MAIN world 的副作用**：脚本点按钮/改表单后，页面自己的 JS 发任意请求，完全不经过 `USER_SCRIPT` world 守卫。仓库自己的 `examples/submit-note.agent.js` 就是只点页面提交按钮；若按钮 `click` 处理器直接调页面 `fetch`，守卫看不到。`@methods` 只有 `GET, HEAD` 也能产生 POST 写入。
2. **同源 GET 不是只读**：`/logout`、`/delete?id=…` 之类；`img`/`script`/`link`/`iframe` 等 DOM 资源可发 GET 作信标（ADR-0021 已列）；`Worker`/`importScripts` 有独立全局，绕过 world 内的函数包装。
3. **DOM 写/存储/导航无法穷举拦截**：`textContent`/`innerHTML`/`value`/`appendChild`/`insertAdjacentHTML`/`setAttribute`/`style`/`Range`/`execCommand`、`history.pushState`、`location` 赋值、`localStorage`/`IndexedDB`/`Cache`/`document.cookie`、剪贴板等数百入口，还有 `cloneNode`/`adoptNode`/`DOMParser` 组合；页面框架会响应输入/焦点调接口。`MutationObserver` 只能事后发现；Proxy/patch 封不完整且易破坏页面脚本，也不能回滚。
4. **已发生动作不可撤销**：超时/取消只关页（ADR-0020）。
5. 不确定：同源 `iframe.contentWindow`、新开窗口能否拿到页面原始 `fetch` 未实测，按残余旁路看待。

**成本**：只做「方法全为读类」展示派生：`core`/`store.capabilitySummaries`/批准卡片文案/`skill` 小改，无协议与脚本格式变更；风险是把它当安全承诺，与 ADR-0004 冲突。真做只读执行模式需另一套受限 API 面或离线 DOM 快照（失去动态页/登录态/交互），等于两个产品，ADR-0004 已记否决理由，不是当前 world 能「拦出来」的。

---

## 2. 重大副作用声明确认（`consequentialHint`）

**结论：调用时「未经人工确认就不执行」的闸门可以强制；「哪些调用算重大」不可强制。** 只有触发条件交给**用户**（每脚本/全局开关）时闸门才机械成立；作者注记或从 `@methods` 推导都只能覆盖一部分并会误报。

**现状与约束**：唯一的人类在场点是安装批准卡片（ADR-0006；`options.js:632-778`），运行期没有确认 UI 与通知权限。确认**不能放 CLI**（宿主与 Agent 同账户同权限，ADR-0010，Agent 可自己按掉），也**不能放临时页 DOM**（页面可伪造），必须由 `chrome-extension://` 自己的页面展示。防伪造基础现成：manifest 无 `externally_connectable`，网页不能向扩展发消息（Chrome 消息文档）；`USER_SCRIPT` world 默认 `messaging:false`，脚本拿不到 `runtime.sendMessage`；扩展页→background 的 `runtime.sendMessage` 只认自身页面；再加一次性 nonce 即可挡住 Agent/页面/脚本伪造确认。

**机制（门放在扩展、开页之前）**：
1. 触发点：`engine.handleInvoke` 的 `checkInvocation` 之后、`tabs.create` 之前（`engine.js:44-64`）。未确认时**不开临时页、不注入**——脚本根本到不了页面，闸门不是文案。
2. 待确认记录落 `storage.local`（`pendingConfirm`）：invocation id、能力 id/名称/版本、扩展实际收到的 `params`、入口 URL origin、`@methods`/`@exclude` 摘要、一次性 nonce、时间。必须落盘：SW 随时可能被卸载（Chrome 30s 空闲规则），不能只放 `this.active`/全局变量。
3. 展示：background 用 `tabs.create({url: chrome.runtime.getURL('confirm.html#'+id), active:true})` 打开扩展确认页（`tabs` 权限已有），用 `textContent` 渲染。系统通知需新增 `notifications` 权限（Chrome 文档），会改变商店权限提示与 `manifest.test.js` 护栏。
4. 决策：确认页发 `{id, nonce, approve}`；background 校验 `sender.url` 是自身扩展页、nonce 与存储一致、未消费，单次消费。关页/`tabs.onRemoved`/超时一律按拒绝。
5. 结果：approve 走现有开页→注入→执行；拒绝/超时以「未执行」结算（新码如 `INVOCATION_DECLINED`，或 `INVOCATION_CANCELLED` + message「调用未执行，用户拒绝确认」）。

**超时/取消状态机影响**：宿主在 `pump_queue` 派发时立即起 `@timeout+15s` 定时器（`state.rs:1177-1183`），到期 `TIMEOUT` 并 `cancel`；默认 30s 下等用户确认必然先超时。要么**改协议**：扩展进入确认时通知宿主（如 `invoke_confirming`），宿主改起独立确认超时（60–120s）、`tasks` 增加 `awaiting_confirmation`，拒绝回 `invoke_error`（改 `protocol.rs`、`state.rs` 的 `Pending`/`list_tasks`、`channel.js`、`engine.js`、`background.js`；按 ADR-0019 升 minor）；要么把等待算进 `@timeout`（不可用）；放宿主排队层又绕不开扩展展示。确认阶段尚无 tabId，`engine.cancel` 的 `record` 需提前登记（`engine.js:55-58`、`:500-523`；`finally` 已用 `tabId != null` 保护关页 `:128-130`）；清空排队不碰执行中（ADR-0020）。**SW 挂起是最大工程风险**：等待期间通常无 WS 流量（WebSocket 收发才重置空闲计时；`alarms` 每 0.4 分钟唤醒但 Chrome 120 起最小 30s，且现有 alarm 只做重连检查 `background.js:84-91`），`this.active` 与待确认状态会丢，必须落盘重建或在等待期加心跳（又一项协议改动）。

**「哪些算重大」为何强制不了**：作者注解（`consequentialHint`/`@confirm`）会漏写——Agent 自己写 `.agent.js` 交用户批准；从 `@methods` 推导会漏掉「只点按钮让页面自己 POST」的脚本，又会误报「用 POST 做查询」的只读脚本，误报即确认疲劳。可强制的形态只能由用户决定：批准卡片/脚本行勾「每次调用前确认」（存进脚本记录，类 `enabled`，覆盖安装保留，旧记录缺省 `false`），或全局设置「含写方法的脚本每次确认」。

**成本与风险**：改动面为协议+`state.rs` 计时器/状态+`channel`/`background`/`engine`+确认页与双语 locale+`store` 开关+`skill` 处置+测试，**中–大**。开关默认关则零破坏；默认对写方法开启则存量写脚本调用都多一步人工（需 CHANGELOG 与可关）。产品风险：无人值守卡住/超时、与 skill 里 Agent 对话确认形成双确认、并发 4 时多个确认页、随手点过失去意义、SW 挂起偶发失败、误关确认页=拒绝。

---

## 3. 不可信内容隔离（`untrustedContentHint`）

**结论：不可强制**「LLM 把结果当数据而非指令」的语义隔离；**部分可强制**结构化边界：合法 JSON、≤1 MiB、可标注出处、形状可校验、调用记录不落出参。

**现有保证**：返回值必须可 JSON 序列化（`engine.js:113-114`）、UTF-8 字节 ≤1 MiB（`:115-117`、`protocol.js:3`；宿主复检 `state.rs:931-937`）；经 WS JSON 归一化（丢 `undefined`/函数等）。调用记录只有 `resultBytes` 没有出参（`invocation-log.js:27`；ADR-0010），参数 2KB 截断、可 redact（`:88-95`），记录由执行器写、脚本/Agent 改不了（ADR-0010）。`outbox` 暂存见第 0 节。

**可加的结构化边界（能强制，但不是隔离）**：
1. **执行器生成的出处信封**：CLI 顶层加 `"meta": {"untrusted": true, "capability", "version", "origin"}`（不包进 `result`），由扩展/宿主按实际入口生成，脚本字段无法冒充。需 `engine.js`→`channel.js`→`state.rs`→CLI 传递；新增字段，老消费者忽略未知键即可，`skill` 同步更新。
2. **形状/长度约束**：第 4 项的 `returns` 校验与单字段 `maxLength` 可限字段集与文本长度，缩小注入面与 token；不保证内容无指令。
3. **确定性字符清洗**：剔除/转义 C0/C1 控制字符、bidi 控制符，降低终端/日志欺骗；JSON 序列化已转义控制字符。会误伤多行/组合字符/正常 Unicode，且对自然语言指令无效。
4. **消费侧提示**：skill 写明「页面文本一律当数据」，只是提示。

**保证不了**：只要模型读到网页文字，就没有技术边界阻止它当指令（提示注入）；`untrustedContentHint` 恒真且不可验证——结果几乎全来自任意页面 DOM/接口，作者无权替页面声明可信；无法阻止 Agent 把结果写文件、转发或作为参数传给下一个能力（进了调用记录）；无法在不丢信息的前提下判定/清洗有害内容。MCP 规范也只说客户端 SHOULD 校验结果后再交给 LLM，是建议不是保证。

**成本**：出处信封小–中（`engine.js`/`channel.js`/协议/`state.rs`/CLI/测试/skill）；清洗实现小但误伤风险中；语义隔离无实现路径。可交付的只有 provenance + 形状约束 + 不记出参，文案一律说「所有页面结果默认不可信」。

---

## 4. `outputSchema`（`returns` 运行期校验 / 投影）

**结论：运行期校验可强制**，是 6 项中最接近现成的。`returns` 已在契约与审批里（`core/src/index.js:113`、`:161`；`options.js:706`；宿主 `full_view` 发 `contract`，`daemon.rs:73-101`），只缺执行时校验。**投影可行但语义更差、兼容风险更高**，不建议与校验捆绑。

**为什么容易**：安装期只做 `returns` 形状检查（`assertSchemaShape`，`core/src/index.js:338-391`）；入参有 `validateParams`/`checkInvocation`（`:404-428`）；出参只查可序列化与 1 MiB（`engine.js:113-117`）。`@agentscript/core` 已依赖 `@cfworker/json-schema`（纯解释执行、不需要 `eval`/`new Function`，支持 draft 4/7/2019-09/2020-12；README 明示为无代码生成环境设计）；仓库注释记录 Ajv 因 MV3 CSP 不可用（`core/src/index.js:328-330`），`core/test/csp.test.js` 守住这条线。扩展 `background` 已打包 core，**零新依赖、零新权限**。

**实现**：
1. `core/src/index.js` 新增 `validateReturns(schema, value)`（复用 `Validator`、`formatValidationError`，短路取前几条错误，保留 JSON pointer）；`csp.test.js` 补覆盖。
2. `engine.js` 在 `JSON.stringify` 与 1 MiB 检查**之后**（先挡超大结果），对 `JSON.parse(json)` 校验——即调用方实际收到的归一化值（`undefined`/函数/NaN 已被 `stringify` 处理，`value ?? null` 的 null 也校验）。schema 取 `script.contract?.returns ?? parsed.contract.returns`（`wrapScript` 每次都重新 `parseScript`，`engine.js:143`；旧记录缺 `contract` 时以源码为准）。
3. 放扩展而非宿主：执行器是脚本与契约权威（ADR-0001）；宿主 Cargo 依赖没有 JSON Schema 校验器（`crates/host/Cargo.toml`），加一份会语义漂移。宿主 `handle_result` 继续只做大小复检（`state.rs:922-940`）。
4. **失败语义**：建议新增错误码（候选 `OUTPUT_INVALID`），不复用 `SCRIPT_ERROR`——归因与 Agent 行动不同：脚本/页面数据不符合已批准契约，重试无用。同步面：`protocol.rs:22-40`、`error-text.js` 的 `TEXT_KEYS`/`NEXT_STEP_KEYS`（`error-text.test.js` 会扫 core/host 源码，漏映射即红）、`_locales/zh_CN` 与 `_locales/en`、`skill/references/call.md`、`CHANGELOG`。宿主 `handle_invoke_error` 原样透传 code（`state.rs:942-960`），新扩展+旧宿主不崩但旧端无本地化文案；按 ADR-0019 随 minor 同步发。message 给指针与原因（如 `/items/0/title Expected string`），不回传原值。想少改协议可先复用 `SCRIPT_ERROR`，代价是丢可操作性。

**投影**：只有纯 `properties`（+ `items` + 嵌套 object）的 schema 能定义唯一白名单；遇 `anyOf`/`oneOf`/`allOf`/`$ref`/`patternProperties`/非布尔 `additionalProperties` 无唯一语义，只能拒绝投影或仅顶层裁剪。语义破坏：作者漏声明字段变成**静默丢数据**，Agent 拿到看似成功的残缺结果；校验则是显式失败，符合仓库偏好（`URL_MISMATCH`/`PERMISSION_DENIED`/`EXECUTOR_OFFLINE` 的显式语义）。安全收益有限：保留字段仍来自不可信页面（第 3 项）。要省 token，优先校验 + 作者写准 `returns` + 脚本只返回必要字段（skill 已要求）。

**兼容与风险**：声明了 `returns` 而实际返回不符的存量脚本会从 `ok:true` 变失败——可选字段类型漂移、`undefined` 被 `stringify` 丢掉致 `required` 缺失、`Date` 序列化成字符串而 schema 写 `integer`、`additionalProperties:false` 多一个调试字段、`format` 是否断言等。安装期无法执行脚本，没法提前发现；示例 8 个脚本静态看自洽，用户脚本无法枚举。这是**产品决策**：推荐默认严格并随 minor 发布 + CHANGELOG/错误文案；或按脚本 opt-in / 仅新批准脚本严格（不一致、解释成本高）；不建议「校验但不失败」的警告态（协议无警告通道，结果仍被当可信）。**性能**：`@cfworker` 解释执行（README 自称非最快）；1 MiB 结果 + 深 schema + 作者 `pattern` 回溯可能占用 SW CPU 较久（单事件 5 分钟上限）；建议先大小检查、限错误条数、评估校验耗时上限；**未做基准（不确定）**。

**成本**：core+测试、`engine.js`+`engine.test.js`（符合/不符/未声明/旧记录无 `contract`/超大先拒）、错误码与 locale、`protocol.rs`、skill、CHANGELOG；校验**小–中**，含投影与迁移策略则中。风险是误伤存量脚本与 schema 语义差异。

---

## 5. `AbortSignal`

**结论：部分可强制（协作式，可行）**。硬终止已由关页保证（ADR-0020）；`AbortSignal` 只是脚本可自愿观察的信号，无法强制脚本响应，也不能把执行中取消变成可回滚。收益是「超时前收手」与取消在途 `fetch`，不是安全边界。

**现状**：超时/取消/会话丢失都是硬终止：宿主超时 `finish(TIMEOUT)` 后发 `cancel`（`state.rs:1077-1086`）；用户取消等执行器以 `INVOCATION_CANCELLED` 结算（`state.rs:1249-1300`、`channel.js:367-377`）；扩展 `cancel` 清定时器/导航监听并在 `finally` 关页（`engine.js:500-523`、`:124-135`）。`wrapScript` 只传 `params`（`engine.js:186-202`），脚本没有中止点。

**实现**：`run(params, { signal })`（对象形态同），标准 `AbortSignal`：`aborted`/`reason`/`abort` 事件/`throwIfAborted()`，可直接传给 `fetch(url,{signal})`（MDN：abort 后以 `AbortError` 拒绝，读 body 前 abort 亦然；`AbortSignal.timeout` 的 reason 是 `TimeoutError`）。旧脚本只声明一个参数，多传第二参数被忽略——**解析器与旧脚本零改动**。信号来源：包裹脚本内建 `AbortController`，按剩余预算触发：`wrapScript(script, params, remainingMs)`（现签名 `engine.js:139`），调用处注入 `Math.max(0, deadline - Date.now())`，用 `AbortSignal.timeout(remaining)` 或 `setTimeout(()=>controller.abort(new DOMException('timeout','TimeoutError')), remaining)`；与 `assertCompatible` 共享 `@timeout`。`assertCompatible` 建议不收第二参数（保持只读轻量，超时仍 `TIMEOUT` 非 `PAGE_INCOMPATIBLE`，见 `engine.test.js:534`）。
**要有协作宽限**：后台标签页定时器被节流（Chrome 文档：隐藏页每秒检查；隐藏 >5 分钟且链式 ≥5 次且静音时每分钟一次），SW 的硬超时往往先到并关页，页面 abort 回调来不及跑。建议引擎在 deadline 后留 300–1000ms 短宽限让页面 abort 触发再关页，**结果仍按 `TIMEOUT` 结算**（宽限内提前返回不得变 `ok`）；宿主计时器有 +15s 余量，代价是 `TIMEOUT` 略慢、`engine.js` 多一段过渡与竞态判定（以 deadline 判，不看脚本是否 resolved）。不做宽限而按「剩余−提前量」提前 abort 会静默缩短有效超时且受节流影响，不推荐。**用户取消/会话丢失不加宽限**：继续立即关页（ADR-0020 已否决把优雅中止当保证；取消确认窗口只有 5s，`protocol.rs:17`），文档如实写「只有时间预算耗尽会触发 signal；取消是硬关闭」。

**能避免/避免不了**：能——循环/多步脚本在预算将尽时检查 `signal.aborted` 避免再点提交/发写请求，传 signal 给 `fetch` 取消未完成请求，捕获后只做只读收尾。不能——已发出的写请求、已触发的页面事件与 MAIN world 网络（同第 1 项）、不观察 signal 的脚本、超时前已发生的部分写入；`TIMEOUT` 仍不表示什么都没发生（调用记录仍是 `TIMEOUT`，需人工核对）。

**兼容与成本**：脚本格式仅追加可选第二参数；新脚本若写 `run(params, { signal })` 解构，在旧扩展（只传一个参数）上会 `TypeError`→`SCRIPT_ERROR`，文档建议 `run(params, ctx = {}) { const { signal } = ctx; }` 或注明所需扩展版本。无协议/宿主改动；实现集中在 `engine.js` 的 `wrapScript` 与调用处，`engine.test.js` 补用例（signal 存在、预算耗尽 aborted、旧脚本不受影响、宽限期返回仍 TIMEOUT），后台节流需浏览器实测。**成本小，风险低–中**：主要是叙事风险（被误当可安全取消）与隐藏页 signal 时机不稳（单测覆盖不到）。

---

## 6. 工具预算与动态加载

**结论：可行，但不是强制边界，当前也非必需。** 渐进发现已存在并覆盖主要上下文收益；动态加载只在新增**内部 MCP 适配层**时成为问题，代价在适配层与会话状态，且与 ADR-0014 的部分取舍冲突。无论是否动态加载都改变不了「Agent 能调用哪些已安装脚本」——清单只是可见性/上下文优化，把「不加载某工具=不能调用」当安全边界是错的：仍可直接 `agentscript run <id>`。

**现状**：宿主实时查询能力，`list` 只投影 `{id, description}`（`daemon.rs:60-72`、`:296-315`），`describe`/`--full` 才返回契约（`:73-101`、`:317-338`），搜索为 id+description 的 AND 子串（`:115-135`）。扩展摘要含 `matches`（`store.js:94-105`），但宿主视图有意不含 `matches`/`@exclude`/`@methods`（ADR-0014/0021）。ADR-0014 实测：8 个示例全量 5.3 KB、平均 665 B/条（契约占一半），100 条约 65 KB≈1.6 万 token；改默认后 100 条约 12 KB。仓库无 MCP 代码/依赖；取向是面客仍为 skill/CLI，MCP 只作内部层。MCP 规范（2025-06-18）：`tools/list` 全量返回（可 cursor 分页），工具含 `name`/`description`/`inputSchema`/可选 `outputSchema`/`annotations`；可声明 `listChanged` 并发 `notifications/tools/list_changed`；annotations 不可信除非来自可信服务器；建议客户端对敏感操作确认、校验结果后再交给 LLM。规范没有「工具预算」硬限制，上下文成本取决于客户端是否把整份清单放进每次请求。

**若做内部 MCP 适配层**：
- **方案 A：固定元工具（推荐）**。只暴露 `agentscript_list` / `agentscript_describe` / `agentscript_run`（或一个带 `action` 的工具）：工具数恒定（2–3 个）；发现走工具调用按需拉取，等价于把 skill 流程映射成 MCP；不需要 `list_changed`、会话状态或宿主协议改动。代价：每次发现多一轮调用；需把 skill 流程（先 list→describe→run、写操作先问用户）写进 instructions/工具描述，否则模型可能跳过发现猜参数。实现量是「新增 MCP 进程/桥接层调宿主 CLI 或 IPC」，较小但仍是新交付物（依赖、分发、测试从零）。
- **方案 B：按域名/意图把每条能力注册为工具并动态增删**。适配层维护会话级「当前域名/任务」→ 调宿主 `list`/`describe` → 只把匹配子集放进 `tools/list`，变化时发 `list_changed`。代价与不确定：
  - **筛选数据不可得**：宿主视图不含 `matches`，按域名精确过滤要么扩协议让扩展按 URL 过滤（`query_capabilities` 现在只有 `includeDisabled`，`channel.js:357-361`；`state.rs:1044-1075`），要么用描述关键词猜；实际要推翻 ADR-0014 隐藏 `matches` 的决定或新增扩展查询请求类型。
  - **客户端兼容不确定**：`list_changed` 的消费质量因 MCP 客户端而异，长对话缓存旧工具集、模型引用已撤下工具导致失败很常见（**无实测**）。
  - **变更通知缺失**：脚本安装/删除/启停不会主动推给宿主（`background.js:94-132` 的 `refresh` 只是重发 hello；宿主每次 list 实时查），适配层要轮询或新增推送。
  - **命名与去重**：能力 id 含 `/`，可能超长/与客户端工具名规则冲突，需稳定 slug 与反向映射；多执行器去重（`daemon.rs:103-113`）与 `--browser` 歧义也要在说明里消化。
  - **意图级加载**是检索/排序问题（关键词/embedding/聚类），错误隐藏会让 Agent 不知道能力存在；ADR-0014 的立场是把判断交给 `description` 与 `list` 搜索，不动态增删可见性。
- **产品风险**：动态撤下工具打断提示缓存与长对话；会话状态要按用户/浏览器隔离；「没加载」被误解成「没安装/没这个能力」（skill 已在处理空清单的扩展未装/未配对情形）。

**成本**：新增 MCP 适配层整体**大**；方案 A 在其内较小；方案 B 还需协议扩展与客户端兼容验证，中–大且不确定高。现有 `list`/关键词/`describe` 已把工具预算问题解决到可接受水平，域名动态加载没有必须性，更不应写进安全承诺。

---

## 7. 汇总表

| # | 项 | 结论 | 可强制的部分 | 只能提示/强不了 | 主要成本 | 主要风险 |
|---|---|---|---|---|---|---|
| 1 | 只读 `readOnlyHint` | **不可强制**（窄化为「声明方法均为读类」才部分可强制） | `@methods` + 同源守卫拦住脚本直接发的写方法请求 | 页面响应点击/事件的写入；同源 GET 副作用；DOM/存储/导航写；DOM 资源/Worker 旁路 | 展示派生小；真只读模式大且等于两个产品 | 「仅读取方法」被当「只读脚本」（违背 ADR-0004） |
| 2 | 重大副作用确认 `consequentialHint` | **门可强制，分类不可强制** | 用户开关驱动的「扩展页确认前不开页/不注入」+ nonce 防伪造 | 作者注解/`@methods` 推导的「哪些算重大」（漏标/误报） | 协议+状态机+确认 UI+落盘：中–大 | 确认疲劳、无人值守卡住、双确认、SW 挂起不稳 |
| 3 | 不可信内容隔离 `untrustedContentHint` | **不可强制**（语义）；结构化边界部分可强制 | JSON、≤1 MiB、出处信封、形状校验、记录不记出参、字符清洗 | LLM 不执行网页指令；有害性判定；下游扩散；作者自述可信 | 信封小–中；清洗小；语义隔离无解 | 信封/清洗被误当隔离；清洗误伤内容 |
| 4 | `outputSchema`（`returns`） | **校验可强制**；投影可行但更差 | 运行期按 `returns` 校验，失败报新错误码；现成 CSP 安全校验器 | 通用投影语义（复杂 schema 无定义）；投影不提升内容可信 | 校验小–中；含投影/迁移：中 | 误伤存量脚本；校验性能/作者正则；严格策略待决策 |
| 5 | `AbortSignal` | **部分可强制（协作式，可行）** | 硬终止（已有）；按剩余预算发信号、短宽限后仍按 `TIMEOUT` 结算 | 脚本是否观察 signal；已发生的请求/点击；取消仍硬关闭；后台定时器节流 | 小（`engine.js`+文档/测试，无协议改动） | 被误当可安全取消；隐藏页时机不稳 |
| 6 | 工具预算与动态加载 | **可行但非强制边界，当前非必需** | 固定元工具的上下文预算（若有 MCP 适配层）；现有 list/describe | 「隐藏工具=禁止调用」（仍可 `run`）；按域名过滤缺数据；`list_changed` 兼容不确定 | 新适配层：大；元工具在其内较小 | 工具集漂移、客户端兼容、与 ADR-0014 隐藏 `matches` 冲突 |

**总览**：真正新增的强制能力只有第 4 项；第 2 项只有做成「用户开关 + 扩展可信页确认」时闸门才强制；第 5 项是脚本 API 改进而非安全边界；第 1、3 项作为安全声明不成立；第 6 项是消费侧上下文优化，与强制无关。

---

## 附：引用索引与不确定处

**仓库位置（基线 `f3250a1`）**：`packages/extension/src/`（`engine.js`、`background.js`、`channel.js`、`store.js`、`invocation-log.js`、`protocol.js`、`options.js`、`error-text.js`、`manifest.*.json`）；`packages/core/src/index.js` 与 `packages/core/test/csp.test.js`；`crates/host/src/`（`protocol.rs`、`state.rs`、`daemon.rs`、`cli.rs`）；`docs/adr/0001,0003,0004,0006,0010,0014,0020,0021`；`skills/agentscript/`；`examples/*.agent.js`。行号见正文。

**外部一手资料（2026-12-25 访问）**：
- Chrome `userScripts`：<https://developer.chrome.com/docs/extensions/reference/api/userScripts>；MDN `userScripts`：<https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/userScripts>
- Chrome SW 生命周期：<https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle>；MDN 后台脚本：<https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Background_scripts>
- Chrome 跨源网络请求：<https://developer.chrome.com/docs/extensions/develop/concepts/network-requests>；Chrome 消息传递：<https://developer.chrome.com/docs/extensions/develop/concepts/messaging>；Chrome `notifications`：<https://developer.chrome.com/docs/extensions/reference/api/notifications>
- Chrome 隐藏页定时器节流：<https://developer.chrome.com/blog/timer-throttling-in-chrome-88>
- MDN `AbortSignal`：<https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal>
- `@cfworker/json-schema`：<https://github.com/cfworker/cfworker/tree/main/packages/json-schema>
- MCP 2025-06-18 Tools：<https://modelcontextprotocol.io/specification/2025-06-18/server/tools>
- W3C WebMCP 草案：<https://webmachinelearning.github.io/webmcp/>

**不确定处**
1. WebMCP 草案抓取正文在 4.3/6.x 被截断且字段多次改名；本文按 issue/报告命名讨论语义，不把草案字段名当稳定事实。
2. 同源 `iframe.contentWindow`、新开窗口、`Worker`/`importScripts`、`ServiceWorker` 注册能否拿到未包裹的 `fetch`/XHR 未逐项实测，按残余旁路看待。
3. 按页面 origin 动态 `worldId` + `connect-src <page-origin>` 能否作额外网络围栏：Firefox 支持与端口语义未验证，不计入可行机制。
4. `@cfworker/json-schema` 对 1 MiB 结果的真实耗时、正则回溯、校验期间 SW 被杀后果：未做基准。
5. MCP 客户端对 `notifications/tools/list_changed` 的支持：未逐客户端实测。
6. SW 等待人工确认期间的真实存活（扩展页是否保活、alarm 最小 30s 对 120s 窗口是否够）未做端到端实测；方案按最坏情况落盘重建。
7. `returns` 投影对 `$ref`/`anyOf`/`unevaluatedProperties` 等子集只做结论性判断，未逐关键字列白名单。
