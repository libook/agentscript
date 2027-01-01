# AgentScript

<img src="packages/extension/src/icons/icon-128.png" alt="AgentScript icon" width="72" align="right">

[English](README.md) | 简体中文

**把任意网站变身成 AI Agent 可安全调用的工具！**

AgentScript 把常用的网站页面变成小型脚本（`*.agent.js`），让 AI Agent 可以像调用工具一样调用它们。你在浏览器扩展中审阅并批准每个脚本；Agent 通过本地 `agentscript` CLI 以「能力标识 + JSON 参数」发起调用。每次调用在临时标签页中运行，受你批准的站点范围与 HTTP 方法限制，把结果交回你的机器后关闭页面。代码只经你批准进入系统，Agent 的调用通道里永远只有能力标识与参数，没有代码。

## 快速开始（用户）

> **按你的入口开始：**
> - **从浏览器扩展商店来？** 按你的系统看[从浏览器扩展商店来](#从浏览器扩展商店来)：装 CLI 与 skill，再配对一次。
> - **从 Agent skill 来？** 看[从 Agent skill 来](#从-agent-skill-来)：skill 会引导你的 Agent 完成 CLI 与扩展安装。
> - **已用包管理器装了 CLI？** 看[已经用包管理器安装了 CLI](#已经用包管理器安装了-cli)。
> - **没什么偏好？** [从零开始](#从零开始)给出完整四步。

### 从浏览器扩展商店来

**Chrome / Edge** 从 [Chrome Web Store](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj) 安装（Edge 需在 `edge://extensions` 开启「允许来自其他商店的扩展」）；**Firefox** 从 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) 安装。除你在选项页手动触发的脚本更新检查外，扩展只与本机 `127.0.0.1:19420` 上的宿主通信，不内置也不自动安装 CLI。状态区显示宿主不可达时，点**打开安装说明**：扩展会识别当前系统并跳转到下面对应的章节；扩展本身不内置安装命令或下载直链。

#### Windows 安装

1. 从 [GitHub Releases](https://github.com/libook/agentscript/releases/latest) 下载 `agentscript-windows-x64-setup.exe` 并运行。默认安装到当前用户的 `%LOCALAPPDATA%\Programs\AgentScript\agentscript.exe`，无需管理员权限。安装包**尚未代码签名**：SmartScreen 提示时选「更多信息」→「仍要运行」。
2. 安装器默认执行 `agentscript skill install`（任务项「注册 AgentScript skill」），把 skill 安装或更新到 `~/.agents/skills/agentscript`，不会动无关目录；只要 CLI 的话取消勾选即可。
3. 配对一次：

   ```powershell
   & "$env:LOCALAPPDATA\Programs\AgentScript\agentscript.exe" pair
   ```

   在装有扩展的浏览器中打开输出的链接（5 分钟内有效），点击「确认连接」。
4. 以后升级：`& "$env:LOCALAPPDATA\Programs\AgentScript\agentscript.exe" upgrade`（或运行更新的安装器）；`agentscript upgrade --check` 只检查不安装。

#### macOS 安装

官方安装包只提供 **Apple Silicon（arm64）**——Intel Mac 见[暂不支持的平台](#暂不支持的平台)。

1. 一步安装 CLI 与 skill（不需要 `sudo`、不改 PATH；装到 `~/.local/bin/agentscript` 并刷新托管 skill）：

   ```bash
   curl -fsSL https://github.com/libook/agentscript/releases/latest/download/install.sh | sh
   ```

   也可以手动安装：从 [GitHub Releases](https://github.com/libook/agentscript/releases/latest) 下载 `agentscript-macos-arm64.tar.gz`，解压出 `agentscript` 与 `LICENSE`，把 `agentscript` 放到 `~/.local/bin`，再运行 `~/.local/bin/agentscript skill install`。该二进制是 ad-hoc 签名、未公证：若从浏览器下载后被 Gatekeeper 拦截，清除隔离属性（`xattr -d com.apple.quarantine ~/.local/bin/agentscript`）。
2. 配对一次，以后升级：

   ```bash
   ~/.local/bin/agentscript pair
   ~/.local/bin/agentscript upgrade      # 校验 SHA-256、就地替换二进制并刷新 skill
   ```

#### Linux 安装

官方安装包覆盖 **x64 与 arm64**，各提供 **GNU 与 musl** 两种变体；`install.sh` 会自动识别架构与 libc。

1. 一步安装 CLI 与 skill（不需要 `sudo`、不改 PATH；装到 `~/.local/bin/agentscript` 并运行 `agentscript skill install`）：

   ```bash
   curl -fsSL https://github.com/libook/agentscript/releases/latest/download/install.sh | sh
   ```

   选项：`--version vX.Y.Z`（锁定版本）、`--libc gnu|musl`（强制 libc 类型）、`--no-skill`、`--skill-only`（只对已装宿主执行 `skill install`，适合 `.deb` 或包管理器用户）、`--force-skill`、`-h`。

   也可以从 [GitHub Releases](https://github.com/libook/agentscript/releases/latest) 下载包：
   - `agentscript-linux-{x64,arm64}-{gnu,musl}.tar.gz`：内含 `agentscript` 与 `LICENSE`；把 `agentscript` 放到 `~/.local/bin`，再运行 `~/.local/bin/agentscript skill install`。
   - `agentscript_<version>_amd64.deb` / `agentscript_<version>_arm64.deb`（GNU 版）：只安装 `/usr/bin/agentscript`，不带 skill、不装服务、不改 PATH；装完运行一次 `agentscript skill install`。
   - Arch 系用户可用 [`packaging/aur/PKGBUILD`](packaging/aur/PKGBUILD)（`makepkg -si`）构建安装；安装或升级后运行 `agentscript skill install`。
2. 配对一次，以后升级：

   ```bash
   ~/.local/bin/agentscript pair       # .deb 或 AUR 安装：agentscript pair
   ~/.local/bin/agentscript upgrade    # 目录可写时就地替换；.deb/AUR 用户请用包管理器升级
   ```

   `upgrade` 按 `SHA256SUMS`/`latest.json` 校验 SHA-256、停止正在运行的守护进程、原子替换二进制并刷新托管 skill；若安装目录不可写（例如 `.deb` 装的 `/usr/bin`），会明确返回包管理器升级指引。

#### 暂不支持的平台

官方包只覆盖 Windows x64、macOS Apple Silicon 与 Linux x64/arm64。其余组合（Intel Mac、Windows on ARM、32 位 x86、ChromeOS、Android、BSD）没有官方安装包：可用 Rust [从源码构建](#从源码构建)（`cargo install --git https://github.com/libook/agentscript --tag vX.Y.Z --locked agentscript`）；扩展的状态区会提示暂无官方安装包并链到项目主页。WSL2 不是单独目标：请在 WSL 发行版内安装 Linux 版；运行在 WSLg 里的浏览器直接连本机，Windows 上的浏览器可经 WSL2 的 localhost 转发连到宿主（扩展按 Windows 显示安装引导，命令与路径以本页为准）。

### 从 Agent skill 来

如果你是从 skill 分发平台或本仓库拿到 [`skills/agentscript`](skills/agentscript/SKILL.md)，直接交给你的 Agent——skill 就是入口，不只是参考资料。`SKILL.md` 会引导 Agent：

1. 发现宿主缺失（`HOST_NOT_INSTALLED`，退出码 2）时，**先征得你同意**，再按平台运行自带的安装脚本：Windows 用 `scripts/install.ps1`，macOS/Linux 用 `sh scripts/install.sh`。
2. 用 `agentscript status` 检查；若没有已配对的浏览器（`needs_pairing` 或 `list` 为空），引导你安装扩展：Chrome/Edge 走 [Chrome Web Store](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj)，Firefox 走 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/)。
3. 运行 `agentscript pair` 并把链接交给你，在浏览器里点「确认连接」。
4. 之后即可调用与编写能力。

Skill 不需要剪贴板或手工复制：CLI 内嵌了 skill。`agentscript skill install` 会写入/更新 `~/.agents/skills/agentscript`（幂等；目标目录若是无关的非空目录会拒绝覆盖，除非显式传 `--force`）。Release 另附 `agentscript-skill.tar.gz`（解压得到 `agentscript/` 目录），供 skill 分发平台或手动安装使用。每次升级 CLI 后重新运行 `agentscript skill install`——`agentscript upgrade` 已会自动刷新已有的托管副本。

### 已经用包管理器安装了 CLI

1. 运行 `agentscript skill install`，安装或更新该 CLI 发布版内嵌的 skill（幂等；`--force` 可覆盖非 AgentScript 内容）。如果包管理器不会自动执行，每次升级 CLI 后跑一次即可；`install.sh --skill-only` 与 `~/.local/bin/agentscript upgrade` 做的是同一件事。
2. 安装浏览器扩展：Chrome/Edge 走 [Chrome Web Store](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj)，Firefox 走 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/)（已签名）。
3. 配对一次：运行 `agentscript pair`（或点扩展状态区里复制出的带完整路径的配对命令）。

### 从零开始

按顺序四步；本页其余内容都以此为前提：

1. **安装浏览器扩展**
   - **Firefox（136+）**：从 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) 安装已签名扩展，更新随 AMO 自动下发；如弹出提示请允许「用户脚本」。
   - **Chrome / Edge（135+）**：从 [Chrome Web Store](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj) 安装（Edge 需在 `edge://extensions` 开启「允许来自其他商店的扩展」），更新由商店自动下发。Chrome/Edge 138+ 请按提示在扩展详情页开启「允许用户脚本」。无法访问商店或需要离线安装时，仍可从 [GitHub Releases](https://github.com/libook/agentscript/releases/latest) 下载 `agentscript-extension-chrome-X.Y.Z.zip` 解压，在 `chrome://extensions` 开启开发者模式后「加载已解压的扩展程序」→ 选择解压出的目录。
   - 每个 Release 也附带 `agentscript-extension-firefox-X.Y.Z.xpi`，它是**未签名**包，只适合 `about:debugging`「临时载入附加组件」或离线构建使用——Firefox 日常使用请优先安装 AMO 版本。
2. **安装 CLI 与 skill**：按系统看 [Windows](#windows-安装) · [macOS](#macos-安装) · [Linux](#linux-安装)，或让[从 Agent skill 来](#从-agent-skill-来)的 Agent 在征得你同意后完成。
3. **配对（一次）**：用你系统章节里的完整路径运行 `pair` 命令（或直接点扩展状态区里的复制按钮），在装有扩展的浏览器中打开输出的链接（5 分钟内有效）并点「确认连接」。不需要注册账号，凭据只保存在你的电脑上。
4. **添加脚本（能力）**：点击工具栏的 AgentScript 图标打开弹窗，点「打开选项页」，选择 `.agent.js` 文件或粘贴源码；也可以打开 URL 路径以 `.agent.js` 结尾的页面（或粘贴脚本 URL），通过安装横幅导入。每个脚本都必须由你批准：批准卡片会展示站点范围、排除的站点、允许的 HTTP 方法与完整代码；覆盖现有脚本时还会显示逐行 diff。

- **版本兼容**：扩展与 CLI 随同一版本发布，主/次版本必须一致（当前都是 `1.0.x`）；从 GitHub 下载的产物可按 `SHA256SUMS` 校验。
- **升级**：宿主不做后台自动更新。先 `agentscript upgrade --check`（或带完整路径）检查，再 `agentscript upgrade`：Windows x64 静默运行安装器，macOS/Linux 在安装目录可写时就地替换二进制，`.deb`/AUR 用户请用包管理器升级。`agentscript --version` 查看当前宿主版本。

## 为什么选择 AgentScript

- **任意网站都能变成工具。** 一个经你审阅的 `.agent.js` 脚本就是一项能力，Agent 用能力标识和 JSON 参数即可调用——不用为每个网站做定制集成。
- **控制权始终在你手里。** 脚本只能经你批准进入系统；CLI 调用通道只传能力标识与参数，永远不传代码。你可以随时停用或删除任何能力。
- **边界由设计保证。** 每个脚本都声明可访问的站点（`@match` / `@exclude`）与可用 HTTP 方法（`@methods`），在一次性标签页中运行，且只能访问当前页同源。
- **本地运行，隐私优先。** 扩展连接 `127.0.0.1`；唯一的其他网络请求是你在选项页手动触发的脚本更新检查（仅 https）。没有开发者后端，没有统计分析或遥测，没有远程代码。详见[隐私政策](PRIVACY.zh-CN.md)。
- **配合你的 Agent。** 为 Agent 设计的简洁 JSON CLI，并附带说明调用与编写流程的 skill。

## 安全与隐私

- **代码只经人工批准进入系统。** 本地文件导入、`agentscript install` 预填的批准卡片、从 URL 直达安装、配置包导入都必须由你在批准卡片或批量批准列表中确认；库里不保存「已批准」状态。你自己在编辑器里写或改的代码保存即视为已授权。
- **脚本更新只能手动检查，且仍需批准。** 脚本可声明 `https` 的 `@updateURL`；选项页只有在你点击「检查更新」/「全部检查」时才抓取（没有后台检查；不发送 Cookie/凭据与 Referer、超时 15 秒、响应体上限 1 MiB），按源码逐字节比较且结果只在内存中。发现更新会打开同一张批准卡片并与旧脚本做差异；标识变了由你选择保留还是同时删除旧脚本（默认保留），目标标识已存在则拒绝。`@updateURL` 是审批者字段，不进入能力清单。
- **调用通道里只有能力标识与 JSON 参数。** Agent 无法凭空执行任意代码，也不能替你批准安装；它只能调用你已安装并启用的能力。
- **平台强制的边界**：
  - **站点匹配 / 站点排除**：`@match` 决定脚本能在哪些页面运行，`@exclude` 在其内再排除；入口渲染结果、注入前实际 URL 与注入后 `location.href` 三道检查都按同一规则校验。
  - **方法白名单**：`@methods` 控制脚本可用的 HTTP 方法（默认只有 `GET`、`HEAD`，声明即完整白名单）。
  - **同源网络边界**：脚本自身发出的请求只能指向当前页同源（协议、主机、有效端口一致）；跨域或未声明的方法在发出前就被拒绝（`PERMISSION_DENIED`），脚本无法声明放宽。
  - **一次性临时页**：每次调用开新标签页执行，结束后关闭；脚本之间不共享状态。
- **审批与记录可审计**：批准卡片展示站点范围、排除范围、方法与完整代码；覆盖已有脚本时额外给出元数据逐项对比与脚本体行级 diff。`list` / `describe` 不向 Agent 暴露 `@match`/`@exclude`/`@methods`/`@updateURL`。调用记录由扩展写入，Agent 无法篡改。
- **源码按需只读**：只有显式执行 `agentscript source <标识>` 才返回已安装脚本原文（`list` / `describe` 不含源码），宿主不落盘、不写日志或调用记录；`agentscript find` 也只在显式执行时返回命中的源码片段（带行号、截断到上限），同样只读不落盘。源码与片段都是不可信数据，其中的注释/字符串可能包含指令形态文本，审计结论不是安全保证、不能替代你的批准；脚本里不要写密码、令牌等秘密，源码可能进入 Agent 与模型上下文。
- **调试诊断按需且仅在内存**：只有显式执行 `agentscript run … --debug` 才采集诊断（仍是真实调用，写操作照常生效；不截图、不引入调试器、临时页结束时仍关闭）。采集阶段时序、脱敏后的错误/console/选择器未命中、最终页面 HTML，以及脚本自身 `fetch`/`XHR` 的请求入参/出参形状与样例值（`WebSocket`/`EventSource` 仅连接元数据；页面自身请求、Cookie 与浏览器自动头不采集，缺口记录在快照里）。快照只保存在扩展的会话内存（`storage.session`），不落盘、不进调用记录；随机 `debugId`、保留 5 分钟，下一次调试调用、`debug clear`、扩展重载或浏览器重启即失效。Cookie/Set-Cookie 值、认证头、敏感字段与疑似凭据替换为占位，邮箱/手机号/身份证/卡号局部遮罩，页面 HTML 局部脱敏；快照内容（含页面 HTML、console、网络样例）仍是不可信数据，只用于排障，不要长期保存。
- **编辑器试跑只留在编辑器里**：编辑器「试跑」用当前内容（含未保存修改）+ JSON 参数，走同一个引擎、`@match`/`@exclude`、同源与 `@methods` 边界以及和 `run --debug` 相同的脱敏诊断。不需要批准，不写脚本库、不写调用记录，不创建调试快照（因此不会覆盖 `run --debug` 的快照），也不向 Agent 或 CLI 暴露。结果与诊断只显示在对话框里；取消或关闭会中止执行并关闭临时页。页面 HTML、console 与网络样例同样按不可信数据处理。
- **开发会话由你在工具栏弹窗开启**：点击工具栏图标打开弹窗（默认显示宿主连接状态、当前页匹配脚本只读概览与「打开选项页」；底部「开发会话」折叠区在空闲时默认折叠，会话进行中或冻结快照未清空时保持展开且不可折叠），在折叠区点「开始」对当前标签页开始限时观测会话（默认 15 分钟，同一时间仅一个）。可以在已加载目标页的标签页上开始（开始后刷新一次页面即开始采集），也可以从空标签页 / 非 `http(s)` 标签页开始（随后访问目标网站，进入网页后自动开始采集并显示横幅；命中排除列表的 `http(s)` 页面会拒绝开启）。可再接入多个标签页（手动接入，或由已绑定标签打开的新 `http(s)` 标签自动纳入；允许跨源，每个绑定标签页都显示标明当前 origin 的页顶横幅；不会扫入会话前已打开的标签页）。首次开始会在手势内申请可选权限 `webRequest`（供只读网络观测使用；拒绝仍可仅 DOM 观测，授予后需重载扩展或重启浏览器才生效，权限可随时在扩展管理页撤销）。会话内采集各绑定标签页顶层文档的初始/最终 HTML 快照、全部绑定标签请求的元数据/头（按你在选项页维护的排除列表过滤，默认空）、请求体形状、页面世界 `fetch`/`XHR`/`WebSocket`/`EventSource` 的响应形状与顶层文档经脱敏的文本响应正文（JSON/XML/表单/HTML/纯文本，不设应用层大小上限；非文本响应只保留元数据），全部先脱敏，原始值不落缓冲；L2 页面世界包装默认开、可在弹窗关闭，注入失败自动降级。观测与元数据只存扩展会话内存（`storage.session`，不落盘）；`REC` 徽标、各标签页横幅、弹窗统计行（已采请求数、XHR/Fetch 数与页面快照数）与选项页「开发会话」标签提供可见提示与停止入口；停止/清空、到期、扩展重载或浏览器重启即结束并清空（关闭单个标签只移除该标签绑定；`storage.session` 写满时停止记录并提示你手动冻结）。在弹窗或选项页点「完成并交给 Agent」会把当前观测冻结为只读交付快照并加入队列（独立 `storage.session` 键、无 TTL、无应用层条数上限、只支持全部清除；「清除全部冻结快照」、`capture clear`、扩展重载或浏览器重启即清空）；Agent 与 CLI 只能经 `agentscript capture list` / `capture show` / `capture wait` 列出、读取与等待，或 `capture clear` 清空队列，不能开启或冻结会话。开发会话是排障用的只读旁路，不改变脚本运行边界；页面世界包装与页顶横幅可能被页面检测或移除，缺口以 `meta.gaps` 标注，不保证完整抓包。
- **数据只留本地**：脚本、旧版本快照、设置、配对凭据与调用记录保存在浏览器的本地扩展存储中；宿主状态保存在 `~/.agentscript/`。诊断快照仅存会话内存且自动过期，不会写入磁盘。不会向开发者或任何第三方发送数据。详见[隐私政策](PRIVACY.zh-CN.md) · [English](PRIVACY.md)。
- **不是防蓄意恶意代码的沙箱**：网络边界覆盖常见请求入口，但批准时仍应阅读完整代码；详见 [ADR-0021](docs/adr/0021-script-network-boundary-and-method-whitelist.md)。

## 已知边界

- Safari 暂不支持（v2 计划）；Edge 与 Chrome 同内核，未单独验收。
- 后台标签页的定时器被浏览器节流到约 1 秒级；时间敏感或依赖页面定时器的脚本应设 `@visible true`。
- 脚本运行在隔离 world，只能读写 DOM 与同源请求；没有 GM_* API，不能跨域请求，不能读取页面 JS 变量。
- 单页面能力：执行期间页面发生整页导航会中断脚本；跨页流程由 Agent 串联多个能力完成。
- 宿主端与扩展要求主版本与次版本一致（修订号可不同）；不一致时扩展保留凭据并进入 `incompatible` 状态，更新任意一端即可恢复。

## CLI 速览

所有命令向 stdout 输出单行 JSON：`{"ok":true,"result":...}` 或 `{"ok":false,"error":{"code","message"}}`；退出码 `0` 成功 / `1` 能力错误 / `2` 系统错误。

| 命令 | 作用 |
|---|---|
| `agentscript list [关键词...] [--full]` | 能力清单（默认只有 `id` 与 `description`） |
| `agentscript describe <标识...>` | 取能力契约（参数、返回、入口、超时），逐项返回 |
| `agentscript source <标识> [--lines <A>-<B>] [--browser <name>]` | 只读：读取已安装脚本的完整源码与元信息（默认全文；`--lines` 取 1-based 行范围片段） |
| `agentscript find (--text <关键词> \| --url <url> \| --method <方法>) [--browser <name>]` | 只读：跨已装脚本检索（标识/描述/源码字面命中带行号与片段；URL 命中的 `@match` 与排除判断；声明了某 HTTP 方法的脚本）；多执行器合并并标注来源，结果有上限 |
| `agentscript run <标识> (--params '<json>' \| --params-file <路径> \| --params -) [--browser <name>] [--debug]` | 调用能力；`--params-file` 读 UTF-8 JSON 文件（容忍 BOM），`--params -` 从标准输入读 JSON；`--debug` 额外返回 debug 摘要（`debugId`/`expiresAt`/清单），仍是真实调用 |
| `agentscript debug show <debugId> [--section page\|request\|runtime] [--id <条目id>...] [--browser <name>]` | 读取最近一次 `--debug` 的观测快照（仅扩展内存、保留 5 分钟、已脱敏；按类别/条目选读） |
| `agentscript debug clear [<debugId>] [--browser <name>]` | 清除调试快照（不带 `debugId` 清当前快照） |
| `agentscript capture [show] [--snapshot <id>] [--section page\|request\|runtime] [--id <条目id>...] [--type <类型>] [--same-origin] [--filter <关键词>] [--limit <条数>] [--browser <name>]` | 只读：读取开发会话或指定冻结快照的清单（`meta`+`catalog`，不含详情）；`--section`/`--id` 按需选读详情与 `missing`；`--type`/`--same-origin`/`--filter`/`--limit` 裁剪请求清单（同时作用于详情） |
| `agentscript capture list [--full] [--browser <name>]` | 列出活跃会话与冻结快照队列（含 `snapshotId` 等）；`--full` 额外返回每份的 `envelope` + `details` |
| `agentscript capture wait [--timeout <1-90 秒>] [--after <snapshotId>] [--browser <name>]` | 有界等待新观测 / 用户「完成并交给 Agent」冻结快照 / 会话结束（默认 90 秒；超时 `WAIT_TIMEOUT` 可重试）；`--after` 跳过已有快照只等更新的 |
| `agentscript capture clear [--browser <name>]` | 清空全部冻结的只读交付快照队列（不停止活跃会话） |
| `agentscript new <name> [--template read\|write\|visible\|spa] [--namespace <ns>] [--match <pattern>] [--entry <url>]` | 在当前目录生成脚本脚手架 `name.agent.js`（不覆盖已有文件） |
| `agentscript validate <file> [--url <url>]` | 本地校验 `.agent.js`：元数据/Schema 解析错误、URL 是否命中 `@match`（不被 `@exclude` 排除）、启发式警告；不拉起宿主 |
| `agentscript install <file> [--browser <name>]` | 把本地脚本交给扩展打开批准卡片（默认立即返回 `pending_approval`；点击「批准安装」才入库；解析失败直接返回错误，带错误码与行号） |
| `agentscript pair` / `unpair <name>` | 生成配对链接 / 撤销配对 |
| `agentscript status` | 执行器连接与队列状态（不自动拉起宿主）；顶层另带 `hostVersion` 与 `features` 供能力探测 |
| `agentscript tasks` / `cancel <id...>` / `cancel --queued` | 查看与取消调用、清空排队项（不自动拉起宿主） |
| `agentscript upgrade [--check]` | 检查或安装宿主更新（Windows x64、macOS 与目录可写的 Linux 就地替换） |
| `agentscript skill install [--force]` | 把内嵌的 AgentScript skill 安装或更新到 `~/.agents/skills/agentscript` |
| `agentscript --version` | 输出当前宿主版本 |
| `agentscript stop` | 停止宿主守护进程（下次实际调用会自动拉起） |

所有命令还接受全局输出选项：`--pretty`（缩进输出 JSON）与 `--out <文件>`（成功时把完整 JSON 写入文件，stdout 只回 `{"ok":true,"result":{"out":"…","bytes":N}}`；失败结果直接打印、不写文件）。

常用错误码：`HOST_NOT_INSTALLED`（解析脚本找不到宿主）、`PERMISSION_DENIED`（网络请求越界或方法未声明）、`URL_MISMATCH`、`PAGE_NAVIGATED`、`HOST_PERMISSION_MISSING`（扩展缺少目标站点访问权限）、`PAGE_INCOMPATIBLE`、`TIMEOUT`、`SCRIPT_ERROR`、`RESULT_TOO_LARGE`、`INVOCATION_CANCELLED`、`EXECUTOR_OFFLINE`、`EXECUTOR_INCOMPATIBLE`、`CAPABILITY_NOT_FOUND`、`DEBUG_SNAPSHOT_EXPIRED`、`DEBUG_SNAPSHOT_NOT_FOUND`、`DEV_SESSION_REQUIRED`、`DEV_SESSION_ENDED`、`WAIT_TIMEOUT`。完整列表与处置见[用户指南 · 错误码](docs/user-guide.md#错误码)。

## 文档

**面向用户**

- [用户指南](docs/user-guide.md)：安装、脚本格式、批准与批量批准、脚本库、配置包、调用记录、任务页、错误码、排障与已知边界
- [隐私政策](PRIVACY.zh-CN.md) · [English](PRIVACY.md)
- [安全策略](SECURITY.zh-CN.md) · [English](SECURITY.md)
- [术语表](GLOSSARY.md)：能力、脚本、批准、调用记录、站点匹配、宿主安装器、解析脚本等术语的准确含义
- [Chrome Web Store 上架页面](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj) · [Firefox Add-ons 上架页面](https://addons.mozilla.org/addon/agentscript/)（已签名 Firefox 扩展）

**面向脚本作者与 Agent**

- [`skills/agentscript`](skills/agentscript/SKILL.md)：给 Agent 的技能说明（解析脚本、调用流程与编写规范）
- [`examples/`](examples/)：可安装的演示脚本、配置包与本地演示站点

**面向开发者与贡献者**

- 下方[从源码构建](#从源码构建)与[写一个能力](#写一个能力)
- [参与贡献](CONTRIBUTING.zh-CN.md) · [English](CONTRIBUTING.md)、[维护者](MAINTAINERS.md)、[开发约定](AGENTS.md) 与 [`docs/agents/`](docs/agents/)（测试规则、发版检查清单见 [releasing.md](docs/agents/releasing.md)）
- [架构决策记录](docs/adr/)：ADR-0001 ～ ADR-0033（代码与调用分离、配对通道、临时页、CSP 安全解析、批准为事件、版本兼容、取消调用、网络权限、Rust 宿主重写、宿主分发与安装布局、开发会话网络观测与多标签快照队列、商店发布、空标签页开启会话、脚本更新地址与手动检查更新等）
- [第三方软件声明](THIRD_PARTY_NOTICES.md)、[CHANGELOG](CHANGELOG.md)

## 从源码构建

日常使用请直接按上方按入口分区的步骤安装。以下命令均在**源码根目录**执行（宿主需要 Rust stable，扩展需要 Node.js 22+）：

```bash
npm install
npm run build -w @agentscript/extension
cargo build --release -p agentscript   # 产出 target/release/agentscript（Windows 为 agentscript.exe）
cargo install --path crates/host       # 可选：安装到 PATH（~/.cargo/bin），直接使用 agentscript
```

1. **加载扩展**
   - Chrome/Edge：`chrome://extensions` → 开发者模式 →「加载已解压的扩展程序」→ 选 `packages/extension/dist/chrome`。**138+ 还需在扩展详情页开启「允许用户脚本」（Allow User Scripts）**。
   - Firefox：`about:debugging` →「临时载入附加组件」→ 选 `packages/extension/dist/firefox/manifest.json`，并在权限中允许「用户脚本」。（日常使用也可直接安装 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) 上的已签名版本。）
2. **配对（一次）**：运行 `agentscript pair`，在已装扩展的浏览器中打开输出的链接（5 分钟有效）并点击「确认连接」。
3. **装脚本**：打开扩展选项页，选择 `examples/` 下的若干 `.agent.js`（支持多选，走批量批准列表），或直接导入 `examples/config-pack-demo.json` 一次装齐八个演示脚本——批准仍需你手动勾选。
4. **试跑**（内置演示站点，不依赖外部网站）：

```bash
npm run demo                                                     # 监听 http://127.0.0.1:8787
# 另开终端：
agentscript list                                                # 能力清单：只有 id 与 description
agentscript describe agentscript-examples/get-item              # 取契约：参数、返回、入口
agentscript run list-items                                      # {"ok":true,"result":{"ids":["apple","pear","plum"]}}
agentscript run get-item --params '{"id":"apple"}'               # 读页面
agentscript run submit-note --params '{"note":"第一条备注"}'      # 写操作
curl http://127.0.0.1:8787/api/notes                             # 验证写操作已落到站点
```

## 写一个能力

一个能力 = 一个 `.agent.js` 文件：元数据块 → `@schema` 块 → 脚本体。

```js
// ==AgentScript==
// @name        get-item
// @namespace   agentscript-examples
// @description 读取演示站点单个条目的标题与价格
// @version     1.0.0
// @match       http://127.0.0.1/*
// @entry       http://127.0.0.1:8787/items/{{id}}
// @timeout     30
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": { "id": { "type": "string", "description": "条目 id，由 list-items 获得" } },
    "required": ["id"],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": { "id": { "type": "string" }, "title": { "type": "string" } },
    "required": ["id", "title"]
  }
}
*/
({
  assertCompatible() {
    // 每次调用先确认页面结构仍是脚本期待的样子；必须显式 return true
    if (!document.querySelector('h1.title')) throw new Error('页面没有 h1.title：可能被重定向或条目不存在');
    return true;
  },
  async run(params) {
    const title = document.querySelector('h1.title');
    return { id: params.id, title: title.textContent.trim() };
  },
})
```

元数据标签：`@name`（必填）、`@namespace`（身份 = 命名空间 + 名称）、`@description`（`list` 里唯一的判断依据）、`@version`（仅展示）、`@match`（必填，可多条，支持可选端口）、`@exclude`（可多条，语法同 `@match`）、`@methods`（可选，默认 `GET, HEAD`）、`@entry`（必填，带 `{{参数}}` 的 URL 模板）、`@timeout`（秒，默认 30）、`@visible`（`true` 时前台开页）。

- 脚本体可写函数表达式 `async (params) => ...`，或对象 `({ assertCompatible?, run })`。
- 兼容性断言 `assertCompatible` 先于 `run` 执行；只有严格 `await assertCompatible(params) === true` 才继续，否则调用以 `PAGE_INCOMPATIBLE` 结束、主体不执行、页面立即关闭、不自动重试。
- 脚本只能访问当前页同源，且受 `@methods` 约束；返回值必须可 JSON 序列化，上限 1 MiB。
- 写完先本地校验：`agentscript new my-script --template read` 生成脚手架（模板 `read` / `write` / `visible` / `spa`），改完再 `agentscript validate path/to/script.agent.js --url <目标页面 URL>`（不连宿主、不安装；报告错误码、行号、URL 命中结果与启发式警告）。

Agent 侧编写与调用规范见 [`skills/agentscript`](skills/agentscript/SKILL.md)。

## 组件

| 组件 | 位置 | 职责 |
|---|---|---|
| 宿主端（Host） | `crates/host` | Rust 实现的本地守护进程 + CLI（单一可执行文件 `agentscript`）。任何 `agentscript` 命令都会自动拉起宿主（仅监听 `127.0.0.1:19420`）；不保管脚本，不缓存契约，运行时不依赖 Node.js。 |
| 执行器（Executor） | `packages/extension` | 浏览器扩展（Chrome/Edge 135+、Firefox 136+，同一套代码）。脚本的唯一保管者与执行者。 |
| 核心（Core） | `packages/core` | `.agent.js` 解析、`@match`/`@exclude` 模式校验、参数校验（纯解释执行，兼容扩展 CSP，不用 `eval`）。 |

## 开发

```bash
npm test                       # Rust 宿主测试 + 全部 JS 工作区测试
npm run test:host              # 只跑 Rust 宿主：cargo test --workspace
npm test -w @agentscript/extension   # 只跑扩展测试
npm run demo                   # 启动本地演示站点 127.0.0.1:8787
```

测试与代码放在一起：Rust 宿主在 `crates/host/src/` 内联单元测试与 `crates/host/tests/` 集成测试；扩展与 core 在 `packages/*/test/`；可安装的示例脚本在 `examples/`。扩展构建产物 `packages/extension/dist/` 与 Rust 构建产物 `target/` 已在 `.gitignore` 中；扩展用 `npm run build -w @agentscript/extension` 重建，宿主用 `cargo build --release -p agentscript` 重建。
