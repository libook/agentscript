# 12 - 直达安装：打开 .agent.js 的 URL 即进入安装流程

Status: ready

用户直接打开一个脚本 URL 时自动接住（ADR-0009）。判据不是 URL 长相，而是浏览器实际把它当代码渲染了。

- manifest 增 `scripting` 权限（不产生用户可见警告）。
- 后台监听 `tabs.onUpdated`：`status === 'complete'` 且 `new URL(tab.url).pathname` 以 `.agent.js` 结尾才进入探针。按 `(tabId, url)` 去重（SPA 的 pushState 会重复触发）。
- 探针：`scripting.executeScript` 读 `document.contentType` 与渲染正文；`text/html`、`application/xhtml+xml` 直接放弃；其余把正文交给 `parseScript`，失败静默退出。探针异常（PDF 查看器、`file://`、被策略禁止）一律静默。
- 命中后在该页顶部注入横幅「这是 AgentScript 脚本 —— 查看并安装」（隔离世界，样式内联、`position: fixed`、可关闭）。点击横幅：**不劫持当前标签页**，`tabs.create` 打开选项页并带上待安装的源码（用 `storage.local` 的临时键传递，避免塞进 URL）。
- 选项页接收临时键后直接渲染批准卡片（已安装同标识则带 diff，见 11），安装成功后清临时键。
- 兜底：探针失败时用户可以右键菜单「安装此页脚本」手动触发同一条流程。
- 测试：`text/html` 页不触发；`text/plain` + 合法脚本触发；`text/plain` + 非脚本内容静默；下载响应（无文档）不触发；iframe 与 `<script src>` 不触发；去重只弹一次。

依赖：04、11。
