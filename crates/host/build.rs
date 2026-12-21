// 编译期把 skills/agentscript/ 全部文件嵌进宿主二进制（ADR-0027），
// 供 `agentscript skill install` 离线安装/更新 skill。
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn collect(dir: &Path, base: &Path, out: &mut Vec<(String, PathBuf)>) {
    let mut entries: Vec<_> = fs::read_dir(dir)
        .expect("无法读取 skills/agentscript 目录")
        .map(|e| e.expect("无法读取 skills/agentscript 条目"))
        .collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let path = entry.path();
        let file_type = entry.file_type().expect("无法读取条目类型");
        if file_type.is_dir() {
            collect(&path, base, out);
        } else if file_type.is_file() {
            let rel = path
                .strip_prefix(base)
                .expect("相对路径计算失败")
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");
            out.push((rel, path));
        }
    }
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("缺少 CARGO_MANIFEST_DIR"));
    let skill_dir = manifest_dir.join("../../skills/agentscript");
    println!("cargo:rerun-if-changed={}", skill_dir.display());

    let mut files = Vec::new();
    collect(&skill_dir, &skill_dir, &mut files);
    assert!(!files.is_empty(), "skills/agentscript 为空");

    let mut out = String::new();
    out.push_str("// 由 build.rs 自动生成：编译期嵌入 skills/agentscript。\n");
    out.push_str("pub static EMBEDDED_SKILL: &[(&str, &[u8])] = &[\n");
    for (rel, path) in &files {
        println!("cargo:rerun-if-changed={}", path.display());
        let abs = path.to_string_lossy().replace('\\', "/");
        let abs = abs.strip_prefix("//?/").unwrap_or(&abs);
        out.push_str(&format!(
            "    ({:?}, include_bytes!({:?})),\n",
            rel, abs
        ));
    }
    out.push_str("];\n");

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("缺少 OUT_DIR"));
    fs::write(out_dir.join("embedded_skill.rs"), out).expect("写入 embedded_skill.rs 失败");
}
