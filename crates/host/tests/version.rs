// 版本同步护栏（ADR-0019 / ADR-0023）：宿主与扩展靠三段式版本号的主/次版本判定兼容，
// Cargo.toml、扩展 package.json、两份 manifest 与根 package.json 必须一致，否则发布后互拒。
use agentscript_host::protocol::HOST_VERSION;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("无法定位仓库根目录")
        .to_path_buf()
}

fn read_json_version(rel: &str) -> String {
    let path = root().join(rel);
    let text = fs::read_to_string(&path).unwrap_or_else(|e| panic!("读取 {} 失败：{e}", path.display()));
    let value: Value =
        serde_json::from_str(&text).unwrap_or_else(|e| panic!("解析 {} 失败：{e}", path.display()));
    value
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or_else(|| panic!("{rel} 缺少 version"))
        .to_string()
}

fn cargo_package_version() -> String {
    let path = root().join("crates/host/Cargo.toml");
    let text = fs::read_to_string(&path).unwrap_or_else(|e| panic!("读取 {} 失败：{e}", path.display()));
    let mut in_package = false;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_package = line == "[package]";
            continue;
        }
        if !in_package {
            continue;
        }
        if let Some(rest) = line.strip_prefix("version") {
            if let Some(rest) = rest.trim_start().strip_prefix('=') {
                return rest.trim().trim_matches('"').to_string();
            }
        }
    }
    panic!("crates/host/Cargo.toml 缺少 [package].version");
}

fn is_semver(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

#[test]
fn host_and_extension_versions_are_synced_and_three_part() {
    let files = [
        ("crates/host/Cargo.toml", cargo_package_version()),
        ("packages/extension/package.json", read_json_version("packages/extension/package.json")),
        (
            "packages/extension/src/manifest.chrome.json",
            read_json_version("packages/extension/src/manifest.chrome.json"),
        ),
        (
            "packages/extension/src/manifest.firefox.json",
            read_json_version("packages/extension/src/manifest.firefox.json"),
        ),
        ("package.json", read_json_version("package.json")),
    ];
    for (file, version) in &files {
        assert!(is_semver(version), "{file} 的 version 必须是三段式 X.Y.Z，实际 {version}");
    }
    let (first_file, first) = &files[0];
    for (file, version) in &files[1..] {
        assert_eq!(version, first, "{file} 版本 {version} 与 {first_file} 版本 {first} 不一致");
    }
    assert_eq!(HOST_VERSION, first.as_str(), "宿主运行时读取的版本必须与 Cargo.toml 一致");
}
