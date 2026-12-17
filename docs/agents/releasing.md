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
- `skills/agentscript/SKILL.md` 的 `metadata.version`（当前 `1.1.0`）：skill 文档自身的版本，独立维护，只在 skill 内容变化时递增，不参与产品版本同步。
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

# 2. 依赖变化或发版前刷新第三方声明
npm run notices

# 3. 跑完整测试（同时刷新 Cargo.lock；version.rs 校验所有版本声明）
npm test

# 4. 重建扩展产物并上传商店
npm run build -w @agentscript/extension

# 5. 提交后打标签
git add -A && git commit -m "chore(release): vX.Y.Z"
git tag -a vX.Y.Z -m "chore(release): vX.Y.Z"
```

- 扩展与宿主的主/次版本必须一致（ADR-0019）；修订号（`Z`）可独立，但发版流程仍统一升级所有文件，避免版本护栏失败。
- 扩展商店上传用的 `packages/extension/dist/chrome`、`dist/firefox` 必须在改完版本后重建；未重建的旧 `dist` 不会反映新版本号。
- `THIRD_PARTY_NOTICES.md` 由 `scripts/third-party-notices.mjs` 生成，依赖（Cargo.lock / package-lock）变化或发版前执行 `npm run notices` 并提交差异；随发布资产一并分发（ADR-0025 许可决定）。
- 发布资产命名与下载基地址见 [ADR-0026](../adr/0026-host-install-layout-and-install-upgrade.md)。
