# 扩展商店提交（Store Publishing）

发版时向 Chrome Web Store 与 Firefox Add-ons（AMO）提交扩展包由 `release.yml` 的 `publish-stores` job 自动完成（ADR-0029）：它复用 GitHub Release 上的扩展预构建产物，经 GitHub Environment 人工批准后调用 `scripts/store-submit.mjs`。本页记录一次性配置、日常发版、重跑、人工回退与排障。

## 一次性配置

### 1. Chrome Web Store 服务账号（Workload Identity Federation）

Chrome 认证采用 GitHub Actions OIDC + Google Cloud **Workload Identity Federation（WIF）**：每次运行时工作流用仓库的 OIDC token 换取服务账号的短期 access token（scope 仅 `chromewebstore`，有效期 1 小时），仓库与 GCP 都不保存长期私钥。服务账号 JSON key 只作为备选方案保留（见本节末尾）。

1. 打开 Google Cloud Console，新建或选择项目，搜索并启用 **Chrome Web Store API**；同时确认已启用 **IAM Service Account Credentials API**（`iamcredentials.googleapis.com`）与 **Security Token Service API**（`sts.googleapis.com`），WIF 换取 token 需要它们（也可用下方 `gcloud services enable` 一次启用）。
2. 创建服务账号（不需要授予项目级 IAM 角色）：IAM 和管理 → 服务账号 → 创建服务账号，记下邮箱（`xxx@项目.iam.gserviceaccount.com`）；或用下方 `gcloud iam service-accounts create` 创建（邮箱为 `github-store-submit@项目ID.iam.gserviceaccount.com`）。
3. 在 Cloud Shell 或已登录 `gcloud` 的终端里执行下列命令。**命令里的 `PROJECT_ID`、`PROJECT_NUMBER`、`SA_EMAIL` 都是占位符**，先把前两个变量设成实际值（`PROJECT_ID` 是项目 ID，即 Cloud Shell 提示符括号里的名字；`SA_EMAIL` 是服务账号邮箱；`PROJECT_NUMBER` 是项目**编号**，不是项目 ID，拼 provider 资源名与 `principalSet` 都要用）：

   ```bash
   # 把 PROJECT_ID 换成你的项目 ID；服务账号邮箱若不是默认名也一并改 SA_EMAIL
   export PROJECT_ID=你的项目ID
   export SA_EMAIL="github-store-submit@${PROJECT_ID}.iam.gserviceaccount.com"
   export PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
   echo "PROJECT_NUMBER=$PROJECT_NUMBER SA_EMAIL=$SA_EMAIL"
   ```

   确认输出的项目编号与服务账号邮箱无误后，再整段执行（`iam service-accounts create` 那一行在服务账号已存在时会报已存在，可跳过）：

   ```bash
   # 启用 Chrome Web Store API、IAM Service Account Credentials API、Security Token Service API
   gcloud services enable chromewebstore.googleapis.com iamcredentials.googleapis.com sts.googleapis.com \
     --project="$PROJECT_ID"

   # 创建服务账号（已在控制台创建过可跳过，但 SA_EMAIL 要对应）
   gcloud iam service-accounts create github-store-submit \
     --project="$PROJECT_ID" --display-name="GitHub Actions store submit"

   # 创建 Workload Identity Pool 与 OIDC Provider
   gcloud iam workload-identity-pools create github-actions \
     --project="$PROJECT_ID" --location=global --display-name="GitHub Actions"

   gcloud iam workload-identity-pools providers create-oidc github \
     --project="$PROJECT_ID" --location=global \
     --workload-identity-pool=github-actions \
     --display-name="GitHub Actions" \
     --issuer-uri="https://token.actions.githubusercontent.com/" \
     --attribute-mapping="google.subject=assertion.sub,attribute.repository_id=assertion.repository_id,attribute.repository_owner_id=assertion.repository_owner_id,attribute.environment=assertion.environment" \
     --attribute-condition="assertion.repository_id=='1500119406' && assertion.environment=='store-publish'"

   # 允许该池中本仓库的 GitHub Actions 冒充服务账号
   gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
     --project="$PROJECT_ID" \
     --role="roles/iam.workloadIdentityUser" \
     --member="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github-actions/attribute.repository_id/1500119406"
   ```

   - Issuer 必须是 `https://token.actions.githubusercontent.com/`（带结尾斜杠）；audience 保持默认（provider 完整资源名，`google-github-actions/auth` 会自动带上）。
   - Attribute condition 把换取 token 限定到**本仓库**（不可变数字 ID `1500119406`，可用 `gh api repos/libook/agentscript --jq .id` 核对）且运行在 **`store-publish` 环境**（即人工审批通过之后）。条件不匹配时 STS 会拒绝换取 token。
   - `principalSet` 中的仓库 ID 与 provider 的 attribute condition 共同生效；`principalSet` 里的 `PROJECT_NUMBER` 必须是项目编号。
   - 新开 Cloud Shell 会话后这些 `export` 变量会丢失，重跑命令时先重新设置；也可以直接把变量替换成实际值。
