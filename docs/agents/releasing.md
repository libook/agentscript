# 发版与版本同步（Releasing）

版本信息分散在多个文件与产物里，靠 `crates/host/tests/version.rs` 的护栏测试防止漏改；发版时按本页逐项更新并验证。

## 版本来源与需要同步的位置

宿主、`@agentscript/core`、`@agentscript/extension`、两份扩展 manifest 与根 `package.json` 统一使用同一段三段式版本号 `X.Y.Z`。发版时全部改成同一个新版本号：

| 文件 | 字段 / 说明 |
| --- | --- |
| `crates/host/Cargo.toml` | `[package].version`（宿主版本来源；`crates/host/src/protocol.rs` 的 `HOST_VERSION` 由 `env!("CARGO_PKG_VERSION")` 自动派生，无需手改） |
| `package.json` | 根 `version` |
| `packages/core/package.json` | `version` |
| `packages/extension/package.json` | `version`，以及 `dependencies["@agentscript/core"]` 的 `^X.Y.Z` 版本范围 |
| `packages/extension/src/manifest.chrome.json` | `version` |
| `packages/extension/src/manifest.firefox.json` | `version` |
| `package-lock.json` | 由 `npm install --package-lock-only --ignore-scripts` 同步（根/工作区 `version`、扩展对 `@agentscript/core` 的 `^X.Y.Z` 范围），并提交锁文件变更 |
| `Cargo.lock` | 由 `cargo test --workspace` 或 `cargo build` 自动刷新 `agentscript` 的版本，并提交锁文件变更 |
| `packaging/aur/PKGBUILD`、`packaging/aur/.SRCINFO` | `pkgver` 与 `source` 中的 tag（AUR 模板；提 AUR 前用 `updpkgsums` 生成真实 `sha256sums`） |
| `CHANGELOG.md` | 在顶部新增 `## X.Y.Z — YYYY-MM-DD` 条目，写清相对上一标签的变化 |
| git tag | 对发布提交打注释 tag：`git tag -a vX.Y.Z <commit> -m "chore(release): vX.Y.Z"` |

不要手改的版本号：

- `packages/extension/dist/**` 里的 manifest：构建产物，不入库；改完 `src/manifest.*.json` 后重新构建即可（见下）。
- `skills/agentscript/SKILL.md` 的 `metadata.version`（当前 `1.15.0`）：skill 文档自身的版本，独立维护，只在 skill 内容变化时递增，不参与产品版本同步。
- `examples/` 脚本里的 `@version`：各示例能力自己的版本，与产品版本无关。
- `docs/adr/`、`CHANGELOG.md` 历史条目里出现的版本号：历史记录，不改。
- `latest.json` 里的文件名：Windows 安装器与 tar.gz 固定名（不带版本号），deb 带版本号（`agentscript_<version>_amd64.deb` / `_arm64.deb`），由 `scripts/release-assets.mjs` 按 `--version` 校验。

## 新增版本声明时

如果在别处新增了跟随产品版本的文件或字段（例如新的 manifest、新的包、新的打包模板），必须同时：

1. 把它加入 `crates/host/tests/version.rs` 的同步断言；
2. 更新本页的清单与 `docs/agents/testing.md` 的说明。

## 发版检查清单

```bash
# 1. 同步 package-lock.json（改完各处版本号后执行）
npm install --package-lock-only --ignore-scripts

# 2. 依赖变化或发版前刷新第三方声明，并确认与锁文件一致
npm run notices
npm run notices -- --check

# 3. 跑完整测试（同时刷新 Cargo.lock；version.rs 校验所有版本声明）
npm test

# 4. 重建扩展产物（Release 的扩展 zip/xpi 由它打包；商店提交复用该 Release 资产）
npm run build -w @agentscript/extension

# 5. 提交后打标签（推送 tag 会触发 release 工作流）
git add -A && git commit -m "chore(release): vX.Y.Z"
git tag -a vX.Y.Z -m "chore(release): vX.Y.Z"
git push origin master vX.Y.Z
```

