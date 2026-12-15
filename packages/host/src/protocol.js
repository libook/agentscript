// 线协议共享常量（宿主与执行器共用；扩展侧以复制文件方式引入，见 packages/extension/src/protocol.js）
import fs from 'node:fs';

export const DEFAULT_PORT = 19420;

// 版本兼容（ADR-0019）：两侧用同步的三段式版本号判定，主版本与次版本一致即兼容，修订号可不同。
// 宿主版本取自本包 package.json，是唯一来源；版本同步护栏测试钉住各处版本一致。
export const HOST_VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;

export function parseVersion(v) {
  if (typeof v !== 'string') return null;
  const m = VERSION_RE.exec(v);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

export function isVersionCompatible(hostVersion, extensionVersion) {
  const host = parseVersion(hostVersion);
  const ext = parseVersion(extensionVersion);
  if (!host || !ext) return false;
  return host.major === ext.major && host.minor === ext.minor;
}

export function versionIncompatibleReason(extensionVersion, hostVersion) {
  if (!extensionVersion)
    return `扩展版本未上报，与宿主版本 ${hostVersion} 不兼容：要求主版本和次版本一致`;
  return `扩展版本 ${extensionVersion} 与宿主版本 ${hostVersion} 不兼容：要求主版本和次版本一致`;
}

export const ERROR_CODES = [
  'EXECUTOR_OFFLINE',
  'EXECUTOR_INCOMPATIBLE',
  'EXECUTOR_NOT_FOUND',
  'CAPABILITY_NOT_FOUND',
  'AMBIGUOUS_CAPABILITY',
  'INVALID_PARAMS',
  'TIMEOUT',
  'SCRIPT_ERROR',
  'PERMISSION_DENIED',
  'RESULT_TOO_LARGE',
  'URL_MISMATCH',
  'PAGE_NAVIGATED',
  'PAGE_INCOMPATIBLE',
  'INVOCATION_CANCELLED',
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
// 取消排队中调用：确定尚未执行，可安全重试（与执行中取消共用 INVOCATION_CANCELLED，message 区分）
export const INVOCATION_CANCELLED_QUEUED_MESSAGE = '调用在排队中被取消，尚未执行，可安全重试';
// 取消执行中调用：宿主发出 cancel 后等执行器关闭临时页并以 INVOCATION_CANCELLED 结算的上限；
// 超时如实报「未确认」，不谎报成功（ADR-0020）
export const CANCEL_CONFIRM_MS = 5000;