4. 打印要填进 GitHub Environment 的两个值（见第 3 节）：

   ```bash
   echo "GCP_WORKLOAD_IDENTITY_PROVIDER=projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/github-actions/providers/github"
   echo "GCP_SERVICE_ACCOUNT=${SA_EMAIL}"
   ```
5. 打开 Chrome Web Store 开发者后台 → **Account** 页 → 把服务账号邮箱加为 API 访问者（无论用 WIF 还是 JSON key，后台都按服务账号邮箱授权）。
6. 在开发者后台 **Publisher → Settings** 复制 **Publisher ID**。

> 服务账号本身没有长期凭据；需要撤销时在开发者后台移除服务账号，或在 GCP 删除 provider / IAM 绑定即可。

**备选：服务账号 JSON key**。不方便配置 WIF 时，仍可在服务账号 → 密钥 → 添加密钥 → 创建新密钥 → JSON 下载 key（只在点「创建」时自动下载一次，之后控制台没有下载入口；未保存只能删除重建，或用 `gcloud iam service-accounts keys create` 生成），把全文存进 Environment secret `CHROME_SERVICE_ACCOUNT_JSON`，并**不要**设置 `GCP_WORKLOAD_IDENTITY_PROVIDER` / `GCP_SERVICE_ACCOUNT` 两个变量。此时工作流跳过 WIF 步骤，脚本用 key 自签 JWT 换 token。JSON key 是长期凭据，Google 建议避免下载服务账号密钥，且会自动吊销出现在公开仓库里的 key；泄露时在同一服务账号下删除该 key 并更新 secret（服务账号本身不需重新授权）。

### 2. Firefox Add-ons API 凭据

打开 <https://addons.mozilla.org/developers/addon/api/key/> 生成 API 凭据，得到 **JWT issuer**（即 API key）与 **JWT secret**。密钥泄露时在该页重新生成，旧凭据立即失效。

### 3. GitHub Environment

仓库 **Settings → Environments → New environment**，名称 `store-publish`：

- **Required reviewers**：添加你自己的 GitHub 账号。**不要**勾选 "Prevent self-review"（个人仓库只有你一个审批人，勾了之后没人能批准自己的运行）。
- **Deployment branches and tags**：保持默认 All branches。若收紧，必须同时允许 `master` 与 `v*`——手动 `workflow_dispatch` 运行的 ref 是 `master`，只允许 tag 会把手动触发挡掉。
- **Environment secrets**：
  - `AMO_API_KEY`：AMO API key（JWT issuer）。
  - `AMO_API_SECRET`：AMO API secret。
  - `CHROME_SERVICE_ACCOUNT_JSON`（**仅备选**）：不使用 WIF 时才需要，服务账号 JSON key 文件全文（整份 JSON，保留 `private_key` 中的换行）。
- **Environment variables**：
  - `CHROME_PUBLISHER_ID`：Chrome 开发者后台的 Publisher ID。
  - `GCP_WORKLOAD_IDENTITY_PROVIDER`：provider 完整资源名 `projects/项目编号/locations/global/workloadIdentityPools/github-actions/providers/github`（注意是项目**编号**）。
  - `GCP_SERVICE_ACCOUNT`：服务账号邮箱（`xxx@项目.iam.gserviceaccount.com`）。

> 两个 `GCP_*` 变量都设置时工作流才执行 `google-github-actions/auth` 的 WIF 步骤，并把换到的 access token 传给提交脚本（`CHROME_ACCESS_TOKEN`）；即使环境里还留着旧的 `CHROME_SERVICE_ACCOUNT_JSON` secret 也会优先用 access token。想回退到 JSON key：删除这两个变量并设置 `CHROME_SERVICE_ACCOUNT_JSON` secret 即可，不需要改工作流。

公开常量（Chrome item id `hmaolijboalhgmjojebajfmgehmnlllj`、AMO add-on `agentscript`）是脚本默认值，无需配置；需要时可用同名环境变量 `CHROME_ITEM_ID` / `AMO_ADDON_ID` 覆盖。

## 日常发版

1. 按 `docs/agents/releasing.md` 的检查清单同步版本、跑测试、重建扩展、提交并打 tag：`git push origin master vX.Y.Z`。
2. Release 工作流构建并发布 GitHub Release 后，`publish-stores` job 停在 **Waiting for review**（尚未执行任何步骤，也拿不到 secrets）。
3. 在 Actions 运行页点 **Review deployments** → 选 `store-publish` → **Approve and deploy**（或 Reject，不提交任何内容）。
4. job 自动执行：下载 Release 的扩展 zip/xpi 与 `SHA256SUMS` → 用 OIDC 经 WIF 换取 Chrome 短期 access token → 核对 SHA-256 → 预查两商店 → 上传并提交审核 → 把结果、警告与审核入口写入 job summary。

