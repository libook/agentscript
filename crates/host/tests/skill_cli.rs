// `agentscript skill install` 的端到端测试：真实 CLI 二进制 + 临时 HOME，
// 验证内嵌 skill 的安装、幂等、更新与 --force 覆盖规则（ADR-0027）。
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

fn unique_home(tag: &str) -> PathBuf {
    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!(
        "agentscript-skill-cli-{tag}-{}-{n}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("创建临时 HOME 失败");
    dir
}

struct Outcome {
    json: Value,
    code: i32,
}

fn run_skill_cli(home: &Path, args: &[&str]) -> Outcome {
    let state_dir = home.join(".state");
    let mut command = Command::new(env!("CARGO_BIN_EXE_agentscript"));
    command
        .args(args)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("AGENTSCRIPT_STATE_DIR", &state_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().expect("启动 CLI 失败");
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        match child.try_wait().expect("等待 CLI 失败") {
            Some(_) => break,
            None => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    panic!("CLI 超时：{args:?}");
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
    let output = child.wait_with_output().expect("读取 CLI 输出失败");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let json = serde_json::from_str(stdout.trim()).unwrap_or_else(|e| {
        panic!("CLI 输出不是单行 JSON（{e}）：{stdout:?}")
    });
    Outcome {
        json,
        code: output.status.code().unwrap_or(-1),
    }
}

#[test]
fn skill_install_creates_updates_and_refuses_foreign_directory() {
    let home = unique_home("basic");
    let target = home.join(".agents").join("skills").join("agentscript");

    let first = run_skill_cli(&home, &["skill", "install"]);
    assert_eq!(first.code, 0, "{}", first.json);
    assert_eq!(first.json["ok"], true);
    assert_eq!(first.json["result"]["action"], "installed");
    assert_eq!(first.json["result"]["path"], target.display().to_string());
    assert!(first.json["result"]["files"].as_u64().unwrap() >= 5);
    assert!(first.json["result"]["version"].is_string());
    assert!(target.join("SKILL.md").is_file());
    assert!(target.join("scripts/install.sh").is_file());
    assert!(target.join("references/call.md").is_file());
    assert!(!home.join(".state").exists(), "skill 命令不得启动宿主或碰状态目录");

    // 幂等：再次运行为 unchanged
    let second = run_skill_cli(&home, &["skill", "install"]);
    assert_eq!(second.code, 0, "{}", second.json);
    assert_eq!(second.json["result"]["action"], "unchanged");

    // 用户改动后再次运行为 updated，内容恢复为内嵌版本
    let original = fs::read(target.join("SKILL.md")).unwrap();
    fs::write(target.join("SKILL.md"), b"tampered").unwrap();
    fs::write(target.join("stale.txt"), b"old").unwrap();
    let third = run_skill_cli(&home, &["skill", "install"]);
    assert_eq!(third.code, 0, "{}", third.json);
    assert_eq!(third.json["result"]["action"], "updated");
    assert_eq!(fs::read(target.join("SKILL.md")).unwrap(), original);
    assert!(!target.join("stale.txt").exists());

    let _ = fs::remove_dir_all(&home);
}

#[test]
fn skill_install_requires_force_for_foreign_target_and_reports_usage() {
    let home = unique_home("force");
    let target = home.join(".agents").join("skills").join("agentscript");
    fs::create_dir_all(&target).unwrap();
    fs::write(target.join("SKILL.md"), "---\nname: other-skill\n---\n").unwrap();

    let refused = run_skill_cli(&home, &["skill", "install"]);
    assert_eq!(refused.code, 2, "{}", refused.json);
    assert_eq!(refused.json["ok"], false);
    assert_eq!(refused.json["error"]["code"], "SYSTEM");
    let message = refused.json["error"]["message"].as_str().unwrap();
    assert!(message.contains("--force"), "{message}");
    assert!(fs::read_to_string(target.join("SKILL.md")).unwrap().contains("other-skill"));

    let forced = run_skill_cli(&home, &["skill", "install", "--force"]);
    assert_eq!(forced.code, 0, "{}", forced.json);
    assert_eq!(forced.json["result"]["action"], "installed");
    assert!(fs::read_to_string(target.join("SKILL.md")).unwrap().contains("name: agentscript"));

    let usage = run_skill_cli(&home, &["skill"]);
    assert_eq!(usage.code, 2, "{}", usage.json);
    assert_eq!(usage.json["error"]["code"], "SYSTEM");
    assert!(usage.json["error"]["message"].as_str().unwrap().contains("skill install"));

    let extra = run_skill_cli(&home, &["skill", "install", "extra"]);
    assert_eq!(extra.code, 2, "{}", extra.json);

    let _ = fs::remove_dir_all(&home);
}
