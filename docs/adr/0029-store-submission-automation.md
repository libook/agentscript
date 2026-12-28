# 扩展商店提交自动化（GitHub Actions → Chrome Web Store / Firefox Add-ons）

此前发版时扩展商店上传是手工步骤（见 `docs/agents/releasing.md` 的检查清单）；`release.yml` 在推送 `v*` 标签时已经构建并发布 `agentscript-extension-chrome-X.Y.Z.zip`、`agentscript-extension-firefox-X.Y.Z.xpi` 与 `SHA256SUMS`。本记录定下把两商店的提交并入 Release 工作流：在 `publish` 之后新增单个 `publish-stores` job，经 GitHub Environment 人工批准后复用 Release 资产，通过 `scripts/store-submit.mjs` 调用 Chrome Web Store API v2 与 AMO API v5 完成上传与提交审核；同时记录凭据、审批粒度、源码包、幂等重跑与排除项。

## 决定

### 触发、审批与凭据

- **并入 `release.yml`，单个 `publish-stores` job**：`needs: [meta, publish]`、`runs-on: ubuntu-22.04`、`environment: store-publish`、`permissions: contents: read` + `id-token: write`（后者用于 GitHub OIDC）、`concurrency` 同组不取消。复用 `meta` 的 `VERSION`/`TAG`；失败后「重跑失败的 job」只重试商店提交，不重建发布资产。
- **Environment 审批门**：`store-publish` 的 Required reviewers 为维护者本人，**不启用** "Prevent self-review"（个人仓库唯一审批人会被锁死）；Deployment branches and tags 保持默认（若收紧，必须同时允许 `master` 与 `v*`，否则手动 `workflow_dispatch`（ref 为 `master`）会被挡）。环境审批按 job（部署）逐次生效，因此两家商店合并为一个 job，一次批准。
- **Chrome 凭据用 Workload Identity Federation，JSON key 作备选**：Environment variables 为 `GCP_WORKLOAD_IDENTITY_PROVIDER`（provider 完整资源名）、`GCP_SERVICE_ACCOUNT`（服务账号邮箱）、`CHROME_PUBLISHER_ID`。工作流在审批后执行 `google-github-actions/auth@v3`（`workload_identity_provider`、`service_account`、`token_format: access_token`、`access_token_scopes: https://www.googleapis.com/auth/chromewebstore`、`create_credentials_file: false`），把换到的短期 token 经 `CHROME_ACCESS_TOKEN` 传给脚本；该步骤仅在两个 `GCP_*` 变量都设置时执行。GCP 侧 provider 的 attribute condition 限定 `assertion.repository_id=='1500119406' && assertion.environment=='store-publish'`，服务账号上 `roles/iam.workloadIdentityUser` 绑定 `principalSet://iam.googleapis.com/projects/<项目编号>/locations/global/workloadIdentityPools/github-actions/attribute.repository_id/1500119406`。未设置 WIF 变量时，可改用 Environment secret `CHROME_SERVICE_ACCOUNT_JSON`（服务账号 JSON key 全文），脚本回退到自签 JWT 换 token；两种路径都无需改工作流。
- **其余凭据只放 Environment**：secrets 为 `AMO_API_KEY`、`AMO_API_SECRET`（以及备选的 `CHROME_SERVICE_ACCOUNT_JSON`）。公开常量 `CHROME_ITEM_ID=hmaolijboalhgmjojebajfmgehmnlllj` 与 `AMO_ADDON_ID=agentscript` 为脚本默认值（可用环境变量覆盖）。脚本、日志与 job summary 不输出 token、私钥或 `Authorization`。

### 提交的包：复用 Release 资产

- `publish-stores` 用 `gh release download "$TAG"` 取 `agentscript-extension-chrome-X.Y.Z.zip`、`agentscript-extension-firefox-X.Y.Z.xpi` 与 `SHA256SUMS`，上传前按 `SHA256SUMS` 核对 SHA-256；不在提交 job 里重新构建（构建一次、多处分发；AMO 评审按源码重建比对时只有一条构建路径）。

### Chrome Web Store：API v2 + 服务账号

