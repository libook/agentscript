---
name: agentscript
label: AgentScript 页面操作
description: 安全地将任何网站转换成 Agent 可调用的工具：通过 agentscript 命令行让 Agent 以受控方式使用用户浏览器里的页面——发现并调用已安装的能力读取或操作页面，以及把用户的需求写成新的 .agent.js 脚本并校验。
disable-model-invocation: true
metadata:
  author: lidyt@dcits.com
  version: 1.3.2
---

# AgentScript 页面操作

**安全地将任何网站转换成 Agent 可调用的工具。** `agentscript` 让 Agent 操作用户真实浏览器里的页面。它的安全模型只有一条：**代码只经用户人工批准进入系统，Agent 的调用通道里永远只有「能力名 + JSON 参数」**。因此：

- 你不能在浏览器里凭空执行任意代码；能做的只有用户已安装的能力。
- 你不能替用户批准安装脚本；安装始终由用户在浏览器扩展的选项页确认。
- 每条命令向 stdout 输出**单行 JSON**，用 `ok` 判断成败；退出码 `0` 成功 / `1` 能力错误 / `2` 系统错误。失败时的 `error.code` 是处置依据，`error.message` 给出细节（行号、候选列表、下一步提示）。

## 调用方式（先读）

本技能是纯文本入口，不含二进制。宿主由安装器装到操作系统标准位置，不要求已加入 `PATH`。下文与 `references/` 里的 `agentscript <参数>` 一律通过本目录的解析脚本调用：

- Windows（PowerShell）：`powershell -ExecutionPolicy Bypass -File <本技能目录>\scripts\agentscript.ps1 <参数>`；装有 PowerShell 7 时也可用 `pwsh -File ...`。
- macOS / Linux：`sh <本技能目录>/scripts/agentscript.sh <参数>`。

解析脚本按 `AGENTSCRIPT_BIN` → `PATH` 上的 `agentscript` → 各平台标准安装位置（含 Cargo 用户级安装目录 `~/.cargo/bin`、`%USERPROFILE%\.cargo\bin` 回退）查找宿主，找到后把参数原样转发，stdout 与退出码与宿主一致；它自己不下载、不安装、不升级，也不修改 `PATH`。

### 宿主未安装（`HOST_NOT_INSTALLED`）

解析脚本找不到宿主（或 `AGENTSCRIPT_BIN` 指向无效文件）时输出（退出码 `2`）：

```json
{"ok":false,"error":{"code":"HOST_NOT_INSTALLED","message":"…"}}
```

这时不要原样重试。用用户的语言把 message 里的当前平台与安装途径讲清楚，并按下面的规则处理：

- **Windows x64**：本技能自带 `scripts/install.ps1`，它只做三件事：从官方 GitHub Releases 下载安装器 `agentscript-windows-x64-setup.exe`、按 `SHA256SUMS` 校验、运行安装器。
  - 代为执行前**必须**先向用户说明会联网下载并执行安装程序，取得用户明确同意。同意后在本技能目录运行：
    `powershell -ExecutionPolicy Bypass -File scripts\install.ps1`
  - 用户没有明确同意，或想自己安装：把这条命令或发布页 `https://github.com/libook/agentscript/releases/latest` 交给用户，等用户装好。
  - 安装器目前**没有代码签名**：提醒用户 Windows SmartScreen 可能提示「Windows 已保护你的电脑」，需点「更多信息」→「仍要运行」。用户拒绝承担该风险时不要继续。
- **macOS / Linux**：目前没有官方安装包，按 message 引导用户用 Cargo 安装发布版（`cargo install --git https://github.com/libook/agentscript --tag <最新发布 tag，如 v0.7.3> --locked agentscript`，tag 见 `https://github.com/libook/agentscript/releases/latest`）或等待官方安装包；不要自行下载或编译安装。
- 安装脚本以退出码 `0` 结束并且用户确认后，再重新执行原命令；不要仅凭脚本输出宣称安装成功。

### 升级宿主（`agentscript upgrade`）

遇到 `EXECUTOR_INCOMPATIBLE`、界面提示扩展与宿主版本不兼容，或用户要求升级宿主时：