工作流只确认「已提交审核」；审核时长与结果由两商店异步决定（AMO 附源码包会进入管理员评审），驳回或需要修改时按商店后台提示处理。

## 验证配置（只读）

配置完成后、正式发版前，可在 Actions 页手动运行 **Store Check** 工作流（`.github/workflows/store-check.yml`，仅 `workflow_dispatch`，同样使用 `store-publish` Environment，需批准）：

1. 取当前分支 `package.json` 版本对应的 tag（要求该 tag 的 GitHub Release 已存在，否则步骤失败并提示）。
2. 下载该 Release 的扩展 zip/xpi 与 `SHA256SUMS`。
3. 走与 `publish-stores` 相同的 WIF 认证（未配置 WIF 变量时回退 JSON key），执行 `node scripts/store-submit.mjs --version ... --tag ... --dir dist/release --store both --dry-run`。

它只做本地校验与两商店只读预查（不上传、不提交）：结果表出现两行 `skipped`（该版本已在商店）或 `dry-run`（该版本尚未提交）即说明 WIF 换取 token、Chrome `fetchStatus` 权限与 AMO API key 都正常；任一失败则 job 失败并显示具体原因。`workflow_dispatch` 工作流只在默认分支上可见，需先把包含它的提交合并到默认分支。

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

本地真提交需要把凭据放进环境变量（`CHROME_PUBLISHER_ID`、`CHROME_ACCESS_TOKEN` 或 `CHROME_SERVICE_ACCOUNT_JSON`、`AMO_API_KEY`、`AMO_API_SECRET`）并去掉 `--dry-run`；不推荐绕过 Environment 审批在本地提交。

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
- **Chrome 401/403**：服务账号邮箱未加到开发者后台 Account 页、Chrome Web Store API 未启用、`CHROME_PUBLISHER_ID` 填错，或（JSON key 备选）key 被吊销（重新生成 key 并更新 `CHROME_SERVICE_ACCOUNT_JSON`）。
- **WIF 认证步骤失败（`Authenticate to Google Cloud`）**：
  - `Permission 'iam.serviceAccounts.getAccessToken' denied` / `Unable to acquire impersonated credentials`：服务账号上缺少 `roles/iam.workloadIdentityUser` 绑定，或 `principalSet` 里的项目编号 / 仓库 ID / 池名写错。
  - `invalid_grant` / `The given credential is rejected by the attribute condition`：provider 的 attribute condition 与本次运行不符——检查环境名是否为 `store-publish`、条件里的仓库 ID 是否为 `1500119406`、issuer 是否带结尾斜杠。
  - `Unable to get OIDC token` / `id-token` 相关报错：job 的 `permissions` 缺 `id-token: write`（或仓库/组织策略禁用了 OIDC）。
  - 认证步骤被跳过、提交脚本报缺少凭据：`GCP_WORKLOAD_IDENTITY_PROVIDER` 与 `GCP_SERVICE_ACCOUNT` 没有同时设置，或没配在 `store-publish` Environment 里。
- **Chrome 版本冲突**：目标版本已上传过草稿且未提交（预查只看已提交/已发布），在开发者后台提交该草稿或提升版本号；已提交/已发布的版本会被预查跳过。
- **Chrome 警告**：查看 job summary 的「警告」小节；`blockOnWarnings: false` 不阻塞提交，警告可在后台处理后由审核流程判断。
- **AMO 401/403**：`AMO_API_KEY` / `AMO_API_SECRET` 错误或已失效，在 AMO API key 页重新生成并更新 secrets。
- **AMO 校验未通过**：job 日志会带 `validation.errors` 的 message；修正扩展后提升版本号重试。
- **AMO 源码包**：由 `git archive <tag>` 生成，仓库根必须有 `AMO-SOURCE.md`；`git archive` 失败时先确认 checkout 到了目标 tag。
- **凭据/日志安全**：脚本、日志与 summary 不输出 token、私钥或 `Authorization`；排查时不要打开 GitHub Actions 的 raw logs 去搜索 secrets 值。

## 相关文件

- `.github/workflows/release.yml`：`publish-stores` job。
- `.github/workflows/store-check.yml`：只读验证凭据与商店预查（`workflow_dispatch`）。
- `scripts/store-submit.mjs`：提交脚本；`scripts/store-submit.test.mjs`：mock HTTP 单测。
- `AMO-SOURCE.md`：随源码包提交给 AMO 评审的构建说明。
- `docs/adr/0029-store-submission-automation.md`：决定与取舍记录。
