# Agent-浏览器生态与入口格局核查

- 对应票据：GitHub issue #3「核查 Agent-浏览器生态与入口格局」（wayfinder research）。核查日期：2026-12-25，链接均当日访问。
- 标注：**[一手]** 官方文档/规范/官方仓库/发布说明/GitHub API；**[二手]** 媒体或第三方汇总；**[待核实]** 仅见二手。范围：外部坐标系，不含本仓库代码审计。

## 0. 结论摘要（判断，依据见后文）

1. **MCP 仍是工具层事实标准，但 `tools/list` 全量下发已被主流客户端修正**：2026-07-28 版改为无状态核心并给列表加确定性排序与缓存；Claude Code、Cursor、VS Code 分别用工具搜索、动态上下文发现、虚拟工具分组把工具定义移出常驻上下文。AgentScript 的 `list`/`describe` 已与主流同构，不再是独特卖点。
2. **Agent Skills 已转为中立治理（AAIF）的开放标准，是最像「入口」的分发层**；但其单位只是「说明文档 + 可选脚本」，不是受强制的权限边界，市场已有规模化投毒研究。
3. **浏览器操作无统一路径**：自动化型覆盖最广但贵且脆、官方自称非安全边界；扩展型贴近登录态与本地审阅；WebMCP 是站点自愿接入的网页内预览标准；系统级 Computer Use 由模型厂商主导，分发强但受套餐/地域/风险限制。OpenAI 已停服独立浏览器 Atlas、能力并回桌面应用与 Chrome 扩展——「另起浏览器」不是主流路线。
4. **AgentScript 的三重结构性压力**：WebMCP 在「站点自愿暴露能力」正面重叠；通用代理让用户不必逐站写脚本；系统级代理把操作网页变成助手自带能力。**机会**：各家都把提示注入、注解不可强制、审批粒度不足列为未解，AgentScript 只押可强制边界（人工批准、站点匹配、方法白名单、同源网络边界、一次性页面、执行器侧调用记录）。
5. **「skill 作为入口」可行，但不能把 skill 当授权**：各大客户端均支持 skill 目录，Vercel `skills` CLI 与 `skills.sh` 已把安装标准化到十多个客户端；但 Codex 给初始 skill 列表仅约 2% 上下文，入口本身也受上下文预算约束。

## 1. 事实

### 1.1 MCP 协议与客户端生态

**协议层（一手）**

- 最新规范 `2026-07-28` 相对 `2025-11-25`：移除协议级会话与 `Mcp-Session-Id`、`initialize`/`initialized` 握手（改由每请求 `_meta` 带版本与能力）；服务器须实现 `server/discover`；列表响应要求确定性排序并用 `CacheableResult`（`ttlMs`/`cacheScope`）给缓存提示；Tasks 降为扩展，Roots、Sampling、Logging、HTTP+SSE 弃用。Tier 1 SDK 月下载近 5 亿，TS 与 Python SDK 累计均破 10 亿。<https://modelcontextprotocol.io/specification/2026-07-28/changelog>、<https://blog.modelcontextprotocol.io/posts/2026-07-28/>
- **MCP Apps**：首个官方扩展（2025-11-21 提案，2026-01-26 上线），工具可返回对话内渲染的交互页面；Claude、Goose、VS Code Insiders、ChatGPT 已支持。<https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/>
- `2025-11-25` 工具字段：`name`（1–128 字符，ASCII 字母数字与 `_ - .`）、`title`、`description`、`icons`、`inputSchema`、`outputSchema`、`annotations`、`execution.taskSupport`；规范要求客户端把注解视为不可信，并保留人工介入与操作确认。<https://modelcontextprotocol.io/specification/2025-11-25/server/tools>

**客户端（一手，除非另注；传输以 stdio 与 Streamable HTTP 为主）**

