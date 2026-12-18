// agentscript upgrade 的端到端测试：本地 mock 下载源（AGENTSCRIPT_DOWNLOAD_BASE）驱动真实 CLI，
// 注入式 stop/launch 覆盖成功路径；所有用例都不真正启动安装器、不拉起宿主。
use agentscript::protocol::HOST_VERSION;
use agentscript::upgrade::{self, Options, INSTALLER_NAME};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn latest_json(version: &str, sha256: &str) -> Vec<u8> {
    json!({
        "schemaVersion": 1,
        "version": version,
        "tag": format!("v{version}"),
        "assets": {"windows-x64": {"installer": INSTALLER_NAME, "sha256": sha256}},
    })
    .to_string()
    .into_bytes()
}

fn sums_text(entries: &[(&str, &str)]) -> Vec<u8> {
    let text: String = entries
        .iter()
        .map(|(name, hash)| format!("{hash}  {name}\n"))
        .collect();
    text.into_bytes()
}

fn start_server(routes: HashMap<String, Vec<u8>>) -> String {
    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("绑定 mock 下载源失败");
    let port = listener.local_addr().expect("读取 mock 端口失败").port();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let mut request = Vec::new();
            let mut chunk = [0u8; 2048];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                match stream.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => request.extend_from_slice(&chunk[..n]),
                }
            }
            let head = String::from_utf8_lossy(&request);
            let path = head
                .lines()
                .next()
                .and_then(|line| line.split_whitespace().nth(1))
                .unwrap_or("/")
                .to_string();
            let (status, body) = match routes.get(&path) {
                Some(body) => ("200 OK", body.clone()),
                None => ("404 Not Found", b"not found".to_vec()),
            };
            let header = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(&body);
            let _ = stream.flush();
        }
    });
    format!("http://127.0.0.1:{port}")
}

fn routes_for(version: &str, installer_bytes: &[u8]) -> HashMap<String, Vec<u8>> {
    let hash = sha256_hex(installer_bytes);
    let mut routes = HashMap::new();
    routes.insert("/latest.json".to_string(), latest_json(version, &hash));
    routes.insert(
        "/SHA256SUMS".to_string(),
        sums_text(&[(INSTALLER_NAME, &hash)]),
    );
    routes.insert(
        format!("/{INSTALLER_NAME}"),
        installer_bytes.to_vec(),
    );
    routes
}

fn unique_dir(tag: &str) -> PathBuf {
    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!(
        "agentscript-upgrade-test-{tag}-{}-{n}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("创建测试目录失败");
    dir
}

fn free_port() -> u16 {
    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("申请空闲端口失败");
    listener.local_addr().expect("读取本地地址失败").port()
}

struct CliOutcome {
    json: Value,
    code: i32,
    stderr: String,
}

fn run_cli(args: &[&str], state_dir: &PathBuf, port: u16, download_base: &str) -> CliOutcome {
    let mut command = Command::new(env!("CARGO_BIN_EXE_agentscript"));
    command
        .args(args)
        .env("AGENTSCRIPT_STATE_DIR", state_dir)
        .env("AGENTSCRIPT_PORT", port.to_string())
        .env("AGENTSCRIPT_DOWNLOAD_BASE", download_base)
        .env("NO_PROXY", "127.0.0.1,localhost")
        .env("no_proxy", "127.0.0.1,localhost")
        .env_remove("HTTP_PROXY")
        .env_remove("HTTPS_PROXY")
        .env_remove("ALL_PROXY")
        .env_remove("http_proxy")
        .env_remove("https_proxy")
        .env_remove("all_proxy")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().expect("启动 CLI 失败");
    let deadline = Instant::now() + Duration::from_secs(30);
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
        panic!("CLI 输出不是单行 JSON（{e}）：{stdout:?}");
    });
    CliOutcome {
        json,
        code: output.status.code().unwrap_or(-1),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    }
}

