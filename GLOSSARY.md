# AgentScript

**安全地将任何网站转换成 Agent 可调用的工具。**

让 Agent 以受控方式在浏览器页面上执行预配置脚本：代码只经人工批准进入系统，Agent 只发起具名调用（能力标识 + JSON 参数）。

## Language

**能力（Capability）**:
一个可被 Agent 具名调用的脚本单元：绑定站点匹配规则，接受结构化参数，返回结构化结果。能力的身份由「命名空间 + 名称」共同确定。
_Avoid_: 功能, 接口, 脚本约定

**命名空间（Namespace）**:
脚本身份的前半部分，把同一位作者的脚本归为一家。它是非语义的：不表达权限，也不表达可信度，只是一个归属标签，通常写作者主页或项目标识。同名而不同命名空间，是两个互不相干的能力。
_Avoid_: 分类, 分组, 前缀, 来源

**能力标识（Capability Id）**:
`命名空间/名称` 的组合写法，在可能出现重名时用来精确指代一个能力。
_Avoid_: 全名, 路径

**能力清单（Capability List）**:
回答"有哪些能力、分别是什么"的那份列表：每个可用能力一条，只含标识与描述。它不承担"怎么调"——调用签名属于契约，要另外取。清单是给调用方做取舍用的，因此只收进判断所需的最小信息。
_Avoid_: 能力列表, 脚本列表

**描述（Description）**:
能力作者写下的一句话，说明这个能力做什么、在什么情况下该用它、适用于哪些站点。它是调用方判断"该不该调"的唯一依据，因此不承担其他职责（不放参数说明、不放版本号）。可以留空，但留空的能力对调用方等于不可见。
_Avoid_: 简介, 备注, 摘要

**脚本（Script / AgentScript）**:
能力的实现载体，一个 `.agent.js` 单文件：`==AgentScript==` 元数据块 + `@schema` 块 + 脚本体。格式参考 Userscript 规范（标签语义一致），但定界符与文件扩展名是本格式自己的。
_Avoid_: 用户脚本, Userscript, 插件, 代码包

**元数据块（Metadata Block）**:
脚本顶部的 `// ==AgentScript==` 至 `// ==/AgentScript==` 声明区，承载能力名称、站点匹配、入口模板等单行标签。
_Avoid_: manifest, 脚本约定

**Schema 块（Schema Block）**:
脚本文件中标记为 @schema 的块注释，内含 params 与 returns 的 JSON Schema，是契约的机器可校验部分。
_Avoid_: 接口注释

**契约（Contract）**:
一个能力的调用接口：参数的 JSON Schema、返回值的 JSON Schema、超时与入口模板。
_Avoid_: 接口声明, 约定

**兼容性断言（Compatibility Assertion）**:
脚本中可选的一段检查，由执行器在脚本主体运行之前执行，用来确认脚本所依赖的页面结构与 Web API 在当前页面仍然成立。它只判断技术适配，不承担业务前置条件；只有检查明确通过时才允许主体运行。
_Avoid_: 适配检查, 前置检查, 健康检查

**版本兼容（Version Compatibility）**:
宿主端与浏览器扩展能否通信的判定规则：两侧使用同步的三段式版本号，主版本与次版本一致即兼容，修订号可不同；版本缺失或格式非法一律不兼容。不兼容时保留凭据、由用户更新任意一端。
_Avoid_: 协议版本, 兼容检查, 版本号校验

**入口模板（Entry Template）**:
带参数占位符的 URL 模板，声明一次调用应在哪个页面上执行；渲染结果必须落在站点匹配范围内。
_Avoid_: 目标页面, 路径

**宿主端（Host）**:
桌面本地进程：向 Agent 提供调用入口，向执行器转发调用与查询；不保管脚本，不保留契约镜像。
_Avoid_: Agent 端, 桌面端, 服务端

**宿主安装器（Host Installer）**:
把宿主二进制安装到操作系统标准位置的分发载体：Windows x64 是 Inno Setup 安装包（`agentscript-windows-x64-setup.exe`），macOS Apple Silicon 与 Linux x64/arm64 是 `install.sh`（下载对应 `tar.gz` 并安装）以及 Linux GNU 版的 `.deb`；安装器可执行 `agentscript skill install` 刷新内嵌 skill。它是宿主的正式分发载体。
_Avoid_: 安装脚本, 引导器, 下载器

**标准安装位置（Standard Install Location）**:
由各平台操作系统或包管理器惯例决定的宿主二进制安装位置：Windows 的 `%LOCALAPPDATA%\Programs\AgentScript`、macOS/Linux 由 `install.sh` 落到的 `~/.local/bin`、Linux `.deb` 的 `/usr/bin`，以及 `/usr/local/bin`、macOS Homebrew 目录和 Cargo 的 `~/.cargo/bin`、`%USERPROFILE%\.cargo\bin` 回退。解析脚本按固定表查找这些位置，因此不需要 PATH 或额外配置；它不同于项目自行约定的目录。
_Avoid_: 默认安装目录, 自定义安装路径

