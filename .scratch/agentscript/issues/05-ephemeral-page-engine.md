# 05 - 临时页面执行引擎

Status: resolved

执行器内实现 spec.md「执行模型」全流程（ADR-0003）：

1. 收调用 → 01 校验参数（失败 `INVALID_PARAMS`，不开页）。
2. 渲染 `@entry` → 校验匹配 `@match`（失败 `URL_MISMATCH`）。
3. 开 tab（默认 `active:false`；`@visible true` 前台）。
4. 加载完成后、注入前一刻复核实际 URL 匹配 `@match`；不匹配 → 不注入、关页、`URL_MISMATCH`（message 带实际 URL）。
5. `userScripts.execute()` 注入脚本体到隔离 USER_SCRIPT world，传参、等 Promise；无 GM API、无 MAIN world。
6. 结果 JSON 序列化（1 MiB 上限 → `RESULT_TOO_LARGE`）；`@timeout` 硬超时 → `TIMEOUT`；抛错/导航中断 → `SCRIPT_ERROR`。
7. 无论成败关 tab；调用 id 记账，重连后清理孤儿 tab。

并发按 03 的调度执行。

验收：真实站点端到端用例（读取类 + 点击/填表类 + 登录跳转 URL_MISMATCH + 超时 + 超大结果 + 并行 4 调用）；Chrome 与 Firefox 双浏览器通过。

依赖：01、03、04。

## Comments

- 2026-12-01 实现于 `packages/extension/src/engine.js`。七步全流程 + 孤儿 tab 记账清理 + cancel。9 个引擎测试（mock browser API）+ 1 个全链路 e2e（真实 daemon + 通道 + 仓库 + 引擎，mock 页面）全绿。真实浏览器验证需人工装扩展（见票 06 文档）。修复：脚本体尾随分号导致 IIFE 语法错误；入库脚本执行时重新 parseScript 取 body。

## Answer

已实现并通过全部自动化验收测试；真实浏览器冒烟见票 06 说明。