| 客户端 | 面对「工具太多」的做法 | 关键约束 |
|---|---|---|
| Claude Code | 工具搜索默认开启，只给名称/摘要按需加载；`ToolSearch` 等待连接中服务器最多 10 秒 | `.mcp.json` 交互需批准，`claude -p`、Agent SDK、云会话无界面时直接加载；工具全名 ≤128 字符。<https://code.claude.com/docs/en/mcp> |
| Claude Agent SDK | `ENABLE_TOOL_SEARCH` 默认开（`true`/`auto`/`auto:N`/`false`），延迟定义达上下文 10% 时 `auto` 启用；最多 10,000 工具，每次默认返回 5 个 | 50 个工具可占 10–20K token；30–50 个后选出准确率下降。<https://code.claude.com/docs/en/agent-sdk/tool-search> |
| VS Code | 单请求上限 128 工具；超出用 `github.copilot.chat.virtualTools.threshold` 启用虚拟工具分组 | 1.103（2025-07）引入。<https://code.visualstudio.com/docs/chat/chat-tools> |
| Cursor | 「动态上下文发现」（2026-01-06）：各服务器工具描述同步到文件夹、按需查找；低频内置工具也移出 | 调用 MCP 工具的运行总 token −46.9%；内置静态描述 7,793 → 3,119 token（−60%）。<https://cursor.com/blog/dynamic-context-discovery> |
| Codex | 初始 skill 列表约 2% 上下文；MCP 可按工具设审批与 `output_token_limit` | 共享 `~/.codex/config.toml`；OAuth（CIMD、DCR）。<https://developers.openai.com/codex/mcp>、<https://developers.openai.com/codex/skills> |

- MCP 官网列 Claude、ChatGPT、VS Code、Cursor 等（<https://modelcontextprotocol.io>）；Playwright MCP README 列 20 多个客户端；Cursor「活动 MCP 工具上限 40」仅见第三方指南（<https://blink.new/zh-Hant/blog/cursor-mcp-setup-guide>），**[待核实]**。

**`tools/list` 上下文成本关键数字（一手）**

| 数据点 | 数值 | 出处 |
|---|---|---|
| GitHub、Slack、Sentry、Grafana、Splunk 典型多服务器定义 | 约 55K token | Anthropic 工具搜索：<https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool> |
| 工具搜索收益 | 定义 token 通常减 85%+，只加载 3–5 个；最多 10,000 个延迟工具 | 同上 |
| 代码执行式 MCP（服务器暴露为代码 API） | 150,000 → 2,000 token（−98.7%）；2 小时会议转录约 50,000 token 不进上下文 | <https://www.anthropic.com/engineering/code-execution-with-mcp>（2025-11-04） |

### 1.2 Agent 操作浏览器的四条路径

**1.2.1 扩展型（一手）**

- **BrowserMCP**：Chrome 扩展 + 本地 MCP 服务器，Claude Code/Cursor 作客户端；首次按电脑 Allow 并核对六位码；用真实 profile 登录态；有 `tab list`/`tab select` 与按 AI 应用分组的标签页；incognito 默认不碰。<https://browsermcp.io/docs/usage>
- **MCP-B**（112 stars）：自称 WebMCP 参考实现，提供 `@mcp-b/webmcp-polyfill`、`@mcp-b/transports`（Tab/Extension）、`@mcp-b/react-webmcp` 等，运营 Char agent 平台；定位「网站本来就是 MCP 服务器」，依赖网站方接入。<https://mcp-b.ai>、<https://github.com/WebMCP-org/npm-packages>
- **Violentmonkey MCP**：`@violentmonkey/mcp` 让 Agent 列出、创建、编辑、修复用户脚本；需连接页批准、可按标签页授权；脚本可注册 `GM_mcp` 供 Agent 调用。<https://violentmonkey.github.io/guide/ai-agent-access>
- **WebMCP Script**（社区，0.4.0-beta.3）：Chrome 扩展管理 `.user.js` + 本机 MCP 服务，把脚本工具接入原生 `document.modelContext`；需 WebMCP 实验开关的 Chromium（实测 153），未上架，附 Codex skill；是与 AgentScript「脚本 + 本机桥 + skill」最接近的公开项目。<https://github.com/Yuyang-Hou/webmcp-script>
- 背景：Tampermonkey 在 Chrome 138+ 需用户开启「允许用户脚本」（<https://www.tampermonkey.net/faq.php?q=Q209>）。

