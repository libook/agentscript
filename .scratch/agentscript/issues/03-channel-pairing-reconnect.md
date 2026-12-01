# 03 - WebSocket 通道、配对与重连

Status: resolved

实现宿主 ↔ 执行器通道（ADR-0002 全部后果条款）：

- 宿主 WebSocket 服务（与 02 同端口 19420）：Origin 白名单（扩展 origin）；长期凭据认证；凭据落盘，重启不丢。
- 配对：`pair` 生成一次性令牌（5 分钟时效），输出 `http://127.0.0.1:19420/pair#token=...`；同端口服务配对页（CSP `frame-ancestors 'none'`、`X-Frame-Options: DENY`、JS 校验 top===self）；页面确认后经 WebSocket 提交令牌 → 签发长期凭据；浏览器名执行器自报，重名加后缀。
- `status` 列出已配对执行器与在线状态；`unpair` 撤销凭据。
- 执行器侧重连：指数退避 1s→30s 封顶、无限重试（MV3 alarms 心跳）；凭据被拒 → 停止重试、置灰、提示重新配对。
- 执行中掉线：宿主 10s 宽限等重连补交结果，期满 `EXECUTOR_OFFLINE`，message 明示"结果未知，副作用可能已发生"；调用 id 记账，执行器重连后清理孤儿 tab 的协议支持。
- 并发调度：每执行器默认 4、可配置；超限排队，无人为队列上限；队列状态可查询（供 05 的 UI）。

验收：断网/杀进程/重启宿主/凭据撤销四类场景的集成测试；恶意 Origin 连接被拒。

## Comments

- 2026-12-01 宿主侧实现于 `packages/host/src/daemon.js` + `pair-page.html`。配对为两步：页面确认（http Origin 仅可发 pair）→ 扩展认领已确认令牌；配对页 CSP frame-ancestors 'none' + top===self 校验 + /pair-status 轮询。10s 宽限、排队即失败、并发默认 4 可配、unpair 撤凭据均已测试。执行器侧退避重连在票 04 的 channel.js 实现（同一协议）。恶意 Origin 拒绝已测试。

## Answer

宿主侧已实现并通过全部验收测试；执行器侧重连客户端随票 04 交付。