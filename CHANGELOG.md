# Changelog

## 1.1.0 — 2027-01-02

### 新增

- **脚本更新地址与手动检查更新（ADR-0033，skill 1.16.0）**：脚本可在元数据里用 `@updateURL` 声明更新地址，用户在选项页手动检查，发现变化后仍走同一张批准卡片重新批准；没有自动更新、后台轮询或宿主侧新协议。
  - **元数据 `@updateURL`（仅 https）**：解析器 JS（`packages/core/src/index.js`、`authoring.js`）与宿主 Rust（`crates/host/src/script.rs`、`warnings.rs`）同步支持单标签 `@updateURL`，只接受 `https` 绝对地址（拒绝 `http`、内嵌凭据、占位符、非法端口），合法值记入解析结果 `updateUrl`；非法值只产生带行号的启发式警告 `WARN_BAD_UPDATE_URL`（不阻断解析与运行，只是没有可用更新地址、不出现检查入口）；重复标签仍是 `PARSE_DUPLICATE_TAG`。`WARN_BAD_UPDATE_URL` 同步进 `error-text.js` 与中英 locale，共享警告夹具补三条；`updateUrl` 属审批者字段，不进能力摘要、`list`/`describe`、调用协议与配置包格式。
  - **抓取与比较（扩展侧）**：新增 `packages/extension/src/update-check.js`——`fetchUpdateSource` 只在用户点击时直接抓取 `@updateURL`（15 秒超时、1 MiB 上限不截断、`credentials:'omit'`、`cache:'no-store'`、`referrerPolicy:'no-referrer'`、`redirect:'follow'`），`compareUpdate` 先按安装同一套静态检查解析（失败为 `invalid-source` 带稳定错误码与行号），再按源码逐字节比较：相同「已是最新」、不同「发现更新」、标识变化「标识已变更」；`@version` 只展示（版本未变/降低如实标出）。结果与抓回源码只存选项页内存，不写 `storage.local`/`storage.session`；每次检查只用当前已批准版本的地址。
  - **选项页交互**：带可用更新地址的脚本行新增「检查更新」按钮与行内状态（检查中 / 已是最新 / 发现更新与版本对比 / 标识已变更或目标冲突 / 失败原因），可点「查看并更新」；工具栏新增「全部检查」（仅在有可用更新地址时显示，并发 2，进行中禁用，不批量批准）。批准卡片对所有同标识覆盖场景（粘贴、单文件、CLI、更新入口）标题与主按钮改称「批准更新」，元数据表新增「更新地址」行，`@updateURL` 进入差异表 important 字段；经更新入口同标识更新时提示「替换本地改动，当前版本保留在旧版本」。改名更新以旧脚本为差异基准并显示标识变化横幅与「同时删除旧脚本」复选框（默认不勾＝保留旧脚本，按钮文案随勾选变化）；目标标识本机已存在时拒绝批准。`store.install(prepared, { removeId })` 支持一次写入内删旧建新（清旧版本快照、继承旧脚本启停状态），保留旧脚本时新标识按新装默认启用；停用脚本同样可检查更新并保持停用。
  - **CSP 与合规**：两份 manifest 的 `extension_pages.connect-src` 追加 `https:`（不放行任意 `http:`），`host_permissions` 不变；`PRIVACY*.md`、`SECURITY*.md`、`README*.md`、`docs/agents/store-listings.md`、`docs/user-guide.md`、`GLOSSARY.md`（仅 https、审批者字段）同步手动检查的联网范围、凭据与数据流说明。
  - **skill 与文档**：`skills/agentscript/references/script.md` 补 `@updateURL` 元数据行与规则（仅 https、指向完整脚本、仍经批准、不自动更新）；`migrate-userscript.md` 将 `@updateURL` 从删除改为「仅 https 完整脚本地址保留」并拆分 `@downloadURL` 删除；`SKILL.md` 版本升至 1.16.0（`docs/agents/releasing.md` 同步）；新增 ADR-0033；`docs/user-guide.md` 新增「检查更新（手动）」章节并补 `WARN_BAD_UPDATE_URL`、批准卡片更新措辞与 `PAGE_INCOMPATIBLE` 处置补充。
  - **测试**：core 新增 `update-url.test.js`；扩展新增 `update-check.test.js`、store 改名删除/继承启用状态用例、diff `@updateURL`/`@name` important 断言、manifest CSP 断言、选项页更新交互护栏；全量 `npm test`、`cargo test --workspace` 与扩展构建通过。

## 1.0.1 — 2027-01-01

### 修复

- **连续推送多个脚本时只批准成功一个**：后台改为按 `offerId` 保存多份 CLI 待审草稿（`pendingCliOffers` Map），打开批准页时在 hash 中带上对应 `offerId`（`#cli-install=<offerId>`），每张卡片只读取、批准和清除自己那一份，不再被后来的推送覆盖或全部指向最新一份；关闭批准标签页会清理对应草稿。脚本库写入（批准安装、删除、启停）通过 Web Locks 跨选项页标签串行化，快速连续点击多张卡片的批准也不会因读-改-写竞态互相覆盖。同步更新 `docs/user-guide.md` 与护栏/并发测试。

## 1.0.0 — 2026-12-29

### 修复

- **开发会话采集与交付修复（2026-12-28 反馈 B1–B8）**：按内部门户脚本编写反馈逐项修复 Firefox 观测失效、缺口误报、页面快照时机、选读回显过大、权限错误无指引、PowerShell 5.1 参数丢失等问题。
  - **Firefox L2 失效与状态误报（B1）**：`devL2Bridge` 校验消息来源时除隔离世界 `globalThis` 外同时接受页面 `window`（Firefox Xray 下 `event.source` 是页面 window），L2 消息不再被全部丢弃；`_ensureL2` 检查 `scripting.executeScript` 的返回项（含 Firefox 的 `InjectionResult.error`），桥或主世界注入失败显式记为 `l2-failed` 并带原因，不再误报 `active`；`installPageL2` 的 token 只保存在闭包，同一文档再次开启会话时经 `setToken` 复用外层包装并切换令牌。
  - **缺口误报（B2）**：`_gapsNow()` 改为按实际状态记缺口（网络未授权/未注册、`extraHeaders` 降级、L2 关闭/失败、存储写满、iframe/Worker/导航文档等），L2 正常工作时不再无条件标 `request.response-body`；`coverage` 增加 `request.responseBodyText`。
  - **页面快照时机（B3）**：页面条目带 `capturedAt` 与所属 `tab`；冻结前 `refreshFinal()` 实时补抓每个绑定标签的顶层文档，`phase` 区分 `initial`（会话开始）与 `final`（冻结补抓/加载完成），SPA 骨架页不再冒充最终页面。
  - **交付视图裁剪（B4）**：`buildCaptureView` 按 `section`/`ids` 选读时把信封目录裁剪为命中条目（指定 section 清空其它类别、ids 只留命中、过滤/limit 同步作用于目录与详情），不再回显完整 `catalog`；`envelope`/`net-summary` 的请求清单增加 `tab`/`frame`，`meta` 增加 `origins`/`tabs`。
  - **帧字段错位**：宿主 `handle_start_capture_query` 发出 `requestType`，扩展 `handleCaptureQuery` 改读 `req.requestType ?? req.type` 并忽略消息类型 `query_capture`，`capture show --type` 生效。
  - **可操作错误（B5/B6）**：新增错误码 `HOST_PERMISSION_MISSING`（`protocol.rs ERROR_CODES`、`error-text.js`、中英 locale、skill 错误码表同步）：Firefox `Missing host permission for the tab` 先查 `permissions.contains` 区分真实缺权限（消息给出目标 origin 与 Firefox `about:addons` → 扩展 → 权限 / Chrome 扩展详情页的恢复路径）与执行瞬间页面导航（映射 `PAGE_NAVIGATED`）；Firefox Xray 下 `URLSearchParams.entries()` 等 `is not iterable` 归为 `SCRIPT_ERROR` 并附改用 `forEach`/手工累积的提示。
  - **PowerShell 5.1 参数转发（B7）**：`skills/agentscript/scripts/agentscript.ps1` 在旧式原生参数模式（PowerShell < 7.3 或 `PSNativeCommandArgumentPassing = Legacy`）改用 .NET `Process` 并按 Windows 命令行规则转义每个参数（`ConvertTo-Win32Argument`），`--params '{"a":1}'` 的内嵌引号不再丢失；stdout 以 UTF-8 读回并保留 PowerShell 管道捕获；已用 `pwsh` 在 Legacy/Standard 两种模式下验证含引号、反斜杠、空格与中文的参数原样到达子进程。
  - **审批标签自动关闭**：后台记录为审批打开的选项页标签（`offer_install` 与 `install_from_url`），选项页批准或拒绝后发送 `approval_done`，后台仅关闭该集合内的标签；用户自己打开的选项页不受影响。
  - **配额写满停止记录**：`storage.session` 写入失败/配额满时 `DevCapture` 停止记录（`recording=false`、`stopReason='storage-limit'`）并保留内存中已有观测，弹窗与选项页显示「空间已满，已停止记录」；不再静默丢弃或自动冻结，由用户手动点「完成并交给 Agent」。
- **开发会话弹窗未引导授权网络观测**：工具栏弹窗在未授权时只显示「网络观测未授权（仅 DOM 观测）」却不说明如何授予；现在弹窗、页顶横幅与选项页「开发会话」面板都会给出可操作引导。
  - **弹窗**：未授权时新增提示与「授权网络观测」按钮（仅在点击手势内调用 `permissions.request({ permissions: ['webRequest'] })`），说明权限用途、浏览器不再弹窗时到扩展管理页重新启用的路径（Firefox 在「权限」页打开开关、Chrome 可先「重置权限」），以及拒绝后仍可仅 DOM 观测；进行中的仅 DOM 会话提示停止后再授权。授权后记录待重载标记（`storage.session` 的 `devNetPendingReload`，扩展重载/浏览器重启自动清空），弹窗显示「网络观测已授权（需重新加载扩展生效）」与「重新加载扩展」按钮（`runtime.reload()`），生效前开始的会话会明确标注「已授权但未生效」，避免误以为正在采集网络请求。
  - **状态与选项页**：`DevSessionManager.status()` 新增 `netPendingReload`（待重载标记，或后台启动时网络监听未注册）；选项页「开发会话」面板新增 `#devNetGuide`、`#devGrantNet`（授权）与 `#devReloadExt`（重载）并复用同一组引导/状态文案；`devNote` 保留授权结果且关键采集告警（配额写满/L2 失败）优先于授权提示。页顶横幅未授权文案补上「请在扩展弹窗授权」。
  - **测试与文档**：`popup.test.js`/`options-dom.test.js` 补充授权引导、按钮点击链路、只申请 `webRequest` 与待重载状态护栏，`dev-session.test.js` 新增 `netPendingReload` 用例；扩展全量 351 项通过；`docs/user-guide.md` 同步授权/重载操作说明。

### 新增

- **开发会话支持空标签页开始、`capture list` 执行器详情与弹窗统计（ADR-0032，skill 1.15.0）**：按脚本编写反馈（2026-12-29）落地。
  - **空标签页开始（ADR-0032）**：开发会话不再要求当前是 `http(s)` 标签页——可在空标签页 / `chrome://` 等非 `http(s)` 标签页直接点「开始」（弹窗开始按钮不再按 `isWebUrl` 禁用），标签以 `origin:null` 绑定并等待导航；进入目标网页后经 `tabs.onUpdated`/`onCompleted` 自动补齐 origin、注入页顶横幅与 L2、补抓页面快照。仍拒绝在命中排除列表的 `http(s)` 页面开始；会话内到达被排除页面也不采集。
  - **`capture list` 执行器详情与空态提示**：`list` 结果的 `active`、`snapshots[]` 与 `--full` 条目都带 `executor`（`chrome`/`firefox`），新增顶层 `executors[]`（每执行器 `name/active/count/storageFailed/error`，离线/查询失败也给出错误条目）与 `storageFailed` 聚合；空态（无活跃会话且无快照）带 `hint`，说明来源执行器、部分失败情况与「Agent/CLI 不能开启、冻结或延长会话，请让用户在弹窗操作」。
  - **活跃会话统计**：`capture list` 的 `active` 新增 `requests`/`businessRequests`（仅 XHR/Fetch）/`pages`/`recording`/`l2Status`；弹窗与选项页「开发会话」面板新增统计行「已采 N 条请求（XHR/Fetch M）· K 个页面快照」。
  - **skill 与文档（1.15.0）**：`SKILL.md` 原则 13 与入口表更新双路径开始说明；`references/script.md` 采集章节重写为「覆盖清单 → 两条开始路径 → 授权 → 按清单走完 → 冻结 → 核对覆盖」并补 `executors`/`executor`/`hint` 与「两个 `truncated`」澄清；`references/call.md` 快照队列字段同步；`references/migrate-userscript.md` 补迁移前采集引导；`docs/user-guide.md`、`README*.md`、`GLOSSARY.md` 同步。
  - **测试**：扩展 `dev-session.test.js`（空标签页开始/导航后采集）、`dev-capture.test.js`（空标签页守卫、业务请求计数）、`popup.test.js`（统计行与空标签页开始护栏）；宿主 `daemon.rs` 测试新增 `capture_list_merges_with_executor_details_and_empty_hint`（多执行器合并排序、部分失败、空态 hint、`--full`），`cli.rs` 断言扩展。
- **skill 脚本开发流程接入浏览器扩展「开发会话」引导（skill 1.14.0）**：让写脚本时能顺畅地用开发会话做数据采集，再由 Agent 读取分析。
  - **`references/script.md`**：新增「用开发会话采集页面与网络数据」章节——何时用（登录态页面、SPA 空骨架、需确认真实异步接口/请求方法/响应结构、多步操作观测，以及 `run --debug` 只覆盖脚本自身请求的边界）、如何引导用户（工具栏弹窗展开「开发会话」→ 选时长「开始开发会话」→ 按需授权 `webRequest` 并重载扩展生效、按需关闭 L2、多标签「接入当前标签页」、用「观测排除列表」保护敏感页面、写操作先确认、完成后在弹窗/选项页点「完成并交给 Agent」冻结或保持会话让 Agent `capture wait`）、Agent 如何用 `capture list`/`capture`/`capture show`（`--snapshot`/`--section`/`--id`/`--type`/`--same-origin`/`--filter`/`--limit`）/`capture wait`/`capture clear` 与 `--out` 按需选读并把观测结果映射到选择器、`@methods`、`@schema` 与解析逻辑，以及只读边界、不可信数据规则和 `DEV_SESSION_REQUIRED`/`DEV_SESSION_ENDED`/`WAIT_TIMEOUT` 处置。流程第 3 步与 `run --debug` 小节同步交叉引用（登录后页面/真实接口优先引导开发会话；页面自身请求与安装前调研用开发会话）。
  - **`references/migrate-userscript.md`**：迁移步骤前补充先引导用户用开发会话采集原脚本实际依赖的页面与接口，再迁移。
  - **`SKILL.md`**：入口表新增「写脚本前需要真实页面结构、接口或响应样本」一行并更新「编写脚本」入口，总体原则第 4 条补充脚本开发中引导用户开启/冻结开发会话、Agent 用 `capture` 读取的说明；`metadata.version` 升至 1.14.0（`docs/agents/releasing.md` 同步当前版本）。
- **工具栏弹窗重新设计为通用状态与入口（ADR-0031）**：点击扩展图标不再默认展开完整开发会话面板，改为面向日常使用的状态概览与入口。
  - **默认内容**：标题与版本号 → 宿主连接状态（在线时附执行器与在途调用数，与选项页状态区同义）→ 当前页面只读脚本概览（按 `@match`/`@excludes` 匹配当前标签页，列出已启用脚本名最多 5 个，超出显示「还有 N 个」，另注明匹配但已禁用的数量；非 `http(s)` 页面显示不适用）→ 主按钮「打开选项页」；不复刻安装、配对、重新连接按钮与日志摘要。
  - **打开时自动重连**：弹窗首次读取到状态为 `idle` / `offline_wait` / `host_stopped` 时立即触发一次与选项页相同的 `reconnect` 动作（不等待结果，随轮询更新）；`connecting`、`needs_pairing`、`rejected`、`incompatible`、`background_unavailable` 不触发，且每次打开只尝试一次。
  - **开发会话折叠区**：保留现有全部控制（以当前标签页开始、时长、L2、已绑定标签列表、接入/移除标签、授权与重载、停止、完成并交给 Agent、清除全部冻结快照），位于弹窗底部；空闲时默认折叠且手动展开不跨打开记忆，会话进行中或冻结快照队列非空时保持展开且不可折叠（`aria-disabled` + 隐藏箭头），本次手动展开后回到空闲仍保持展开到关闭。选项页「开发会话」标签保持不变，仍不提供开启入口。
  - **实现与测试**：新增纯逻辑模块 `packages/extension/src/popup-model.js`（`matchPageScripts`/`shouldAutoReconnect`/`devSectionView`/`POPUP_MATCH_LIMIT`）与 `test/popup-model.test.js`；弹窗只读 `storage.local` 的 `scripts`（不引入 ScriptStore/acorn，弹窗包保持约 13 KB）；`popup.test.js` 补充状态/脚本概览/自动重连/折叠规则护栏；扩展 369 项测试通过。`GLOSSARY.md`（工具栏弹窗）、`docs/adr/0031-toolbar-popup-status-entry.md`、`docs/user-guide.md`、`README*.md`、`docs/agents/store-listings.md` 同步。
