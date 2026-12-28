# 扩展商店提交（Store Publishing）

发版时向 Chrome Web Store 与 Firefox Add-ons（AMO）提交扩展包由 `release.yml` 的 `publish-stores` job 自动完成（ADR-0029）：它复用 GitHub Release 上的扩展预构建产物，经 GitHub Environment 人工批准后调用 `scripts/store-submit.mjs`。本页记录一次性配置、日常发版、重跑、人工回退与排障。

## 一次性配置

### 1. Chrome Web Store 服务账号

1. 打开 Google Cloud Console，新建或选择项目，搜索并启用 **Chrome Web Store API**。
2. 创建服务账号（不需要授予任何 IAM 角色）：IAM 和管理 → 服务账号 → 创建服务账号。
3. 为该服务账号创建 JSON key：进入服务账号 → 密钥 → 添加密钥 → 创建新密钥 → JSON，下载文件。
4. 打开 Chrome Web Store 开发者后台 → **Account** 页 → 把服务账号邮箱（`xxx@项目.iam.gserviceaccount.com`）加为 API 访问者。
5. 在开发者后台 **Publisher → Settings** 复制 **Publisher ID**。

> 服务账号 key 只能存进 GitHub Environment secret，不要提交进仓库或发到 Issue/PR。Google 会自动吊销在公开仓库中检测到的服务账号 key。key 泄露或轮换时：在同一服务账号下新建 JSON key、更新 secret，旧 key 在 GCP 删除即可（服务账号本身不需重新授权）。

### 2. Firefox Add-ons API 凭据

打开 <https://addons.mozilla.org/developers/addon/api/key/> 生成 API 凭据，得到 **JWT issuer**（即 API key）与 **JWT secret**。密钥泄露时在该页重新生成，旧凭据立即失效。

### 3. GitHub Environment

仓库 **Settings → Environments → New environment**，名称 `store-publish`：

- **Required reviewers**：添加你自己的 GitHub 账号。**不要**勾选 "Prevent self-review"（个人仓库只有你一个审批人，勾了之后没人能批准自己的运行）。
- **Deployment branches and tags**：保持默认 All branches。若收紧，必须同时允许 `master` 与 `v*`——手动 `workflow_dispatch` 运行的 ref 是 `master`，只允许 tag 会把手动触发挡掉。
- **Environment secrets**：
  - `CHROME_SERVICE_ACCOUNT_JSON`：服务账号 JSON key 文件全文（整份 JSON，保留 `private_key` 中的换行）。
  - `AMO_API_KEY`：AMO API key（JWT issuer）。
  - `AMO_API_SECRET`：AMO API secret。
- **Environment variables**：
  - `CHROME_PUBLISHER_ID`：Chrome 开发者后台的 Publisher ID。

公开常量（Chrome item id `hmaolijboalhgmjojebajfmgehmnlllj`、AMO add-on `agentscript`）是脚本默认值，无需配置；需要时可用同名环境变量 `CHROME_ITEM_ID` / `AMO_ADDON_ID` 覆盖。

## 日常发版

1. 按 `docs/agents/releasing.md` 的检查清单同步版本、跑测试、重建扩展、提交并打 tag：`git push origin master vX.Y.Z`。
2. Release 工作流构建并发布 GitHub Release 后，`publish-stores` job 停在 **Waiting for review**（尚未执行任何步骤，也拿不到 secrets）。
3. 在 Actions 运行页点 **Review deployments** → 选 `store-publish` → **Approve and deploy**（或 Reject，不提交任何内容）。
4. job 自动执行：下载 Release 的扩展 zip/xpi 与 `SHA256SUMS` → 核对 SHA-256 → 预查两商店 → 上传并提交审核 → 把结果、警告与审核入口写入 job summary。

工作流只确认「已提交审核」；审核时长与结果由两商店异步决定（AMO 附源码包会进入管理员评审），驳回或需要修改时按商店后台提示处理。

## 预查、跳过与重跑

