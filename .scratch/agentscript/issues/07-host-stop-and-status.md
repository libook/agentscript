# 07 - 宿主主动退出：stop 与 status 语义

Status: resolved

`stop` 让用户在暂时不用时把守护进程退掉；它**不落停止标记**，下一次实际调用照常拉起（ADR-0008）。关键是别把"停止了"做成"重启了一次"。

- CLI 新增 `stop`：向宿主发 IPC 请求 → 宿主停止接受新调用（新调用返回 `HOST_STOPPING`，不入队）→ 在途调用给 10 秒优雅期 → 期满未完成的按掉线语义返回 `EXECUTOR_OFFLINE`「结果未知，副作用可能已发生」→ 关闭前向每条连接广播 `shutting_down` → 关监听、退进程。宿主本就未运行时退出码 0，输出「宿主未运行」。
- `status` 改为**不自动拉起**：宿主未运行返回 `HOST_NOT_RUNNING`（退出码 1），message 写明「下一次实际调用会自动启动」。`list` / `run` / `pair` / `unpair` 保持自动拉起。
- 执行器新增 `host_stopped` 状态：收到 `shutting_down` 后设置，选项页显示「宿主已停止（下次 CLI 调用会自动启动）」，**继续重连**但间隔压到 5 秒，3 分钟后回落到常规退避（ADR-0008）。不要做成"暂停重连"——宿主随时可能被下一条命令叫回来。
- 冷启动补偿：`ensureDaemon()` 记录本次是否由自己拉起；若是，`run` 在派发前等目标执行器上线，最多 10 秒，超时仍报 `EXECUTOR_OFFLINE`（沿用现有语义，不新增错误码）。
- 测试：stop 后在途调用的两种返回值；stop 幂等；status 不拉起（进程数不变）；冷启动等待生效（执行器延迟 3 秒上线仍成功）。

依赖：02、03。

## Answer

已实现。`stop` 走 `POST /ipc/stop`：置 `state.stopping` → 排队中的立即失败（`HOST_STOPPING`「调用未执行，可安全重试」）→ 在途给优雅期（默认 10s，测试可注入）→ 期满按 `EXECUTOR_OFFLINE`「结果未知」收场 → 广播 `shutting_down` → 关端口退出。不落停止标记，下一条实际命令照常拉起。

`status` 前置处理：宿主不可达时直接返回 `HOST_NOT_RUNNING`（退出码 1），不触发 `ensureDaemon()`。`stop` 在宿主未运行时返回 `{stopped:false}`、退出码 0，幂等。

执行器：`channel.js` 新增 `host_stopped` 状态与 `hostStoppedUntil` 窗口（5s 固定重试 / 3 分钟后回落）。`scheduleRetry` 在该窗口内不走指数退避、也不把状态抹成 `offline_wait`；`connect()` 在窗口内保持 `host_stopped` 而非闪回 `connecting`。`hello_ok` 时清空窗口。

冷启动补偿：`ensureDaemon()` 返回 `{alive, spawned}`，`run` 在 `spawned` 为真时等目标执行器上线（最多 10s）；一个执行器都没配对过、或 `--browser` 指向不存在的名字时不等——那是 `EXECUTOR_NOT_FOUND` 的活。

实测（真实宿主）：`status` 在宿主未运行时返回 `HOST_NOT_RUNNING`；`stop` 无在途调用时 389ms 返回并退出，日志留下 `daemon_stopping` → `daemon_stopped`；紧接着 `status` 仍是 `HOST_NOT_RUNNING`（没被观察动作复活）；下一条 `list` 重新拉起，两个执行器 2 秒内重连。测试：74 全绿（新增 stop 的两条语义用例与通道 `host_stopped` 用例）。