- **开发会话多标签、文本响应与冻结快照队列（ADR-0030）**：落实反馈中经确认的新特性，扩展、宿主、CLI、skill 与文档同步。
  - **多标签观测（不限同源）**：会话可绑定多个标签页（从当前标签页开始；已绑定标签打开的新 `http(s)` 标签自动纳入，弹窗/横幅可手动「接入此标签页」/「移除此标签」），每个绑定标签有独立页顶横幅（显示 origin 与移除/停止）；标签页关闭或离开不结束会话，全部关闭后保持到手动停止或到期；`meta.origins`/`meta.tabs` 记录观测面。
  - **排除列表**：选项页「开发会话」面板新增排除列表（`storage.local.devExclude`，默认空，每行一个域名/URL 模式），命中的地址不记录请求、响应与页面快照；新增 `exclude.js` 匹配函数（host/子域、`*.`、`*` 通配、完整 URL，大小写不敏感）并经 `storage.onChanged` 同步到采集层。
  - **文本响应内容**：L2 页面世界包装对可读文本类响应（JSON/XML/HTML/文本/表单等，顶层文档 `fetch`/XHR）记录脱敏后的完整文本且不设人为大小上限；JS/CSS/字体/媒体/PDF 等仍只记头与元数据；iframe/Worker/SW 与导航文档只记元数据并标缺口。
  - **冻结快照队列**：`FrozenSnapshotStore` 升级为 v2 队列（`storage.session` 键 `devFrozen`，兼容迁移旧单槽记录），没有 TTL、不设应用层上限、跨会话保留、只提供全部清除（弹窗/选项页与 `capture clear`）；快照 id 为 `cap-<uuid>`；写入失败保留内存副本并在状态中标 `storageFailed` 向用户报错；弹窗与选项页面板显示队列条目与数量，停止会话不再清空队列。
  - **`capture` 队列与裁剪**：`agentscript capture list [--full]` 列活跃会话与队列（`active/snapshots/count/storageFailed`，`--full` 附每条信封）；`capture show` 新增 `--snapshot <id>`、`--type <资源类型>`、`--same-origin`、`--filter <关键词>`、`--limit <正整数>`；`capture wait` 新增 `--after <snapshotId>`；`capture clear` 清空队列但不停止活跃会话；本地与宿主双侧校验参数组合（错位/缺值/非法值返回 `INVALID_PARAMS`，`wait --timeout` 1–90 秒）。
  - **宿主多执行器与 `status` 能力探测**：`daemon.rs` 的 capture 查询支持上述参数与多执行器并行合并（`list` 按 `createdAt` 排序合并、`show`/`wait` 取命中者、`clear` 任一清空即成功、错误优先级 `DEV_SESSION_ENDED > WAIT_TIMEOUT > DEV_SESSION_REQUIRED`）；`/ipc/status` 顶层新增 `hostVersion` 与 `features`（9 项能力位：`dev-session-multi-tab`、`capture-snapshot-queue`、`capture-list`、`capture-filters`、`capture-wait-after`、`run-params-file`、`run-params-stdin`、`output-out`、`output-pretty`），`--version` 契约不变。
  - **CLI 通用输出与参数文件**：全局新增 `--pretty`（缩进输出）与 `--out <path>`（成功时把完整结果写入文件，stdout 只回 `{"ok":true,"result":{"out":"<路径>","bytes":<字节数>}}`，失败不写文件；写文件失败退出 2 `SYSTEM`）；`run` 新增 `--params-file <path>` 与 `--params -`（stdin）并与 `--params` 互斥，支持 UTF-8 BOM；`skills/agentscript` 升至 1.13.0，`SKILL.md`/`call.md`/`script.md` 补充能力探测（旧宿主缺少 `features` 时的降级写法与 `agentscript upgrade --check` 引导）、Firefox Xray 替代写法、PS 5.1 参数传递示例。
  - **测试与文档**：扩展新增/更新 `dev-capture.test.js`（L2 桥与主世界包装、多标签与排除列表、文本响应脱敏、L2 状态聚合与失败降级）、`dev-delivery.test.js`、`dev-session.test.js`、`engine.test.js`（`HOST_PERMISSION_MISSING`、权限在但瞬时导航 `PAGE_NAVIGATED`、Xray 迭代器 `SCRIPT_ERROR`）、`popup.test.js`、`options-dom.test.js`、`locales.test.js`，扩展 361 项通过；宿主 `cli.rs`、`daemon.rs` 新增 capture 过滤/队列/合并/`--out`/`--params-file` 等用例，workspace 全绿；全量 `npm test` 与扩展构建通过。`docs/user-guide.md`、`README*.md`、`SECURITY*.md`、`PRIVACY*.md`、`docs/agents/releasing.md`、`docs/agents/store-listings.md`、`CHANGELOG.md` 同步。
- **扩展商店提交自动化（Chrome Web Store / Firefox Add-ons，ADR-0029）**：`release.yml` 在 `publish` 之后新增 `publish-stores` job（`environment: store-publish`），审批后复用 Release 的扩展 zip/xpi 自动向两商店提交新版本。
  - **工作流与审批**：`publish-stores`（`needs: [meta, publish]`、`ubuntu-22.04`、`permissions: contents: read` + `id-token: write`、`concurrency` 同组不取消）先 `gh release download "$TAG"` 取 `agentscript-extension-chrome-X.Y.Z.zip`、`agentscript-extension-firefox-X.Y.Z.xpi` 与 `SHA256SUMS`；`environment: store-publish` 的 Required reviewers 为维护者本人（不启用 Prevent self-review，分支/tag 规则保持默认），凭据只放 Environment：variables `CHROME_PUBLISHER_ID`、`GCP_WORKLOAD_IDENTITY_PROVIDER`、`GCP_SERVICE_ACCOUNT` 与 secrets `AMO_API_KEY`、`AMO_API_SECRET`（可选备选 `CHROME_SERVICE_ACCOUNT_JSON`）；两个 `GCP_*` 变量都设置时由 `google-github-actions/auth@v3` 经 Workload Identity Federation 换取 Chrome 短期 access token（`token_format: access_token`、scope 仅 `chromewebstore`、`create_credentials_file: false`），provider 信任条件限定 `repository_id=='1500119406' && environment=='store-publish'`。公开常量 `CHROME_ITEM_ID`、`AMO_ADDON_ID` 为脚本默认值。环境审批按 job 逐次生效，所以两家商店合并为一个 job 一次批准。
  - **提交脚本**：新增 `scripts/store-submit.mjs`（零新依赖，Node 内置 `fetch`/`crypto`/`FormData`；参数 `--version --tag --dir --store chrome|firefox|both --dry-run`）。上传前按 `SHA256SUMS` 核对两个资产；两家都先只读预查（Chrome `fetchStatus` 的 published/submitted `crxVersion`；AMO 版本列表含分页），已有目标版本则 `skipped`。Chrome 用 CWS API v2，认证优先用 `CHROME_ACCESS_TOKEN`（WIF 换取的短期 token），未提供时回退到服务账号 RS256 JWT（`CHROME_SERVICE_ACCOUNT_JSON`）向 Google OAuth 换 token（`upload`，`IN_PROGRESS`/`UPLOAD_IN_PROGRESS` 时轮询 `fetchStatus.lastAsyncUploadState`，再 `publish`：`DEFAULT_PUBLISH`、`skipReview:false`、`blockOnWarnings:false`，`warningInfo.warnings` 进 summary）；Firefox 用 AMO API v5 + 每请求重签的 HS256 JWT（`upload` `channel=listed` → 轮询 `upload/{uuid}/` 至 `processed`，`valid:false` 输出校验信息失败 → 创建 version 时 multipart 附 `source` 源码包：`git archive` tag 全仓库快照，含仓库根 `AMO-SOURCE.md`）。两家都尝试、结果/警告/入口链接写入 `$GITHUB_STEP_SUMMARY`，任一失败退出 1；日志与 summary 不输出 token、私钥或 `Authorization`；`--dry-run` 只做本地校验与只读预查（无凭据时跳过预查）。
  - **测试**：新增 `scripts/store-submit.test.mjs` 13 项（`parseArgs`、`SHA256SUMS` 校验、Chrome 预查跳过/上传轮询提交与 warnings/失败与超时/dry-run、`CHROME_ACCESS_TOKEN`（WIF）直用与优先级及缺凭据报错、AMO 预查跳过/上传校验与源码包 multipart/校验失败与超时/dry-run、两家都尝试与凭据不落输出、`runStoreSubmit` WIF 路径且不输出 token、`git archive` 源码包、summary 转义），接入根 `npm test`。
  - **文档**：新增 ADR-0029 与 `docs/agents/store-publishing.md`（一次性配置：GCP 服务账号与 Workload Identity Federation、AMO API 凭据、GitHub Environment；日常发版、预查与重跑、本地 dry-run、人工回退上传、排障）；`docs/agents/releasing.md` 的发布流水线/检查清单/本地验证与 `docs/agents/testing.md` 同步；新增 `AMO-SOURCE.md`（AMO 评审用构建说明，随 `git archive` 自动进入源码包）。
  - **只读校验工作流**：新增 `.github/workflows/store-check.yml`（`workflow_dispatch`，`environment: store-publish`），下载当前 `package.json` 版本对应 Release 的扩展资产，走相同的 WIF 认证后运行 `store-submit.mjs --dry-run` 只读预查两商店，用于发版前验证凭据与配置，不产生任何写操作。
- **开发会话文档与合规收尾（P2.5，议题 #17 / #24 / #23 / ADR-0028）**：补全开发会话的功能边界、权限、数据流、保留与清理、脱敏与「非安全保证」说明，并修正文档中「无 MAIN world」等与新观测能力不一致的表述。
  - **安全策略**：`SECURITY.md` / `SECURITY.zh-CN.md` 安全边界速览新增开发会话 4 条——只读旁路且仅用户可开启/冻结（Agent/CLI 只能 `capture` 读取、等待、清除，不改变 `@match`/`@methods`/同源/临时页/批准边界）；可选 `webRequest` 仅手势申请、拒绝仍可 DOM-only、非阻塞只读、按绑定标签页与初始同源过滤并即时脱敏；L2 页面世界包装与页顶横幅可被页面检测/覆盖/移除，开发会话不是防检测、完整抓包或安全边界，缺口记 `meta.gaps`；观测只留 `storage.session`（不落盘/不写日志），冻结快照最多 5 分钟并列出清除路径，脱敏为尽力而为、按不可信数据处理。
  - **隐私政策**：`PRIVACY.md` / `PRIVACY.zh-CN.md` 信息安全章节补充同一非安全保证与尽力脱敏声明；数据清单与用户控制章节已含冻结快照存储键/TTL、清除路径与 `capture clear`。
  - **用户指南**：`docs/user-guide.md` 开发会话章节新增「脱敏与安全边界」（可见的页面检测/移除风险、缺口、不可信数据规则、仅在有权测试页面使用），补充选项页面板「完成并交给 Agent」「清除冻结快照」按钮说明；「已知边界（v1）」澄清脚本本体不访问 MAIN world，而 L2 仅为开发会话观测只读包装页面 API、不暴露给脚本，并新增开发会话非完整抓包/非防检测边界条目。
  - **商店文案**：`docs/agents/store-listings.md` 中英文详细说明均新增「开发会话排障」功能条目（弹窗开启、只留会话内存、冻结快照最多 5 分钟、Agent 按需选读）；「使用前请留意 / Before you install」的权限用途补充可选 `webRequest`（仅在弹窗点击「开始」时申请、不拦截不修改请求、拒绝仍可页面快照会话、可随时撤销），并新增「开发会话边界」（可被页面检测/只读取部分响应形状/缺口标注/不保证完整抓包/冻结快照 5 分钟）；同步更新详细说明字符数（中文 3,090、English 7,287）。
  - **README 与技能文档**：README 中英文开发会话隐私/安全条目补充只读旁路、页面可检测、缺口标注与非完整抓包说明；skill `SKILL.md`（1.12.0）入口表与原则 12/13、`references/call.md` 的「读取开发会话观测（`capture`）」章节已说明会话只能由用户开启、默认只读清单再按需选读、冻结快照 5 分钟与不可信数据/非安全保证规则，3 个新错误码（`DEV_SESSION_REQUIRED`/`DEV_SESSION_ENDED`/`WAIT_TIMEOUT`）与处置建议已在错误码表。
- **开发会话观测交付：分类清单、`agentscript capture`、有界等待与「完成并交给 Agent」冻结快照（P2.4，议题 #17 / #18 / #23 / #24 / ADR-0028）**：新增 `packages/extension/src/dev-delivery.js`（`FrozenSnapshotStore`、`selectSnapshotDetails`、`buildCaptureView`、`CAPTURE_SECTIONS`、`FROZEN_TTL_MS`、`CAPTURE_WAIT_DEFAULT_MS`/`CAPTURE_WAIT_MAX_MS`），Agent/CLI 只能读取、等待、清除，不能开启或冻结会话。
  - **分类清单与按需选读**：`DevCapture` 新增 `revision()`（观测/页面变化递增，无会话返回 0）与 `snapshot({endedAt})`（返回 `{envelope,details}`，`endedAt` 时用 `log.finish(endedAt)`）；`DevSessionManager.showCapture({section,ids})` 默认只返回 `{ok,state,sessionId,createdAt,expiresAt,observedAt,revision,envelope}`（`meta` + `catalog`，不含 `details`，活跃会话带 `revision`、冻结快照带 `snapshotId` 与 `observedAt=endedAt`），指定 `section`（`page`/`request`/`runtime`）或 `ids` 才按类别或条目 id 选读并附 `details` 与 `missing`（深拷贝，未知 id 列进 `missing` 不报错；指定 `section` 时只在该类别内查）。
  - **有界等待**：`DevSessionManager.waitForCapture({timeoutMs})` 默认/上限 90 秒（`CAPTURE_POLL_MS` 约 150 ms 轻量轮询，可注入 `sleep` 不阻塞宿主事件循环）：新观测返回 `state:"active"`、`reason:"observations"`、`waitedMs`；用户冻结返回冻结清单 `reason:"frozen"`；用户停止/会话到期返回 `DEV_SESSION_ENDED`（到期会结束会话）；超时返回可重试的 `WAIT_TIMEOUT`；无会话且无冻结快照立即 `DEV_SESSION_REQUIRED`；已有冻结快照立即返回冻结清单（`waitedMs:0`）。
  - **「完成并交给 Agent」冻结快照**：弹窗与选项页「开发会话」面板新增「完成并交给 Agent」按钮（消息 `dev_session_freeze`）：`DevSessionManager.freeze()` 取当前 `snapshot({endedAt})` 写入独立 `storage.session` 键 `devFrozen`（单槽、TTL 5 分钟、深拷贝、`storage.session` 写失败保留内存并记日志），同时结束会话与采集（`capture.stop('frozen')`）、清 `devSession`/badge/横幅/到期 alarm；冻结后内容不再增长。`FrozenSnapshotStore` 过期/无效自动 `clear()` 并报告 `expired`，`load()` 在上次写存储失败时优先内存副本（不被存储旧记录覆盖）；`publicState` 暴露 `snapshotId/sessionId/origin/createdAt/expiresAt/remainingMs/pages/requests`，`DevSessionManager.status()` 新增加 `frozen`。TTL 到期、用户停止/清空、开始新会话、`capture clear`、扩展重载/浏览器重启即清除；读取过期/已清除返回 `DEV_SESSION_ENDED`（带结束原因，如 `frozen_expired`/`cleared`/`stopped`），从未开启返回 `DEV_SESSION_REQUIRED`。`freeze()` 仅由扩展 UI 消息触发，Agent/CLI 的 `query_capture` 只支持 `show`/`wait`/`clear`（其余 action 为 `INVALID_PARAMS`）。
  - **扩展查询入口与 UI**：`channel.js` 新增 `onQueryCapture` 与 `query_capture` → `capture_result`（只回给宿主，不写调用记录/outbox/存储）；`background.js` 接线 `channel.onQueryCapture = (req) => devSession.handleCaptureQuery(req)` 与 `dev_session_freeze`。`DevSessionManager.handleCaptureQuery` 路由 `show`（`section`/`ids`）/`wait`（`waitMs`）/`clear`（只清冻结快照、不停止活跃会话，返回 `{ok,cleared}`，清后 `endedReason='cleared'`）。弹窗新增 `#popupDone`（完成并交给 Agent）与 `#popupFrozenClear`（清除冻结快照），冻结态显示来源 origin 与剩余时间并隐藏会话控件；选项页新增 `#devDone` 与 `#devFrozenClear`（初始 `disabled`/`aria-disabled` 同步，仅面板可见时轮询刷新）。中英 locale 各新增 `popup_done`、`popup_frozen_state`、`popup_frozen_clear`、`dev_done`、`dev_panel_frozen`、`dev_frozen_clear`、`err_dev_session_required`、`err_dev_session_ended`、`err_wait_timeout`；`locales.test.js` 将 `dev-delivery.js` 纳入扫描并登记 `dev_session_freeze`/`frozen_expired`。
  - **宿主协议与 CLI**：`protocol.rs` 新增 `CAPTURE_WAIT_DEFAULT_MS`/`CAPTURE_WAIT_MAX_MS`（90 秒）、`CAPTURE_QUERY_TIMEOUT_MS`（100 秒）与错误码 `DEV_SESSION_REQUIRED`/`DEV_SESSION_ENDED`/`WAIT_TIMEOUT`（同步 `error-text.js` 的 `TEXT_KEYS`、中英 locale 与 `error-text.test.js`）；`state.rs` 新增 `Event::StartCaptureQuery`、`CaptureQueryEntry`/`capture_queries` 台账（执行器离线立即 `EXECUTOR_OFFLINE`，超时 `TIMEOUT`，`capture_result` 只转发白名单字段并解析错误，断开清台账）；`daemon.rs` 新增 `DaemonClient::query_capture_on` 与 `Daemon::capture`（校验 action/section/ids/waitMs，多执行器并行：`show`/`wait` 取首个命中者，都失败时错误按 `DEV_SESSION_ENDED` > `WAIT_TIMEOUT` > `DEV_SESSION_REQUIRED` 优先；`clear` 任一 `cleared=true` 即整体 `true`；`wait` 未指定时补默认 90 秒）与 `POST /ipc/capture`（只读中转、不写日志/调用记录）；`cli.rs` 新增 `capture [show] [--section <page|request|runtime>] [--id <条目id>...]`、`capture wait [--timeout <1-90 秒>]`、`capture clear`（均支持 `--browser`），参数在本地校验（退出 1 `INVALID_PARAMS` / 用法错误退出 2 `SYSTEM`，不拉起宿主），帮助与 `CAPTURE_USAGE` 同步更新。
  - **测试与验证**：扩展新增 `dev-delivery.test.js` 7 项（冻结存储 put/load/TTL 过期/写失败内存/选读与 `buildCaptureView`、活跃拉取与按 section/id 选读、冻结流程与冻结后内容不变、有界 wait 的观测/冻结/停止/到期/超时、TTL/停止/清空/`clear` 后错误码、后台查询路由与参数校验、background/channel/弹窗/选项页接线护栏），`dev-capture.test.js` 新增 `revision` 与 `snapshot endedAt`，`channel.test.js` 新增 `query_capture`→`capture_result` 不写 outbox，`popup.test.js`/`options-dom.test.js`/`locales.test.js` 补充冻结按钮与文案护栏，扩展全量 349 项通过；宿主 `daemon.rs` 新增 capture 多执行器/错误优先级/参数校验/断线快速 `EXECUTOR_OFFLINE` 2 项，`cli.rs` 新增 capture 本地校验与 show/wait/clear 透传/`waitMs` 默认 90 秒 1 项，全量 `cargo test --workspace` 通过。真实 Chromium（加载 `dist/chrome`）冒烟 25 项全通过：手势授权重启生效、弹窗开始会话→fetch 采集→点击「完成并交给 Agent」→`devSession`/`devCapture` 清空且 `devFrozen` 独立保存（TTL 300000 ms、首批 `meta`+`catalog` 含页面/请求条目、详情头/体形状与页面 HTML 已脱敏无原始秘密）、冻结后不再变化、弹窗冻结态与清除、无会话冻结返回 `DEV_SESSION_REQUIRED`、选项页面板完成/冻结态/清除。