- 扩展与宿主的主/次版本必须一致（ADR-0019）；修订号（`Z`）可独立，但发版流程仍统一升级所有文件，避免版本护栏失败。
- 扩展商店上传用的 `packages/extension/dist/chrome`、`dist/firefox` 必须在改完版本后重建；未重建的旧 `dist` 不会反映新版本号。
- 扩展商店渠道：Firefox 版已在 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) 上架，Chrome/Edge 版已在 [Chrome Web Store](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj) 上架。发版时 Release 工作流的 `publish-stores` job 在 `store-publish` Environment 审批后，复用 Release 的扩展 zip/xpi 自动向两商店提交新版本（Chrome 用 Workload Identity Federation 换取短期 access token，JSON key 为备选；预查已有版本则跳过）；一次性配置、审批、重跑与人工回退上传见 `docs/agents/store-publishing.md`（ADR-0029）。商店版本必须与宿主主/次版本一致（当前 `1.0.x`）。商店文案（摘要与详细说明，中英文）见 `docs/agents/store-listings.md`；更新商店说明时先核对版本要求、支持平台与安装流程是否与 README 和实现一致。
- `THIRD_PARTY_NOTICES.md` 由 `scripts/third-party-notices.mjs` 生成，依赖（Cargo.lock / package-lock）变化或发版前执行 `npm run notices` 并提交差异；随发布资产一并分发（ADR-0025 许可决定）。`npm run notices -- --check` 只比较不写入，与现有文件不一致时以退出码 1 失败；CI 用它防止声明漂移。
- 发布资产命名、平台矩阵、skill 内嵌与入口导流见 [ADR-0027](../adr/0027-multi-platform-host-and-agent-first-onboarding.md)；早期 Windows 单平台规则见 [ADR-0026](../adr/0026-host-install-layout-and-install-upgrade.md)（已被 0027 扩展/取代的部分以 0027 为准）。

## 发布流水线

`.github/workflows/ci.yml` 在推送到 `master`、Pull Request 与手动触发时，在 **Windows x64（`windows-latest`）、macOS arm64（`macos-15`）、Linux x64（`ubuntu-22.04`）** 上并行运行：`npm ci` → 检查 `install.sh`/`agentscript.sh` 语法与 `install.sh --help` → `npm test`（含 Rust 宿主测试、`scripts/*.test.mjs` 与全部 JS 工作区测试）→ `npm run build -w @agentscript/extension` → `npm run notices -- --check`。

`.github/workflows/release.yml` 在推送 `v*` 标签或手动触发（输入 tag，形如 `vX.Y.Z`）时运行，产物汇总后发布为同名的 GitHub Release：

1. **meta**：校验 tag 为 `vX.Y.Z` 且与根 `package.json` 的 `version` 一致，输出 `VERSION`/`TAG` 供后续 job 使用。
2. **windows**（`windows-latest`）：`cargo test -p agentscript --test version --locked` 复核所有版本声明；`npm ci`、构建扩展并用 `node scripts/extension-assets.mjs --dir dist/release --version X.Y.Z` 生成 `agentscript-extension-chrome-X.Y.Z.zip` 与 `agentscript-extension-firefox-X.Y.Z.xpi`；`cargo build --release -p agentscript --locked` 构建宿主；安装 Inno Setup 6 并执行 `ISCC.exe installer/agentscript.iss /DAppVersion=X.Y.Z` 产出 `agentscript-windows-x64-setup.exe`（用户级安装到 `%LOCALAPPDATA%\Programs\AgentScript`；可选任务执行 `agentscript skill install` 注册/更新 skill，不覆盖无关目录）；复制 `THIRD_PARTY_NOTICES.md`。
3. **macos**（`macos-15`，Apple Silicon）：`cargo build --release -p agentscript --locked --target aarch64-apple-darwin`；`codesign --force --sign -` 做 ad-hoc 签名并 `codesign --verify --strict`；把 `agentscript` 与 `LICENSE` 打包为 **`agentscript-macos-arm64.tar.gz`**（文件名固定不带版本号，包内只有这两个文件）。
4. **linux**（`ubuntu-22.04`）：`cargo install cross --locked` 后用 `cross build --release -p agentscript --locked --target <target>` 构建四个目标：`x86_64-unknown-linux-gnu`、`x86_64-unknown-linux-musl`、`aarch64-unknown-linux-gnu`、`aarch64-unknown-linux-musl`，各自把 `agentscript` 与 `LICENSE` 打包为 `agentscript-linux-{x64,arm64}-{gnu,musl}.tar.gz`；用 `dpkg-deb --build --root-owner-group` 为两个 GNU 目标生成 **`agentscript_<version>_amd64.deb` / `agentscript_<version>_arm64.deb`**（仅装 `/usr/bin/agentscript` 与版权文件，不附 skill、不装服务、不改 PATH，`Depends: libc6 (>= 2.31)`）。
5. **package**（`ubuntu-22.04`）：把 `skills/agentscript/` 打包为 `agentscript-skill.tar.gz`（解压得到 `agentscript/` 目录），并把 `skills/agentscript/scripts/install.sh` 原样复制为 Release 资产 `install.sh`（`chmod 755` 并 `sh -n` 检查）。
6. **publish**（`ubuntu-22.04`）：下载全部 job 的 artifact 到 `dist/release/`，运行 `node scripts/release-assets.mjs --dir dist/release --version X.Y.Z --tag vX.Y.Z` 生成 **`latest.json`（`schemaVersion: 2`）** 与 `SHA256SUMS`，再用 `gh release create` / `gh release upload --clobber` 上传 `dist/release/*`。
7. **publish-stores**（`ubuntu-22.04`，`environment: store-publish`，`permissions: contents: read` + `id-token: write`）：等待 Environment 审批（Required reviewers）后，用 `gh release download "$TAG"` 取回 `agentscript-extension-chrome-X.Y.Z.zip`、`agentscript-extension-firefox-X.Y.Z.xpi` 与 `SHA256SUMS`；若设置了 `GCP_WORKLOAD_IDENTITY_PROVIDER` 与 `GCP_SERVICE_ACCOUNT` 两个 Environment variables，先由 `google-github-actions/auth@v3` 经 Workload Identity Federation 换取 Chrome 短期 access token（scope 仅 `chromewebstore`；未设置时回退到 Environment secret `CHROME_SERVICE_ACCOUNT_JSON`）；再运行 `node scripts/store-submit.mjs --version X.Y.Z --tag vX.Y.Z --dir dist/release --store both`：核对 SHA-256，预查两商店（目标版本已提交/已发布则跳过），Chrome 走 API v2（`upload` → 轮询 → `publish`），Firefox 走 AMO API v5（上传 XPI → 轮询校验 → 创建 version 并附 `git archive` 源码包），结果与警告写入 job summary；任一失败则 job 失败，可用「重跑失败的 job」安全重试（已提交的那家跳过）。配置与排障见 `docs/agents/store-publishing.md`（ADR-0029）。

