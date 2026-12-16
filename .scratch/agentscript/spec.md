# AgentScript v1

**安全地将任何网站转换成 Agent 可调用的工具。**

让 Agent 以受控方式在浏览器页面上执行预配置脚本。核心不变量：**代码只经人工批准进入系统，调用通道只流动"能力标识 + JSON 参数"**。

术语见根目录 `GLOSSARY.md`；架构决策见 `docs/adr/0001`–`0009`。本 spec 是设计访谈（2026-12-01）的最终共识，议题拆分见 `issues/`。v1.1 增补（2026-12-01 下午）见文末「v1.1 增补」——身份、启停、编辑、直达安装、配置包、宿主停止。

## 组件

- **宿主端（Host）**：本地守护进程 + CLI。CLI 是唯一进程拉起者（任何 `agentscript` 命令自动拉起宿主，单实例锁）。监听 `127.0.0.1:19420`，同端口服务 WebSocket 与配对页。不存脚本、无契约缓存，能力发现实时向执行器查询。
- **执行器（Executor）**：WebExtension（MV3），Chrome/Edge 135+ 与 Firefox 136+ 共用一套代码。脚本的唯一权威保管者与执行者。Safari 留 v2（容器 App 成本，架构已兼容）。

## 脚本形态

AgentScript 单文件（`.agent.js`），两部分声明 + 脚本体：

1. **元数据块**（`// ==AgentScript==` 至 `// ==/AgentScript==` 之间的单行 `@标签`；标签语义参考 Userscript 规范，定界符与扩展名是本格式自己的）：`@name`、`@namespace`、`@description`、`@version`（仅展示）、`@match`（URL 模式，注入范围 + 入口校验边界；语法按 Chrome match pattern 校验、支持可选端口，见 ADR-0015/ADR-0021）、`@exclude`（可选，可多条，语法同 `@match`；匹配的 URL 不执行，ADR-0021）、`@methods`（可选，逗号分隔的 HTTP 方法白名单，默认 `GET, HEAD`；声明即完整白名单，ADR-0021）、`@entry`（带 `{{param}}` 占位符的 URL 模板）、`@timeout`（秒，默认 30）、`@visible`（可选，true 时前台开页，默认后台）。**身份 = `@namespace` + `@name`**（ADR-0007）：组合唯一即标识，同名不同命名空间是两个互不相干的能力；`@namespace` 缺省时标识写作 `/name`（前缀留空）。
2. **Schema 块**：一个 `/* @schema ... */` 块注释，内含 JSON（draft 2020-12）：`params`（必填）与 `returns`（选填）两个 JSON Schema。规则：位于元数据块之后、代码之前；全文仅一个；内容不得含 `*/`；解析失败 = 安装失败（报错带行号）。
3. **脚本体**：两种形态之一，均可用同步或异步函数，接收同一份已校验的 `params`，`this` 绑定为入口对象：
   - 函数表达式 `async (params) => result`，等价于只有 `run`（向后兼容）；
   - 对象 `{ assertCompatible?, run }`：`run` 必填且必须是函数；`assertCompatible` 可选，存在就必须是函数。入口形态在运行时校验，不合法 → `SCRIPT_ERROR`（message 说明实际形态与期望）。返回值必须 JSON 可序列化。
   - **兼容性断言（`assertCompatible`，ADR-0018）**：每次 `run` 前自动执行，用来确认脚本依赖的页面结构与 Web API 仍成立。只有 `await assertCompatible(params) === true` 才通过；其余一律 `PAGE_INCOMPATIBLE`，主体不执行、立即关页、不自动重试：抛 `Error` 且 message 非空 → 用该 message；抛空 message 的 `Error`、抛非 `Error` 值、或返回任何非 `true` 值 → 客观说明未通过及实际抛/返回了什么。断言与主体共用同一份源码批准、同一包裹脚本、同一临时页、同一 `USER_SCRIPT` world、同一 `@match`/`@entry`/`@timeout`/`@visible` 与导航监听；需要额外 URL 时必须写进 `@match`。不做运行时沙箱：断言与主体同权，规范要求只读、轻量，只做技术适配判断，不承担业务前置条件（不提交表单、不调写接口、不点改变状态的按钮）。

