// 线协议共享常量（宿主与执行器共用；扩展侧以复制文件方式引入，见 packages/extension/src/protocol.js）
export const DEFAULT_PORT = 19420;
export const PROTOCOL_VERSION = 1;

export const ERROR_CODES = [
  'EXECUTOR_OFFLINE',
  'EXECUTOR_NOT_FOUND',
  'CAPABILITY_NOT_FOUND',
  'AMBIGUOUS_CAPABILITY',
  'INVALID_PARAMS',
  'TIMEOUT',
  'SCRIPT_ERROR',
  'RESULT_TOO_LARGE',
  'URL_MISMATCH',
  'PAGE_NAVIGATED',
  'PAGE_INCOMPATIBLE',
  'HOST_NOT_RUNNING',
  'HOST_STOPPING',
  'SYSTEM',
];

export const RESULT_LIMIT_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_CONCURRENCY = 4;
export const OFFLINE_GRACE_MS = 10_000; // 执行中掉线宽限
// 停止时的在途优雅期：与掉线宽限同值，避免用户面对两套"结果未知"（ADR-0008）
export const SHUTDOWN_GRACE_MS = 10_000;
export const PAIR_TOKEN_TTL_MS = 5 * 60_000;
export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_CAP_MS = 30_000;