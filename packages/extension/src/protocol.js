// 协议常量（与 packages/host/src/protocol.js 保持一致；扩展打包不依赖 npm 宿主包）
export const DEFAULT_PORT = 19420;
export const RESULT_LIMIT_BYTES = 1024 * 1024;
export const DEFAULT_CONCURRENCY = 4;
// 宿主被用户主动停止后：这段时间内加快重连，好让"停掉后马上又用"的那条命令接得上（ADR-0008）
export const HOST_STOPPED_RETRY_MS = 5_000;
export const HOST_STOPPED_FAST_MS = 3 * 60_000;