**无 `@effect`**：不做运行时无法强制的声明（ADR-0004）。

安装校验：Schema 合法性；`@entry` 占位符必须全部在 `params` 中声明；**探针校验**——用占位值（全填 `x`）渲染 `@entry`，结果必须落在某条 `@match` 内（`PARSE_ENTRY_OUTSIDE_MATCH`）且不落在任意 `@exclude` 内（`PARSE_ENTRY_EXCLUDED`）；`@match` 与 `@exclude` 语法按 Chrome match pattern 并**支持可选端口**（端口须为 1–65535 整数，否则 `PARSE_BAD_MATCH_PORT`；不写端口覆盖该主机所有端口，写了只匹配该端口，默认端口按 scheme 归一）、scheme 只允许 `http`/`https`/`*`（`PARSE_MATCH_SCHEME`）、不接受 `<all_urls>`（`PARSE_MATCH_ALL_URLS`）、scheme 与 host 大小写不敏感；`@methods` 只接受 `GET HEAD OPTIONS POST PUT PATCH DELETE`，逗号分隔、大小写归一、去重，空/未知/`*` 报 `PARSE_BAD_METHODS`；标识冲突检测（同 `命名空间/名称` 视为覆盖，见「安装与批准」）。

## 执行模型（ADR-0003）

无状态临时页面，每次调用：

1. 按 `params` Schema 校验参数，失败 → `INVALID_PARAMS`（不开页）。
2. 渲染 `@entry` → 校验渲染 URL 匹配 `@match` 且不在 `@exclude` 内，失败 → `URL_MISMATCH`。
3. 开 tab（默认后台 `active:false`；`@visible true` 前台）。
4. 页面加载后、**注入前一刻**复核 tab 实际 URL 仍匹配 `@match` 且不在 `@exclude` 内（登录跳转等 → 不注入、关页、`URL_MISMATCH`，message 带实际 URL）。
5. `userScripts.execute()` 注入包裹后的脚本体（隔离 USER_SCRIPT world），传参、等 Promise。包裹脚本先断言 `location.href` 仍在 `@match` 内且不在 `@exclude` 内（挡住「检查完到开跑之间页面跳走」，失败 → `PAGE_NAVIGATED`），并安装网络守卫（同源边界 + `@methods` 白名单，见「网络权限（ADR-0021）」），再校验入口形态并执行兼容性断言：断言未通过 → `PAGE_INCOMPATIBLE`（message 为原因），通过后才运行主体（`run` 或函数表达式）。断言与主体共享这一次注入、同一个 `@timeout` 预算与导航监听；断言异步等待计入超时，整体超时仍报 `TIMEOUT`；断言期间页面导航沿用执行期导航语义。
6. 执行期间盯住 `webNavigation.onCommitted`（`frameId === 0`、活动文档、提交时刻 `timeStamp >= 注入时刻`）：顶层文档真的提交即中断，报 `SCRIPT_ERROR`，message 带新地址；同文档 URL 变化（`pushState`/`hash`）不产生提交事件，不算导航。结果 JSON 序列化（上限 1 MiB，超限 → `RESULT_TOO_LARGE`，不截断）；`@timeout` 硬超时 → `TIMEOUT`；脚本抛错/入口形态错误/导航中断 → `SCRIPT_ERROR`；兼容性断言未通过 → `PAGE_INCOMPATIBLE`（主体不执行）。
7. 无论成败关闭 tab。

