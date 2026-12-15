# 脚本网络权限：同源边界 + @methods 白名单 + @exclude + 可选端口

之前 AgentScript 对脚本的网络行为没有任何声明，也没有运行时管控：脚本装进某个 `@match` 之后，在临时页的 `USER_SCRIPT` world 里可以用 `fetch`/XHR 请求任意站点，也可以写站点的接口；批准卡片只告诉用户"它能碰哪些站点"，没告诉用户"它能发什么请求、哪些站点被排除"。

第一版提案对照 Userscript 执行器（Tampermonkey / Violentmonkey）的设计，准备引入 `@connect`、`@grant http`/`clipboard`/`downloads`/`notifications`/`open-tab`/`storage`、`@credentials`、`@frames` 以及资源配额（`@max-requests`/`@max-bytes`）。按 AgentScript 的目标重新评估后，这些大多不成立：AgentScript 不是替代 Userscript 的通用脚本平台，**它只给 Agent 一个可管控的、访问约定网页或 Web API 资源的渠道**；页面 UI 注入、跨域聚合、后台代理、剪贴板、系统通知等不是它的场景，同域访问本身就是它的边界（需要访问其他域时应调用另一个域上的独立能力，而不是授权当前脚本跨域）。资源配额也先不做。

## 决定

### `@methods`：请求方法白名单（默认只读）

- 新增可选标签 `@methods`，逗号分隔的方法名列表，大小写归一后去重，例如 `// @methods GET, POST`。
- 只接受标准方法：`GET`、`HEAD`、`OPTIONS`、`POST`、`PUT`、`PATCH`、`DELETE`；**不支持 `*`**，也不接受其他方法名。空值、未知方法或 `*` → 解析失败，码 `PARSE_BAD_METHODS`，行号指向 `@methods` 所在行。
- **未声明 `@methods` 默认只允许 `GET`、`HEAD`**。声明即完整白名单：只写 `@methods POST` 时 `GET` 也会被拒绝，不会自动并上默认值——这样批准卡片上"允许哪些方法"是一句能读懂的话，而不是"默认值加声明值"的谜语。
- 与站点范围一样，方法白名单在批准卡片上展示：`允许的请求方法` 一栏列出方法；只含读取类方法时注明"仅读取"；含 `POST`/`PUT`/`PATCH`/`DELETE` 时用警告样式写明"允许非只读方法（可能写入站点数据）"。批量批准行的摘要也会标出非只读方法与排除规则；覆盖安装的差异区把 `@methods` 的变化标为重要项（高亮整行）。

### 同源边界：脚本自身发起的请求只能到当前页面同源

- 脚本自身发起的网络请求只能指向**当前页面的同源**（scheme、主机、有效端口一致；默认端口按 scheme 归一：http 80 / https 443）。跨域请求一律失败，错误码为新增的 `PERMISSION_DENIED`；这是平台强制的边界，**脚本不能声明放宽**（没有 `@connect`、没有 `@grant http`、没有后台代发）。
- WebSocket / EventSource：`https` 页面只允许 `wss://` 同主机同端口，`http` 页面只允许 `ws://` 同主机同端口；握手/连接方法 `GET` 同样要落在 `@methods` 白名单内，`sendBeacon` 固定按 `POST` 检查，表单提交按 `GET`/`POST` 检查（`method="dialog"` 不发请求，直接放行）。跨 scheme（如 https 页面请求 http）按跨域处理。
- **只约束脚本自身**：页面自己的资源加载、页面脚本自己的请求不受影响。不使用整页 DNR/webRequest 拦截，那会破坏被注入页面原本的网络行为。
- **实现方式**：在 `USER_SCRIPT` world 的包裹脚本开头安装网络守卫（对已批准脚本的运行时护栏）：
  - 包裹 `globalThis.fetch`、`XMLHttpRequest.prototype.open`、`navigator.sendBeacon`、`WebSocket`、`EventSource`、`HTMLFormElement.prototype.submit` / `requestSubmit`；并在 `document` 上挂一个捕获阶段的 `submit` 监听，拦截点击按钮触发的表单提交（越界时 `preventDefault` 并抛出）。
  - 每个请求入口先解析目标 URL（相对地址按 `location.href` 解析），比较协议、主机与有效端口；再归一化方法并查 `@methods` 白名单。越界时抛出带哨兵的 `Error`，由执行引擎映射为 `PERMISSION_DENIED`（message 写明是跨域还是未声明方法，以及实际 URL/方法）。
  - 执行结束后还原被替换的入口函数（每个临时页是独立 world，恢复是为了不污染同 world 的后续环境，也便于测试）。
