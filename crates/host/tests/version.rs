// 版本同步护栏（ADR-0019 / ADR-0023 / ADR-0026）：宿主、core、扩展、两份 manifest、根 package.json
// 与锁文件靠同一段三段式版本号发布；改动任何声明版本的文件都要同步改这里与 docs/agents/releasing.md。
use agentscript::protocol::HOST_VERSION;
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

fn read_json(rel: &str) -> Value {
    let path = root().join(rel);
    let text = fs::read_to_string(&path).unwrap_or_else(|e| panic!("读取 {} 失败：{e}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("解析 {} 失败：{e}", path.display()))
}

fn read_json_version(rel: &str) -> String {
    let value = read_json(rel);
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

fn assert_lock_versions(expected: &str) {
    let lock = read_json("package-lock.json");
    let entries = [
        ("package-lock.json 根 version", lock.get("version").and_then(|v| v.as_str())),
        (
            "package-lock.json packages[\"\"].version",
            lock.pointer("/packages//version").and_then(|v| v.as_str()),
        ),
        (
            "package-lock.json packages[\"packages/core\"].version",
            lock.pointer("/packages/packages~1core/version").and_then(|v| v.as_str()),
        ),
        (
            "package-lock.json packages[\"packages/extension\"].version",
            lock.pointer("/packages/packages~1extension/version").and_then(|v| v.as_str()),
        ),
    ];
    for (label, actual) in entries {
        assert_eq!(actual, Some(expected), "{label} 未同步为 {expected}（运行 npm install --package-lock-only --ignore-scripts）");
    }
    let dep = lock
        .pointer("/packages/packages~1extension/dependencies/@agentscript~1core")
        .and_then(|v| v.as_str());
    let expected_range = format!("^{expected}");
    assert_eq!(
        dep,
        Some(expected_range.as_str()),
        "package-lock.json 中扩展对 @agentscript/core 的版本范围未同步为 {expected_range}（运行 npm install --package-lock-only --ignore-scripts）"
    );
}

#[test]
fn host_and_extension_versions_are_synced_and_three_part() {
    let files = [
        ("crates/host/Cargo.toml", cargo_package_version()),
        ("package.json", read_json_version("package.json")),
        ("packages/core/package.json", read_json_version("packages/core/package.json")),
        ("packages/extension/package.json", read_json_version("packages/extension/package.json")),
        (
            "packages/extension/src/manifest.chrome.json",
            read_json_version("packages/extension/src/manifest.chrome.json"),
        ),
        (
            "packages/extension/src/manifest.firefox.json",
            read_json_version("packages/extension/src/manifest.firefox.json"),
        ),
    ];
    for (file, version) in &files {
        assert!(is_semver(version), "{file} 的 version 必须是三段式 X.Y.Z，实际 {version}");
    }
    let (first_file, first) = &files[0];
    for (file, version) in &files[1..] {
        assert_eq!(version, first, "{file} 版本 {version} 与 {first_file} 版本 {first} 不一致");
    }
    assert_eq!(HOST_VERSION, first.as_str(), "宿主运行时读取的版本必须与 Cargo.toml 一致");

    let ext = read_json("packages/extension/package.json");
    let dep = ext
        .pointer("/dependencies/@agentscript~1core")
        .and_then(|v| v.as_str());
    let expected_range = format!("^{first}");
    assert_eq!(
        dep,
        Some(expected_range.as_str()),
        "packages/extension/package.json 对 @agentscript/core 的依赖应为 {expected_range}"
    );

    assert_lock_versions(first);

    // ADR-0027：AUR 打包模板的 pkgver 与 source 中的 tag 也要随发版同步。
    let pkgbuild = fs::read_to_string(root().join("packaging/aur/PKGBUILD")).expect("读取 PKGBUILD 失败");
    assert!(
        pkgbuild.contains(&format!("pkgver={first}")),
        "packaging/aur/PKGBUILD 的 pkgver 未同步为 {first}"
    );
    assert!(
        pkgbuild.contains("/tags/v$pkgver.tar.gz"),
        "packaging/aur/PKGBUILD 的 source tag 应跟随 $pkgver"
    );
    let srcinfo = fs::read_to_string(root().join("packaging/aur/.SRCINFO")).expect("读取 .SRCINFO 失败");
    assert!(
        srcinfo.contains(&format!("pkgver = {first}")) && srcinfo.contains(&format!("/tags/v{first}.tar.gz")),
        "packaging/aur/.SRCINFO 未同步为 {first}"
    );
}
