# 多平台宿主分发与 Agent 优先的首次连接

ADR-0025/0026 只交付了 Windows x64 宿主，并把「宿主 → 扩展 → skill」的首次连接散落在安装器、解析脚本与扩展文案里。Firefox 扩展上架、Chrome 提交审核后，macOS 与 Linux 用户需要同等可用的宿主；同时这个项目的使用者首先是 Agent——人主要只装入口（skill / 扩展 / CLI）并确认授权，缺什么、怎么装、怎么配对应由 skill 引导 Agent 完成。本记录定下多平台制品、skill 的落盘方式、升级规则以及各入口之间的导流关系。

## 决定

### 平台与产物

- **支持矩阵**：Windows x64（沿用 `agentscript-windows-x64-setup.exe`）；macOS **仅 Apple Silicon**（`agentscript-macos-arm64.tar.gz`）；Linux x64 与 arm64，各出 GNU 与 musl 两种（`agentscript-linux-{x64,arm64}-{gnu,musl}.tar.gz`）。macOS Intel、ChromeOS 与其他架构不受支持，扩展与文档给明确说明而非安装命令。
- **tar.gz**：固定文件名、不带版本号，便于 `releases/latest/download/` 直链与 `install.sh`；包内只有 `agentscript` 二进制与 `LICENSE`，不打包 skill。macOS 二进制做 ad-hoc 签名（`codesign --force --sign -`），保证 Apple Silicon 可执行。
- **deb**：只做 GNU 版，按 Debian 惯例带版本号 `agentscript_<version>_amd64.deb` / `agentscript_<version>_arm64.deb`，只装 `/usr/bin/agentscript` 与 `/usr/share/doc/agentscript/`；不附 skill、不装服务、不改 PATH。不做 rpm。
- **AUR**：仓库 `packaging/aur/PKGBUILD` 按 Arch 惯例从源码 tag 构建（`makedepends=('cargo')`），装到 `/usr/bin/agentscript`；仓库只维护文件，不自动推送 AUR。
- **安装位置与解析脚本**：macOS 与 Linux 的 `install.sh` 默认装到 `~/.local/bin/agentscript`（无 sudo，不写 PATH，不改 dotfiles）；macOS 解析路径表新增 `~/.local/bin` 并排在首位，随后 `/usr/local/bin`、`/opt/homebrew/bin`、`~/.cargo/bin`；Linux 保持 `~/.local/bin` → `/usr/local/bin` → `/usr/bin` → `~/.cargo/bin`。Cargo 发布版渠道保留。
- **install.sh**：单一来源 `skills/agentscript/scripts/install.sh`，发版时原样复制为 Release 资产 `install.sh`。它按 `uname` 与 libc 选择资产，下载对应 tar.gz 与 `SHA256SUMS`，校验后安装二进制；默认随后调用宿主 `skill install` 把 skill 放到 `~/.agents/skills/agentscript`，可 `--no-skill` 跳过、`--skill-only` 只处理 skill（给 deb/AUR 用户）、`--force-skill` 与 `--version vX.Y.Z`；下载基地址可用 `AGENTSCRIPT_DOWNLOAD_BASE` 覆盖。不修改 PATH、不调用 sudo。

### skill 由宿主统一落盘

- 宿主在编译期内嵌本 tag 的 `skills/agentscript/` 全部文件（含 `SKILL.md`、`references/`、`scripts/`）。新增公开子命令 `agentscript skill install [--force]`：目标 `~/.agents/skills/agentscript` 不存在则安装，已存在且是 AgentScript skill（`SKILL.md` 声明 `name: agentscript`）则整体更新为当前宿主版本，否则报错要求显式 `--force`；成功输出单行 JSON（`path`、`action`、`files`）。不新增 `skill update`，同一幂等命令承担安装与更新。
- Windows 安装器与 `install.sh` 不再各自复制 skill 文件，而是调用刚装好的宿主执行 `skill install`；`agentscript upgrade` 在 macOS/Linux 自替换后若目标目录已存在则用内嵌内容刷新；目录不存在时不主动新建。`--no-skill` 仍可跳过。
- Release 仍附带 `agentscript-skill.tar.gz`（解压得 `agentscript/` 目录，固定名）供 skill 分发平台与手动使用，但不参与安装链路。**暂不产出「含宿主的 skill 套件」**：等目标技能分发平台明确后再按其规则组装。

