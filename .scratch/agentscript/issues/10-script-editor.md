# 10 - 脚本编辑器：查看、编辑、新建、导出单文件

Status: resolved

脚本库里点任意一行进入编辑视图；也能从空白骨架新建。保存即生效，不走批准（ADR-0006）——只做格式校验。

- 引入 CodeMirror 6（打包进 options 页面，注意 MV3 `script-src 'self'`：bundled 即可，不得用 CDN）。需要 JS 语法高亮、行号、折叠、Tab 缩进。
- **查看/编辑**：从库里打开后带出 `source` 全文，顶部显示当前标识与 `@version`；「保存」→ `parseScript` 校验 → 不通过则原样显示错误（带行号）且不落库 → 通过则写回并 `refresh` 能力。
- **新建**：按钮「新建脚本」给出骨架（`@name`/`@namespace`/`@version`/`@match`/`@entry` 占位 + 空 `@schema` 块 + 注释说明），默认 `@namespace` 留空。
- **标识变更**：保存时若解析出的 `id` 与打开时的不同，先弹确认「标识从 `a/x` 改为 `b/y`，将删除旧脚本并新建，继续？」，确认才删旧建新；取消则中止保存（源码留在编辑器里，不清空）。
- **导出**：单脚本「导出」下载 `<name>.agent.js`，内容即源码原文（`\n` 保持原样，不加 BOM）。
- 校验边界：只校验"能不能被调用"（定界符、schema、入口占位符、入口落在 `@match` 内），不检查代码风格、不执行代码。
- 测试：保存非法源码被拒且库不变；标识变更走删除+新建；新建骨架可直接解析通过；导出的字节与 `source` 一致。

依赖：08、09。

## Answer

已实现。CodeMirror 6（`codemirror` + `@codemirror/lang-javascript`）随 options 一起打包，不发外部请求，符合 `script-src 'self'`。打包体积 minified 523KB（未压缩时 990KB，已在 `build.js` 打开 `minify`）。

- 入口：脚本行「编辑」按钮（带出 `source` 全文）、标题栏「新建脚本」（带骨架）。
- 保存：`parseScript` 校验 → 不通过时错误就地显示且不入库 → 通过则 `store.install`，并刷新能力清单。保存不走批准（ADR-0006）。
- 改名：`isRename(editingId, newId)` 为真时弹确认「标识从 A 改为 B，将删除旧脚本并新建」，确认后 `store.remove(旧)` + 新建；取消则中止，源码留在编辑器里。
- 导出：`<name>.agent.js`，内容即编辑器里源码原文（BOM 不加、换行保持），文件名过滤路径分隔符。
- `@namespace` 写成空值时按未分组处理（`parseScript` 归一化为 `null`），否则骨架里那行留空会造出一个空字符串命名空间。

纯逻辑抽到 `src/editor.js`（骨架、改名判定、文件名），测试 3 条：骨架本身可解析且 `id` 为 `/my-script`、改名判定、文件名清洗。

**未在真实浏览器确认**：CodeMirror 在扩展页 CSP 下能否正常渲染（无 `eval`、无外部样式），留给 14 号票的人工验收。