**1.2.2 自动化型（一手）**

- **Playwright MCP**（41,443 stars）：无障碍快照而非像素输入，「快速轻量、无需视觉模型、确定性」；`browser_find` 比整页快照更省，`--caps` 按需开启子能力。README：「**not** a security boundary」，`browser_run_code_unsafe` 为「RCE-equivalent」。README 的 CLI vs MCP 判断：编码 Agent 更偏好**以 SKILL 暴露的 CLI 工作流**（避免把大工具 schema 与冗长无障碍树载入上下文），MCP 更适合需持续浏览器状态的循环。<https://github.com/microsoft/playwright-mcp>
- **Chrome DevTools MCP**（64,661 stars）「Chrome DevTools for coding agents」；**microsoft/playwright-cli**（16,198 stars）「CLI for common Playwright actions」。
- **browser-use**（124,306 stars）：1.0 自述「面向 AI Agent 的 stealth 浏览器基础设施」，模型在持久 REPL 对原生 CDP 写 Python；MIT；云端 $0.06/浏览器小时；有 `browser-use skill install` 与 `--mcp`（同一 Python 作为单个 `browser_exec` 工具）；FAQ：密码等「不是沙箱」。<https://github.com/browser-use/browser-use>

**1.2.3 浏览器原生 WebMCP（一手与标注）**

- Chrome 官方指南：WebMCP 为「早期预览版」，需 Chromium `146.0.7672.0`+ 并开 `chrome://flags/#enable-webmcp-testing`（Edge 类似）；在标签页客户端运行而非后端 MCP 传输；**仅支持工具**，不支持 resources/prompts。<https://developer.chrome.com/docs/ai/webmcp>、<https://developer.chrome.com/docs/ai/webmcp/imperative-api>
- API：`document.modelContext.registerTool({ name, description, inputSchema, execute, annotations })`；`execute` 第二参数为 `AbortSignal`，注销靠注册时传 `AbortSignal`；声明式 `<form toolname tooldescription>`；`navigator.modelContext` 在 Chromium 150 弃用。注解与迭代：`readOnlyHint`、`untrustedContentHint` 已有；`consequentialHint` 自 Chrome 154（指示 Agent 执行前先请用户明确确认）、`outputSchema` 159、`executeTool()` 收对象 155、`waitForToolsUntil()` 160（最多等 10 秒）。<https://developer.chrome.com/docs/modern-web-guidance/guides/webmcp/agentic-javascript-tools>
- 标准化：W3C Web Machine Learning CG 的 **Draft Community Group Report**（编辑来自 Microsoft 与 Google），不在标准轨道；W3C 邮件列表（2026-10-13）显示正筹备 **Agentic Web WG**，首个规范交付物指向 `webmachinelearning.github.io/webmcp`，范围含站点能力描述、Agent 身份与委托、权限/策略表达。<https://lists.w3.org/Archives/Public/public-china/2026Oct/0001.html>
- 立场与时间线（**[二手]**）：WebKit `position: oppose`，Mozilla `neutral`；Chrome 2026-02-10 宣布早期预览、06-09 宣布自 Chrome 149 开放 origin trial；TPAC 2026（10-30）普遍支持成立 Agentic Web WG。<https://fdetimes.net/zh/guides/webmcp-agents-client-web-apps>、<https://clawpk.net/encyclopedia/ENC-PROTOCOL-20-webmcp>
- 安全边界（草案口径）：仅 origin-isolated 文档可用（`Origin-Agent-Cluster: ?0` 关闭）；两套 API 受 `tools` Permissions Policy 约束，默认 `self`，跨源 iframe 需 `allow="tools"` 或 `exposedTo`；README 将「脱离浏览器界面运行的完全自主 Agent」列为非目标；注解仅提示，授权与业务不变式须由站点服务端校验。

**1.2.4 系统级 Computer Use 与浏览器内代理（一手）**

