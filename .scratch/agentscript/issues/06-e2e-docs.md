# 06 - 端到端验收与用户文档

Status: resolved

- 全链路验收：pair（含 Agent 对话中给链接引导的场景）→ 安装示例脚本 → `list` → `run`（含 `--browser` 消歧）→ 多能力串联（列表能力产出下游参数）→ unpair。
- 故障注入验收：宿主未启动时 CLI 自动拉起并在退避窗口内连上；执行中杀执行器 → 10s 宽限 → `EXECUTOR_OFFLINE` 结果未知语义；凭据撤销 → 置灰提示。
- 用户文档：安装步骤（含 Chrome/Edge "Allow User Scripts"/开发者模式开关、Firefox 权限请求）、配对流程、脚本编写指南（元数据块 + Schema 块 + 入口契约 + 示例）、错误码表（强调 EXECUTOR_OFFLINE = 结果未知）。
- 示例脚本集：read 类（列表/详情提取）与操作类（填表提交）各至少一个，作为验收载体与用户模板。

依赖：02、05。

## Comments

- 2026-12-01 自动化部分完成：e2e 测试（真实 daemon+通道+仓库+引擎，mock 页面）覆盖 pair→安装→list→串联调用→并行→关页；掉线宽限/凭据撤销/恶意 Origin 均有测试。示例脚本 3 个（list-items、get-item 读类 + submit-note 操作类）。用户文档 docs/user-guide.md（安装/配对/编写指南/错误码表含结果未知语义）。code-review 双轴审查后修复：实时能力查询（ADR-0001 无镜像）、掉线结果落盘补交、重连清孤儿、单一 @timeout 预算、pair-status 令牌移出请求行、Firefox 运行时权限请求、*:// 协议限定、schema 块间代码拒绝、IPC readBody 悬挂。
- **真实浏览器冒烟首轮（Firefox）**：发现 MV3 扩展页面默认 CSP 的 `upgrade-insecure-requests` 把 `ws://127.0.0.1:19420/executor` 升级成 `wss://` 导致连接失败。已修：两个 manifest 显式声明 `extension_pages` CSP（去掉该指令、放行回环 ws/http），加 `packages/extension/test/manifest.test.js` 防回归，记入 ADR-0002 后果段与用户指南排障节。自动化测试无法覆盖此点——这正是需要真实浏览器的原因。
- **示例可跑性修复**：原示例指向 example.com（真实站点没有 `a.item`），文档里的示例代码块还带 `←` 注释，复制粘贴即安装失败。现改为 `examples/demo/server.mjs` 本地演示站点 + 4 个指向 `127.0.0.1:8787` 的脚本（list-items / get-item / wait-late / submit-note），覆盖只读、下游串联、异步等待、写操作四种被测功能；`packages/extension/test/examples.test.js` 断言示例可解析、样例参数通过契约校验、演示站点确实提供脚本所需选择器、且用户指南里的代码块本身可解析——文档漂移即测试红。用户指南新增「5 分钟试跑」。
- **剩余需人工**：真实 Chrome/Edge/Firefox 装扩展冒烟（自动化无法驱动真实浏览器扩展安装与 Allow User Scripts 开关）。步骤见 docs/user-guide.md。

- **真实浏览器验收完成（Chrome + Firefox 双浏览器配对，2026-12-01）**：5 个能力全通（list-items / get-item / wait-late / submit-note / hold），写操作经 `curl /api/notes` 确认真正落库；`--browser` 消歧、多能力串联、8 并发（running=4/queued=4）、`@timeout` 到点 TIMEOUT 且槽位释放、执行中掉线与排队中掉线的两种语义、宿主进程被杀后的自动退避重连、`@visible` 前台开页与不抢焦点，均实测通过。此轮暴露并修复三个真实缺陷（about:blank 竞态误报 URL_MISMATCH、并发下孤儿账本丢条目导致残留标签页、`--browser` 未配对名字误报 OFFLINE），另修「宿主重启后 status 返回空数组」。**未实测**：`unpair`（会破坏已配对状态），由 daemon 自动化测试覆盖。

## Answer

端到端验收（自动化 + 双浏览器人工）与用户文档均完成，67 个自动化测试全绿。真实浏览器冒烟不可被自动化替代——CSP 升级、`Allow User Scripts`、about:blank 竞态、后台标签页定时器节流这几类问题只在真实环境暴露。