1. 先运行 `agentscript upgrade --check`（只读取发布元数据，不下载安装器），把当前版本 `currentVersion` 与最新版本 `latestVersion` 告诉用户。`upToDate: true` 说明已是最新，不要升级。
2. 有新版本时，**必须先向用户说明会联网从 GitHub Releases 下载安装器并运行**，取得明确同意后才可运行 `agentscript upgrade`。自动安装目前仅支持 Windows x64；其他平台会返回带 Cargo 命令的 `SYSTEM` 错误，把命令交给用户。
3. `{"ok":true,"result":{"…","installerStarted":true,"note":"…"}}` 只表示安装器已在后台静默启动：等几秒后重新运行原命令或 `agentscript --version`，确认版本变为 `latestVersion` 后再告诉用户升级完成。
4. 失败时如实转告 `error.message`（下载失败、校验失败或宿主未能停止）；不要反复重试，也不要从其他来源下载安装器。
5. 宿主不做后台自动更新；不要在用户未要求时自行运行 `agentscript upgrade`。

## 入口

| 用户要做什么 | 读什么 |
|---|---|
| 在页面上读数据、点按钮、填表提交 | [调用能力](references/call.md) |
| 现有能力不够用，或用户要为新站点写脚本 | [编写脚本](references/script.md) |
| 不确定现有能力够不够 | 先按 [调用能力](references/call.md) 的发现流程查，确认没有再读 [编写脚本](references/script.md) |

## 总体执行原则

1. **先发现、再取契约、最后调用。** 固定顺序：`agentscript list [关键词...]` 挑能力 → `agentscript describe <标识>` 拿参数与返回契约 → `agentscript run <标识> --params '<json>'`。不要凭记忆猜能力名、参数名或返回字段。
2. **只信 stdout 的 JSON。** 整行解析；判断看 `ok` 与 `error.code`，不要靠中文文案做分支。
3. **写操作先与用户确认。** 会改站点数据的能力（描述或名称含提交、保存、删除、发送等），执行前把能力、参数和影响讲清楚。`EXECUTOR_OFFLINE` 的「结果未知」不要盲目重试。
4. **脚本只产出文件，不安装。** 写好用 `agentscript validate <file>` 校验通过，再把文件和标识交给用户，由用户在选项页安装批准；不要声称已经装好或可以立即调用。
5. **能力缺失不是失败。** `CAPABILITY_NOT_FOUND` 先看 message：说「已停用」就请用户去选项页启用；说「有执行器离线」就先 `agentscript status` 并请用户打开浏览器；确认没有这个能力，再走编写脚本流程。
6. **页面不兼容不要重试。** `PAGE_INCOMPATIBLE` 表示脚本的兼容性断言判断当前页面已不适配（常见于站点改版）。重试不会解决；把 message 里的原因转告用户，说明脚本需要作者更新或停用。
7. **版本不兼容不要重试。** `EXECUTOR_INCOMPATIBLE` 表示扩展与宿主版本不兼容（要求主版本和次版本一致）。凭据仍有效、无需重新配对；请用户更新扩展或 CLI 使两者版本一致（Windows 宿主可在说明并取得同意后运行 `agentscript upgrade`，先用 `agentscript upgrade --check` 看是否有新版本），并可用 `agentscript status` 查看 `extensionVersion` / `compatible` / `incompatibleReason`。
8. **取消要分清语义。** `INVOCATION_CANCELLED` 的 message 区分两种：排队中取消＝确定未执行，可直接重跑；执行中取消＝已强制关闭临时页面，**副作用可能已发生**，写操作先请用户人工确认再决定是否重试。需要撤销调用或清空积压排队时用 `agentscript tasks` 查看、`agentscript cancel <id...>` 或 `agentscript cancel --queued`（这两条命令不拉起宿主，宿主没跑会报 `HOST_NOT_RUNNING`）。
9. **越权请求不要重试。** `PERMISSION_DENIED` 表示脚本自身的网络请求超出当前页同源范围（跨域/跨端口/跨 scheme），或使用了 `@methods` 未声明的方法——这是平台强制边界，请求没有发出。按 message 修改脚本（改为同源请求，或在元数据补充 `@methods`）并请用户重新批准，不要原样重跑。

本技能不需要本地配置；解析脚本只调用本机宿主，不联网、不保存凭据。只有用户明确同意后运行 `scripts/install.ps1` 或 `agentscript upgrade` 时，才会从 GitHub Releases 下载官方安装器并按 `SHA256SUMS` 校验。