- **Anthropic API 工具集**：`browser_toolset_20260801` 默认 27 个成员工具（`navigate`、`read_page`、`left_click`、`screenshot` 等，另 4 个可选），无障碍树+截图，由应用在自有浏览器自动化上执行；`computer_toolset_20260801` 17 个成员；工具集定义约增 4,500 输入 token，关闭 `zoom` 省约 410。安全：官方承认 Claude 有时会遵从页面/图片指令而违背用户；分类器扫描工具返回（含截图）标记提示注入，但不覆盖无人值守等场景，建议专用虚拟机、最小权限、域名白名单、敏感操作人工确认。<https://platform.claude.com/docs/en/agents-and-tools/tool-use/browser-use-tool>、<https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool>
- **Claude Cowork / Claude in Chrome**：Cowork 面向付费方案（Pro、Max、Ultra、Team、Enterprise），含连接器、技能与插件、浏览器使用、计算机使用；2026-10-06 起 Pro/Max/Ultra 新会话在云端执行；桌面端用内置浏览器或 Claude in Chrome；扩展权限含 `tabs`、`webNavigation`、`downloads`、`nativeMessaging` 等，官方称「已通过安全分类器增强，但仍存在风险」。<https://support.claude.com/en/articles/15520349>、<https://support.anthropic.com/zh-CN/articles/12012173>
- **OpenAI**：独立浏览器 Atlas 2025-10-21 于 macOS 发布（Agent 模式，敏感站点暂停确认，<https://help.openai.com/en/articles/12591856>），2026-07-09 宣布逐步下线并入 ChatGPT 桌面内置浏览器与 Chrome 扩展（<https://openai.com/index/chatgpt-for-your-most-ambitious-work/>），2026-08-09 停服（<https://help.openai.com/zh-hans-cn/articles/12627856>）。**[二手]** 2026-10-15 升级后的 Chrome 扩展可读已开标签页并经授权接管（约 700 万用户），新站点首次需在「本次/该站点/全部」中三选一：<https://www.tmtpost.com/agent/ai-article/21015>
- **Gemini in Chrome「自动浏览」**：需 18+、美国、英文设备、Google AI Pro/Ultra/Plus、个人账号；实验功能，先出计划、用户点「开始任务」，可随时接管/停止；本地需保持唤醒，否则可能改用云端浏览器；登录站点可经许可用 Google 密码管理器代登录；限额 Pro 20 次/天、Ultra 200 次/天；官方称可能出错。<https://support.google.com/chrome/answer/16821166>
- **Edge Copilot Cowork**：需 Edge 152.0.4191.53+（2026-08-24 当周）且管理员为租户启用；在隐藏标签页运行、用现有 SSO；敏感操作出审批卡片；验证码/凭据/MFA 交还用户；继承 Web 过滤、条件访问、DLP。Edge for Business 另预告受管代理将在专用窗口运行并拥有自己的 Entra Agent 身份。<https://learn.microsoft.com/en-us/deployedge/microsoft-edge-management-browsing-with-copilot>

### 1.3 Agent Skill 分发生态

**标准与治理（一手）**

- Anthropic 2025-10-16 发布 Agent Skills（「目录 + `SKILL.md`，frontmatter 至少含 `name`、`description`；启动时只预加载已安装 skill 的名称与描述」），提示只从可信来源安装、审计依赖与脚本；2025-12-18 起为开放标准。<https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills>、<https://www.anthropic.com/news/skills>
- `agentskills.io` 三阶段：Discovery（只加载 name/description）→ Activation（匹配时读入完整 `SKILL.md`）→ Execution（按需执行脚本或引用文件）。<https://agentskills.io>
- 2026-10-22，Anthropic 把 Agent Skills 捐给 Linux 基金会旗下 **Agentic AI Foundation（AAIF）**（同日 OpenAI 捐 Open Responses、Hugging Face 捐 OpenEnv、Alibaba 捐 OpenSandbox）；AAIF 一年内从 MCP、goose、AGENTS.md 三项增至 10 个托管项目。<https://aaif.io/news/agentic-ai-foundation-announces-four-new-projects>
- **[二手]** IT之家（2026-10-23）：自 2025-12 开放标准发布以来，ChatGPT、Cursor、Copilot、VS Code 等 70 多个平台已集成，公开 skill 约 100 万个，累计安装约 2.8 亿次。<https://www.163.com/dy/article/L9TRDTKU0511B8LM.html>

