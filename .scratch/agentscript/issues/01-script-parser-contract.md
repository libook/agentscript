# 01 - 脚本解析器与契约校验

Status: resolved

实现脚本文件的解析与校验库（纯逻辑、无浏览器依赖，宿主与执行器共用）：

- 解析 AgentScript 元数据块（`// ==AgentScript==` … `// ==/AgentScript==`，标签语义参考 Userscript 规范）：`@name` `@namespace` `@description` `@version` `@match` `@entry` `@timeout` `@visible`。
- 解析 `/* @schema ... */` 块：位于元数据块后、代码前；全文仅一个；内容含 `*/` 即报错；`JSON.parse` 失败报安装错误（带行号）；校验 `params`（必填）/`returns`（选填）为合法 JSON Schema draft 2020-12。
- 安装校验：`@entry` 的 `{{param}}` 占位符必须全部在 `params` 中声明；`@match` 为合法 URL 模式；`@name` 必填。
- 调用校验：按 `params` Schema 校验参数（`additionalProperties:false` 等语义完整支持）；渲染 `@entry` 并校验结果匹配 `@match`。
- 提取脚本体为可注入代码（异步入口 `async (params) => result`）。

验收：单元测试覆盖 spec.md「脚本形态」全部规则，含畸形输入（多个 schema 块、缺 params、占位符未声明、entry 渲染越界）。

参考：`.scratch/agentscript/spec.md`、根 `GLOSSARY.md`。

## Comments

- 2026-12-01 实现于 `packages/core/src/index.js`，测试 `packages/core/test/`（17 用例全绿）。seam：parseScript / validateParams / checkInvocation / urlMatchesPattern / renderEntry。JSON Schema 用 Ajv 2020。@schema 块内 `*/` 由块注释正则天然截断 → JSON 解析失败报错，符合规则。

## Answer

已实现并通过全部验收测试。