### `latest.json`（schemaVersion 2）

```json
{
  "schemaVersion": 2,
  "version": "0.7.4",
  "tag": "v0.7.4",
  "artifacts": {
    "windows-x64":      { "file": "agentscript-windows-x64-setup.exe",              "sha256": "<64 hex>" },
    "macos-arm64":      { "file": "agentscript-macos-arm64.tar.gz",                 "sha256": "<64 hex>" },
    "linux-x64-gnu":    { "file": "agentscript-linux-x64-gnu.tar.gz",               "sha256": "<64 hex>" },
    "linux-x64-musl":   { "file": "agentscript-linux-x64-musl.tar.gz",              "sha256": "<64 hex>" },
    "linux-arm64-gnu":  { "file": "agentscript-linux-arm64-gnu.tar.gz",             "sha256": "<64 hex>" },
    "linux-arm64-musl": { "file": "agentscript-linux-arm64-musl.tar.gz",            "sha256": "<64 hex>" },
    "linux-x64-deb":    { "file": "agentscript_0.7.4_amd64.deb",                    "sha256": "<64 hex>" },
    "linux-arm64-deb":  { "file": "agentscript_0.7.4_arm64.deb",                    "sha256": "<64 hex>" }
  }
}
```

`release-assets.mjs` 要求 8 个平台产物与 `agentscript-skill.tar.gz`、`install.sh` 全部存在，文件名不得含路径分隔符，`sha256` 为 64 位十六进制，并与 `SHA256SUMS`（目录内除自身外所有文件）双重核对；缺任一资产直接失败。`scripts/release-assets.test.mjs` 由根 `npm test` 一并执行。

### 发布后的分发渠道