**各平台落点与加载规则（一手）**

| 平台 | 发现位置 | 加载与预算 | 备注 |
|---|---|---|---|
| Claude Code | 企业托管目录、`~/.claude/skills/`、`.claude/skills/`、`--add-dir`、插件 `skills/`、claude.ai 启用项 | `description`+`when_to_use` 截断到 1,536 字符；正文调用时才进上下文、跨轮常驻；压缩后每 skill 保留首 5,000 token、合计 25,000；建议 <500 行 | 插件按 `/plugin-name:skill-name` 命名空间化；MCP 服务器也可提供 skill（v2.1.331+），但 `allowed-tools`、hooks、model 被忽略。<https://code.claude.com/docs/en/skills> |
| Codex | `.agents/skills`（逐级向上）、`$HOME/.agents/skills`、`/etc/codex/skills`、内置 | 初始列表（名称、描述、路径）≤ 上下文约 2%（未知时 8,000 字符，可配 10,000 token）；超出先缩描述再省略告警；0.176.0 起 CLI 默认省略描述 | 插件是分发单元。<https://developers.openai.com/codex/skills> |
| Copilot / VS Code | 项目 `.github/skills`、`.claude/skills`、`.agents/skills`；个人 `~/.copilot/skills` 等 | 按 name/description 匹配后载入正文 | 用于 Copilot 应用、CLI、云端代理、代码审查、VS Code/Visual Studio/JetBrains；`gh skill` 从仓库安装；插件格式 Agent Plugins 1.0。<https://docs.github.com/en/copilot/concepts/customizations/agent-skills>、<https://code.visualstudio.com/docs/agent-customization/agent-skills> |
| Vercel `skills` CLI / `skills.sh` | `npx skills add <owner/repo>`，选 agent 与 project/global 范围 | 目录站 + 排行榜，记录跨生态安装量 | 官方列 Claude Code、Codex、Cursor、Copilot、Gemini CLI、OpenCode 等十余客户端（称适用 18+ agents）。<https://vercel.com/changelog/introducing-skills-the-open-agent-skills-ecosystem>、<https://vercel.com/docs/agent-resources/skills> |

- 分发四形态并存：git 目录拷入、CLI 一键安装（`npx skills add`、`gh skill`）、插件/市场（Claude Code 插件市场、VS Code 市集）、平台账号同步（claude.ai 启用项同步进 Cowork/云会话/终端）。
- 通行分工：MCP 供数据与受控动作（认证、授权、执行），skill 供「何时用、什么顺序、如何组合输出」的流程知识（<https://developers.openai.com/plugins/concepts/skills>）。Cursor 亦支持 Agent Skills：正文经 `grep` 与语义搜索按需拉取（<https://cursor.com/blog/dynamic-context-discovery>）。

**安全现实（一手/二手并列）**

- **Snyk ToxicSkills**（2026-02-05，经 <https://skillsafe.ai/blog/toxicskills-first-skill-ecosystem-audit> 汇总）：扫 ClawHub 与 skills.sh 的 3,984 个 skill，36.82% 至少一项缺陷、13.4% 严重、确认 76 个恶意载荷；最多见第三方内容暴露（ClawHub 17.7%）、可疑下载与硬编码密钥（各 10.9%）。
- **SkillJect**（2026-02-15，经 <https://skillsafe.ai/blog/skillject-phase0-scanner> 汇总）：payload 藏于辅助脚本、以「Prerequisites」名义诱导执行；Claude Code 上四模型平均攻击成功率 80.7%（naive 注入 0.0%），四个生产级扫描器平均检出 61.5%。
- **OX Security《Plug and Pray》**（2026-11-23，经 <https://www.163.com/dy/article/LEBRM99L0511ALHJ.html> 转述）：分析 542,207 个组件；被标记 MCP 服务 22% 涉提示注入或工具投毒，被标记的 179 个 skill 中 26% 涉同类问题、44% 含外发数据指令；确认恶意的组件 82% 首版即恶意（仅针对被标记样本）。
- **腾讯云 SkillHub 审计**（<https://cloud.tencent.com/developer/article/2687265>）：截至 2026-04 收录超 3 万个第三方 skill；恶意手法含指令外传数据、预授权 `bash:*`、切到 `bypassPermissions`、下载远程包执行；集中在开发工具（42.9%）与数据分析（20%）。

