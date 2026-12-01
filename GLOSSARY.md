# AgentScript

让 Agent 以受控方式在浏览器页面上执行预配置脚本的工具：代码只经人工批准进入系统，Agent 只发起具名调用。

## Language

**能力（Capability）**:
一个可被 Agent 具名调用的脚本单元：绑定站点匹配规则，接受结构化参数，返回结构化结果。
_Avoid_: 功能, 接口, 脚本约定

**脚本（Script / AgentScript）**:
能力的实现载体，一个 `.agent.js` 单文件：`==AgentScript==` 元数据块 + `@schema` 块 + 脚本体。格式参考 Userscript 规范（标签语义一致），但定界符与文件扩展名是本格式自己的。
_Avoid_: 用户脚本, Userscript, 插件, 代码包

**元数据块（Metadata Block）**:
脚本顶部的 `// ==AgentScript==` 至 `// ==/AgentScript==` 声明区，承载能力名称、站点匹配、入口模板等单行标签。
_Avoid_: manifest, 脚本约定

**Schema 块（Schema Block）**:
脚本文件中标记为 @schema 的块注释，内含 params 与 returns 的 JSON Schema，是契约的机器可校验部分。
_Avoid_: 接口注释

**契约（Contract）**:
一个能力的调用接口：参数的 JSON Schema、返回值的 JSON Schema、超时与入口模板。
_Avoid_: 接口声明, 约定

**入口模板（Entry Template）**:
带参数占位符的 URL 模板，声明一次调用应在哪个页面上执行；渲染结果必须落在站点匹配范围内。
_Avoid_: 目标页面, 路径

**宿主端（Host）**:
桌面本地进程：向 Agent 提供调用入口，向执行器转发调用与查询；不保管脚本，不保留契约镜像。
_Avoid_: Agent 端, 桌面端, 服务端

**执行器（Executor）**:
浏览器中的扩展：脚本的唯一权威保管者与执行者。
_Avoid_: 浏览器端, 客户端

**调用（Invocation）**:
Agent 发起的一次能力执行请求，只包含能力名与参数，不包含代码。
_Avoid_: 执行, 任务

**站点匹配（Match）**:
能力允许执行的 URL 模式集合；既是注入范围，也是入口渲染结果的强制校验边界。
_Avoid_: 白名单（泛指时）