### latest.json 与升级

- `latest.json` 升为 `schemaVersion: 2`。结构：
  ```json
  {
    "schemaVersion": 2,
    "version": "0.7.4",
    "tag": "v0.7.4",
    "artifacts": {
      "windows-x64":      { "file": "agentscript-windows-x64-setup.exe", "sha256": "…" },
      "macos-arm64":      { "file": "agentscript-macos-arm64.tar.gz", "sha256": "…" },
      "linux-x64-gnu":    { "file": "agentscript-linux-x64-gnu.tar.gz", "sha256": "…" },
      "linux-x64-musl":   { "file": "agentscript-linux-x64-musl.tar.gz", "sha256": "…" },
      "linux-arm64-gnu":  { "file": "agentscript-linux-arm64-gnu.tar.gz", "sha256": "…" },
      "linux-arm64-musl": { "file": "agentscript-linux-arm64-musl.tar.gz", "sha256": "…" },
      "linux-x64-deb":    { "file": "agentscript_0.7.4_amd64.deb", "sha256": "…" },
      "linux-arm64-deb":  { "file": "agentscript_0.7.4_arm64.deb", "sha256": "…" }
    }
  }
  ```
  文件名不得含路径分隔符；sha256 为 64 位十六进制，并与 `SHA256SUMS` 双重核对。因为尚未到 1.0.0，允许这个破坏性变更：0.7.3 及更早的 Windows 宿主读不懂 v2，`upgrade` 会报错，需手动安装一次 0.7.4，之后恢复自动升级。
- `agentscript upgrade [--check]` 在三平台都可自动升级：Windows 延续下载并静默启动安装器；macOS/Linux 按编译目标与目标 libc（`target_env`）选择对应 tar.gz，下载校验后解压，用同目录临时文件 + rename 原子替换当前可执行文件。仅当宿主所在目录可写且不是包管理器位置时执行替换；位于 `/usr/bin` 等不可写位置（deb、AUR）时返回 `SYSTEM` 错误并给出带新版本 deb 文件名/地址的升级指引，不改动包管理器所有的文件。升级前先优雅停止守护进程；已有 skill 由内嵌内容刷新。

### 入口导流与首次连接

- **入口模型**：S1 从 skill 分发平台来（已有 skill，可能是单独 skill 或含宿主套件，本版按单独 skill 支持）；扩展商店来（先装扩展）；S2 直接来 GitHub 项目页（什么都没装）；S3 已用包管理器装了 CLI。
- **扩展**改用 `runtime.getPlatformInfo()`（Chrome 与 Firefox 均可用、无需权限）识别 `os`/`arch`，替代 UA 嗅探：支持平台显示当前系统与「打开安装说明」，跳到当前界面语言 README 的「从浏览器扩展商店来 / From the browser extension store」章节下的当前系统小节（`#windows-安装` / `#macos-安装` / `#linux-安装` 与 `#windows-install` / `#macos-install` / `#linux-install`）；macOS x86-64、ChromeOS、其他架构显示「暂不支持」并链到项目页。扩展不再内置具体安装命令或下载直链——README 是安装说明的唯一事实来源，改文档无需重发扩展。`needs_pairing` 状态不再打开无 token 的 `/pair` 死路，改为提示/复制带平台完整路径的 `pair` 命令（并提示可由已装 skill 的 Agent 生成链接）；离线状态的复制命令也按平台给完整路径。
- **README**按入口分区：「从浏览器扩展来」「从 skill 来」「已用包管理器装了 CLI」「从零开始」，每平台单独小标题提供稳定锚点；完整参考与开发者内容后置。
- **skill 负责首次连接**：`SKILL.md` 增加首次连接流程——解析脚本报 `HOST_NOT_INSTALLED` 时按平台征得用户明确同意后运行自带安装脚本；宿主可用后用 `agentscript status` 判断是否已有配对浏览器，没有则给出 Firefox（AMO）/Chrome·Edge（项目页说明）的扩展安装方式，并由 Agent 运行 `agentscript pair` 把链接交给用户在已装扩展的浏览器中确认；已有凭据但离线时不重新配对。`references/call.md` 的 `EXECUTOR_NOT_FOUND`/空清单处置指向这段流程。不改宿主协议（`list` 无执行器返回空数组、`status` 已能区分有无配对浏览器）。
- **包管理器用户**：安装 deb/AUR 后运行 `agentscript skill install` 放置 skill；宿主经包管理器升级后重跑同一命令刷新 skill；随后同「从 skill 来」由 Agent 引导装扩展与配对。
- **WSL2**：在 README/用户指南写一小节说明（在 WSL 内运行 Linux 版 `install.sh`，扩展可用 Windows 浏览器通过 localhost 转发连接；扩展按 Windows 显示引导，按文档为准），扩展不做 WSL 特判。

