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

## 5 分钟试跑（内置演示站点）

`examples/demo/server.mjs` 是一个几十行的本地假网站，专门用来跑通闭环，不依赖任何外部站点：

```bash
npm run demo                       # 起演示站点，监听 http://127.0.0.1:8787
```

另开一个终端，把 `examples/` 下的脚本装进扩展选项页（选择文件 → 「解析并预览批准卡片」→「批准安装」），然后：

```bash
agentscript list                                                     # 应看到 4 个能力
agentscript run list-items                                           # {"ok":true,"result":{"ids":["apple","pear","plum"]}}
agentscript run get-item --params '{"id":"apple"}'                   # {"ok":true,"result":{"id":"apple","title":"青苹果","price":"¥6.50"}}
agentscript run wait-late                                            # 演示轮询等待异步渲染
agentscript run submit-note --params '{"note":"来自 Agent 的第一条备注"}'  # 写操作
curl http://127.0.0.1:8787/api/notes                                 # 验证写操作真的落到了站点
agentscript run hold --params '{"ms":25000}'                         # 占住槽位 25s，超过 @timeout 的 20s → TIMEOUT
agentscript run hold-visible --params '{"ms":3000}'                  # @visible true：标签页切到前台，3s 后关闭
agentscript run limits --params '{"mode":"huge"}'                     # 返回 1.1 MiB → RESULT_TOO_LARGE
agentscript run limits --params '{"mode":"navigate"}'                 # 执行中页面导航 → SCRIPT_ERROR（不会挂到超时）
```

六个脚本分别覆盖：只读列表 → 下游参数串联 → 异步等待 → 写操作 → 超时/掉线语义 → 前台开页。Agent 的典型用法就是第一条的 `ids` 喂给第二条，由 Agent 自己编排循环。`hold`、`hold-visible`、`limits` 是测试夹具，用来验证 `@timeout`、掉线宽限期、`@visible` 和结果上限，不是真实业务脚本。

演示站点只是测试替身，脚本换到真实站点时改 `@match`/`@entry` 与选择器即可，其余结构照抄。

## 编写脚本

一个能力 = 一个 `.agent.js` 文件，三部分：元数据块、Schema 块、脚本体。下面这个文件可以直接用（就是 `examples/get-item.agent.js`）：

```js
// ==AgentScript==
// @name        get-item
// @namespace   agentscript-examples
// @description 读取演示站点单个条目的标题与价格
// @version     1.0.0
// @match       http://127.0.0.1/*
// @entry       http://127.0.0.1:8787/items/{{id}}
// @timeout     30
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": {
      "id": { "type": "string", "description": "条目 id，由 list-items 获得（apple / pear / plum）" }
    },
    "required": ["id"],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": {
      "id": { "type": "string" },
      "title": { "type": "string" },
      "price": { "type": ["string", "null"] }
    },
    "required": ["id", "title"]
  }
}
*/
async (params) => {
  const title = document.querySelector('h1.title');
  if (!title) throw new Error('页面没有 h1.title：可能被重定向，或该条目不存在');
  const price = document.querySelector('.price');
  return {
    id: params.id,
    title: title.textContent.trim(),
    price: price ? price.textContent.trim() : null,
  };
};
```

元数据标签逐个说明（注释只能写在代码块外面——**元数据块和 Schema 块里出现任何非 `@标签`、非 JSON 的内容都会导致安装失败**）：

| 标签 | 必填 | 作用 |
|---|---|---|
| `@name` | 是 | 能力名，即 `agentscript run` 的第一个参数；执行器内唯一 |
| `@match` | 是 | 注入范围 + 入口 URL 的校验边界；可写多条 |
| `@entry` | 是 | 入口 URL 模板，`{{占位符}}` 用参数填充 |
| `@description` | 否 | 给人和 Agent 看的一句话说明（`agentscript list` 会显示） |
| `@namespace` | 否 | 同名脚本的消歧前缀 |
| `@version` | 否 | 仅展示，不构成自动更新依据 |
| `@timeout` | 否 | 秒，默认 30；开页 + 执行共用这一个预算 |
| `@visible` | 否 | `true` 时前台开页（默认后台，不抢焦点） |

规则：