- **Windows 安装器**：Release 资产 `agentscript-windows-x64-setup.exe`，由 `skills/agentscript/scripts/install.ps1` 下载并按 `SHA256SUMS` 校验；安装器默认静默执行 `agentscript skill install`（Inno `[Run]` 段），所以升级安装也会刷新已有托管 skill。
- **macOS / Linux `install.sh`**：Release 资产 `install.sh`（单一来源 `skills/agentscript/scripts/install.sh`）。它检测 `uname -s`/`uname -m` 与 libc（`ldd --version` 含 musl 或存在 `/lib/ld-musl-*.so.1`），选对应 `agentscript-<平台>.tar.gz`，下载 `SHA256SUMS` 校验后解压，把 `agentscript` 原子替换到 `${AGENTSCRIPT_INSTALL_DIR:-$HOME/.local/bin}/agentscript`，停止旧宿主，再执行 `agentscript skill install`。也支持 `--version vX.Y.Z`、`--libc gnu|musl`、`--no-skill`、`--skill-only`（只刷新 skill，适合 `.deb`/AUR 用户）、`--force-skill`。下载基地址用 `AGENTSCRIPT_DOWNLOAD_BASE` 覆盖。
- **Linux `.deb`**：`agentscript_<version>_{amd64,arm64}.deb`，仅安装 `/usr/bin/agentscript` 与 `/usr/share/doc/agentscript/copyright`；装完运行 `agentscript skill install`。升级由包管理器负责，`agentscript upgrade` 在不可写目录会返回指引。
- **AUR（可选）**：`packaging/aur/PKGBUILD` 从源码 tag 构建（`makedepends=('cargo')`），提交前用 `updpkgsums` 更新校验值；装完运行 `agentscript skill install`。
- **自动升级**：`agentscript upgrade` 读取同一基地址的 `latest.json`（v2），按编译目标（`cfg!(all(target_os, target_arch, target_env))`）选 `artifacts[<key>]`，与 `SHA256SUMS` 交叉核对后下载并按 SHA-256 校验；Windows 静默启动安装器并返回 `installerStarted: true`，macOS/Linux 停止宿主后原子替换 `current_exe()`（要求安装目录可写，否则返回 `SYSTEM` 错误与 deb 指引）并刷新已有托管 skill（`updated: true`、`skillUpdated`）。0.7.3 及更早的 Windows 宿主读不懂 `latest.json` v2，会报错，需手动装一次 0.7.4。发布完成后可用 `agentscript upgrade --check` 确认 `latestVersion`/`tag` 与刚发的版本一致（同版本应为 `upToDate: true`）。
- **skill 分发**：`agentscript-skill.tar.gz` 供 skill 分发平台与手动安装；`install.sh --skill-only`、Windows 安装器、`agentscript upgrade` 与 `agentscript skill install` 都只写 `~/.agents/skills/agentscript`（幂等，默认拒绝覆盖非 AgentScript 目录，`--force` 例外）。
- **扩展分发**：Chrome/Edge 用户在 [Chrome Web Store](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj) 安装，Firefox 用户在 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) 安装已签名版本；两者都随商店更新。Release 仍附带 `agentscript-extension-chrome-X.Y.Z.zip`（无法访问商店或离线时解压后在开发者模式加载）与未签名的 `agentscript-extension-firefox-X.Y.Z.xpi`（仅供临时加载/离线使用）。扩展与宿主主/次版本必须一致，必须随同一 tag 构建发布。扩展状态区按 `runtime.getPlatformInfo()` 识别平台，把用户导向 README / `README.zh-CN.md` 的对应安装章节（锚点见 `packages/extension/src/options.js` 的 `README_ANCHORS`，改 README 标题时同步）。
- **Cargo 发布版**：不发布到 crates.io；已装 Rust 的用户（及不支持的平台）可从同一 tag 安装：`cargo install --git https://github.com/libook/agentscript --tag vX.Y.Z --locked agentscript`。

本地验证发布脚本（无多平台环境时用占位文件验证清单逻辑）：

```bash
node scripts/extension-assets.mjs --dir <输出目录> --version X.Y.Z
# 在含 8 个平台产物 + agentscript-skill.tar.gz + install.sh 的目录里：
node scripts/release-assets.mjs --dir <输出目录> --version X.Y.Z --tag vX.Y.Z
# 校验扩展发布资产并只读预查商店（不写商店；无凭据时只做本地校验）：
node scripts/store-submit.mjs --version X.Y.Z --tag vX.Y.Z --dir <输出目录> --dry-run
```

`extension-assets.mjs` 需要先构建扩展（`packages/extension/dist/{chrome,firefox}` 的 manifest 版本须与 `--version` 一致），输出 `agentscript-extension-chrome-X.Y.Z.zip` 与 `agentscript-extension-firefox-X.Y.Z.xpi`；其单元测试 `scripts/extension-assets.test.mjs`、`scripts/release-assets.test.mjs` 与 `scripts/store-submit.test.mjs` 由根 `npm test` 一并执行。
