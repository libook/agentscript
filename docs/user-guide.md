# AgentScript 用户指南

让 Agent 以受控方式在浏览器页面上执行你预先批准的脚本。核心安全模型：**代码只经你人工批准进入系统；Agent 的调用通道里只有"能力名 + JSON 参数"，永远没有代码。**

架构决策见 `docs/adr/`，术语见 `GLOSSARY.md`。

## 安装

### 1. 桌面端（宿主 + CLI）

```bash
npm install
npm link -w @agentscript/host   # 使 agentscript 命令全局可用
```

任何 `agentscript` 命令都会自动拉起本地守护进程（仅监听 127.0.0.1:19420）。状态目录 `~/.agentscript/`（凭据、日志）。

### 2. 浏览器扩展（执行器）

```bash
npm run build -w @agentscript/extension
```

- **Chrome / Edge 135+**：`chrome://extensions` → 开发者模式 → 「加载已解压的扩展程序」→ 选 `packages/extension/dist/chrome`。
  - **Chrome/Edge 138+ 必做**：扩展详情页开启 **「允许用户脚本」（Allow User Scripts）**；138 之前版本开启开发者模式即可。
- **Firefox 136+**：`about:debugging` → 「临时载入附加组件」→ 选 `packages/extension/dist/firefox/manifest.json`；在扩展权限中允许「用户脚本」。

**打开选项页**（安装脚本、看连接状态、改并发都在这里）——三种方式任选：

- **点工具栏的 AgentScript 图标**（蓝底三条线）。图标被收进「扩展」面板时，右键选「固定到工具栏」；
- **首次安装会自动弹开一次**选项页；
- Chrome/Edge：`chrome://extensions` → AgentScript 详情 → 「扩展程序选项」；Firefox：`about:addons` → AgentScript Executor → 「首选项」。

### 3. 配对（一次）

```bash
agentscript pair
```

输出一个链接（形如 `http://127.0.0.1:19420/pair#token=...`，5 分钟有效）。在**已装扩展的浏览器**中打开它，点击「确认连接」。扩展自动完成配对，页面显示「配对成功」。

Agent 也可以直接把这条链接发给你引导操作。每个浏览器独立配对；`agentscript status` 查看，`agentscript unpair <name>` 撤销。

## 编写脚本

一个能力 = 一个 `.agent.js` 文件，三部分：

```js
// ==AgentScript==
// @name        get-item            ← 能力名（执行器内唯一）
// @namespace   my-scripts          ← 可选，消歧
// @description 读取单个条目的标题
// @version     1.0.0               ← 仅展示，不构成自动更新
// @match       https://example.com/items/*   ← 注入范围 + 入口校验边界
// @entry       https://example.com/items/{{id}}  ← 入口 URL 模板
// @timeout     30                  ← 秒，默认 30
// @visible     true                ← 可选：前台开页（默认后台）
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": { "id": { "type": "string", "description": "条目 id" } },
    "required": ["id"],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": { "title": { "type": "string" } },
    "required": ["title"]
  }
}
*/
async (params) => {
  return { title: document.title };
};
```

规则：

- **元数据块**由 `// ==AgentScript==` 与 `// ==/AgentScript==` 界定，内部是逐行 `@标签`；标签语义**参考 Userscript 规范**（`@name` `@namespace` `@description` `@version` `@match`，Tampermonkey 用户会眼熟），其中 `@entry`、`@timeout`、`@visible` 是本格式特有。定界符大小写不敏感；从现成 Userscript 迁移只需替换这一对定界符。
- **Schema 块**是一个 `/* @schema ... */` 块注释，内含标准 JSON Schema（draft 2020-12）。`params` 必填、`returns` 选填。全文只允许一个，须在元数据块之后。`@entry` 的每个 `{{占位符}}` 必须在 `params` 中声明。
- **脚本体**是 `async (params) => result`。返回值必须 JSON 可序列化，上限 1 MiB。
- 运行环境：隔离 world，完整 DOM 读写 + 同源 fetch。**没有 GM_* API**，不能跨域请求，不能读页面 JS 变量（只能 DOM）。
- 每次调用：渲染入口 → 开新标签页 → 执行 → **关闭标签页**。页面间无共享状态；等待 SPA 渲染请自行轮询（计入 `@timeout`）。
- 登录态用浏览器现有 Cookie。Cookie 失效被跳到登录页时，调用返回 `URL_MISMATCH`（不会在错误页面上执行）。
- 多步流程由 Agent 串联：如 `list-items` 返回 id 数组 → Agent 逐个调 `get-item`。