- **元数据块**由 `// ==AgentScript==` 与 `// ==/AgentScript==` 界定，内部逐行 `@标签 值`；标签语义**参考 Userscript 规范**（`@name` `@namespace` `@description` `@version` `@match`，Tampermonkey 用户会眼熟），`@entry`、`@timeout`、`@visible` 是本格式特有。定界符大小写不敏感；从现成 Userscript 迁移只需替换这一对定界符。
- **Schema 块**是一个 `/* @schema ... */` 块注释，内容是标准 JSON Schema（draft 2020-12）。`params` 必填、`returns` 选填。全文只允许一个，须位于元数据块之后、脚本体之前。`@entry` 的每个 `{{占位符}}` 必须在 `params` 里声明。
- 校验器是纯解释执行实现（扩展页面的 CSP 禁止 eval），支持 `type` / `properties` / `required` / `additionalProperties` / `items` / `enum` / `const` / `pattern` / `format` / 数值与长度约束 / `anyOf` `oneOf` `allOf` / 文档内 `$defs` + `$ref`；**不支持远程 `$ref`**。写错的关键字（如 `"type": "strng"`）在安装阶段就报错，不会拖到调用时。
- **脚本体**是 `async (params) => result`，即"一个函数表达式"，不要写 `function main(){}` 或 `export`。返回值必须 JSON 可序列化，上限 1 MiB。抛错即 `SCRIPT_ERROR`，message 会带回给 Agent。
- **`@match` 不匹配端口**（与 WebExtension match pattern 语义一致）：`http://127.0.0.1/*` 能匹配 `http://127.0.0.1:8787/items`。`*` 只用于协议、主机前缀和路径，例如 `https://*.example.com/app/*`。
- 运行环境：隔离 world，完整 DOM 读写 + 同源 fetch。**没有 GM_* API**，不能跨域请求，不能读页面 JS 变量（只能 DOM）。
- 每次调用：渲染入口 → 开新标签页 → 执行 → **关闭标签页**。页面间无共享状态；等 SPA 渲染请自行轮询（见 `examples/wait-late.agent.js`），耗时计入 `@timeout`。
- 登录态用浏览器现有 Cookie。Cookie 失效被跳到登录页时，调用返回 `URL_MISMATCH`（不会在错误页面上执行）。
- 多步流程由 Agent 串联：如 `list-items` 返回 id 数组 → Agent 逐个调 `get-item`。

## 安装脚本（人工批准）

扩展选项页 → 选择/粘贴 `.agent.js` → 「解析并预览批准卡片」→ 阅读匹配站点、入口、契约与**完整代码** → 「批准安装」。

**任何内容变更都视为新安装，必须重新批准。** 没有 URL 订阅、没有自动更新——这是安全模型的一部分：你批准的代码就是执行的代码。

## Agent 调用

```bash
agentscript list                                    # 发现能力（实时查询，无缓存）
agentscript run get-item --params '{"id":"apple"}'  # 调用
agentscript run get-item --params '{"id":"apple"}' --browser firefox   # 多浏览器同名时消歧
agentscript status                                  # 连接与队列状态
```

输出 stdout 单 JSON：

```json
{"ok":true,"result":{"id":"apple","title":"青苹果","price":"¥6.50"}}
{"ok":false,"error":{"code":"INVALID_PARAMS","message":"/ Instance does not have required property \"id\"."}}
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
| `EXECUTOR_NOT_FOUND` | `--browser` 指定的名字从未配对过（区别于掉线） | 重试无用；用 `agentscript status` 看可用名字，或去掉 `--browser` |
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

**安装脚本时报 `call to Function() blocked by CSP`。**
扩展页面的 CSP 禁止 eval，而旧构建里含 Ajv（运行时要 `new Function` 编译 Schema）。当前源码已换成纯解释执行的校验器，重新构建并「重新载入」扩展即可：

```bash
npm run build -w @agentscript/extension
```

## 已知边界（v1）

- 单页面能力：脚本执行期间页面导航会中断脚本（`SCRIPT_ERROR`）。
- 默认在后台开页，浏览器会节流后台标签页的定时器（降到 1s 级）。页面自身的 `setTimeout` 和脚本里的轮询都会变慢，`wait-late` 这类等待可能比预期多花 0~2s。时间敏感的场景用 `@visible true` 放到前台。
- 不做登录流程；不读页面 JS 变量（无 MAIN world）；无 GM API。
- Safari 支持在 v2（需 macOS 容器 App）。
- 本地恶意进程可窃取配对凭据——本工具不防御已沦陷的本机环境。