运行环境：隔离 world + 完整 DOM 读写 + 同源 fetch。网络请求只能发往**当前页同源**（scheme + host + 有效端口一致），方法须在 `@methods` 白名单内，越界抛错并由执行器映射为 `PERMISSION_DENIED`（ADR-0021）；脚本不能声明放宽此边界（无 `@connect`、无 `@grant`、无后台代发），需要访问其他域时由对应域上的独立能力完成。无 GM API、无 MAIN world（v2 再议）。页面加载等待由脚本自身轮询，计入超时。登录态靠 profile Cookie，v1 不做登录流程。单页面能力；跨页多步流程由 Agent 串联能力完成（列表能力产出下游参数）。

## CLI 与结果契约

- `agentscript list [关键词...] [--full]`：实时向所有已连接执行器查询，只列**启用**的脚本。默认是**能力清单**：每条只有 `id`（`命名空间/名称`）与 `description`，用于判断「该不该调」（ADR-0014）。位置参数即搜索：多词 AND、大小写折叠的子串匹配、范围是 `id` 与 `description`、保持原排序。`--full` 把同一次查询切成立契约形状（与 `describe` 的成功项逐字段相同，成功项另带 `ok: true` 作为逐项状态）。同一 `id` 在多个执行器上存在时只出现一次。
- `agentscript describe <id|name>...`：取**能力契约**。不限条数、一次往返；**逐项返回**——成功项给 `{ id, ok: true, description, contract, entry, timeoutSeconds, visible, version }`，失败项给 `{ id, ok: false, error }`（找不到、已停用、短名歧义都只影响这一项）；顶层 `ok: true`、退出码 0。`matches` 不出现：它是执行器与审批者的字段。
- `agentscript run <id|name> --params '<json>' [--browser <name>]`：优先按 `命名空间/名称` 精确匹配；只给短名时在全库唯一则可用，重名报 `AMBIGUOUS_CAPABILITY` 并列出全部候选 `id`；跨浏览器同名同样报歧义并提示 `--browser`。
- `agentscript validate <file>`：本地校验脚本，不拉起宿主、不碰状态目录，走与安装同一个 `parseScript`。通过时输出 `{ file, id, name, namespace, description, version, matches, excludes, methods, entry, timeoutSeconds, visible, contract }`（不回显脚本体），退出码 0；解析失败时退出码 1、`error.code` 为 `PARSE_*` 错误码、`error.line` 给行号；读不到文件等系统问题退出码 2。只证明脚本能通过安装校验，不证明页面选择器有效；脚本体只在运行时求值，入口形态（函数或 `{ assertCompatible, run }`）与断言结果只能在调用时验证。
- `agentscript pair` / `status` / `unpair <name>` / `stop`。
- `agentscript tasks [--browser <name>]`（ADR-0020）：列出宿主视角排队中与执行中的调用，`{ ok: true, result: [{ id, capability, executor, state: 'queued' | 'running', queuedAt, startedAt? }] }`，按入队时间升序，**不含参数**；宿主未运行时返回 `HOST_NOT_RUNNING`（不自动拉起）。
- `agentscript cancel <id...>`（ADR-0020）：逐项返回，顶层仍 `ok: true`：`[{ id, cancelled: true }, { id, cancelled: false, reason: 'not_found' | 'unconfirmed' }]`。排队中立即以 `INVOCATION_CANCELLED` 结算（未执行、可安全重试）；执行中向执行器发 `cancel { reason: 'cancelled' }` 并等其确认结算（原 `run` 同时拿到 `INVOCATION_CANCELLED`），5 秒未确认或执行器离线报 `unconfirmed`；已结束/不存在报 `not_found`。`cancel --queued [--browser <name>]` 清空所有未派发排队项，返回 `{ cancelled, ids }`，不碰执行中；不提供 `--all`。宿主未运行时 `HOST_NOT_RUNNING`（不自动拉起）；无参数且无 `--queued` 退出码 2。
- stdout 单 JSON：`{"ok":true,"result":...}` 或 `{"ok":false,"error":{"code","message"}}`；退出码区分成功/能力错误/系统错误。
- 错误码 v1 定死：`EXECUTOR_OFFLINE` `CAPABILITY_NOT_FOUND` `INVALID_PARAMS` `TIMEOUT` `SCRIPT_ERROR` `RESULT_TOO_LARGE` `URL_MISMATCH` `PAGE_NAVIGATED`；v1.1 增补 `PAGE_INCOMPATIBLE`（ADR-0018：兼容性断言未通过）、`EXECUTOR_INCOMPATIBLE`（ADR-0019：宿主与扩展主/次版本不一致）、`INVOCATION_CANCELLED`（ADR-0020：调用被取消，message 区分排队中未执行 / 执行中硬终止副作用可能已发生）、`PERMISSION_DENIED`（ADR-0021：脚本的网络请求超出同源边界或 `@methods` 声明范围）与 `AMBIGUOUS_CAPABILITY`、`EXECUTOR_NOT_FOUND`、`HOST_NOT_RUNNING`、`HOST_STOPPING` 及系统类错误（见议题）。

