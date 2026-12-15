# 执行期导航判定：看文档提交事件，不在页面里留标记

脚本在 `USER_SCRIPT` world 执行期间，如果页面发生顶层导航，旧文档连同执行上下文一起销毁，`userScripts.execute()` 返回的 Promise 永远不会 settle。只在 `@timeout` 收场会把"环境被换掉了"报成 `TIMEOUT`，Agent 会据此调大超时重试，而这条路永远不会成功。所以执行器要能当场发现导航，并报 `SCRIPT_ERROR`（带当前地址）。

早期实现监听 `tabs.onUpdated`，见到 `status: 'loading'` 或 `info.url` 就判定导航。这条在 Firefox 上会把首次新建标签页的正常加载误报成执行中导航：Firefox 会把同一 URL 的 loading/url/complete 重复投递（Mozilla bug 1405603），事件投递也可能晚于 `tabs.get` 已经看到 `complete`。

修复的第一版在脚本开头往 `document.documentElement` 写 `data-agentscript-run` 令牌，收到 `onUpdated` 后用 `scripting.executeScript` 读回令牌确认旧文档是否还在。这有两个不可接受的问题：

- **给页面留下通用探测手段**：任何页面只要读 `<html>` 属性或用 `MutationObserver` 就能知道"这次访问被 AgentScript 跑过"，即使脚本只发 XHR、与 DOM 无关。这是扩展自身留下的固定指纹，不是脚本的业务行为。
- **依赖 DOM，且破坏脚本类型中立**：XHR 为主的脚本无端改 DOM；DOM 为主的脚本要与页面框架/水合/清理器争抢属性；页面若移除属性或文档没有 `documentElement`，还会反过来把"上下文还活着"误判成导航。

## 决定

**执行期导航只认 `webNavigation.onCommitted`，用提交时刻而不是接收时刻判定归属。**

- 注入前先挂监听并记下 `startedAt = Date.now()`，再调用 `userScripts.execute()`。
- 只接受 `tabId` 匹配、`frameId === 0`、`documentLifecycle` 为空或 `'active'`、且 `details.timeStamp >= startedAt` 的提交事件。
- 命中即用 `details.url` 报 `SCRIPT_ERROR`，message 带当前地址。
- `tabs.onUpdated` 不再参与执行期导航判定；注入前 URL 复核仍用 `tabs.get` 轮询（`waitForLoad` 不依赖事件）。
- 两份 manifest 增加 `webNavigation` 权限（普通权限；Chrome 的权限警告与已有 `tabs` 同为"读取您的浏览记录"，Firefox 无双边审批限制）。

## 代价

- manifest 多一项权限。Chrome 对已安装扩展新增权限的更新可能要求用户重新启用一次（即使警告文案没变）。
- 依赖浏览器提供的 `timeStamp` 语义。Firefox 162 实测：`onCommitted` 只在最终文档提交时触发一次，302 中间跳不触发；`timeStamp` 是提交时刻（接收延迟 0~3ms）；同文档 `replaceState`/`hash`/`pushState` 不触发；iframe 提交的 `frameId` 非 0；执行中导航的 `timeStamp` 晚于 `startedAt` 且 Promise 确实不 settle。`documentId` 可作为更精确的身份依据，但 Firefox 较新版本才提供，为避免抬高 `strict_min_version` 不使用。
- 页面在导航被取消、只触发 `loading` 而未提交时，旧文档仍活着，脚本继续执行——这是正确语义，也比原先基于 `onUpdated` 的提前中断更准确。

## 被否决的方案

- **DOM 存活令牌**（`data-agentscript-run` + `scripting.executeScript` 读回）：违反"页面不能通用探测扩展"的约束，且依赖 DOM、对 XHR-only 脚本多余、属性被页面清掉会误判。
- **凭 `tabs.onUpdated` 字段过滤**（如 `info.url === 当前地址` 就忽略）：刷新或同 URL 跳转会被漏判，最终错报成 `TIMEOUT`；进行中又被取消的导航也会误报。
- **`scripting.executeScript` 读 `USER_SCRIPT` world 的全局变量**：`scripting` 只支持 `ISOLATED` / `MAIN`，进不了 `USER_SCRIPT` world；若改用 `userScripts.execute` 二次探测，则依赖跨调用共享同一 world 全局，且触发仍要依赖不可靠的 `onUpdated`，复杂度和延迟都更高。
- **`documentId` 比对**：Firefox 仅在较新版本提供，会抬高现有最低版本；`timeStamp` 已足够且兼容现有支持范围。