- 旧版 v1 API 已于 2026-10-15 停止支持，只用 **v2**。认证优先用 GitHub OIDC + Workload Identity Federation 换取短期 access token（scope `https://www.googleapis.com/auth/chromewebstore`，1 小时有效，脚本通过 `CHROME_ACCESS_TOKEN` 直接使用）；备选为服务账号 JSON key（脚本用 Node 内置 `crypto` 签 RS256 JWT 向 `https://oauth2.googleapis.com/token` 换取 token，`CHROME_SERVICE_ACCOUNT_JSON`），不新增依赖。服务账号在开发者后台 **Account** 页按邮箱授权，不过期，撤销即在后台移除。
- 先 `fetchStatus` 预查 `publishedItemRevisionStatus` / `submittedItemRevisionStatus` 的 `distributionChannels[].crxVersion`：等于目标版本则跳过（`skipped`）。否则 `POST /upload/v2/publishers/{publisherId}/items/{itemId}:upload`（`uploadState` 为 `IN_PROGRESS`/`UPLOAD_IN_PROGRESS` 时轮询 `fetchStatus.lastAsyncUploadState`，`SUCCEEDED` 继续、`FAILED` 失败、5 分钟超时）→ `POST ...:publish`，请求体 `{"publishType":"DEFAULT_PUBLISH","skipReview":false,"blockOnWarnings":false}`；响应中的 `warningInfo.warnings` 写入 job summary，不阻塞提交。

### Firefox Add-ons（AMO）：API v5 + 自动源码包

- 用 API key/secret 签 HS256 JWT（`Authorization: JWT <token>`，`exp` 60 秒内，**每次请求重新签发**以覆盖 10 分钟校验轮询）。先查 `GET /addons/addon/agentscript/versions/`（跟随分页），已有目标版本则跳过；否则 `POST /addons/upload/`（multipart `upload` + `channel=listed`）→ 每 5 秒轮询 `GET /addons/upload/{uuid}/` 直到 `processed: true`（10 分钟超时；`valid: false` 输出校验 errors/warnings 后失败）→ `POST /addons/addon/agentscript/versions/`（multipart `upload` + `source`）。
- **源码包**：`packages/extension` 经 esbuild `minify: true` 打包，AMO 政策要求每个版本附源码与可复现构建说明。源码包用 `git archive --format=zip --prefix=agentscript-X.Y.Z/ <tag>` 取 tag 的全仓库快照（约 3 MB，`node_modules/`、`target/`、`dist/` 不入库），仓库根提交的 `AMO-SOURCE.md` 随归档自动包含，写明构建环境、重建步骤（`npm ci` → `npm run build -w @agentscript/extension` → `node scripts/extension-assets.mjs --dir dist/amo --version <version>`）与哪些目录不属于扩展。

### 失败、重跑与范围

- 两家都尝试、各自捕获错误，结果汇总到 `$GITHUB_STEP_SUMMARY`（结果表、警告、审核/管理入口链接）；任一失败则 job 失败（退出码 1）。预查让部分失败后的重跑安全：已提交/已发布的那家跳过，另一家继续。
- `--dry-run` 只做本地校验（版本、`package.json`、资产与 `SHA256SUMS`）与只读预查（有凭据时），不做任何写操作；凭据缺失时 dry-run 只报告跳过预查。
- 非目标：不改商店文案/截图/类目（两家 API 都不支持）、不做 Edge Add-ons、不自动轮询审核结果或回写 Release、不提供跳过 Environment 审批的本地真提交。

## 考虑过的方案

