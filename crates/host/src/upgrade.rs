// agentscript upgrade：读取发布元数据（schemaVersion 2）、比较版本、下载并校验升级包、
// 停止旧宿主并执行升级（ADR-0026/ADR-0027）。
//
// 发布源默认 https://github.com/libook/agentscript/releases/latest/download/，可用
// AGENTSCRIPT_DOWNLOAD_BASE 覆盖。Windows x64 下载安装器并静默启动；macOS/Linux
// 下载对应目标（含 libc）的 tar.gz，由调用方注入的 launch 原子替换当前可执行文件；
// 位于不可写目录（deb/AUR 等包管理器位置）时返回带下载指引的错误，不动系统文件。
use crate::protocol::{parse_version, Version, HOST_VERSION};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const DEFAULT_DOWNLOAD_BASE: &str =
    "https://github.com/libook/agentscript/releases/latest/download/";
pub const LATEST_FILE: &str = "latest.json";
pub const SUMS_FILE: &str = "SHA256SUMS";
pub const WINDOWS_INSTALLER_NAME: &str = "agentscript-windows-x64-setup.exe";
pub const MACOS_ARCHIVE_NAME: &str = "agentscript-macos-arm64.tar.gz";

const META_LIMIT: u64 = 256 * 1024;
const PACKAGE_LIMIT: u64 = 256 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct Options {
    pub download_base: String,
    pub check_only: bool,
    pub work_dir: PathBuf,
}

impl Options {
    pub fn from_env(check_only: bool) -> Result<Self, String> {
        let base = std::env::var("AGENTSCRIPT_DOWNLOAD_BASE")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_DOWNLOAD_BASE.to_string());
        let download_base = normalize_base(&base)?;
        Ok(Self {
            download_base,
            check_only,
            work_dir: std::env::temp_dir().join("agentscript-upgrade"),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Artifact {
    pub file: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseInfo {
    pub version: String,
    pub tag: String,
    pub artifacts: BTreeMap<String, Artifact>,
}

/// 当前编译目标对应的 `latest.json` artifact 键。没有官方产物的平台返回 None。
pub fn current_artifact_key() -> Option<&'static str> {
    if cfg!(all(windows, target_arch = "x86_64")) {
        Some("windows-x64")
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some("macos-arm64")
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64", target_env = "gnu")) {
        Some("linux-x64-gnu")
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64", target_env = "musl")) {
        Some("linux-x64-musl")
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64", target_env = "gnu")) {
        Some("linux-arm64-gnu")
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64", target_env = "musl")) {
        Some("linux-arm64-musl")
    } else {
        None
    }
}

#[cfg(all(unix, target_os = "linux", target_arch = "x86_64"))]
fn current_deb_key() -> Option<&'static str> {
    Some("linux-x64-deb")
}

#[cfg(all(unix, target_os = "linux", target_arch = "aarch64"))]
fn current_deb_key() -> Option<&'static str> {
    Some("linux-arm64-deb")
}

#[cfg(all(unix, not(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))))]
fn current_deb_key() -> Option<&'static str> {
    None
}

/// 当前目标是否提供自动安装/替换路径。
pub fn auto_install_supported() -> bool {
    current_artifact_key().is_some()
}

fn normalize_base(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err(format!(
            "下载基地址必须是 http:// 或 https:// 地址：{raw}（可通过 AGENTSCRIPT_DOWNLOAD_BASE 配置）"
        ));
    }
    Ok(format!("{}/", trimmed.trim_end_matches('/')))
}

fn is_hex_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_safe_file_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && !name.contains('\0')
        && !name.chars().any(|c| c.is_control())
}

