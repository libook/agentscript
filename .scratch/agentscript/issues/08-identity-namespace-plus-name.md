# 08 - 身份改为「命名空间 + 名称」

Status: ready

与 Userscript 规范对齐：`@namespace` + `@name` 的组合是唯一标识，同名同命名空间即覆盖，否则新增（ADR-0007）。这是后续分组、编辑、配置包的共同地基，必须第一个做。

- 存储键从 `name` 改为 `id = namespace + '/' + name`；`namespace` 缺省时 `id` 为 `/name`（前缀留空）。记录里同时保留 `namespace`、`name` 两个字段，便于展示与搜索。
- 读取时迁移：老记录只有 `name` 键、且 `namespace` 可能未入库，用其 `source` 重新解析补齐并改键。迁移幂等，不需要用户操作，也不需要重新批准（只是补齐字段）。
- `parseScript` 已产出 `namespace`，确认它进入 `prepare()` 与 `install()` 的落库字段；`capabilitySummaries()` 带上 `namespace`、`name`、`id`。
- 协议与 CLI：能力清单每条含 `id`/`namespace`/`name`；`run <id|name>` 优先精确匹配 `id`，只给短名时全库唯一才可用，重名报 `AMBIGUOUS_CAPABILITY` 并列出全部候选 `id`；跨浏览器同名同样报歧义并提示 `--browser`。
- 执行器内部的替代键（capability 查找、并发槽位、孤儿 tab 账本）都改用 `id`，避免两个 namespace 的同名脚本互相顶掉。
- 测试：同名不同 namespace 共存；短名歧义与消歧后的调用；`/name` 形式；旧记录迁移（构造只有 name 键的 storage 数据）。

依赖：01、04。
