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
- Agent 调用通道只传能力标识与 JSON 参数；`list`/`describe` 不暴露 `@match`/`@exclude`/`@methods`/`@updateURL`。
- 脚本更新检查只能手动触发：只有用户在选项页点击「检查更新」/「全部检查」时，扩展才直接抓取脚本声明的 `https` `@updateURL`（没有后台或定时检查；不发送 Cookie/认证凭据、不发送 Referer、超时 15 秒、响应体上限 1 MiB）。更新地址必须写在已批准源码里；非法值只产生 `WARN_BAD_UPDATE_URL` 警告，已有脚本仍可运行。下载的代码在用户于批准卡片确认前都是不可信内容；标识变化按改名更新处理（目标标识不得已存在；删除旧脚本需用户主动勾选，默认不勾）。
- 站点匹配、方法白名单、同源网络边界与一次性临时页由平台强制。
- 宿主仅监听本机回环地址，配对链接与本地 IPC 使用随机令牌。
- 开发会话观测是只读旁路：只能由你在工具栏弹窗开启、纳入标签并「完成并交给 Agent」冻结，Agent/CLI 只能用 `agentscript capture` / `capture list` / `capture show` / `capture wait` / `capture clear` 读取、等待或清除，不改变 `@match`、`@methods`、同源请求、临时页与批准模型等脚本运行时边界。冻结快照是 `storage.session` 中的队列，无 TTL、无应用层条数上限，只支持全部清除。
- 会话可跨多个用户主动纳入的标签页与不同源（用户手动接入，或已绑定标签打开的新 `http(s)` 标签自动纳入；不会扫入会话前已打开的标签）。每个绑定标签页显示页顶横幅；选项页维护的排除列表（默认空）命中的主机/URL 完全不记录（请求、响应与页面快照都跳过）。
- 网络观测使用可选权限 `webRequest`，只在弹窗点击「开始」的用户手势内申请；拒绝仍可开启仅页面快照的会话。监听器非阻塞、只读，在回调内按绑定标签页与排除列表过滤并即时脱敏，不拦截、不阻塞、不修改请求。
- 页面世界采集（L2）在绑定页面的 MAIN world 只读包装 `fetch` / `XMLHttpRequest` / `WebSocket` / `EventSource`（默认开启，可在弹窗关闭），一次性随机令牌保存在闭包而非页面可读的全局对象上。页面可以检测、覆盖或移除包装，页顶横幅也可能被移除或无法注入。顶层文档的文本类响应体（JSON/XML/表单/HTML/文本）经脱敏后记录、不设应用层大小上限（受浏览器 `storage.session` 配额约束；写满时停止记录并提示用户，不自动冻结）。开发会话是排障辅助，不是防检测机制、完整抓包工具或安全边界；严格 CSP、iframe/Worker/Service Worker、不透明与流式响应、注入前请求、L2 注入失败等缺口记在 `meta.gaps`。
- 开发会话观测与会话元数据只存在扩展的 `storage.session` 内存（不落盘、不写日志；除本机宿主读取外不发送到任何地方）；冻结队列保留到用户全部清除、`capture clear`、扩展重载或浏览器重启为止。脱敏是尽力而为：快照、页面 HTML、请求样例与响应文本仍属于不可信数据（见 `docs/adr/0028-dev-session-network-observation.md` 与 `docs/adr/0030-dev-session-multi-tab-and-snapshot-queue.md`）。

宿主安装包尚未代码签名（见 `docs/adr/0026-host-install-layout-and-install-upgrade.md`），系统信任提示不属于漏洞；但如果你发现发布资产、校验和或下载链路可被替换，请按上面的入口报告。
