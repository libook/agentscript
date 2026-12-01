# 共享核心库必须 CSP 安全（不得使用 eval）

`packages/core` 在两侧运行：宿主（Node，无 CSP）与执行器（MV3 扩展页面）。MV3 扩展页面的 CSP 由浏览器平台强制，**`unsafe-eval` 根本不允许出现在策略里**，因此任何在运行时把字符串变成代码的库都会在扩展里抛 `call to Function() blocked by CSP`。

我们最初用 Ajv 做参数与 Schema 校验。Ajv 的做法是把 Schema 编译成 JavaScript 源码再 `new Function` 执行——在 Node 里毫无问题，在扩展安装脚本时立刻失败。决定：核心库只允许纯解释执行的依赖，校验器改用 `@cfworker/json-schema`（无 eval、支持 draft 2020-12），并自带一层 Schema 形状检查补上它不做严格元校验的缺口。

## Considered Options

- 给扩展页面 CSP 加 `unsafe-eval`：不允许。MV3 由平台拒绝，且等于给页面注入任意代码的能力，与整个项目的安全模型相反。
- 只在扩展侧换成安全校验器、宿主继续用 Ajv：同一份契约出现两套校验语义，参数在 CLI 侧通过、在扩展侧失败（或反之）会成为长期 bug 源，否决。
- 自己写一个 JSON Schema 子集校验器：可控但等于自己维护规范一致性，否决。

## Consequences

- 核心库新增依赖时必须先问一句"运行时会不会 eval"。`new Function`、`eval`、动态 `import()` 字符串、模板预编译类库都不能进 `packages/core`。
- Schema 的元校验（如 `type: "strng"` 这种笔误）由我们自己负责，`assertSchemaShape()` 覆盖常用关键字；新增支持的关键字要同步扩这里，否则笔误会静默通过。
- 校验错误消息来自 `@cfworker/json-schema`，格式与 Ajv 不同（例如 `/ Instance does not have required property "id".`），文档与测试按此为准。
