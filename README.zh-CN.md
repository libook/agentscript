# AgentScript

<img src="packages/extension/src/icons/icon-128.png" alt="AgentScript icon" width="72" align="right">

[English](README.md) | 简体中文

**安全地将任何网站转换成 Agent 可调用的工具。**

AgentScript 让你把常用的网站页面写成小型脚本（`*.agent.js`），经你人工批准后安装进浏览器扩展；Agent 通过本地 CLI 以「能力标识 + JSON 参数」调用这些脚本——在临时标签页里读取或操作页面，随后关闭。代码只经你批准进入系统，Agent 的调用通道里永远没有代码。

> **项目状态：开发预览。** 目前没有通过 npm 仓库分发宿主；Firefox 扩展已在 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) 上架，Chrome Web Store 正在审核中（Edge 使用同一份 Chromium 构建）。本仓库源码与 GitHub Releases 仍是宿主、Chrome/Edge 扩展（预构建 zip）与发布校验和的来源，每个 Release 附带预构建扩展产物（`agentscript-extension-chrome-X.Y.Z.zip`、`agentscript-extension-firefox-X.Y.Z.xpi`）。安装方式见[分发与安装](#分发与安装)：skill 只含纯文本入口，宿主通过 Windows x64 安装包装到系统标准位置，Firefox 扩展从 AMO 安装。当前从源码构建请走[快速开始（从源码构建）](#快速开始从源码构建)。`npm install` 只安装扩展构建所需的依赖；宿主端是 Rust 单二进制（`crates/host`），用 Cargo 构建或 `cargo install --path crates/host` 安装，运行时不需要 Node.js。

## 分发与安装

面向普通用户的安装不依赖 PATH，也不要求在终端里配置环境；设计见 [ADR-0025](docs/adr/0025-host-last-mile-distribution.md) 与 [ADR-0026](docs/adr/0026-host-install-layout-and-install-upgrade.md)。

1. **安装 skill**：首选使用你所用 Agent 界面自带的 skill 安装功能安装 `skills/agentscript`。Windows 安装器也可选把 skill 注册到通用用户目录 `~/.agents/skills/agentscript`（默认勾选，不覆盖已有同名目录）。skill 只含 `SKILL.md` 与 `sh`/`ps1` 解析脚本，不含二进制。
2. **安装宿主**：从 [GitHub Releases](https://github.com/libook/agentscript/releases/latest) 下载 Windows x64 安装包 `agentscript-windows-x64-setup.exe` 并运行。首期只支持 Windows x64；安装包**尚未代码签名**，SmartScreen 提示时选「更多信息」→「仍要运行」。默认装到 `%LOCALAPPDATA%\Programs\AgentScript\agentscript.exe`（当前用户，无需管理员）。macOS / Linux 在各自安装包落地前，已装 Rust 的用户可从发布 tag 用 Cargo 安装发布版：`cargo install --git https://github.com/libook/agentscript --tag vX.Y.Z --locked agentscript`（二进制落在 `~/.cargo/bin/agentscript`，Windows 为 `%USERPROFILE%\.cargo\bin\agentscript.exe`）。
3. **安装浏览器扩展**：Firefox 用户直接从 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) 安装已签名扩展（按提示允许用户脚本，更新随 AMO 自动下发）。Chrome/Edge：Chrome Web Store 正在审核中；上架前可从最新 GitHub Release 下载 `agentscript-extension-chrome-X.Y.Z.zip` 解压，打开 `chrome://extensions` → 开启开发者模式 →「加载已解压的扩展程序」→ 选择解压出的目录（Chrome/Edge 138+ 还需在扩展详情页开启「允许用户脚本」）。每个 Release 仍附带 `agentscript-extension-firefox-X.Y.Z.xpi`，它是**未签名**包，只适合通过 `about:debugging`「临时载入附加组件」或离线/源码构建使用——Firefox 日常使用请优先安装 AMO 上架版本。扩展与宿主必须主/次版本一致；GitHub 下载产物可按 `SHA256SUMS` 校验。
4. **Agent 调用**：skill 的解析脚本按 `AGENTSCRIPT_BIN` → `PATH` 上的 `agentscript` → 各平台标准安装位置（Windows 另查 `%ProgramFiles%\AgentScript\agentscript.exe`；macOS 为 `/usr/local/bin`、`/opt/homebrew/bin`；Linux 为 `~/.local/bin`、`/usr/local/bin`、`/usr/bin`；末尾都回退查 Cargo 的 `~/.cargo/bin/agentscript` 或 `%USERPROFILE%\.cargo\bin\agentscript.exe`）查找宿主并原样转发命令，不需要改 PATH。找不到宿主时返回 `HOST_NOT_INSTALLED`（退出码 2）；skill 只有在**征得你明确同意后**才会运行自带的 `scripts/install.ps1` 下载官方安装器、按 `SHA256SUMS` 校验并执行，否则把命令交给你自己运行。

浏览器扩展选项页在宿主不可达时也会按当前系统给出下载入口与三步安装说明；装好后扩展自动重连，无需重新配对。宿主不做后台自动更新，升级由显式运行 `agentscript upgrade`（从 GitHub Releases 下载并校验安装器、停止正在运行的宿主后启动静默安装）或手动运行新安装包完成；`agentscript upgrade --check` 只检查最新版本，`agentscript --version` 输出当前宿主版本。

## 安全模型

- **代码只经人工批准进入系统。** 本地文件导入、从 URL 直达安装、配置包导入都必须由你在批准卡片或批量批准列表中确认；库里不保存「已批准」状态。你自己在编辑器里写或改的代码保存即视为已授权。
- **调用通道里只有能力标识与 JSON 参数。** Agent 无法凭空执行任意代码，也不能替你批准安装；它只能调用你已安装并启用的能力。
- **平台强制的边界**：
  - **站点匹配 / 站点排除**：`@match` 决定脚本能在哪些页面注入，`@exclude` 在其内再排除；入口渲染结果、注入前实际 URL 与注入后 `location.href` 三道检查都按同一规则校验。
  - **方法白名单**：`@methods` 控制脚本可用的 HTTP 方法（默认只有 `GET`、`HEAD`，声明即完整白名单）。
  - **同源网络边界**：脚本自身发出的请求只能指向当前页同源（协议、主机、有效端口一致）；跨域或未声明的方法在发出前就被拒绝（`PERMISSION_DENIED`），脚本无法声明放宽。
  - **一次性临时页**：每次调用开新标签页执行，结束后关闭；脚本之间不共享状态。
- **审批可审计**：批准卡片展示站点范围、排除范围、方法与完整代码；覆盖已有脚本时额外给出元数据逐项对比与脚本体行级 diff。`list` / `describe` 不向 Agent 暴露 `@match`/`@exclude`/`@methods`。调用记录由执行器写入，Agent 无法篡改。
- **不是防蓄意恶意代码的沙箱**：网络边界覆盖常见请求入口，但批准时仍应阅读完整代码；详见 [ADR-0021](docs/adr/0021-script-network-boundary-and-method-whitelist.md)。

## 组成

| 组件 | 位置 | 职责 |
|---|---|---|
| 宿主端（Host） | `crates/host` | Rust 实现的本地守护进程 + CLI（单一可执行文件 `agentscript`）。任何 `agentscript` 命令都会自动拉起宿主（仅监听 `127.0.0.1:19420`）；不保管脚本，不缓存契约，运行时不依赖 Node.js。 |
| 执行器（Executor） | `packages/extension` | 浏览器扩展（Chrome/Edge 135+、Firefox 136+，同一套代码）。脚本的唯一保管者与执行者。 |
| 核心（Core） | `packages/core` | `.agent.js` 解析、`@match`/`@exclude` 模式校验、参数校验（纯解释执行，兼容扩展 CSP，不用 `eval`）。 |

## 快速开始（从源码构建）

以下命令都在**源码根目录**执行。要求：Rust 工具链（stable）用于构建宿主；Node.js 22+ 用于构建扩展；Chrome/Edge 135+ 或 Firefox 136+。

```bash
npm install
npm run build -w @agentscript/extension
cargo build --release -p agentscript   # 产出 target/release/agentscript（Windows 为 agentscript.exe）
cargo install --path crates/host             # 可选：安装到 PATH（~/.cargo/bin），直接使用 agentscript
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

完整安装、脚本格式、审批、调用记录、任务页与错误码说明见 [用户指南](docs/user-guide.md)。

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
| `agentscript stop` | 停止宿主守护进程（下次实际调用会自动拉起） |

常用错误码：`HOST_NOT_INSTALLED`（解析脚本找不到宿主）、`PERMISSION_DENIED`（网络请求越界或方法未声明）、`URL_MISMATCH`、`PAGE_NAVIGATED`、`PAGE_INCOMPATIBLE`、`TIMEOUT`、`SCRIPT_ERROR`、`RESULT_TOO_LARGE`、`INVOCATION_CANCELLED`、`EXECUTOR_OFFLINE`、`EXECUTOR_INCOMPATIBLE`、`CAPABILITY_NOT_FOUND`。完整列表与处置见[用户指南 · 错误码](docs/user-guide.md#错误码)。

## 文档

- [用户指南](docs/user-guide.md)：安装、脚本格式、批准与批量批准、脚本库、配置包、调用记录、任务页、错误码、排障与已知边界
- [术语表](GLOSSARY.md)：能力、脚本、批准、调用记录、站点匹配、宿主安装器、解析脚本等术语的准确含义
- [架构决策记录](docs/adr/)：ADR-0001 ～ ADR-0026（代码与调用分离、配对通道、临时页、CSP 安全解析、批准为事件、版本兼容、取消调用、网络权限、Rust 宿主重写、宿主分发与安装布局等）
- [开发约定](AGENTS.md) 与 [`docs/agents/`](docs/agents/)：测试规则、发版与版本同步检查清单（[releasing.md](docs/agents/releasing.md)）
- [`skills/agentscript`](skills/agentscript/SKILL.md)：给 Agent 的技能说明（调用流程、解析脚本与编写脚本规范）
- [参与贡献](CONTRIBUTING.zh-CN.md)、[安全策略](SECURITY.zh-CN.md)、[隐私政策](PRIVACY.zh-CN.md)、[维护者](MAINTAINERS.md)、[第三方软件声明](THIRD_PARTY_NOTICES.md)（英文版：[Privacy policy](PRIVACY.md)）
- [Firefox Add-ons 上架页面](https://addons.mozilla.org/addon/agentscript/)（已签名 Firefox 扩展）
- [CHANGELOG](CHANGELOG.md)：版本变更

## 开发

```bash
npm test                       # Rust 宿主测试 + 全部 JS 工作区测试
npm run test:host              # 只跑 Rust 宿主：cargo test --workspace
npm test -w @agentscript/extension   # 只跑扩展测试
npm run demo                   # 启动本地演示站点 127.0.0.1:8787
```

测试与代码放在一起：Rust 宿主在 `crates/host/src/` 内联单元测试与 `crates/host/tests/` 集成测试；扩展与 core 在 `packages/*/test/`；可安装的示例脚本在 `examples/`。扩展构建产物 `packages/extension/dist/` 与 Rust 构建产物 `target/` 已在 `.gitignore` 中；扩展用 `npm run build -w @agentscript/extension` 重建，宿主用 `cargo build --release -p agentscript` 重建。

## 已知边界

- Safari 暂不支持（v2 计划）；Edge 与 Chrome 同内核，未单独验收。
- 后台标签页的定时器被浏览器节流到约 1 秒级；时间敏感或依赖页面定时器的脚本应设 `@visible true`。
- 脚本运行在隔离 world，只能读写 DOM 与同源请求；没有 GM_* API，不能跨域请求，不能读取页面 JS 变量。
- 单页面能力：执行期间页面发生整页导航会中断脚本；跨页流程由 Agent 串联多个能力完成。
- 宿主端与扩展要求主版本与次版本一致（修订号可不同）；不一致时扩展保留凭据并进入 `incompatible` 状态，更新任意一端即可恢复。
