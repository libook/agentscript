# 从 Userscript 迁移

用户有一个现成的 Tampermonkey / Violentmonkey 等 Userscript，想把它变成 Agent 可调用的能力时读这份。先读 [编写脚本](script.md) 了解 AgentScript 的文件结构与命令。

**迁移的本质不是换头，而是换执行模型。** Userscript 在匹配的每个页面上自动注入、常驻、直接改页面；AgentScript 是**被调用时**才打开 `@entry` 对应的页面、执行一次、返回 JSON、关闭页面。所以迁移要做的事是：把「进页面就自动做的事」拆成「一次调用做什么、输入什么、返回什么」。一个 Userscript 往往对应一个或多个能力（例如「页面自动加按钮」可能没有对应需求；「抓列表」「提交表单」各自是一个能力）。

## 元数据块映射

Userscript 的 `// ==UserScript==` / `// ==/UserScript==` 定界符换成 `// ==AgentScript==` / `// ==/AgentScript==`（这一步解析器会提示）。块内逐行 `// @标签 值`：

| Userscript | AgentScript | 说明 |
|---|---|---|
| `@name` | `@name` | 保留；与 `@namespace` 组成能力标识 |
| `@namespace` | `@namespace` | 保留；决定标识前缀 |
| `@description` | `@description` | **必须改写**：写清「做什么 + 什么时候用 + 适用哪个站点」。它是 `agentscript list` 里 Agent 唯一的判断依据 |
| `@version` | `@version` | 保留，仅展示；手动检查更新是否变化按源码逐字节判断，版本号不参与 |
| `@match` | `@match` | 语义相同（Chrome match pattern），可直接保留；AgentScript 不支持 IPv6 字面量、不支持 `<all_urls>`（写 `*://*/*`），端口必须是 1–65535 的整数 |
| `@include` | 不支持 | 定界符改了也不生效，必须改写成 `@match`（`scheme://host/path`，可用 `*` 通配）；正则形式的 `@include` 没有等价写法，只能收窄为静态范围，或交给 `run` 内按 `location` 判断并抛错（不推荐） |
| `@exclude-match` / `@exclude` | `@exclude` | 写法同 `@match`；Userscript 里正则/前缀形式的 `@exclude` 需改写为模式 |
| `@grant` | 删除 | 没有 GM_* API；见下方「GM API 替代」 |
| `@require` / `@resource` | 删除 | 不能加载外部脚本或资源；所需数据由调用参数传入或从页面读取，第三方库请内联进脚本体 |
| `@run-at` | 删除 | 不自动注入；脚本只在你调用时运行，进入 `@entry` 页面加载完成后开始执行 |
| `@connect` | 删除 | 脚本只能请求当前页同源，不能声明放宽 |
| `@updateURL` | `@updateURL`（仅 https） | 仅当原值是 `https` 绝对地址且指向完整脚本源码时保留为更新地址；`http`、带凭据/占位符或指向 `.meta.js` 元数据文件的值删掉（无效值只会有 `WARN_BAD_UPDATE_URL`，元数据文件在检查更新时会解析失败）。AgentScript 只在用户在选项页手动「检查更新」时抓取，不会自动更新，新版本仍需批准 |
| `@downloadURL` | 删除 | AgentScript 只用单个 `@updateURL` 指向完整脚本；原脚本把检查与下载分开时，把 `@updateURL` 改成完整脚本的 https 地址，删掉 `@downloadURL` |
| `@noframes` / `@icon` / `@author` / `@license` 等展示或管理标签 | 删除 | 不参与 AgentScript 解析，留着也不生效 |
| — | `@entry`（新增，必填） | 调用时打开的入口 URL 模板，`{{参数名}}` 用参数填充；通常是原 Userscript 要操作的目标页面 |
| — | `@methods`（新增，按需） | 脚本自己发写请求（`POST` 等）时必须声明（如 `// @methods GET, POST`）；默认只有 `GET, HEAD`。只点页面按钮由页面自己发请求时不用声明 |
| — | `@timeout` / `@visible`（新增，按需） | 默认 30 秒后台开页；需要用户在前台页面完成登录/验证时加 `@visible true` 与更长超时 |

## 脚本体映射

把原来的自动执行代码放进对象入口 `({ assertCompatible?, run })`：

1. **加 `@schema` 块**（Userscript 没有对应物，必须补）：`params` 列出由 Agent 传入的输入（原脚本读取 GM 存储、配置、弹窗输入、当前 URL 片段的部分，尽量变成显式参数；URL 变量放进 `@entry` 的 `{{占位符}}`）；`returns` 描述返回结构。
2. **`assertCompatible()`**：放原来「页面是否已加载、依赖的元素是否存在」的判断。只做只读检查，**必须显式 `return true`**；不满足时 `throw new Error('页面缺少 …：可能被重定向或改版')`。不要在这里改数据、点按钮或等待用户操作。
3. **`async run(params)`**：原立即执行逻辑搬进来，**执行一次并 `return` 一个可 JSON 序列化的结果**（对象或数组，不超过 1 MiB；不要返回 DOM 节点或 `undefined`）。原来直接改页面展示的部分（加按钮、弹窗、改样式、自动跳转）如果没有对应的数据需求就删掉——Agent 需要的是数据或一次明确的动作结果。
4. **多个页面 / 多段逻辑拆成多个能力**：Userscript 的 `@match` 覆盖多个页面时，按入口页面或任务拆成多个能力，由 Agent 串联（每个能力每次调用都开新页、执行、关页，跨能力不共享内存状态）。

