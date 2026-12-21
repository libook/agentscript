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
| `CHANGELOG.md` | 在顶部新增 `## X.Y.Z — YYYY-MM-DD` 条目，写清相对上一标签的变化 |
| git tag | 对发布提交打注释 tag：`git tag -a vX.Y.Z <commit> -m "chore(release): vX.Y.Z"` |

不要手改的版本号：

- `packages/extension/dist/**` 里的 manifest：构建产物，不入库；改完 `src/manifest.*.json` 后重新构建即可（见下）。
- `skills/agentscript/SKILL.md` 的 `metadata.version`（当前 `1.3.2`）：skill 文档自身的版本，独立维护，只在 skill 内容变化时递增，不参与产品版本同步。
- `examples/` 脚本里的 `@version`：各示例能力自己的版本，与产品版本无关。
- `docs/adr/`、`CHANGELOG.md` 历史条目里出现的版本号：历史记录，不改。

## 新增版本声明时

如果在别处新增了跟随产品版本的文件或字段（例如新的 manifest、新的包），必须同时：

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

# 4. 重建扩展产物（上传 Firefox Add-ons / Chrome Web Store 用 dist）
npm run build -w @agentscript/extension

# 5. 提交后打标签（推送 tag 会触发 release 工作流）
git add -A && git commit -m "chore(release): vX.Y.Z"
git tag -a vX.Y.Z -m "chore(release): vX.Y.Z"
git push origin master vX.Y.Z
```

- 扩展与宿主的主/次版本必须一致（ADR-0019）；修订号（`Z`）可独立，但发版流程仍统一升级所有文件，避免版本护栏失败。
- 扩展商店上传用的 `packages/extension/dist/chrome`、`dist/firefox` 必须在改完版本后重建；未重建的旧 `dist` 不会反映新版本号。
- 扩展商店渠道：Firefox 版已在 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) 上架，发版后在 AMO 开发者中心上传新版本（`dist/firefox` 或 Release 的 XPI）以获得签名与自动更新；Chrome/Edge 在 Chrome Web Store 开发者后台上传 `dist/chrome`（或 Release 的 chrome zip），每次发版都需同步提交新版本。商店版本必须与宿主主/次版本一致（`0.X.*`）。
- `THIRD_PARTY_NOTICES.md` 由 `scripts/third-party-notices.mjs` 生成，依赖（Cargo.lock / package-lock）变化或发版前执行 `npm run notices` 并提交差异；随发布资产一并分发（ADR-0025 许可决定）。`npm run notices -- --check` 只比较不写入，与现有文件不一致时以退出码 1 失败；CI 用它防止声明漂移。
- 发布资产命名与下载基地址见 [ADR-0026](../adr/0026-host-install-layout-and-install-upgrade.md)。

## 发布流水线

`.github/workflows/ci.yml` 在推送到 `master`、Pull Request 与手动触发时运行：`npm ci` → `npm test` → `npm run build -w @agentscript/extension` → `npm run notices -- --check`。

`.github/workflows/release.yml` 在推送 `v*` 标签或手动触发（输入 tag，形如 `vX.Y.Z`）时运行，产物发布为同名的 GitHub Release：

1. 校验 tag 为 `vX.Y.Z` 且与根 `package.json` 的 `version` 一致，并运行 `cargo test -p agentscript --test version --locked` 复核所有版本声明；
2. `npm ci` 后执行 `npm run build -w @agentscript/extension`，再运行 `node scripts/extension-assets.mjs --dir dist/release --version X.Y.Z` 生成 `agentscript-extension-chrome-X.Y.Z.zip` 与 `agentscript-extension-firefox-X.Y.Z.xpi`（脚本会核对根 `package.json` 与两份 `dist/*/manifest.json` 的版本一致，并清理旧版扩展产物）；
3. `cargo build --release -p agentscript --locked` 构建宿主；
4. 在 `windows-latest` 上安装 Inno Setup 6，用 `ISCC.exe installer/agentscript.iss /DAppVersion=X.Y.Z` 编译 `installer/agentscript.iss`，产物为 `dist/release/agentscript-windows-x64-setup.exe`（用户级安装到 `%LOCALAPPDATA%\Programs\AgentScript`，可选任务把 `skills/agentscript` 复制到 `~/.agents/skills/agentscript` 且不覆盖已有目录）；
5. 把 `THIRD_PARTY_NOTICES.md` 复制进 `dist/release/`，运行 `node scripts/release-assets.mjs --dir dist/release --version X.Y.Z --tag vX.Y.Z` 生成 `latest.json`（`schemaVersion`、`version`、`tag`、`assets["windows-x64"].installer/sha256`）与 `SHA256SUMS`（目录内除自身外所有文件的 `<sha256>  <filename>`，包含安装器、扩展 zip/xpi、声明与 `latest.json`）；
6. 用 `gh release create` / `gh release upload --clobber` 上传 `dist/release/*`（安装器、扩展 zip/xpi、`THIRD_PARTY_NOTICES.md`、`latest.json`、`SHA256SUMS`）。

发布后的分发渠道：

- **安装器**：GitHub Release 资产 `agentscript-windows-x64-setup.exe`，由 `skills/agentscript/scripts/install.ps1` 下载并按 `SHA256SUMS` 校验；解析脚本的下载基地址固定为 `https://github.com/libook/agentscript/releases/latest/download/`（可用 `AGENTSCRIPT_DOWNLOAD_BASE` 覆盖）。
- **自动升级**：`agentscript upgrade` 读取同一基地址的 `latest.json`（版本、tag、安装器名与 SHA-256），下载 `SHA256SUMS` 交叉核对两处安装器校验值并按 SHA-256 验证安装器后启动静默安装；发布完成后可用 `agentscript upgrade --check` 确认返回的 `latestVersion`/`tag` 与刚发的版本一致（当前宿主同版本时应为 `upToDate: true`）。
- **扩展分发**：Firefox 用户在 [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) 安装已签名版本（可持久安装、随 AMO 自动更新）；Chrome/Edge 在 Chrome Web Store 审核期间通过 Release 的 `agentscript-extension-chrome-X.Y.Z.zip` 解压后在开发者模式「加载已解压的扩展程序」。Release 仍附带 `agentscript-extension-chrome-X.Y.Z.zip` 与未签名的 `agentscript-extension-firefox-X.Y.Z.xpi`（仅适合 `about:debugging` 临时加载或离线环境），不发布 CRX。扩展与宿主主/次版本必须一致，必须随同一 tag 构建发布。
- **Cargo 发布版**：不发布到 crates.io；已装 Rust 的用户（macOS/Linux 官方安装包落地前的过渡，以及 Windows 的补充渠道）从同一 tag 安装：`cargo install --git https://github.com/libook/agentscript --tag vX.Y.Z --locked agentscript`。标签必须已推送且包含对应版本提交，二进制落在 `~/.cargo/bin/agentscript`（Windows 为 `%USERPROFILE%\.cargo\bin\agentscript.exe`），也在解析脚本的 Cargo 回退查找路径里。

本地验证发布脚本（无 Inno Setup 时也可先准备占位文件验证版本逻辑）：

```bash
node scripts/extension-assets.mjs --dir <输出目录> --version X.Y.Z
node scripts/release-assets.mjs --dir <含占位 agentscript-windows-x64-setup.exe 的目录> --version X.Y.Z --tag vX.Y.Z
```

`extension-assets.mjs` 需要先构建扩展（`packages/extension/dist/{chrome,firefox}` 的 manifest 版本须与 `--version` 一致），输出 `agentscript-extension-chrome-X.Y.Z.zip` 与 `agentscript-extension-firefox-X.Y.Z.xpi`；单元测试 `scripts/extension-assets.test.mjs` 由根 `npm test` 一并执行。
