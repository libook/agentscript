# AgentScript v1

让 Agent 以受控方式在浏览器页面上执行预配置脚本的工具。核心不变量：**代码只经人工批准进入系统，调用通道只流动"能力名 + JSON 参数"**。

术语见根目录 `GLOSSARY.md`；架构决策见 `docs/adr/0001`–`0004`。本 spec 是设计访谈（2026-12-01）的最终共识，议题拆分见 `issues/`。

## 组件

- **宿主端（Host）**：本地守护进程 + CLI。CLI 是唯一进程拉起者（任何 `agentscript` 命令自动拉起宿主，单实例锁）。监听 `127.0.0.1:19420`，同端口服务 WebSocket 与配对页。不存脚本、无契约缓存，能力发现实时向执行器查询。
- **执行器（Executor）**：WebExtension（MV3），Chrome/Edge 135+ 与 Firefox 136+ 共用一套代码。脚本的唯一权威保管者与执行者。Safari 留 v2（容器 App 成本，架构已兼容）。

## 脚本形态

AgentScript 单文件（`.agent.js`），两部分声明 + 脚本体：

1. **元数据块**（`// ==AgentScript==` 至 `// ==/AgentScript==` 之间的单行 `@标签`；标签语义参考 Userscript 规范，定界符与扩展名是本格式自己的）：`@name`（执行器内唯一，即能力名）、`@namespace`（可选消歧）、`@description`、`@version`（仅展示）、`@match`（URL 模式，注入范围 + 入口校验边界）、`@entry`（带 `{{param}}` 占位符的 URL 模板）、`@timeout`（秒，默认 30）、`@visible`（可选，true 时前台开页，默认后台）。
2. **Schema 块**：一个 `/* @schema ... */` 块注释，内含 JSON（draft 2020-12）：`params`（必填）与 `returns`（选填）两个 JSON Schema。规则：位于元数据块之后、代码之前；全文仅一个；内容不得含 `*/`；解析失败 = 安装失败（报错带行号）。
3. **脚本体**：异步入口 `async (params) => result`，返回值必须 JSON 可序列化。

**无 `@effect`**：不做运行时无法强制的声明（ADR-0004）。

安装校验：Schema 合法性；`@entry` 占位符必须全部在 `params` 中声明；`@name` 冲突检测（同名视为变更，重新批准）。

## 执行模型（ADR-0003）

无状态临时页面，每次调用：

1. 按 `params` Schema 校验参数，失败 → `INVALID_PARAMS`（不开页）。
2. 渲染 `@entry` → 校验渲染 URL 匹配 `@match`，失败 → `URL_MISMATCH`。
3. 开 tab（默认后台 `active:false`；`@visible true` 前台）。
4. 页面加载后、**注入前一刻**复核 tab 实际 URL 仍匹配 `@match`（登录跳转等 → 不注入、关页、`URL_MISMATCH`，message 带实际 URL）。
5. `userScripts.execute()` 注入脚本体（隔离 USER_SCRIPT world），传参、等 Promise。
6. 结果 JSON 序列化（上限 1 MiB，超限 → `RESULT_TOO_LARGE`，不截断）；`@timeout` 硬超时 → `TIMEOUT`；脚本抛错/导航中断 → `SCRIPT_ERROR`。
7. 无论成败关闭 tab。

运行环境：隔离 world + 完整 DOM 读写 + 同源 fetch。无 GM API、无 MAIN world（v2 再议）。页面加载等待由脚本自身轮询，计入超时。登录态靠 profile Cookie，v1 不做登录流程。单页面能力；跨页多步流程由 Agent 串联能力完成（列表能力产出下游参数）。

## CLI 与结果契约

- `agentscript list`：实时向所有已连接执行器查询，输出能力元数据 + 所在浏览器。
- `agentscript run <name> --params '<json>' [--browser <name>]`：名字歧义（多浏览器同名）报错并提示 `--browser`；唯一则直接执行。
- `agentscript pair` / `status` / `unpair <name>`。
- stdout 单 JSON：`{"ok":true,"result":...}` 或 `{"ok":false,"error":{"code","message"}}`；退出码区分成功/能力错误/系统错误。
- 错误码 v1 定死：`EXECUTOR_OFFLINE` `CAPABILITY_NOT_FOUND` `INVALID_PARAMS` `TIMEOUT` `SCRIPT_ERROR` `RESULT_TOO_LARGE` `URL_MISMATCH`（外加实现需要的 `AMBIGUOUS_CAPABILITY`、`EXECUTOR_NOT_FOUND`、`QUEUE`/系统类错误，见议题）。

## 通道、配对与重连（ADR-0002）

- 执行器主动连宿主 WebSocket；仅绑 127.0.0.1；Origin 白名单（扩展 origin）；长期凭据认证。
- **配对**：`agentscript pair` 生成 `http://127.0.0.1:19420/pair#token=<一次性随机令牌>`（5 分钟时效，fragment 避免进日志/请求行）。用户在浏览器打开、点确认 → 双向人工在场。配对页 CSP `frame-ancestors 'none'` + `X-Frame-Options: DENY` + JS 校验 top===self。成功后签发长期凭据，两端落盘，重启不丢配对。浏览器名扩展自报，重名加后缀。Agent 可在对话中直接给出链接引导用户。
- **重连**：执行器指数退避（1s 起、封顶 30s）无限重试（挂在 MV3 alarms 心跳上）；宿主只能由 CLI 拉起。凭据被 unpair/失效 → 停止重试、图标置灰、提示重新配对。
- **执行中掉线**：宿主 10s 宽限等重连补交结果，期满 `EXECUTOR_OFFLINE`，语义为**结果未知**（副作用可能已发生），message 明示。执行器重连后按调用 id 清理孤儿 tab。
- 残余风险明确接受：本地恶意进程可窃取凭据，配对仪式不防它。

## 并发与队列

每执行器并发上限默认 4，浏览器端可配置；超限排队（无人为队列上限，资源耗尽按系统错误显式返回）；执行器 UI 可见当前任务队列。Agent 并行 = 同时起多个 CLI 进程，宿主合流。

## 安装与批准

仅本地文件安装（选择/粘贴 `.agent.js`）。批准卡片展示事实：名称、描述、`@match`、`@entry`、参数契约摘要、`@visible` 标注、完整代码可查看。任何内容变更 = 新安装，重新批准。无 URL 订阅安装。

## 部署事实（写进用户文档）

- Chrome/Edge 138+：扩展详情页开启 "Allow User Scripts"；138 之前：开发者模式。
- Firefox 136+：`userScripts` 为 optional permission，运行时请求。