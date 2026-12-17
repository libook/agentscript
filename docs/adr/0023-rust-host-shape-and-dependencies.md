# Rust 宿主的工程形态与依赖选型

决定用 Rust 重写宿主（ADR-0022）后，先固定实现骨架：单 crate 单二进制、单线程异步运行时、同端口 HTTP 内部 IPC、沿用现有状态目录格式、仅移植宿主实际用到的 core 子集，并以并行对拍作为迁移护栏。

## 决定

- **工程结构**：仓库根新增 Cargo workspace，成员 `crates/host`；包名 `agentscript-host`（可用 `cargo install` 安装），产出可执行文件 `agentscript`。单 crate 内按模块划分 `cli`、`daemon`、`ipc`、`protocol`、`script`（从 `@agentscript/core` 移植的解析/匹配/搜索）。迁移期现有 JS 宿主留在 `packages/host` 并行存在，切换完成后删除。
- **单二进制**：CLI 拉起宿主时重新执行自身并带隐藏内部参数（如 `agentscript __daemon`），不增加第二个可执行文件；配对页 HTML 用 `include_str!` 编译进二进制，不依赖安装目录的旁路文件。Windows 用 `DETACHED_PROCESS` / `CREATE_NO_WINDOW` 拉起避免控制台窗口闪现，Unix 用 `setsid` 脱离会话。
- **运行时与依赖**：`tokio` 单线程 runtime（`current_thread`）+ `axum`（HTTP + WebSocket，底层 hyper/tokio-tungstenite）+ `serde`/`serde_json` + 时间库；不引 TLS。一个服务同时承载 `/executor` WebSocket、`/pair`、`/pair-status` 与 `/ipc/*`。不用多线程 runtime，避免默认 worker 线程抬高常驻内存。
- **内部 IPC**：CLI↔守护进程继续用同端口 `127.0.0.1:19420` 上的 HTTP `/ipc/*` 与 `x-agentscript-ipc` 令牌（`stateDir/ipc-token`），不换成 Unix socket / Windows 命名管道。
- **状态目录兼容**：直接读写现有格式（`credentials.json`、`ipc-token`、`daemon.pid`、`daemon.log`）与 `AGENTSCRIPT_PORT` / `AGENTSCRIPT_STATE_DIR` 环境变量，升级后既有配对无需重新配对。不要求字节级一致（JSON 键序/缩进可不同），但新旧版本须能互相读懂。
- **core 子集**：只移植宿主实际调用到的部分——`parseScript`（元数据块、`PARSE_*` 错误码/行号/中文文案、`@match`/`@exclude`/`@methods`/`@entry` 校验与探针、schema 块 JSON 解析、`assertSchemaShape`、`renderEntry`、`DEFAULT_METHODS`）以及 `capabilityId`、`capabilityMatchesQuery`；不移植扩展专用的 `validateParams`、`checkInvocation`、`urlMatchesPattern`、`matchScope`、`matchRegexSource`。
- **测试与对拍**：把 host 现有 43 个行为用例移植为 Rust 集成测试（随机端口 + 临时 `stateDir`）；并行期增加双宿主黑盒对拍脚本，按相同场景分别驱动 JS/Rust 宿主并比较 stdout JSON、退出码、错误码/文案与状态文件语义；再用未改动的真实 Chrome/Firefox 扩展完成配对、调用、任务/取消、宿主重启宽限的端到端验证。全部通过后删除 JS 宿主与对拍脚本。测试入口分离：宿主 `cargo test --workspace`，扩展与 core 仍 `npm test`；删除 JS 宿主后补一条版本同步护栏，校验 `Cargo.toml`、扩展 `package.json`、两份 manifest（与根 `package.json`）版本一致且为三段式。

## 考虑过的方案

- **拆成 `crates/core` + `crates/host` 两个 crate**：否决。没有第二个 Rust 消费者，拆 crate 只会增加跨 crate 类型与版本摩擦；先用模块隔离，需要时再拆。
- **保留 npm 包装 / 多二进制（CLI 与 daemon 分开）**：否决。正式版不走 npm，单二进制重新执行自身即可区分角色，分发与版本管理最简单。
- **tokio 多线程 runtime、或去掉 axum 直接用 hyper + tokio-tungstenite**：否决。前者抬高内存，后者样板代码多；当前并发度极低，单线程 + axum 足够，实测超标时再往下降级。
- **OS 本地 IPC（Unix socket / Windows 命名管道）**：否决。同在回环且同样依赖令牌，换管道需要新增跨平台权限与测试成本，收益有限。

## 代价

- 宿主解析规则与扩展 JS core 不再共享源码，只能靠对拍样例与同步护栏保持一致。
- 单线程 runtime 下任何阻塞调用都会卡住整个宿主，所有 I/O 与日志写入必须保持非阻塞或快速完成。
- 需要新增 Rust 工具链与测试入口（`cargo test`），并在切换时同步调整根目录测试脚本、版本同步护栏与文档。