- **开发会话采集：页面快照、L0/L1 网络观测、L2 页面世界包装与 `storage.session` 缓冲（P2.3，议题 #17 / #24 / ADR-0028）**：新增 `packages/extension/src/dev-capture.js`（`DevCapture`、`capturePageSnapshot`、`installPageL2` / `stopPageL2`、`devL2Bridge` / `cleanupDevL2Bridge`、`CAPTURE_GAPS`），只在用户已开启的开发会话内采集，全部经 `Redactor` / `ObservationLog` / `finalizeRequestObservation` 脱敏与组装，原始报文不进缓冲、不落盘、不写日志。
  - **页面 HTML 快照**：会话开始时经 `scripting.executeScript` 在隔离世界取初始快照，绑定标签页同源加载完成后刷新最终快照；`redactHtml` 局部脱敏（敏感 `meta` / `input` 值、内联凭据与 PII）后单份上限 512 KiB 字符（截断标缺口 `page:snapshot-limit`），注入失败标 `page:capture-failed`，页面已跳到别源时不写入；`snapshot()` 用 `ObservationLog` 产出 `page:initial` / `page:final`（无最终快照时复用初始快照）。
  - **L0/L1 网络层**：后台顶层以 try/catch 容错注册非阻塞 `webRequest`（未授权时 `api.webRequest` 为 `undefined`，不抛错中断后台启动；`http/https/ws/wss` 匹配模式不支持时退回 `http/https`）；`extraHeaders` 不支持时自动降级为只读 `requestHeaders` / `responseHeaders` 并标缺口。回调内按会话 `tabId` + 初始同源过滤（`ws(s)://` 按 host:port 归一为 http(s) 同源，跨源重定向链可归入原 `requestId` 条目），请求头（`Authorization` / `Cookie`）、`Set-Cookie`、URL 敏感参数与重定向目标即时脱敏；`requestBody.raw` / `formData` 转请求体形状（JSON / 表单 / multipart 文件只记大小类型 / 二进制 / 超大），完成、出错与重定向产出统一请求条目。
  - **L2 页面世界只读包装（默认开启、可关闭）**：`installPageL2` 在 `world:"MAIN"` 包装 `fetch`、`XMLHttpRequest`、`WebSocket`、`EventSource`（不改调用返回值与异常，文本限 64 KiB、超大只记摘要），经隔离世界桥（`devL2Bridge`，每会话 token，校验 `sender.tab.id` 与 `frameId === 0`）转发 `dev_session_l2` 消息；后台按 `method + URL + 10 秒时间窗`与网络层在途/已完成条目合并（先到/后到/重复上报/无网络层记录时作为 `page-world` 条目，网络层后到时并入同一条），`coverage.scope` 区分 `dev-session-network` / `dev-session-page`，`shapeSource` 为 `network` / `page-world` / `mixed`，并能区分 Chrome `webRequest` 统一报成 `xmlhttprequest` 的 `fetch` 与 `EventSource`。注入失败自动降级（保留网络层与页面快照）、标 `request.l2-failed` 并在标签页加载完成时重试；关闭 L2 不注入、标 `request.l2-disabled`；弹窗新增 L2 开关（默认开启，偏好存 `storage.local` 的 `devL2`，开始会话时随消息发送）。
  - **`storage.session` 缓冲与降级**：观测暂存 `devCapture` 键（版本 / 会话 id / token / L2 状态 / 缺口 / 页面 / 观测 / `maxTag`），事件经 250 ms 防抖合并批量写入；配额写满或写入失败时保留内存数据、置 `storageFailed`/`storageError` 并标 `capture.storage-limit`，弹窗与选项页显示明确提示，后续恢复写入即清除失败态；停止 / 清空 / 到期 / 关页 / 跨源导航即删除缓冲，停止时还原主世界包装与桥。SW 重启后从缓冲恢复页面 / 观测 / token / 缺口，`Redactor` 从既有最大标签续号避免不同值复用旧标签；`webRequest` 事件可唤醒 SW 并在会话恢复后按序处理（已确认无会话后不再重复唤醒/读存储）。
  - **接线与提示**：`DevSessionManager` 接入采集器（开始、恢复、标签加载完成、结束清理）；`background.js` 注册 `dev_session_l2`；`DevCapture.status()` 暴露 `l2Status` / `l2Reason` / `requests` / `pages` / `gaps` / `storageFailed` / `network`；弹窗与选项页对 `storageFailed` 与 `l2Status === 'failed'` 显示警示文案。中英文 locale 各新增 `popup_l2`、`dev_capture_storage_full`、`dev_capture_l2_failed`。
  - **脱敏与摘要基础修补**：`redactHeaders` 修正数组入参被当作 `entries()` 拆散的问题（此前会把 `[name, value]` 误当 `[index, pair]`）；`Redactor` 构造支持 `{startAt}` 并暴露 `maxTag` 供 SW 重启续号；PII / 凭据正则加上界并为 `maskPii` 增加 `@` 与数字前置判断，修复大段 HTML（如超长连续字母）上的二次回溯卡顿；`net-summary.js` 抽出 `finalizeRequestObservation` 供 debug 与开发会话共用。
  - **测试与验证**：扩展新增 `dev-capture.test.js` 12 项（未授权/`extraHeaders` 降级注册与缺口、L0/L1 过滤脱敏与重定向/错误、页面快照脱敏截断与失败/跨源、L2 合并/去重/校验/独立记录、WebSocket/EventSource 同源与流式覆盖、页面世界先到与网络层后到合并、L2 关闭/注入失败与重试恢复、批量写入与配额失败降级恢复、SW 重启续号与旧缓冲丢弃、webRequest 唤醒排队与停止后不再唤醒、会话管理器接线、background 顶层接线），`popup.test.js` 与 `options-dom.test.js` 补充降级提示护栏，`locales.test.js` 将 `dev-capture.js` 纳入扫描（`locales` / `popup` / `dev-session` / `options-dom` 等全部通过），扩展全量测试 339 项通过。真实 Chromium（加载构建产物）冒烟 29 项全通过：真实手势授权并重启生效、网络层注册与 `ws://` 握手捕获、fetch/XHR 形状合并（含 `Authorization`、`Set-Cookie`、query token、敏感字段与 PII 脱敏，缓冲无原始敏感值）、WebSocket 101 与 EventSource 单条流式记录、跨源 CORS 不采集、同源导航后 final 快照与 L2 重注入、停止清空缓冲。
- **开发会话：工具栏弹窗、badge、页顶横幅与生命周期（P2.2，议题 #23 / #17 / ADR-0028）**：仅由用户从工具栏弹窗对当前页开启（`action.default_popup: "popup.html"`，移除 `action.onClicked`），Agent/CLI 无法开启。会话绑定单个标签页与初始同源（scheme + host + port，仅 `http(s)` 页），默认 15 分钟（可选 5 / 15 / 30 / 60 分钟），同一时间只允许一个会话；停止/清空、到期、关闭标签页、顶层跨源导航、扩展重载或浏览器重启即结束并清空；同源导航继续并更新绑定 URL。会话元数据只存 `storage.session`（不含页面内容或网络报文）。
  - **弹窗**：新增 `popup.html` / `popup.js`：显示当前页 URL、空闲/进行中状态与剩余时间、网络观测授权状态、时长选择、「开始/停止」与「打开选项页」。点「开始」时若尚未授权 `webRequest`，在用户手势内调用 `permissions.request({ permissions: ['webRequest'] })`——拒绝仍可开启仅 DOM 观测的会话并提示，授予后提示需重载扩展或重启浏览器网络观测才生效（ADR-0028 实测）；弹窗只通过 `dev_status` / `dev_session_start` / `dev_session_stop` 与后台交互，不直接驱动引擎或标签页。响应错误码 `DEV_SESSION_ACTIVE` / `DEV_SESSION_TAB` / `DEV_SESSION_URL` 映射到中英文提示。
  - **状态机与可见提示**：新增 `packages/extension/src/dev-session.js`（`DevSessionManager`、`devOriginOf`、`normalizeDuration`、`DURATION_CHOICES_MS`、自包含注入的 `showDevBanner`/`removeDevBanner`）：开始前校验标签页与 URL，写 `storage.session` 的 `devSession` 键，经 `alarms` 每分钟 `tick`（到期结束并刷新标题）；SW 重启后从 `storage.session` 恢复并复核过期/标签页/同源，丢弃时清理提示。`tabs.onUpdated` 跨源导航立即结束、同源导航更新 URL 并在加载完成时补挂横幅，`tabs.onRemoved` 关页结束。工具栏 badge 显示 `REC`（已授权网络观测红色、未授权灰色）与剩余时间/授权状态标题；页顶横幅由 `scripting.executeScript` 注入隔离世界（best-effort，页面可移除或检测），显示标题、倒计时、未授权提示与「停止」按钮（经 `dev_session_stop_ui` 结束并移除自身）。`background.js` 接线 `dev_status` / `dev_session_start` / `dev_session_stop` / `dev_session_clear` / `dev_session_stop_ui`、`alarms.onAlarm` 与标签页事件。
  - **选项页与权限**：`options.html` / `options.js` 新增「开发会话」标签与面板（`tabDev` / `panelDev`），显示进行中状态/绑定 URL/剩余时间/网络观测授权并提供「停止」「清空」（无会话时禁用并同步 `aria-disabled`，仅在面板可见时每 2 秒轮询）；面板不提供开启入口。`manifest.chrome.json`、`manifest.firefox.json` 新增 `optional_permissions: ["webRequest"]` 与 `action.default_popup: "popup.html"`（Firefox 保留 `userScripts`）；`build.js` 增加 `popup.js` 打包入口并复制 `popup.html`；中英文 locale 各新增 38 键。
  - **测试与验证**：扩展新增 `dev-session.test.js` 11 项与 `popup.test.js` 4 项（开始写 session/badge/alarm/横幅、单会话拒绝、无效标签页/URL 拒绝、停止幂等清理、到期 tick、同源/跨源导航、关页、SW 重启恢复与过期/关页/跨源丢弃、无 `storage.session` 内存降级、标题与横幅随授权变化、弹窗 id 双向对应与权限申请仅在开始手势链路且不申请 hosts、无 `innerHTML`/`confirm()`）；`locales.test.js` 扫描覆盖弹窗与 `dev-session.js`，`options-dom.test.js` 新增开发会话面板护栏，`manifest.test.js` 断言 `default_popup`、`webRequest` 仅在 `optional_permissions` 与选项页入口。扩展测试 325 项通过、全量 `npm test` 通过；真实 Chromium 加载构建产物冒烟验证弹窗手势授权、badge/标题/横幅、同源导航续挂、横幅停止、跨源与关页结束、选项页面板停止。
  - **文档**：`docs/user-guide.md` 新增「开发会话（工具栏弹窗）」；README 中英文安全与隐私、`PRIVACY.md` / `PRIVACY.zh-CN.md`（开发会话状态行、可选权限说明与用户控制）；ADR-0028 进展补记 P2.2 落地。