## 通道、配对与重连（ADR-0002）

- 执行器主动连宿主 WebSocket；仅绑 127.0.0.1；Origin 白名单（扩展 origin）；长期凭据认证。
- **配对**：`agentscript pair` 生成 `http://127.0.0.1:19420/pair#token=<一次性随机令牌>`（5 分钟时效，fragment 避免进日志/请求行）。用户在浏览器打开、点确认 → 双向人工在场。配对页 CSP `frame-ancestors 'none'` + `X-Frame-Options: DENY` + JS 校验 top===self。成功后签发长期凭据，两端落盘，重启不丢配对。浏览器名扩展自报，重名加后缀。Agent 可在对话中直接给出链接引导用户。
- **版本兼容（ADR-0019）**：两侧统一三段式版本号 `X.Y.Z`，宿主端与扩展端**主版本与次版本一致即兼容**，修订号可不同；严格解析 `^(\d+)\.(\d+)\.(\d+)$`，缺失、格式非法或 major/minor 不一致一律不兼容。1.0.0 之前不兼容旧版、不做迁移。握手携带版本：扩展 `hello` 带 `version`（manifest 版本），宿主 `paired` / `hello_ok` / `incompatible` 带 `hostVersion`，`incompatible` 另带 `extensionVersion`；取消 `PROTOCOL_VERSION` 与 `protocol` 字段。宿主在 `hello` 校验不兼容 → 发 `incompatible`（不复用 `hello_rejected`，避免扩展删凭据）后关闭连接，记录执行器 `compatible:false` 与 `incompatibleReason`；扩展在 `paired` / `hello_ok` 同样校验宿主版本，不匹配进入 `incompatible` 状态并断开，保留凭据、不触发重新配对。配对流程不额外拦截。执行器状态字段：`extensionVersion`（未上报 `''`）、`compatible`（`true`/`false`，从未连接 `null`）、`incompatibleReason`（仅不兼容时）。`run`/`describe` 目标或候选执行器不兼容且无可用兼容执行器时返回 `EXECUTOR_INCOMPATIBLE`（`describe` 逐项）；`list` 无任何兼容在线执行器但存在不兼容执行器时整体报 `EXECUTOR_INCOMPATIBLE`，否则照常；`status` 仍 `ok:true` 如实列出。扩展状态 `incompatible`（危险色，保留凭据、隐藏配对按钮、保留手动重试，状态不闪烁，按 1s→5s 退避自动重试，对方升级握手成功自动恢复 `online`）。本次不检查 CLI 与运行中宿主进程版本。版本同步护栏测试钉住宿主/扩展 package 与两份 manifest 版本一致且为三段式。
- **重连**：执行器指数退避（1s 起、封顶 5s；ADR-0002 最初写的 30s 已按实测收紧）无限重试（挂在 MV3 alarms 心跳上）；宿主只能由 CLI 拉起。凭据被 unpair/失效 → 停止重试、图标置灰、提示重新配对；版本不兼容 → `incompatible` 状态（见上），保留凭据并继续退避重试。
- **执行中掉线**：宿主 10s 宽限等重连补交结果，期满 `EXECUTOR_OFFLINE`，语义为**结果未知**（副作用可能已发生），message 明示。执行器重连后按调用 id 清理孤儿 tab。
- **宿主会话校验（ADR-0020）**：宿主每次进程启动生成随机 `hostSessionId`，随 `paired` / `hello_ok` 下发，扩展记住当前会话。扩展断联（连接断开且未收到 `shutting_down`）后不立刻终止执行：保留最多 10 秒（`SESSION_LOST_GRACE_MS`，与宿主 `OFFLINE_GRACE_MS` 对齐）并继续自动重连。重连到同一 `hostSessionId` → 继续会话，脚本继续跑、结果照常补交；重连到不同会话（宿主重启、`pending` 已清空）或宽限到期 → 立即硬终止扩展端全部执行中调用（关临时页、清定时器与导航监听），调用记录以 `UNKNOWN` 结算，并清空 `outbox`。收到 `shutting_down` 不算断联失败，继续按 `stop` 的 10 秒优雅期与取消流程走。新增请求-响应消息 `query_tasks` → `tasks`、`cancel_invocations` / `cancel_queued` → `cancel_result`（带 `requestId`），断线/超时以 `{ ok: false, reason }` 失败。
- 残余风险明确接受：本地恶意进程可窃取凭据，配对仪式不防它。

