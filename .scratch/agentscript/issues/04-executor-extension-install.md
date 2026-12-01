# 04 - 执行器扩展骨架与安装批准

Status: resolved

WebExtension（MV3）骨架，Chrome/Edge 135+ 与 Firefox 136+ 一套代码：

- manifest：`userScripts` 权限（Chrome/Edge 装时权限；Firefox optional_permissions 运行时请求）、`tabs`、`storage`、`alarms`、host_permissions 策略。
- 选项页：本地文件安装（选择/粘贴 `.agent.js`）→ 调 01 解析 → 批准卡片（名称、描述、`@match`、`@entry`、参数契约摘要、`@visible` 标注、完整代码可查看）→ 确认后存扩展存储。
- 任何内容变更 = 新安装重新批准；同名冲突提示；无 URL 订阅。
- 脚本列表管理：查看/删除；连接状态展示（已连接/置灰需重新配对）；当前任务队列展示（数据来自 03）。
- 通道客户端接入 03（连接、配对、重连、凭据存储）。
- 用户引导：首次运行提示 Chrome/Edge "Allow User Scripts"（138+）或开发者模式（<138）开关步骤；运行时用 `userScripts.getScripts()` 探测 API 可用性。

依赖：01、03。

## Comments

- 2026-12-01 实现于 `packages/extension/`：src/channel.js（退避重连 1s→30s、凭据失效停止重试）、src/store.js（批准后才入库、变更=重新安装、摘要不含代码）、src/background.js（alarms 保活）、src/options.html/js（批准卡片、脚本管理、并发设置、userScripts 可用性探测提示）、manifest.chrome/firefox.json 双目标，esbuild 构建 dist/。配对页确认经 window.postMessage → pair-listener content script → background 认领。通道客户端 5 测试全绿（对真实 daemon）。

## Answer

已实现并通过全部验收测试。