- **为什么不用 `userScripts.configureWorld({ csp: "connect-src 'self'" })`**：查证 Chromium 源码，隔离 world 的 CSP self-origin 是**扩展自身**（`chrome-extension://<id>`），不是宿主页面。写 `'self'` 会把脚本对当前页面同源的合法请求一起拦掉，对跨域也没有正确放行目标——不能用。页面同源在配置 world 时不可预知，也不能用静态 CSP 表达。因此浏览器级 CSP 不参与本机制，边界由上述运行时守卫执行。
- **明确不是安全沙箱**：它对按约定编写的已批准脚本有效，能挡下误用 `fetch`/XHR/表单提交等常见越界；但无法在页面内堵住蓄意恶意脚本的所有旁路（例如 `img.src`、动态插入 `<script>`/`<link>`、`sendBeacon` 之外的 DOM 资源加载、Worker 等）。信任边界仍是"用户批准了这段代码并在批准卡片上看到了站点范围与方法范围"，ADR-0004 对 `@effect` 的判断同样适用：不假装能强制管不住的东西。
- 新增协议错误码 `PERMISSION_DENIED`（宿主 `ERROR_CODES`、扩展 `error-text.js`、中英本地化文案与"下一步"建议）；`describe` / `list` 不向 Agent 暴露 `@methods` / `@exclude`（同 `@match`，属于执行器与审批者字段），`agentscript validate` 在本地输出 `excludes` 与 `methods` 供写脚本的人核对。

### `@exclude`：在站点匹配内再排除

- 新增可选标签 `@exclude`，可写多条，语法与 `@match` 完全一致（含可选端口）。匹配 `@match` 又匹配任意 `@exclude` 的 URL 不允许执行。
- **安装期探针**：`@entry` 用占位值 `x` 渲染后必须落在某条 `@match` 内（原有 `PARSE_ENTRY_OUTSIDE_MATCH`），且不得落在任何 `@exclude` 内，否则 `PARSE_ENTRY_EXCLUDED`，行号指向 `@entry`。
- **运行期三道检查同样排除**：调用前 `checkInvocation`（入口渲染 URL 排除 → `URL_MISMATCH`）、注入前实际 tab URL 复核（排除 → `URL_MISMATCH`）、注入期 `navigationGuard`（排除 → `PAGE_NAVIGATED`）。
- 批准卡片增加 `排除站点` 一栏（无则显示"（无）"）；批量批准摘要标出排除规则；覆盖 diff 把 `@exclude` 变化标为重要项。
- `matchScope` 计算站点范围仍只看 `@match`（`@exclude` 是收窄项，不改"任意站点/多站点/单站点"的警示档位）。

### `@match` / `@exclude` 支持可选端口（修正 ADR-0015）

- 语法：`<scheme>://<host>[:port]<path>`，scheme 仍只允许 `http`、`https`、`*`；host 仍只允许 `域名`、`*.域名`、`*`（不支持 IPv6 字面量，`PARSE_BAD_MATCH_HOST`）。
- 端口必须是 1–65535 的整数；`0`、超范围、非数字 → `PARSE_BAD_MATCH_PORT`（取代原 ADR-0015 的 `PARSE_MATCH_PORT`，旧码与对应 locale 文案删除）。
- **不写端口保持旧语义**：覆盖该主机所有端口（`http://127.0.0.1/*` 匹配 `http://127.0.0.1:8787/items`）。**写了端口只匹配该端口**（`http://127.0.0.1:8787/*` 只匹配 8787），默认端口按 scheme 归一：`https://example.com:443/*` 匹配省略端口的 `https://example.com/x`，`https://example.com/*` 也匹配 `https://example.com:8443/x`。
- 端口进入注入期比较串：`matchRegexSource` 编出的正则对无端口模式匹配 `(?::\d+)?`、对有端口模式匹配 `:port`；`navigationGuard` 的比较串改为 `scheme//hostname:effectivePort + pathname + search`（报错 message 仍展示 `location.href` 真实地址，不带人工补的默认端口）。`matchScope` 的主机列表带上显式端口（`a.com:8080`）。
- `@exclude` 的每条模式错误文案用 `@exclude` 作为标签（`validateMatchPattern` 接受 `tag` 参数），其余规则与 `@match` 共用同一份实现。
- 通用解析文案中原来写死 `@match` 的 `PARSE_MATCH_SCHEME` / `PARSE_MATCH_ALL_URLS` / `PARSE_BAD_MATCH_HOST` 改为"匹配模式"或"@match 或 @exclude"，中英文同步。

