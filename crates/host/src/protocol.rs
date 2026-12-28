// 版本兼容（ADR-0019）：宿主与执行器用同步的三段式版本号判定，主版本与次版本一致即兼容，修订号可不同。
// 宿主版本在编译期取自 Cargo.toml，是唯一来源；替换同步护栏测试钉住各处版本一致。

pub const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");

pub const DEFAULT_PORT: u16 = 19420;
pub const RESULT_LIMIT_BYTES: usize = 1024 * 1024; // 1 MiB
pub const DEFAULT_CONCURRENCY: u32 = 4;
pub const OFFLINE_GRACE_MS: u64 = 10_000; // 执行中掉线宽限
// 停止时的在途优雅期：与掉线宽限同值，避免用户面对两套"结果未知"（ADR-0008）
pub const SHUTDOWN_GRACE_MS: u64 = 10_000;
pub const PAIR_TOKEN_TTL_MS: i64 = 5 * 60_000;
// 取消排队中调用：确定尚未执行，可安全重试（与执行中取消共用 INVOCATION_CANCELLED，message 区分）
pub const INVOCATION_CANCELLED_QUEUED_MESSAGE: &str = "调用在排队中被取消，尚未执行，可安全重试";
// 取消执行中调用：宿主发出 cancel 后等执行器关闭临时页并以 INVOCATION_CANCELLED 结算的上限；
// 超时如实报「未确认」，不谎报成功（ADR-0020）
pub const CANCEL_CONFIRM_MS: u64 = 5000;
// 实时能力查询的超时：查询超时按空处理，list 不阻塞
pub const QUERY_CAPABILITIES_TIMEOUT_MS: u64 = 3000;
// 向执行器转交待审草稿（`agentscript install`）后等它确认接收的上限：
// 扩展只需静态解析 + 存待审槽位 + 广播/打开选项页，回环上很快
pub const INSTALL_OFFER_TIMEOUT_MS: u64 = 5000;
// 只读检索（`agentscript find`）等待执行器返回结果的时限：本地存储里扫一遍已装脚本，通常毫秒级
pub const FIND_QUERY_TIMEOUT_MS: u64 = 5000;
// 调试快照查询（`agentscript debug show/clear`）等待执行器返回的时限：只读扩展内存/会话存储
pub const DEBUG_QUERY_TIMEOUT_MS: u64 = 5000;
// 开发会话观测查询（`agentscript capture`）的等待上限：捕获 wait 默认最多 90 秒（适配 CLI 120 秒 IPC 读超时），
// 宿主侧留出余量；轻量轮询在扩展内进行，不阻塞宿主事件循环
pub const CAPTURE_WAIT_DEFAULT_MS: u64 = 90_000;
pub const CAPTURE_WAIT_MAX_MS: u64 = 90_000;
pub const CAPTURE_QUERY_TIMEOUT_MS: u64 = 100_000;

// 能力位：agentscript status 顶层 features 列出当前宿主支持的可选能力，
// 供 Agent/skill 在调用新参数前探测旧宿主（旧版本没有这些键）。
pub const HOST_FEATURES: &[&str] = &[
    "dev-session-multi-tab",
    "capture-snapshot-queue",
    "capture-list",
    "capture-filters",
    "capture-wait-after",
    "run-params-file",
    "run-params-stdin",
    "output-out",
    "output-pretty",
];

// 错误码是稳定标识（ADR-0012）：调用方与界面按码做判断，message 是中文详情，用于排障。
pub const ERROR_CODES: &[&str] = &[
    "EXECUTOR_OFFLINE",
    "EXECUTOR_INCOMPATIBLE",
    "EXECUTOR_NOT_FOUND",
    "CAPABILITY_NOT_FOUND",
    "AMBIGUOUS_CAPABILITY",
    "AMBIGUOUS_EXECUTOR",
    "INVALID_PARAMS",
    "TIMEOUT",
    "SCRIPT_ERROR",
    "PERMISSION_DENIED",
    "RESULT_TOO_LARGE",
    "URL_MISMATCH",
    "PAGE_NAVIGATED",
    "HOST_PERMISSION_MISSING",
    "PAGE_INCOMPATIBLE",
    "PAGE_CLOSED",
    "INVOCATION_CANCELLED",
    "HOST_NOT_RUNNING",
    "HOST_STOPPING",
    "SYSTEM",
    "DEBUG_SNAPSHOT_EXPIRED",
    "DEBUG_SNAPSHOT_NOT_FOUND",
    "DEV_SESSION_REQUIRED",
    "DEV_SESSION_ENDED",
    "WAIT_TIMEOUT",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Version {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
}

pub fn parse_version(v: &str) -> Option<Version> {
    let mut parts = v.split('.');
    let major = parts.next()?;
    let minor = parts.next()?;
    let patch = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    // 只接受纯 ASCII 数字，与 JS 的 /^(\d+)\.(\d+)\.(\d+)$/ 一致。
    let parse = |s: &str| -> Option<u64> {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        s.parse::<u64>().ok()
    };
    Some(Version {
        major: parse(major)?,
        minor: parse(minor)?,
        patch: parse(patch)?,
    })
}

pub fn is_version_compatible(host_version: &str, extension_version: &str) -> bool {
    let (Some(host), Some(ext)) = (parse_version(host_version), parse_version(extension_version)) else {
        return false;
    };
    host.major == ext.major && host.minor == ext.minor
}

pub fn version_incompatible_reason(extension_version: &str, host_version: &str) -> String {
    if extension_version.is_empty() {
        return format!("扩展版本未上报，与宿主版本 {host_version} 不兼容：要求主版本和次版本一致");
    }
    format!("扩展版本 {extension_version} 与宿主版本 {host_version} 不兼容：要求主版本和次版本一致")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_three_part_versions() {
        assert_eq!(parse_version("1.2.3"), Some(Version { major: 1, minor: 2, patch: 3 }));
        for bad in ["", "1.2", "1.2.3.4", "v1.2.3", "1.2.3-beta", "1.2.x"] {
            assert_eq!(parse_version(bad), None, "{bad} 不应解析成功");
        }
    }

    #[test]
    fn compatibility_rules() {
        assert!(is_version_compatible("1.2.3", "1.2.9"));
        assert!(!is_version_compatible("1.2.3", "1.3.0"));
        assert!(!is_version_compatible("1.2.3", "2.2.0"));
        assert!(!is_version_compatible("1.2.3", ""));
    }

    #[test]
    fn incompatible_reason_includes_both_versions() {
        assert_eq!(
            version_incompatible_reason("0.5.0", "0.6.0"),
            "扩展版本 0.5.0 与宿主版本 0.6.0 不兼容：要求主版本和次版本一致"
        );
        assert_eq!(
            version_incompatible_reason("", "0.6.0"),
            "扩展版本未上报，与宿主版本 0.6.0 不兼容：要求主版本和次版本一致"
        );
    }
}
