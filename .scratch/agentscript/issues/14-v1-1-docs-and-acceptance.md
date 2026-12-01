# 14 - v1.1 文档与真实浏览器验收

Status: done

七项新特性都需要人工过一遍，且文档必须与实现同步。

- 文档：`docs/user-guide.md` 补 stop/status 语义、脚本库（分组/搜索/启停）、编辑器、直达安装、配置包；错误码表增补 `HOST_NOT_RUNNING`、`HOST_STOPPING`、`AMBIGUOUS_CAPABILITY` 的 `id` 候选形态；`CHANGELOG.md` 记 v1.1。
- 真实浏览器验收清单：`stop` 后在途与排队调用的返回、`status` 不复活、下一次 `run` 冷启动 10 秒内接上；同名不同 namespace 共存与短名歧义；停用后 `list` 减少、`run` 的 message；编辑器新建→保存→调用、标识改名确认、导出单文件；打开 GitHub blob 页（`.agent.js` 结尾的 HTML）**不**弹、打开 raw 链接弹出横幅且不劫持标签页；配置包往返 + 批量审批 + 本机独有脚本未被删。
- 两个浏览器的退出/重连时序各测一次（Firefox 的 `scripting.executeScript` 参数与 Chrome 有差异，必须实机确认）。
- 测试基准：新增回归用例后全量绿；`examples/` 增加一个带 `@namespace` 的脚本，覆盖同名不同 namespace 场景。

依赖：07–13。

## 验收记录（2026-12-01，Chrome + Firefox 实机）

通过项：`list` 带 `id`/`namespace`、按完整标识与短名调用、`stop` 三态（在途跑完 / 排队 `HOST_STOPPING` /
`status` 不复活）、冷启动 0.85s 接上、停用后 `list` 由 16 条降到 14 条、直达安装横幅（真 `.agent.js`
弹、`text/html` 的同后缀页不弹）、编辑器 CodeMirror 在新标签页正常渲染、配置包批量审批（8 条全部
「新增」）、无命名空间脚本以 `/hello` 与短名 `hello` 均可调用。

实机暴露并修掉 4 个只有真浏览器才会犯的错（详见 CHANGELOG「修复」）：

1. `stop` 时在途调用被报成 `SCRIPT_ERROR: An unexpected error occurred`——扩展收到 `shutting_down`
   抢先断线，重连清理又把在跑的页当孤儿关掉。
2. 宿主重启后 Firefox 永久离线——`alarms` 兜底的状态白名单漏了 `host_stopped`，事件页被挂起后
   重连定时器一并蒸发。
3. 退避封顶 30s 与 CLI 冷启动 10s 不配套，第一条命令稳定白失败（ADR-0002 修订为 5s）。
4. 调用已停用的脚本，message 只说"没有这个能力"，与文档承诺的「已停用」不符。

未覆盖：Edge（与 Chrome 同内核，未单独跑）、安装拒绝路径（凭据失效以外的拒绝分支）、Safari（v2）。
