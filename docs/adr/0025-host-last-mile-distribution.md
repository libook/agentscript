# 宿主最后一公里分发以纯文本 skill 为入口

正式版浏览器扩展走扩展商店、宿主走安装包后，Agent 侧还需要一个稳定知道「怎么调用」的入口。二进制不能随 skill 分发（主流 skill 平台限制包大小、禁止二进制或运行在断网沙箱，多平台体积与版本耦合也不可行），PATH 同样不可靠（非专业用户不会配置，Agent 进程环境也不一定刷新）。因此 skill 只做纯文本入口，宿主由平台安装器装到操作系统标准位置。本记录定下最后一公里分发的原则；具体安装路径表、首次安装载体与安装器形态由后续记录补充。

## 决定

- **skill 只含纯文本**：`skills/agentscript/` 由 `SKILL.md` 与 `sh`/`ps1` 解析脚本组成，不含任何二进制。解析脚本负责定位并调用宿主，不下载、不安装、不升级宿主。
- **查找顺序**：`AGENTSCRIPT_BIN` 环境变量 → `PATH` 上的 `agentscript` → 各平台标准安装位置。不要求、也不主动修改 `PATH`；用户自行把宿主加入 PATH 会被第二顺位发现。
- **安装位置**：默认遵循各操作系统惯例（如 Windows 用户级程序目录、macOS 与 Linux 的标准可执行目录），不使用项目自造的 `~/.agentscript/bin`。`~/.agentscript/` 继续只存配对凭据、IPC 令牌、进程与日志等本地状态。
- **首次安装不自动**：skill 找不到宿主时返回面向用户友好的结构化错误（缺失宿主、当前平台、安装途径），由用户显式执行安装；skill 不在后台静默下载可执行文件。
- **升级**：宿主不做后台自动更新；新增公开子命令 `agentscript upgrade`。skill 遇到版本不兼容（`EXECUTOR_INCOMPATIBLE`）时向用户说明并引导升级后重试。
- **下载源**：首发以 GitHub Releases 为唯一发布源（安装包、`latest.json`、`SHA256SUMS`）；下载地址集中配置，后续可切换到自有域名/镜像为主源。
- **平台与签名**：首个公开版本只支持 Windows x64；macOS 与 Linux 在补齐实机测试与 CI 后加入。短期内不做代码签名（无 EV 证书资源）；安装引导需提示系统可能出现的风险提示及继续方式。
- **skill 安装**：首选由用户通过各 Agent 界面自带的 skill 安装功能安装，插件/文档给出对应入口。宿主安装器的可选注册只写通用用户目录 `~/.agents/skills/agentscript`（默认勾选、不覆盖已有同名目录），不维护多 Agent 目录表，也不调用需要额外运行时的第三方安装 CLI；其他 Agent 的安装方式只写文档。
- **许可**：项目以 MIT 许可发布，版权归 AgentScript contributors（社区维护）。分发产物包含第三方依赖时，另附第三方声明文件。

## 考虑过的方案

- **把各平台二进制打进 skill**：否决。主流 skill 平台限制包大小、禁止二进制或运行在断网沙箱；多平台体积大，且宿主每次升级都要重发 skill。
- **解析脚本找不到宿主就自动下载安装（bootstrap）**：否决。会在用户未明确同意时联网下载并执行二进制；改为返回友好说明、由用户显式安装。
- **安装到 `~/.agentscript/bin` 并依赖 PATH 或自安装命令**：否决。该目录不符合任何平台安装惯例；PATH 对 Agent 进程不可靠。改为遵循系统标准位置，由解析脚本按约定查找。
- **用 `npx skills` 或维护多 Agent 目录映射来注册 skill**：否决。`vercel-labs/skills` 要求 Node.js 22+，其余独立替代品覆盖与维护度不足；目标用户没有 Node，且主流 Agent 已自带 skill 安装入口。安装器只写通用目录 `~/.agents/skills`，其余交给文档。
- **守护进程后台自动更新宿主**：否决。常驻服务在用户不知情时替换二进制风险高；升级由显式 `agentscript upgrade` 承担。

## 代价

- 宿主不是「装完即被所有 Agent 认识」：Agent 只有在 skill 已安装或已注册时才知道入口；安装器不勾选注册、或用户只下载 exe 时，需要另行安装 skill。
- 没有代码签名的 Windows 安装器会触发 SmartScreen 或杀软提示，首次安装的信任成本更高，安装引导需要把这一点讲清楚。
- 首发仅 Windows x64，macOS/Linux 用户需要等待；解析脚本仍需按预留的平台路径表实现。

## 进展

- 2026-12-21（后续）：macOS Apple Silicon 与 Linux x64/arm64（GNU/musl）的制品、`install.sh`（下载 tar.gz 安装到 `~/.local/bin`）、`.deb`、AUR `PKGBUILD`、skill 内嵌与 `agentscript skill install`、`latest.json` v2 以及扩展按平台导流到 README 的规则由 [ADR-0027](0027-multi-platform-host-and-agent-first-onboarding.md) 决定。上文「首发仅 Windows x64」「skill 安装器的可选注册只写通用目录」「解析脚本找不到宿主只返回说明」等早期决定已被其扩展或取代：安装器默认调用 `agentscript skill install`，`install.sh` 与升级成功后的宿主也会刷新已有托管 skill；解析脚本的缺失提示指向 `install.ps1` / `install.sh`。