- **开发会话网络观测 ADR 与原型验证（P2.1，议题 #23 / #24 / #17）**：新增 `docs/adr/0028-dev-session-network-observation.md`，定下开发会话观测的边界（仅用户主动开启的显式限时会话、只读旁路不改运行时权限、原始报文只留在扩展内存/不落盘不进日志、非安全保证）、采集层级（L0 非阻塞 `webRequest` 元数据 + L1 `requestBody` 形状 + L2 主世界包装 fetch/XHR/WS/ES，默认开可关、失败自动降级并标缺口）、权限（`webRequest` 放 `optional_permissions`，仅用户手势申请，拒绝仍可仅 DOM 会话，后台顶层容错注册、回调内按会话 tabId/同源过滤与即时脱敏）、会话缓冲（`storage.session` 约 10 MB 配额、不设人为小上限、写满显式报错/降级、停止即清空）以及排除 Chrome `debugger`、Firefox `filterResponseData`/`webRequestBlocking` 的理由。`GLOSSARY.md` 补「开发会话（Dev Session）」术语与双语对照；README 中英文 ADR 范围更新为 0028。原型验证（Chromium 159，Playwright 驱动，临时目录不入库）实测可选权限授予/拒绝/重启生效、L0/L1 头与请求体可见性（含 Chrome 159 `Authorization` 两种配置均可见、`extraHeaders` 对 `Cookie`/`Set-Cookie` 的必要性）、严格 CSP 下 `world:"MAIN"` 注入与内容脚本注册的跨标签页/注销残留行为、`storage.session` 10 MB 配额失败与后台 SW 停止后从缓冲恢复，Firefox 与稳定版 Chrome 的授权提示/重载/头可见性列为待人工复验。
- **编辑器试跑（P1.4，议题 #19 / #21）**：选项页编辑器头部新增「试跑」模态，用**编辑器当前内容（含未保存修改）** + JSON 参数（可留空，默认 `{}`）经后台同一 `ExecutionEngine` 在临时标签页执行一次；遵守与正式调用相同的 `@match`/`@exclude`、同源网络与 `@methods` 边界，**不写脚本库、不需批准、不写调用记录、不写调试快照**（不产生 `debugId`，也不会覆盖 `run --debug` 的快照），不作为 Agent 能力暴露、不经 CLI/宿主；关闭模态或点「取消试跑」会中止执行并关闭临时页。
  - **引擎**：`engine.js` 把 `handleInvoke` 拆为 `startInvocation` + `executeInvocation`，record 携带 `deliver`（结果/错误投递回调）与 `trial` 标记；新增 `runTrial({ source, params, id })`（先 `store.prepare` 纯校验不入库，语法/入口错误直接返回 `{ok:false,error:{code,message,line?},debug:null}` 不开页；随后用临时 id 以 `debug:true` 走同一执行路径），`settleDebugCtx` 在 `dbg.persist=false` 时不写 `debugStore` 而直接返回 `{meta, catalog, details}`；试跑结果等「结果已投递」与「临时页收尾完成」都结束才返回（覆盖成功/失败/校验失败/取消/关页各路径），`cancel` 对 trial 总是以 `INVOCATION_CANCELLED` 结算，`handleTabRemoved`/`fail`/`cancel` 均经 `record.deliver` 投递；诊断与页面/console/网络样本复用 P1.1–P1.3 同一套观测信封与 `Redactor` 脱敏。
  - **后台与选项页**：`background.js` 处理 `editor_trial_run`（调用 `engine.runTrial`）与 `editor_trial_cancel`（`engine.cancel`）；`options.html`/`options.js` 新增独立模态（`trialOverlay`，置于编辑器之上）：参数本地 `JSON.parse` 校验（非法 JSON/非对象在本地说中文案），运行中禁用运行按钮、显示取消按钮与「试跑中…」状态，关闭时先取消；结果区 `JSON.stringify`、错误区按 `describeError` + 行号本地化展示，诊断区（meta/阶段/错误/console/选择器未命中/网络请求摘要与形状/页面 HTML）全部用 `textContent` 写入 DOM（页面 HTML/console 等不可信数据不用 `innerHTML`），语言切换时重绘；诊断不写调试快照。新增中英文 locale 键（`editor_trial`、`trial_*`），`locales.test.js` 的 `NOT_TEXT` 登记两个消息类型。
  - **测试**：扩展新增 `trial.test.js` 9 项（成功：未保存内容、结果与完整诊断、无 `debugId`、不写库/通道/调试快照、临时页关闭；语法错误与入口形态错误带行号不开页；参数校验失败带诊断不开页；脚本抛错映射行号/脱敏栈；跨域 `PERMISSION_DENIED`；取消 `INVOCATION_CANCELLED`；关页 `PAGE_CLOSED`；不覆盖已有调试快照）；`options-dom.test.js` 新增试跑护栏（按钮/模态可访问性、经 `editor_trial_run`/`editor_trial_cancel` 消息、不用 `store.install` 与 `innerHTML`、关闭后恢复编辑器模态语义）。
  - **文档**：`docs/user-guide.md`（脚本库·试跑、调试章节说明）、README 中英文（安全与隐私）、`PRIVACY.md`/`PRIVACY.zh-CN.md`（编辑器试跑数据仅内存、不落盘/不写调用记录/不写调试快照）、`skills/agentscript`（升至 1.11.0）`references/script.md` 说明试跑由用户发起、Agent 无法触发；`docs/agents/releasing.md` 同步。
- **调试网络摘要（P1.3，议题 #21 / #18）**：`run --debug` 时在脚本执行世界（USER_SCRIPT）只读包装 `fetch` 与 `XMLHttpRequest`，`WebSocket` / `EventSource` 尽力只记录连接请求元数据（stream 覆盖），输出 #18 约定的 `request` 条目；不带 `--debug` 时完全不安装网络采集，正常 `run` 行为不变，包装在 `finally` 还原（先于网络权限守卫的还原顺序）。
  - **条目与脱敏**：新增 `packages/extension/src/net-summary.js`（`buildRequestObservation`、`deriveUrlTemplate`、`describeCapturedRequestBody`、`describeCapturedResponseBody`、`NETWORK_COVERAGE`/`NETWORK_GAPS`）。清单字段含 `method`、`url`（敏感参数/高熵路径段局部替换）、`urlTemplate`（scheme+host+路径，数字/UUID/长随机段替换为 `{id}`，不含 query/hash）、`sameOrigin`、`status`、`durationMs`、`resourceType`（`fetch`/`xhr`/`websocket`/`eventsource`）、`redirects`、`authHints`（被脱敏认证头的名称、占位标签与 `originHint`）、`coverage`（`{scope:"script-initiated", requestBody, responseBody}`）、`hasRequestShape`/`hasResponseShape`/`shapeSource:"script-world"`；详情含 `requestHeaders`/`responseHeaders`（敏感头为 `{value:"<redacted:secret#n>", originHint}`，普通头保留，Cookie/Set-Cookie 值脱敏）、`requestBody`/`responseBody`（复用 P1.1 形状推断：JSON/表单给字段形状与脱敏样例，敏感字段换标签，文件上传只给字段名/大小/类型、不露文件名与内容，响应 HTML/文本/二进制只给 Content-Type 与字节摘要，超大标 `too-large`/`truncated`，4xx/5xx 标 `error:true`）、失败时的脱敏 `error` 与重定向后的 `finalUrl`。脱敏与页面 HTML/console 共用同一 `Redactor` 会话，同一敏感值跨来源共享标签；覆盖缺口写进 `meta.gaps`（`request.page-initiated`、`request.cookies`、`request.browser-managed-headers`、`request.streams`、`request.other-apis`，超过 50 条再记 `request.truncated`），`meta.layers` 增加 `request`、`coverage` 增加 `request.fetch`/`request.xhr`/`request.websocket`/`request.eventsource`。
  - **页面内采集**：`engine.js` 的调试包裹在权限守卫之后安装 `instrumentNetwork`（fetch 包裹返回原 Promise、以 `Response.clone()` 异步读取响应体并在 `finally` 前 `await finishNetwork()` 限时等待；XHR 包裹 `open`/`setRequestHeader`/`send` 并监听 `loadend` 读取状态、响应头与文本/JSON/二进制元数据；`WebSocket`/`EventSource` 用 Proxy 记录构造参数），`snapshot()` 交回 `net`/`netTruncated`，`settleDebugCtx` 转成 `log.addRequest`；脚本抛错或超时/取消仍保留已采集请求。
  - **测试**：扩展 `net-summary.test.js` 7 项（URL 模板、认证头与敏感 query/URL 模板/业务值保留、跨来源同标签、multipart 文件脱敏、请求体边界、响应体边界、流式/失败/重定向与缺口）与 `debug-network.test.js` 4 项（真实 fetch 走完整包裹：请求/响应形状与脱敏、包装还原；假 XHR 全链路与原型还原；EventSource/WebSocket 元数据与 stream 缺口；未开 `--debug` 不包装网络、不产出请求条目与快照）；`debug-engine.test.js` 元信息断言同步（layers 含 `request`、gaps 为网络缺口列表）。
  - **文档**：`docs/user-guide.md`（调试小节网络摘要字段/脱敏/缺口与示例）、`skills/agentscript/references/call.md`（调试小节网络摘要与按需选读）、`references/script.md`（`request` 条目用途）、README 中英文与 `PRIVACY.md`/`PRIVACY.zh-CN.md`（采集范围说明）。
- **调试调用 `run --debug` 与诊断快照（P1.2，议题 #21 / #18）**：`agentscript run <标识> --params '<json>' --debug [--browser <name>]` 执行真实调用（不是 dry-run，写操作照常生效），在原有 `result` 或 `error` 之外并排附 `debug` 摘要 `{debugId, expiresAt, meta, catalog}`（成功与失败都带，含参数校验/脚本未找到等注入前失败）；诊断明细只存在扩展内存（`storage.session`，缺省退化为 SW 内存），随机 `debugId`、单槽保留最近 1 份、TTL 5 分钟，下一次调试调用、`debug clear`、扩展重载或浏览器重启即清除；调用记录照常写入（诊断明细不进调用记录），临时页始终关闭，不截图、不引入调试器。
  - **扩展采集与组装**：新增 `packages/extension/src/debug.js`（`DebugSnapshotStore`：单槽 `put`/按 `section`+`ids` 选读的 `show`/幂等 `clear`/`handleQuery`，存储不可用时降级到内存，快照超 2 MiB 时丢弃页面正文并记缺口 `page:snapshot-limit`；`mapStackTrace`：把注入代码帧映射回 `.agent.js` 行号、过滤页面脚本帧、裁剪到 6 帧）。`engine.js` 在 `debug=true` 时用 P1.1 的 `ObservationLog` + `Redactor` 组装信封：`meta` 含 browser/origin/起止时间/layers/coverage/gaps（未采到页面时加 `page`；网络缺口见 P1.3）；`catalog.runtime` 收录阶段时序（`received`/`validated`/`tab_created`/`load_complete`/`url_checked`/`inject_started`/页面内 `entry`/`assert_compatible`/`run`/`executed`，带 `sinceStartMs`/`durationMs`）、错误条目（`code`/`name`/`stage`/脱敏 `message`/映射行号 `line`/裁剪 `stack`）、脱敏后的脚本 console（包裹 `console.log/info/warn/error/debug`，最多 100 条、单条 ≤1000 字符）与选择器未命中（仅脚本所在隔离世界插桩 `Document`/`Element`/`DocumentFragment` 查询方法，记录返回 null/空集合的调用，最多 50 条）；`catalog.page` 收录最终页面条目（`phase:"final"`、URL/标题/readyState/visibilityState 与局部脱敏的渲染 HTML，上限 512 KiB）。页面内包裹代码在 `finally` 统一还原 console 与 DOM 方法，错误包络带 `errorInfo`（name/message/stack/phase）；引擎在发送结果/错误前结算快照并附摘要。`channel.js` 新增只读查询 `query_debug` → `debug_result`（`onQueryDebug`，沿用 `requestId`，不写 outbox/调用记录），`sendResult`/`sendError` 仅在传入摘要时附带 `debug`（线消息与掉线补交 outbox 一致）；`background.js` 注入基于 `storage.session` 的 `DebugSnapshotStore`。
  - **宿主与 CLI**：`state.rs` 新增 `InvocationOutcome { result, debug }`、`StartDebugQuery` 与独立 `debug_queries` 台账（`DEBUG_QUERY_TIMEOUT_MS = 5000`、超时/断线结算）、`Pending.debug/debug_summary`；`pump_queue` 仅在 `debug=true` 时于 `invoke` 帧带 `debug: true`，`result`/`invoke_error` 里的 `debug` 摘要回传 `/ipc/run`；`daemon.rs` 新增 `run_capability_outcome`、`debug_show`（多执行器并行查询、取命中者，都未命中优先 `DEBUG_SNAPSHOT_EXPIRED` 其次 `DEBUG_SNAPSHOT_NOT_FOUND`）、`debug_clear`（任一执行器清掉即 `cleared:true`）与 `POST /ipc/debug`；`/ipc/run` 响应在 `ok`/`result` 或 `ok`/`error` 旁并排输出 `debug`。`cli.rs` 新增 `run --debug` 与 `debug show <debugId> [--section <page|request|runtime>] [--id <条目id>...] [--browser <name>]`、`debug clear [<debugId>] [--browser <name>]`，支持重复 `--id`，参数非法在本地校验（退出 1/2、不拉起宿主），帮助与用法同步；`protocol.rs` 新增错误码 `DEBUG_SNAPSHOT_EXPIRED` / `DEBUG_SNAPSHOT_NOT_FOUND`，同步 `error-text.js` 与中英文 locale。
  - **测试**：扩展 `debug.test.js` 7 项（单槽替换、TTL 过期与边界、section/id 选读与 missing、clear 语义、`storage.session` 跨实例与降级、`handleQuery`、栈映射与裁剪）、`debug-engine.test.js` 8 项（成功/脚本抛错/URL 复核失败/参数校验失败/未开调试不落快照/替换+clear+TTL/超时/取消，覆盖脱敏、行号映射、console 与选择器插桩及还原、临时页关闭）、`channel.test.js` 2 项（`query_debug` 转发、`debug` 摘要随结果/错误入线消息与 outbox）；宿主 daemon 3 项（debug 标志与摘要转发、多执行器查询与过期优先、参数校验与断线即失败）、CLI 1 项（本地校验、`run --debug` 输出、`debug show`/`clear`）。
  - **文档**：`docs/user-guide.md` 新增「调试调用与诊断快照」与错误码表条目、CLI 示例；`README.md` / `README.zh-CN.md`（安全与隐私、CLI 速览、常用错误码）；`PRIVACY.md` / `PRIVACY.zh-CN.md`（调试快照只存会话内存、5 分钟过期、脱敏说明与用户控制）；`skills/agentscript`（升至 1.10.0）`SKILL.md` 入口表与总体原则 12、`references/call.md` 新增「调试调用与诊断快照」与错误码、`references/script.md` 新增「调试已安装脚本（`run --debug`）」；`docs/agents/releasing.md` 同步。
- **调试观测基础：统一观测信封、脱敏引擎与形状推断（P1.1，议题 #18）**：扩展新增三个纯 JS 模块（均为后续 `run --debug`、网络摘要、编辑器试跑与开发会话共用基础，全部在扩展内完成、不落盘）：
  - `packages/extension/src/envelope.js`：`ObservationLog` / `createObservation` 组织统一信封 `{kind:"observation", version:1, meta, catalog}`，`meta` 含浏览器/范围 origin/起止时间/采集层级/覆盖与缺口，`catalog` 分 `page`（页面 HTML 状态）、`request`（请求时间线 + `hasRequestShape`/`hasResponseShape`/`shapeSource`）、`runtime`（`runtime:<kind>:<n>`）；清单项不夹带详情，`selectDetails({section, ids})` 按类别或多个 id 选读详情并报告 `missing`，返回副本避免外部修改内部状态。
  - `packages/extension/src/redact.js`：会话内 `Redactor` 为同一敏感值分配稳定标签 `<redacted:secret#n>`（新会话重置、不输出哈希/指纹）并附 `originHint`（header/cookie/dom/url/text/body/unknown）；覆盖认证头（`Authorization`/`Proxy-Authorization`/`X-Api-Key`/`X-CSRF-Token`/`X-XSRF-Token` 等）值脱敏并保留 `Referer`/`Origin`/普通头；`Cookie`/`Set-Cookie` 名称与属性保留、值脱敏；URL 仅局部替换 `token`/`signature`/`sig`/`key`/`X-Amz-*` 等参数与高熵路径段（其余业务值保留）；HTML 局部脱敏 CSRF meta、敏感 input value 与内联凭据/PII；console/错误文本做 JWT、Bearer/Basic、高熵随机串与 PII（邮箱/手机号/身份证/银行卡 Luhn）模式化遮蔽；敏感字段名判定避免误伤 `orderId`/`status`/`note`/`tokenCount` 等业务字段。
  - `packages/extension/src/shape.js`：`inferShape` / `mergeShapes` 输出字段名、类型、嵌套、脱敏后样例值（超长截断），多次样本合并字段并集、缺失字段标 `optional`、类型不同给联合类型数组（`type: ['number','string']`）、数组给元素形状；`describeRequestBody` 支持 JSON、`x-www-form-urlencoded`、multipart 字符串与 FormData 风格条目（文件只给类型/大小、文件名与内容脱敏）；`describeResponseBody` 对 JSON 给形状与脱敏样例，对空响应、文本/HTML/XML、二进制、非法 JSON、超大响应只给 Content-Type/字节数摘要与类型标记，`status>=400` 标 `error:true`。
  - 测试：`redact.test.js` 8 项（脱敏矩阵：认证头、Cookie/Set-Cookie、URL、Referer/Location、页面 HTML、console/错误文本、会话关联、字段判定）、`shape.test.js` 8 项（基础形状、敏感字段、合并/可选/联合、截断、请求体 JSON/表单/multipart/FormData、响应体形状与边界）、`envelope.test.js` 3 项（信封与清单、选读/缺失、副本隔离）。
