# WebMCP 报告事实核查

- 核查日期：2026-12-25；对应 GitHub issue #2。只用一手来源（W3C CG 规范与源码提交、Chrome 官方文档/博客/Chrome Status、Lighthouse 源码、npm registry、项目仓库与 README）。
- 前提：「WebMCP 分析报告」原文不在仓库或 issue 中；下文把 issue #2 的转述当作「报告说法」，并区分「报告写作时点」与「2026-12-25 现状」。

## 0. 结论速览

报告核心事实在 **2026-12-23 之前的一手来源里基本都对得上**（`document.modelContext`、三个 `*Hint`、`execute(input, { signal })`、Lighthouse 40 工具警告、`create-event` vs `start-event-creation`）。但 **2026-12-14 至 12-24 规范发生了入口级改写**：`document.modelContext` → `window.toolManager` + `ToolSource` + `Tool#execute()`，四个 boolean 注解 → 三个 enum hint。把旧 API 当作「现行规范」的表述今天都已过时；Chrome 文档与 origin trial 实现仍停留在旧 API，规范与实现已分叉。

## 1. 时间线（均为一手来源）

| 日期 | 事件 | 出处 |
|---|---|---|
| 2025-08-13 | 首版 explainer 发布（3 名 Microsoft + 3 名 Google 作者）；原始 API 为 `navigator.modelContext.provideContext()` | [README @ a7191cb0](https://github.com/webmachinelearning/webmcp/blob/a7191cb0/README.md)、[proposal.md#L55-L59](https://github.com/webmachinelearning/webmcp/blob/a7191cb0/docs/proposal.md#L55-L59) |
| 2025-09-25 | W3C WebML CG charter 生效，交付物列出 WebMCP API | [charter](https://webmachinelearning.github.io/charter/) |
| 2026-02-10 | Chrome：WebMCP early preview（Chromium `146.0.7672.0`+，flag） | [webmcp-epp](https://developer.chrome.com/blog/webmcp-epp) |
| 2026-05-27 | 规范把 `modelContext` 从 `Navigator` 移到 `Document`（#184） | [c7b5c702](https://github.com/webmachinelearning/webmcp/commit/c7b5c702) |
| 2026-06-09 | Chrome 149 开放 WebMCP origin trial | [博客](https://developer.chrome.com/blog/ai-webmcp-origin-trial) |
| 2026-09-16 / 09-18 | Lighthouse 加入 40 工具警告（#17221），随 v13.5.0 发布 | [912e85f6](https://github.com/GoogleChrome/lighthouse/commit/912e85f6)、[v13.5.0](https://github.com/GoogleChrome/lighthouse/releases/tag/v13.5.0) |
| 2026-10-08 | 规范暂时移除 Declarative API（#338） | [14ae813c](https://github.com/webmachinelearning/webmcp/commit/14ae813c) |
| 2026-12-14 / 12-18 | 引入 `ToolManager`（#416）、`Tool.execute()`（#420） | [fe892a91](https://github.com/webmachinelearning/webmcp/commit/fe892a91)、[2821e35d](https://github.com/webmachinelearning/webmcp/commit/2821e35d) |
| 2026-12-23 | boolean 注解改 enum hint（#407）；`getTools()`→`ToolSource`（#435）；`tools` 策略→`tool-composition`（#433）；explainer 改写（#437） | [8cdb8b9e](https://github.com/webmachinelearning/webmcp/commit/8cdb8b9e)、[5fe921c5](https://github.com/webmachinelearning/webmcp/commit/5fe921c5)、[df49572f](https://github.com/webmachinelearning/webmcp/commit/df49572f) |
| 2026-12-24 | 现行规范发布（Draft CG Report, 24 December 2026）；`exposedTo`→`exposedToOrigins`（#439） | [规范](https://webmachinelearning.github.io/webmcp/)、[33c77fa7](https://github.com/webmachinelearning/webmcp/commit/33c77fa7) |

## 2. 逐条核查

### 2.1 草案现状

#### 2.1.1 谁推进、什么阶段 —— **属实**（需限定「CG 草案，不是 W3C 标准」）

- 规范页：`Status: CG-DRAFT`，原文 "This specification was published by the Web Machine Learning Community Group. It is not a W3C Standard nor is it on the W3C Standards Track."（[规范](https://webmachinelearning.github.io/webmcp/)、[index.bs#L1-L18](https://github.com/webmachinelearning/webmcp/blob/33c77fa7/index.bs#L1-L18)）；CG [charter](https://webmachinelearning.github.io/charter/) 的 Specifications 交付物列出 WebMCP API。
- Editors：Brandon Walderman (Microsoft)、Khushal Sagar (Google)、Dominic Farolino (Google)、Samuel Dallstream (Microsoft)（[index.bs#L9-L12](https://github.com/webmachinelearning/webmcp/blob/33c77fa7/index.bs#L9-L12)）。即 **W3C CG 托管、微软+谷歌编辑、Chrome 主导实现**。
- 若称「W3C 标准 / 已进 Standards Track / 只有 Chrome 在做」则**不准确**：Edge 也有 origin trial（150）；Mozilla 立场 positive、WebKit oppose（[implementation-status.md](https://github.com/webmachinelearning/webmcp/blob/main/implementation-status.md)、[mozilla#1412](https://github.com/mozilla/standards-positions/issues/1412)、[WebKit#670](https://github.com/WebKit/standards-positions/issues/670)）。

#### 2.1.2 入口 API 的形状 —— **写作于 12-23 前属实；以 12-25 现行规范看不成立（部分属实）**

- 2026-05-27 至 12-13，规范入口确为 `document.modelContext`：`partial interface Document { [SecureContext, SameObject] readonly attribute ModelContext modelContext; }`，含 `registerTool` / `waitForToolsUntil` / `getTools` / `executeTool` 与 `ontoolchange` 等事件（[index.bs @ 818b5c04 L780-L810](https://github.com/webmachinelearning/webmcp/blob/818b5c04/index.bs#L780-L810)）。
- **现行规范已无 `document.modelContext`、无 declarative**（该版 `index.bs` 中两词计数为 0）。现行为：`partial interface Window { [SecureContext] readonly attribute ToolManager toolManager; }`（[#L1055-L1057](https://github.com/webmachinelearning/webmcp/blob/33c77fa7/index.bs#L1055-L1057)）；`ToolManager.registerTool(tool, options)` + `waitForToolsUntil(promise)`（[#L1077-L1081](https://github.com/webmachinelearning/webmcp/blob/33c77fa7/index.bs#L1077-L1081)）；`new ToolSource(windowProxy, options)` → `.tools` / `.onchange`，取代 `getTools()`（[#L1592-L1600](https://github.com/webmachinelearning/webmcp/blob/33c77fa7/index.bs#L1592-L1600)）；`Tool.execute(inputObject, { signal })`（[#L1951-L1963](https://github.com/webmachinelearning/webmcp/blob/33c77fa7/index.bs#L1951-L1963)）。
- Chrome 未同步改名：文档（2026-11-26 更新）仍以 `document.modelContext.registerTool(...)` 为主角，并提到 Chrome 153/155/156/160 行为差异（[imperative-api](https://developer.chrome.com/docs/ai/webmcp/imperative-api)）。Lighthouse 采集器注释（2026-11）：`navigator.modelContext` = Chrome 143–151（150 弃用、152 移除）；`document.modelContext` 自 Chrome 150 起，计划 M161 后移除；`window.toolManager` 自 M161 并行发布（[webmcp.js#L155-L162](https://github.com/GoogleChrome/lighthouse/blob/main/core/gather/gatherers/webmcp.js#L155-L162)）。
- Declarative API（`<form toolname tooldescription toolautosubmit>` 等）只在 Chrome 实现与文档中（[declarative-api](https://developer.chrome.com/docs/ai/webmcp/declarative-api)，2026-09-25 更新），规范已于 10-08 移除。Chrome 的 `tools` 权限策略与 `exposedTo`，在现行规范为 `tool-composition` 与 `exposedToOrigins`（#433、#439）。

#### 2.1.3 正式支持 / origin trial —— **origin trial 属实；「已正式支持」不属实**

- Origin trial：Chrome 149 起（[博客 2026-06-09](https://developer.chrome.com/blog/ai-webmcp-origin-trial)）。Chrome Status API（`accurate_as_of: 2026-12-23`）：trial `desktop 149–156`、`android 149`；ship milestone `162`、状态 "Proposed"、`is_released: false`、`shipping_year: 2027`（[chromestatus](https://chromestatus.com/feature/5117755740913664)）。
- Early preview 需 Chromium `146.0.7672.0`+ 与 `#enable-webmcp-testing`（[WebMCP 文档](https://developer.chrome.com/docs/ai/webmcp)）。其他平台：Edge 150 有 OT；Firefox/Safari 无实现（positive / oppose）；ChatGPT Desktop、Opera AI 已支持；Brave 预计 2027-01-05；Meta Ray-Ban Display coming soon（[implementation-status.md](https://github.com/webmachinelearning/webmcp/blob/main/implementation-status.md)）。

### 2.2 三个 `*Hint` 与 `execute(input, { signal })`

#### 2.2.1 名字、定义、归属 —— **在 2026-12-23 前属实；今天已被 enum hint 取代**

规范 12-23 前原文（[index.bs @ 53f1886d L1380-L1391](https://github.com/webmachinelearning/webmcp/blob/53f1886d/index.bs#L1380-L1391)）：

```webidl
dictionary ToolAnnotations {
  boolean readOnlyHint = false;
  boolean untrustedContentHint = false;
  boolean consequentialHint = false;
  boolean debugging = false;
};
dictionary ToolExecuteCallbackOptions { required AbortSignal signal; };
callback ToolExecuteCallback = Promise<any> (object inputObject, ToolExecuteCallbackOptions options);
```

Chrome 文档（[imperative-api](https://developer.chrome.com/docs/ai/webmcp/imperative-api)）原文要点（三者均为 boolean，默认 `false`）：

- `readOnlyHint`："When `true`, indicates that the tool only reads information and does not modify the state of the application or system…"
- `untrustedContentHint`："When `true`, indicates that the tool's output contains untrusted data from the perspective of the tool author…"（需 sanitization / delimiting 等处理以缓解间接 prompt injection）
- `consequentialHint`："When `true`, indicates that executing the tool results in significant, real-world, or non-reversible actions…"（可据此强制用户确认）
- **第四个 `debugging`**（boolean，默认 `false`，"available from Chrome 156"）；称「只有三类注解」**不完整**。`readOnlyHint` 至迟见于 2026-03 规范（[fe84c677](https://github.com/webmachinelearning/webmcp/blob/fe84c677/index.bs)），其余加入于 2026-04-23（[#169](https://github.com/webmachinelearning/webmcp/commit/a99ffd25)）、09-03（[#217](https://github.com/webmachinelearning/webmcp/commit/7b3f50f3)）、09-17（[#253](https://github.com/webmachinelearning/webmcp/commit/8a82bb78)）。
- **MCP vs WebMCP**：MCP 的 `ToolAnnotations` 只有 `title`、`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`（[MCP schema 2026-07-28#L1916-L1956](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/schema/2026-07-28/schema.ts#L1916-L1956)）。所以 **`readOnlyHint` 与 MCP 同名，但属 WebMCP 规范自己的 `ToolAnnotations`；`consequentialHint`、`untrustedContentHint` 为 WebMCP 专有。** 统称「MCP 注解」→ **不准确**；称「WebMCP 工具注解」→ **属实**（12-23 前）。
- **时效**：2026-12-23 [#407](https://github.com/webmachinelearning/webmcp/commit/8cdb8b9e) 把上述 4 个 boolean 换成 3 个 enum：`effectHint`（"unknown" | "none" | "modifies" | "consequential"，合并 readOnlyHint 与 consequentialHint）、`outputTrustHint`（"unknown" | "trusted" | "untrusted"）、`audienceHint`（"unknown" | "user" | "developer"）。现行 IDL 见 [index.bs#L1373-L1396](https://github.com/webmachinelearning/webmcp/blob/33c77fa7/index.bs#L1373-L1396)。**截至 12-25 三个 `*Hint` 已不在规范中**，Chrome 文档仍用旧 boolean。

#### 2.2.2 `execute(input, { signal })` —— **属实**

- 规范：`callback ToolExecuteCallback = Promise<any> (object inputObject, ToolExecuteCallbackOptions options);` + `dictionary ToolExecuteCallbackOptions { required AbortSignal signal; };`（[index.bs#L1387-L1391](https://github.com/webmachinelearning/webmcp/blob/53f1886d/index.bs#L1387-L1391)；现行版仍在 [#L1398-L1402](https://github.com/webmachinelearning/webmcp/blob/33c77fa7/index.bs#L1398-L1402)）。现行 `ToolExecuteOptions { AbortSignal signal; }` 用于 `Tool#execute()`（[#L2398-L2402](https://github.com/webmachinelearning/webmcp/blob/33c77fa7/index.bs#L2398-L2402)）。
- Chrome 文档："The `execute` function receives an `AbortSignal` parameter named `signal` as its second argument…"，示例 `execute: async ({ url, priority }, { signal }) => { … await fetch(url, { priority, signal }); … }`（[imperative-api](https://developer.chrome.com/docs/ai/webmcp/imperative-api)）。

### 2.3 40 工具警告、工具预算、命名规范

#### 2.3.1 「Chrome Lighthouse 审计对单页超过 40 个工具发出警告」—— **属实（细节需精确化）**

- 源码 [webmcp-registered-tools.js](https://github.com/GoogleChrome/lighthouse/blob/main/core/audits/webmcp-registered-tools.js#L39-L46)：`const MAX_RECOMMENDED_TOOLS = 40;`，warning 文案 "Registering more than {maxTools} tools is not recommended. Doing so consumes model context tokens, adds latency, and increases the risk of tool confusion."；触发条件 `imperativeResults.length + declarativeResults.length > MAX_RECOMMENDED_TOOLS`（[#L160-L162](https://github.com/GoogleChrome/lighthouse/blob/main/core/audits/webmcp-registered-tools.js#L160-L162)），即两类工具合计 **41 个起**。
- Audit `webmcp-registered-tools`：`scoreDisplayMode: INFORMATIVE`、`score: 1`（[#L52-L60](https://github.com/GoogleChrome/lighthouse/blob/main/core/audits/webmcp-registered-tools.js#L52-L60)）；PR [#17221](https://github.com/GoogleChrome/lighthouse/pull/17221)（2026-09-16）引入，首个含它的 release 为 `v13.5.0`（2026-09-18）。所在 category `agentic-browsing` 的描述写明 "This category is still under development and subject to change."（[agentic-browsing-config.js#L10-L16](https://github.com/GoogleChrome/lighthouse/blob/main/core/config/agentic-browsing-config.js#L10-L16)），并注册在 [default-config.js#L651](https://github.com/GoogleChrome/lighthouse/blob/main/core/config/default-config.js#L651)。
- 官方说明：Chrome 博客（2026-06-22）"The new Agentic browsing category in Lighthouse is available starting from M150…"；"Agentic Browsing is *informational and unbenchmarked*. The focus is on providing actionable signals (pass or fail status and warnings)…"（[agent-ready-toolkit](https://developer.chrome.com/blog/agent-ready-toolkit)、[Lighthouse 智能体浏览](https://developer.chrome.com/docs/lighthouse/agentic-browsing)）。
- 精确化：(1) 它是 **Lighthouse**（GoogleChrome 开源项目、Chrome DevTools Lighthouse 面板的引擎）里的 warning，不是浏览器硬限制，也没有叫「Chrome Lighthouse」的独立产品；(2) 位于信息性、未基准化、仍在开发的类别；(3) 与 Chrome 最佳实践「无最大工具数」不矛盾（平台限制 vs 软预算）；(4) 动态注册时机可能影响快照能否捕获全部工具。写成「Chrome 限制单页最多 40 个工具」→ **不准确**。

#### 2.3.2 工具预算原文 —— **属实（有预算建议，无硬上限数字）**

- Chrome 最佳实践（[best-practices](https://developer.chrome.com/docs/ai/webmcp/best-practices)，2026-10-30 更新）："While there isn't a maximum number of tools allowed, each tool takes up part of the context window and adds to the time for completion. The more tools you provide and the more the tools have overlap, the harder it is for the agent to pick correctly. Experiment to determine what's right for your application."
- WebMCP README（[#L407-L409](https://github.com/webmachinelearning/webmcp/blob/main/README.md#L407-L409)）："While the WebMCP specification does not define an arbitrary architectural limit on how many tools a page can register, AI models have finite context windows. Every registered tool (its name, description, and input schema) consumes tokens in the model prompt, adds to inference latency, and increases the potential for tool confusion or hallucination. Exposing too many tools (e.g., dozens or hundreds) can severely degrade agent performance…"
- 规范本身无数量上限；相关约束只有工具名 `1`–`128` 字符、`[A-Za-z0-9_.-]`、文档内唯一（[README#L133](https://github.com/webmachinelearning/webmcp/blob/main/README.md#L133)）。

#### 2.3.3 命名规范 `create-event` vs `start-event-creation` —— **与 README 原文一致（属实）；对 Chrome 指南仅部分属实**

- README（[#L425](https://github.com/webmachinelearning/webmcp/blob/main/README.md#L425)）："**Precise verbs and distinctions**: Distinguish immediate execution from initiating a workflow (e.g., `create-event` to immediately book an event vs. `start-event-creation` to navigate to an event form)."（自 2026-09-04 起存在，见 [908db09a README#L467](https://github.com/webmachinelearning/webmcp/blob/908db09a/README.md#L467)）
- Chrome 最佳实践："When writing tool names, distinguish execution from initiation… For example, `create-event` is a tool for immediate event creation, but `start-event-creation-process` is a tool that redirects the user to a form to create the event."（[best-practices](https://developer.chrome.com/docs/ai/webmcp/best-practices)）
- 即：报告引用的是 README 版；Chrome 指南第二个名字是 `start-event-creation-process`。若报告称出自「Chrome 官方指南」→ **部分属实**（名称截短）。

### 2.4 三个项目 / 工具

#### 2.4.1 `webmcp-userscripts` —— **属实：MCP-B 生态的 userscript 项目，非官方、规模小、已停更**

- [WebMCP-org/webmcp-userscripts](https://github.com/WebMCP-org/webmcp-userscripts)："TypeScript monorepo for building and testing Tampermonkey scripts which give websites WebMCP capabilities"；MIT；6 stars。属 `WebMCP-org`（MCP-B 所在组织，[WebMCP-org/.github](https://github.com/WebMCP-org/.github)），**不是 W3C**。
- 内容：向 `chatgpt`、`gmail`、`google`、`hackernews` 四站注入 MCP-B server 的脚本，加上给 AI 助手用的开发指南。最后提交 2026-02-26，其余停在 2025-08/09，约 10 个月无更新。原型级，依赖第三方站点 DOM，脆弱且不受站点方支持。

#### 2.4.2 `MCP-B`（含 `native-server`）—— **真实存在，但身份与开源状态 2025-10 后大变；按早期印象描述会不准确**

- **起源仓库已冻结**：[MiguelsPizza/WebMCP](https://github.com/MiguelsPizza/WebMCP)（Alex Nahas，2025-06-13，1104 stars，最后 push 2025-10-07）。README 写明：标准工作已迁至 webmachinelearning/webmcp；"The MCP-B extension is no longer open source. This repository represents an older version of the codebase and is maintained for historical reference only. All open source content (transports, etc.) have been ported to the WebMCP Github Org."
- **当前开源主仓库**：[WebMCP-org/npm-packages](https://github.com/WebMCP-org/npm-packages)（MIT；112 stars；push 2026-12-23；包版本 7.1.x，2026-12-14）。README 称 MCP-b "**bridges** that API to the full Model Context Protocol…"，并声明 "Built by MCP-b. Not an official W3C or MCP project."
- **polyfill 已让位官方**：`@mcp-b/webmcp-polyfill` 标记废弃（"Deprecated: wraps @w3c/webmcp-polyfill and adds temporary declarative tools; use @w3c/webmcp-polyfill directly"，最新 7.1.2）；官方 [@w3c/webmcp-polyfill](https://github.com/w3c-oss/webmcp-polyfill)（Apache-2.0，40 stars，npm 0.2.2，2026-12-10）是 W3C Open Source Program pilot 项目；`@mcp-b/webmcp-types` 等也在废弃清单（[README#L297-L303](https://github.com/WebMCP-org/npm-packages/blob/main/README.md#L297-L303)）。
- **`native-server`**：原仓库 [apps/native-server](https://github.com/MiguelsPizza/WebMCP/tree/main/apps/native-server)；`package.json`：`@mcp-b/native-server`、"Chrome Native-Messaging host (Node)"、`bin: mcp-chrome-bridge`、author Alexander Nahas、license `AGPL-3.0`。README：默认端口 12306，`streamable-http` 暴露 `http://127.0.0.1:12306/mcp`，"proxies requests from local clients to the browser extension…"，"based on mcp-chrome by hangwin"。npm 最新 `1.0.47` 发布于 **2025-08-23**，仅 9 个版本。现由 `@mcp-b/webmcp-local-relay`（最新 7.1.2）承担本地桥接，`native-server` 属遗留组件（[README#L175-L214](https://github.com/WebMCP-org/npm-packages/blob/main/README.md#L175-L214)）。
- 写成「W3C 官方参考实现」或「全部开源、持续活跃」→ **不准确**；写成「第三方社区桥接方案」→ **属实**。

#### 2.4.3 Chrome「Model Context Tool Inspector」—— **属实：Chrome 文档点名的测试扩展；但非官方支持产品、需 flag、自述无生产级安全边界**

- [beaufortfrancois/model-context-tool-inspector](https://github.com/beaufortfrancois/model-context-tool-inspector)：2025-12-05 创建，139 stars，Apache-2.0，push 2026-12-14。作者 François Beaufort（Chrome DevRel）；商店页 "Offered by François Beaufort"、开发者 Google Ireland, Ltd.、版本 `1.9.23`、更新 2026-12-14（[Chrome Web Store](https://chromewebstore.google.com/detail/model-context-tool-inspec/gbpdfapgefenggkahomfgkhfehlcenpd)）。
- 官方定位：Chrome 文档 "We've built two Chrome Extensions… Install the **Model Context Tool Inspector Extension** to experiment with an agent and see how WebMCP tools work…"；Gemini 路径需自备 API key，默认 `gemini-3.6-flash`；"These extensions are separate from Gemini in Chrome."（[WebMCP 文档](https://developer.chrome.com/docs/ai/webmcp)）。亦列于 [GoogleChromeLabs/webmcp-tools](https://github.com/GoogleChromeLabs/webmcp-tools) 的 Developer Utilities（同仓库另有 `webmcp-evals`、`webmcp-skills`）。
- 能力：侧边栏扩展，查询并表格化页面工具、可视化 input schema；可手动选工具、输入 JSON 参数执行，或用 Gemini 调用。前置：`chrome://flags` 开启 "WebMCP for testing"，README 写 Chrome `150.0.7861.0`+，商店页写 `Chrome 155.0.8052.0`+（以商店页为准）。
- 边界：README "This is not an officially supported Google product…"；商店页 "This extension does not implement production-level security boundaries. Do not use this extension while navigating untrusted websites." 属开发调试/演示工具。

## 3. 可能推翻或显著修正报告判断的事实

1. **入口替换**：`document.modelContext` 已从规范消失，改为 `window.toolManager` + `ToolSource` + `Tool#execute()`；`tools` 策略改 `tool-composition`；`exposedTo` 改 `exposedToOrigins`（#416/#420/#433/#435/#439）。以 `document.modelContext` 为「现行规范入口」的断言今天不成立。
2. **注解改名**：三个 `*Hint` boolean 于 2026-12-23 被 `effectHint` / `outputTrustHint` / `audienceHint`（默认 `"unknown"`）取代；此前还有第四个 `debugging`（Chrome 156 起）。只列三个 boolean 并称最终设计已不准确。
3. **规范与 Chrome 实现/文档分叉**：Chrome 文档（10–11 月更新）仍写 `document.modelContext`、四个 boolean、`tools` 策略与 declarative；实现自 Chrome 150 起以 `document.modelContext` 为主，M161 并行引入 `window.toolManager`。评价成熟度不能只看其中一方。
4. **Declarative API 不在规范**：2026-10-08 起移除（#338），只在 Chrome 实现与文档中存在。
5. **40 工具是 Lighthouse 软警告**：位于仍在开发、信息性、未基准化的 Agentic Browsing 类别；Chrome 最佳实践明确无最大工具数。写成「Chrome 限制 40 个工具」需修正，写成「Lighthouse 警告」成立。
6. **生态身份变化**：MCP-B 原仓库仅作历史参考、扩展已闭源；官方 `@w3c/webmcp-polyfill` 已发布，MCP-B 自弃同名 polyfill；`native-server` 自 2025-08-23 无发布，由 `@mcp-b/webmcp-local-relay` 取代；`webmcp-userscripts` 自 2026-02 停更。称其为「活跃的一体化开源栈」与现状不符。

## 4. 对报告总体可信度的判断

**总体：在写作时点（2026-12-23 前）可信度较高、事实基础扎实；但时效性脆弱，体制边界与来源归属需更严谨。**

- **对得上的**：CG 草案归属与阶段、`document.modelContext`、三个 `*Hint` 的定义、`execute(input, { signal })`、Lighthouse 40 工具警告（阈值、文案、条件）、`create-event` vs `start-event-creation`、工具预算定性表述，均能在规范、源码或 Chrome 官方文档中逐字对应，说明报告很可能直接读过规范与 Lighthouse 源码。
- **需打折扣的**：(1) **时效**：12-23/24 改写让「现行 API」类表述整体过期，必须标注时点或给新旧两套；(2) **来源归属**：`readOnlyHint` 与 MCP 同名但不是「MCP 注解」；命名对照出自 WebMCP README 而非 Chrome 指南；「Chrome Lighthouse」的准确叫法是 Lighthouse Agentic Browsing 类别的 `webmcp-registered-tools` 审计；(3) **生态**：MCP-B 闭源/迁移/废弃、`webmcp-userscripts` 停更、`native-server` 遗留，未跟上 2025-10 后变化会显得比实际更成熟；(4) **成熟度**：仍是 CG-DRAFT、非 W3C 标准；Chrome 仅 origin trial（149–156）与 flag 预览，ship milestone M162（Proposed，2027）；Firefox 无实现、WebKit oppose。
- **无法核实 / 局限**：报告原文不在仓库与 issue 中，本核查基于 issue #2 转述，报告若有 ticket 未列出的数字（用户数、性能提升、采用率）无法核对；MCP-B 的 Chrome Web Store 页面受同意墙拦截，未读取安装量/版本；Chrome Status 为动态数据（本次 `accurate_as_of: 2026-12-23`）；MCP 注解对照采用 schema `2026-07-28`。

## 5. 来源说明

以上每条事实均在句内给出出处链接（规范正文与源码提交、Chrome 文档/博客/Chrome Status、Lighthouse 源码、npm registry、各项目 GitHub 仓库与 README）。正文中未附链接的二手转述均未采用。
