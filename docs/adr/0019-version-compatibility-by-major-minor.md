# 版本兼容：宿主端与扩展端按主/次版本判定

宿主端（CLI + 守护进程）与浏览器扩展通过本地 WebSocket 通道通信，两者独立安装、独立升级：用户可能只更新了扩展而 CLI 还是旧版，或反过来。原先通道上只有一个 `PROTOCOL_VERSION = 1` 常量，双方都没有实际校验对端版本：版本错配时，新字段被静默忽略、新消息类型无人识别，表现成「连上了但行为诡异」或「离线」，排查成本远高于直接告诉用户去升级。

## 决定

- **兼容性只由双方同步的三段式版本号决定**：宿主端与扩展端统一 `X.Y.Z`（取自 `crates/host/Cargo.toml` / 扩展 `package.json` / manifest 版本），**主版本（major）与次版本（minor）一致即兼容**，修订号（patch）可不同。严格按 `^(\d+)\.(\d+)\.(\d+)$` 解析；版本缺失、格式非法或 major/minor 不一致，一律不兼容。
- **1.0.0 之前不兼容旧版、不做迁移**：旧扩展的 `hello` 不带 `version`，新宿主按不兼容拒绝；新扩展面对不带 `hostVersion` 的旧宿主，同样判定不兼容。旧版直接升级到同一版本即可。
- **移除 `PROTOCOL_VERSION` 常量与 `paired` / `hello_ok` 里的 `protocol` 字段**，版本号是唯一门禁。
- **握手携带版本**：
  - 扩展 `hello` 增加 `version`（manifest 版本）。
  - 宿主 `paired`、`hello_ok` 与新增的 `incompatible` 消息增加 `hostVersion`（host package 版本）；`incompatible` 同时带 `extensionVersion`。
- **不兼容时的通道行为**：
  - 宿主在 `hello` 校验凭据后校验版本；不兼容则发 `incompatible`（**不复用 `hello_rejected`**，否则扩展会删掉仍有效的凭据），随后关闭连接。不进入在线队列，但保留执行器记录供 `status` 展示。
  - 扩展在 `paired` 与 `hello_ok` 也校验 `hostVersion`，不匹配同样进入 `incompatible` 状态并断开连接。
  - 配对流程不额外拦截：不兼容时扩展**保留凭据**、不触发重新配对。
- **CLI / 宿主侧暴露**：
  - 执行器状态新增 `extensionVersion`（未上报为 `''`）、`compatible`（`true` / `false`，从未连接过为 `null`）、`incompatibleReason`（仅不兼容时，写明双方版本与规则，如「扩展版本 0.5.0 与宿主版本 0.6.0 不兼容：要求主版本和次版本一致」）。
  - 新增错误码 `EXECUTOR_INCOMPATIBLE`，全链路同步（协议码表、错误文案、下一步建议、用户指南与 CLI skill）。
  - `run` / `describe`：目标或候选执行器不兼容且无可用兼容执行器时返回 `EXECUTOR_INCOMPATIBLE`（`describe` 逐项返回，不影响其它项）。
  - `list`：无任何兼容在线执行器但存在不兼容执行器时整体返回 `EXECUTOR_INCOMPATIBLE`；否则照常返回可用能力。
  - `status` 仍 `ok: true`，如实列出各执行器状态与原因。
  - 本次不检查 CLI 与正在运行的宿主进程版本：两者来自同一个可执行文件（0.7.0 前同处一个 JS 包、同版本发布）；旧 daemon 用 `agentscript stop` 处理。
- **扩展端状态**：
  - 新增状态 `incompatible`，界面用危险色（同 `rejected`）；文案中文「扩展与宿主版本不兼容」/ 英文「Incompatible with the host」。
  - 状态提示展示双方版本与规则，并指引更新扩展或 CLI 使主版本和次版本一致；保留凭据、隐藏配对按钮（凭据仍有效）、保留手动重试。
  - 状态保持 `incompatible` 不闪烁（不闪回 `offline_wait` / `connecting`），自动按现有退避 1s→5s 重试；对方升级后握手成功自动恢复 `online`。退避在握手成功（`hello_ok` 兼容）时才归零，避免可达但不兼容时退避失效。
- **版本同步护栏**：新增测试断言 `crates/host/Cargo.toml`、`packages/extension/package.json`、两份 `manifest.*.json` 与根 `package.json` 的 `version` 完全相等且为三段式（`dist/` 是构建产物，不参与）。

## 代价

- 升级变成「两端一起升」：主/次版本必须同步发布，无法靠 patch 单边引入兼容协议变更；任何需要新增线协议字段的改动都要升 minor。
- 旧版扩展/宿主完全不兼容（1.0.0 之前不做迁移），用户升级一端后必须同时升级另一端并重新加载扩展。
- 不兼容执行器无法列出自己的能力，`list` 只能报 `EXECUTOR_INCOMPATIBLE` 而不能说明它原本有哪些能力；`status` 里的 `incompatibleReason` 也只定位到执行器级别。
- `status` 条目多了三个字段，`list` 的返回从数组变成需要处理顶层错误（IPC 层已按 `{ ok, result | error }` 统一）。

## 被否决的方案

- **沿用整数 `PROTOCOL_VERSION` 单调递增判定**：每次改协议都要手动碰常量，且无法表达「新增可选字段仍兼容」；用户明确选用与包版本同步的三段式版本号，主/次版本一致即兼容，修订号可自由发布。
- **缺失版本时按旧协议兼容**：会掩盖旧扩展/旧宿主与新端之间的字段差异，让问题退化成静默行为错误；1.0.0 之前直接不兼容、不做迁移更诚实。
- **不兼容时复用 `hello_rejected`**：扩展收到 `hello_rejected` 会清除本机凭据并进入 `rejected`，把「升级一端即可解决」变成「必须重新配对」，还要人工在宿主侧清理。
- **宿主在配对阶段就拒绝不兼容扩展**：配对请求是用户在场的一次性动作，拦截会把版本问题提前卡在配对页；放在 `hello` 握手（以及扩展校验 `paired` / `hello_ok`）能统一处理已配对用户升级后的场景，且不需要更动配对流程。
- **新增 `agentscript check` / 独立版本探测命令**：多一次调用与状态面；`status` 直接列出 `compatible` 与原因已足够让 Agent 与用户判断。
- **扩展端不兼容时自动清除凭据**：凭据仍然有效，升级后即可继续使用；清除只会迫使用户重新走一遍配对。