- **脚本编写支持（P0.1 / P0.2 / P0.3 / P0.4 / P0.5 / P0.6，议题 #23）**：
  - **模板脚手架 `agentscript new <name> [--template read|write|visible|spa] [--namespace <ns>] [--match <pattern>] [--entry <url>]`**（P0.1）：在当前目录生成 `<name>.agent.js`，已存在同名文件不覆盖（`SYSTEM`，退出 2）；未设置的 `@namespace`/`@match`/`@entry` 写占位注释，`@entry` 的 `{{占位}}` 自动进入 Schema 的 `required`，`--entry` 缺省由 `--match` 派生；四模板（只读 DOM / 写操作确认 / 可见等待 / SPA 轮询）均直接通过 `validate` 且零警告。core（`packages/core/src/authoring.js`）与宿主（`crates/host/src/templates.rs`）双端实现，靠共享夹具（`packages/core/test/fixtures/templates/`）与测试保持一致；编辑器「新建脚本」改用同一份 `read` 模板并提供模板下拉（切换模板前如有未保存改动先用页内确认）。
  - **校验增强**（P0.2）：`agentscript validate <file> --url <url>` 预检 URL 是否命中 `@match` 且不被 `@exclude` 排除——不命中/被排除返回 `URL_NOT_MATCHED`（带 `matchedPattern`/`excludedPattern`/`matchPatterns`/`excludePatterns`，退出 1），非法 URL 为 `INVALID_PARAMS`，命中时结果附 `urlCheck`；`validate` 与 `new` 输出启发式 `warnings`（`WARN_DESCRIPTION`、`WARN_NO_ASSERT_COMPATIBLE`、`WARN_UNDECLARED_WRITE_METHOD`、`WARN_UNDECLARED_PARAM_REF`、`WARN_UNUSED_PARAM`、`WARN_METHODS_UNUSED`，脚本体警告带行号，不阻断），宿主（`crates/host/src/warnings.rs`）与 core（`scriptWarnings`）共享样例（`packages/core/test/fixtures/warning-samples.json`）一致。扩展新增纯 JS 静态检查（`script-check.js`，引入 `acorn`，只解析不执行、符合 MV3 CSP）：编辑器实时诊断、导入/批量批准、批准卡片与直达安装解析都会拦脚本体语法错误（`JS_SYNTAX_ERROR`）与入口形态错误（`JS_ENTRY_SHAPE`，如 `function main(){}`、多语句、缺 `run`、`run`/`assertCompatible` 不是函数），带行号、带错不能批准；警告码在批准卡片、批量批准详情与编辑器中按本地化文案展示（不阻断，也不写入脚本库记录）。宿主不引入 JS 解析器。
  - **快速装载 `agentscript install <file> [--browser <name>]`**（P0.4）：宿主读取本地文件并解析元数据/Schema，把源码经执行器通道转发给扩展（新协议消息 `offer_install` / `install_offer`）；扩展用 `store.prepare` 校验后打开选项页批准卡片（复用现有卡片：元数据、范围、契约、完整源码、与已装版本差异），最上方标注来源「本机 CLI 请求 · 文件名（大小）」。命令收到扩展确认即返回 `{"status":"pending_approval","id","name","namespace","filename","size","browser","executor"}`，**用户点击「批准安装」才入库**，取消即丢弃；待审草稿只保存在扩展后台内存中（不落盘），同一时间只保留一张待审卡片（新请求覆盖旧的）。解析失败直接返回错误且不开卡：宿主解析错误不拉起宿主（退出 1、带 `error.line`），扩展静态检查错误（`JS_SYNTAX_ERROR` / `JS_ENTRY_SHAPE`）连同 `line` 原样回到 CLI（退出 1）；`ErrorObj` 新增可选 `line` 字段。多执行器在线必须 `--browser`，否则 `AMBIGUOUS_EXECUTOR`（新错误码，中英文文案与 `error-text.js` 同步）；未配对/离线 `EXECUTOR_OFFLINE`（message 给出安装扩展、`agentscript pair`、打开浏览器与点工具栏图标唤醒的指引），未知名字 `EXECUTOR_NOT_FOUND`，版本不兼容 `EXECUTOR_INCOMPATIBLE`；执行器在确认前断开立即失败（不等 5 秒确认超时）。不做自动安装、后台重试或静默更新。测试覆盖宿主 daemon/CLI（转发字段、解析错误行号、多执行器消歧、离线、断线即失败、脚本库不变）与扩展 channel 转发、来源行渲染与清草稿护栏。
  - **只读检索 `agentscript find (--text <关键词> | --url <url> | --method <方法>) [--browser <name>]`**（P0.5，议题 #22）：跨已装脚本做三类查询，一次只能给一种——`--text` 对 `id`、`description` 与源码逐行做大小写不敏感字面搜索，源码命中带 1-based `line` 与截断到 200 字符的居中片段（每脚本最多 5 条 `hits`）；`--url` 列出 `@match` 命中且未被 `@exclude` 排除的脚本与第一条命中模式 `matchedPattern`；`--method` 列出声明了该 HTTP 方法（`GET`/`HEAD`/`OPTIONS`/`POST`/`PUT`/`PATCH`/`DELETE`，未写 `@methods` 按默认 `GET`/`HEAD`）的脚本与 `methods`。每个执行器最多 20 条脚本命中，任一截断时顶层与该项带 `truncated: true`；不传 `--browser` 汇总所有在线执行器并合并，每条命中附来源 `executor`/`browser`，传了则只查名字或浏览器类型匹配的那一个。成功返回 `{"query":{"mode","value"},"matches":[...],"truncated"}`；`--text` 空串、非法 `--url`、不支持的方法、多选查询在本地直接返回 `INVALID_PARAMS`（退出 1、不拉起宿主），缺参数退出 2；无在线执行器 `EXECUTOR_OFFLINE`（带配对/唤醒指引）、未知 `--browser` `EXECUTOR_NOT_FOUND`、不兼容 `EXECUTOR_INCOMPATIBLE`、超时 `TIMEOUT`（「未在时限内返回检索结果」）、查询途中断开立即 `EXECUTOR_OFFLINE`。**只读且不落盘**：不写调用记录/outbox/宿主日志/缓存，不改脚本库，停用脚本仍参与并带 `enabled:false`；返回的源码片段与 `source` 同属不可信数据，复用现有只读/安全约束，不新增源码查看器或 CLI diff。实现：扩展新增纯函数模块 `packages/extension/src/find.js`（`findScripts`/`FIND_LIMITS`，复用 core 的 `urlMatchesPattern` 与默认方法），`store.find` 读脚本库并归一化，`channel.js` 处理 `query_find`/`find_result`（沿用 `requestId`，不走 outbox）；宿主 `state.rs` 新增 `StartFindQuery`、独立 `find_queries` 台账（`FIND_QUERY_TIMEOUT_MS = 5000`、超时与断线结算），`daemon.rs` 新增 `resolve_find_executors`（离线/未知名字/不兼容指引）、`query_find_on`、`find_scripts`（参数归一与校验、并发查询多个执行器并按执行器合并标注来源）与 `POST /ipc/find` 路由，`cli.rs` 新增 `find` 子命令与 `FIND_USAGE`。测试：扩展 `find.test.js` 6 项（字面/行号/上限与截断、URL 匹配排除、方法默认、`store.find` 只读与参数错误）、`channel.test.js` 的 `query_find` 用例；宿主 daemon 2 项（多执行器聚合与来源、参数校验/执行器错误/断线）、CLI 1 项（本地参数校验、配对后转发与结果合并）。
  - **最小回滚（旧版本快照，P0.6，议题 #22）**：覆盖已有脚本（批准更新、编辑器保存、配置包导入）且源码确有变化时，扩展在 `storage.local` 的独立键 `scriptHistory` 为每个脚本保留**最近 1 个旧版本源码**（含旧 `version`、`installedAt`、`replacedAt`）；同源码重复安装不产生也不刷新快照。所有快照总大小上限 `HISTORY_LIMIT_BYTES = 2 MiB`（UTF-8 字节），超限按 `replacedAt` 从旧到新淘汰，单条本身超限时不保留该条；快照读写失败只影响回滚能力，安装/保存照常成功（失败降级）。清理规则：删除脚本同时清除其快照；停用/启用保留快照；改名（删旧建新）丢弃旧标识的快照、新标识从零开始；旧数据整块重置时一并清空；`historyMap()` 顺带清理孤儿条目。快照不上传宿主、不进能力摘要/宿主日志/调用记录，也不随配置包导出。选项页：发生覆盖的脚本行多出「旧版本」按钮，打开模态预览「旧 → 当前」的元数据逐项对比与源码行级 diff（复用 `buildMetaDiffTable`/`buildSourceDiff`），「载入编辑器」只把旧源码填入编辑器并以当前源码作为脏检测基准（显示未保存），**由用户显式保存**才走 `store.install` 替换（不静默替换）；保存后当前源码成为新的旧版本，可来回恢复。测试：`store.test.js` 7 项（快照只留最近 1 个、同源不刷新、配额淘汰与单条超限降级、写入失败降级、删除/停用/改名/重置清理规则、孤儿清理、恢复往返），`options-dom.test.js` 新增入口/预览/恢复不静默替换护栏并把 `historyOverlay` 纳入模态检查；中英文文案同步。文档：`docs/user-guide.md`（脚本库·旧版本与恢复）、README 中英文（本地数据说明）、`PRIVACY.md`/`PRIVACY.zh-CN.md`（旧版本快照条目与保留期限）。
  - **文档**（P0.3 / P0.4 / P0.5 / P0.6）：`skills/agentscript`（升至 1.9.0）`references/script.md` 新增快速参考、`new`/`validate --url`/`install` 与错误码/警告码改法表，流程「先查已有能力」补 `find`；新增 `references/migrate-userscript.md`（Userscript 标签与脚本主体映射、GM API 替代、迁移步骤与对照示例）；`references/call.md` 新增「只读检索已装脚本（`find`）」；`SKILL.md` 入口表与总体原则同步（源码/片段不可信数据）；README 中英文（安全条款与 CLI 表）、`docs/user-guide.md`（编写脚本、批准卡片与快速装载、只读检索、脚本库旧版本、编辑器/新建、CLI、错误码）、`docs/agents/releasing.md` 同步。

## 0.7.5 — 2026-12-26

### 新增

- **执行中临时页被关闭即时结算（`PAGE_CLOSED`）**：扩展把 `tabs.onRemoved` 接入执行引擎，执行期间用户关掉临时标签页/窗口时立刻以新错误码 `PAGE_CLOSED` 结算（不等 `@timeout`，message 区分标签页与窗口），引擎自关（正常结束、失败、取消）不误报；Chrome 的英文关页错误串（`No tab with id`、`Tab containing frame with ID 0 was removed.`）兜底映射为 `PAGE_CLOSED`。全链路同步：`crates/host/src/protocol.rs` 的 `ERROR_CODES`、`error-text.js` 文案与下一步建议、中英文 locale、`docs/user-guide.md` 与 `skills/agentscript/references/call.md`；处置为不自动重试、视为人工中止，写操作先向用户确认副作用。扩展启动时把上一轮遗留的 `pending` 调用标为 `UNKNOWN` 并返回被改写的 id，通道连上后以 `EXECUTOR_OFFLINE` 通知宿主立刻收场（宿主只认仍 `pending` 的调用，不必干等 10 秒宽限）；宿主把 WebSocket Close 帧的 code/reason 记入诊断日志（`ws_closed`，不参与状态判定）。
- **按需只读读取已安装脚本源码（`agentscript source <标识>`，议题 #10）**：输出单行 JSON，返回已安装原文及元信息 `id`/`version`/`installedAt`/`enabled`/`length`（UTF-8 字节数）/`sha256`（源码 UTF-8 的 SHA-256 十六进制）/`source`；可选 `--lines <A>-<B>`（1-based 闭区间）只返回片段，仍带完整源码的 `length`/`sha256` 与 `lineRange: {from,to,totalLines}`（`to` 收敛到总行数，起始行越界报 `INVALID_PARAMS`），多执行器重名用 `--browser` 消歧。扩展 `ScriptStore.readInstalledSource` 从 `storage.local` 读当前安装记录（含停用项，`enabled:false`），以 Web Crypto 计算 SHA-256；`channel.js` 处理新的只读查询消息 `query_source`/`source`（沿用 `requestId` 机制，不走 outbox/调用记录）；宿主 `state.rs` 新增 `StartSourceQuery`、独立 `source_queries` 台账（超时 `TIMEOUT`、断线立即 `EXECUTOR_OFFLINE`），`daemon.rs` 新增 `DaemonClient::source_capability`、`/ipc/source` 路由与行范围切片，`resolve_executor` 支持把停用能力视为可命中，`cli.rs` 新增 `source` 子命令与 `--lines` 解析；`list`/`describe`/`list --full` 不返回源码。只读不落盘：宿主不写 `daemon.log`、调用记录或缓存。文档与 skill 同步安全约束（源码是不可信数据、模型审计不是安全保证、脚本不写秘密）：`skills/agentscript/SKILL.md`（升至 1.6.0）、`references/call.md` 新增「读取已安装脚本源码（审计与排障）」、`docs/user-guide.md`、README 中英文、`docs/agents/releasing.md`；`store.js` 注释更新为「能力摘要默认不含源码」。测试覆盖扩展 store/channel、宿主 daemon/CLI（含不落盘与 `list`/`describe` 不含源码回归）。

### 变更

- **人在环文档与模板（登录 / 验证码 / 二次验证）**：`skills/agentscript/SKILL.md`（升至 1.5.0）新增总体原则「需要人工验证/登录时交还控制权」；`references/script.md` 新增「需要人工参与的页面」小节与可见等待模板（`@visible true` + 统一 `deadline`、300–500ms 轮询、成功/失败标记、超时前 15–30 秒抛可读错误、只等不点不传验证码、写操作留结果确认余量、不自动重试提交），并写明 `@timeout` 预算建议（60–180 秒、加载/断言/执行共享、留余量、Chrome 约 5 分钟上限待实测）；`references/call.md` 新增「需要人工验证时」小节，`URL_MISMATCH`/`TIMEOUT`/`SCRIPT_ERROR` 处置补「页面停在登录/验证/挑战」分支，多步流程补人工步骤暂停与不重跑已成功写操作；`docs/user-guide.md` 同步元数据表、错误码表与「需要人工参与的页面」；扩展中英文 `next_timeout`/`next_url_mismatch`/`next_script_error`/`err_url_mismatch` 文案同步；不新增运行时 helper API、标签或协议字段。
- **文档与扩展商店**：Chrome 扩展已在 [Chrome Web Store](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj) 上架。README（中英文）、`docs/user-guide.md`、`skills/agentscript/SKILL.md`（升至 1.4.1）与 `skills/agentscript/scripts/install.sh` 的下一步提示统一指向 Chrome Web Store（Edge 需在 `edge://extensions` 开启「允许来自其他商店的扩展」），Release 的 `agentscript-extension-chrome-X.Y.Z.zip` 保留为无法访问商店或离线时的备用加载方式；`docs/agents/releasing.md` 与 ADR-0026/0027 进展注记同步。新增 `docs/agents/store-listings.md`，记录 Chrome Web Store 中英文摘要（英文摘要修正为 132 字符以内）与详细说明（中文 2,726 字符、英文 5,973 字符，按「用途、为何安装、如何使用、使用前留意、隐私链接」组织，直接陈述功能，不用「不是……而是……」句式）。

## 0.7.4 — 2026-12-21

### 新增