### 验证与版本

- CI 矩阵跑 Windows、macOS（arm64）与 Ubuntu（x64）：`npm test`（宿主测试 + JS 工作区测试）与 `install.sh` 语法检查；Ubuntu 上另构建扩展与校验第三方声明。macOS/Linux 无实机全量验收，以 CI 全绿为标准，后续靠用户反馈。
- 本次变更属新功能但受扩展商店审核期间的兼容性约束（主/次版本必须一致），版本仍走 patch：**0.7.4**，宿主与扩展同版本发布；扩展改动待 Chrome 审核结束后随 0.7.4 上传 AMO/Chrome。

## 考虑过的方案

- **macOS 用 DMG + pkg 装到 `/usr/local/bin`**：否决。无 Apple 开发者签名/公证时未签名 pkg 被 Gatekeeper 拦截，且写 `/usr/local/bin` 需要管理员密码，Agent 无法非交互完成；改为 tar.gz + `install.sh` 装用户目录，curl 下载不带 quarantine 属性，也不触发 Gatekeeper。
- **安装器把宿主目录加入 PATH**：暂不采用。Agent 走解析脚本固定路径表，人主要由 README 复制安装命令与 Agent 配对，不需要 PATH；且旧终端不会立刻生效。文档中的人工命令给完整路径。
- **skill 不内嵌、由 `skill install` 从 Release 下载 `agentscript-skill.tar.gz`**：否决。需要联网且多一个失败点；内嵌后 deb/AUR/离线安装都能把同版本 skill 写到用户目录。
- **把 skill 打进各宿主 tar.gz 并各自复制**：否决。deb 装到 `/usr/share` 后仍需用户再复制；多套复制逻辑容易漂移；改为统一走 `agentscript skill install`。
- **扩展内嵌按平台安装命令与下载直链**：否决。扩展更新走商店审核周期长，安装说明应由 README 承担；扩展只做平台识别与导流。
- **保持 `latest.json` schemaVersion 1 做加法**：否决（项目未到 1.0.0，可接受一次破坏）；v2 用 `artifacts` 表把全部平台资产列清。
- **`upgrade` 在 deb/AUR 环境下尝试 sudo 替换**：否决。包管理器拥有的文件不能绕过；给指引由用户用包管理器升级。

## 代价

- 0.7.3 及更早的 Windows 宿主无法自动升到 0.7.4，需手动装一次安装器。
- macOS 与 Linux 的正式产物没有实机全量验收，lipo/ad-hoc 签名、libc 选择、arm64 GNU/musl 构建只靠 CI 与发布流水线把关；出问题需靠用户反馈修复。
- macOS 二进制未公证：经浏览器下载的 tar.gz 可能被 Gatekeeper 拦截，推荐按文档用 `install.sh` 安装；用户若手动解压需了解放行方式。
- deb/AUR 升级后 skill 不会自动刷新，需要用户或 Agent 再运行一次 `agentscript skill install`；`agentscript upgrade` 在系统目录只能返回指引。
- 扩展与 README 的锚点（中英文两套标题）是隐式契约，改标题需同步扩展常量与测试。

## 进展

- 2026-12-25：Chrome 扩展已在 [Chrome Web Store](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj) 上架。README（中英文）、`docs/user-guide.md`、`SKILL.md`（1.4.1）与 `skills/agentscript/scripts/install.sh` 的下一步提示已将 Chrome/Edge 的扩展安装入口改为 Chrome Web Store 链接，上文「Chrome·Edge（项目页说明）」的引导由该链接取代；Release 的 `agentscript-extension-chrome-X.Y.Z.zip` 保留为无法访问商店或离线时的备用加载方式。Chrome Web Store 的摘要与详细说明文案见 `docs/agents/store-listings.md`。
