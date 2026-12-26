# 标签页保留与跨调用复用（可复用标签页句柄）评估

- 票：[#9 评估标签页保留与跨调用复用（可复用标签页句柄）的可行性、成本与风险](https://github.com/libook/agentscript/issues/9)
- 日期：2026-12-26
- 方法：仓库代码与 ADR 核对（确定度高）+ 平台文档核对（确定度高）+ 推断项明示（需原型实测）
- 结论：**条件不足，当前不建议放开**。技术上可行，但要改写 ADR-0003 的核心不变量，需要新 ADR；可发布成本 M–L；最大风险是**驻留代码**与批准语义变化，且只能覆盖很窄的场景。建议维持短名单 1 + #6 L1，待触发条件成立再以原型验证后另开新 ADR。

## 0. 结论摘要

1. **技术可行，但是新子系统。** Chrome/Firefox 的 `userScripts.execute({ target: { tabId } })`、`tabs.get`、webNavigation 监听都支持对已有标签页重新注入；但现有引擎从开页、URL 复核、执行、关页到 `orphanTabs` 清理、取消语义，全部以「新开、即关、无状态」为前提（见 §2），保留与复用需要一条完整的标签页会话管理路径，不是加个参数。
2. **成本：原型 S–M，可发布 M–L。** 涉及协议/宿主、扩展引擎与后台、句柄注册表与生命周期、扩展 UI、批准卡片与 `validate`/`describe`、skill/文档、i18n/错误码/测试，以及一份覆盖 ADR-0003 的新 ADR（见 §5）。
3. **最大风险：脚本返回后仍会在文档里继续运行。** 注入脚本处于 `USER_SCRIPT` 隔离世界，与文档同生命周期；`run` 返回不代表定时器、事件监听、MutationObserver 停止，且不存在销毁该世界的 API（除关闭/导航/重载页面）。更关键的是本仓库的 `networkGuard` 在 `finally` 还原（`engine.js:206-209`），所以**残留代码不再受同源与 `@methods` 护栏约束**。「运行一次」的批准语义会变成「驻留代码」（见 §6 R1）。用户提到的强提示只能缓解，不能作为安全承诺。
4. **句柄随机化是必要缓解，解决的是「进错别人的 tab」，不是「同 tab 内的数据与驻留代码」。** 还要叠加不透明高熵句柄、只认自有保留页、每次进入复核 URL/`@match`、文档身份核对、TTL、互斥与版本兼容（见 §4、§6 R2）。
5. **生命周期可以工程化，但每种策略都有代价。** `storage.session` 会在扩展重载/更新/浏览器重启时清空，而标签页仍留在浏览器里；后台标签页可能被冻结/丢弃（标签页被卸载或定时器不运行）；`tabs.onReplaced`、discard 可能改变 tabId；与现有 `orphanTabs` 清理、`terminateAll` 直接冲突（见 §4.5、§6 R3）。
6. **场景收益很窄。** 主要补 T2/T3/T6 的长人工等待（不占 `@timeout`/并发、可跨调用续做）与 T4/T5 中确实依赖 tab 绑定状态（sessionStorage、SPA DOM/内存）的一小部分；跨域读取、弹窗/新窗口、WebAuthn、用户完成信号仍然无解，一条调用仍不能跨整页导航（见 §7）。
7. **触发条件建议**：只有在真实使用证据显示 ① 同 tab 状态导致 T4/T5/SPA 多步频繁失败、或 ② 可见等待 60–180 秒预算经常不够、且 ③ A1/A2/A3 的「先处理后重跑」成本不可接受时，才值得进入新 ADR 决策。且必须先做原型实测（见 §8）。

## 1. 用户提议与缓解方向逐项评估

| 提议/缓解 | 评估 | 残留问题 |
|---|---|---|
| 脚本可声明结束后不关页；调用返回句柄；后续能力带句柄重入 | 机制成立（`tabs.get` + 重新 `userScripts.execute`） | 不是「保留页面」而是「保留一个仍有残留代码的文档」；重入前必须核对归属、URL、文档身份；脚本上下文跨导航仍会失效 |
| 扩展端维护映射表，返回随机句柄，不暴露原始 tabId | **必要且有效**：可防 Agent 任意进入浏览器现有标签页 | 需不透明高熵、绑定执行器/profile/会话、只认自有保留页、TTL；句柄不能进日志；用户手动跨会话转交按约定不在管控范围；**不解决同源敏感页与跨脚本数据流** |
| 已注入页给强提示（切换提示泡 / 页面 banner） | 只能做到部分：浏览器扩展没有「用户切到 tab 时自动弹原生提示」的 API；`action` 可按 tab 设 badge/title，但需图标固定且用户 hover/点开才看到；页面内 banner 可被页面移除、遮挡或 CSS 覆盖 | 按 ADR-0004 不能写成安全承诺；强提示不能阻止残留代码；banner 只能 best-effort；`action.openPopup` 不能由切页事件自动弹（需用户手势） |
| 生命周期：可见页不设清理时限；不可见页默认 TTL 或脚本声明有效期；或扩展列出全部保留页让用户清理 | 方向可行，但三者各有代价（§4.5）：可见页可能长期堆积；不可见后台页会被冻结/丢弃，保留状态可能丢失；纯手动清理依赖用户。扩展重载/更新会清空 `storage.session` 而 tab 仍在 | 与 `orphanTabs` 清理、扩展卸载、`tabs.onReplaced`/discard 的协调成本高；必须在扩展启动时对账 |
| 契约不可组合只在文档/skill 提示、非默认推荐、责任归用户 | 作为产品定位可接受 | 残留代码与跨能力共享同一文档会形成隐式数据流（A 脚本残留监听可看到 B 或用户后续输入）；测试确定性下降；不能只靠文案兜底 |
| 取消/超时/导航只考虑「保留（接受作用持续）」或「关闭（终结）」 | 二选一能简化语义，方向正确 | 若超时/报错/取消时选择保留，脚本可能仍在 `await` 后继续运行并产生副作用；这与 ADR-0020「取消 = 硬终止并关页」冲突，需要明确默认（建议异常/取消默认关闭，仅成功且脚本声明时保留） |

## 2. 现有架构与代码事实（确定度：高）

### 2.1 不变量与 ADR

- ADR-0003：每次调用 `@entry` 新开标签页、注入、执行、关闭；Agent 的世界里没有 tab；执行器对调用无状态；多步由 Agent 串联。
- ADR-0020：取消是硬终止——关闭临时页、清掉监听后以 `INVOCATION_CANCELLED` 结算；宿主会话丢失时 `terminateAll`。
- ADR-0006：批准是事件，不是状态；批准卡片展示元数据、`@match`、`@visible` 提示与完整源码。
- ADR-0021：脚本网络边界（同源 + `@methods` 白名单）明确**不是防蓄意恶意脚本的沙箱**（`packages/extension/src/engine.js:247-249`）。
- #5 决议：明确不做通用「中途人工接管」；#8 决议已评估过一次标签页复用，结论是本次不放开、另开 #9。

### 2.2 扩展引擎（`packages/extension/src/engine.js`）

| 事实 | 位置 |
|---|---|
| `handleInvoke`：查脚本 → 参数/入口校验 → `tabs.create({url, active})` → 等加载 → URL 复核 → 挂导航监听 → `userScripts.execute({target:{tabId}, world:'USER_SCRIPT'})` → 结果/大小 → `finally` 关页 | `:28-137`（开页 `:64`，URL 复核 `:74-81`，注入 `:91-95`，关页 `:124-136`） |
| 单一预算：加载与执行共享 `@timeout`（`deadline` 从 `tabs.create` 前开始） | `:60-61` |
| 执行期导航（顶层帧 `webNavigation.onCommitted`）立即以 `SCRIPT_ERROR`（带新地址）收场 | `:451-470` |
| 取消：置标记、停监听/定时器、打断等待、等 `finally` 关页后按 `INVOCATION_CANCELLED` 结算 | `:497-515` |
| 会话丢失：`terminateAll` 硬终止全部在途调用（不结算） | `:519-523` |
| 孤儿账本：`orphanTabs` 记录每次调用的 tabId；重连时 `cleanupOrphans` 把不在途的页全部关掉 | `:528-563`；`background.js:68` 在重连 `online` 时调用；`background.js:62-65` 会话丢失时 `terminateAll` |
| 注入前装 `navigationGuard` 与 `networkGuard`，包裹脚本在 `finally` **还原网络入口** | `:149-210`（还原 `:206-209`） |
| `USER_SCRIPT` 世界：当前 `execute` 未传 `worldId`，同一文档内脚本共享默认用户脚本世界 | `:91-95` |
| 后台保活：25s alarm 重连；`tabs.onRemoved` 仅清理安装检测状态；现有安装 banner 通过 `scripting.executeScript` 注入页面 DOM | `background.js:81-91`、`:137-154`、`:203-208` |

### 2.3 协议、宿主与批准面

- 宿主/扩展协议：`invoke` 只有 `id`/`capability`/`params`，结果只有 `result` 或 `error`；错误码常量表在 `crates/host/src/protocol.rs:22-40`（当前含 17 个码）；CLI 子命令分发在 `crates/host/src/cli.rs:556-731`；宿主 pending 记录在 `crates/host/src/state.rs`（`pending: OrderedMap`）。
- 宿主/扩展版本兼容要求主/次版本一致（ADR-0019）：新增 invoke/result 字段、错误码、CLI 选项需要同步发版。
- 脚本源码与元数据存在扩展 `storage.local` 的 `scripts` 中（`store.js`）；发给宿主的能力摘要**不含脚本体**（`store.js:93-111` 注释「代码不出执行器」）；批准卡片/选项页才展示源码。
- 扩展权限已含 `tabs`、`storage`、`alarms`、`scripting`、`webNavigation`、`userScripts`（Firefox 为 optional）与 `<all_urls>` 主机权限（`manifest.chrome.json` / `manifest.firefox.json`）。做标签页复用在权限层面无需新增权限，成本在逻辑、UI、协议与安全语义。

## 3. 平台事实（一手出处，确定度：高；推断项另标）

- **`userScripts.execute`**：Chrome 135+；可对指定 `tabId` 注入，脚本求值为 Promise 时浏览器等待其结算并返回结果（[Chrome userScripts 文档](https://developer.chrome.com/docs/extensions/reference/api/userScripts)）。Firefox MV3 同样提供 `execute` 与 `USER_SCRIPT` 世界（[MDN userScripts](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/userScripts)）。AgentScript 现已在两浏览器使用该 API。
- **隔离世界与 `worldId`**：默认 `USER_SCRIPT` 世界由同一扩展的用户脚本共享；Chrome 133+ 可用 `worldId` 让脚本各自隔离（[Chrome 开发者公告：userScripts.execute 与多 world 支持](https://groups.google.com/a/chromium.org/g/chromium-extensions/c/oEo-Jm0EqsY)）；Firefox 文档也列出 `worldId`。AgentScript 当前未使用 `worldId`。
- **隔离世界的生命周期（推断，需实测）**：隔离世界与文档同生命周期；没有「销毁某个用户脚本世界」的 API（`resetWorldConfiguration` 只重置配置，不结束已运行的脚本环境）。因此 `execute` 返回后，脚本注册的事件监听、定时器、MutationObserver 会继续在文档存活期间触发/运行；只有整页导航、重载或关闭标签页才会销毁。标准 JS 语义 + 隔离世界模型支持这一判断，但 Chrome/Firefox 的具体表现（包括扩展重载/卸载后已注入世界的存活）应在原型中实测确认。
- **`storage.session`**：在内存中保存，扩展被停用、重载、更新以及浏览器重启时清空（[Chrome storage 文档](https://developer.chrome.com/docs/extensions/reference/api/storage)）；`storage.local` 持久保存，扩展移除时清除。
- **标签页 ID 与生命周期**：`Tab.id` 仅在浏览器会话内唯一（[Chrome tabs 文档](https://developer.chrome.com/docs/extensions/reference/api/tabs)）；`tabs.onRemoved` 只有 `isWindowClosing`，没有关闭原因（见 #6 调研）；`tabs.onReplaced(addedTabId, removedTabId)` 在预渲染/instant 替换时触发，社区报告丢弃（discard）也可能换 ID；被丢弃的 tab 内容被卸载，激活时重新加载；`frozen`（Chrome 132+）的 tab 不执行任务、事件处理器或定时器，激活后解冻（同上文档；discard 行为参考 [Chromium Extensions 讨论](https://groups.google.com/a/chromium.org/g/chromium-extensions/c/9G6r_ecxIRo)，需实测）。
- **工具栏提示**：`action` 支持按 `tabId` 设置 badge/标题，标签页关闭时重置（[Chrome action 文档](https://developer.chrome.com/docs/extensions/reference/api/action)）；但用户必须能看到扩展图标（固定）或打开扩展菜单，且不存在切 tab 自动弹窗的机制。页面内 banner 属于 DOM，页面脚本可移除/遮挡。
- **Firefox 差异（待验证）**：`userScripts` 是可选权限；MV3 event page 的存活特性与 Chrome service worker 不同（#6 笔记记录 Firefox 在途异步等待可能不保活，bug 2088964）；discard/freeze 与 `tabs.onReplaced` 的实现可能不同。原型须覆盖 Chrome + Firefox。

## 4. 若要做：最小设计骨架与必须回答的设计点

以下是评估用骨架，不是最终方案。

### 4.1 声明与批准

- 静态元数据标签（例如 `@retain`，可选有效期），**不能**靠脚本返回值临时决定保留：批准卡片必须在安装/更新时就能展示「此能力会保留标签页并可能驻留代码」。
- 批准语义要明确写成「批准的是可能驻留的代码」：脚本返回后残留监听/定时器仍会运行，且网络入口的 `networkGuard` 已还原。`validate`、`describe`、`list`、批准卡片、GLOSSARY、用户指南同步增加字段/提示。
- 是否要单独的确认步骤（例如带保留声明的脚本需要额外勾选）是产品问题，至少要让用户知道不同于普通「运行一次」。

### 4.2 句柄与映射

- 句柄用高熵随机值（如 128-bit base64url、带不可猜测前缀），由扩展生成并管理映射；不把浏览器 tabId 暴露给 Agent/宿主。
- 映射项至少包含：句柄、tabId、创建时间、TTL/过期时间、创建它的能力标识、允许重入的能力范围、最后已知 URL、文档身份（可用 `webNavigation.getFrame` / `execute` 返回的 `documentId`，Chrome 135+ 的 `InjectionResult` 带 `documentId`，需核对 Firefox 支持）、窗口/会话标识。
- 只允许解析到扩展自己创建的保留页，拒绝任意其他标签页；句柄失效返回明确错误码（如 `TAB_CLOSED` / `TAB_INVALID`，命名待定）。
- 每次重入前复核当前 URL 在 `@match`/`@exclude` 内；更进一步应核对与 `@entry` 渲染结果或上次文档一致，防止用户把保留页导航到同域敏感页面后被复用；SPA pushState 下 `documentId` 不变但 URL 变了，需要单独策略。

### 4.3 注入与隔离

- 重入跳过 `tabs.create` 与首轮 `waitForLoad`，直接 `tabs.get` → 归属/有效期/URL/文档核对 → 挂导航监听 → `userScripts.execute`；执行期间仍共用该次调用的 `@timeout`。
- 建议每次脚本使用独立 `worldId`（按能力或按调用随机生成）避免不同脚本/多次调用共享全局变量；但同一文档内旧调用留下的世界及其残留代码仍在，直到文档结束。
- 网络护栏：若不改造，残留代码在 `finally` 还原后不受 `@methods` 与同源运行期护栏约束（ADR-0021 本身也只针对已批准脚本的运行时护栏，不是恶意沙箱）。可评估让护栏在保留期常驻，但需承认仍可被绕过（`engine.js:247-249` 的既有立场），不能写成安全保证。

### 4.4 重入与结果

- 调用协议新增可选字段：请求带句柄（如 `tabHandle`），结果带保留页句柄与过期信息；宿主 CLI 增加对应选项/输出；调用记录是否保存句柄与隐私影响要定。
- 并发：同一保留页同时只允许一个调用执行，第二个排队或报「忙」；不同页可并行。
- 结果处置：脚本成功且声明保留 → 保留并返回句柄；失败/超时/取消 → 建议默认关闭（否则脚本可能仍在 `await` 后继续跑）；是否需要「超时也保留」单独开关另行评估。

### 4.5 生命周期策略比较

| 策略 | 优点 | 缺点/风险 |
|---|---|---|
| 可见页不设清理时限 | 用户看得见、可手动关；不打扰等待 | 长期堆积；用户忘了就是常驻页；扩展重载后注册表丢失而 tab 与残留代码还在；扩展卸载后无人清理 |
| 不可见页默认 TTL / 脚本声明有效期 | 自动收敛，后台不留垃圾 | 后台页可能被冻结/丢弃，状态和残留代码可能停摆或丢失；TTL 要 alarm（最小粒度约 30s）与 SW 唤醒；到期与用户正在等待冲突 |
| 扩展列出所有保留页由用户清理 | 透明、可控；便于说明注入了什么脚本 | 完全依赖用户查看；仍需默认 TTL 兜底 |
| 显式关闭能力/CLI + 过期 | Agent 可主动释放 | Agent 可能忘关或丢失句柄；宿主会话结束时是否清理要谨慎（宿主常启停，不应把保留页绑在宿主会话上） |
| 扩展重载/更新/浏览器重启清理 | 避免无主保留页 | `storage.session` 会被清空，需要 `storage.local` 保存 + 启动对账；跨浏览器重启 tabId 无效，不能凭旧 ID 关别人的 tab；卸载扩展时无法执行清理，只能靠页面随浏览器关闭 |

### 4.6 安全提示的可行形态

- **可靠的浏览器级**：按 tab 的 `action` badge/标题（显示「注入/保留」类标记）；选项页「保留的标签页」列表，展示每个 tab 上注入过的脚本、来源、保留时间与关闭按钮。缺点是用户不 hover/不打开就不一定看到，且扩展图标可能未固定。
- **页面内可见但不可强制**：DOM banner（可参考现有安装 banner 的注入方式），可被页面移除/CSS 覆盖/遮挡；按 ADR-0004 只能作为提示，不能作为强制边界。
- **做不到**：用户切到标签页时自动弹出原生提示泡（无 API；popup 需点击或用户手势）；浏览器原生 infobar。

## 5. 实现成本

| 面 | 要做的事 | 量级 |
|---|---|---|
| 元数据/校验/批准 | 新标签解析校验、`validate`/`describe`/`list` 字段、批准卡片与覆盖 diff 警告、更新批准语义文案 | S |
| 协议与宿主 | invoke/result 新字段、错误码（失效/关闭/忙）、CLI 选项与输出、调用记录字段、宿主/扩展版本兼容（ADR-0019）、i18n 与 `error-text` 护栏 | M |
| 扩展引擎 | 重入分支、保留/关闭决策、句柄注册表与持久化、TTL、同 tab 互斥、过期/关闭/导航/刷新/丢弃/冻结处理、`onReplaced` | M–L |
| 生命周期与后台 | 扩展启动对账、重载/更新/卸载、浏览器重启、`orphanTabs` 清理改造、alarm 清理、action badge、选项页保留页列表 | M |
| 文档与 skill | 新流程、句柄保管与失效处置、批准语义与安全提示文案、用户指南/GLOSSARY/商店说明 | S–M |
| 测试 | engine mock 单测、background、宿主集成、CLI、`error-text`/locales 护栏、端到端 | M |
| 决策 | 新 ADR 覆盖/修订 ADR-0003，说明与 ADR-0006/0019/0020/0021 及 #5 的关系 | — |

总体：**原型 S–M（几天量级）；可发布契约 M–L（数周级）**，且是安全审查密集型；权限无需新增，但批准 UI 与协议改动会牵动版本兼容。

## 6. 风险清单

| # | 风险 | 说明 | 缓解/结论 |
|---|---|---|---|
| R1 | **驻留代码与批准语义变化** | 脚本返回后事件监听/定时器/观察器仍可能在文档存活期触发；`networkGuard` 在 `finally` 还原（`engine.js:206-209`），残留代码不受 `@methods`/同源护栏约束；无法可靠清理（除关页/导航/重载） | 无强制缓解；只能改为「批准驻留代码」语义 + 静态声明 + 强提示 + 用户自担；这是最大障碍，也是「不建议现在放开」的主因 |
| R2 | **句柄越权与跨脚本数据流** | 裸 tabId 会撞/可猜；随机映射可挡任意 tab，但同 `@match` 的另一个脚本仍可进入同一保留页读取 A 留下的 DOM/用户输入；SPA 路由变化不换文档 | 不透明句柄 + 只认自有保留页 + 每次复核 URL/`@match`/文档身份 + 限制可重入能力 + TTL/互斥；仍无法完全防同源数据流与残留监听 |
| R3 | **生命周期与孤儿页** | `storage.session` 在扩展重载/更新/浏览器重启清空；tab 仍存在；`orphanTabs` 重连即关非在途页会误杀；discard/freeze 丢失状态或停摆；`onReplaced` 可能换 tabId；卸载无法清理 | 需 storage.local + 会话标识对账、区分在途与保留账本、启动清理、处理 discard/freeze/onReplaced；成本高且边界多 |
| R4 | **契约不可组合与测试复杂性** | 调用从纯函数变为依赖历史 DOM 的共享可变状态；并行失效需互斥；失败归因更难；`assertCompatible` 只能测结构；句柄丢失成孤儿页 | 文档标注非默认、责任归用户；但测试/调试负担与数据残留仍在 |
| R5 | **取消/超时/导航语义** | 取消若保留页，脚本可能继续运行；超时后脚本 Promise 仍在页面里继续；与 ADR-0020 硬终止、#6 `PAGE_CLOSED` 的关系要重写 | 建议默认仅成功保留、异常/取消/超时关闭；若允许超时保留，需明确「接受作用持续」且提示副作用 |
| R6 | **安全提示的局限** | 无切页自动弹窗 API；页面 banner 可被页面移除；badge 需用户注意；用户可能把「提示」理解为「只读/安全」 | 按 ADR-0004 不写强制承诺；用浏览器级 badge/选项页列表 + best-effort banner；批准时明示 |
| R7 | **兼容与成本** | 协议字段/错误码/CLI/版本兼容；旧宿主/旧 Agent 不懂句柄与保留声明；`error-text.test.js`、locales 等护栏需同步 | ADR-0019 版本升级与握手能力标记；若脚本声明保留而宿主不支持需定义降级（建议拒绝或按旧语义关页并提示） |
| R8 | **滥用面** | 商店/外部脚本经用户批准后，保留能力让恶意或缺陷脚本的驻留行为危害放大；批准是唯一闸门 | 静态声明进批准卡片、额外确认、可审计列表；不解决根本信任问题 |

## 7. 场景覆盖

| 场景 | 短名单 1 现状 | 加标签页保留/复用后 | 说明 |
|---|---|---|---|
| T1 认证阶段 MFA | A2 先处理后重跑已覆盖 | 收益很小 | 若要在同一 tab 登录后回来，还要「被重定向到 `@match` 外也保页」的额外规则 |
| T2 每次操作 OTP | A1 可见等待（需人在场、同页、预算内） | **有收益**：触发后可结束保留，用户完成后第二个能力在同一 tab 确认；不受 `@timeout` 限制、不占并发 | 需要拆两个能力；残留代码风险；A1 已覆盖基本盘 |
| T3 页内验证码/滑块 | A1 有条件覆盖 | 同上 | 同上 |
| T4 整页挑战 | 只能退 T7/A2 | **部分**：仅当挑战流程回到 `@match` 且通过态确实存在 tab 内（sessionStorage/内存）时有额外收益；跨出 `@match` 期间要额外「保页不注入」规则 | 脚本上下文已随导航销毁，仍需新调用；完成信号仍需 Agent 询问或脚本观察；大多数 cookie 流程 A2 已够 |
| T5 跨域/SSO/风控 | 只能退 T7 | **多半无解**：同 tab 跳转且最终回 `@match` 且依赖 tab 状态时可；弹新窗口、跨域 iframe、passkey 等不在同 tab | 跨域读取仍不可能；不能自动判断用户完成 |
| T6 推送确认 | A1 已覆盖 | 长等待友好 | 仍需用户操作 |
| T7 完成后重跑 | A2 已覆盖 | 无新增 | — |
| 同 tab 状态多步（SPA DOM/sessionStorage/未保存表单） | A3 拆能力但状态会丢 | **主要价值场景** | 也带来跨脚本数据流与残留监听风险 |

**总结论**：它只解决「长人工等待 + 同 tab 状态」这一窄口，且以批准语义与安全叙事变化为代价；不能解决当前全部场景。短名单 1 + #6 L1 已覆盖主路径。

## 8. 结论、触发条件与前置验证

### 8.1 结论

- **判断：条件不足，当前不建议做。** 不修改 ADR-0003；维持 #8 决议（短名单 1 + L1 + 文档化预算）。
- 它不是「适当放开」而是新的标签页会话子系统，需要新 ADR 显式覆盖/修订 ADR-0003，并说明与前文 ADR 的关系。
- 建议在 map 的 Not yet specified 保留为「非默认、需新 ADR 的未来选项」，不再排入 1–2 版本主线。

### 8.2 重新评估的触发条件（满足其一且证据充分）

1. 真实使用中，T4/T5 或 SPA 多步因**状态绑定在 tab**（sessionStorage/DOM/内存）而失败的比例高，且 A2/A3 重跑不可行；
2. 可见等待脚本 60–180 秒预算经常不足（用户实际需要更久的同一页交互），且改为保留页的收益明显；
3. 用户/Agent 对「先处理后重跑」的重复操作成本成为主要抱怨，且愿意接受带驻留代码语义的批准；
4. 需要跨能力共享同一文档状态的产品场景出现，且能被限制在明确范围（例如仅特定站点、仅特定脚本组）。

### 8.3 若立项，原型必须先实测/验证（P0）

1. **残留代码**：`userScripts.execute` 返回后，监听/定时器/MutationObserver 是否在 Chrome 与 Firefox 继续运行；扩展重载/卸载后已注入世界是否存活；`networkGuard` 还原后的 `fetch`/XHR/表单行为；有无可用的清理手段（预期无，只能重载/关页）。
2. **world 隔离**：`worldId` 在 Chrome/Firefox 的支持版本与行为；不同脚本/调用共享世界的实际影响。
3. **句柄与身份**：`webNavigation.getFrame` / `InjectionResult.documentId` 的可用性；SPA pushState、刷新、整页导航后的文档身份核对。
4. **生命周期**：discard、freeze、`tabs.onReplaced`、`tabs.onRemoved`、浏览器重启、`storage.session`/`local` 行为；扩展重载后的对账与清理；`tabs` 权限下 `action` badge 的可见性。
5. **用户侧**：强提示能做到什么程度、用户是否理解「驻留代码」；批准卡片文案与额外确认的接受度。

### 8.4 若立项，护栏至少包括

- 静态元数据声明保留与有效期，批准卡片/`describe`/`list` 明示；批准语义改为「可能驻留」；必要时单独确认。
- 不透明高熵句柄，只认自有保留标签页；每次重入复核 URL/`@match`（建议叠加文档身份与绑定能力范围）；单 tab 互斥；TTL/显式关闭；句柄不进日志。
- 默认仅成功保留，失败/超时/取消关闭；取消语义写入新 ADR（与 ADR-0020、#6 `PAGE_CLOSED` 统一）。
- 浏览器级 per-tab badge/标题 + 选项页保留页列表；页面 banner 仅作 best-effort 提示，不写成安全承诺。
- 扩展重载/更新/浏览器重启的对账与清理；与 `orphanTabs` 账本分离；处理 discard/freeze/`onReplaced`。
- 协议字段、错误码、CLI、版本握手与兼容降级；skill/用户文档明确「非默认推荐、责任归用户」。

## 9. 未核实项与确定度

- **高**：仓库代码事实（引擎、后台、账本、协议、权限）；Chrome/Firefox 官方文档中的 `userScripts.execute`、`worldId`、`storage.session` 清空条件、tab ID 会话内唯一、discard/frozen、`action` 按 tab badge/title。
- **中/推断（需实测）**：隔离世界在 `execute` 返回后监听/定时器继续存活且无销毁 API；扩展重载/卸载后已注入世界仍存活；discard 时 tabId 变化（社区报告，官方文档只明确 `onReplaced` 用于预渲染/instant）；`action.openPopup` 的受限条件；Firefox 的 discard/freeze/event page 细节。
- **未做实际浏览器原型**：本轮仅做了代码与文档级调研；上述「需实测」项留给新票的原型阶段。

## 10. 一手出处与仓库锚点

- 平台文档：
  - [Chrome userScripts API](https://developer.chrome.com/docs/extensions/reference/api/userScripts)
  - [Chromium Extensions：userScripts.execute 与多 world 支持](https://groups.google.com/a/chromium.org/g/chromium-extensions/c/oEo-Jm0EqsY)
  - [MDN userScripts（Firefox MV3）](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/userScripts)
  - [Chrome storage API](https://developer.chrome.com/docs/extensions/reference/api/storage)
  - [Chrome tabs API](https://developer.chrome.com/docs/extensions/reference/api/tabs)
  - [Chrome action API](https://developer.chrome.com/docs/extensions/reference/api/action)
  - [Chromium Extensions：auto-discarded tabs 与 onReplaced](https://groups.google.com/a/chromium.org/g/chromium-extensions/c/9G6r_ecxIRo)
- 仓库：
  - `packages/extension/src/engine.js`（`:28-137`、`:149-210`、`:247-249`、`:451-470`、`:497-563`）
  - `packages/extension/src/background.js`（`:62-68`、`:81-91`、`:137-154`、`:203-208`）
  - `packages/extension/src/manifest.chrome.json` / `manifest.firefox.json`
  - `packages/extension/src/store.js`（`:93-111`）
  - `crates/host/src/protocol.rs`（`:22-40`）、`crates/host/src/cli.rs`（`:556-731`）、`crates/host/src/state.rs`
  - `docs/adr/0003-ephemeral-page-execution.md`、`docs/adr/0020-cancel-invocation-and-host-session-grace.md`、`docs/adr/0006-approval-is-an-event-not-a-state.md`、`docs/adr/0021-script-network-boundary-and-method-whitelist.md`、`docs/adr/0019-version-compatibility-by-major-minor.md`
  - `.workbuddy/wayfinder/resolution-8.md`、`.workbuddy/wayfinder/comment-6.md`、`.workbuddy/wayfinder/comment-7.md`