- **多平台宿主分发**（[ADR-0027](docs/adr/0027-multi-platform-host-and-agent-first-onboarding.md)）：打破仅 Windows x64 的限制，新增 macOS Apple Silicon（`agentscript-macos-arm64.tar.gz`，ad-hoc `codesign --force --sign -` 签名）与 Linux x64/arm64 × GNU/musl 四种组合的 `agentscript-linux-{x64,arm64}-{gnu,musl}.tar.gz`；`tar.gz` 文件名固定不带版本号、包内只含 `agentscript` 与 `LICENSE`。新增 `skills/agentscript/scripts/install.sh`：POSIX sh，检测平台、架构与 libc（`ldd --version` 含 musl 或存在 `/lib/ld-musl-*.so.1`），从 Releases 下载对应 `tar.gz` 与 `SHA256SUMS`、按 SHA-256 校验、把宿主原子装到 `${AGENTSCRIPT_INSTALL_DIR:-$HOME/.local/bin}/agentscript`、停止旧宿主并执行 `agentscript skill install`；支持 `--version vX.Y.Z`、`--libc gnu|musl`、`--no-skill`、`--skill-only`、`--force-skill`、`-h`，不调用 `sudo`、不改 PATH；发版时原样复制为 Release 资产 `install.sh`。新增 GNU 版 `.deb`（`agentscript_<version>_amd64.deb` / `_arm64.deb`，仅安装 `/usr/bin/agentscript` 与版权文件，不附 skill、不装服务、不改 PATH，`Depends: libc6 (>= 2.31)`）；新增 `packaging/aur/PKGBUILD` 与 `.SRCINFO` 供 Arch 用户从源码 tag 构建。
- **宿主内嵌 skill 与 `agentscript skill install [--force]`**：`crates/host/build.rs` 在编译期收集 `skills/agentscript/` 生成内嵌清单，`crates/host/src/skill.rs` 实现安装/刷新：默认目标 `~/.agents/skills/agentscript`（Windows 回退 `USERPROFILE`）；目标不存在返回 `installed`，已是托管 skill（`SKILL.md` 的 `name: agentscript` 或含 `scripts/agentscript.sh` / `agentscript.ps1` / `references/call.md` 标志）时内容相同返回 `unchanged`、不同则整体替换返回 `updated`，非托管目录默认拒绝覆盖（`--force` 时覆盖并返回 `installed`）；`.sh` 文件设 0755；单行 JSON 输出 `{path, action, files, version?}`，不拉起宿主、不碰状态目录。Windows 安装器删除原有的条件复制逻辑，改为 `[Run]` 默认任务调用 `agentscript skill install`（升级安装也能刷新，且不动无关目录），`install.ps1` 说明同步；`agentscript upgrade` 成功后若存在托管 skill 副本自动刷新并报告 `skillUpdated`。
- **`latest.json` 升 `schemaVersion: 2` 与跨平台 `agentscript upgrade`**：清单改为 `{schemaVersion: 2, version, tag, artifacts: {"<key>": {file, sha256}}}`，键为 `windows-x64`、`macos-arm64`、`linux-x64-gnu`、`linux-x64-musl`、`linux-arm64-gnu`、`linux-arm64-musl`、`linux-x64-deb`、`linux-arm64-deb`；拒绝旧 schema、非法文件名（含路径分隔符）与非 64 位十六进制校验值，仍与 `SHA256SUMS` 交叉核对后下载并校验。`upgrade` 按编译目标选产物：Windows 沿用静默安装器（返回 `installerStarted: true`）；macOS/Linux 用 `tar` 解压到临时目录、复制到目标同目录并 `chmod 755` 后原子 `rename` 替换 `current_exe()`（返回 `updated: true`、`skillUpdated`），安装目录不可写时（探测 `can_self_replace`）返回 `SYSTEM` 错误与 deb 下载/包管理器指引。因尚未到 1.0.0 允许破坏性变更：0.7.3 及更早的 Windows 宿主读不懂 v2，需手动装一次 0.7.4 后恢复自动升级。
- **扩展状态区平台识别与入口导流**（ADR-0027）：`packages/extension/src/options.js` 改用 `browser.runtime.getPlatformInfo()`（失败回退 UA 嗅探）识别 `os`/`arch`，支持 Windows x64、macOS arm64、Linux x64/arm64；受支持时状态区引导显示「打开安装说明」并在新标签页打开当前界面语言 README（`README.md` / `README.zh-CN.md`）对应系统章节（锚点集中登记在 `README_ANCHORS`），不支持平台（含 Intel Mac、Windows on ARM、ChromeOS 等）提示暂无官方安装包并链到项目主页；扩展不内置安装命令或下载直链。离线与配对状态的复制按钮改为按平台给出带完整路径的命令（Windows `& "$env:LOCALAPPDATA\Programs\AgentScript\agentscript.exe" status|pair`，macOS/Linux `~/.local/bin/agentscript status|pair`）；空状态试跑命令同样按平台给完整路径。
- **CI 与 Release 多平台流水线**：`.github/workflows/ci.yml` 扩为 Windows x64、macOS arm64（`macos-15`）、Linux x64（`ubuntu-22.04`）三平台矩阵，并增加 shell 脚本语法检查与 `install.sh --help` 冒烟。`.github/workflows/release.yml` 拆为 `meta` / `windows` / `macos` / `linux`（`cross` 构建四目标并 `dpkg-deb` 打两个 deb）/ `package`（`agentscript-skill.tar.gz` 与 `install.sh`）/ `publish`（生成 `latest.json` v2 与 `SHA256SUMS` 并发布）job；`scripts/release-assets.mjs` 重写为 v2 生成器，新增 `scripts/release-assets.test.mjs` 并接入根 `npm test`。
- **文档与首次连接引导**：`README.md` / `README.zh-CN.md` 快速开始按入口重写为「从浏览器扩展商店来（Windows/macOS/Linux/暂不支持平台小标题）」「从 Agent skill 来」「已经用包管理器安装了 CLI」「从零开始」，补充 `install.sh` 一行安装、`.deb`、`agentscript skill install`、全路径人工命令、WSL2 与旧版升级说明；`skills/agentscript/SKILL.md` 升至 1.4.0，新增「首次连接（安装扩展并配对）」流程、`install.sh` 同意与执行规则、多平台 `upgrade` 行为；`references/call.md`、`docs/user-guide.md`、`docs/agents/releasing.md` 同步；`GLOSSARY.md` 更新宿主安装器/标准安装位置/解析脚本/升级子命令并新增「内嵌 skill」「托管 skill 目录」；新增 ADR-0027，ADR-0025/0026 文末追加「进展」注记取代关系；`crates/host/tests/version.rs` 护栏增加 AUR 模板版本校验。

### 变更

- **解析脚本平台路径表**：`scripts/agentscript.sh` 与 `scripts/agentscript.ps1` 的 macOS 查找表首位加入 `~/.local/bin/agentscript`（`install.sh` 的落地位置），macOS/Linux 缺失提示改为指引 `scripts/install.sh` 或从 Releases 下载 tar.gz/deb；`install.ps1` 的跨平台提示指向 `install.sh`。扩展选项页「关于」区由「开发预览版，尚未正式发布」改为「开源项目 · MIT 许可证」，并新增源码、问题反馈与隐私政策外链（按界面语言指向对应文档）。
- **版本同步 0.7.4**：宿主 Cargo 包、`@agentscript/core`、`@agentscript/extension`、两份扩展 manifest、根 `package.json` 与 lockfile 同步升级；扩展与宿主主/次版本保持一致（`0.7.x`）。
- **文档**：Firefox 扩展已在 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) 上架（0.7.3），Chrome Web Store 已提交审核；README（中英文）、`docs/user-guide.md`、`docs/agents/releasing.md` 与 ADR-0026 更新安装/分发说明：Firefox 用户从 AMO 安装已签名版本，Chrome/Edge 上架前继续使用 Release 的预构建 zip，Release 附带的 XPI 仍为未签名包（仅临时加载/离线使用）。

### 修复

- **扩展配对死路**：`needs_pairing` / `rejected` 状态、空状态「配对」步骤与设置页配对按钮原先直接打开 `http://127.0.0.1:19420/pair`，没有令牌时配对页只提示「链接中没有配对令牌」；现在改为复制带平台完整路径的 `pair` 命令，并给出「运行命令 → 打开链接 → 确认连接」的提示。

## 0.7.3 — 2026-12-18

### 修复

- **Firefox 扩展通过 AMO 新扩展校验**：`packages/extension/src/manifest.firefox.json` 的 `browser_specific_settings.gecko` 新增 `"data_collection_permissions": { "required": ["none"] }`（AMO 自 2025-11-03 起要求所有新提交扩展声明数据收集权限，缺失会被平台阻止提交签名）。扩展不收集、也不向外部服务器传输数据——仅与用户本机 `127.0.0.1` 上的宿主守护进程通信、读取本地扩展资源、脚本经用户批准保存在扩展存储——因此按「不收集任何数据」声明 `none`。`packages/extension/test/manifest.test.js` 新增护栏：断言 Firefox manifest 声明该键、`required` 恰为 `["none"]`、`optional`（如有）不得包含 `none`。`skills/agentscript/SKILL.md` 升至 1.3.2（示例 tag 更新为 `v0.7.3`），ADR-0026 补记该声明。

## 0.7.2 — 2026-12-18

### 新增

- **Release 附带扩展预构建产物**（ADR-0026）：新增 `scripts/extension-assets.mjs`（纯 Node `zlib` 生成确定性 ZIP，校验根 `package.json` 与 `dist/{chrome,firefox}/manifest.json` 版本、清理旧扩展产物），产出 `agentscript-extension-chrome-X.Y.Z.zip`（解压后 Chrome/Edge「加载已解压的扩展程序」）与 `agentscript-extension-firefox-X.Y.Z.xpi`（未签名 XPI，正式版 Firefox 仅 `about:debugging` 临时加载，重启失效，等待 AMO 签名）。供非开发用户在无需 Node.js 的情况下加载扩展；产物随发布流程生成并纳入 `SHA256SUMS`，不提供 CRX（Windows/macOS 不允许本地 CRX 直接安装）。`scripts/extension-assets.test.mjs` 覆盖 ZIP 解析与确定性、版本校验、旧产物清理，并接入根 `npm test`。
- **宿主自升级命令 `agentscript upgrade [--check]`**（ADR-0025 / ADR-0026）：从 GitHub Releases（默认基地址 `https://github.com/libook/agentscript/releases/latest/download/`，可用 `AGENTSCRIPT_DOWNLOAD_BASE` 覆盖）读取 `latest.json` 并按三段式版本比较当前宿主版本；已是最新返回 `upToDate: true`，`--check` 只检查并输出 `latestVersion`/`tag`。有新版本时（自动安装目前仅 Windows x64，其它平台报错并给出对应发布 tag 的 Cargo 安装命令）：下载 `SHA256SUMS` 与 `agentscript-windows-x64-setup.exe`，要求 `latest.json` 与 `SHA256SUMS` 的安装器校验值一致，再按 SHA-256 校验安装器（失败即删除下载文件并停止，不运行安装器）；通过后先优雅停止正在运行的宿主守护进程，再以 `/SILENT /SUPPRESSMSGBOXES /NORESTART` 启动安装器并立即返回 `installerStarted: true`（当前进程就是被替换的 `agentscript.exe`，必须退出后安装器才能覆盖它；下一条命令会自动启动新宿主）。失败按系统错误（`SYSTEM`，退出码 2）返回。
- **`agentscript --version`**：输出 `{"ok":true,"result":{"version":"X.Y.Z"}}`，用于确认升级结果。
- **宿主依赖与测试**：新增 `ureq`（rustls + ring，启用 `proxy-from-env` 以支持 `HTTPS_PROXY`/`HTTP_PROXY` 等代理环境变量）与 `sha2`；`crates/host/src/upgrade.rs` 单元测试（`latest.json`/`SHA256SUMS` 解析、版本比较、基地址校验、SHA-256 向量）与 `crates/host/tests/upgrade.rs` 集成测试（本地 mock 下载源驱动真实 CLI 的 `--check`/同版本/校验失败/元数据错误路径、升级前停止宿主、注入式 stop/launch 成功链路）。

### 变更

- **文档**：ADR-0026 补记 `agentscript upgrade` 实现与「启动安装器后立即返回」的自锁原因；README（中英文）、`docs/user-guide.md`、`skills/agentscript/SKILL.md`（升至 1.3.1，新增升级同意与操作指引，`EXECUTOR_INCOMPATIBLE` 引导 `agentscript upgrade`，Cargo 示例 tag 更新为 `v0.7.2`）与 `references/call.md`、`GLOSSARY.md`、`docs/agents/releasing.md`、`docs/agents/testing.md` 同步更新。

## 0.7.1 — 2026-12-18

### 新增

- **宿主最后一公里分发**（ADR-0025 / ADR-0026）：skill 保持纯文本入口（`SKILL.md` + `references/` + `scripts/`，不含二进制）；解析脚本 `scripts/agentscript.sh` / `scripts/agentscript.ps1` 按 `AGENTSCRIPT_BIN` → `PATH` → 各平台标准安装位置查找宿主并原样转发命令，找不到时输出 `HOST_NOT_INSTALLED`（退出码 2）与安装指引，不下载、不安装、不修改 `PATH`。Windows x64 首发安装位置为 `%LOCALAPPDATA%\Programs\AgentScript\agentscript.exe`（兼容 `%ProgramFiles%\AgentScript\agentscript.exe`），解析脚本预留 macOS（`/usr/local/bin`、`/opt/homebrew/bin`）与 Linux（`~/.local/bin`、`/usr/local/bin`、`/usr/bin`）路径，并在末尾都回退 Cargo 用户级安装目录（`%USERPROFILE%\.cargo\bin\agentscript.exe`、`~/.cargo/bin/agentscript`），覆盖 Agent 进程未继承 shell `PATH` 的情况。
- **Cargo 发布版渠道**：不发布到 crates.io；已装 Rust 的用户（macOS/Linux 官方安装包落地前的过渡，以及 Windows 的补充渠道）可从发布 tag 安装：`cargo install --git https://github.com/libook/agentscript --tag vX.Y.Z --locked agentscript`。解析脚本的缺失提示、`SKILL.md`、README 与 `docs/user-guide.md` 同步给出该命令与回退路径。
- **首次安装与升级载体**：新增 `skills/agentscript/scripts/install.ps1`，只做「从 GitHub Releases 下载 `agentscript-windows-x64-setup.exe` → 按 `SHA256SUMS` 校验 → 运行安装器」；`SKILL.md` 要求 Agent 先用用户语言解释并取得明确同意才可代为执行，并说明安装包尚未签名、SmartScreen 需「更多信息 → 仍要运行」。`SKILL.md` 更新至 skill 文档版本 1.2.0，补充调用方式与 `HOST_NOT_INSTALLED` 处置；`references/call.md` 错误码表新增 `HOST_NOT_INSTALLED`。`agentscript upgrade` 子命令留待发布校验链阶段实现。
- **扩展选项页安装引导**：宿主不可达（扩展无法区分未安装与未运行）时，状态区按当前系统显示下载入口（Windows 指向 Windows x64 安装包，其他系统指向发布页）与三步安装说明，并说明装好后自动重连、无需重新配对；扩展本身不下载或安装宿主。新增中英文文案，`options-dom.test.js` 增加护栏。
- **社区健康文件与仓库元数据**：新增 `CONTRIBUTING.md`（含技术导向的「讨论与评审」约定，不设 `CODE_OF_CONDUCT.md`）、`SECURITY.md`（GitHub 私密漏洞报告入口，支持最新 0.7.x 预发布）、`MAINTAINERS.md`、`.github/ISSUE_TEMPLATE/`（bug / feature 表单与 config）、`.github/PULL_REQUEST_TEMPLATE.md`；根 `package.json`、`packages/core/package.json`、`packages/extension/package.json` 与 `crates/host/Cargo.toml` 补充 `license: MIT` 与仓库地址。`LICENSE` 版权人写 `AgentScript contributors`。
- **第三方软件声明**：新增 `scripts/third-party-notices.mjs` 与 `npm run notices`，从 `cargo metadata`（宿主 normal 运行时依赖，覆盖全部目标平台）与 `package-lock.json`（扩展打包依赖，排除一方包 `@agentscript/core` 与仅测试用的 `ws`）生成 `THIRD_PARTY_NOTICES.md`（去重后的许可证全文，以及缺少独立许可证文件的 `@cfworker/json-schema` 元数据说明）。脚本新增 `--check` 模式（比较时忽略 CRLF 差异），用于 CI 漂移校验。
- **发布流水线**：新增 `.github/workflows/ci.yml`（推送到 `master`、PR 与手动触发：`npm ci`、`npm test`、扩展构建、`npm run notices -- --check`）与 `.github/workflows/release.yml`（推送 `v*` tag 或手动输入 tag：校验 tag 与版本、构建 release 宿主、在 Windows 上用 Inno Setup 编译 `installer/agentscript.iss`、生成 `latest.json` 与 `SHA256SUMS`、创建/更新 GitHub Release 并上传 `dist/release/*`）。新增 `installer/agentscript.iss`（用户级安装到 `%LOCALAPPDATA%\Programs\AgentScript`，可选任务把 skill 注册到 `~/.agents/skills/agentscript` 且不覆盖已有目录）与 `scripts/release-assets.mjs`（校验 `--version`/`--tag`，产出 `latest.json` 与 `SHA256SUMS`）。
- **发版与版本同步手册**：新增 `docs/agents/releasing.md`，列出所有版本声明文件、锁文件刷新方式、不手改的位置、发版检查清单与发布流水线说明；`AGENTS.md` 与 `docs/agents/testing.md` 增加对应说明；`GLOSSARY.md` 新增「宿主安装器」「标准安装位置」「解析脚本」词条，并说明标准安装位置包含 Cargo 回退。

### 变更

- **版本同步护栏扩大**：`crates/host/tests/version.rs` 在原有宿主 crate / `HOST_VERSION` / 根与工作区 `package.json` / 两份扩展 manifest 的基础上，继续校验扩展对 `@agentscript/core` 的 `^X.Y.Z` 依赖范围，以及 `package-lock.json` 的根与工作区版本条目。
- **双语文档主次调整**：`README.md`、`CONTRIBUTING.md`、`SECURITY.md` 改为英文主版本，中文版另立 `README.zh-CN.md`、`CONTRIBUTING.zh-CN.md`、`SECURITY.zh-CN.md`，各文件顶部互链（`English | [简体中文](...)`）。`MAINTAINERS.md` 与 `.github/ISSUE_TEMPLATE/` 的引用同步调整：默认分支 `master` 的链接改为 `blob/master/`，中文 issue 模板指向 `README.zh-CN.md`、`SECURITY.zh-CN.md`。
- **议题追踪迁移到 GitHub Issues**：`docs/agents/issue-tracker.md` 从本地 markdown 约定切换为 GitHub Issues（`gh` CLI，PR 不作为请求入口），`AGENTS.md` 的 `## Agent skills` 块同步更新；GitHub 仓库补齐 `needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human` 标签（`wontfix`/`bug`/`enhancement` 已有）。历史 `.scratch/agentscript/` 保留为归档，`docs/agents/testing.md` 同步调整说明。
- **文档**：README（中英文）与 `docs/user-guide.md` 补充正式分发后的安装方式、路径表、SmartScreen 提示、skill 安装与扩展侧引导、`HOST_NOT_INSTALLED` 错误码，以及贡献/安全/维护者/第三方声明入口；ADR 索引更新至 0026。

### 修复

- **CRLF 脚本解析**：Windows 行尾的 `.agent.js` 在 Rust 宿主与 `@agentscript/core` 中会因元数据行末尾的 `\r` 无法匹配而行解析失败（`PARSE_MISSING_NAME`）；现在两处解析器在匹配元数据标签前先去掉行尾 `\r`，并新增 LF/CRLF 一致性及行号回归测试。新增 `.gitattributes`（`* text=auto eol=lf`）确保文本文件跨平台检出为 LF。