## GM API 替代

AgentScript 运行在隔离 world 的临时页面里，**没有 GM_* API**，也没有跨调用存储：

| Userscript 写法 | 迁移做法 |
|---|---|
| `GM_xmlhttpRequest` / 跨域 `fetch` | 改成同源 `fetch`（受同源边界与 `@methods` 约束）；需要其他站点的数据时，为那个站点单独写能力由 Agent 依次调用 |
| `GM_getValue` / `GM_setValue` / `GM_listValues` | 没有持久存储。改为 `params` 传入（在 `@schema` 声明），或从页面读取；多步流程由 Agent 在调用之间传递数据 |
| `GM_addStyle` / `GM_addElement` | 在 `run` 内直接用 DOM API 操作（临时页用完即关，不需要清理） |
| `GM_log` | 写进返回值字段，或直接 `console.log` |
| `GM_notification` / `GM_openInTab` / `GM_setClipboard` / `GM_download` / `GM_registerMenuCommand` | 不支持；需要告知用户或产出文件时，把结果作为返回值交给 Agent |
| `unsafeWindow` / 读取页面 JS 变量 | 隔离 world 读不到页面 JS 变量；改为读 DOM、同源请求，或标准 Web API |
| `GM_cookie` / `GM_webRequest` 等 | 不支持；登录态直接用浏览器现有 Cookie，脚本不要直接读写 Cookie 凭证 |
| `@grant none`，纯 DOM 读写 | 一般最容易迁移：换元数据、补 `@entry` 与 `@schema`、把逻辑移进 `run` 即可 |

依赖大量 GM API 或页面 JS 全局变量的脚本，先判断核心需求在 AgentScript 里是否能做到；做不到的部分如实告诉用户，不要用「放宽 `@match` 覆盖登录页」等方式绕边界。

## 迁移步骤

开始前如果原脚本依赖登录态、页面异步接口或复杂 DOM，先按 [编写脚本](script.md#用开发会话采集页面与网络数据) 引导用户从扩展工具栏弹窗开启「开发会话」，在目标页触发原 Userscript 的操作后冻结快照，再用 `agentscript capture` 读取页面与网络观测：确认真实选择器、接口 URL/方法/参数与返回结构后再迁移，不要照抄原脚本里可能已过时的选择器或接口。

1. **起脚手架**：`agentscript new <name> --template <模板>`，在 `read`（读取 DOM，默认）、`write`（表单/提交并确认结果）、`visible`（前台可见等待）、`spa`（单页应用异步渲染轮询）里选最接近的，顺手传 `--namespace`、`--match`、`--entry`。生成的文件会标出需要替换的占位。
2. **改元数据**：按上表替换定界符、删除不生效的 Userscript 标签、补 `@entry`（及需要的 `@methods`）。`@match` 只保留这个能力真正需要的范围与端口——范围越宽，用户越可能拒绝批准。
3. **补 `@schema`**：把原脚本的外部输入改成 `params`，把希望返回的数据写进 `returns`。
4. **改主体**：拆成 `assertCompatible`（只读就绪检查 + 显式 `return true`）与 `run`（执行一次并返回结果）。
5. **校验**：`agentscript validate <file> --url <入口页实际 URL>`，确认 URL 命中（不报 `URL_NOT_MATCHED`），按 `warnings` 逐条处理（有警告不阻断，但通常意味着会被运行期拒绝或对 Agent 不可见）。
6. **交给用户**：说明文件路径、能力标识、读/写属性与参数示例；由用户在扩展选项页安装并批准（Agent 不能代为批准，也不能宣称已装好）。

## 对照示例

Userscript（自动在订单页导出订单号并改页面）：

```js
// ==UserScript==
// @name        订单列表导出
// @namespace   demo
// @match       https://shop.example.com/orders*
// @grant       none
// @run-at      document-idle
// ==/UserScript==
(function () {
  const ids = [...document.querySelectorAll('#orders .order')].map((li) => li.dataset.id);
  const box = document.createElement('div');
  box.textContent = ids.join(',');
  document.body.appendChild(box);
})();
```

迁移后的 AgentScript（同一个需求变成「调用返回订单号」）：

```js
// ==AgentScript==
// @name        orders
// @namespace   demo
// @description 读取订单列表页的全部订单号，适用于 shop.example.com 的订单页
// @version     1.0.0
// @match       https://shop.example.com/orders*
// @entry       https://shop.example.com/orders
// @timeout     30
// ==/AgentScript==
/* @schema
{
  "params": { "type": "object", "properties": {}, "additionalProperties": false },
  "returns": {
    "type": "object",
    "properties": { "ids": { "type": "array", "items": { "type": "string" } } },
    "required": ["ids"]
  }
}
*/
({
  assertCompatible() {
    if (!document.querySelector('#orders')) {
      throw new Error('页面缺少 #orders：可能被重定向，或站点已改版');
    }
    return true;
  },
  async run() {
    const ids = [...document.querySelectorAll('#orders .order')].map((li) => li.dataset.id ?? '');
    return { ids };
  },
})
```

要点：原来「把结果塞进页面」的副作用删掉，改为 `return { ids }`；`@run-at` 的等待由 `assertCompatible` 就绪检查承担；入口页由 `@entry` 指定，不再靠 `@match` 自动注入。原脚本若用 `GM_xmlhttpRequest` 拉接口或 `GM_getValue` 读配置，按「GM API 替代」先改掉再校验。