**解析脚本（Resolver）**:
skill 目录内用于定位并调用宿主的一段纯文本脚本。它不下载、不安装、不升级宿主；找不到宿主时返回面向用户的安装指引（Windows 指向 `install.ps1` 与安装器，macOS/Linux 指向 `install.sh` 与发行包）。
_Avoid_: 启动器, 包装脚本, bootstrap 脚本

**内嵌 skill（Embedded Skill）**:
编译进宿主二进制的 AgentScript skill 副本（`skills/agentscript/` 的全部文件）。用户或 Agent 用 `agentscript skill install` 把它写入或更新到托管 skill 目录；Windows 安装器、`install.sh` 与升级成功后的宿主都会调用这一命令。Release 另附的 `agentscript-skill.tar.gz` 是同一份内容的独立压缩包，不参与安装链路。
_Avoid_: 内置插件, 捆绑技能

**托管 skill 目录（Managed Skill Directory）**:
宿主默认写入 skill 的位置 `~/.agents/skills/agentscript`。宿主只覆盖自己管理的副本（`SKILL.md` 的 `name: agentscript` 或含解析脚本等标志文件）；目标是非 AgentScript 的非空目录时默认拒绝，需显式 `--force`。
_Avoid_: 技能缓存, 安装副本

**升级子命令（agentscript upgrade）**:
宿主唯一显式的自升级入口：读取发布元数据（`latest.json` v2）比较版本，按编译目标选择产物并核对 `SHA256SUMS`：Windows 下载安装器后停止旧守护进程、静默启动并立即返回；macOS/Linux 停止旧宿主后原子替换当前二进制。成功后刷新已有的托管 skill；不做后台自动更新。
_Avoid_: 自动更新, 后台升级

**执行器（Executor）**:
浏览器中的扩展：脚本的唯一权威保管者与执行者。
_Avoid_: 浏览器端, 客户端

**调用（Invocation）**:
Agent 发起的一次能力执行请求，只包含能力标识与参数，不包含代码。
_Avoid_: 执行, 任务

**调用记录（Invocation Log）**:
执行器为每一次到达它的调用留下的本地痕迹：什么时间、哪个能力、带什么参数、结果如何。读者是本机用户，用来回看 Agent 到底做过什么。它由执行器写入——Agent 没有写入途径，因此能作为"Agent 做过什么"的凭据；但只覆盖真正到达执行器的调用（寻址失败、执行器离线不在其中），也不对能直接接触浏览器配置目录的人设防。
_Avoid_: 审计日志, 操作日志（两者都暗示合规与防篡改）

**结果未知（Unknown Outcome）**:
调用记录里的一种终态：调用确实跑起来了，但结果没回到调用方——扩展被中断、浏览器退出、宿主放弃等待后发出取消。它既不是成功也不是失败，对用户的含义是"副作用可能已经发生，去人工确认"。
_Avoid_: 超时（那是等到了"太慢"这个结论）, 失败

**取消调用（Cancel Invocation）**:
本机用户或 Agent 主动中止一次尚未结束的调用：排队中（未派发）直接以 `INVOCATION_CANCELLED` 结算，确定未执行、可安全重试；执行中则硬终止——立即关闭临时页面、清定时器与导航监听，副作用可能已发生。界面上的「任务」列表行就是一次调用。
_Avoid_: 中止任务, 杀掉调用, 终止执行

**清空排队（Clear Queue）**:
一次性取消所有尚未派发的排队调用，不碰执行中的调用；返回被取消的调用 id。破坏性操作，需确认勾选。
_Avoid_: 清空任务, 清空队列, 全部取消

**宿主会话（Host Session）**:
宿主进程的一次运行实例。每次启动生成唯一的宿主会话标识，扩展在握手时记住它；断线后宽限期内重连，只有对端仍是同一会话才继续执行，会话变了（宿主重启过，在途调用已丢失）就立即终止扩展端执行中的调用。
_Avoid_: 连接会话, 会话状态

**宿主会话标识（Host Session Id）**:
宿主每次进程启动生成的随机十六进制字符串，随 `paired` 与 `hello_ok` 下发给扩展，用于断联重连时判断对端是否为同一宿主会话。
_Avoid_: 会话 token, 连接 id

**启用 / 停用（Enabled / Disabled）**:
用户对本机已安装脚本的可用性开关。停用的脚本仍然存在、仍可查看与编辑，但不进入能力清单，Agent 无从调用。
_Avoid_: 删除, 卸载, 禁用

**批准（Approval）**:
用户对外来代码的一次性授权动作：确认"这份代码可以在这台机器上执行"。它发生在安装的那一刻，是一个事件，不是保存在任何地方的状态。批准之后，代码无论是被再次编辑还是被再次覆盖，都不再需要第二次批准。
_Avoid_: 审核（指流程时）, 授权状态, 白名单

**外来代码（Foreign Code）**:
不是本机用户亲手写下的、从外部进入执行器的脚本体：选择文件、从 URL 安装、从配置包导入。只有外来代码需要批准。用户自己在编辑器里写或改的代码，保存即视为已授权。
_Avoid_: 第三方脚本, 不可信代码

