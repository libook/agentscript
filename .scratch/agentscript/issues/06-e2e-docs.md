# 06 - 端到端验收与用户文档

Status: ready-for-agent

- 全链路验收：pair（含 Agent 对话中给链接引导的场景）→ 安装示例脚本 → `list` → `run`（含 `--browser` 消歧）→ 多能力串联（列表能力产出下游参数）→ unpair。
- 故障注入验收：宿主未启动时 CLI 自动拉起并在退避窗口内连上；执行中杀执行器 → 10s 宽限 → `EXECUTOR_OFFLINE` 结果未知语义；凭据撤销 → 置灰提示。
- 用户文档：安装步骤（含 Chrome/Edge "Allow User Scripts"/开发者模式开关、Firefox 权限请求）、配对流程、脚本编写指南（元数据块 + Schema 块 + 入口契约 + 示例）、错误码表（强调 EXECUTOR_OFFLINE = 结果未知）。
- 示例脚本集：read 类（列表/详情提取）与操作类（填表提交）各至少一个，作为验收载体与用户模板。

依赖：02、05。

## Comments