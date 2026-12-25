# 宿主安装布局、首次安装与升级载体

ADR-0025 定下了「纯文本 skill 作为入口、宿主按系统标准位置安装」的原则，这里补全可执行的布局与载体。目标是：非专业用户不碰 PATH、不装运行时；解析脚本无需配置即可找到宿主；首次安装与升级始终由用户明确触发，安装逻辑只维护一套。

## 决定

- **查找顺序**：`AGENTSCRIPT_BIN` → `PATH` 上的 `agentscript` → 各平台标准安装位置（按下列表顺序，命中即用；末尾含 Cargo 用户级安装目录，覆盖 Agent 进程未继承 shell `PATH` 的情况）。除 `AGENTSCRIPT_BIN` 指向无效文件时直接报错外，前一项未命中就继续往后。
- **Windows x64（首发）**：
  - 默认用户级安装到 `%LOCALAPPDATA%\Programs\AgentScript\agentscript.exe`，无需管理员权限；安装器固定目录，不提供自定义安装路径。
  - 解析脚本同时查找 `%ProgramFiles%\AgentScript\agentscript.exe`，兼容机器级安装；最后回退 `%USERPROFILE%\.cargo\bin\agentscript.exe`（经 Cargo 安装的位置）。
  - 解析脚本顺序：`%LOCALAPPDATA%\Programs\AgentScript\agentscript.exe` → `%ProgramFiles%\AgentScript\agentscript.exe` → `%USERPROFILE%\.cargo\bin\agentscript.exe`。
- **macOS（后续）**：安装载体是 DMG，内含 `AgentScript.pkg`，由 pkg 安装到 `/usr/local/bin/agentscript`；Homebrew cask 可封装同一个 pkg（或 formula 装到 `/opt/homebrew/bin` 时由 formula 负责）。解析脚本补查 `/usr/local/bin/agentscript` → `/opt/homebrew/bin/agentscript` → `~/.cargo/bin/agentscript`。
- **Linux（后续）**：发行版包安装到 `/usr/bin/agentscript`，手动系统级安装到 `/usr/local/bin/agentscript`，XDG 用户级安装到 `~/.local/bin/agentscript`。解析脚本补查 `~/.local/bin/agentscript` → `/usr/local/bin/agentscript` → `/usr/bin/agentscript` → `~/.cargo/bin/agentscript`。
- **Cargo 发布版渠道**：已安装 Rust 的用户（尤其是 macOS/Linux 官方安装包落地前）可从 GitHub release tag 安装发布版：`cargo install --git https://github.com/libook/agentscript --tag vX.Y.Z --locked agentscript`，二进制落在 `~/.cargo/bin/agentscript`（Windows 为 `%USERPROFILE%\.cargo\bin\agentscript.exe`）；解析脚本在 `PATH` 之后回退查找该位置。该渠道面向开发者与过渡期用户，不替代面向普通用户的安装器；当前不发布到 crates.io。
- **发布流水线**：`.github/workflows/ci.yml` 在 Windows 上跑完整测试、扩展构建与第三方声明漂移校验；`.github/workflows/release.yml` 在 `v*` tag 推送时构建 release 宿主、用 Inno Setup 生成 `agentscript-windows-x64-setup.exe`、生成 `latest.json` 与 `SHA256SUMS`，并创建附带 `THIRD_PARTY_NOTICES.md` 的 GitHub Release。
- **首次安装不自动，由用户显式执行**：skill 内附 `scripts/install.ps1`（后续补 `install.sh`），只做三件事：从 GitHub Releases 下载官方安装器、按 `SHA256SUMS` 校验、运行安装器；安装位置、卸载项等全部由安装器负责。缺失宿主时解析脚本返回友好 JSON 错误，`error.code` 为 `HOST_NOT_INSTALLED`（退出码 2），message 给出下一步；`SKILL.md` 要求 agent 用用户语言解释并先征得明确同意，才可代为执行安装脚本，否则把命令交给用户自己运行。
- **不新增 `agentscript install` 子命令**：宿主没装时没有 `agentscript` 可运行，安装由安装器/安装脚本承担；仅新增 `agentscript upgrade`（随发布校验链落地），由 `SKILL.md` 在遇到 `EXECUTOR_INCOMPATIBLE` 时引导执行。
- **`agentscript upgrade [--check]`**：读取 `<基地址>latest.json`，校验 `schemaVersion: 1`、`tag == "v" + version`、安装器名固定为 `agentscript-windows-x64-setup.exe` 与 64 位十六进制校验值，并按三段式版本比较当前宿主版本（`HOST_VERSION`）；已是最新返回 `upToDate: true`，`--check` 只返回当前/最新版本与 `upToDate`。有新版本时，目前只有 Windows x64 支持自动安装（其它平台返回错误并给出对应发布 tag 的 Cargo 命令）：下载 `SHA256SUMS` 与安装器，要求 `latest.json` 与 `SHA256SUMS` 的安装器校验值一致，再按 SHA-256 校验安装器；校验失败即删除下载文件并停止。通过后先优雅停止正在运行的守护进程（最多等 15 秒），再以 `/SILENT /SUPPRESSMSGBOXES /NORESTART` 启动安装器并立即返回 `installerStarted: true`：当前进程本身就是要被替换的 `agentscript.exe`，安装器（Inno Setup Restart Manager）必须等 CLI 退出后才能覆盖它；下一条任意命令会启动新宿主。安装器暂存于 `%TEMP%\agentscript-upgrade\`，下次升级下载时覆盖。成功时 `result` 含 `currentVersion`、`latestVersion`、`tag`、`upToDate`、`installerStarted`（启动安装器时附 `note`）；所有失败按系统错误 `SYSTEM`（退出码 2）返回。另提供 `agentscript --version` 输出当前版本，便于确认升级结果。
- **发布地址与资产名**：默认基地址 `https://github.com/libook/agentscript/releases/latest/download/`；资产名固定为 `agentscript-windows-x64-setup.exe`、`SHA256SUMS`、`latest.json`。所有下载地址集中为一个默认常量，支持 `AGENTSCRIPT_DOWNLOAD_BASE` 覆盖；后续自有域名/镜像只需替换默认基地址。
- **切换前，Release 也附带扩展预构建产物**：`agentscript-extension-chrome-X.Y.Z.zip`（解压后作为 Chrome/Edge「加载已解压的扩展程序」目录；Windows/macOS 不允许从本地 CRX 直接安装，因此不提供 CRX）与 `agentscript-extension-firefox-X.Y.Z.xpi`（未签名）。正式版 Firefox 拒绝未签名 XPI 的持久安装，只能经 `about:debugging` 临时加载（重启失效），直到接入 AMO unlisted 签名或上架商店；Chrome/Edge 同样等待商店上架。产物由 `scripts/extension-assets.mjs` 用 Node 自带 zlib 生成确定性 ZIP（固定排序与时间戳），并随 `SHA256SUMS` 分发；扩展与宿主主/次版本必须一致（ADR-0019），所以与宿主同 tag 发布。Firefox manifest 按 AMO 新扩展要求声明 `browser_specific_settings.gecko.data_collection_permissions.required = ["none"]`：扩展只与用户本机 `127.0.0.1` 上的宿主守护进程通信，不向外部服务器传输数据（2025-11-03 起缺失该声明会被 AMO 阻止提交签名）。进展（2026-12-21）：Firefox 扩展已通过 AMO 审核并在 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) 上架，用户可直接持久安装已签名版本并随 AMO 更新；Chrome Web Store 已提交审核。进展（2026-12-25）：Chrome 扩展也已在 [Chrome Web Store](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj) 上架，用户可直接安装并随商店更新；Release 的 chrome zip 保留为无法访问商店或离线时的手动加载方式；扩展商店文案见 `docs/agents/store-listings.md`。
- **skill 安装**：首选使用各 Agent 界面自带的 skill 安装功能，其他 Agent 的安装方式只写文档；安装器的自动注册仅写通用用户目录 `~/.agents/skills/agentscript`（默认勾选，不覆盖已有同名目录），不维护多 Agent 目录表、不调用需要额外运行时的第三方 CLI。
- **扩展侧引导**：浏览器扩展选项页的「状态区」在宿主未安装/未运行时，按当前系统显示下载安装包入口与三步说明（安装后自动重连、无需重新配对）。扩展本身不下载或安装宿主。