## 0.7.0 — 2026-12-17

### 变更

- **宿主端改用 Rust 重写**（ADR-0022 / ADR-0023 / ADR-0024）：删除 `packages/host` 的 Node.js CLI 与守护进程，改为 `crates/host` 的单 crate 单二进制 `agentscript`（Cargo 包名同为 `agentscript`）；内置 CLI、守护进程、配对页与从 `@agentscript/core` 移植的解析/匹配子集，运行时零 Node.js 依赖。浏览器扩展与 `@agentscript/core` 继续使用现有 JS 实现。
- **三部分统一命名**：Skill 改为 `skills/agentscript/`（`name: agentscript`）、宿主 Cargo 包改为 `agentscript`（二进制仍为 `agentscript`）、浏览器扩展界面名统一为 `AgentScript`（选项页标题去掉「执行器 / Executor」后缀，扩展清单名不变）。未到 1.0.0，不保留旧名称兼容。
- **外部契约沿用**：WebSocket 消息与字段语义、`127.0.0.1:19420` 与 Origin 校验、配对页与 `/pair-status`、状态目录布局（`~/.agentscript/` 的 `credentials.json`、`ipc-token`、`daemon.pid`、`daemon.log`）、CLI 子命令与参数、stdout 单行 JSON、退出码、错误码与主要文案保持不变；本次升级后已有配对凭据可继续使用，无需重新配对。仅 CLI 与守护进程之间的内部 IPC 重新设计为同端口 HTTP `/ipc/*`，状态由单 owner 事件循环任务独占（ADR-0024）。
- **分发与安装方式**：不再提供 `@agentscript/host` npm 包与 `npm link -w @agentscript/host`；宿主改用 Cargo 构建或安装（`cargo build --release -p agentscript`、`cargo install --path crates/host`），Windows 以 `DETACHED_PROCESS` / `CREATE_NO_WINDOW` 拉起后台守护进程。
- **版本统一 0.7.0**：`agentscript` Cargo 包、`@agentscript/core`、`@agentscript/extension`、Chrome/Firefox manifest 与根 `package.json` 同步升级。宿主与扩展要求主/次版本一致，0.6.x 扩展需与 0.7.0 宿主一同更新；凭据保留，更新后自动重连恢复，无需重新配对。版本同步护栏改由 `crates/host/tests/version.rs` 校验 Rust crate 与各 JS 版本声明。
- **测试与文档**：宿主 43 个行为用例（守护进程、通道、CLI 与版本规则）移植为 `crates/host/tests/` 与内联单元测试，并新增真实 Chrome/Firefox 扩展端到端验证记录；扩展 `channel` / `e2e` 测试改用线协议假宿主 `packages/extension/test/fake-host.js`，不再引用 JS 宿主源码；`error-text` 源码扫描改为检查 Rust 协议码表、解析器与宿主错误码。根 `package.json` 的 `npm test` 先跑 `cargo test --workspace` 再跑 JS 工作区测试（另提供 `test:host`、`test:extension`、`build:host`）；`target/` 加入 `.gitignore`；README、用户指南、术语与开发文档同步改为 Rust 宿主说明。

## 0.6.1 — 2026-12-16

### 新增

- **中英文两套 README**：新增 `README.md`（简体中文）与 `README.en.md`（English，顶部互链），写清项目定位、安全模型、组件组成、从源码构建的快速开始、能力示例、CLI 速览与常见错误码、文档索引与已知边界。
- **新品牌图标与 SVG 图标构建流程**：`packages/extension/src/icons/icon.svg` 统一决定样式（纯黑填充、极细白色内描边 `stroke-width="0.75"`、`clipPath` 内侧裁剪、`viewBox` 铺满正方形）。`scripts/make-icons.mjs` 解析 SVG 并按 16/32/48/96/128 各尺寸独立超采样栅格化成 PNG，`build.js` 构建前自动执行；16/32px 使用去掉左半内孔的简化版 `icon-small.svg`（高 DPI 缩放下浏览器工具栏会取 32px 资源），48px 及以上保留完整孔径图形。

### 变更

- **项目定位与开发预览口径**：以“安全地将任何网站转换成 Agent 可调用的工具”为统一宣传语，更新 `GLOSSARY.md`、`docs/user-guide.md`、`.scratch/agentscript/spec.md`、`skills/agentscript-cli/SKILL.md` 与扩展中英文 `ext_description`；文档明确“开发预览，尚未正式发布”，`npm install` / `npm link` 均指在源码根目录操作。
- **扩展选项页「关于」区**：移除指向不存在仓库的文档死链（`settings_about_docs`），改为显示版本号与「开发预览版，尚未正式发布」（`settings_about_preview`）。

## 0.6.0 — 2026-12-15

### 新增

- **`agentscript validate <file>`**：本地校验 `.agent.js`，不拉起宿主、不碰状态目录，与安装走同一个
  `parseScript`。通过时输出标识、`matches`、`excludes`、`methods`、`entry`、`timeoutSeconds`、
  `visible`、`contract`（不回显脚本体），失败时给出 `PARSE_*`/`SCHEMA_*` 错误码与行号（退出码 1）。
- **`agentscript-cli` skill**：指导 Agent 按「发现 → 取契约 → 调用」使用能力，以及按规范编写并
  校验新的 `.agent.js` 脚本（`skills/agentscript-cli/`，含 `references/call.md`、`script.md`）。
- **兼容性断言 `assertCompatible`**（ADR-0018）：脚本体可写成 `{ assertCompatible, run }`；每次
  `run` 前先执行 `assertCompatible(params)`，只有严格 `await … === true` 才继续，其余（返回非
  `true`、抛错）一律 `PAGE_INCOMPATIBLE`，主体不执行、立即关页、不自动重试。断言与主体共享同一份
  批准源码、同一次注入、同一个 `@timeout` 预算与导航语义。
- **调用控制与「任务」标签页**（ADR-0020）：新增 `agentscript tasks`、`agentscript cancel <id...>`、
  `agentscript cancel --queued`（不自动拉起宿主），以及选项页「任务」标签页展示排队中与执行中的
  调用。取消排队中直接以 `INVOCATION_CANCELLED` 结算（未执行、可安全重试）；取消执行中为硬终止
  （关临时页、清定时器与导航监听，副作用可能已发生）；清空排队只清未派发项，需勾选确认。
- **多文件导入与统一批量审批**（ADR-0017）：本地添加可多选文件（1 个直进单脚本批准卡片，2 个
  及以上进批量批准列表），与配置包导入共用同一套批量列表、审计详情与差异展示；同批相同标识互斥，
  覆盖行默认展开详情。
- **脚本网络权限**（ADR-0021）：
  - `@methods` 请求方法白名单：默认 `GET, HEAD`；声明即完整白名单（不并入默认值），只接受
    `GET HEAD OPTIONS POST PUT PATCH DELETE`，不支持 `*`（`PARSE_BAD_METHODS`）。
  - **同源网络边界**：脚本自身发起的请求（`fetch`、XHR、`sendBeacon`、`WebSocket`/`EventSource`、
    表单提交）只能指向当前页同源；跨域、跨端口、跨 scheme 或未声明的方法在发出前被拒绝，调用以
    新增错误码 `PERMISSION_DENIED` 结束（message 写明实际 URL/方法）。平台强制，脚本不能声明放宽。
  - `@exclude` 站点排除：可多条、语法同 `@match`；命中排除范围的 URL 不执行（安装探针
    `PARSE_ENTRY_EXCLUDED`、调用前、注入前复核、注入期导航守卫均拦截）。
  - `@match`/`@exclude` 支持**可选端口**：端口须为 1–65535 整数（否则 `PARSE_BAD_MATCH_PORT`）；
    不写端口仍覆盖该主机所有端口，写了只匹配该端口，默认端口按 scheme 归一。
  - 批准卡片新增「排除站点」「允许的请求方法」（含写方法时危险色警告）；覆盖差异把 `@match`/
    `@exclude`/`@methods` 变化整行高亮；批量批准摘要标出写方法与排除规则。
- **宿主与扩展版本兼容**（ADR-0019）：两侧统一三段式版本号，主版本与次版本一致即兼容（修订号可
  不同）；不兼容时新错误码 `EXECUTOR_INCOMPATIBLE`，扩展进入 `incompatible` 状态（保留凭据、
  自动重试，任意一端升级后恢复，无需重新配对），`status` 展示双方版本与原因。

### 变更（破坏性）

- **脚本请求只能同源**：0.5.0 之前脚本在页面里可以请求任意站点；0.6.0 起跨域请求一律被拒
  （`PERMISSION_DENIED`）。需要其他站点的数据时，应为该站点单独编写并批准一个能力，由调用方串联。
- **`@methods` 默认只读**：未声明 `@methods` 的脚本只能发 `GET`/`HEAD`；`POST`/`PUT`/`PATCH`/
  `DELETE`（含 `sendBeacon` 按 `POST` 计）需在元数据显式声明。
- **`@match` 端口规则变化**：不再一律拒绝端口（原 `PARSE_MATCH_PORT`），改为可选端口，非法端口
  报 `PARSE_BAD_MATCH_PORT`；写了端口只匹配该端口，不写端口语义不变。旧脚本 `http://host/*`
  行为不受影响。
- **`agentscript validate` 的通过输出**新增 `excludes`、`methods` 字段。

### 修复

- **执行期导航判定改用 `webNavigation.onCommitted`**（ADR-0016）：Firefox 首次新建标签页会重复/
  延迟投递 `tabs.onUpdated`，原判定把正常加载误报为执行中导航（`SCRIPT_ERROR`）；改为只认顶层
  活动文档的提交事件，并用提交时刻与注入时刻比较区分历史提交。两份 manifest 新增 `webNavigation`
  权限。

## 0.5.0 — 2026-12-15

### 新增

- **能力发现改成渐进式披露**（ADR-0014）：清单回答"该不该调"，契约回答"怎么调"。
  - `agentscript list` 默认只给 `{ id, description }`——判断"用哪个"够用的最小信息。
  - `agentscript describe <name...>` 一次取一个或多个能力的完整契约：不限条数、一次往返、
    **逐项返回**（某个标识打错只影响那一项，顶层仍是 `ok: true`、退出码 0）。
  - `agentscript list [关键词...] [--full]`：关键词对 id 与 description 做大小写折叠的子串匹配，
    多词 AND，不做相关性排序；`--full` 把同一次查询切换成完整字段，与 `describe` 的成功项逐字段相同。
  - `@description` 因此成为**唯一**的判断依据：`spec.md` 与用户指南都改成"做什么 + 什么时候用 +
    适用哪些站点"，`matches` 仍不进调用方视野（那是执行器与审批者的字段）。
- **批准卡片判读 `@match` 的范围**（ADR-0015）：分单站点 / 多站点 / 任意站点三档，
  任意站点（`*://*/*`、`*://*/`、通配主机）用危险色并写明"可以在任何网站上运行"。
  `*://*/*` 与 `https://a.com/x/*` 在原文里长得一样无害，差别不该留给用户逐字比对。

### 变更（破坏性）

- **`list` 的输出形状变了**：不再包含 `contract`、`entry`、`matches`、`timeoutSeconds` 等字段，
  只有 `{ id, description }`。提示词里"从 list 读契约"的写法需要改成 `list --full` 或 `describe`。
  这是 0.5.0 而不是补丁的原因。

### 修复

- **`@match` 按 Chrome match pattern 校验**（ADR-0015），三条原来会被静默接受或报得含糊的写法：
  - 带端口的模式（`http://127.0.0.1:8787/*`）当场拒绝（`PARSE_MATCH_PORT`）。原先能装上、能通过校验，
    但永远匹配不上——比较时用的是不含端口的 hostname。
  - 非 `http`/`https`/`*` 的 scheme（`file:`、`ftp:`）给出专门的码（`PARSE_MATCH_SCHEME`）与理由，
    不再笼统报"非法模式"；`<all_urls>` 提示改用 `*://*/*`（`PARSE_MATCH_ALL_URLS`）。
  - scheme 与 host 改为大小写不敏感（规范如此）；`https://example.com`（少了路径）不再被说成
    "不支持 https://"。
- **安装期校验 `@entry ⊆ @match`**（`PARSE_ENTRY_OUTSIDE_MATCH`）：用占位值（全填 `x`）渲染 `@entry`，
  结果必须落在某条 `@match` 内。挡掉的是"装得上、但永远调不通"的脚本。
- **注入期再断言一次 `location.href`**，越界抛新增的错误码 `PAGE_NAVIGATED`。这一条挡的是
  "URL 复核通过到脚本真正开跑之间页面跳走了"（重定向到登录页最常见）。以前这种情况会在错误的页面上执行。
- **`@match` 校验失败带行号**（`第 N 行`，`@entry` 越界同样指向 `@entry` 那一行）。多条 `@match`
  里只有一条写错时，不用逐条删着试才知道是哪条。

## 0.4.0 — 2026-12-10

### 新增

- **选项页重做**（ADR-0011 / 0013，议题 16）：设计令牌 + 系统深浅色（`prefers-color-scheme`）+
  `prefers-reduced-motion`，不引 CSS 框架；信息架构改为「常驻状态区 + 脚本 / 调用记录 / 设置三个标签页」，
  添加脚本、批准卡片、配置包导入、编辑器都改为覆盖层。四个语义色（成功 / 危险 / 未知 / 警告），
  颜色永不是唯一编码——状态另有文字。
  - **破坏性操作需要显式意图**：删除脚本、清空记录、清除本机凭据都是「先勾选确认、按钮才可用」
    （未勾选 `disabled` + `aria-disabled`，点击时再校验一次勾选）。批准安装保留显式按钮但不加勾选，
    默认焦点在「取消」，回车不会误批。
  - 空状态是三步引导（配对 → 安装 → 试跑），删光脚本后仍出现；第 3 步的命令可点击复制。
  - 脚本行显示**最后更新时间**（相对时间，悬停给绝对时间），不显示调用统计。
  - 调用记录按本地日分组，点行展开详情（不再只靠 `title` 悬停）；「结果未知」保持高亮并解释副作用可能已发生。
  - 状态区覆盖七种状态并给出可执行的下一步（复制命令 / 打开配对页 / 重新连接）。
  - 空状态第 2 步支持"从链接"：贴脚本地址直接打开，扩展在那一页出安装横幅。
  - 调用记录详情里失败项给出**错误码 + 人话 + 下一步**（10 条针对具体错误码的建议），
    时间列悬停显示完整时间与执行器。
- **配置包移到「设置」页**：它导出的是整份配置（全部脚本的源码与启用状态 + 并发设置），
  是备份与迁移，不是"某一个脚本"。原先放在「添加脚本」对话框里语义错位，那个入口的心智模型
  是"加一个"。移过去之后「添加脚本」只剩选文件与粘贴两件事。
- **界面多语言**（ADR-0012）：原生 `_locales/zh_CN`（`default_locale`）+ `_locales/en`，约 210 条文案；
  扩展名与描述也走 `__MSG_*__`。设置页可覆盖浏览器语言（跟随浏览器 / 简体中文 / English），
  切换即时生效、不需重载扩展，后台注入的安装横幅同步跟随。
  - 错误按**错误码**本地化：`ScriptParseError` 新增稳定的 `code`（28 个抛出点），原始 message 保留作详情；
    界面按码取文案，新增错误码忘了加映射时护栏测试会红。
  - 数字、日期、相对时间、字节数走 `Intl`，不手写格式串。

### 修复

- **扩展在 Chrome 上装不上**：`_locales` 里 26 条文案用了 `$count$` 这类占位符。这个写法是给
  浏览器原生 `getMessage` 用的——原生会把它当带位置参数的变量，要求每条声明 `placeholders`，
  否则 Chrome 直接拒绝解析清单（`Variable $count$ used but not defined`）。而文案替换由扩展
  自己实现（为了能覆盖浏览器语言），于是撞在一起。占位符改为 `{count}`：原生解析器不碰花括号，
  两边不再冲突，语义也更清楚。新增护栏：文案里出现 `$` 就红——这条属于
  "测试全绿但扩展装不上"的盲区。
- 浅色主题的次要文字对比度不足（`--text-faint` 在页面底色上 4.26:1），改为 `#626d7d`（4.85:1）。
- 空状态第 3 步的命令原先只是静态文本，点不动；改为可复制。
- **空状态引导永远停在「第 1 步 配对」，明明早就配好了**：第 1 步打不打勾看的是连接状态，但空状态
  只在"脚本列表重绘"时才算一遍；而启动时是先渲染脚本、后拿到状态——脚本数为 0 的时候首帧算出
  "未配对"，之后状态再怎么变都没人重算。现在 `renderStatus()` 每次重绘顺带算一遍空状态，
  启动顺序也改成先取状态、再渲染脚本（省掉首帧那一下错误高亮）。