- **独立 workflow（`workflow_run` 或 `release: published`）**：否决。用 `GITHUB_TOKEN` 创建的 Release 不触发 `release` 事件；`workflow_dispatch` 触发 Release 时 `workflow_run.head_branch` 是 `master` 而非 tag，独立 workflow 还要反查 tag。并入 `release.yml` 可直接复用 `meta` 输出并只重跑失败 job。
- **`chrome-store`、`firefox-store` 两个 job 各带 Environment**：否决。GitHub 的环境审批按 job（部署）逐次触发，两个 job 要批两次；单 job + 脚本两家都尝试 + 预查幂等，保留失败隔离且只需一次批准。
- **Chrome 用 OAuth refresh token**：否决。OAuth 同意屏幕应用处于 Testing 状态时 refresh token 7 天过期，需要定期重新授权；服务账号是官方推荐且不过期。
- **Chrome 只使用服务账号 JSON key**：最初落地为 JSON key，随后 Google Cloud 控制台提示服务账号密钥有泄露风险、建议改用 Workload Identity Federation（且创建 key 后控制台不再提供下载入口）。改为 WIF 为主：无长期私钥、无轮换，信任条件可限定到本仓库的 `store-publish` 环境；JSON key 保留为脚本与工作流的备选路径（不设置 WIF 变量即回退），不把配置锁死在一种认证上。
- **提交 job 里重新构建**：否决。两条构建路径可能产生不一致的包，也让 AMO 评审的源码重建比对多一种解释。
- **AMO 只提交最小构建子集源码**：考虑过；最终选全仓库快照 + `AMO-SOURCE.md`——仓库只有约 3 MB 且已公开，评审可直接与 GitHub tag 交叉核对，少一套需要维护的路径白名单。
- **`blockOnWarnings: true` 或 `STAGED_PUBLISH`**：否决。前者在草稿已上传时可能卡住同版本重传；后者每版多一次人工点击且 AMO 无对应机制。提交前已有 Environment 审批，审核通过即发布。
- **只上传草稿、提交动作留给人工在后台点**：否决。人工确认放在 Environment，批准后自动提交，避免半自动的两段手工操作。

## 代价

- 需要一次性配置 GCP 服务账号与 Workload Identity Pool/Provider/IAM 绑定、商店后台授权、AMO API key 与 GitHub Environment（步骤见 `docs/agents/store-publishing.md`）；配置前 `publish-stores` 会在批准后失败。
- 每次发版要在 Actions 运行页点一次 **Review deployments**（等待审批默认 30 天超时）。
- 工作流只确认「已提交审核」；审核时长与结果由两商店异步决定（AMO 附源码包会进入管理员评审），失败/驳回需人工在商店后台处理。
- Chrome 认证的 WIF 配置比单个 JSON secret 多几条一次性 gcloud 命令与两个 Environment variables，换来的是不存长期私钥、无密钥轮换；只有回退到 JSON key 备选时才需要保管与轮换私钥（泄露时删除 key 并更新 secret，必要时在开发者后台移除服务账号）。
- 源码包为全仓库快照，包含 `.scratch/`、宿主代码等非扩展内容，评审需按 `AMO-SOURCE.md` 忽略；`git archive` 的 zip 非确定性，但不影响与上传 XPI 的比对（比对对象是重建后的 XPI）。
- 商店 API 仍可能变化（CWS v2 于 2025 年发布、v1 已停服）；脚本通过本地 mock HTTP 单测覆盖协议细节，变化时需更新脚本与测试。

## 进展

- 2026-12-28：记录并落地。新增 `scripts/store-submit.mjs`（Chrome v2 服务账号、AMO v5 + 源码包、预查跳过、dry-run、summary）、`scripts/store-submit.test.mjs`（11 项 mock HTTP 测试）、`AMO-SOURCE.md`、`docs/agents/store-publishing.md`；`release.yml` 新增 `publish-stores` job（`environment: store-publish`）；`package.json` 根 `test` 纳入新测试；`docs/agents/releasing.md`、`docs/agents/testing.md` 与 `CHANGELOG.md` 同步。
- 2026-12-28（后续）：Chrome 认证改为 Workload Identity Federation 为主、JSON key 备选。`release.yml` 的 `publish-stores` 增加 `id-token: write` 与 `google-github-actions/auth@v3` 步骤（仅设置 `GCP_WORKLOAD_IDENTITY_PROVIDER`/`GCP_SERVICE_ACCOUNT` 时执行，`token_format: access_token`、`access_token_scopes: https://www.googleapis.com/auth/chromewebstore`、`create_credentials_file: false`）；`store-submit.mjs` 新增 `CHROME_ACCESS_TOKEN` 入口并优先使用、保留 `CHROME_SERVICE_ACCOUNT_JSON` 回退；测试增至 13 项（新增 WIF token 直用与优先级、缺凭据报错、`runStoreSubmit` WIF 路径且不输出 token）；`docs/agents/store-publishing.md` 增加 WIF 配置步骤、变量与排障，`docs/agents/releasing.md` 与 `CHANGELOG.md` 同步；另新增 `.github/workflows/store-check.yml` 只读校验工作流（下载当前版本 Release 资产后 `--dry-run` 预查两商店，用于发版前验证凭据配置）。
