# Changelog

## 0.1.0 — 2026-12-01

首个可用版本。核心主张：Agent 不直接操作页面，而是调用用户**事先批准过**的脚本；
浏览器端是能力的唯一权威，宿主不缓存、不猜。

### 新增

- **浏览器执行器**（Chrome/Edge 135+、Firefox 136+）：MV3 + `userScripts.execute()`，
  脚本在 `USER_SCRIPT` world 执行，与页面脚本隔离；Safari 计划 v2。
- **桌面端 CLI**：`agentscript pair | list | run | status | unpair`，纯命令行入口，
  输出恒为单行 JSON，便于 Agent 解析。
- **脚本格式 `.agent.js`**：`==AgentScript==` 元数据块声明入口与匹配规则，
  `/* @schema */` 多行块声明参数契约（JSON Schema draft 2020-12）。
- **能力清单实时查询**：每次调用前向执行器查询已安装脚本，宿主不存副本，
  安装/删除/更新立即生效。
- **本地 WebSocket 通道**（`127.0.0.1:19420`）：Origin 白名单 + 一次性配对令牌；
  断线退避重连（1s→30s），宿主重启后自动恢复，无需重新配对。
- **临时页面执行**：每次调用新建标签页、用完即关；`@visible true` 可切到前台。
  执行中掉线留下的孤儿页，在重连时按账本清理。
- **并发闸门与排队**：每个执行器默认 4 个并发槽位，超出排队；`@timeout` 为
  加载与执行的单一时预算。
- **掉线语义区分**：排队中掉线 = 调用未执行（可安全重试）；执行中掉线经 10s 宽限后
  = 结果未知（写操作勿盲目重试）。
- **结果上限 1 MiB**，超出返回 `RESULT_TOO_LARGE`，不静默截断。
- 演示站点与 6 个可运行示例（`examples/`），兼作端到端测试夹具。

### 修复

以下均为真实浏览器验收中发现、自动化测试无法覆盖的问题：

1. Firefox 把回环 `ws://` 升级为 `wss://`（MV3 默认 CSP），连接被拒。
2. 扩展缺少选项页入口，用户无法管理脚本。
3. 文档示例含行内注释、指向 example.com，照抄不可运行。
4. 参数校验用 Ajv（内部 `new Function`），触发 MV3 CSP `unsafe-eval` 禁令。
5. Windows 上 CLI 退出时触发 libuv 断言（`src\win\async.c:94`）。
6. `about:blank` 竞态：新建标签页的空文档也是 `complete`，被误判为加载完成，
   进而报假 `URL_MISMATCH`（8 并发时 5/8 失败）。
7. 孤儿标签页账本为整块读改写，并发互相覆盖导致条目丢失，残留页只清掉一部分。
8. `--browser` 指向从未配对的名字时复用 `EXECUTOR_OFFLINE`（语义"可等重连"），
   会让 Agent 空等重试；新增 `EXECUTOR_NOT_FOUND` 并列出可用执行器。
9. 宿主重启到执行器重连之间 `status` 返回空数组，看起来像"一个执行器都没有"。
10. 连接处理缺 `error` 监听，一次 socket 复位（ECONNRESET）即可静默带走守护进程。
11. 事件日志只写内存环形缓冲且无读取方，进程退出后线索全失；改为落盘 `daemon.log`。
12. 执行期间页面导航会销毁执行上下文，`execute()` 的 Promise 永不 settle，
    原实现挂满 `@timeout` 后报 `TIMEOUT`——把"环境被换掉"说成"跑得太慢"。
    改为监听 `tabs.onUpdated`，文档被替换时立即报 `SCRIPT_ERROR`（15s → 1.3s）。

### 已知限制

- Safari 不支持（v2 计划）。Edge 与 Chrome 同内核同产物，未单独验收。
- 后台标签页的定时器被浏览器节流到 1s 级：脚本内 800ms 的等待，实测表现为
  1.8~3.1s。时间敏感的场景应使用 `@visible true`。
- 不声明无法强制的副作用（网络请求、本地存储等）；需要副作用声明时应由脚本
  自身在返回值中如实报告。见 `docs/adr/0004`。
- 单页面能力：脚本执行期间页面导航会中断脚本（`SCRIPT_ERROR`），不做跨页续跑。

### 运行环境

- Node.js 22+
- Chrome/Edge 135+、Firefox 136+（需在扩展管理页允许 User Scripts）
