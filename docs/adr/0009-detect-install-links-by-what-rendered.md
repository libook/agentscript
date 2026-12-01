# 识别安装链接，看的是标签页渲染出了什么，不是它请求了什么

要在"用户打开一个 `.agent.js 的 URL"时自动进入安装流程，第一反应是监听导航（`webNavigation` 或 `webRequest`）读响应头里的 Content-Type。但这条路在 MV3 上有两个坑：`webRequest` 的阻塞式用法已对普通扩展关闭，只留观察式用法，且它是需要用户理解的敏感权限；`webNavigation` 拿不到响应头，只有 URL 和转换链。

更关键的是**它问错了问题**。用户的心智不是"这个响应声明的 MIME 是什么"，而是"浏览器把它当代码显示，还是当网页显示"。同一个 `text/plain` 响应，可能是 GitHub raw 上的脚本源码，也可能是某个 SPA 把 `index.html` 兜底返回给了一个不存在的路径——响应头一模一样，该不该弹安装是相反的。

决定：`tabs.onUpdated` 只在 `status === 'complete'` 且 `new URL(tab.url).pathname` 以 `.agent.js` 结尾时触发；随后用 `scripting.executeScript` 探一次这个标签页，读 `document.contentType` 与渲染正文。`document.contentType` 是浏览器**实际按什么类型解析了这个文档**，`text/html` 与 `application/xhtml+xml` 直接放弃（是不是网页，浏览器已经替我们判完了）；其余类型（`text/javascript`、`text/plain`、`application/octet-stream`…）再跑一次 `parseScript`，解析不过就静默退出。两个条件是"且"。

## Considered Options

- `fetch(url)` 复查响应头：被否决。它会对着同一 URL 发第二次请求，签名或一次性链接（有效期只在首次访问）会因此失败；服务端按 `Accept` 做内容协商时，拿到的东西甚至可能和标签页里显示的不是同一份。
- `webRequest.onHeadersReceived` + 过滤 URL：被否决。新增敏感权限，换来的信息还不如 `document.contentType` 准确。
- 只看 URL 后缀，命中就直接开选项页：被否决。GitHub 的 blob 页 URL 同样以 `.agent.js` 结尾，但它是一个 HTML 页面，会白弹一次审批。
- 完全不自动，只留右键菜单"安装此页脚本"：留作兜底。自动识别失败时（例如页面是 `file://`、或探针被浏览器内置查看器挡住），用户仍可手动触发。

## Consequences

- 新增 `scripting` 权限。它不产生用户可见的权限警告，且我们已有 `<all_urls>` 主机权限，不扩大攻击面。
- 注入只在"URL 后缀命中"这一小撮标签页上发生，且注入的是隔离世界，不受页面 CSP 影响；注入失败（PDF 查看器、`file://`、被策略禁止）一律静默，不打扰。
- 探针只在 `status === 'complete'` 之后跑，且对同一个 `(tabId, url)` 去重。SPA 的 `pushState` 会重复触发 `changeInfo.url`，没有去重会连弹两次。
- 识别成功不劫持当前标签页：在页面顶部注入一条横幅「这是 AgentScript 脚本 —— 查看并安装」，用户点它才进入安装流程，且**保留当前标签页，另开一个选项页**。理由是被打开的往往就是源码本身，把它关掉或跳走等于毁掉用户正在看的东西；新开一页也让"看代码"和"批准"各占一个标签，回得来。
- 下载链接（`Content-Disposition: attachment`）不产生文档导航，标签页根本不会渲染，因此天然不触发——想装就自己下下来用文件安装。