## 考虑过的方案

- **Windows 机器级安装（`%ProgramFiles%` 默认）**：否决。会多一次 UAC；当前无代码签名，用户级安装更顺手。解析脚本仍兼容机器级安装。
- **自定义安装目录 + 注册表/记录文件供解析脚本发现**：否决。引入额外发现机制且不同平台各一套；官方安装器固定标准路径，需要其它位置用 `AGENTSCRIPT_BIN`。
- **macOS 用 `AgentScript.app` 拖入 `/Applications`**：否决。需维护 GUI 外壳及双击行为；`pkg` 直接安装 CLI 到 `/usr/local/bin`，与解析路径表一致。
- **skill 内直接下载并放置宿主二进制**：否决。安装与卸载逻辑会与安装器分成两套；只保留「下载安装器 → 校验 → 运行安装器」。
- **自动或静默安装**：否决。不在用户不知情时下载执行二进制；显式同意后才运行安装脚本。

## 代价

- Windows 首发无签名：安装脚本与文档需要说明 SmartScreen「更多信息 → 仍要运行」；后续申请证书再补签名。
- Windows 安装器不提供改路径，极少数需要自定义目录的用户只能手动设置 `AGENTSCRIPT_BIN`。
- macOS/Linux 在各自安装器落地前，解析脚本只能提示缺失，不能自动完成安装；`agentscript upgrade` 在这些平台也只能给出 Cargo 命令指引，不能自动升级。
- Windows 上 `agentscript upgrade` 启动安装器后即返回（不等安装结束）：运行中的可执行文件无法自我覆盖，用户/Agent 需等待数秒后重新运行命令确认版本；安装器临时文件留在 `%TEMP%\agentscript-upgrade\`，下次升级覆盖。

## 进展

- 2026-12-21（后续）：macOS 与 Linux 的宿主制品、安装位置、skill 落盘方式、`latest.json` 升级与多平台 `upgrade` 规则由 [ADR-0027](0027-multi-platform-host-and-agent-first-onboarding.md) 决定。上文「macOS 使用 DMG 内 `AgentScript.pkg` 安装到 `/usr/local/bin`」、Linux「发行版包优先」的早期设想与 `schemaVersion: 1`、`assets["windows-x64"]` 结构已被其取代；`install.sh`、skill 安装与扩展导流也以 ADR-0027 为准。