## 本次明确不加入的特性（按 AgentScript 目标裁掉）

- **`@connect`**：只约束脚本自身后台代发，对脚本普通请求无效；而 AgentScript 的场景里跨域本身就不该发生——需要别的域上的数据就调用那个域上的独立能力，由用户分别批准各自的范围。
- **`@grant http`（后台跨域代发）**：等于把脚本的跨域访问合法化，违背同源边界这一固有边界；还要引入后台消息协议与额外攻击面。
- **`@grant clipboard` / `downloads` / `notifications` / `open-tab` / `storage`**：Userscript 用来做页面 UI 与本地集成的特权，AgentScript 不需要这些场景；临时页执行完即关，也没有跨调用持久状态的需求。
- **`@credentials`**：临时页本来就用浏览器现有 Cookie/登录态，再声明一次没有可强制的额外语义。
- **`@frames`**：`userScripts.execute` 默认只注入顶层帧；AgentScript 的入口是单页能力，不处理 iframe 注入范围。
- **资源配额（`@max-requests` / `@max-bytes`）**：先不做，避免引入一套计数语义与误伤正常脚本的阈值；需要时另行设计。

## 代价

- **运行时守卫只对"按约定写"的脚本可靠**，不是防蓄意恶意代码的沙箱；页面内的旁路（图片/脚本标签、Worker 等）仍可发请求，用户批准时仍要看完整代码与站点范围。
- **同源严格按 scheme + host + port**：`http`→`https`、默认端口与显式端口之外的端口变化都算跨域；以前能跨域调接口的脚本升级后会得到 `PERMISSION_DENIED`，需要拆成对应站点上的独立能力。这正是方向，但会对存量脚本产生可见的失败。
- **`@methods` 声明即白名单**：只写 `@methods POST` 会失去默认的 `GET`/`HEAD`；作者需要把用到的只读方法也列上。批准卡片会写明，避免用户在不知情下批准写方法。
- **表单提交的点击路径**用捕获阶段监听 `preventDefault` 拦下，脚本侧不会收到同步异常（直接调 `submit()`/`requestSubmit()` 会同步抛出并映射 `PERMISSION_DENIED`）；被拦时提交不会发生，脚本可能继续往下跑。
- **旧安装记录没有 `excludes`/`methods` 字段**：升级后执行引擎在包裹时从源码重新解析 `@methods`/`@exclude` 并生效（旧记录未声明 `@methods` 即默认只读；`store` 的审批卡片读取缺失字段时按默认值处理），不要求重装；但升级后旧脚本若原本依赖跨域/WRITE 请求会失败，需要重新编辑批准。
- **新增/替换错误码**：`PERMISSION_DENIED`（运行期）、`PARSE_BAD_METHODS`、`PARSE_ENTRY_EXCLUDED`、`PARSE_BAD_MATCH_PORT`；移除 `PARSE_MATCH_PORT`。中英文 locale、错误文案表与文档需同步。
- 额外的 `@methods` / `@exclude` 元数据与审批 UI 行，批准卡片比原来多两行信息。

## 被否决的方案

- **整页 DNR/webRequest 拦截跨域**：会连页面自己的请求一起拦，用户明确要的是"约束脚本自身"，不是把临时页变成断网页面。
- **`@connect` 白名单 + `@grant http` 后台代发**：把跨域从"不该发生"变成"声明了就能做"，与 AgentScript 用独立能力表达不同域资源的模型冲突，也扩大权限面。
- **只做标签不做强制**：像 `@effect` 一样只是声明；没有运行期检查的错误声明会把责任推给用户逐行读代码，ADR-0004 已否决这类设计。
- **用 `configureWorld({ csp: "connect-src 'self'" })` 做浏览器级强制**：实测/源码显示 `'self'` 指向扩展 origin 而非页面 origin，会拦掉合法同源请求；按页面 origin 静态配置也不可行。
- **支持 `@match` 端口时沿用旧语义（带端口也匹配任意端口）**：会让作者以为收窄了范围而实际没有；写了端口就只匹配该端口，语义才可预期。
- **引入 IP 地址/`file://`/IPv6 字面量**：`file://` 无同源边界可依，IPv6 字面量与当前主机匹配语法冲突且不是主流场景。