## 并发与队列

每执行器并发上限默认 4，浏览器端可配置；超限排队（无人为队列上限，资源耗尽按系统错误显式返回）；执行器 UI 可见当前任务队列。Agent 并行 = 同时起多个 CLI 进程，宿主合流。

- **任务标签页（ADR-0020）**：选项页新增「任务」标签页（与脚本 / 调用记录 / 设置并列），列出宿主侧排队中与执行中的调用（标识、能力、执行器、状态、入队/开始时间）。排队中调用点「取消」直接取消；执行中取消需行内确认（说明临时页面会立即关闭、副作用可能已发生，勾选后确认按钮可用）；「清空排队」为破坏性操作，沿用确认勾选解锁（ADR-0013），只清未派发的排队项。操作结果在页内提示并立即刷新列表。
- **执行中取消 = 硬终止**（ADR-0020）：关闭该调用的临时页、清 `@timeout` 定时器与导航监听、销毁执行上下文，清理完成后以 `INVOCATION_CANCELLED` 结算（执行中 message 明示副作用可能已发生；排队中 message 明示未执行、可安全重试）。

## 安装与批准

来源有三种：选择本地文件（可多选）、从 `.agent.js` 的 URL 直达安装、从配置包导入。**批准只在代码从外部进入执行器的那一刻发生**（ADR-0006）：它是事件，不是状态，存储里没有 `approved` 字段，包里也不带。用户自己在编辑器里写或改的代码，保存即视为已授权，只做格式校验。

本地文件：明确选了文件就不经过粘贴编辑框——选 1 个文件直接打开单脚本批准卡片（解析失败留在添加弹窗报错）；选 2 个及以上进入批量批准列表。粘贴源码与直达安装仍走单脚本批准卡片。

批准卡片展示事实：`命名空间/名称`、描述、版本、`@match`（按范围分三档呈现：单站点 / 多站点列出主机 / **任意站点**用危险色并写明「可在任何网站上运行」）、`@exclude`（无则写「无」）、`@methods`（默认只读提示；含写方法时危险色提示）、`@entry`、参数契约摘要、`@visible` 标注、完整代码可查看。覆盖已存在标识时，审批界面额外给出**元数据逐项对比 + 脚本体行级 unified diff（未变区块折叠）**——匹配范围是否扩大（`@match`/`@exclude`/`@methods` 变化为重点高亮项），是批准时最该看的一行。

