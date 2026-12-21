// `agentscript skill install`：把编译期嵌入的 skills/agentscript 安装/更新到
// ~/.agents/skills/agentscript（ADR-0027）。
// 目标目录不存在则写入；已存在且是 AgentScript skill（SKILL.md 声明 name: agentscript）
// 则整体替换为当前宿主内嵌版本；其它内容拒绝覆盖，除非 --force。
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

include!(concat!(env!("OUT_DIR"), "/embedded_skill.rs"));

const MANAGED_NAME: &str = "agentscript";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    pub path: PathBuf,
    pub action: &'static str,
    pub files: usize,
    pub version: Option<String>,
}

/// 默认技能目录：`$HOME/.agents/skills/agentscript`（Windows 用 USERPROFILE）。
pub fn default_skill_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .or_else(|| {
            #[cfg(windows)]
            {
                std::env::var_os("USERPROFILE").filter(|v| !v.is_empty())
            }
            #[cfg(not(windows))]
            {
                None
            }
        })?;
    Some(PathBuf::from(home).join(".agents").join("skills").join(MANAGED_NAME))
}

pub fn skill_version() -> Option<String> {
    let skill_md = EMBEDDED_SKILL
        .iter()
        .find(|(rel, _)| *rel == "SKILL.md")
        .map(|(_, bytes)| *bytes)?;
    parse_version_from_skill_md(skill_md)
}

fn parse_version_from_skill_md(bytes: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(bytes).ok()?;
    let mut in_metadata = false;
    for line in text.lines() {
        if line.trim_end() == "metadata:" {
            in_metadata = true;
            continue;
        }
        if in_metadata {
            if !line.starts_with(' ') && !line.starts_with('\t') {
                break;
            }
            if let Some(rest) = line.trim().strip_prefix("version:") {
                let v = rest.trim().trim_matches('"').trim_matches('\'');
                if !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

fn is_managed_skill(dir: &Path) -> bool {
    let skill_md = dir.join("SKILL.md");
    if let Ok(text) = fs::read_to_string(skill_md) {
        if text.starts_with("---") {
            let mut lines = text.lines();
            if lines.next().map(str::trim) == Some("---") {
                for line in lines {
                    let trimmed = line.trim();
                    if trimmed == "---" {
                        break;
                    }
                    if let Some(value) = trimmed.strip_prefix("name:") {
                        if value.trim().trim_matches('"').trim_matches('\'') == MANAGED_NAME {
                            return true;
                        }
                        break;
                    }
                }
            }
        }
    }
    // SKILL.md 被改坏或缺失时，目录里仍有 AgentScript skill 的标志性文件也按托管副本处理。
    ["scripts/agentscript.sh", "scripts/agentscript.ps1", "references/call.md"]
        .iter()
        .any(|rel| dir.join(rel).is_file())
}

fn collect_existing_files(dir: &Path, base: &Path, out: &mut Vec<String>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_dir() {
            collect_existing_files(&path, base, out);
        } else if ft.is_file() {
            if let Ok(rel) = path.strip_prefix(base) {
                let rel = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                out.push(rel);
            }
        }
    }
}

fn is_unchanged(target: &Path) -> bool {
    let mut existing = Vec::new();
    collect_existing_files(target, target, &mut existing);
    existing.sort();
    let mut expected: Vec<&str> = EMBEDDED_SKILL.iter().map(|(rel, _)| *rel).collect();
    expected.sort();
    if existing.len() != expected.len() {
        return false;
    }
    for (have, want) in existing.iter().zip(expected.iter()) {
        if have != want {
            return false;
        }
        let Ok(bytes) = fs::read(target.join(have)) else { return false };
        let Some((_, embedded)) = EMBEDDED_SKILL.iter().find(|(rel, _)| rel == want) else {
            return false;
        };
        if bytes != *embedded {
            return false;
        }
    }
    true
}

fn write_skill_tree(dest: &Path) -> Result<(), String> {
    for (rel, bytes) in EMBEDDED_SKILL {
        let path = dest.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建目录失败（{}）：{e}", parent.display()))?;
        }
        fs::write(&path, bytes)
            .map_err(|e| format!("写入文件失败（{}）：{e}", path.display()))?;
        #[cfg(unix)]
        if rel.ends_with(".sh") {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o755));
        }
    }
    Ok(())
}