fn daemon_pid_alive(state_dir: &PathBuf) -> bool {    let Ok(text) = fs::read_to_string(state_dir.join("daemon.pid")) else {
        return false;
    };
    let Ok(pid) = text.trim().parse::<u32>() else {
        return false;
    };
    #[cfg(windows)]
    {
        let out = Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output();
        match out {
            Ok(out) => String::from_utf8_lossy(&out.stdout).contains(&pid.to_string()),
            Err(_) => false,
        }
    }
    #[cfg(not(windows))]
    {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
}

#[test]
fn cli_upgrade_check_and_error_paths_do_not_start_host_or_launch_installer() {
    let state_dir = unique_dir("state");
    let port = free_port();

    // 同版本：--check 与不带参数都返回 upToDate；不拉起宿主（upgrade 不得自动启动）
    let same_server = start_server(routes_for(HOST_VERSION, b"same-installer"));
    // 尾部斜杠不应影响地址拼接
    let base = format!("{}/", same_server);
    for args in [vec!["upgrade", "--check"], vec!["upgrade"]] {
        let out = run_cli(&args, &state_dir, port, &base);
        assert_eq!(out.code, 0, "{:?} -> {}", args, out.json);
        assert_eq!(out.stderr, "");
        assert_eq!(out.json["ok"], true);
        assert_eq!(out.json["result"]["currentVersion"], HOST_VERSION);
        assert_eq!(out.json["result"]["latestVersion"], HOST_VERSION);
        assert_eq!(out.json["result"]["tag"], format!("v{HOST_VERSION}"));
        assert_eq!(out.json["result"]["upToDate"], true);
        assert_eq!(out.json["result"]["installerStarted"], false);
        assert!(out.json["result"].get("note").is_none());
        assert!(!state_dir.join("daemon.pid").exists(), "upgrade 不得拉起宿主");
    }

    // 有新版本（9.9.9 保证大于当前版本）：--check 只返回信息，不下载安装器、不启动安装器
    let newer_server = start_server(routes_for("9.9.9", b"new-installer"));
    let check = run_cli(&["upgrade", "--check"], &state_dir, port, &newer_server);
    assert_eq!(check.code, 0, "{}", check.json);
    assert_eq!(check.json["result"]["currentVersion"], HOST_VERSION);
    assert_eq!(check.json["result"]["latestVersion"], "9.9.9");
    assert_eq!(check.json["result"]["tag"], "v9.9.9");
    assert_eq!(check.json["result"]["upToDate"], false);
    assert_eq!(check.json["result"]["installerStarted"], false);
    assert!(!state_dir.join("daemon.pid").exists(), "upgrade --check 不得拉起宿主");

    // 校验和不匹配：下载后校验失败，退出码 2（SYSTEM），不启动安装器
    let expected = sha256_hex(b"expected-installer");
    let mut mismatch_routes = HashMap::new();
    mismatch_routes.insert("/latest.json".to_string(), latest_json("9.9.9", &expected));
    mismatch_routes.insert(
        "/SHA256SUMS".to_string(),
        sums_text(&[(INSTALLER_NAME, &expected)]),
    );
    mismatch_routes.insert(
        format!("/{INSTALLER_NAME}"),
        b"tampered-installer".to_vec(),
    );
    let mismatch_server = start_server(mismatch_routes);
    let mismatch = run_cli(&["upgrade"], &state_dir, port, &mismatch_server);
    assert_eq!(mismatch.code, 2, "{}", mismatch.json);
    assert_eq!(mismatch.stderr, "");
    assert_eq!(mismatch.json["ok"], false);
    assert_eq!(mismatch.json["error"]["code"], "SYSTEM");
    let message = mismatch.json["error"]["message"].as_str().unwrap();
    assert!(message.contains("SHA-256 校验失败"), "{message}");
    assert!(message.contains("未运行安装器"), "{message}");

    // latest.json 与 SHA256SUMS 不一致：同样在启动安装器前拒绝
    let mut disagree_routes = HashMap::new();
    disagree_routes.insert("/latest.json".to_string(), latest_json("9.9.9", &expected));
    disagree_routes.insert(
        "/SHA256SUMS".to_string(),
        sums_text(&[(INSTALLER_NAME, &sha256_hex(b"other"))]),
    );
    disagree_routes.insert(format!("/{INSTALLER_NAME}"), b"whatever".to_vec());
    let disagree_server = start_server(disagree_routes);
    let disagree = run_cli(&["upgrade"], &state_dir, port, &disagree_server);
    assert_eq!(disagree.code, 2, "{}", disagree.json);
    let message = disagree.json["error"]["message"].as_str().unwrap();
    assert!(message.contains("不一致"), "{message}");

    // SHA256SUMS 缺少安装器条目
    let mut missing_sums_routes = HashMap::new();
    missing_sums_routes.insert("/latest.json".to_string(), latest_json("9.9.9", &expected));
    missing_sums_routes.insert(
        "/SHA256SUMS".to_string(),
        sums_text(&[("latest.json", &expected)]),
    );
    missing_sums_routes.insert(format!("/{INSTALLER_NAME}"), b"whatever".to_vec());
    let missing_sums_server = start_server(missing_sums_routes);
    let missing_sums = run_cli(&["upgrade"], &state_dir, port, &missing_sums_server);
    assert_eq!(missing_sums.code, 2, "{}", missing_sums.json);
    let message = missing_sums.json["error"]["message"].as_str().unwrap();
    assert!(message.contains("找不到"), "{message}");

    // 下载源缺 latest.json（404）
    let empty_server = start_server(HashMap::new());
    let missing_meta = run_cli(&["upgrade", "--check"], &state_dir, port, &empty_server);
    assert_eq!(missing_meta.code, 2, "{}", missing_meta.json);
    assert_eq!(missing_meta.json["error"]["code"], "SYSTEM");
    let message = missing_meta.json["error"]["message"].as_str().unwrap();
    assert!(message.contains("latest.json"), "{message}");

    // 元数据不合法：schemaVersion 不受支持
    let mut bad_meta_routes = HashMap::new();
    bad_meta_routes.insert(
        "/latest.json".to_string(),
        br#"{"schemaVersion":2,"version":"9.9.9","tag":"v9.9.9"}"#.to_vec(),
    );
    let bad_meta_server = start_server(bad_meta_routes);
    let bad_meta = run_cli(&["upgrade", "--check"], &state_dir, port, &bad_meta_server);
    assert_eq!(bad_meta.code, 2, "{}", bad_meta.json);
    let message = bad_meta.json["error"]["message"].as_str().unwrap();
    assert!(message.contains("schemaVersion"), "{message}");

    // 下载基地址非法
    let bad_base = run_cli(&["upgrade", "--check"], &state_dir, port, "ftp://example.com/");
    assert_eq!(bad_base.code, 2, "{}", bad_base.json);
    let message = bad_base.json["error"]["message"].as_str().unwrap();
    assert!(message.contains("http:// 或 https://"), "{message}");

    // 多余位置参数是用法错误
    let usage = run_cli(&["upgrade", "extra"], &state_dir, port, &newer_server);
    assert_eq!(usage.code, 2, "{}", usage.json);
    assert_eq!(usage.json["error"]["code"], "SYSTEM");
    assert!(!state_dir.join("daemon.pid").exists());

    let _ = fs::remove_dir_all(&state_dir);
}

#[test]
fn cli_upgrade_stops_running_daemon_and_reports_launch_failure_for_non_executable() {
    // 先拉起宿主，再用合法元数据 + 非可执行安装器（文本字节）跑 upgrade：
    // 流程会先停宿主、再尝试启动安装器；Windows 上 CreateProcess 拒绝非 PE 文件，报「启动安装器失败」。
    let state_dir = unique_dir("state-running");
    let port = free_port();
    let list = run_cli(&["list"], &state_dir, port, "http://127.0.0.1:1/");
    assert_eq!(list.code, 0, "{}", list.json);
    assert!(daemon_pid_alive(&state_dir), "宿主应已启动");

    let server = start_server(routes_for("9.9.9", b"this is not a windows executable"));
    let out = run_cli(&["upgrade"], &state_dir, port, &server);
    assert_eq!(out.code, 2, "{}", out.json);
    assert_eq!(out.json["ok"], false);
    assert_eq!(out.json["error"]["code"], "SYSTEM");
    let message = out.json["error"]["message"].as_str().unwrap();
    assert!(message.contains("启动安装器失败"), "{message}");
    // 升级失败前宿主已被优雅停止，且不会重新拉起
    let deadline = Instant::now() + Duration::from_secs(3);
    while daemon_pid_alive(&state_dir) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(!daemon_pid_alive(&state_dir), "升级流程应已停止旧宿主");
    let _ = fs::remove_dir_all(&state_dir);
}

#[test]
fn execute_with_injected_stop_and_launch_runs_full_verification_chain() {
    let work_dir = unique_dir("work");
    let installer_bytes = b"verified-installer-payload";
    let server = start_server(routes_for("9.9.9", installer_bytes));

    let stop_calls = Arc::new(AtomicUsize::new(0));
    let launch_calls = Arc::new(AtomicUsize::new(0));
    let captured: Arc<std::sync::Mutex<Option<(PathBuf, Vec<u8>)>>> = Arc::new(std::sync::Mutex::new(None));

    let opts = Options {
        download_base: server.clone(),
        check_only: false,
        work_dir: work_dir.clone(),
    };
    let stop_host = {
        let stop_calls = stop_calls.clone();
        move || {
            stop_calls.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    };
    let launch = {
        let launch_calls = launch_calls.clone();
        let captured = captured.clone();
        move |path: &std::path::Path| {
            launch_calls.fetch_add(1, Ordering::SeqCst);
            let bytes = fs::read(path).map_err(|e| e.to_string())?;
            *captured.lock().unwrap() = Some((path.to_path_buf(), bytes));
            Ok(())
        }
    };
    let result = upgrade::execute(&opts, &stop_host, &launch).expect("升级流程应成功");
    assert_eq!(stop_calls.load(Ordering::SeqCst), 1);
    assert_eq!(launch_calls.load(Ordering::SeqCst), 1);
    assert_eq!(result["currentVersion"], HOST_VERSION);
    assert_eq!(result["latestVersion"], "9.9.9");
    assert_eq!(result["tag"], "v9.9.9");
    assert_eq!(result["upToDate"], false);
    assert_eq!(result["installerStarted"], true);
    assert!(result["note"].as_str().unwrap().contains("安装器"));
    let (path, bytes) = captured.lock().unwrap().clone().expect("未捕获到安装器路径");
    assert_eq!(path, work_dir.join(INSTALLER_NAME));
    assert_eq!(bytes, installer_bytes);

    // check_only：只返回可升级信息，不下载安装器文件、不调用 stop/launch
    let check_work = unique_dir("work-check");
    let opts_check = Options {
        download_base: server.clone(),
        check_only: true,
        work_dir: check_work.clone(),
    };
    let never = |_p: &std::path::Path| -> Result<(), String> {
        panic!("check 模式不应调用 launch");
    };
    let never_stop = || -> Result<(), String> { panic!("check 模式不应调用 stop") };
    let checked = upgrade::execute(&opts_check, &never_stop, &never).expect("check 应成功");
    assert_eq!(checked["upToDate"], false);
    assert_eq!(checked["installerStarted"], false);
    assert!(!check_work.join(INSTALLER_NAME).exists(), "check 不应下载安装器");

    // 本地版本已是最新：不调用 stop/launch
    let same_work = unique_dir("work-same");
    let same_server = start_server(routes_for(HOST_VERSION, b"same"));
    let opts_same = Options {
        download_base: same_server,
        check_only: false,
        work_dir: same_work.clone(),
    };
    let same = upgrade::execute(&opts_same, &never_stop, &never).expect("同版本应成功");
    assert_eq!(same["upToDate"], true);
    assert_eq!(same["installerStarted"], false);

    // stop_host 失败：流程中止、不启动安装器、清理已下载文件
    let stop_fail_work = unique_dir("work-stop-fail");
    let opts_stop_fail = Options {
        download_base: server.clone(),
        check_only: false,
        work_dir: stop_fail_work.clone(),
    };
    let fail_stop = || -> Result<(), String> { Err("模拟停止失败".to_string()) };
    let err = upgrade::execute(&opts_stop_fail, &fail_stop, &never).unwrap_err();
    assert!(err.contains("模拟停止失败"), "{err}");
    assert!(!stop_fail_work.join(INSTALLER_NAME).exists(), "失败后应清理安装器");

    // 启动安装器失败：返回错误并清理
    let launch_fail_work = unique_dir("work-launch-fail");
    let opts_launch_fail = Options {
        download_base: server,
        check_only: false,
        work_dir: launch_fail_work.clone(),
    };
    let ok_stop = || -> Result<(), String> { Ok(()) };
    let fail_launch = |_p: &std::path::Path| -> Result<(), String> { Err("模拟启动失败".to_string()) };
    let err = upgrade::execute(&opts_launch_fail, &ok_stop, &fail_launch).unwrap_err();
    assert!(err.contains("模拟启动失败"), "{err}");
    assert!(!launch_fail_work.join(INSTALLER_NAME).exists(), "失败后应清理安装器");

    // 非 http(s) 下载基地址在 Options 之外还会被 execute 再次校验
    let bad_opts = Options {
        download_base: "ftp://example.com".to_string(),
        check_only: true,
        work_dir: work_dir.clone(),
    };
    assert!(upgrade::execute(&bad_opts, &ok_stop, &never).is_err());

    let _ = fs::remove_dir_all(&work_dir);
    let _ = fs::remove_dir_all(&check_work);
    let _ = fs::remove_dir_all(&same_work);
    let _ = fs::remove_dir_all(&stop_fail_work);
    let _ = fs::remove_dir_all(&launch_fail_work);
}
