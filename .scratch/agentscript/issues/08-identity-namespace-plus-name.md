# 08 - 身份改为「命名空间 + 名称」

Status: resolved

与 Userscript 规范对齐：`@namespace` + `@name` 的组合是唯一标识，同名同命名空间即覆盖，否则新增（ADR-0007）。这是后续分组、编辑、配置包的共同地基，必须第一个做。

- 存储键从 `name` 改为 `id = namespace + '/' + name`；`namespace` 缺省时 `id` 为 `/name`（前缀留空）。记录里同时保留 `namespace`、`name` 两个字段，便于展示与搜索。
- 读取时迁移：老记录只有 `name` 键、且 `namespace` 可能未入库，用其 `source` 重新解析补齐并改键。迁移幂等，不需要用户操作，也不需要重新批准（只是补齐字段）。
- `parseScript` 已产出 `namespace`，确认它进入 `prepare()` 与 `install()` 的落库字段；`capabilitySummaries()` 带上 `namespace`、`name`、`id`。
- 协议与 CLI：能力清单每条含 `id`/`namespace`/`name`；`run <id|name>` 优先精确匹配 `id`，只给短名时全库唯一才可用，重名报 `AMBIGUOUS_CAPABILITY` 并列出全部候选 `id`；跨浏览器同名同样报歧义并提示 `--browser`。
- 执行器内部的替代键（capability 查找、并发槽位、孤儿 tab 账本）都改用 `id`，避免两个 namespace 的同名脚本互相顶掉。
- 测试：同名不同 namespace 共存；短名歧义与消歧后的调用；`/name` 形式；旧记录迁移（构造只有 name 键的 storage 数据）。

依赖：01、04。

## Answer

已实现。core 新增 `capabilityId(ns, name)`（无 ns 时得到 `/name`）与 `capabilityMatchesQuery(cap, query)`（全名精确；短名仅在不含 `/` 时降级匹配），`parseScript` 输出带 `id`。

执行器：`ScriptStore` 以 `id` 为键，`install` 返回 `{id, name, replacing}`，新增 `get(id)` / `setEnabled(id, enabled)`，`capabilitySummaries()` 带 `id/namespace/name`。引擎按 `msg.capability` 查脚本（短名兜底只为兼容同批发布的旧宿主）。

宿主：`resolveExecutor` 先按标识收集命中项——`ids.length > 1` 判为短名歧义并列出全部 `命名空间/名称`；`executors.length > 1` 才是跨浏览器的 `--browser` 歧义。派发消息字段从 `name` 改为 `capability`，并发槽位/待办表都按调用 id 索引。

**不做迁移**（用户 2026-12-01 决定：1.0.0 之前不留开发期迁移代码）：读到没有 `id` 的老记录即整块清空 `scripts`，写 `legacyResetAt` 供选项页提示一次「旧版本脚本数据已清空，请重新安装」。副作用明确：升级后已装脚本会消失，需要重装。

测试 82 全绿。新增：core 标识与寻址 2 条、store 5 条（含旧数据清空与覆盖保留启用状态）、宿主短名歧义 1 条。