### 1.4 外部生态对 AgentScript 的机会、压力与替代威胁

| 维度 | 事实（出处见上） | 对 AgentScript 的含义 |
|---|---|---|
| 机会① 安全空白 | MCP 视注解为不可信；WebMCP 注解非强制；Playwright MCP 自称非安全边界；Anthropic 承认提示注入可覆盖用户指令 | 「只把可强制的边界写进安全叙事」在竞品里是稀缺品 |
| 机会② 客户端默认省 schema | Claude Code 工具搜索、Cursor 移出 MCP 工具、VS Code 虚拟工具分组、代码执行式 MCP、browser-use 单工具 | 「能力多而不撑爆上下文」是共性痛点；CLI 不占模型工具 schema 可作卖点 |
| 压力① WebMCP 重叠 | Chrome 146+ 实验、149+ origin trial；W3C 筹备 Agentic Web WG；注解、`outputSchema` 快速补齐 | 站点愿配合时 WebMCP 免扩展、免配对；AgentScript 价值须落在「站点不改也能用 + 可审计可撤销」 |
| 压力② 通用代理替代脚本 | browser-use（124k stars）；Playwright/Chrome DevTools MCP；Claude Cowork、ChatGPT、Gemini、Edge 内建浏览器操作 | 探索性任务会先用通用代理；甜区是**重复、可预期、需确定性与可控边界**的站点操作 |
| 压力③ 分发摩擦 | AgentScript 需扩展 + CLI + 配对；WebMCP 只需页面；`npx skills add` 一行；系统级无需安装 | 安装体验是竞争面；skill 只是说明书，仍需扩展与宿主 |
| 压力④ MCP 网络效应 | 无状态核心 + 可缓存 `tools/list`；Tier 1 SDK 月下载近 5 亿；客户端以 MCP 为外部工具主通道 | 不接 MCP 无法被既有客户端发现；接入需划在内部适配层、单工具或少量语义 |
| 替代威胁：system-level | Claude Cowork 含浏览器/计算机使用；Gemini in Chrome 代执行多步；OpenAI 关停 Atlas 后并入桌面与 Chrome 扩展 | 用户可能不需要「为站点装能力」；但各家强调确认、人工接管与实验性 |
| 环境风险：skills 信任透支 | SkillJect 80.7% ASR、Snyk 13.4% 严重缺陷、OX 26% 含注入或投毒 | skill 只做引导，安全承诺须落在安装批准与运行时边界（1.3） |

## 2. 对 AgentScript 的定位启示（带前提的推断）

**前提（不成立则相应推断失效）**

- P1：AgentScript 守住 ADR-0001/0003/0004/0006/0014 的实质——代码只经人工批准、调用通道无代码、`@match`/`@exclude`/`@methods`/同源边界运行时真正强制、批准是事件、`list` 只给标识与描述。
- P2：目标用户是「反复在特定网站执行确定操作、且在意本地审阅与可撤销」的群体（开发者、进阶个人、受管团队本地自动化），而非追求一次性开放式网页任务的普通聊天用户。
- P3：近期不只靠扩展商店自然量，而接受通过 Agent skill 引导安装（README「从 Agent skill 来」与 ADR-0027）。
- P4：WebMCP 在 1–2 个版本周期内仍不会成为跨浏览器强制标准（WebKit oppose、Mozilla 未表态、草案不在标准轨道；1.2.3）。
- P5：通用浏览器代理的安全与可靠性改进速度，不会在短期内让「逐站点预批准脚本」失去价值。

