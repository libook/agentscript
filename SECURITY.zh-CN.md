# 安全策略

[English](SECURITY.md) | 简体中文

## 受支持版本

AgentScript 目前处于开发预览阶段，仅对最新的 **0.7.x** 预发布版本接受安全修复。更早的版本请在复现问题前先升级。

## 报告漏洞

请通过 GitHub 的私密漏洞报告入口提交，不要开公开 issue，也不要在公开讨论中贴出可被直接利用的细节：

<https://github.com/libook/agentscript/security/advisories/new>

报告中请尽量写明：

- 受影响的组件与版本（宿主 `agentscript --help` / 扩展选项页版本）、操作系统与浏览器版本；
- 复现步骤或最小 PoC（`.agent.js` 脚本、命令行参数或扩展操作）；
- 你认为被突破的安全边界，以及实际影响。

维护者是志愿者，会尽快确认收到并在私密报告中跟进；修复发布前请对细节保密。

## 安全边界速览

AgentScript 的威胁模型、信任边界与已知限制以 `README.zh-CN.md`、`docs/user-guide.md` 与 `docs/adr/`（尤其是 ADR-0021）为准。请先确认问题不属于文档中明确声明的边界：

- 代码只经用户人工批准进入系统；已批准代码被安全边界约束，但不是防蓄意恶意代码的沙箱。
- Agent 调用通道只传能力标识与 JSON 参数；`list`/`describe` 不暴露 `@match`/`@exclude`/`@methods`。
- 站点匹配、方法白名单、同源网络边界与一次性临时页由平台强制。
- 宿主仅监听本机回环地址，配对链接与本地 IPC 使用随机令牌。

宿主安装包尚未代码签名（见 `docs/adr/0026-host-install-layout-and-install-upgrade.md`），系统信任提示不属于漏洞；但如果你发现发布资产、校验和或下载链路可被替换，请按上面的入口报告。