示例见 `examples/`。

## 安装脚本（人工批准）

扩展选项页 → 选择/粘贴 `.agent.js` → 「解析并预览批准卡片」→ 阅读匹配站点、入口、契约与**完整代码** → 「批准安装」。

**任何内容变更都视为新安装，必须重新批准。** 没有 URL 订阅、没有自动更新——这是安全模型的一部分：你批准的代码就是执行的代码。

## Agent 调用

```bash
agentscript list                                    # 发现能力（实时查询，无缓存）
agentscript run get-item --params '{"id":"a1"}'     # 调用
agentscript run get-item --params '{"id":"a1"}' --browser firefox   # 多浏览器同名时消歧
agentscript status                                  # 连接与队列状态
```

输出 stdout 单 JSON：

```json
{"ok":true,"result":{"title":"..."}}
{"ok":false,"error":{"code":"INVALID_PARAMS","message":"..."}}
```

退出码：`0` 成功 / `1` 能力错误 / `2` 系统错误。

### 错误码

| 码 | 含义 | Agent 应对 |
|---|---|---|
| `INVALID_PARAMS` | 参数不合 Schema | 修参数重试 |
| `CAPABILITY_NOT_FOUND` | 无已连接执行器提供该能力 | 检查 list / 让用户装脚本 |
| `AMBIGUOUS_CAPABILITY` | 多执行器同名 | 加 `--browser` |
| `URL_MISMATCH` | 入口渲染越界或页面被重定向（如跳登录） | 看 message 里的实际 URL；登录问题需用户处理 |
| `TIMEOUT` | 超过 `@timeout` | 可重试；页面可能没加载完 |
| `SCRIPT_ERROR` | 脚本抛错 / 导航中断 / 返回值不可序列化 | 修脚本 |
| `RESULT_TOO_LARGE` | 结果超 1 MiB | 让脚本返回更精简的数据 |
| `EXECUTOR_OFFLINE` | 执行器离线 | **注意**：排队中掉线=未执行，可重试；**执行中掉线（10s 宽限后）=结果未知，副作用可能已发生，写操作勿盲目重试** |
| `SYSTEM` | 宿主/端口等系统问题 | 查看 `~/.agentscript/daemon.log` |

### 并发

每执行器默认并发 4（选项页可改），超限自动排队。Agent 并行 = 同时起多个 `agentscript run` 进程。

## 断线与重连

- 执行器自动指数退避重连（1s→30s），两端重启不丢配对。
- 宿主进程由 CLI 拉起：宿主没运行时执行器会一直等待，任何 `agentscript` 命令都会把它拉起来。
- 凭据被 `unpair` 后执行器停止重试并提示重新配对——这是唯一需要人再介入的断线场景。

## 排障

**Firefox 报 `CSP: Upgrading insecure request 'ws://127.0.0.1:19420/executor' to use 'wss'`，随后连接失败。**
这是 Firefox MV3 扩展页面的默认 CSP（含 `upgrade-insecure-requests`）把本地连接强制升级成了 TLS。manifest 必须显式声明 `content_security_policy.extension_pages` 去掉该指令并放行回环 `ws`/`http`。当前源码已包含；若你改过 manifest 或用旧产物，重新构建并在 `about:debugging` 里点「重新载入」：

```bash
npm run build -w @agentscript/extension
```

**选项页显示「等待重连（宿主未启动？）」。**
宿主由 CLI 拉起，跑任意一条命令即可：`agentscript status`。之后执行器会在下一次退避周期内连上（最长约 30 秒）。

**`agentscript run` 报 `CAPABILITY_NOT_FOUND`。**
先 `agentscript list` 确认扩展里装了对应脚本且 `@match` 覆盖目标站点；宿主不缓存脚本清单，离线执行器不提供任何能力。

## 已知边界（v1）

- 单页面能力：脚本执行期间页面导航会中断脚本（`SCRIPT_ERROR`）。
- 不做登录流程；不读页面 JS 变量（无 MAIN world）；无 GM API。
- Safari 支持在 v2（需 macOS 容器 App）。
- 本地恶意进程可窃取配对凭据——本工具不防御已沦陷的本机环境。