**配置包（Config Pack）**:
从一个执行器导出的脚本集合，用于迁移或分享。只含脚本源码与其启用状态；不含宿主端的一切（配对凭据、端口、状态目录），也不含批准信息——批准不随包传递，导入方必须在本机逐份或批量重新批准。
_Avoid_: 备份, 快照, 导出文件

**直达安装（Direct Install）**:
用户直接打开一个 `.agent.js` 的 URL 时自动进入安装流程。判据是浏览器实际把它当代码渲染了（`document.contentType` 非 HTML，且能解析成合法脚本），而不是 URL 长相。
_Avoid_: 自动安装, URL 拦截

**站点匹配（Match）**:
能力允许执行的 URL 模式集合；既是注入范围，也是入口渲染结果的强制校验边界。它的读者是执行器与审批者——执行器靠它决定能否注入，用户靠它判断这次授权让出了多大范围。调用方不需要它：一个能力适用于什么场合，由描述负责说清楚。
_Avoid_: 白名单（泛指时）

**站点排除（Exclude）**:
能力明确不执行的 URL 模式集合（`@exclude`），语法与站点匹配相同、可写多条；同时命中站点匹配与任意排除的 URL 不注入，入口模板渲染结果也不得落在其中。与站点匹配同属审批者字段，不向调用方暴露。
_Avoid_: 黑名单, 禁止列表

**方法白名单（Method Whitelist）**:
脚本自身可发起的 HTTP 方法集合（`@methods`），默认 `GET, HEAD`；一旦声明即为完整白名单。网络请求还受同源边界约束：只能指向当前页面同源（协议、主机、有效端口一致），越界请求被拒绝（`PERMISSION_DENIED`）且不发出；这是平台强制边界，脚本不能声明放宽。
_Avoid_: 权限声明, @connect, @grant

**同源网络边界（Same-origin Boundary）**:
执行期约束脚本自身网络请求只能发往当前页面同源（协议 + 主机 + 有效端口一致）的规则；跨域、跨端口、跨协议以及对未声明方法的请求都会被运行时守卫拦截。需要访问其他站点时，应由那个站点上的独立能力完成。
_Avoid_: 跨域许可, CORS 替代, 沙箱

**批准卡片（Approval Card）**:
单个脚本安装前的批准界面：展示脚本元数据、契约、与已装版本的差异和完整代码，并要求用户做出批准决定。它是「批准」这个事件在单脚本场景下发生的地方。
_Avoid_: 安装预览, 确认框

**批量批准列表（Batch Approval List）**:
一次批准多个脚本的界面：每行一个候选脚本（来自所选本地文件或配置包条目），默认全不勾选，勾选即批准；每行可展开与批准卡片相同的审计内容。同批出现相同能力标识时条目互斥，只能勾选一个。
_Avoid_: 批量导入预览, 多选列表, 审批列表

**确认勾选（Confirmation Check）**:
破坏性操作旁的显式意图开关：未勾选时执行按钮不可用，勾选本身没有任何副作用，可随时取消。它与"选择"是两件事——多选用于挑对象，确认勾选用于表达"我知道后果"。
_Avoid_: 二次确认, 撤销

**状态区（Status Area）**:
选项页顶部常驻的区域，用一句话说明当前能否使用、为什么不能，以及下一步点哪里。它覆盖宿主未运行、宿主已停止、未配对、凭据失效、此浏览器离线等情形。
_Avoid_: 状态栏, 通知

**最后更新（Last Updated）**:
脚本在本机最后一次被安装、覆盖或编辑保存的时间。列表里显示相对时间，悬停给绝对时间。
_Avoid_: 安装时间（覆盖与编辑保存同样会刷新它）

**界面语言（UI Language）**:
选项页与安装横幅文案的语种，默认跟随浏览器，可在设置里覆盖。它只影响界面，不影响脚本内容、调用记录与宿主返回的原始错误详情。
_Avoid_: 区域设置, 浏览器语言

## 界面用语

同一概念在两种语言里的固定说法。术语摇摆是双语界面最常见的破绽。

| 中文 | English |
|---|---|
| 能力 | capability |
| 能力标识 | capability id |
| 能力清单 | capability list |
| 兼容性断言 | compatibility assertion |
| 版本兼容 | version compatibility |
| 描述 | description |
| 脚本 | script |
| 调用记录 | invocation log |
| 结果未知 | unknown outcome |
| 批准安装 | Approve install |
| 启用 / 停用 | Enable / Disable |
| 配置包 | config pack |
| 执行器 | executor |
| 宿主 | host |
| 批准卡片 | approval card |
| 批量批准列表 | batch approval list |
| 确认删除 | Confirm delete |
| 最后更新 | Last updated |
| 直达安装 | direct install |
| 任务（标签页） | Tasks |
| 排队中 / 执行中 | Queued / Running |
| 取消调用 | cancel invocation |
| 清空排队 | Clear queue |
| 站点排除 / 排除范围 | exclusions |
| 方法白名单 / 允许的请求方法 | method whitelist |
| 同源网络边界 | same-origin boundary |

语气：中文用"你"，按钮用动词；英文用第二人称祈使句。