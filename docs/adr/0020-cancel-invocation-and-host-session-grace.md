# 取消调用：硬终止 + 宿主会话宽限

Agent 发起调用后，目前没有任何办法在中途停止它或清空积压的排队调用：`agentscript stop` 只能退出整个宿主，执行器又受 MV3 生命周期限制，Agent 不知道有哪些调用在排队/执行、也无法撤销一次写错参数或不再需要的调用。同时，宿主与扩展之间一旦断线，扩展端正在跑的脚本既不知道宿主是否还会回来、也不知道重连上的是不是同一个宿主进程（重启后的宿主 `pending` 已清空，继续跑完也没有结果可收）。

## 决定

- **术语**：叫**取消调用（Cancel Invocation）**与**清空排队（Clear Queue）**；「任务」只作为界面/CLI 的列表行概念，对应一次调用（Invocation）；`agentscript stop` 仍叫「停止宿主」。宿主每次进程启动生成随机**宿主会话标识（Host Session Id）**，握手时下发给扩展。
- **控制面入口**：
  - CLI 是权威控制面：`agentscript tasks [--browser <name>]`、`agentscript cancel <id...>`、`agentscript cancel --queued [--browser <name>]`。
  - 扩展选项页新增「任务」标签页（与脚本 / 调用记录 / 设置并列）：列出宿主当前排队中与执行中的调用，每行可取消；顶部「清空排队」。
  - 不提供 `--all`：清空排队只清尚未派发的排队项，不碰执行中（执行中取消会中断有副作用的操作，必须是逐个点名的决定）。
- **`tasks`**：返回宿主视角的全局列表 `{ ok: true, result: [{ id, capability, executor, state: 'queued' | 'running', queuedAt, startedAt? }] }`，按入队时间升序；**不含参数**（参数可能含敏感数据，且任务页只需知道「谁在跑什么」）。`--browser` 按执行器名过滤。
- **`cancel <id...>`**：逐项返回，顶层仍是命令成功（与 `describe` 同构）：`{ ok: true, result: [{ id, cancelled: true }, { id, cancelled: false, reason: 'not_found' }] }`。已结束或不存在的 id 归为 `not_found`，不整体报错。
  - **排队中（未派发）**：立即以 `INVOCATION_CANCELLED` 结算并返回 `cancelled: true`——确定未执行，可安全重试。
  - **执行中（已派发）**：宿主向执行器发 `cancel { id, reason: 'cancelled' }` 并**等执行器确认**该调用以 `INVOCATION_CANCELLED` 结算后才返回 `cancelled: true`（原 `run` 同一刻拿到该结果）。
  - 执行器在线但 5 秒内未确认 → `{ id, cancelled: false, reason: 'unconfirmed' }`，不谎报成功；原调用继续受自身 `@timeout` 与断联策略约束。执行器不在线/无连接 → 同样 `unconfirmed`。
  - 不新增「调用不存在」错误码。
- **`cancel --queued [--browser <name>]`**：清空所有未派发的排队项，返回 `{ ok: true, result: { cancelled: <数量>, ids: [...] } }`；不触碰执行中。
- **执行中取消 = 硬终止**（扩展执行引擎）：立即关闭该调用的临时标签页、清 `@timeout` 定时器与导航监听、销毁执行上下文，等清理完成再以 `INVOCATION_CANCELLED` 结算。承认副作用可能已发生：执行中取消的 message 写明「临时页面已强制关闭，副作用可能已发生；写操作请先人工确认后再重试」；排队中取消的 message 写明「尚未执行，可安全重试」。同一个错误码，用 message 区分两种语义。
- **`agentscript stop` 与之的关系**：`stop` 仍负责退出整个宿主。排队中调用立即 `HOST_STOPPING` 失败；在途调用仍给 10 秒优雅期；期满对仍在执行的调用先发 `cancel { reason: 'shutdown' }` 让扩展硬终止脚本，调用记录仍按 `EXECUTOR_OFFLINE`（「结果未知」）收场——因为执行可能已产生副作用。
- **宿主未运行时**：`tasks` 与 `cancel` 不自动拉起宿主，返回 `HOST_NOT_RUNNING`（退出码 1），与 `status` 同属观察/控制类命令；下一次实际调用（`list`/`run`/`pair`/`unpair`）仍照常拉起宿主。取消不区分发起者：与 `run`/`stop` 同一信任边界（本机 CLI 均可控制）。
- **宿主会话校验与断联宽限**：
  - 宿主每次进程启动生成 `hostSessionId`（随机 16 字节 hex），在 `paired` 与 `hello_ok` 中下发；扩展记住当前会话的标识。
  - 连接断开后扩展**不立刻停**：最多保留 **10 秒**（`SESSION_LOST_GRACE_MS`，与宿主 `OFFLINE_GRACE_MS` 对齐）并继续自动重连。
  - 重连到**同一宿主会话**（`hostSessionId` 相同）→ 继续会话，执行中的脚本继续跑，结果照常补交。
  - 重连到**不同宿主会话**（宿主重启过，`pending` 已丢失）或 10 秒内未能重连 → 立即**硬终止**扩展端全部执行中调用（关临时页、清定时器与导航监听），以调用记录 `UNKNOWN` 结算，并清空 `outbox` 避免旧会话结果带入新会话。
  - 收到 `shutting_down` 不算断联失败：继续按 `stop` 的 10 秒优雅期与取消流程走，不触发会话丢失终止。
