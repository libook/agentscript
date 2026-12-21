# AgentScript

<img src="packages/extension/src/icons/icon-128.png" alt="AgentScript icon" width="72" align="right">

[English](README.md) | 简体中文

**把任意网站变身成 AI Agent 可安全调用的工具！**

AgentScript 把常用的网站页面变成小型脚本（`*.agent.js`），让 AI Agent 可以像调用工具一样调用它们。你在浏览器扩展中审阅并批准每个脚本；Agent 通过本地 `agentscript` CLI 以「能力标识 + JSON 参数」发起调用。每次调用在临时标签页中运行，受你批准的站点范围与 HTTP 方法限制，把结果交回你的机器后关闭页面。代码只经你批准进入系统，Agent 的调用通道里永远只有能力标识与参数，没有代码。

> **刚从浏览器扩展商店过来？** 扩展需要同一台电脑上的本地 **AgentScript CLI（宿主）** 才能工作。按下面四步操作：安装扩展 → 安装 CLI → 配对一次 → 添加脚本。

## 快速开始（用户）

### 1. 安装浏览器扩展

- **Firefox（136+）**：从 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) 安装已签名扩展，更新随 AMO 自动下发；如弹出提示请允许「用户脚本」。
- **Chrome / Edge（135+）**：Chrome Web Store 正在审核中。上架前可从 [GitHub Releases](https://github.com/libook/agentscript/releases/latest) 下载 `agentscript-extension-chrome-X.Y.Z.zip` 解压，打开 `chrome://extensions` → 开启开发者模式 →「加载已解压的扩展程序」→ 选择解压出的目录。Chrome/Edge 138+ 还需在扩展详情页开启「允许用户脚本」。
- 每个 Release 也附带 `agentscript-extension-firefox-X.Y.Z.xpi`，它是**未签名**包，只适合 `about:debugging`「临时载入附加组件」或离线构建使用——Firefox 日常使用请优先安装 AMO 版本。

### 2. 安装 AgentScript CLI（宿主）

扩展只与本机 `127.0.0.1:19420` 上的宿主通信；它不内置也不自动安装宿主。

- **Windows x64**：从 [GitHub Releases](https://github.com/libook/agentscript/releases/latest) 下载 `agentscript-windows-x64-setup.exe` 并运行。默认安装到当前用户的 `%LOCALAPPDATA%\Programs\AgentScript\agentscript.exe`，无需管理员权限。安装包**尚未代码签名**：SmartScreen 提示时选「更多信息」→「仍要运行」。
- **macOS / Linux**：暂未提供官方安装包。已安装 Rust 的用户可运行 `cargo install --git https://github.com/libook/agentscript --tag vX.Y.Z --locked agentscript`（`vX.Y.Z` 换成最新发布 tag；二进制落在 `~/.cargo/bin/agentscript`）。
- 扩展与 CLI 的主/次版本必须一致（当前都是 `0.7.x`），二者随同一版本发布。从 GitHub 下载的产物可按 `SHA256SUMS` 校验。
- **升级**：宿主不做后台自动更新。先 `agentscript upgrade --check` 检查，再运行 `agentscript upgrade` 升级（Windows x64 自动安装，其他平台返回对应 Cargo 命令），也可以直接运行新安装包；`agentscript --version` 查看当前宿主版本。

### 3. 配对（一次）

```bash
agentscript pair
```

在装有扩展的浏览器中打开输出的链接（5 分钟内有效），点击「确认连接」。不需要注册账号，凭据只保存在你的电脑上。

### 4. 添加脚本（能力）

点击工具栏的 AgentScript 图标打开选项页，选择 `.agent.js` 文件或粘贴源码；也可以直接打开 URL 路径以 `.agent.js` 结尾的页面（或粘贴脚本 URL），通过安装横幅导入。每个脚本都必须由你批准：批准卡片会展示站点范围、排除的站点、允许的 HTTP 方法与完整代码；覆盖已有脚本时还会显示逐行 diff。

### 让 Agent 来驱动

要让 Agent 发现并调用能力、甚至编写新脚本，请通过你所用 Agent 的 skill 安装功能安装 [`skills/agentscript`](skills/agentscript/SKILL.md)。Windows 安装器也可选把它注册到 `~/.agents/skills/agentscript`（默认勾选，不覆盖已有同名目录）。该 skill 会教 Agent 使用 `agentscript list` / `describe` / `run`、编写 `.agent.js` 文件，并只在经你批准后安装。任何能运行本地命令的 Agent 都可以使用。

## 为什么选择 AgentScript

- **任意网站都能变成工具。** 一个经你审阅的 `.agent.js` 脚本就是一项能力，Agent 用能力标识和 JSON 参数即可调用——不用为每个网站做定制集成。
- **控制权始终在你手里。** 脚本只能经你批准进入系统；CLI 调用通道只传能力标识与参数，永远不传代码。你可以随时停用或删除任何能力。
- **边界由设计保证。** 每个脚本都声明可访问的站点（`@match` / `@exclude`）与可用 HTTP 方法（`@methods`），在一次性标签页中运行，且只能访问当前页同源。
- **本地运行，隐私优先。** 扩展只连接 `127.0.0.1`：没有开发者后端，没有统计分析或遥测，没有远程代码。详见[隐私政策](PRIVACY.zh-CN.md)。
- **配合你的 Agent。** 为 Agent 设计的简洁 JSON CLI，并附带说明调用与编写流程的 skill。

## 安全与隐私

- **代码只经人工批准进入系统。** 本地文件导入、从 URL 直达安装、配置包导入都必须由你在批准卡片或批量批准列表中确认；库里不保存「已批准」状态。你自己在编辑器里写或改的代码保存即视为已授权。
- **调用通道里只有能力标识与 JSON 参数。** Agent 无法凭空执行任意代码，也不能替你批准安装；它只能调用你已安装并启用的能力。
- **平台强制的边界**：
  - **站点匹配 / 站点排除**：`@match` 决定脚本能在哪些页面运行，`@exclude` 在其内再排除；入口渲染结果、注入前实际 URL 与注入后 `location.href` 三道检查都按同一规则校验。
  - **方法白名单**：`@methods` 控制脚本可用的 HTTP 方法（默认只有 `GET`、`HEAD`，声明即完整白名单）。
  - **同源网络边界**：脚本自身发出的请求只能指向当前页同源（协议、主机、有效端口一致）；跨域或未声明的方法在发出前就被拒绝（`PERMISSION_DENIED`），脚本无法声明放宽。
  - **一次性临时页**：每次调用开新标签页执行，结束后关闭；脚本之间不共享状态。
- **审批与记录可审计**：批准卡片展示站点范围、排除范围、方法与完整代码；覆盖已有脚本时额外给出元数据逐项对比与脚本体行级 diff。`list` / `describe` 不向 Agent 暴露 `@match`/`@exclude`/`@methods`。调用记录由扩展写入，Agent 无法篡改。
- **数据只留本地**：脚本、设置、配对凭据与调用记录保存在浏览器的本地扩展存储中；宿主状态保存在 `~/.agentscript/`。不会向开发者或任何第三方发送数据。详见[隐私政策](PRIVACY.zh-CN.md) · [English](PRIVACY.md)。
- **不是防蓄意恶意代码的沙箱**：网络边界覆盖常见请求入口，但批准时仍应阅读完整代码；详见 [ADR-0021](docs/adr/0021-script-network-boundary-and-method-whitelist.md)。

## 已知边界

- Safari 暂不支持（v2 计划）；Edge 与 Chrome 同内核，未单独验收。
- 后台标签页的定时器被浏览器节流到约 1 秒级；时间敏感或依赖页面定时器的脚本应设 `@visible true`。
- 脚本运行在隔离 world，只能读写 DOM 与同源请求；没有 GM_* API，不能跨域请求，不能读取页面 JS 变量。
- 单页面能力：执行期间页面发生整页导航会中断脚本；跨页流程由 Agent 串联多个能力完成。
- 宿主端与扩展要求主版本与次版本一致（修订号可不同）；不一致时扩展保留凭据并进入 `incompatible` 状态，更新任意一端即可恢复。

## CLI 速览

所有命令向 stdout 输出单行 JSON：`{"ok":true,"result":...}` 或 `{"ok":false,"error":{"code","message"}}`；退出码 `0` 成功 / `1` 能力错误 / `2` 系统错误。

| 命令 | 作用 |
|---|---|
| `agentscript list [关键词...] [--full]` | 能力清单（默认只有 `id` 与 `description`） |
| `agentscript describe <标识...>` | 取能力契约（参数、返回、入口、超时），逐项返回 |
| `agentscript run <标识> --params '<json>' [--browser <name>]` | 调用能力 |
| `agentscript validate <file>` | 本地校验 `.agent.js`，不拉起宿主 |
| `agentscript pair` / `unpair <name>` | 生成配对链接 / 撤销配对 |
| `agentscript status` | 执行器连接与队列状态（不自动拉起宿主） |
| `agentscript tasks` / `cancel <id...>` / `cancel --queued` | 查看与取消调用、清空排队项（不自动拉起宿主） |
| `agentscript upgrade [--check]` | 检查或安装宿主更新（Windows x64 自动安装） |
| `agentscript --version` | 输出当前宿主版本 |
| `agentscript stop` | 停止宿主守护进程（下次实际调用会自动拉起） |

常用错误码：`HOST_NOT_INSTALLED`（解析脚本找不到宿主）、`PERMISSION_DENIED`（网络请求越界或方法未声明）、`URL_MISMATCH`、`PAGE_NAVIGATED`、`PAGE_INCOMPATIBLE`、`TIMEOUT`、`SCRIPT_ERROR`、`RESULT_TOO_LARGE`、`INVOCATION_CANCELLED`、`EXECUTOR_OFFLINE`、`EXECUTOR_INCOMPATIBLE`、`CAPABILITY_NOT_FOUND`。完整列表与处置见[用户指南 · 错误码](docs/user-guide.md#错误码)。

## 文档

**面向用户**

- [用户指南](docs/user-guide.md)：安装、脚本格式、批准与批量批准、脚本库、配置包、调用记录、任务页、错误码、排障与已知边界
- [隐私政策](PRIVACY.zh-CN.md) · [English](PRIVACY.md)
- [安全策略](SECURITY.zh-CN.md) · [English](SECURITY.md)
- [术语表](GLOSSARY.md)：能力、脚本、批准、调用记录、站点匹配、宿主安装器、解析脚本等术语的准确含义
- [Firefox Add-ons 上架页面](https://addons.mozilla.org/addon/agentscript/)（已签名 Firefox 扩展）

**面向脚本作者与 Agent**

- [`skills/agentscript`](skills/agentscript/SKILL.md)：给 Agent 的技能说明（解析脚本、调用流程与编写规范）
- [`examples/`](examples/)：可安装的演示脚本、配置包与本地演示站点

**面向开发者与贡献者**

- 下方[从源码构建](#从源码构建)与[写一个能力](#写一个能力)
- [参与贡献](CONTRIBUTING.zh-CN.md) · [English](CONTRIBUTING.md)、[维护者](MAINTAINERS.md)、[开发约定](AGENTS.md) 与 [`docs/agents/`](docs/agents/)（测试规则、发版检查清单见 [releasing.md](docs/agents/releasing.md)）
- [架构决策记录](docs/adr/)：ADR-0001 ～ ADR-0026（代码与调用分离、配对通道、临时页、CSP 安全解析、批准为事件、版本兼容、取消调用、网络权限、Rust 宿主重写、宿主分发与安装布局等）
- [第三方软件声明](THIRD_PARTY_NOTICES.md)、[CHANGELOG](CHANGELOG.md)

## 从源码构建

日常使用请直接按上方步骤从扩展商店与 CLI 安装包安装。以下命令均在**源码根目录**执行（宿主需要 Rust stable，扩展需要 Node.js 22+）：

```bash
npm install
npm run build -w @agentscript/extension
cargo build --release -p agentscript   # 产出 target/release/agentscript（Windows 为 agentscript.exe）
cargo install --path crates/host       # 可选：安装到 PATH（~/.cargo/bin），直接使用 agentscript
```

1. **加载扩展**
   - Chrome/Edge：`chrome://extensions` → 开发者模式 →「加载已解压的扩展程序」→ 选 `packages/extension/dist/chrome`。**138+ 还需在扩展详情页开启「允许用户脚本」（Allow User Scripts）**。
   - Firefox：`about:debugging` →「临时载入附加组件」→ 选 `packages/extension/dist/firefox/manifest.json`，并在权限中允许「用户脚本」。（日常使用也可直接安装 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) 上的已签名版本。）
2. **配对（一次）**：运行 `agentscript pair`，在已装扩展的浏览器中打开输出的链接（5 分钟有效）并点击「确认连接」。
3. **装脚本**：打开扩展选项页，选择 `examples/` 下的若干 `.agent.js`（支持多选，走批量批准列表），或直接导入 `examples/config-pack-demo.json` 一次装齐八个演示脚本——批准仍需你手动勾选。
4. **试跑**（内置演示站点，不依赖外部网站）：

```bash
npm run demo                                                     # 监听 http://127.0.0.1:8787
# 另开终端：
agentscript list                                                # 能力清单：只有 id 与 description
agentscript describe agentscript-examples/get-item              # 取契约：参数、返回、入口
agentscript run list-items                                      # {"ok":true,"result":{"ids":["apple","pear","plum"]}}
agentscript run get-item --params '{"id":"apple"}'               # 读页面
agentscript run submit-note --params '{"note":"第一条备注"}'      # 写操作
curl http://127.0.0.1:8787/api/notes                             # 验证写操作已落到站点
```

## 写一个能力

一个能力 = 一个 `.agent.js` 文件：元数据块 → `@schema` 块 → 脚本体。

```js
// ==AgentScript==
// @name        get-item
// @namespace   agentscript-examples
// @description 读取演示站点单个条目的标题与价格
// @version     1.0.0
// @match       http://127.0.0.1/*
// @entry       http://127.0.0.1:8787/items/{{id}}
// @timeout     30
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": { "id": { "type": "string", "description": "条目 id，由 list-items 获得" } },
    "required": ["id"],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": { "id": { "type": "string" }, "title": { "type": "string" } },
    "required": ["id", "title"]
  }
}
*/
({
  assertCompatible() {
    // 每次调用先确认页面结构仍是脚本期待的样子；必须显式 return true
    if (!document.querySelector('h1.title')) throw new Error('页面没有 h1.title：可能被重定向或条目不存在');
    return true;
  },
  async run(params) {
    const title = document.querySelector('h1.title');
    return { id: params.id, title: title.textContent.trim() };
  },
})
```

元数据标签：`@name`（必填）、`@namespace`（身份 = 命名空间 + 名称）、`@description`（`list` 里唯一的判断依据）、`@version`（仅展示）、`@match`（必填，可多条，支持可选端口）、`@exclude`（可多条，语法同 `@match`）、`@methods`（可选，默认 `GET, HEAD`）、`@entry`（必填，带 `{{参数}}` 的 URL 模板）、`@timeout`（秒，默认 30）、`@visible`（`true` 时前台开页）。

- 脚本体可写函数表达式 `async (params) => ...`，或对象 `({ assertCompatible?, run })`。
- 兼容性断言 `assertCompatible` 先于 `run` 执行；只有严格 `await assertCompatible(params) === true` 才继续，否则调用以 `PAGE_INCOMPATIBLE` 结束、主体不执行、页面立即关闭、不自动重试。
- 脚本只能访问当前页同源，且受 `@methods` 约束；返回值必须可 JSON 序列化，上限 1 MiB。
- 写完先本地校验：`agentscript validate path/to/script.agent.js`（不连宿主、不安装，给出错误码与行号）。

Agent 侧编写与调用规范见 [`skills/agentscript`](skills/agentscript/SKILL.md)。

## 组件

| 组件 | 位置 | 职责 |
|---|---|---|
| 宿主端（Host） | `crates/host` | Rust 实现的本地守护进程 + CLI（单一可执行文件 `agentscript`）。任何 `agentscript` 命令都会自动拉起宿主（仅监听 `127.0.0.1:19420`）；不保管脚本，不缓存契约，运行时不依赖 Node.js。 |
| 执行器（Executor） | `packages/extension` | 浏览器扩展（Chrome/Edge 135+、Firefox 136+，同一套代码）。脚本的唯一保管者与执行者。 |
| 核心（Core） | `packages/core` | `.agent.js` 解析、`@match`/`@exclude` 模式校验、参数校验（纯解释执行，兼容扩展 CSP，不用 `eval`）。 |

## 开发

```bash
npm test                       # Rust 宿主测试 + 全部 JS 工作区测试
npm run test:host              # 只跑 Rust 宿主：cargo test --workspace
npm test -w @agentscript/extension   # 只跑扩展测试
npm run demo                   # 启动本地演示站点 127.0.0.1:8787
```

测试与代码放在一起：Rust 宿主在 `crates/host/src/` 内联单元测试与 `crates/host/tests/` 集成测试；扩展与 core 在 `packages/*/test/`；可安装的示例脚本在 `examples/`。扩展构建产物 `packages/extension/dist/` 与 Rust 构建产物 `target/` 已在 `.gitignore` 中；扩展用 `npm run build -w @agentscript/extension` 重建，宿主用 `cargo build --release -p agentscript` 重建。