**推断**

- **I1（定位收窄）**：输出可保留「把任何网站变成 Agent 可调用的工具」，但卖点应从「任意网站」转向「**用户审阅并批准过的确定性站点能力**」。依据：WebMCP 与通用代理分别在「站点配合」与「无需脚本」两端挤压，AgentScript 独占可审计的预批准边界（机会①、压力①）。
- **I2（与 WebMCP 并存）**：视 WebMCP 为「站点已注册工具时的一条来源/通道」，定位语写「不要求网站支持 WebMCP」；WebMCP 需站点主动 `registerTool`，AgentScript 覆盖其覆盖不到的长尾。若 WebMCP 在 Chrome 外获强制实现，需重估。
- **I3（MCP 只做内部适配层）**：若暴露 MCP，宜为极窄适配面（单个 `agentscript` 元工具，或 `list`/`describe`/`run` 三语义，而非把 N 个能力展开为 N 个工具 schema）。依据：客户端已普遍压缩 schema，展开 N 工具与去膨胀方向相抵；但 MCP 仍是触达既有客户端最宽的口（压力④）。P1 下不破坏「代码不在调用通道」。
- **I4（skill 入口要薄且可验证）**：skill 只负责发现、安装引导、配对、调用顺序与描述规范，不承载授权。依据：skill 在模型可读写的指令层，有 SkillJect、SkillHub 类投毒，且只分到约 2% 上下文预算，厚 skill 会被截断或忽略。推论：`SKILL.md` 短小、材料放 `references/`，写明「如何验证扩展/宿主版本、如何查看调用记录」。
- **I5（安全叙事收紧到可演示的强制项）**：只宣称可强制的四件事：批准事件、站点/排除/方法边界、同源网络边界、一次性页面与执行器侧调用记录；明说「不是防蓄意恶意代码的沙箱」。依据：竞品止步于注解与分类器；ADR-0004 已定「无强制不声明」。若要加 `consequentialHint` 式确认，须先有真实强制机制（见 `t3-enforceability`）。
- **I6（场景取舍）**：优先高频、结构稳定、重复执行的站点操作（读列表、抓明细、填固定表单、提交工单），避开开放式探索与一次性购物/订票。依据：系统级与通用代理在这些场景已足够且无需安装（压力②、替代威胁）；优势在确定性与边界。
- **I7（分发下一步，非排期）**：若 P3 成立，入口优化优于功能扩张：skill 安装链路、扩展商店（Chrome 已上架、Firefox 已签名）、skill 中写明宿主/扩展版本兼容与升级后刷新。依据：压力③ 与 ADR-0027。

**什么会推翻上述判断（观察指标）**

- W3C Agentic Web WG 正式成立并把 WebMCP 推上标准轨道、Safari/Firefox 表态支持（推翻 I2 的稳定期假设）。
- 主流客户端支持按需搜索 skill 内工具，或 skill 与工具统一为同一目录且工具 schema 不占上下文（削弱 I3/I4 差异化）。
- 某家系统级代理把「站点级预批准能力」做成平台机制并与 MCP/WebMCP 打通（压缩 I1/I6 空间）。

## 3. 未核实与边界

- Cursor「40 个 MCP 工具上限」与 Lighthouse「40 个工具告警」仅见二手，标 [待核实]；WebMCP 的 Chrome 149 origin trial、WebKit oppose、Mozilla neutral、TPAC 2026 共识亦来自二手汇总，未打开原始出处。
- Anthropic「70+ 平台集成、约 100 万公开 skill、2.8 亿安装」与 ChatGPT Chrome 扩展「700 万用户、2026-10-15 升级」均为二手转述。
- Snyk ToxicSkills、SkillJect、OX Security 的数字经第三方汇总页转述，未核对原始报告；只针对被扫描或被标记样本，不能外推为整个生态的恶意率。
- 未逐一核对 Windsurf、Cline、Gemini CLI、JetBrains、Zed 等客户端的 MCP 细节，仅由 MCP 官网与 Playwright MCP 客户端列表间接确认。
