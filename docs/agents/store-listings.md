# 扩展商店上架文案

Chrome Web Store 与 Firefox Add-ons 的商店页面文案集中记录在这里，方便发版或调整商店资料时直接复制，避免各处描述不一致。

## Chrome Web Store

- 商店地址：<https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj>
- 名称：`AgentScript`
- 语言：简体中文、English（在开发者后台分别填写各语言的商店信息）
- 字段上限：摘要 132 字符；详细说明 16,000 字符
- 摘要以商店后台上限 132 字符为准（中文版与扩展 manifest 的 `ext_description` 一致；英文版见下，当前扩展 manifest 的英文 `ext_description` 为 139 字符，商店页会截断，下次发版时可同步为下面这版）。详细说明当前长度：中文 3090 字符、English 7287 字符（均含换行），远低于 16,000 字符上限。

### 摘要（简体中文）

```text
安全地将任何网站转换成 Agent 可调用的工具：让 Agent 在你批准的范围与权限内执行脚本访问页面。
```

### 摘要（English）

```text
Safely turn any website into tools an Agent can call: run approved scripts on pages, within the sites and methods you allow.
```

### 详细说明（简体中文）

```text
AgentScript 把你在浏览器里常用的网站，变成 AI Agent 可以安全调用的工具。

AgentScript 采用「先审阅、再授权、可撤销」的方式：你安装或编写小的 .agent.js 脚本，在扩展里审阅完整代码并批准；本地的 AI Agent 之后只能通过能力标识和 JSON 参数调用这些能力。每次调用都在临时标签页中运行，完成后关闭。

■ 为什么安装 AgentScript

• 让 Agent 真正用上你的浏览器：很多工作发生在网页上，未必有现成的 API。AgentScript 让 Agent 能读取页面数据、填写表单、执行重复操作——使用你浏览器里已有的登录状态，不需要把密码或 Cookie 交给 Agent。
• 你始终掌握控制权：脚本必须经你人工批准才能进入；调用通道里只有能力标识和参数，永远不传代码。Agent 不能替你安装脚本，也不能凭空执行任意代码。脚本的更新检查只在你在选项页手动点击时发生，没有自动更新，新版本仍需你重新批准。
• 边界由扩展强制执行：每个脚本必须声明可访问的站点（@match / @exclude）和允许的 HTTP 方法（@methods）；脚本自身的网络请求只能指向当前页同源，跨域或未声明的方法会在发出前被拒绝。
• 一次调用，一个临时页：每次调用打开临时标签页执行并在结束后关闭，脚本之间不共享状态，也不会一直占着你的窗口。
• 本地运行，隐私优先：扩展只连接你电脑上 127.0.0.1 的 AgentScript 宿主（CLI / 守护进程）；唯一的对外请求是你在选项页手动点击「检查更新 / 全部检查」时，向脚本声明的 https 更新地址抓取新版本（不发送 Cookie 或凭据）。没有开发者后端，没有统计或遥测，没有远程代码。脚本、设置、配对凭据和调用记录保存在浏览器的本地扩展存储中。
• 开发会话排障：遇到脚本在真实页面上的行为问题时，可从工具栏弹窗开启限时的只读开发会话，可接入多个标签页（不限同源，每个绑定标签页显示页顶横幅，排除列表命中的地址不记录），采集各绑定标签页的页面快照、请求元数据/头、请求与响应结构及脱敏后的文本响应正文（先脱敏，只留在扩展会话内存；空间写满时停止记录并提示你手动冻结）；点「完成并交给 Agent」可冻结一份只读快照加入队列（无过期时间、只支持全部清除），供本机 Agent 用 `capture list` / `capture show` 按需选读清单与条目，也可随时停止或清除。
• 开源透明：MIT 许可证，源码、安全策略、隐私政策和完整文档都在 GitHub。

■ 典型使用场景

• 把常用网页变成 Agent 的工具：例如让 Agent 从你已登录的后台、工单、CRM 或文档站点读取信息并汇总。
• 把重复操作固化成脚本：按固定步骤查询、填写、提交，由 Agent 按需调用。
• 给 Agent 一个受控的浏览器入口：不用给 Agent 你的账号密码，也不用让它随意点击整个浏览器。

可用能力取决于你安装或编写并批准的脚本。

■ 如何开始（约 2 分钟）

AgentScript 由浏览器扩展和本地宿主 CLI 组成。要让 AI Agent 调用能力，需要安装本地宿主；扩展本身不内置 CLI，也不能单独让 Agent 执行操作。首次使用时，扩展会检测本地宿主，并给出对应系统的安装指引。

第 1 步：安装浏览器扩展（已完成）
你正在从 Chrome Web Store 安装本扩展。Firefox 用户可从 Firefox Add-ons 安装扩展。

第 2 步：安装本地宿主（agentscript CLI）
从 GitHub Releases 下载对应系统的安装包（Windows x64 安装器、macOS Apple Silicon、Linux x64/arm64 的 tar.gz 或 .deb），或按 README 运行一行安装脚本：
https://github.com/libook/agentscript#readme
宿主只运行在你的电脑上，仅监听 127.0.0.1，并自带 AgentScript skill（安装器或 agentscript skill install 可把它写入你的 Agent skill 目录）。

第 3 步：配对一次
在终端运行：
agentscript pair
在装有本扩展的浏览器中打开命令输出的链接（5 分钟内有效），点击「确认连接」。不需要注册账号；配对凭据只保存在本机。也可以点击扩展状态区里的复制按钮，获取带完整路径的配对命令。

第 4 步：添加并批准脚本
点击工具栏的 AgentScript 图标打开弹窗，点「打开选项页」，选择本地 .agent.js 文件、粘贴源码，或从脚本 URL 导入。批准卡片会展示脚本可访问的站点、排除的站点、允许的 HTTP 方法与完整代码；覆盖已有脚本时还会显示逐行差异。只有你确认后脚本才会生效，之后也可以随时停用或删除。

第 5 步：让 Agent 调用
把需求交给已安装 AgentScript skill 的 Agent，或使用 CLI：
agentscript list
agentscript describe <能力标识>
agentscript run <能力标识> --params '{"key":"value"}'
命令输出 JSON，调用只携带能力标识与参数。仓库的 examples/ 提供可直接安装的演示脚本与本地演示站点，按 README 的「5 分钟试跑」即可跑通完整流程。

■ 使用前请留意

• 系统要求：Chrome 或 Edge 135 及以上；Firefox 136 及以上（通过 Firefox Add-ons 安装）。本地宿主支持 Windows x64、macOS Apple Silicon 与 Linux x64/arm64（GNU 与 musl）。
• 版本匹配：扩展与宿主的主/次版本必须一致（例如同为 1.0.x）。版本不匹配时扩展会提示，更新任意一端即可，无需重新配对。
• 用户脚本开关：Chrome / Edge 138 及以上版本需要在扩展详情页开启「允许用户脚本」（Allow User Scripts）；扩展选项页会提示当前状态。
• 权限用途：为了在你批准的站点上运行脚本，扩展需要访问网页的权限（<all_urls>）、标签页、存储等权限；它不会在后台随意浏览你未批准的页面。可选权限 webRequest 仅在你点击弹窗「开始」开启开发会话时申请，用于只读网络观测（读取绑定标签页所有请求的元数据、头、请求体形状与脱敏文本响应正文，不拦截或修改请求）；拒绝仍可开启仅页面快照的会话，权限可随时在扩展管理页撤销。脚本更新检查仅在你点击选项页「检查更新 / 全部检查」时，由扩展向脚本源码声明的 https 更新地址发起请求（不携带 Cookie/认证凭据与 Referer、超时 15 秒、响应体上限 1 MiB）；不会自动检查或自动更新，新版本仍需你批准。权限用途详见隐私政策与源码。
• 开发会话边界：开发会话是限时只读的排障旁路，不改变脚本的站点/方法/同源/临时页边界；可接入多个标签页（跨源）并显示页顶横幅，页面世界包装与页顶横幅可能被页面检测或移除，文本响应只采顶层文档、iframe/Worker/Service Worker 只记元数据，缺口会在清单标注，不保证完整抓包；观测与冻结快照队列只留会话内存（无 TTL、只支持全部清除，扩展重载/浏览器重启即清空）。
• 安全边界：AgentScript 的隔离与同源网络边界用于约束脚本行为，不能防御蓄意恶意代码；批准前请阅读完整代码，只安装你信任的来源。
• 不提供云端 AI：本扩展不连接任何云端大模型，也不包含 AI 服务；你的 Agent 由你自己选择并运行。

■ 链接与隐私

• 项目主页与完整文档：https://github.com/libook/agentscript
• 隐私政策（简体中文）：https://github.com/libook/agentscript/blob/master/PRIVACY.zh-CN.md
• 隐私政策（English）：https://github.com/libook/agentscript/blob/master/PRIVACY.md
• 源码与问题反馈：https://github.com/libook/agentscript
```

