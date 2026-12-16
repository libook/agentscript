---
name: agentscript-cli
label: AgentScript 页面操作
description: 安全地将任何网站转换成 Agent 可调用的工具：通过 agentscript 命令行让 Agent 以受控方式使用用户浏览器里的页面——发现并调用已安装的能力读取或操作页面，以及把用户的需求写成新的 .agent.js 脚本并校验。
disable-model-invocation: true
metadata:
  author: lidyt@dcits.com
  version: 1.0.0
---

# AgentScript 页面操作

**安全地将任何网站转换成 Agent 可调用的工具。** `agentscript` 让 Agent 操作用户真实浏览器里的页面。它的安全模型只有一条：**代码只经用户人工批准进入系统，Agent 的调用通道里永远只有「能力名 + JSON 参数」**。因此：

- 你不能在浏览器里凭空执行任意代码；能做的只有用户已安装的能力。
- 你不能替用户批准安装脚本；安装始终由用户在浏览器扩展的选项页确认。
- 每条命令向 stdout 输出**单行 JSON**，用 `ok` 判断成败；退出码 `0` 成功 / `1` 能力错误 / `2` 系统错误。失败时的 `error.code` 是处置依据，`error.message` 给出细节（行号、候选列表、下一步提示）。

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
7. **版本不兼容不要重试。** `EXECUTOR_INCOMPATIBLE` 表示扩展与宿主版本不兼容（要求主版本和次版本一致）。凭据仍有效、无需重新配对；请用户更新扩展或 CLI 使两者版本一致，并可用 `agentscript status` 查看 `extensionVersion` / `compatible` / `incompatibleReason`。
8. **取消要分清语义。** `INVOCATION_CANCELLED` 的 message 区分两种：排队中取消＝确定未执行，可直接重跑；执行中取消＝已强制关闭临时页面，**副作用可能已发生**，写操作先请用户人工确认再决定是否重试。需要撤销调用或清空积压排队时用 `agentscript tasks` 查看、`agentscript cancel <id...>` 或 `agentscript cancel --queued`（这两条命令不拉起宿主，宿主没跑会报 `HOST_NOT_RUNNING`）。
9. **越权请求不要重试。** `PERMISSION_DENIED` 表示脚本自身的网络请求超出当前页同源范围（跨域/跨端口/跨 scheme），或使用了 `@methods` 未声明的方法——这是平台强制边界，请求没有发出。按 message 修改脚本（改为同源请求，或在元数据补充 `@methods`）并请用户重新批准，不要原样重跑。

本技能不需要本地配置，也不依赖任何外部服务。
