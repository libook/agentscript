# 02 - 宿主守护进程与 CLI 骨架

Status: resolved

实现宿主端进程与 CLI：

- CLI 命令面：`agentscript list | run <name> --params '<json>' [--browser <name>] | pair | status | unpair <name>`。
- 任何命令自动拉起宿主守护进程（单实例锁）；宿主监听 `127.0.0.1:19420`（仅回环）。
- CLI ↔ 宿主本地 IPC；stdout 单 JSON 契约：`{"ok":true,"result":...}` / `{"ok":false,"error":{"code","message"}}`；退出码区分成功/能力错误/系统错误。
- 错误码枚举定死：`EXECUTOR_OFFLINE` `CAPABILITY_NOT_FOUND` `INVALID_PARAMS` `TIMEOUT` `SCRIPT_ERROR` `RESULT_TOO_LARGE` `URL_MISMATCH` `AMBIGUOUS_CAPABILITY`；系统类错误（端口占用等）单独退出码。
- `list` 实时向所有已连接执行器查询契约（无缓存，ADR-0001）；`run` 名字歧义报 `AMBIGUOUS_CAPABILITY` 并提示 `--browser`。
- 结果上限 1 MiB，超限 `RESULT_TOO_LARGE`（不截断）。

技术栈自选（建议 Node 或 Rust 单二进制），在 Comments 记录选型理由。

依赖：03（通道协议）联调；本票先以 mock 执行器完成 CLI/守护进程/契约测试。

## Comments

- 2026-12-01 实现于 `packages/host/`（bin/agentscript.js、src/daemon.js、src/daemon-main.js、src/ipc.js、src/protocol.js）。选型 Node.js：与扩展共享 JS 生态、npm workspace 单仓、无编译步骤。CLI↔宿主 IPC 用同端口 HTTP + 随机令牌（~/.agentscript/ipc-token，0600）。单实例靠端口占用保证。测试 13 用例全绿（含 CLI 全链路：自动拉起→pair→list→run→unpair）。

## Answer

已实现并通过全部验收测试。