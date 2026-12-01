# 宿主端与执行器经本地 WebSocket 通信

宿主端与浏览器执行器之间需要一条本地通道。我们选择执行器主动连接宿主端在 127.0.0.1 上的 WebSocket 服务，而非浏览器 Native Messaging：一套 WebExtension 代码即可覆盖 Chrome/Edge/Firefox/（未来）Safari，Safari 的容器 App 无需承载任何业务桥接逻辑。

## Considered Options

- Native Messaging：无开放端口、由浏览器校验宿主清单，安全模型更干净；但 Safari 的 Native Messaging 只能通向容器 App，必须写 macOS 原生代码，且各浏览器注册机制不同。作为后续加固选项保留。

## Consequences

- 存在本地开放端口，任意网页理论上可探测。必须：只绑定 127.0.0.1、校验 WebSocket Origin 为扩展 origin 白名单、执行器与宿主端之间做一次性配对令牌认证。
- Safari 扩展仍逃不掉 macOS 容器 App 打包与签名分发，此决策只消除容器内的业务代码，不消除打包成本。
- 配对采用 CLI 发起的链接仪式：`agentscript pair` 生成 `http://127.0.0.1:19420/pair#token=<一次性令牌>`（5 分钟时效，令牌放 fragment 避免进日志），用户在浏览器打开并确认，双向人工在场。配对页由宿主同端口服务，CSP `frame-ancestors 'none'` 防恶意网页 iframe 骗点击。不引入系统原生确认框（跨平台成本高、安全收益窄）。残余风险明确接受：本地恶意进程可直接窃取长期凭据，配对仪式不防它。
- 断线重连：执行器指数退避（1s 起、封顶 5s）无限重试，凭据落盘、两端重启不丢配对；宿主进程只能由 CLI 拉起，宿主未启动时执行器等待下次退避周期。凭据被 unpair/失效则停止重试并提示重新配对。
  - 修订（v0.2.0 验收）：封顶从 30s 降到 5s。对端是回环上的本地进程，连不上等于"它没起"，不是"网络拥塞"，30s 封顶换来的是"宿主刚被拉起、执行器恰在退避空档"时第一条命令稳定失败、隔 20 秒重跑又成功（实测 Firefox 重载后 45 秒才回线）。回环上失败连接是微秒级，5s 一轮的代价可忽略；真正需要休眠时由 `alarms` 心跳兜底唤醒（该心跳受浏览器钳制，解包约 30 秒、商店版 1 分钟以上）。
- 执行中途执行器掉线：宿主给 10s 宽限等待重连补交结果，期满返回 EXECUTOR_OFFLINE。该错误语义是"结果未知"而非"未执行"——副作用可能已发生，Agent 须按未知结果处理。执行器重连后按调用 id 清理孤儿标签页。
- 走 WebSocket 而非 Native Messaging 带来一个必须显式对抗的浏览器默认值：Firefox MV3 的扩展页面默认 CSP 是 `script-src 'self'; upgrade-insecure-requests;`，该指令会在扩展代码之前把 `ws://127.0.0.1` 改写成 `wss://`（本地无 TLS，必然连接失败）。因此两个 manifest 都显式声明 `extension_pages`，去掉 `upgrade-insecure-requests` 并放行回环 `ws`/`http`。这条 CSP 是协议的一部分，删掉即断连；`packages/extension/test/manifest.test.js` 守住了它。