pub fn parse_latest(text: &str) -> Result<ReleaseInfo, String> {
    let value: Value =
        serde_json::from_str(text).map_err(|e| format!("latest.json 不是合法 JSON：{e}"))?;
    if value.get("schemaVersion").and_then(Value::as_u64) != Some(2) {
        return Err("latest.json 的 schemaVersion 不受支持（期望 2）".to_string());
    }
    let version = value
        .get("version")
        .and_then(Value::as_str)
        .ok_or_else(|| "latest.json 缺少 version".to_string())?
        .to_string();
    if parse_version(&version).is_none() {
        return Err(format!("latest.json 的 version 不是三段式版本：{version}"));
    }
    let tag = value
        .get("tag")
        .and_then(Value::as_str)
        .ok_or_else(|| "latest.json 缺少 tag".to_string())?
        .to_string();
    if tag != format!("v{version}") {
        return Err(format!("latest.json 的 tag {tag} 与 version {version} 不一致"));
    }
    let artifacts_value = value
        .get("artifacts")
        .and_then(Value::as_object)
        .ok_or_else(|| "latest.json 缺少 artifacts 对象".to_string())?;
    if artifacts_value.is_empty() {
        return Err("latest.json 的 artifacts 为空".to_string());
    }
    let mut artifacts = BTreeMap::new();
    for (key, raw) in artifacts_value {
        if key.is_empty() {
            return Err("latest.json 的 artifacts 含空键".to_string());
        }
        let file = raw
            .get("file")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("latest.json 缺少 artifacts[\"{key}\"].file"))?
            .to_string();
        if !is_safe_file_name(&file) {
            return Err(format!(
                "latest.json 的 artifacts[\"{key}\"].file 不是安全的文件名：{file}"
            ));
        }
        let sha256 = raw
            .get("sha256")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("latest.json 缺少 artifacts[\"{key}\"].sha256"))?
            .to_ascii_lowercase();
        if !is_hex_sha256(&sha256) {
            return Err(format!(
                "latest.json 的 artifacts[\"{key}\"].sha256 不是 64 位十六进制：{sha256}"
            ));
        }
        artifacts.insert(
            key.clone(),
            Artifact {
                file,
                sha256,
            },
        );
    }
    Ok(ReleaseInfo {
        version,
        tag,
        artifacts,
    })
}

/// 从 `SHA256SUMS`（`<sha256>  <filename>` 每行一条）取指定文件的校验值（小写）。
pub fn parse_sums(text: &str, filename: &str) -> Option<String> {
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let Some((hash, rest)) = line.split_once(|c: char| c.is_ascii_whitespace()) else {
            continue;
        };
        if !is_hex_sha256(hash) {
            continue;
        }
        let name = rest.trim_start().strip_prefix('*').unwrap_or(rest.trim_start()).trim();
        if name == filename {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

pub fn compare_versions(a: &Version, b: &Version) -> Ordering {
    (a.major, a.minor, a.patch).cmp(&(b.major, b.minor, b.patch))
}

fn build_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(60))
        .timeout_write(Duration::from_secs(30))
        .build()
}

