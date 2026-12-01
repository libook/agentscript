# 13 - 配置包：导出与导入（含批量审批）

Status: resolved

迁移与分享的载体。**不含宿主端任何信息**，也**不含批准信息**——包里本来就没有这项数据（ADR-0006）。

- 导出：全部脚本的 `{ source, enabled, installedAt }` + `formatVersion: 1` + `exportedAt`，文件名 `agentscript-config-<YYYYMMDD-HHmm>.json`。不导出配对凭据、端口、状态目录。并发上限作为扩展侧设置一并导出（可选开关，默认带上）。
- 导入：读包 → 逐条 `parseScript` → 列出全部脚本，每行可展开看元数据（与 11 复用同一套对比视图，本机存在同标识时给 diff）。**默认全不勾选**；底部按钮文案始终是「批准选中（N）」，N=0 时禁用；另给「全选」与「全不选」。
- 批准后入库：同 `命名空间/名称` 覆盖源码**并采用包内的 `enabled`**；本机有而包里没有的脚本保留不动（不删除）。
- 单条批准与批量批准走同一条路径，区别只是循环次数——不存在"批量批准跳过校验"的捷径。
- 包格式校验：`formatVersion` 不认识则拒绝并说明；单条解析失败不影响其他条，失败项在列表里标红并默认不勾选，可跳过。
- 测试：往返一致性（导出再导入，源码逐字节相同）；覆盖时状态来自包内；本机独有的脚本不被删；`formatVersion` 不匹配被拒；部分损坏的包只拒坏项。

依赖：08、09、11。

## Answer

已实现。新增 `src/config-pack.js`：`buildPack`（只输出 `formatVersion / exportedAt / settings.concurrency / scripts[{source, enabled, installedAt}]`）、`parsePack`（逐条解析，坏条目只标记自己）、`packFileName`（`agentscript-config-YYYYMMDD-HHmm.json`）。

- 导出：按钮即下载 JSON，包里逐字节保留源码。测试断言包内不含 `credential / stateDir / pairToken / approved`，且脚本项只有三个字段。
- 导入：选文件后列出全部脚本，逐行显示「覆盖 / 新增」「导入后停用」，覆盖项复用 `buildDiffArea` 给元数据对比与行级 diff。**默认全不勾选**，底部按钮文案始终是「批准选中（N）」，N=0 时禁用；另有全选/全不选。
- 批准：与单条安装走同一条 `store.install`，只是循环——不存在"批量跳过校验"的捷径。启用状态按包内值覆盖（`install(prepared, { enabled })`，其他入口仍保留原状态）。
- 包内 `settings.concurrency` 合法时一并应用；`formatVersion` 不认识则整包拒绝并说明。
- 本机有而包里没有的脚本不删（导入只是覆盖同标识）。

测试 6 条：往返一致、不含宿主信息、版本不匹配被拒、非法 JSON、坏条目隔离、文件名格式。
