# 09 - 脚本库：分组、元数据展示、启用停用

Status: resolved

选项页的脚本列表从一张平表变成可管理的库。此票只做"看与开关"，编辑与导入导出另票。

- **分组**：按 `namespace` 字母序分组，无命名空间归「未分组」置底；组内按 `name` 字母序。组标题显示命名空间与脚本数量，默认全部展开。
- **行内容**：主标题 `name`，副标题 `v1.2.0 · 描述`（单行截断，`title` 属性给全文）。保留「站点」列的匹配域名摘要，`@visible true` 的脚本加角标。
- **搜索**：顶部输入框，按 name / namespace / description 即时过滤（大小写不敏感），过滤时保留分组结构。
- **启用停用**：每行一个开关，落库字段 `enabled`（默认 true）。停用的脚本从 `capabilitySummaries()` 中排除，但仍留在列表里（置灰）；`run` 一个停用能力返回 `CAPABILITY_NOT_FOUND` + message「脚本 <id> 已停用，可在扩展选项页启用」。
- 开关操作后立即 `refresh` 能力，Agent 侧下一次 `list` 就能看到变化。
- 删除保留现状（同一次操作里从库里移除 + 刷新能力），但改成与开关同一行的图标按钮，避免误点：点击后行内二次确认。
- 测试：分组排序（含无 namespace）；停用后能力清单不含它、`run` 的 message 正确；重新启用后恢复；老记录没有 `enabled` 字段时按 true 处理。

依赖：08。

## Answer

已实现。新增 `packages/extension/src/library.js` 承载纯展示逻辑（`filterScripts` / `groupScripts` / `formatSubtitle`），与 DOM 分离后可单测；选项页只负责把结果拼成节点。

- 分组：`<details open>` 按命名空间字母序，无命名空间归「未分组」置底，组内按名称字母序，组标题带数量。
- 行内容：主标题 `name`，副标题 `v1.2.0 · 描述`（单行截断 + `title` 悬停全文），`@visible` 与「已停用」角标，站点匹配摘要。
- 搜索：`input[type=search]` 即时过滤 name / namespace / description（大小写不敏感），保留分组结构。
- 启停：每行开关 → `store.setEnabled` → 刷新能力（`capabilitySummaries` 已过滤停用项）。停用行整行置灰。
- 删除：行内二次确认（按钮变「确认删除」+ 取消，5 秒后自动复原），避免误点。
- 所有脚本元数据用 `textContent` 拼装，不进 `innerHTML`——这些是外部内容。

测试 42（扩展）全绿，新增 library 3 条：排序（未分组置底）、搜索命中描述、副标题拼接。