/// 安装/更新 skill 到指定目录。`force` 为 true 时允许覆盖非 AgentScript 内容。
pub fn install_skill_at(target: &Path, force: bool) -> Result<Outcome, String> {
    let files = EMBEDDED_SKILL.len();
    let version = skill_version();

    match fs::metadata(target) {
        Ok(meta) if meta.is_dir() => {
            let managed = is_managed_skill(target);
            if !managed && !force {
                return Err(format!(
                    "目标目录已存在且不是 AgentScript skill：{}。为避免覆盖你的文件，未做修改；确认要覆盖请加 --force",
                    target.display()
                ));
            }
            if managed && is_unchanged(target) {
                return Ok(Outcome {
                    path: target.to_path_buf(),
                    action: "unchanged",
                    files,
                    version,
                });
            }
            let parent = target.parent().ok_or_else(|| "技能目录缺少父目录".to_string())?;
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建目录失败（{}）：{e}", parent.display()))?;
            let name = target
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| MANAGED_NAME.to_string());
            let tmp = parent.join(format!(".{name}.tmp-{}", std::process::id()));
            if tmp.exists() {
                let _ = fs::remove_dir_all(&tmp);
                let _ = fs::remove_file(&tmp);
            }
            if let Err(err) = write_skill_tree(&tmp) {
                let _ = fs::remove_dir_all(&tmp);
                return Err(err);
            }
            fs::remove_dir_all(target)
                .map_err(|e| format!("清理旧技能目录失败（{}）：{e}", target.display()))?;
            if let Err(e) = fs::rename(&tmp, target) {
                let _ = fs::remove_dir_all(&tmp);
                return Err(format!("替换技能目录失败（{}）：{e}", target.display()));
            }
            Ok(Outcome {
                path: target.to_path_buf(),
                action: if managed { "updated" } else { "installed" },
                files,
                version,
            })
        }
        Ok(_) => {
            if !force {
                return Err(format!(
                    "目标路径已存在且不是目录：{}；确认要覆盖请加 --force",
                    target.display()
                ));
            }
            let parent = target.parent().ok_or_else(|| "技能目录缺少父目录".to_string())?;
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建目录失败（{}）：{e}", parent.display()))?;
            fs::remove_file(target)
                .map_err(|e| format!("删除旧文件失败（{}）：{e}", target.display()))?;
            fs::create_dir_all(target)
                .map_err(|e| format!("创建目录失败（{}）：{e}", target.display()))?;
            write_skill_tree(target)?;
            Ok(Outcome {
                path: target.to_path_buf(),
                action: "installed",
                files,
                version,
            })
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("创建目录失败（{}）：{e}", parent.display()))?;
            }
            write_skill_tree(target)?;
            Ok(Outcome {
                path: target.to_path_buf(),
                action: "installed",
                files,
                version,
            })
        }
        Err(e) => Err(format!("检查技能目录失败（{}）：{e}", target.display())),
    }
}

/// 供 `upgrade` 使用：仅当默认技能目录已存在且是 AgentScript skill 时刷新为内嵌版本。
/// 返回是否更新了 skill；目录不存在或不是本 skill 时返回 false（不新建、不报错）。
pub fn refresh_existing_skill() -> Result<bool, String> {
    let Some(dir) = default_skill_dir() else { return Ok(false) };
    if !dir.is_dir() || !is_managed_skill(&dir) {
        return Ok(false);
    }
    let outcome = install_skill_at(&dir, false)?;
    Ok(outcome.action != "unchanged")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn temp_dir(tag: &str) -> PathBuf {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "agentscript-skill-test-{tag}-{}-{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn embedded_skill_contains_expected_files() {
        let rels: Vec<&str> = EMBEDDED_SKILL.iter().map(|(r, _)| *r).collect();
        assert!(rels.contains(&"SKILL.md"), "{rels:?}");
        assert!(rels.contains(&"references/call.md"), "{rels:?}");
        assert!(rels.contains(&"scripts/agentscript.sh"), "{rels:?}");
        assert!(rels.contains(&"scripts/agentscript.ps1"), "{rels:?}");
        assert!(rels.contains(&"scripts/install.sh"), "{rels:?}");
        assert!(rels.contains(&"scripts/install.ps1"), "{rels:?}");
        assert!(skill_version().is_some(), "SKILL.md 应带 metadata.version");
    }

    #[test]
    fn installs_into_missing_directory_and_is_idempotent() {
        let base = temp_dir("fresh");
        let target = base.join(".agents/skills/agentscript");
        let first = install_skill_at(&target, false).unwrap();
        assert_eq!(first.action, "installed");
        assert_eq!(first.files, EMBEDDED_SKILL.len());
        assert!(target.join("SKILL.md").is_file());
        assert!(target.join("scripts/install.sh").is_file());

        let second = install_skill_at(&target, false).unwrap();
        assert_eq!(second.action, "unchanged");

        // 改动文件后再次安装 → updated，内容恢复为内嵌版本
        fs::write(target.join("SKILL.md"), "tampered").unwrap();
        let third = install_skill_at(&target, false).unwrap();
        assert_eq!(third.action, "updated");
        assert_eq!(
            fs::read(target.join("SKILL.md")).unwrap(),
            EMBEDDED_SKILL
                .iter()
                .find(|(r, _)| *r == "SKILL.md")
                .unwrap()
                .1
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn refuses_to_overwrite_foreign_directory_unless_forced() {
        let base = temp_dir("foreign");
        let target = base.join("agentscript");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("SKILL.md"), "---\nname: other-skill\n---\n").unwrap();
        let err = install_skill_at(&target, false).unwrap_err();
        assert!(err.contains("--force"), "{err}");
        // 拒绝后原内容保留
        assert!(fs::read_to_string(target.join("SKILL.md")).unwrap().contains("other-skill"));

        let forced = install_skill_at(&target, true).unwrap();
        assert_eq!(forced.action, "installed");
        assert!(fs::read_to_string(target.join("SKILL.md"))
            .unwrap()
            .contains("name: agentscript"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn replaces_extra_files_in_managed_directory() {
        let base = temp_dir("extra");
        let target = base.join("agentscript");
        install_skill_at(&target, false).unwrap();
        fs::write(target.join("stale.txt"), "old").unwrap();
        let out = install_skill_at(&target, false).unwrap();
        assert_eq!(out.action, "updated");
        assert!(!target.join("stale.txt").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn parses_version_from_skill_md() {
        let v = parse_version_from_skill_md(b"---\nname: agentscript\nmetadata:\n  author: x\n  version: 1.4.0\n---\n");
        assert_eq!(v.as_deref(), Some("1.4.0"));
        assert_eq!(parse_version_from_skill_md(b"no frontmatter"), None);
    }
}