fn get_limited(agent: &ureq::Agent, url: &str, limit: u64) -> Result<Vec<u8>, String> {
    let response = agent
        .get(url)
        .call()
        .map_err(|e| format!("下载失败（{url}）：{e}"))?;
    let mut buf = Vec::new();
    response
        .into_reader()
        .take(limit + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取响应失败（{url}）：{e}"))?;
    if buf.len() as u64 > limit {
        return Err(format!("响应超过大小上限（{url}）"));
    }
    Ok(buf)
}

fn download_to_file(
    agent: &ureq::Agent,
    url: &str,
    dest: &Path,
    limit: u64,
) -> Result<(), String> {
    let response = agent
        .get(url)
        .call()
        .map_err(|e| format!("下载失败（{url}）：{e}"))?;
    let mut reader = response.into_reader().take(limit + 1);
    let mut file = fs::File::create(dest)
        .map_err(|e| format!("无法写入临时文件（{}）：{e}", dest.display()))?;
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("读取响应失败（{url}）：{e}"))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > limit {
            drop(file);
            let _ = fs::remove_file(dest);
            return Err(format!("升级包超过大小上限（{url}）"));
        }
        file.write_all(&buf[..n])
            .map_err(|e| format!("写入临时文件失败（{}）：{e}", dest.display()))?;
    }
    file.flush()
        .map_err(|e| format!("写入临时文件失败（{}）：{e}", dest.display()))?;
    Ok(())
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path)
        .map_err(|e| format!("读取文件失败（{}）：{e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取文件失败（{}）：{e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_lower(&hasher.finalize()))
}

fn base_result(current: &str, release: &ReleaseInfo, up_to_date: bool) -> Value {
    json!({
        "currentVersion": current,
        "latestVersion": release.version,
        "tag": release.tag,
        "upToDate": up_to_date,
        "installerStarted": false,
        "updated": false,
    })
}

#[cfg(unix)]
fn can_self_replace() -> bool {
    let Ok(exe) = std::env::current_exe() else { return false };
    let Some(dir) = exe.parent() else { return false };
    let probe = dir.join(format!(".agentscript-write-test-{}", std::process::id()));
    match fs::OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(unix)]
fn guidance_message(release: &ReleaseInfo, base: &str, current_exe: &Path) -> String {
    let exe = current_exe.display();
    if let Some(deb_key) = current_deb_key() {
        if let Some(deb) = release.artifacts.get(deb_key) {
            let url = format!("{base}{}", deb.file);
            return format!(
                "当前宿主位于受保护的目录（{exe}），无法自动替换。Debian/Ubuntu 请下载并安装新版本 deb：{url}（例如 sudo apt install ./{}）；Arch/AUR 用户请用 AUR 助手升级。升级后请重新运行 agentscript skill install 刷新 skill。",
                deb.file
            );
        }
    }
    format!(
        "当前宿主所在目录不可写（{exe}），无法自动替换。请用官方 install.sh 重新安装到 ~/.local/bin，或手动替换为新版本 {}。",
        release.tag
    )
}

/// 执行升级流程，返回 `result` 对象；错误以面向用户的中文消息返回（CLI 包成 SYSTEM 错误）。
/// `stop_host` 与 `launch` 由 CLI 注入：前者停止正在运行的守护进程；后者在 Windows 上启动安装器，
/// 在 macOS/Linux 上把已下载的 tar.gz 解压并原子替换当前可执行文件。
pub fn execute(
    opts: &Options,
    stop_host: &dyn Fn() -> Result<(), String>,
    launch: &dyn Fn(&Path) -> Result<(), String>,
) -> Result<Value, String> {
    let base = normalize_base(&opts.download_base)?;
    let agent = build_agent();
    let latest_bytes = get_limited(&agent, &format!("{base}{LATEST_FILE}"), META_LIMIT)?;
    let latest_text = String::from_utf8(latest_bytes)
        .map_err(|_| format!("{LATEST_FILE} 不是 UTF-8 文本"))?;
    let release = parse_latest(&latest_text)?;
    let current = parse_version(HOST_VERSION)
        .ok_or_else(|| format!("当前宿主版本号格式异常：{HOST_VERSION}"))?;
    let latest = parse_version(&release.version)
        .ok_or_else(|| format!("latest.json 的 version 不是三段式版本：{}", release.version))?;
    let newer = compare_versions(&latest, &current) == Ordering::Greater;
    if !newer {
        return Ok(base_result(HOST_VERSION, &release, true));
    }
    if opts.check_only {
        return Ok(base_result(HOST_VERSION, &release, false));
    }

    let Some(key) = current_artifact_key() else {
        return Err(format!(
            "当前平台没有自动升级包；请到 https://github.com/libook/agentscript/releases/latest 手动下载 {}。",
            release.tag
        ));
    };
    let artifact = release.artifacts.get(key).ok_or_else(|| {
        format!(
            "最新发布 {} 缺少当前平台（{key}）的升级包，请到 https://github.com/libook/agentscript/releases/latest 手动下载",
            release.tag
        )
    })?;

    #[cfg(unix)]
    if !can_self_replace() {
        let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("agentscript"));
        return Err(guidance_message(&release, &base, &exe));
    }

    let sums_bytes = get_limited(&agent, &format!("{base}{SUMS_FILE}"), META_LIMIT)?;
    let sums_text = String::from_utf8(sums_bytes)
        .map_err(|_| format!("{SUMS_FILE} 不是 UTF-8 文本"))?;
    let listed = parse_sums(&sums_text, &artifact.file).ok_or_else(|| {
        format!(
            "SHA256SUMS 中找不到 {} 的校验值，已停止，未执行升级",
            artifact.file
        )
    })?;
    if listed != artifact.sha256 {
        return Err(format!(
            "latest.json 与 SHA256SUMS 的 {} 校验值不一致（{} vs {}），已停止，未执行升级",
            artifact.file, artifact.sha256, listed
        ));
    }

    let artifact_url = format!("{base}{}", artifact.file);
    let artifact_path = opts.work_dir.join(&artifact.file);
    if let Some(parent) = artifact_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建临时目录失败（{}）：{e}", parent.display()))?;
    }
    download_to_file(&agent, &artifact_url, &artifact_path, PACKAGE_LIMIT).map_err(|e| {
        let _ = fs::remove_file(&artifact_path);
        e
    })?;

    let verified = (|| -> Result<(), String> {
        let actual = sha256_file(&artifact_path)?;
        if actual != listed {
            return Err(format!(
                "升级包 SHA-256 校验失败：期望 {listed}，实际 {actual}。已删除下载文件，未执行升级。"
            ));
        }
        Ok(())
    })();
    if let Err(err) = verified {
        let _ = fs::remove_file(&artifact_path);
        return Err(err);
    }

    if let Err(err) = stop_host() {
        let _ = fs::remove_file(&artifact_path);
        return Err(err);
    }
    if let Err(err) = launch(&artifact_path) {
        let _ = fs::remove_file(&artifact_path);
        return Err(err);
    }

    if cfg!(windows) {
        Ok(json!({
            "currentVersion": HOST_VERSION,
            "latestVersion": release.version,
            "tag": release.tag,
            "upToDate": false,
            "installerStarted": true,
            "updated": false,
            "note": "安装器已在后台启动（无需交互）。请等待数秒安装完成后重新运行命令；新宿主会在下次调用时自动启动。",
        }))
    } else {
        let _ = fs::remove_file(&artifact_path);
        Ok(json!({
            "currentVersion": HOST_VERSION,
            "latestVersion": release.version,
            "tag": release.tag,
            "upToDate": false,
            "installerStarted": false,
            "updated": true,
            "note": format!("宿主已更新为 {}，下次任意命令会自动启动新宿主。", release.version),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_latest(version: &str) -> String {
        let hash = "a".repeat(64);
        format!(
            r#"{{"schemaVersion":2,"version":"{version}","tag":"v{version}","artifacts":{{"windows-x64":{{"file":"{WINDOWS_INSTALLER_NAME}","sha256":"{hash}"}},"macos-arm64":{{"file":"{MACOS_ARCHIVE_NAME}","sha256":"{hash}"}}}}}}"#
        )
    }

    #[test]
    fn parses_valid_latest_metadata() {
        let info = parse_latest(&valid_latest("0.7.4")).unwrap();
        assert_eq!(info.version, "0.7.4");
        assert_eq!(info.tag, "v0.7.4");
        let win = info.artifacts.get("windows-x64").unwrap();
        assert_eq!(win.file, WINDOWS_INSTALLER_NAME);
        assert_eq!(win.sha256, "a".repeat(64));
        let mac = info.artifacts.get("macos-arm64").unwrap();
        assert_eq!(mac.file, MACOS_ARCHIVE_NAME);
    }

    #[test]
    fn rejects_malformed_latest_metadata() {
        let cases: Vec<(String, &str)> = vec![
            ("not json".to_string(), "不是合法 JSON"),
            (
                r#"{"schemaVersion":1,"version":"0.7.2","tag":"v0.7.2","artifacts":{"windows-x64":{"file":"agentscript-windows-x64-setup.exe","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}}"#.to_string(),
                "schemaVersion",
            ),
            (valid_latest("0.7").to_string(), "三段式"),
            (
                valid_latest("0.7.4").replace("\"version\":\"0.7.4\"", "\"version\":\"0.7.5\""),
                "tag",
            ),
            (
                valid_latest("0.7.4").replace(WINDOWS_INSTALLER_NAME, "../evil.exe"),
                "安全的文件名",
            ),
            (
                r#"{"schemaVersion":2,"version":"0.7.4","tag":"v0.7.4"}"#.to_string(),
                "artifacts",
            ),
            (
                r#"{"schemaVersion":2,"version":"0.7.4","tag":"v0.7.4","artifacts":{}}"#.to_string(),
                "artifacts",
            ),
            (
                valid_latest("0.7.4").replace(&"a".repeat(64), "zz"),
                "sha256",
            ),
            (
                valid_latest("0.7.4").replace("\"file\":\"agentscript-windows-x64-setup.exe\"", "\"file\":\"sub/agentscript.exe\""),
                "安全的文件名",
            ),
        ];
        for (text, expected) in cases {
            if expected.is_empty() {
                assert!(parse_latest(&text).is_ok(), "应能解析：{text}");
                continue;
            }
            let err = parse_latest(&text).unwrap_err();
            assert!(err.contains(expected), "错误信息应包含 {expected}，实际：{err}");
        }
    }

    #[test]
    fn parses_sha256sums_lines() {
        let hash = "0123456789abcdef".repeat(4);
        let text = format!(
            "# comment\r\n{hash}  {WINDOWS_INSTALLER_NAME}\r\n{} *latest.json\r\nshort  {WINDOWS_INSTALLER_NAME}\r\n",
            "f".repeat(64)
        );
        assert_eq!(parse_sums(&text, WINDOWS_INSTALLER_NAME), Some(hash.clone()));
        assert_eq!(parse_sums(&text, "latest.json"), Some("f".repeat(64)));
        assert_eq!(parse_sums(&text, "missing.exe"), None);
        assert_eq!(parse_sums("", WINDOWS_INSTALLER_NAME), None);
    }

    #[test]
    fn compares_semver_three_parts() {
        let v = |s| parse_version(s).unwrap();
        assert_eq!(compare_versions(&v("0.7.2"), &v("0.7.1")), Ordering::Greater);
        assert_eq!(compare_versions(&v("0.7.1"), &v("0.7.1")), Ordering::Equal);
        assert_eq!(compare_versions(&v("0.7.1"), &v("0.10.0")), Ordering::Less);
        assert_eq!(compare_versions(&v("1.0.0"), &v("0.99.99")), Ordering::Greater);
    }

    #[test]
    fn normalizes_download_base_and_rejects_bad_scheme() {
        assert_eq!(
            normalize_base("https://example.com/releases/").unwrap(),
            "https://example.com/releases/"
        );
        assert_eq!(
            normalize_base("http://127.0.0.1:8080/dl").unwrap(),
            "http://127.0.0.1:8080/dl/"
        );
        assert!(normalize_base("ftp://example.com/dl").is_err());
        assert!(normalize_base("example.com").is_err());
    }

    #[test]
    fn sha256_file_matches_known_vector() {
        let dir = std::env::temp_dir().join(format!("agentscript-sha-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("abc.txt");
        fs::write(&file, b"abc").unwrap();
        let hash = sha256_file(&file).unwrap();
        assert_eq!(
            hash,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