- **扩展→宿主请求-响应**：新增 `query_tasks` / `cancel_invocations` / `cancel_queued`，宿主分别回 `tasks` / `cancel_result`（带 `requestId` 关联）；断线或超时让挂起请求以 `{ ok: false, reason: 'offline' | 'timeout' }` 失败。
- **选项页「任务」标签页**：列出排队中 / 执行中调用（标识、能力、执行器、状态、时间）。排队中调用点「取消」直接取消；执行中取消需行内确认（说明副作用可能已发生，勾选后确认按钮才可用）；「清空排队」是危险操作，沿用确认勾选解锁（ADR-0013）。操作结果显示在页面上并立即刷新。

## 代价

- 执行中取消是硬终止，脚本可能已做了一半写操作；「取消成功」只代表页面已关、执行上下文已销毁，不代表什么都没发生。
- 5 秒确认窗口是折中：执行器卡死或连接半开时 `cancel` 会报 `unconfirmed`，Agent 不能据此认为已取消。
- 断联宽限让「宿主重启」与「短暂网络抖动」表现不同：前者立即终止，后者可能 10 秒后终止；用户会看到任务在一小段宽限期后才消失。
- `tasks` 列表只存在宿主内存，宿主一重启就清空；扩展端在宽限期外也没有「跨宿主重启存活」的调用。
- 新增 `INVOCATION_CANCELLED` 错误码、`tasks`/`cancel` 两个 CLI 命令、选项页多一个标签页与一组交互，协议增加 `hostSessionId` 与请求-响应消息。

## 被否决的方案

- **只在执行器 UI 上取消（或只做 `stop`）**：Agent 才是发起与编排方，写错参数、用户改主意时最需要撤销；`stop` 会连累其他调用并退出宿主，粒度太粗。
- **给执行中调用返回「优雅中止」让脚本自己收尾**：脚本代码任意，无法保证在时限内响应中止信号；等脚本自然结束等于没取消。硬终止 + 明示副作用是诚实做法。
- **取消后报专用「已中止未执行」错误码 / 为没找到加错误码**：排队与执行中的副作用语义不同，一个 `INVOCATION_CANCELLED` 用 message 区分即可，避免错误码膨胀；找不到的 id 用逐项 `not_found` 表达，保持逐项返回的幂等形状。
- **`cancel --all` 连执行中一起清**：执行中取消会打断有副作用的操作，必须逐个点名；批量只允许针对确定未执行的排队项。
- **断联即终止执行**：短暂的宿主重连（或 CLI 进程重启）就会无谓地杀掉所有在途调用并留下大量「结果未知」；先用 10 秒宽限 + `hostSessionId` 校验区分「同一宿主回来」与「宿主真没了」，更贴合实际故障形态。
- **重连后不看会话标识直接继续**：宿主重启后 `pending` 已清空，继续跑完也没人收结果，脚本还会在无人等结果的情况下做写操作；必须校验 `hostSessionId`。
- **取消时等执行器无限期确认**：连接半开时 `cancel` 命令会永久挂起；5 秒后如实报 `unconfirmed` 更可用。
