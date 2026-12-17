# 宿主端 CLI 与守护进程改用 Rust 重写

正式版分发要求浏览器扩展走扩展商店、宿主端走安装包，不能让用户自己安装 Node.js 等运行时；同时常驻守护进程在 Node 22 下空闲 Working Set 约 42MB（私有约 29MB），几乎全是 V8 基线开销。决定用 Rust 重写 `@agentscript/host` 的 CLI 与守护进程（含宿主实际用到的 `@agentscript/core` 子集），运行时零 Node；浏览器扩展继续使用现有 JS 实现与 JS core。

## 决定

- **重构范围**：CLI、守护进程，以及宿主用到的 core 子集（`parseScript`/校验、能力标识与搜索）全部 Rust 化。扩展端不在此次重构范围内。
- **冻结外部契约**：WebSocket 消息与字段语义、`127.0.0.1:19420` 与 Origin 校验、配对页与 `/pair-status` 行为、状态目录文件布局（`credentials.json`/`ipc-token`/`daemon.pid`/`daemon.log`）、CLI 子命令与参数、stdout 单 JSON 形状、退出码、错误码与主要文案语义全部保持不变。仅 CLI↔守护进程的内部 IPC 可重新设计。重构完成后再考虑新的特性变化。
- **版本**：宿主与扩展下次发布统一升到 **0.7.0**。
- **分发**：不保留 npm 安装/链接体验。Rust 版以可直接运行的二进制分发，或以可用 `cargo install` 安装的 crate 分发；用户不需要 Node.js。
- **迁移方式**：并行实现 + 黑盒对拍。新 Rust crate 与现有 JS 宿主并存，利用现有 `AGENTSCRIPT_PORT`/`AGENTSCRIPT_STATE_DIR` 隔离；并行期 Rust crate 版本先保持 **0.6.1** 以直接兼容未改动的 0.6.1 扩展，切换提交再把宿主与扩展统一升到 0.7.0；移植 host 测试并用真实 Chrome/Firefox 扩展对拍，全部通过后再删除 JS 宿主并切换文档与命令。对拍按语义比较（解析后的 JSON 结构、退出码、错误码与文案语义、状态文件内容），不要求序列化字节逐字节一致。
- **平台验收**：本次以本机 Windows x64 实机验收为准；Rust 代码用 `cfg(windows)`/`cfg(unix)` 隔离平台差异、保持跨平台可构建，但 Linux/macOS 的实机测试与 CI 留到正式发布前（仓库当前无远程与 CI）。
- **资源验收指标**（本机 Windows 实测）：空闲守护进程 Working Set ≤ 15MB 且 Private ≤ 10MB；CLI 冷启动 ≤ 50ms；无在途调用时内存不随时间增长；CLI 运行不产生任何 Node 进程。

## 考虑过的方案

- **只重写守护进程，CLI/`validate` 保留 Node + JS core**：否决。仍依赖 Node 运行时，双栈维护，内存与启动收益都打折，也与“用户不装 Node”的正式版分发目标冲突。
- **保留 npm 包装分发各平台预编译二进制**：否决。正式版宿主走安装包，不再从 npm 安装；保留 npm 启动器只会增加发布矩阵和一层 Node 进程。
- **直接原地把 JS 宿主改成 Rust**：否决。宿主最难的是时序、退出码、消息文案与断线宽限等隐式行为，缺少并行对拍时回退成本高。

## 代价

- 宿主与扩展不再共享 `@agentscript/core` 源码：解析规则、错误码与文案一致性靠对拍测试与同步护栏维持。
- 仓库新增 Rust 工具链与跨平台构建要求；安装与开发文档改为 cargo/二进制方式。
- 0.7.0 发布前必须把宿主测试体系与真实浏览器端到端验证补齐到 Rust 版本。
