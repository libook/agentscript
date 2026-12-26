// 协议常量（与 crates/host/src/protocol.rs 保持一致；扩展打包不依赖宿主）
export const DEFAULT_PORT = 19420;
export const RESULT_LIMIT_BYTES = 1024 * 1024;
export const DEFAULT_CONCURRENCY = 4;
// 取消执行中调用：宿主发 cancel 后执行器关闭临时页、以 INVOCATION_CANCELLED 结算（ADR-0020）。
// 排队中取消的 message 在宿主侧（确定未执行，可安全重试）；这里是执行中取消的 message。
export const INVOCATION_CANCELLED_RUNNING_MESSAGE = '调用执行中被取消：临时页面已强制关闭，副作用可能已发生；写操作请先人工确认后再重试';
// 启动时发现上一轮遗留的 pending 调用（扩展被重启/挂起打断）：记录标 UNKNOWN，
// 通道连上后以 EXECUTOR_OFFLINE 通知宿主立刻收场，不必干等 10 秒宽限。
export const STALE_INVOCATION_OFFLINE_MESSAGE = '扩展在调用完成前重启，结果未知；这次调用的副作用可能已经发生，写操作请先人工确认';

// 宿主被用户主动停止后：这段时间内加快重连，好让"停掉后马上又用"的那条命令接得上（ADR-0008）
export const HOST_STOPPED_RETRY_MS = 5_000;
export const HOST_STOPPED_FAST_MS = 3 * 60_000;

// 版本兼容（ADR-0019）：与宿主侧 protocol.rs 的 parse_version / is_version_compatible 保持同义。
// 两侧统一三段式版本号 X.Y.Z，主版本与次版本一致即兼容，修订号可不同；缺失或格式非法一律不兼容。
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