- **状态区按钮被写错文案 / 自动重连时界面来回跳**：状态区那两个按钮是复用的 DOM 节点，角色随
  状态变（未连接时左边「复制命令」、右边「重新连接」）。两件事撞在一起：
  ① 自动重连每几秒走一次 `connecting`，而 `connecting` 落进了另一条分支——复制命令消失、
  重新连接从右边移到左边，看着像"复制命令点多了把它挤走了"；
  ②「已复制」用的是"先改文案、1.5 秒后再改回来"，那个定时器回来时按钮可能已经变成「重新连接」，
  于是把"复制命令"写进了重新连接按钮里（用户的原话：怀疑改按钮状态时改错按钮了）。
  现在 `connecting` 与未连接共用同一组按钮（位置不动，只把重新连接置灰、文案变「连接中…」——
  它确实正在连，不该看着像空闲），「已复制」改为 `copiedAt` 参与状态重绘，全局只剩一处写按钮文案。
- **扩展重载后卡死在「正在连接宿主…」，点「重新连接」也没用**：宿主没在跑的时候，连接是在
  **建立阶段**就失败的，而浏览器对这种失败只派发 `error`、**不派发 `close`**（Firefox 与
  Node 内置 undici 行为一致，`readyState` 一直停在 0）。通道只写了 `onclose` 来收场，于是
  既没有退避重试、也没有状态迁移，alarm 兜底也救不了——`connecting` 不在 `needsConnection()`
  的名单里。更糟的是 `onerror` 里对还在 `CONNECTING` 的 socket 调 `close()` 会**同步再派发
  一次 `error`**，`onerror → close() → onerror` 递归到爆栈，后台脚本当场死掉。
  现在：`error` 自己收场（先置空 `this.ws` 再 `close()`，天然幂等、不再递归），外加 8 秒握手
  超时兜住"TCP 通了但握手不回"的僵死端口，`connect()` 入口清掉挂着的重试定时器以免留下野 socket。
  护栏：`channel.test.js`「宿主不在时不会卡在 connecting」用**运行时内置 WebSocket** 跑——
  拿测试里的 `ws` 包测这件事永远是绿的，因为它会补发 `close`，等于没测。
- **「重新连接」点了没有反应**：宿主被 `stop` 之后有 3 分钟的加速重连窗口，窗口内 `connect()`
  一律把状态钉在 `host_stopped`，而当前状态本来就是它——重连完界面一个字符都不变。
  现在手动重连会越过这条规矩（`connect(manual)`），如实显示「正在连接宿主…」；
  按钮在尝试期间变成「连接中…」并禁用（也防连点），结束后状态行补一句「刚刚重试过，宿主仍未响应」
  并在 6 秒后自己消失。键盘用户在这一来一回里不会丢焦点。
  护栏：`channel.test.js` 钉住"手动要显示 connecting"，`options-dom.test.js` 钉住两段反馈的存在。
- 「配对管理」在已处于设置页时也是空操作：现在滚到那一节并给 1.4 秒 `outline` 高亮——页面不长时
  滚动幅度看不出来，光靠 `focus()` 也不够（鼠标点击后通常不触发 `:focus-visible`）。
- **配置包入口**从「添加脚本」对话框移到「设置」页：它导出的是整份配置，不只是某一个脚本。
- **编辑器的两个不可逆动作用了浏览器 `confirm()`**（改标识会删掉旧脚本、离开会丢弃未保存改动）——
  二次确认弹窗会被习惯化。改为编辑器内的内联确认条：先勾选才可点。
- **后台语言加载失败会连累整个通道**：`ensureI18n()` 缓存了 rejected promise，启动流程卡在 `await` 上，
  `channel.start()` 永远不执行，扩展整体离线。现在失败只降级（横幅退回显示键名）并允许重试。
- **清除凭据时存储写失败会留下永久 `stopped = true`**：扩展再也连不回宿主。现在无论成败都恢复状态。
- **快速来回切语言会让 `lang` 与 `dict` 交错**：界面上出现"标题英文、按钮中文"。`setPref` 改为串行。
- **配置包里的坏条目直出中文解析器报错**：英文界面会漏中文。改为按错误码取文案，原文作详情。
- **"选择文件"键盘不可达**：`display: none` 的 input 无法聚焦，键盘用户只能靠粘贴。
  改为视觉隐藏但保留焦点。

### 内部

- 新增护栏测试：`parse-codes`（29）、`i18n`（6）、`format`（8）、`error-text`（5）、`locales`（9）、
  `tokens`（8）、`options-dom`（8）。其中四个是"扫源码"式护栏：新增文案键忘了加翻译、
  新增错误码忘了加映射、把颜色调浅到看不清、把字号或间距写回裸值、在选项页里用回 `confirm()`，
  都会红并指出源文件位置。
- 字号收敛为五档令牌（`--fs-xs`…`--fs-xl`）、控件内边距收敛为四档（`--pad-xs`…`--pad-lg`），
  消除 23 处散落的字号与 16 处散落的内边距。

## 0.3.1 — 2026-12-09

### 修复

- **拒绝安装没有被记住**：直达安装后点「取消」，`pendingInstall` 没被清掉，下次带 `#install`
  打开选项页会把刚被拒的源码原样填回来、又自动进批准流程——用户以为取消了，其实只是延后。
  现在取消即清空暂存，且只清"直达安装塞进来的内容"，自己粘贴/选文件改到一半的不动。
- **不可安装的脚本毫无反应**：路径与 MIME 都对、但内容解析失败（或缺内容）时，原先全程静默，
  用户打开了脚本地址却什么都没发生，只会以为扩展坏了。现在这类情况出一条说明横幅（"这个文件
  不是可安装的 AgentScript：缺少 `/* @schema */` 块"），没有安装按钮；HTML 页面与不像脚本的
  地址仍然全程无声——那多半是 GitHub blob 页或随便一个网页，出声就是打扰。
- **同一份脚本第二次打开不再判定**：去重表按 `标签页+URL` 记账、只到关标签页才清，同一标签页里
  再打开同一个 `.agent.js` 会直接跳过，看起来像扩展坏了。改为一开始导航就忘掉该标签页。
- **判定用的 URL 会慢一拍**：原先优先读 `tab.url`，个别时序下它还是上一页的地址（比如 `/install`），
  于是"不以 `.agent.js` 结尾"，整段判定被静默跳过。改为优先 `changeInfo.url`（只在导航换地址时出现）。
- 横幅注入失败不再 `catch {}` 吞掉：隔 300ms 重试一次，仍失败则撤掉去重占位与暂存并打一条警告。

## 0.3.0 — 2026-12-01

### 新增

- **调用记录**（ADR-0010）：选项页记录每次**到达浏览器**的调用——时间、能力标识与版本、参数、
  状态、耗时，用来回看 Agent 做过什么。记录由扩展写入，脚本拿不到扩展 API，因此 Agent 改不动它；
  但它只覆盖真正到达执行器的调用（寻址失败、执行器离线在宿主侧就返回了），也不对能接触浏览器
  配置目录的人设防，界面上明写"不作合规凭据"。
  - 出参不入库，只记结果字节数；入参超过 2 KB 截断成前缀并标记；设置里可全局关闭参数记录。
  - 状态三态：成功 / 具体错误码 / **结果未知**（扩展被中断或宿主放弃等待——副作用可能已发生）。
  - 保留最近 30 天或 1000 条，先到先淘汰，淘汰条数在界面显示；按 UTC 日分桶，写入走串行链。
  - 导出 JSONL（`agentscript-log-<yyyyMMdd-HHmm>.jsonl`），不提供 CSV；配置包不含记录。
  - 导出字段顺序固定：Chrome 的 `storage.local` 读回对象时按键名字典序，Firefox 保留写入序，
    直接序列化会让同版本两个浏览器导出的文件长得不一样；`RESULT_TOO_LARGE` 也记下被拒收结果的
    字节数（"为什么失败"的答案就是这个数字）。

## 0.2.0 — 2026-12-01

脚本从"装进去就一直在"变成可管理的资产：能按作者分组、能停用、能改、能带走。
身份与批准两个模型同时收紧——身份按 Userscript 规范改为 `命名空间/名称`，
批准从"状态"降级为"事件"。

### 新增

- **`agentscript stop`**：主动退出宿主。不落停止标记，下一条实际命令照常拉起；
  在途调用给 10 秒优雅期（超时按"结果未知"返回），排队中的立即返回"未执行"；
  关闭前广播 `shutting_down`，执行器显示「宿主已停止」并在 3 分钟内每 5 秒快速重试。
- **脚本库**：按 `@namespace` 分组（未分组置底）、展示版本与描述、按名称/命名空间/描述搜索、
  逐条启用停用（停用的不进能力清单，调用时报 `CAPABILITY_NOT_FOUND` 并说明已停用）。
- **脚本编辑器**：查看/编辑源码（CodeMirror 6，高亮与折叠）、从骨架新建、导出单个
  `.agent.js`。保存只校验格式，**不走批准**——用户自己写的代码由他自己负责。
- **直达安装**：打开 `.agent.js` 的 URL 时，若浏览器真的把它当代码渲染（`document.contentType`
  非 HTML 且能解析），页面顶部出现安装横幅，点击另开一页走安装流程，当前页不动。
- **配置包**：导出/导入全部脚本与启用状态（不含宿主端信息、不含批准记录）。导入逐条列出、
  默认全不勾选、按钮始终带数量；覆盖项给元数据对比与行级 diff。本机独有的脚本不会被删。
- **覆盖安装的差异视图**：元数据逐项对比（`@match` 变化高亮）+ 行级 unified diff，未变区块折叠。

### 变更

- **能力标识 = `@namespace` + `@name`**（ADR-0007）。无命名空间时写作 `/name`；短名在全库唯一时仍可用，
  重名报 `AMBIGUOUS_CAPABILITY` 并列出全部候选。与 Userscript 规范一致：同名同命名空间覆盖，否则新增。
- **批准是事件而非状态**（ADR-0006）：库里没有"已批准"标记，配置包里也没有。
  需要批准的只有外来代码（文件 / URL / 配置包），编辑器里保存不需要。
- `agentscript status` **不再自动拉起宿主**（ADR-0008）：观察不该有副作用。宿主未运行时返回
  `HOST_NOT_RUNNING`。`agentscript list` 只列启用的脚本，每条带 `id`/`namespace`/`name`。
- `run` 在冷启动（宿主由本次命令拉起）时最多等执行器 10 秒，消除"刚起来就假离线"。
- 新增错误码 `HOST_NOT_RUNNING`、`HOST_STOPPING`；`AMBIGUOUS_CAPABILITY` 的 message 改为列出候选标识。
- 扩展新增 `scripting` 权限（直达安装的探针与横幅）。options 打包开启 minify。
- `@namespace` 写成空值等同于未填写。

### 破坏性变更

- **旧脚本数据不迁移**：脚本库键从 `name` 改为 `namespace/name`，读到旧记录整块清空，
  选项页提示一次「旧版本脚本数据已清空」。升级前请先导出配置包，升级后导入并批量批准。

### 修复

- `unpair <打错的名字>` 返回 `EXECUTOR_NOT_FOUND`（退出码 1）而不是 `SYSTEM`（退出码 2）。
- **`stop` 期间的在途调用被误报成脚本错误**：收到 `shutting_down` 就抢先断线，跑完的结果无处可交；
  扩展 5 秒后重连时又把"还在跑的那一页"当孤儿关掉，脚本当场炸成
  `SCRIPT_ERROR: An unexpected error occurred`。现在扩展收到 `shutting_down` 只改状态、不断线
  （宽限期照样跑完并交回结果），孤儿清理跳过在途调用认领的页。
- **宿主重启后执行器永久离线**：扩展的 `alarms` 兜底只认 `idle`/`offline_wait`，把 `host_stopped`
  漏在外面；事件页被浏览器挂起后重连定时器随之蒸发，只剩 alarm 能叫醒它，于是再也回不到线上。
  实测 Firefox 必现（Chrome 因 Service Worker 被唤醒频率不同而未暴露）。
- **调用已停用的脚本，message 却只说"没有已连接执行器提供能力"**：停用的脚本不进常规能力清单，
  宿主据此只能说"没有这个能力"，与文档承诺的「已停用」不符（对 Agent 是两条相反的建议）。
  现在宿主在查不到时再向执行器要一次含停用项的清单，据此区分"不存在"与"已停用"。
- 宿主停止流程末尾显式关闭客户端连接，不再依赖"进程马上会退"。
- **重连退避封顶 30s→5s**（ADR-0002 修订）：对回环上的本地宿主，30s 的退避让"宿主刚拉起就 `run`"
  有相当概率撞空档而失败，隔 20 秒重跑又成功，看起来像随机故障（实测 Firefox 重载后 45s 才回线）。
- `EXECUTOR_OFFLINE` 的 message 补上唤醒提示：浏览器开着却离线，通常是扩展被挂起。

## 0.1.0 — 2026-12-01

首个可用版本。核心主张：Agent 不直接操作页面，而是调用用户**事先批准过**的脚本；
浏览器端是能力的唯一权威，宿主不缓存、不猜。

### 新增

- **浏览器执行器**（Chrome/Edge 135+、Firefox 136+）：MV3 + `userScripts.execute()`，
  脚本在 `USER_SCRIPT` world 执行，与页面脚本隔离；Safari 计划 v2。
- **桌面端 CLI**：`agentscript pair | list | run | status | unpair`，纯命令行入口，
  输出恒为单行 JSON，便于 Agent 解析。
- **脚本格式 `.agent.js`**：`==AgentScript==` 元数据块声明入口与匹配规则，
  `/* @schema */` 多行块声明参数契约（JSON Schema draft 2020-12）。
- **能力清单实时查询**：每次调用前向执行器查询已安装脚本，宿主不存副本，
  安装/删除/更新立即生效。
- **本地 WebSocket 通道**（`127.0.0.1:19420`）：Origin 白名单 + 一次性配对令牌；
  断线退避重连（1s→30s），宿主重启后自动恢复，无需重新配对。
- **临时页面执行**：每次调用新建标签页、用完即关；`@visible true` 可切到前台。
  执行中掉线留下的孤儿页，在重连时按账本清理。
- **并发闸门与排队**：每个执行器默认 4 个并发槽位，超出排队；`@timeout` 为
  加载与执行的单一时预算。
- **掉线语义区分**：排队中掉线 = 调用未执行（可安全重试）；执行中掉线经 10s 宽限后
  = 结果未知（写操作勿盲目重试）。
- **结果上限 1 MiB**，超出返回 `RESULT_TOO_LARGE`，不静默截断。
- 演示站点与 6 个可运行示例（`examples/`），兼作端到端测试夹具。

### 修复

以下均为真实浏览器验收中发现、自动化测试无法覆盖的问题：

1. Firefox 把回环 `ws://` 升级为 `wss://`（MV3 默认 CSP），连接被拒。
2. 扩展缺少选项页入口，用户无法管理脚本。
3. 文档示例含行内注释、指向 example.com，照抄不可运行。
4. 参数校验用 Ajv（内部 `new Function`），触发 MV3 CSP `unsafe-eval` 禁令。
5. Windows 上 CLI 退出时触发 libuv 断言（`src\win\async.c:94`）。
6. `about:blank` 竞态：新建标签页的空文档也是 `complete`，被误判为加载完成，
   进而报假 `URL_MISMATCH`（8 并发时 5/8 失败）。
7. 孤儿标签页账本为整块读改写，并发互相覆盖导致条目丢失，残留页只清掉一部分。
8. `--browser` 指向从未配对的名字时复用 `EXECUTOR_OFFLINE`（语义"可等重连"），
   会让 Agent 空等重试；新增 `EXECUTOR_NOT_FOUND` 并列出可用执行器。
9. 宿主重启到执行器重连之间 `status` 返回空数组，看起来像"一个执行器都没有"。
10. 连接处理缺 `error` 监听，一次 socket 复位（ECONNRESET）即可静默带走守护进程。
11. 事件日志只写内存环形缓冲且无读取方，进程退出后线索全失；改为落盘 `daemon.log`。
12. 执行期间页面导航会销毁执行上下文，`execute()` 的 Promise 永不 settle，
    原实现挂满 `@timeout` 后报 `TIMEOUT`——把"环境被换掉"说成"跑得太慢"。
    改为监听 `tabs.onUpdated`，文档被替换时立即报 `SCRIPT_ERROR`（15s → 1.3s）。

### 已知限制

- Safari 不支持（v2 计划）。Edge 与 Chrome 同内核同产物，未单独验收。
- 后台标签页的定时器被浏览器节流到 1s 级：脚本内 800ms 的等待，实测表现为
  1.8~3.1s。时间敏感的场景应使用 `@visible true`。
- 不声明无法强制的副作用（网络请求、本地存储等）；需要副作用声明时应由脚本
  自身在返回值中如实报告。见 `docs/adr/0004`。
- 单页面能力：脚本执行期间页面导航会中断脚本（`SCRIPT_ERROR`），不做跨页续跑。

### 运行环境

- Node.js 22+
- Chrome/Edge 135+、Firefox 136+（需在扩展管理页允许 User Scripts）