### 详细说明（English）

```text
AgentScript turns the websites you already use into tools your AI agent can call safely.

AgentScript uses a review-first workflow: you install or write small .agent.js scripts, review the full code in the extension, and approve them. Your local AI agent can then call only those approved capabilities, passing just a capability id and JSON parameters. Every call runs in a temporary tab and closes when it finishes.

■ Why install AgentScript

• Put your browser to work for your agent: Much of your work lives on web pages without a ready API. AgentScript lets an agent read page data, fill forms and perform repetitive tasks using the login sessions already in your browser — without handing the agent your passwords or cookies.
• You stay in control: Scripts enter only after you approve them. The call channel carries a capability id and parameters, never code. Agents cannot approve scripts for you or run arbitrary code out of thin air.
• Boundaries are enforced by the extension: Every script must declare the sites it may touch (@match / @exclude) and the HTTP methods it may use (@methods). Requests made by a script are limited to the current page's origin; cross-origin requests and undeclared methods are rejected before they are sent.
• One call, one disposable tab: Each call runs in a fresh temporary tab and closes when done. Scripts share no state and do not keep occupying your window.
• Local and private: The extension only connects to the AgentScript host (CLI / daemon) on 127.0.0.1 on your computer. No developer backend, no analytics or telemetry, no remote code. Scripts, settings, pairing credentials and the invocation log stay in local extension storage.
• Dev-session troubleshooting: When a script misbehaves on a real page, start a time-limited read-only dev session from the toolbar popup; you can bind multiple tabs across origins (each bound tab shows a page-top banner, and your exclusion list skips matching hosts/URLs). It captures page snapshots, request metadata/headers, request/response shapes and redacted text response bodies of top-level documents (redacted first, kept only in extension session memory; when storage is full, recording stops and you are prompted to freeze manually). Click "Finish & hand off to Agent" to freeze a read-only snapshot into a queue with no expiry and clear-all-only controls, so your local agent can list and read entries on demand with `capture list` / `capture show`; you can stop or clear it at any time.
• Open source: MIT licensed. Source code, security policy, privacy policy and full documentation are on GitHub.

■ What you can do with it

• Turn everyday websites into agent tools — for example, have an agent read and summarize information from a dashboard, ticketing system, CRM or documentation site you are already logged in to.
• Capture repeatable workflows as scripts — query, fill and submit in a fixed sequence, invoked by your agent when needed.
• Give your agent a controlled browser entry point — no account passwords, no unrestricted clicking around your browser.

What your agent can do depends on the capabilities you install or write and approve.

■ Get started (about 2 minutes)

AgentScript has two parts: a browser extension and a local host CLI. To let an AI agent invoke capabilities you need the local host; the extension does not bundle the CLI and cannot make an agent act on its own. On first use, the extension detects whether the local host is installed and shows the install guide for your OS.

Step 1 — Install the browser extension (done)
You are installing it from the Chrome Web Store. Firefox users can install the extension from Firefox Add-ons.

Step 2 — Install the local host (agentscript CLI)
Download the package for your OS from GitHub Releases (Windows x64 installer, macOS Apple Silicon, Linux x64/arm64 tar.gz or .deb), or run the one-line installer from the README:
https://github.com/libook/agentscript#readme
The host runs only on your computer, listens only on 127.0.0.1, and includes the AgentScript skill (the installer or "agentscript skill install" writes it to your agent's skill directory).

Step 3 — Pair once
In a terminal, run:
agentscript pair
Open the printed link (valid for 5 minutes) in the browser with this extension and click "Confirm connection". No account is required; pairing credentials stay on your machine. You can also click the copy button in the extension status area to copy the full-path pairing command.

Step 4 — Add and approve scripts
Click the AgentScript toolbar icon to open the popup, then click "Open options". Add local .agent.js files, paste source, or import from a script URL. The approval card shows the sites, excluded sites, allowed HTTP methods and full code; when updating an existing script it also shows a line-by-line diff. A script takes effect only after you confirm, and you can disable or delete it at any time.

Step 5 — Let your agent call capabilities
Ask an agent with the AgentScript skill installed, or use the CLI:
agentscript list
agentscript describe <capability-id>
agentscript run <capability-id> --params '{"key":"value"}'
Every command outputs JSON, and calls carry only a capability id and parameters. The examples/ directory includes ready-to-install demo scripts and a local demo site; follow the "five-minute demo" in the README to try the full flow.

■ Before you install

• Requirements: Chrome or Edge 135+; Firefox 136+ (via Firefox Add-ons). The local host supports Windows x64, macOS Apple Silicon and Linux x64/arm64 (GNU and musl).
• Matching versions: The extension and host must share the same major and minor version (for example, both 1.0.x). If they do not match, the extension tells you; update either side — no re-pairing needed.
• User Scripts switch: On Chrome / Edge 138+, enable "Allow User Scripts" on the extension details page before first use; the options page shows whether it is enabled.
• Permissions: To run approved scripts on the sites you allow, the extension requests access to web pages (<all_urls>), tabs, storage and related permissions. It does not browse pages you have not approved in the background. The optional webRequest permission is requested only when you click "Start" in the popup to open a dev session for read-only network observation (request metadata, headers, request-body shapes and redacted text response bodies of bound-tab requests; it never blocks or modifies requests); denying it still allows a page-snapshot-only session, and you can revoke it at any time on the extension management page. See the privacy policy and source for details.
• Dev-session boundaries: A dev session is a time-limited read-only troubleshooting side channel; it does not change the script's site/method/same-origin/disposable-tab boundaries. You can bind multiple tabs across origins and each shows a page-top banner; page-world wrappers and the banner may be detected or removed by the page, text responses are collected for top-level documents only (iframes/Workers/Service Workers keep metadata only), and gaps are marked in the catalog — it is not a complete packet capture. Observations and the frozen snapshot queue stay in session memory (no TTL, clear-all only, cleared by extension reload or browser restart).
• Security boundary: AgentScript's isolation and same-origin network boundary constrain script behavior; they do not defend against deliberately malicious code. Read the full code before approving and only install scripts from sources you trust.
• No cloud AI: This extension does not connect to any cloud LLM and is not an AI service itself. You choose and run your own agent.

■ Links & privacy

• Project home and docs: https://github.com/libook/agentscript
• Privacy policy: https://github.com/libook/agentscript/blob/master/PRIVACY.md
• Source and issue tracker: https://github.com/libook/agentscript
```

## 维护提示

- 修改详细说明时，先保证以下信息与实现一致：版本要求、支持平台、`agentscript pair` 与 `agentscript skill install` 的行为、「允许用户脚本」开关、隐私与权限描述。功能变化时同步 README、`docs/user-guide.md` 与本页。
- 不要把商店说明写成功能承诺：涉及具体站点、脚本或第三方 AI 产品的表述只作为示例，注明能力取决于用户安装或批准的脚本。
