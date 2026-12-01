# 14 - v1.1 文档与真实浏览器验收

Status: ready

七项新特性都需要人工过一遍，且文档必须与实现同步。

- 文档：`docs/user-guide.md` 补 stop/status 语义、脚本库（分组/搜索/启停）、编辑器、直达安装、配置包；错误码表增补 `HOST_NOT_RUNNING`、`HOST_STOPPING`、`AMBIGUOUS_CAPABILITY` 的 `id` 候选形态；`CHANGELOG.md` 记 v1.1。
- 真实浏览器验收清单：`stop` 后在途与排队调用的返回、`status` 不复活、下一次 `run` 冷启动 10 秒内接上；同名不同 namespace 共存与短名歧义；停用后 `list` 减少、`run` 的 message；编辑器新建→保存→调用、标识改名确认、导出单文件；打开 GitHub blob 页（`.agent.js` 结尾的 HTML）**不**弹、打开 raw 链接弹出横幅且不劫持标签页；配置包往返 + 批量审批 + 本机独有脚本未被删。
- 两个浏览器的退出/重连时序各测一次（Firefox 的 `scripting.executeScript` 参数与 Chrome 有差异，必须实机确认）。
- 测试基准：新增回归用例后全量绿；`examples/` 增加一个带 `@namespace` 的脚本，覆盖同名不同 namespace 场景。

依赖：07–13。