- 每个商店提交前先只读预查：Chrome 看 `fetchStatus` 已发布/已提交的 `crxVersion`，AMO 看版本列表；目标版本已在审核中或已发布则记为 `skipped`（job 成功）。
- 两家商店都会尝试；任一失败则 job 失败。在 Actions 运行页对失败的运行点 **Re-run failed jobs** 即可：已提交的那家会被预查跳过，只重试失败的一家。
- 两家都成功但想确认状态时，重跑会得到两行 `skipped`，不会重复提交。

## 本地校验（dry-run）

```bash
# 校验版本/资产/SHA256SUMS；有凭据时只读预查商店，不做任何写操作
node scripts/store-submit.mjs --version X.Y.Z --tag vX.Y.Z --dir dist/release --dry-run

# 只检查某一家
node scripts/store-submit.mjs --version X.Y.Z --tag vX.Y.Z --dir dist/release --store chrome --dry-run
```

本地真提交需要把凭据放进环境变量（`CHROME_PUBLISHER_ID`、`CHROME_SERVICE_ACCOUNT_JSON`、`AMO_API_KEY`、`AMO_API_SECRET`）并去掉 `--dry-run`；不推荐绕过 Environment 审批在本地提交。

## 人工回退上传

自动化不可用（凭据失效、API 变更等）时，可在商店后台手工提交同一份 Release 资产：

- **Chrome Web Store**：开发者后台 → 该扩展 → Package → Upload new package，选择 Release 的 `agentscript-extension-chrome-X.Y.Z.zip` → 提交审核。
- **Firefox Add-ons**：开发者中心 → 该扩展 → Upload New Version，选择 Release 的 `agentscript-extension-firefox-X.Y.Z.xpi`；在 Source code 处上传同一 tag 的源码包：

  ```bash
  git archive --format=zip --prefix=agentscript-X.Y.Z/ vX.Y.Z -o agentscript-X.Y.Z-source.zip
  ```

  源码包根目录自带 `AMO-SOURCE.md`（构建环境、重建步骤与目录说明）。

## 排障

- **审批一直卡在 Waiting for review**：审批人是自己，需在 Actions 运行页点 Review deployments；检查 Environment 是否误开了 Prevent self-review；等待审批默认 30 天超时。
- **Chrome 401/403**：服务账号邮箱未加到开发者后台 Account 页、Chrome Web Store API 未启用、`CHROME_PUBLISHER_ID` 填错，或 key 被吊销（重新生成 key 并更新 `CHROME_SERVICE_ACCOUNT_JSON`）。
- **Chrome 版本冲突**：目标版本已上传过草稿且未提交（预查只看已提交/已发布），在开发者后台提交该草稿或提升版本号；已提交/已发布的版本会被预查跳过。
- **Chrome 警告**：查看 job summary 的「警告」小节；`blockOnWarnings: false` 不阻塞提交，警告可在后台处理后由审核流程判断。
- **AMO 401/403**：`AMO_API_KEY` / `AMO_API_SECRET` 错误或已失效，在 AMO API key 页重新生成并更新 secrets。
- **AMO 校验未通过**：job 日志会带 `validation.errors` 的 message；修正扩展后提升版本号重试。
- **AMO 源码包**：由 `git archive <tag>` 生成，仓库根必须有 `AMO-SOURCE.md`；`git archive` 失败时先确认 checkout 到了目标 tag。
- **凭据/日志安全**：脚本、日志与 summary 不输出 token、私钥或 `Authorization`；排查时不要打开 GitHub Actions 的 raw logs 去搜索 secrets 值。

## 相关文件

- `.github/workflows/release.yml`：`publish-stores` job。
- `scripts/store-submit.mjs`：提交脚本；`scripts/store-submit.test.mjs`：mock HTTP 单测。
- `AMO-SOURCE.md`：随源码包提交给 AMO 评审的构建说明。
- `docs/adr/0029-store-submission-automation.md`：决定与取舍记录。