**批量批准列表**（本地多文件与配置包导入共用）：每行一个候选脚本（坏文件/坏条目显示文件名或序号、本地化错误、不可勾选）；**默认全不勾选**，底部始终写「批准选中（N）」，N=0 不可点；每行可展开「查看详情」，渲染与批准卡片相同的审计内容（元数据、契约、差异、完整代码），覆盖已有脚本的行默认展开详情，新增行默认折叠。同批出现相同能力标识的条目互斥，只能勾选一个（勾选一个自动取消同标识其它项；「全选」跳过冲突组）。两个来源的安装语义：配置包导入覆盖并采用包内启用状态与并发设置；文件导入沿用 `store.install` 默认语义，保留本机当前启用/停用状态。

## 部署事实（写进用户文档）

- Chrome/Edge 138+：扩展详情页开启 "Allow User Scripts"；138 之前：开发者模式。
- Firefox 136+：`userScripts` 为 optional permission，运行时请求。

## v1.1 增补（2026-12-01）

### 脚本库（执行器选项页）

- **身份与分组**：标识 = `命名空间/名称`（ADR-0007）。列表按 `@namespace` 字母序分组，无命名空间者归「未分组」置底；组内按 `@name` 字母序。每行主标题 `name`，副标题 `v1.2.0 · 描述`（单行截断，悬停看全文）。顶部搜索框按 name / namespace / description 过滤。旧记录（只有 `name` 键）在读取时用源码重新解析补齐命名空间，无需用户操作。
- **启用 / 停用**：两态，与批准无关。停用的脚本仍在库中、可查看可编辑，但不进能力清单，`run` 得到 `CAPABILITY_NOT_FOUND`，message 追加"脚本已停用，可在扩展选项页启用"——Agent 需要的是"要不要建议用户去装"，不是"为什么不可用"。
- **编辑**：全源码可编辑（元数据 + 脚本体本就是一个文件），CodeMirror 6 提供高亮、行号、折叠。保存时跑完整解析校验，不过则拒绝。`@name` 或 `@namespace` 变更导致标识改变时，保存前确认「标识从 A 改为 B，将删除旧脚本并新建」，确认即重命名。

### 直达安装（ADR-0009）

- 判据：`tabs.onUpdated` 的 `status === 'complete'` 且 URL 路径以 `.agent.js` 结尾 → `scripting.executeScript` 探针 → `document.contentType` 非 HTML/XHTML **且** `parseScript` 通过。
- 命中后在当前页顶部注入横幅「这是 AgentScript 脚本 —— 查看并安装」；点击**保留当前标签页**，新开一个选项页走安装流程。同一 `(tabId, url)` 去重。探针失败一律静默。
- 需新增 `scripting` 权限。

### 配置包

- 导出：`{ formatVersion: 1, exportedAt, scripts: [{ source, enabled, installedAt }] }`，文件名 `agentscript-config-<YYYYMMDD-HHmm>.json`。**不含**宿主端任何信息（凭据、端口、状态目录、pid），也不含批准信息。
- 导入：每个脚本都要批准。界面列出全部脚本，每行可展开查看与批准卡片相同的审计详情（元数据、契约、差异、完整代码）；默认**全不勾选**，底部按钮始终写明「批准选中（N）」，N=0 时不可点。批准后才入库。同批相同标识互斥（与文件批量导入共用同一规则）；覆盖行默认展开详情。
- 覆盖规则：同 `命名空间/名称` 覆盖源码，**并采用包内的启用状态**（导出带状态、导入覆盖状态）；本机有而包里没有的脚本一律保留，不删除。

### 宿主停止

- `agentscript stop`：拒绝新调用（`HOST_STOPPING`），在途调用 10 秒优雅期，超时按 `EXECUTOR_OFFLINE`「结果未知」返回；期满对仍在执行的调用先发 `cancel { reason: 'shutdown' }` 让执行器硬终止脚本，调用记录仍按 `EXECUTOR_OFFLINE` 收场。关闭前广播 `shutting_down`（扩展据此不把停止当作会话丢失，ADR-0020）。不落停止标记——下一次实际调用（`list`/`run`/`pair`/`unpair`）会正常拉起宿主（ADR-0008）。
- `agentscript status` **不拉起**宿主：未运行时 `HOST_NOT_RUNNING`（退出码 1），message 说明下一次实际调用会自动启动。
- 执行器收到 `shutting_down` → 状态 `host_stopped`（选项页文案「宿主已停止（下次 CLI 调用会自动启动）」），重试间隔压到 5 秒、3 分钟后回落到常规退避。
- 冷启动补偿：若宿主是本次命令亲手拉起的，`run` 先等目标执行器上线，最多 10 秒，避免"宿主刚起来、执行器还在退避窗口"的假离线；目标明确 `compatible:false` 时不再空等，直接由调用返回 `EXECUTOR_INCOMPATIBLE`。

### 取消调用与清空排队（ADR-0020）

- **入口**：CLI 为权威控制面（`tasks` / `cancel <id...>` / `cancel --queued`），选项页新增「任务」标签页提供同一组操作的界面入口；不提供 `--all`，清空排队只针对未派发项。
- **`tasks`**：返回宿主全局排队中/执行中调用，字段 `{ id, capability, executor, state: 'queued' | 'running', queuedAt, startedAt? }`，按入队时间升序，不含参数；`--browser` 过滤；宿主未运行时 `HOST_NOT_RUNNING` 且不拉起宿主。
- **`cancel <id...>`**：逐项返回 `{ id, cancelled, reason? }`；排队中 → 立即 `INVOCATION_CANCELLED`（未执行、可安全重试）；执行中 → 宿主向执行器发 `cancel { reason: 'cancelled' }`，等执行器关页并以 `INVOCATION_CANCELLED` 结算后才返回 `cancelled: true`；5 秒内未确认或执行器离线 → `unconfirmed`；不存在/已结束 → `not_found`。整体命令成功（退出码 0）。取消不区分发起者，与 `run`/`stop` 同信任边界。
- **`cancel --queued [--browser <name>]`**：清空所有未派发排队项，返回 `{ cancelled, ids }`，不触碰执行中。
- **执行器侧硬终止**：取消打断等待、关闭临时页、清定时器与导航监听、销毁执行上下文；清理完成后按取消耗结算 `INVOCATION_CANCELLED`（执行中 message 明示副作用可能已发生，排队中 message 明示未执行可重试）。宿主因超时/停止发来的 `cancel` 不额外结算（由 `TIMEOUT` / `EXECUTOR_OFFLINE` 收场），仅在用户取消（`reason: 'cancelled'`）且执行器尚未自行上报时由执行器结算。

### 网络权限（ADR-0021）

- **同源边界**：脚本自身发起的请求只能指向当前页同源（scheme + hostname + 有效端口）；跨域一律失败并报 `PERMISSION_DENIED`。边界是平台强制，脚本无法声明放宽。
- **`@methods` 方法白名单**：默认 `GET, HEAD`（只读）；声明即完整白名单（不会自动并入默认值）；取 2 个及以上时逗号分隔。网络守卫在注入时包裹 `fetch`、`XMLHttpRequest.prototype.open`、`navigator.sendBeacon`（固定按 `POST` 检查）、`WebSocket`、`EventSource`、表单提交（`HTMLFormElement.prototype.submit`/`requestSubmit` 及 `submit` 事件捕获；`method="dialog"` 放行）。`WebSocket`/`EventSource` 仅允许同主机同端口的 `ws`/`wss`（随页面 scheme）。
- **`@exclude` 与可选端口**：`@match`/`@exclude` 支持可选端口（不写覆盖所有端口，写了只匹配该端口，默认端口归一）；匹配语义贯穿安装探针、注入前复核与注入期导航守卫。
- 执行器不向能力契约/`describe`/`list` 暴露 `@exclude`、`@methods`；`validate` 输出包含二者；批准卡片与 diff 展示并高亮二者变化；旧脚本记录缺这两个字段时按 `@exclude` 为空、`@methods` 默认值处理。