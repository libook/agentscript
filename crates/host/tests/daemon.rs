// 由 packages/host/test/daemon.test.js 与 channel.test.js 移植的行为测试（ADR-0022）。
mod common;

use agentscript::daemon::CaptureQuery;
use agentscript::protocol::HOST_VERSION;
use common::*;
use serde_json::{json, Value};

const EXT_ORIGIN: &str = common::EXT_ORIGIN;

fn err_code(r: &agentscript::state::ApiResult) -> &str {
    match r {
        Ok(v) => panic!("期望失败，实际成功：{v}"),
        Err(e) => &e.code,
    }
}

fn err_message(r: &agentscript::state::ApiResult) -> &str {
    match r {
        Ok(v) => panic!("期望失败，实际成功：{v}"),
        Err(e) => &e.message,
    }
}

// ---- 配对与通道 ----

#[tokio::test]
async fn rejects_non_extension_origin() {
    let daemon = start_daemon().await;
    let result = open_ws(daemon.port(), "https://evil.example.com").await;
    assert!(result.is_err(), "非扩展 Origin 的握手应被拒绝");
    daemon.close().await;
}

#[tokio::test]
async fn unauthenticated_connection_can_only_pair() {
    let daemon = start_daemon().await;
    let ws = open_ws(daemon.port(), EXT_ORIGIN).await.unwrap();
    ws.send(json!({"type": "run", "name": "x", "params": {}}));
    let reply = ws.next().await;
    assert_eq!(reply["type"], "error");
    assert_eq!(reply["code"], "UNAUTHORIZED");
    daemon.close().await;
}

#[tokio::test]
async fn full_pair_flow() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;
    assert_eq!(paired.name, "chrome");
    let status = daemon.status().await;
    assert_eq!(status.len(), 1);
    assert_eq!(status[0]["online"], true);
    daemon.close().await;
}

#[tokio::test]
async fn token_without_page_confirmation_is_rejected() {
    let daemon = start_daemon().await;
    let token = daemon.create_pair_token().await;
    let ws = open_ws(daemon.port(), EXT_ORIGIN).await.unwrap();
    ws.send(json!({"type": "pair", "token": token, "browser": "chrome"}));
    assert_eq!(ws.next().await["type"], "pair_rejected");
    daemon.close().await;
}

// ---- 能力查询与调用 ----

#[tokio::test]
async fn list_returns_online_capabilities() {
    let daemon = start_daemon().await;
    let _paired = paired_default(&daemon).await;
    let caps = daemon.list_capabilities(false).await;
    assert_eq!(caps.len(), 1);
    assert_eq!(caps[0]["name"], "get-item");
    assert_eq!(caps[0]["executor"], "chrome");
    daemon.close().await;
}

#[tokio::test]
async fn run_returns_result() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;
    let run_p = spawn_run(&daemon, "get-item", json!({"id": "a1"}), None);
    let invoke = paired.ws.next().await;
    assert_eq!(invoke["type"], "invoke");
    assert_eq!(invoke["capability"], "/get-item"); // 无命名空间的短名，标识前缀留空
    paired
        .ws
        .send(json!({"type": "result", "id": invoke["id"], "result": {"title": "hello"}}));
    let r = run_p.await.unwrap();
    assert_eq!(r.unwrap(), json!({"title": "hello"}));
    daemon.close().await;
}

#[tokio::test]
async fn run_missing_capability_and_ambiguous_executors() {
    let daemon = start_daemon().await;
    let _chrome = paired_executor(&daemon, PairedOptions { name: "chrome".into(), browser: "chrome".into(), ..Default::default() }).await;
    let missing = daemon.run_capability("nope", json!({}), None).await;
    assert_eq!(err_code(&missing), "CAPABILITY_NOT_FOUND");
    let firefox = paired_executor(&daemon, PairedOptions { name: "firefox".into(), browser: "firefox".into(), ..Default::default() }).await;
    let ok_p = spawn_run(&daemon, "get-item", json!({"id": "x"}), Some("firefox"));
    let amb = daemon.run_capability("get-item", json!({"id": "x"}), None).await;
    assert_eq!(err_code(&amb), "AMBIGUOUS_CAPABILITY");
    let invoke = firefox.ws.next().await;
    assert_eq!(invoke["type"], "invoke");
    firefox.ws.send(json!({"type": "result", "id": invoke["id"], "result": 1}));
    assert!(ok_p.await.unwrap().is_ok());
    daemon.close().await;
}

#[tokio::test]
async fn run_executor_error_and_oversized_result() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;
    let p1 = spawn_run(&daemon, "get-item", json!({"id": "a"}), None);
    let inv1 = paired.ws.next().await;
    paired.ws.send(json!({
        "type": "invoke_error", "id": inv1["id"], "code": "URL_MISMATCH", "message": "跳到登录页"
    }));
    assert_eq!(err_code(&p1.await.unwrap()), "URL_MISMATCH");
    let p2 = spawn_run(&daemon, "get-item", json!({"id": "a"}), None);
    let inv2 = paired.ws.next().await;
    paired.ws.send(json!({
        "type": "result", "id": inv2["id"], "result": "x".repeat(1024 * 1024 + 1)
    }));
    assert_eq!(err_code(&p2.await.unwrap()), "RESULT_TOO_LARGE");
    daemon.close().await;
}

#[tokio::test]
async fn paired_executors_listed_offline_after_restart() {
    let dir = temp_dir("agentscript");
    let now = agentscript::util::iso_now();
    std::fs::write(
        dir.join("credentials.json"),
        serde_json::to_string(&json!({
            "tok-chrome": {"name": "chrome", "browser": "chrome", "createdAt": now},
            "tok-firefox": {"name": "firefox", "browser": "firefox", "createdAt": now},
        }))
        .unwrap(),
    )
    .unwrap();
    let daemon = start_daemon_with(0, Some(dir.clone()), 10_000, 5000).await;
    let status = daemon.status().await;
    assert_eq!(status.len(), 2, "重启后不该一个执行器都没有");
    assert!(status.iter().all(|e| e["online"] == false));
    let r = daemon.run_capability("get-item", json!({"id": "a"}), Some("chrome")).await;
    assert_eq!(err_code(&r), "EXECUTOR_OFFLINE");
    daemon.close().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn abrupt_disconnect_does_not_kill_daemon() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;
    paired.ws.abort();
    sleep_ms(50).await;
    assert_eq!(daemon.status().await.len(), 1);
    // 说胡话的连接端（原始垃圾字节）也不能带走守护进程
    if let Ok(mut tcp) = tokio::net::TcpStream::connect(("127.0.0.1", daemon.port())).await {
        use tokio::io::AsyncWriteExt;
        let _ = tcp.write_all(&[0xff, 0xff, 0xff, 0xff]).await;
        drop(tcp);
    }
    sleep_ms(50).await;
    let again = open_ws(daemon.port(), EXT_ORIGIN).await.unwrap();
    again.close().await;
    assert_eq!(daemon.status().await.len(), 1);
    daemon.close().await;
}

#[tokio::test]
async fn event_log_is_written_to_disk() {
    let dir = temp_dir("as-log");
    let daemon = start_daemon_with(0, Some(dir.clone()), 10_000, 5000).await;
    let ws = open_ws(daemon.port(), EXT_ORIGIN).await.unwrap();
    ws.send(json!({"type": "hello", "credential": "stale"}));
    let _ = ws.next().await; // hello_rejected
    ws.close().await;
    sleep_ms(50).await;
    let log_file = dir.join("daemon.log");
    assert!(log_file.exists(), "daemon.log 未生成");
    let text = std::fs::read_to_string(&log_file).unwrap();
    assert!(
        text.lines().any(|l| l.contains("hello_rejected")),
        "事件未落盘：{text}"
    );
    daemon.close().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn browser_flag_for_unknown_executor_is_not_found() {
    let daemon = start_daemon().await;
    let paired = paired_executor(&daemon, PairedOptions { name: "chrome".into(), browser: "chrome".into(), ..Default::default() }).await;
    let r = daemon.run_capability("get-item", json!({"id": "a"}), Some("safari")).await;
    assert_eq!(err_code(&r), "EXECUTOR_NOT_FOUND");
    assert!(err_message(&r).contains("chrome"), "应提示当前可用的执行器：{}", err_message(&r));
    paired.ws.close().await;
    sleep_ms(50).await;
    let r3 = daemon.run_capability("get-item", json!({"id": "a"}), Some("chrome")).await;
    assert_eq!(err_code(&r3), "EXECUTOR_OFFLINE");
    daemon.close().await;
}

// ---- 并发与队列 ----

#[tokio::test]
async fn concurrency_limit_queues_fifth_call() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;
    let mut handles = Vec::new();
    let mut invokes = Vec::new();
    for i in 0..5 {
        handles.push(spawn_run(&daemon, "get-item", json!({"id": i.to_string()}), None));
        if i < 4 {
            invokes.push(paired.ws.next().await);
        }
    }
    sleep_ms(50).await;
    let status = daemon.status().await;
    assert_eq!(status[0]["running"], 4);
    assert_eq!(status[0]["queued"], 1);
    paired
        .ws
        .send(json!({"type": "result", "id": invokes[0]["id"], "result": 0}));
    let fifth = paired.ws.next().await;
    assert_eq!(fifth["type"], "invoke");
    for inv in invokes.iter().skip(1).chain(std::iter::once(&fifth)) {
        paired.ws.send(json!({"type": "result", "id": inv["id"], "result": 1}));
    }
    for h in handles {
        assert!(h.await.unwrap().is_ok());
    }
    daemon.close().await;
}

#[tokio::test]
async fn in_flight_grace_allows_late_result_after_reconnect() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;
    let run_p = spawn_run(&daemon, "get-item", json!({"id": "a"}), None);
    let invoke = paired.ws.next().await;
    paired.ws.close().await;
    sleep_ms(100).await;
    let ws2 = open_ws(daemon.port(), EXT_ORIGIN).await.unwrap();
    ws2.send(json!({
        "type": "hello",
        "credential": paired.credential,
        "version": HOST_VERSION,
        "capabilities": [cap()]
    }));
    let hello = ws2.next().await;
    assert_eq!(hello["type"], "hello_ok");
    ws2.send(json!({"type": "result", "id": invoke["id"], "result": {"late": true}}));
    assert_eq!(run_p.await.unwrap().unwrap(), json!({"late": true}));
    ws2.close().await;
    daemon.close().await;
}

#[tokio::test]
async fn queued_call_fails_immediately_when_executor_goes_offline() {
    let daemon = start_daemon().await;
    let paired = paired_executor(&daemon, PairedOptions { concurrency: Some(json!(1)), ..Default::default() }).await;
    let _p1 = spawn_run(&daemon, "get-item", json!({"id": "1"}), None);
    let _invoke = paired.ws.next().await;
    let p2 = spawn_run(&daemon, "get-item", json!({"id": "2"}), None);
    sleep_ms(50).await;
    paired.ws.close().await;
    let r2 = p2.await.unwrap();
    assert_eq!(err_code(&r2), "EXECUTOR_OFFLINE");
    assert!(err_message(&r2).contains("未执行"));
    daemon.close().await;
}

// ---- unpair / stop ----

#[tokio::test]
async fn unpair_invalidates_credential() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;
    assert!(daemon.unpair(&paired.name).await);
    let ws = open_ws(daemon.port(), EXT_ORIGIN).await.unwrap();
    ws.send(json!({
        "type": "hello",
        "credential": paired.credential,
        "version": HOST_VERSION,
        "capabilities": []
    }));
    assert_eq!(ws.next().await["type"], "hello_rejected");
    ws.close().await;
    daemon.close().await;
}

#[tokio::test]
async fn stop_notifies_executors_and_rejects_new_calls() {
    let daemon = start_daemon_with(0, None, 200, 5000).await;
    let paired = paired_default(&daemon).await;
    let inflight = spawn_run(&daemon, "get-item", json!({"id": "a"}), None);
    let invoke = paired.ws.next().await;
    assert_eq!(invoke["type"], "invoke");

    let stop_result = daemon.request_stop().await;
    assert_eq!(stop_result, json!({"stopped": true, "graceSeconds": 0}));
    assert_eq!(paired.ws.next().await["type"], "shutting_down");
    let rejected = daemon.run_capability("get-item", json!({"id": "b"}), None).await;
    assert_eq!(err_code(&rejected), "HOST_STOPPING");
    assert!(err_message(&rejected).contains("未执行"));

    let r = inflight.await.unwrap();
    assert_eq!(err_code(&r), "EXECUTOR_OFFLINE");
    assert!(err_message(&r).contains("结果未知"));
    daemon.close().await;
}

#[tokio::test]
async fn stop_fails_queued_calls_as_safe_to_retry() {
    let daemon = start_daemon_with(0, None, 100, 5000).await;
    let paired = paired_executor(&daemon, PairedOptions { concurrency: Some(json!(1)), ..Default::default() }).await;
    let p1 = spawn_run(&daemon, "get-item", json!({"id": "1"}), None);
    let _invoke = paired.ws.next().await;
    let p2 = spawn_run(&daemon, "get-item", json!({"id": "2"}), None);
    sleep_ms(50).await;

    let _ = daemon.request_stop().await;
    let r2 = p2.await.unwrap();
    assert_eq!(err_code(&r2), "HOST_STOPPING");
    assert!(err_message(&r2).contains("未执行"));
    let r1 = p1.await.unwrap();
    assert_eq!(err_code(&r1), "EXECUTOR_OFFLINE");
    assert!(err_message(&r1).contains("结果未知"));
    daemon.close().await;
}

#[tokio::test]
async fn stop_grace_expiry_cancels_inflight_with_shutdown_reason() {
    let daemon = start_daemon_with(0, None, 120, 5000).await;
    let paired = paired_default(&daemon).await;
    let run_p = spawn_run(&daemon, "get-item", json!({"id": "a"}), None);
    let invoke = paired.ws.next().await;
    let _ = daemon.request_stop().await;
    assert_eq!(paired.ws.next().await["type"], "shutting_down");
    let cancel_msg = paired.ws.next().await;
    assert_eq!(cancel_msg["type"], "cancel");
    assert_eq!(cancel_msg["id"], invoke["id"]);
    assert_eq!(cancel_msg["reason"], "shutdown");
    let r = run_p.await.unwrap();
    assert_eq!(err_code(&r), "EXECUTOR_OFFLINE");
    assert!(err_message(&r).contains("结果未知"));
    daemon.close().await;
}

// ---- 能力寻址 ----

#[tokio::test]
async fn short_name_ambiguity_lists_all_ids_and_full_names_disambiguate() {
    let daemon = start_daemon().await;
    let cap_of = |name: &str, ns: &str| {
        let mut c = cap();
        c["id"] = json!(format!("{ns}/{name}"));
        c["namespace"] = json!(ns);
        c["name"] = json!(name);
        c
    };
    let paired = paired_executor(
        &daemon,
        PairedOptions {
            capabilities: vec![cap_of("todos", "alice"), cap_of("todos", "bob")],
            ..Default::default()
        },
    )
    .await;
    let amb = daemon.run_capability("todos", json!({}), None).await;
    assert_eq!(err_code(&amb), "AMBIGUOUS_CAPABILITY");
    assert!(err_message(&amb).contains("alice/todos"));
    assert!(err_message(&amb).contains("bob/todos"));

    let p = spawn_run(&daemon, "bob/todos", json!({"id": "x"}), None);
    let invoke = paired.ws.next().await;
    assert_eq!(invoke["capability"], "bob/todos");
    paired.ws.send(json!({"type": "result", "id": invoke["id"], "result": {"ok": 1}}));
    assert_eq!(p.await.unwrap().unwrap(), json!({"ok": 1}));
    daemon.close().await;
}

#[tokio::test]
async fn disabled_capability_reports_disabled_not_missing() {
    let daemon = start_daemon().await;
    let mut disabled = cap();
    disabled["id"] = json!("alice/todos");
    disabled["namespace"] = json!("alice");
    disabled["name"] = json!("todos");
    disabled["enabled"] = json!(false);
    let paired = paired_executor(&daemon, PairedOptions { capabilities: vec![], ..Default::default() }).await;
    paired.ws.set_caps_all(vec![disabled]);

    let r = daemon.run_capability("todos", json!({}), None).await;
    assert_eq!(err_code(&r), "CAPABILITY_NOT_FOUND");
    assert!(err_message(&r).contains("已停用"), "{}", err_message(&r));
    assert!(err_message(&r).contains("alice/todos"), "{}", err_message(&r));

    let none = daemon.run_capability("nope", json!({}), None).await;
    assert!(err_message(&none).contains("没有已连接执行器提供能力"), "{}", err_message(&none));
    daemon.close().await;
}

// ---- 版本兼容（ADR-0019）----

#[tokio::test]
async fn handshake_reports_host_version_and_status() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;
    assert_eq!(paired.paired["type"], "paired");
    assert_eq!(paired.paired["hostVersion"], HOST_VERSION);
    assert!(paired.paired.get("protocol").is_none());
    assert_eq!(paired.hello["type"], "hello_ok");
    assert_eq!(paired.hello["hostVersion"], HOST_VERSION);
    assert!(paired.hello.get("protocol").is_none());
    let status = daemon.status().await;
    assert_eq!(status[0]["online"], true);
    assert_eq!(status[0]["extensionVersion"], HOST_VERSION);
    assert_eq!(status[0]["compatible"], true);
    assert_eq!(status[0]["incompatibleReason"], Value::Null);
    daemon.close().await;
}

#[tokio::test]
async fn patch_version_difference_is_compatible() {
    let daemon = start_daemon().await;
    let version = version_with(7, 0, 0);
    let paired = paired_executor(&daemon, PairedOptions { version: Some(version.clone()), ..Default::default() }).await;
    assert_eq!(paired.hello["type"], "hello_ok");
    let status = daemon.status().await;
    assert_eq!(status[0]["online"], true);
    assert_eq!(status[0]["compatible"], true);
    assert_eq!(status[0]["extensionVersion"], version);
    daemon.close().await;
}

#[tokio::test]
async fn incompatible_version_sends_incompatible_and_closes() {
    let daemon = start_daemon().await;
    let bad = version_with(0, 1, 0);
    let paired = paired_executor(&daemon, PairedOptions { version: Some(bad.clone()), ..Default::default() }).await;
    assert_eq!(paired.paired["type"], "paired");
    assert_eq!(paired.hello["type"], "incompatible");
    assert_eq!(paired.hello["hostVersion"], HOST_VERSION);
    assert_eq!(paired.hello["extensionVersion"], bad);
    sleep_ms(50).await;
    let status = daemon.status().await;
    assert_eq!(status[0]["online"], false);
    assert_eq!(status[0]["compatible"], false);
    assert_eq!(status[0]["extensionVersion"], bad);
    let reason = status[0]["incompatibleReason"].as_str().unwrap_or("");
    assert!(reason.contains(&format!("扩展版本 {bad}")), "{reason}");
    assert!(reason.contains(&format!("宿主版本 {HOST_VERSION}")), "{reason}");
    assert!(reason.contains("主版本和次版本一致"), "{reason}");
    daemon.close().await;
}

#[tokio::test]
async fn missing_or_malformed_version_is_incompatible_but_keeps_credential() {
    let daemon = start_daemon_with(0, None, 10_000, 5000).await;
    let a = paired_executor(&daemon, PairedOptions { include_version: false, ..Default::default() }).await;
    assert_eq!(a.hello["type"], "incompatible");
    assert_eq!(a.hello["extensionVersion"], "");
    let reason = daemon.status().await[0]["incompatibleReason"].as_str().unwrap_or("").to_string();
    assert!(reason.contains("扩展版本未上报"), "{reason}");
    // 凭据仍保留：用同一凭据以兼容版本重新握手应成功
    let ws = open_ws(daemon.port(), EXT_ORIGIN).await.unwrap();
    ws.send(json!({
        "type": "hello", "credential": a.credential, "version": HOST_VERSION, "capabilities": [cap()]
    }));
    assert_eq!(ws.next().await["type"], "hello_ok");
    ws.close().await;
    sleep_ms(20).await;

    let b = paired_executor(
        &daemon,
        PairedOptions { name: "firefox".into(), browser: "firefox".into(), version: Some("v1.2".into()), ..Default::default() },
    )
    .await;
    assert_eq!(b.hello["type"], "incompatible");
    let firefox = daemon.status().await.into_iter().find(|e| e["name"] == "firefox").unwrap();
    assert_eq!(firefox["compatible"], false);
    daemon.close().await;
}

#[tokio::test]
async fn incompatible_executor_run_list_describe_report_incompatible() {
    let daemon = start_daemon().await;
    let bad = version_with(0, 0, 1);
    let _paired = paired_executor(&daemon, PairedOptions { version: Some(bad), ..Default::default() }).await;
    assert_eq!(daemon.status().await[0]["compatible"], false);

    let list_r = daemon.capability_list(false, vec![]).await;
    assert_eq!(err_code(&list_r), "EXECUTOR_INCOMPATIBLE");
    assert!(err_message(&list_r).contains("主版本和次版本一致"));

    let run_r = daemon.run_capability("get-item", json!({"id": "a"}), None).await;
    assert_eq!(err_code(&run_r), "EXECUTOR_INCOMPATIBLE");
    let targeted = daemon.run_capability("get-item", json!({"id": "a"}), Some("chrome")).await;
    assert_eq!(err_code(&targeted), "EXECUTOR_INCOMPATIBLE");

    let desc = daemon.describe_capabilities(vec!["get-item".into(), "nope".into()]).await.unwrap();
    assert_eq!(desc.len(), 2);
    for item in desc {
        assert_eq!(item["ok"], false);
        assert_eq!(item["error"]["code"], "EXECUTOR_INCOMPATIBLE");
    }
    daemon.close().await;
}

#[tokio::test]
async fn incompatible_and_compatible_executors_coexist() {
    let daemon = start_daemon().await;
    let chrome = paired_executor(&daemon, PairedOptions { name: "chrome".into(), browser: "chrome".into(), ..Default::default() }).await;
    let _firefox = paired_executor(
        &daemon,
        PairedOptions { name: "firefox".into(), browser: "firefox".into(), version: Some(version_with(0, 1, 0)), ..Default::default() },
    )
    .await;

    let list_r = daemon.capability_list(false, vec![]).await.unwrap();
    assert_eq!(list_r.as_array().unwrap().len(), 1);

    let targeted = daemon.run_capability("get-item", json!({"id": "a"}), Some("firefox")).await;
    assert_eq!(err_code(&targeted), "EXECUTOR_INCOMPATIBLE");

    let inv_p = spawn_run(&daemon, "get-item", json!({"id": "a"}), None);
    let invoke = chrome.ws.next().await;
    assert_eq!(invoke["type"], "invoke");
    chrome.ws.send(json!({"type": "result", "id": invoke["id"], "result": "ok"}));
    assert_eq!(inv_p.await.unwrap().unwrap(), "ok");

    chrome.ws.close().await;
    sleep_ms(50).await;
    let after = daemon.capability_list(false, vec![]).await;
    assert_eq!(err_code(&after), "EXECUTOR_INCOMPATIBLE");
    daemon.close().await;
}

#[tokio::test]
async fn incompatible_executor_recovers_after_reconnect_with_compatible_version() {
    let daemon = start_daemon().await;
    let bad = version_with(0, 1, 0);
    let paired = paired_executor(&daemon, PairedOptions { version: Some(bad), ..Default::default() }).await;
    assert_eq!(daemon.status().await[0]["online"], false);

    let ws = open_ws(daemon.port(), EXT_ORIGIN).await.unwrap();
    ws.send(json!({
        "type": "hello", "credential": paired.credential, "version": HOST_VERSION,
        "capabilities": [cap()], "concurrency": 4
    }));
    let hello = ws.next().await;
    assert_eq!(hello["type"], "hello_ok");
    let status = daemon.status().await;
    assert_eq!(status[0]["online"], true);
    assert_eq!(status[0]["compatible"], true);
    assert_eq!(status[0]["incompatibleReason"], Value::Null);
    assert_eq!(status[0]["extensionVersion"], HOST_VERSION);
    ws.close().await;
    daemon.close().await;
}

// ---- 任务与取消（ADR-0020）----

#[tokio::test]
async fn handshake_shares_host_session_id_per_process() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;
    let sid = paired.paired["hostSessionId"].as_str().unwrap_or("").to_string();
    assert_eq!(sid.len(), 32);
    assert!(sid.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    assert_eq!(paired.hello["hostSessionId"], sid);
    assert_eq!(daemon.host_session_id(), sid);

    let other = start_daemon().await;
    let second = paired_default(&other).await;
    assert_ne!(second.hello["hostSessionId"], paired.hello["hostSessionId"]);
    other.close().await;
    daemon.close().await;
}

#[tokio::test]
async fn tasks_list_queued_and_running_sorted_without_params() {
    let daemon = start_daemon().await;
    let paired = paired_executor(&daemon, PairedOptions { concurrency: Some(json!(1)), ..Default::default() }).await;
    let p1 = spawn_run(&daemon, "get-item", json!({"id": "a"}), None);
    let inv1 = paired.ws.next().await;
    let p2 = spawn_run(&daemon, "get-item", json!({"id": "b"}), None);
    sleep_ms(50).await;

    let tasks = daemon.tasks(None).await;
    assert_eq!(tasks.len(), 2);
    assert_eq!(
        sorted_keys(&tasks[0]),
        vec!["capability", "executor", "id", "queuedAt", "startedAt", "state"]
    );
    assert_eq!(tasks[0]["id"], inv1["id"]);
    assert_eq!(tasks[0]["capability"], "/get-item");
    assert_eq!(tasks[0]["executor"], "chrome");
    assert_eq!(tasks[0]["state"], "running");
    assert!(tasks[0]["queuedAt"].is_number());
    assert!(tasks[0]["startedAt"].is_number());
    assert!(tasks[0]["startedAt"].as_i64().unwrap() >= tasks[0]["queuedAt"].as_i64().unwrap());
    assert!(tasks[0].get("params").is_none(), "任务列表不得暴露调用参数");

    assert_eq!(sorted_keys(&tasks[1]), vec!["capability", "executor", "id", "queuedAt", "state"]);
    assert_eq!(tasks[1]["state"], "queued");
    assert!(tasks[1].get("startedAt").is_none());
    assert!(tasks[1]["queuedAt"].as_i64().unwrap() >= tasks[0]["queuedAt"].as_i64().unwrap());

    assert_eq!(daemon.tasks(Some("chrome")).await.len(), 2);
    assert_eq!(daemon.tasks(Some("firefox")).await.len(), 0);

    paired.ws.send(json!({"type": "result", "id": inv1["id"], "result": 1}));
    let inv2 = paired.ws.next().await;
    assert_eq!(inv2["type"], "invoke");
    paired.ws.send(json!({"type": "result", "id": inv2["id"], "result": 2}));
    assert_eq!(p1.await.unwrap().unwrap(), 1);
    assert_eq!(p2.await.unwrap().unwrap(), 2);
    assert!(daemon.tasks(None).await.is_empty());
    daemon.close().await;
}

#[tokio::test]
async fn cancel_queued_settles_with_cancelled_and_unknown_id_is_not_found() {
    let daemon = start_daemon().await;
    let paired = paired_executor(&daemon, PairedOptions { concurrency: Some(json!(1)), ..Default::default() }).await;
    let p1 = spawn_run(&daemon, "get-item", json!({"id": "a"}), None);
    let inv1 = paired.ws.next().await;
    let p2 = spawn_run(&daemon, "get-item", json!({"id": "b"}), None);
    sleep_ms(50).await;
    let queued_id = daemon
        .tasks(None)
        .await
        .into_iter()
        .find(|t| t["state"] == "queued")
        .map(|t| t["id"].as_str().unwrap().to_string())
        .unwrap();

    let results = daemon.cancel_invocations(vec![queued_id.clone(), "no-such-id".into()]).await;
    assert_eq!(
        Value::Array(results.clone()),
        json!([
            {"id": queued_id, "cancelled": true},
            {"id": "no-such-id", "cancelled": false, "reason": "not_found"}
        ])
    );
    let r2 = p2.await.unwrap();
    assert_eq!(err_code(&r2), "INVOCATION_CANCELLED");
    assert!(err_message(&r2).contains("未执行"));
    assert!(err_message(&r2).contains("可安全重试"));

    // 再次取消已结束的 id：幂等 not_found
    assert_eq!(
        Value::Array(daemon.cancel_invocations(vec![queued_id.clone()]).await),
        json!([{"id": queued_id, "cancelled": false, "reason": "not_found"}])
    );
    let ids: Vec<Value> = daemon.tasks(None).await.iter().map(|t| t["id"].clone()).collect();
    assert_eq!(ids, vec![inv1["id"].clone()]);

    paired.ws.send(json!({"type": "result", "id": inv1["id"], "result": "ok"}));
    assert_eq!(p1.await.unwrap().unwrap(), "ok");
    daemon.close().await;
}

#[tokio::test]
async fn cancel_running_waits_for_executor_confirmation() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;
    let run_p = spawn_run(&daemon, "get-item", json!({"id": "a"}), None);
    let invoke = paired.ws.next().await;
    let invoke_id = invoke["id"].as_str().unwrap().to_string();
    let d = daemon.clone();
    let cancel_id = invoke_id.clone();
    let cancel_p = tokio::spawn(async move { d.cancel_invocations(vec![cancel_id]).await });

    let cancel_msg = paired.ws.next().await;
    assert_eq!(cancel_msg["type"], "cancel");
    assert_eq!(cancel_msg["id"], invoke_id);
    assert_eq!(cancel_msg["reason"], "cancelled");

    sleep_ms(40).await;
    assert!(!cancel_p.is_finished(), "执行器未确认前取消命令不得返回成功");
    assert_eq!(daemon.tasks(None).await.len(), 1, "确认前调用仍在任务列表里");

    paired.ws.send(json!({
        "type": "invoke_error", "id": invoke_id, "code": "INVOCATION_CANCELLED",
        "message": "调用执行中被取消：临时页面已强制关闭"
    }));
    assert_eq!(
        Value::Array(cancel_p.await.unwrap()),
        json!([{"id": invoke_id, "cancelled": true}])
    );
    let run_res = run_p.await.unwrap();
    assert_eq!(err_code(&run_res), "INVOCATION_CANCELLED");
    assert!(err_message(&run_res).contains("页面已强制关闭"));
    assert!(daemon.tasks(None).await.is_empty());
    daemon.close().await;
}

#[tokio::test]
async fn cancel_running_unconfirmed_after_timeout() {
    let daemon = start_daemon_with(0, None, 10_000, 80).await;
    let paired = paired_default(&daemon).await;
    let run_p = spawn_run(&daemon, "get-item", json!({"id": "a"}), None);
    let invoke = paired.ws.next().await;
    let invoke_id = invoke["id"].as_str().unwrap().to_string();
    let cancel_p = daemon.cancel_invocations(vec![invoke_id.clone()]).await;
    assert_eq!(
        Value::Array(cancel_p),
        json!([{"id": invoke_id, "cancelled": false, "reason": "unconfirmed"}])
    );
    // 调用仍在：之后正常交结果应成功
    assert_eq!(daemon.tasks(None).await[0]["state"], "running");
    paired.ws.send(json!({"type": "result", "id": invoke_id, "result": "done"}));
    assert_eq!(run_p.await.unwrap().unwrap(), "done");
    daemon.close().await;
}

#[tokio::test]
async fn cancel_running_offline_reports_unconfirmed() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;
    let _run_p = spawn_run(&daemon, "get-item", json!({"id": "a"}), None);
    let invoke = paired.ws.next().await;
    paired.ws.close().await;
    sleep_ms(50).await;
    let results = daemon.cancel_invocations(vec![invoke["id"].as_str().unwrap().to_string()]).await;
    assert_eq!(
        Value::Array(results),
        json!([{"id": invoke["id"], "cancelled": false, "reason": "unconfirmed"}])
    );
    daemon.close().await;
}

#[tokio::test]
async fn cancel_queued_only_clears_unstarted_calls() {
    let daemon = start_daemon().await;
    let paired = paired_executor(&daemon, PairedOptions { concurrency: Some(json!(1)), ..Default::default() }).await;
    let p1 = spawn_run(&daemon, "get-item", json!({"id": "a"}), None);
    let inv1 = paired.ws.next().await;
    let p2 = spawn_run(&daemon, "get-item", json!({"id": "b"}), None);
    let p3 = spawn_run(&daemon, "get-item", json!({"id": "c"}), None);
    // 轮询等待三次调用都已进入守护进程的队列（CI 慢机器上固定 sleep 可能不够）。
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    let queued_ids = loop {
        let before = daemon.tasks(None).await;
        let queued_ids: Vec<String> = before
            .iter()
            .filter(|t| t["state"] == "queued")
            .map(|t| t["id"].as_str().unwrap().to_string())
            .collect();
        if before.len() == 3 && queued_ids.len() == 2 {
            break queued_ids;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "等待排队任务超时：{before:?}"
        );
        sleep_ms(10).await;
    };

    assert_eq!(daemon.cancel_queued(Some("firefox")).await, json!({"cancelled": 0, "ids": []}));
    assert_eq!(
        daemon.cancel_queued(Some("chrome")).await,
        json!({"cancelled": 2, "ids": queued_ids})
    );

    for p in [p2, p3] {
        let r = p.await.unwrap();
        assert_eq!(err_code(&r), "INVOCATION_CANCELLED");
        assert!(err_message(&r).contains("排队中") && err_message(&r).contains("未执行"));
    }
    let remaining: Vec<(Value, Value)> = daemon
        .tasks(None)
        .await
        .iter()
        .map(|t| (t["id"].clone(), t["state"].clone()))
        .collect();
    assert_eq!(remaining, vec![(inv1["id"].clone(), json!("running"))]);

    paired.ws.send(json!({"type": "result", "id": inv1["id"], "result": "still running"}));
    assert_eq!(p1.await.unwrap().unwrap(), "still running");
    daemon.close().await;
}

#[tokio::test]
async fn unauthenticated_connection_cannot_query_or_cancel_tasks() {
    let daemon = start_daemon().await;
    let ws = open_ws(daemon.port(), EXT_ORIGIN).await.unwrap();
    ws.send(json!({"type": "query_tasks", "requestId": "r1"}));
    let a = ws.next().await;
    assert_eq!(a["type"], "error");
    assert_eq!(a["code"], "UNAUTHORIZED");
    ws.send(json!({"type": "cancel_invocations", "requestId": "r2", "ids": ["x"]}));
    assert_eq!(ws.next().await["code"], "UNAUTHORIZED");
    ws.send(json!({"type": "cancel_queued", "requestId": "r3"}));
    assert_eq!(ws.next().await["code"], "UNAUTHORIZED");
    ws.close().await;
    daemon.close().await;
}

#[tokio::test]
async fn executor_connection_task_queries_and_cancel_messages() {
    let daemon = start_daemon().await;
    let paired = paired_executor(&daemon, PairedOptions { concurrency: Some(json!(1)), ..Default::default() }).await;
    let p1 = spawn_run(&daemon, "get-item", json!({"id": "a"}), None);
    let inv1 = paired.ws.next().await;
    let p2 = spawn_run(&daemon, "get-item", json!({"id": "b"}), None);
    sleep_ms(50).await;

    paired.ws.send(json!({"type": "query_tasks", "requestId": "q1"}));
    let q = paired.ws.next().await;
    assert_eq!(q["type"], "tasks");
    assert_eq!(q["requestId"], "q1");
    assert_eq!(q["tasks"].as_array().unwrap().len(), 2);

    paired.ws.send(json!({"type": "cancel_queued", "requestId": "q2"}));
    let cq = paired.ws.next().await;
    assert_eq!(cq["type"], "cancel_result");
    assert_eq!(cq["requestId"], "q2");
    assert_eq!(cq["result"]["cancelled"], 1);
    assert_eq!(err_code(&p2.await.unwrap()), "INVOCATION_CANCELLED");

    paired.ws.send(json!({"type": "cancel_invocations", "requestId": "q3", "ids": [inv1["id"]]}));
    let cancel_msg = paired.ws.next().await;
    assert_eq!(cancel_msg["type"], "cancel");
    assert_eq!(cancel_msg["reason"], "cancelled");
    paired.ws.send(json!({
        "type": "invoke_error", "id": inv1["id"], "code": "INVOCATION_CANCELLED", "message": "已取消"
    }));
    let cr = paired.ws.next().await;
    assert_eq!(cr["type"], "cancel_result");
    assert_eq!(cr["requestId"], "q3");
    assert_eq!(cr["result"], json!([{"id": inv1["id"], "cancelled": true}]));
    let _ = p1.await.unwrap();
    daemon.close().await;
}

// ---- 已安装源码只读查询（agentscript source）----

const SAMPLE_SOURCE: &str = "// ==AgentScript==\n// @name todos\n// ==/AgentScript==\nasync () => ({ ok: true });\n";
const SAMPLE_SHA: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

async fn spawn_source(
    daemon: &agentscript::daemon::Daemon,
    query: &'static str,
    browser: Option<&'static str>,
    lines: Option<(usize, usize)>,
) -> tokio::task::JoinHandle<agentscript::state::ApiResult> {
    let client = daemon.client();
    tokio::spawn(async move { client.source_capability(query, browser, lines).await })
}

fn source_reply(request_id: &Value, id: &str, enabled: bool, source: &str) -> Value {
    json!({
        "type": "source",
        "requestId": request_id,
        "ok": true,
        "id": id,
        "version": "1.2.3",
        "installedAt": "2026-12-26T00:00:00.000Z",
        "enabled": enabled,
        "length": source.len(),
        "sha256": SAMPLE_SHA,
        "source": source,
    })
}

#[tokio::test]
async fn source_returns_full_text_metadata_and_reads_disabled_scripts() {
    let daemon = start_daemon().await;
    let mut disabled = cap();
    disabled["id"] = json!("alice/todos");
    disabled["namespace"] = json!("alice");
    disabled["name"] = json!("todos");
    disabled["enabled"] = json!(false);
    let paired = paired_executor(&daemon, PairedOptions { capabilities: vec![], ..Default::default() }).await;
    paired.ws.set_caps_all(vec![disabled]);

    let p = spawn_source(&daemon, "todos", None, None).await;
    let q = paired.ws.next().await;
    assert_eq!(q["type"], "query_source", "宿主要向执行器发只读源码查询：{q}");
    assert_eq!(q["id"], "alice/todos", "查询带解析后的完整标识");
    paired.ws.send(source_reply(&q["requestId"], "alice/todos", false, SAMPLE_SOURCE));

    let v = p.await.unwrap().unwrap();
    assert_eq!(v["id"], "alice/todos");
    assert_eq!(v["version"], "1.2.3");
    assert_eq!(v["installedAt"], "2026-12-26T00:00:00.000Z");
    assert_eq!(v["enabled"], false, "停用脚本可读且如实带 enabled:false");
    assert_eq!(v["length"], SAMPLE_SOURCE.len());
    assert_eq!(v["sha256"], SAMPLE_SHA);
    assert_eq!(v["source"], SAMPLE_SOURCE);

    // 不存在的标识：CAPABILITY_NOT_FOUND（不会给执行器发 query_source）
    let missing = daemon.source_capability("nope", None, None).await;
    assert_eq!(err_code(&missing), "CAPABILITY_NOT_FOUND");

    // 未知 --browser：沿用 EXECUTOR_NOT_FOUND
    let unknown = daemon.source_capability("todos", Some("safari"), None).await;
    assert_eq!(err_code(&unknown), "EXECUTOR_NOT_FOUND");

    daemon.close().await;
}

#[tokio::test]
async fn source_extracts_line_range_but_keeps_full_length_and_sha() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;
    let text = "l1\nl2\nl3\nl4\n";

    // 2-3：切片保留完整源码的 length/sha256，并带 lineRange
    let p = spawn_source(&daemon, "get-item", None, Some((2, 3))).await;
    let q = paired.ws.next().await;
    assert_eq!(q["type"], "query_source");
    paired.ws.send(source_reply(&q["requestId"], "/get-item", true, text));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["source"], "l2\nl3");
    assert_eq!(v["length"], text.len(), "length 仍是完整源码的字节数");
    assert_eq!(v["sha256"], SAMPLE_SHA, "sha256 仍是完整源码的摘要");
    assert_eq!(v["lineRange"], json!({"from": 2, "to": 3, "totalLines": 4}));

    // 结束行超过总行数：收敛到末行，lineRange 如实反映生效范围
    let p = spawn_source(&daemon, "get-item", None, Some((3, 99))).await;
    let q = paired.ws.next().await;
    paired.ws.send(source_reply(&q["requestId"], "/get-item", true, text));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["source"], "l3\nl4");
    assert_eq!(v["lineRange"], json!({"from": 3, "to": 4, "totalLines": 4}));

    // 起始行超出总行数：INVALID_PARAMS（在执行器回包之后校验）
    let p = spawn_source(&daemon, "get-item", None, Some((9, 10))).await;
    let q = paired.ws.next().await;
    paired.ws.send(source_reply(&q["requestId"], "/get-item", true, text));
    let r = p.await.unwrap();
    assert_eq!(err_code(&r), "INVALID_PARAMS");
    assert!(err_message(&r).contains("共 4 行"), "{}", err_message(&r));

    // 非法范围在查询执行器之前就被拒（不会发出 query_source）
    let bad = daemon.source_capability("get-item", None, Some((0, 1))).await;
    assert_eq!(err_code(&bad), "INVALID_PARAMS");
    let reversed = daemon.source_capability("get-item", None, Some((3, 2))).await;
    assert_eq!(err_code(&reversed), "INVALID_PARAMS");

    // 执行器返回的错误原样传出
    let p = spawn_source(&daemon, "get-item", None, None).await;
    let q = paired.ws.next().await;
    paired.ws.send(json!({
        "type": "source",
        "requestId": q["requestId"],
        "ok": false,
        "error": {"code": "CAPABILITY_NOT_FOUND", "message": "没有已安装的脚本 /get-item"}
    }));
    let r = p.await.unwrap();
    assert_eq!(err_code(&r), "CAPABILITY_NOT_FOUND");
    assert!(err_message(&r).contains("没有已安装的脚本"), "{}", err_message(&r));

    daemon.close().await;
}

#[tokio::test]
async fn source_ambiguity_uses_browser_flag_and_offline_close_fails_fast() {
    let daemon = start_daemon().await;
    let chrome = paired_default(&daemon).await;
    let firefox = paired_executor(
        &daemon,
        PairedOptions { name: "firefox".into(), browser: "firefox".into(), ..Default::default() },
    )
    .await;

    let amb = daemon.source_capability("get-item", None, None).await;
    assert_eq!(err_code(&amb), "AMBIGUOUS_CAPABILITY");
    assert!(err_message(&amb).contains("chrome"), "{}", err_message(&amb));
    assert!(err_message(&amb).contains("firefox"), "{}", err_message(&amb));

    let p = spawn_source(&daemon, "get-item", Some("firefox"), None).await;
    let q = firefox.ws.next().await;
    assert_eq!(q["type"], "query_source");
    firefox.ws.send(source_reply(&q["requestId"], "/get-item", true, SAMPLE_SOURCE));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["source"], SAMPLE_SOURCE);

    // 执行器在回源码前断开：立即 EXECUTOR_OFFLINE，不等查询超时
    let p = spawn_source(&daemon, "get-item", Some("chrome"), None).await;
    let q = chrome.ws.next().await;
    assert_eq!(q["type"], "query_source");
    chrome.ws.close().await;
    let started = std::time::Instant::now();
    let r = p.await.unwrap();
    assert_eq!(err_code(&r), "EXECUTOR_OFFLINE");
    assert!(started.elapsed() < std::time::Duration::from_millis(2000), "不应等到 3 秒查询超时");

    daemon.close().await;
}

#[tokio::test]
async fn list_and_describe_never_expose_source() {
    let daemon = start_daemon().await;
    let mut leaked = cap();
    leaked["source"] = json!("// secret body");
    let paired = paired_executor(
        &daemon,
        PairedOptions { capabilities: vec![leaked], ..Default::default() },
    )
    .await;

    let list = daemon.capability_list(true, vec![]).await.unwrap();
    for cap in list.as_array().unwrap() {
        assert!(cap.get("source").is_none(), "list --full 不得带源码：{cap}");
    }
    let desc = daemon.describe_capabilities(vec!["get-item".into()]).await.unwrap();
    assert_eq!(desc[0]["ok"], true);
    assert!(desc[0].get("source").is_none(), "describe 不得带源码：{}", desc[0]);
    paired.ws.close().await;
    daemon.close().await;
}

// ---- 预填批准草稿（agentscript install）----

async fn spawn_offer(
    daemon: &agentscript::daemon::Daemon,
    source: &'static str,
    filename: &'static str,
    size: usize,
    browser: Option<&'static str>,
) -> tokio::task::JoinHandle<agentscript::state::ApiResult> {
    let client = daemon.client();
    tokio::spawn(async move {
        client
            .offer_install(source.to_string(), filename.to_string(), size, browser)
            .await
    })
}

fn offer_ok(request_id: &Value, id: &str, name: &str, namespace: Value) -> Value {
    json!({
        "type": "install_offer",
        "requestId": request_id,
        "ok": true,
        "id": id,
        "name": name,
        "namespace": namespace,
    })
}

#[tokio::test]
async fn install_offer_forwards_draft_and_returns_pending_without_touching_store() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;

    let p = spawn_offer(&daemon, SAMPLE_SOURCE, "todos.agent.js", 42, None).await;
    let offer = paired.ws.next().await;
    assert_eq!(offer["type"], "offer_install", "宿主要把待审草稿转交给执行器：{offer}");
    assert_eq!(offer["source"], SAMPLE_SOURCE);
    assert_eq!(offer["filename"], "todos.agent.js");
    assert_eq!(offer["size"], 42);
    assert!(offer["requestId"].as_str().is_some_and(|s| !s.is_empty()));
    paired.ws.send(offer_ok(&offer["requestId"], "alice/todos", "todos", json!("alice")));

    let v = p.await.unwrap().unwrap();
    assert_eq!(v["status"], "pending_approval");
    assert_eq!(v["id"], "alice/todos");
    assert_eq!(v["name"], "todos");
    assert_eq!(v["namespace"], "alice");
    assert_eq!(v["filename"], "todos.agent.js");
    assert_eq!(v["size"], 42);
    assert_eq!(v["executor"], "chrome");
    assert_eq!(v["browser"], "chrome");

    // 只是转交草稿：宿主侧能力清单不变（批准入库由扩展侧用户点击触发）
    let caps = daemon.list_capabilities(false).await;
    assert_eq!(caps.len(), 1);
    assert_eq!(caps[0]["name"], "get-item");
    daemon.close().await;
}

#[tokio::test]
async fn install_offer_tracks_concurrent_offers_independently() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;

    let p1 = spawn_offer(&daemon, SAMPLE_SOURCE, "a.agent.js", 10, None).await;
    let p2 = spawn_offer(&daemon, SAMPLE_SOURCE, "b.agent.js", 20, None).await;
    let o1 = paired.ws.next().await;
    let o2 = paired.ws.next().await;
    assert_eq!(o1["type"], "offer_install");
    assert_eq!(o2["type"], "offer_install");
    assert_ne!(o1["requestId"], o2["requestId"], "并发安装请求要有独立 requestId");
    let (fa, fb) = if o1["filename"] == "a.agent.js" { (o1, o2) } else { (o2, o1) };
    assert_eq!(fa["filename"], "a.agent.js");
    assert_eq!(fb["filename"], "b.agent.js");

    // 故意乱序确认：两份待审草稿各自按 requestId 对应，互不覆盖
    paired.ws.send(offer_ok(&fb["requestId"], "alice/b", "b", json!("alice")));
    paired.ws.send(offer_ok(&fa["requestId"], "alice/a", "a", json!("alice")));
    let r1 = p1.await.unwrap().unwrap();
    let r2 = p2.await.unwrap().unwrap();
    assert_eq!(r1["status"], "pending_approval");
    assert_eq!(r1["id"], "alice/a");
    assert_eq!(r1["filename"], "a.agent.js");
    assert_eq!(r2["status"], "pending_approval");
    assert_eq!(r2["id"], "alice/b");
    assert_eq!(r2["filename"], "b.agent.js");

    daemon.close().await;
}

#[tokio::test]
async fn install_offer_parse_error_from_executor_keeps_code_and_line() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;

    let p = spawn_offer(&daemon, SAMPLE_SOURCE, "bad.agent.js", 12, None).await;
    let offer = paired.ws.next().await;
    assert_eq!(offer["type"], "offer_install");
    paired.ws.send(json!({
        "type": "install_offer",
        "requestId": offer["requestId"],
        "ok": false,
        "error": {"code": "JS_SYNTAX_ERROR", "message": "脚本体不是合法的 JavaScript：Unexpected token", "line": 12}
    }));
    let r = p.await.unwrap();
    assert_eq!(err_code(&r), "JS_SYNTAX_ERROR");
    match r {
        Err(e) => {
            assert_eq!(e.line, Some(12), "解析错误要保留行号");
            assert!(e.message.contains("Unexpected token"));
            let wire = e.to_value();
            assert_eq!(wire["line"], 12, "行号要随错误一起回到 CLI 输出：{wire}");
        }
        Ok(v) => panic!("期望解析失败，实际成功：{v}"),
    }
    daemon.close().await;
}

#[tokio::test]
async fn install_offer_disconnect_before_ack_fails_fast() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;

    let p = spawn_offer(&daemon, SAMPLE_SOURCE, "a.agent.js", 1, None).await;
    let offer = paired.ws.next().await;
    assert_eq!(offer["type"], "offer_install");
    paired.ws.close().await;
    let started = std::time::Instant::now();
    let r = p.await.unwrap();
    assert_eq!(err_code(&r), "EXECUTOR_OFFLINE");
    assert!(started.elapsed() < std::time::Duration::from_millis(2000), "不应干等 5 秒确认超时");
    daemon.close().await;
}

#[tokio::test]
async fn install_offer_requires_browser_flag_when_multiple_executors_and_guides_when_offline() {
    let daemon = start_daemon().await;

    // 没有配对过任何执行器：EXECUTOR_OFFLINE + 打开浏览器/配对指引
    let none = daemon
        .offer_install(SAMPLE_SOURCE.into(), "a.agent.js".into(), 1, None)
        .await;
    assert_eq!(err_code(&none), "EXECUTOR_OFFLINE");
    assert!(err_message(&none).contains("agentscript pair"), "{}", err_message(&none));
    // 未知 --browser：沿用 EXECUTOR_NOT_FOUND
    let unknown = daemon
        .offer_install(SAMPLE_SOURCE.into(), "a.agent.js".into(), 1, Some("safari"))
        .await;
    assert_eq!(err_code(&unknown), "EXECUTOR_NOT_FOUND");

    let chrome = paired_default(&daemon).await;
    let firefox = paired_executor(
        &daemon,
        PairedOptions { name: "firefox".into(), browser: "firefox".into(), ..Default::default() },
    )
    .await;

    // 多执行器在线：未指定 --browser 必须报错并列出可选项
    let amb = daemon
        .offer_install(SAMPLE_SOURCE.into(), "a.agent.js".into(), 1, None)
        .await;
    assert_eq!(err_code(&amb), "AMBIGUOUS_EXECUTOR");
    assert!(err_message(&amb).contains("chrome"), "{}", err_message(&amb));
    assert!(err_message(&amb).contains("firefox"), "{}", err_message(&amb));

    // --browser 接受执行器名，也接受浏览器类型（在线唯一时）
    let p = spawn_offer(&daemon, SAMPLE_SOURCE, "a.agent.js", 1, Some("firefox")).await;
    let offer = firefox.ws.next().await;
    assert_eq!(offer["type"], "offer_install", "应只发给指定的 firefox：{offer}");
    firefox.ws.send(offer_ok(&offer["requestId"], "/notes", "notes", Value::Null));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["executor"], "firefox");
    assert_eq!(v["browser"], "firefox");
    assert_eq!(v["namespace"], Value::Null);

    let p2 = spawn_offer(&daemon, SAMPLE_SOURCE, "b.agent.js", 2, Some("chrome")).await;
    let offer2 = chrome.ws.next().await;
    assert_eq!(offer2["type"], "offer_install");
    chrome.ws.send(offer_ok(&offer2["requestId"], "/get-item", "get-item", Value::Null));
    let v2 = p2.await.unwrap().unwrap();
    assert_eq!(v2["executor"], "chrome");

    // firefox 断开后：指定 --browser firefox 报 EXECUTOR_OFFLINE 且给出唤醒指引
    firefox.ws.close().await;
    sleep_ms(100).await;
    let offline = daemon
        .offer_install(SAMPLE_SOURCE.into(), "a.agent.js".into(), 1, Some("firefox"))
        .await;
    assert_eq!(err_code(&offline), "EXECUTOR_OFFLINE");
    assert!(err_message(&offline).contains("firefox"), "{}", err_message(&offline));
    assert!(err_message(&offline).contains("AgentScript"), "{}", err_message(&offline));
    daemon.close().await;
}

// ---- 只读检索（agentscript find）----

async fn spawn_find(
    daemon: &agentscript::daemon::Daemon,
    mode: &'static str,
    value: &'static str,
    browser: Option<&'static str>,
) -> tokio::task::JoinHandle<agentscript::state::ApiResult> {
    let client = daemon.client();
    tokio::spawn(async move { client.find_scripts(mode.to_string(), value.to_string(), browser).await })
}

#[tokio::test]
async fn find_aggregates_across_executors_and_tags_source() {
    let daemon = start_daemon().await;
    let chrome = paired_default(&daemon).await;
    let firefox = paired_executor(
        &daemon,
        PairedOptions { name: "firefox".into(), browser: "firefox".into(), ..Default::default() },
    )
    .await;

    // 不指定 --browser：两个在线执行器都查，结果按执行器合并并标注来源
    let p = spawn_find(&daemon, "text", "price", None).await;
    let q_chrome = chrome.ws.next().await;
    let q_firefox = firefox.ws.next().await;
    assert_eq!(q_chrome["type"], "query_find", "只读检索要发给执行器：{q_chrome}");
    assert_eq!(q_chrome["mode"], "text");
    assert_eq!(q_chrome["value"], "price");
    assert_eq!(q_firefox["type"], "query_find");
    assert_ne!(q_chrome["requestId"], q_firefox["requestId"], "每个执行器的请求 id 独立");
    chrome.ws.send(json!({
        "type": "find_result",
        "requestId": q_chrome["requestId"],
        "ok": true,
        "matches": [{"id": "/notes", "hits": [{"field": "source", "line": 3, "snippet": "const price = 1"}]}],
        "truncated": false,
    }));
    firefox.ws.send(json!({
        "type": "find_result",
        "requestId": q_firefox["requestId"],
        "ok": true,
        "matches": [{"id": "/orders", "hits": [{"field": "source", "line": 9, "snippet": "price"}]}],
        "truncated": true,
    }));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["query"], json!({"mode": "text", "value": "price"}));
    assert_eq!(v["truncated"], true, "任一执行器截断即整体标注 truncated");
    let matches = v["matches"].as_array().unwrap();
    assert_eq!(matches.len(), 2);
    let by_exec = |name: &str| matches.iter().find(|m| m["executor"] == name).unwrap();
    assert_eq!(by_exec("chrome")["browser"], "chrome");
    assert_eq!(by_exec("chrome")["id"], "/notes");
    assert_eq!(by_exec("chrome")["hits"][0]["line"], 3);
    assert_eq!(by_exec("firefox")["browser"], "firefox");
    assert_eq!(by_exec("firefox")["id"], "/orders");
    assert_eq!(by_exec("firefox")["hits"][0]["line"], 9);

    // --browser 只查指定执行器；值在宿主侧归一（method 大写）
    let p2 = spawn_find(&daemon, "method", "POST", Some("firefox")).await;
    let q = firefox.ws.next().await;
    assert_eq!(q["type"], "query_find");
    assert_eq!(q["mode"], "method");
    assert_eq!(q["value"], "POST");
    firefox.ws.send(json!({
        "type": "find_result",
        "requestId": q["requestId"],
        "ok": true,
        "matches": [{"id": "/pull", "methods": ["GET", "POST"]}],
        "truncated": false,
    }));
    let v2 = p2.await.unwrap().unwrap();
    assert_eq!(v2["query"], json!({"mode": "method", "value": "POST"}));
    assert_eq!(v2["matches"].as_array().unwrap().len(), 1);
    assert_eq!(v2["matches"][0]["executor"], "firefox");
    assert_eq!(v2["matches"][0]["browser"], "firefox");
    daemon.close().await;
}

#[tokio::test]
async fn find_validates_params_and_reports_executor_errors_and_offline() {
    let daemon = start_daemon().await;
    // 未配对：EXECUTOR_OFFLINE + 配对指引
    let none = daemon.find_scripts("text".into(), "x".into(), None).await;
    assert_eq!(err_code(&none), "EXECUTOR_OFFLINE");
    assert!(err_message(&none).contains("agentscript pair"), "{}", err_message(&none));
    let unknown = daemon
        .find_scripts("url".into(), "https://example.com/".into(), Some("safari"))
        .await;
    assert_eq!(err_code(&unknown), "EXECUTOR_NOT_FOUND");

    let paired = paired_default(&daemon).await;
    // 参数非法在宿主侧也被拒（不向执行器发请求）
    for (mode, value) in [
        ("regex", "x"),
        ("text", "   "),
        ("url", "not-a-url"),
        ("url", "ftp://example.com/x"),
        ("method", "TRACE"),
    ] {
        let r = daemon.find_scripts(mode.into(), value.into(), None).await;
        assert_eq!(err_code(&r), "INVALID_PARAMS", "{mode}/{value}: {}", err_message(&r));
    }

    // 执行器返回错误：原样传出
    let p = spawn_find(&daemon, "text", "x", None).await;
    let q = paired.ws.next().await;
    assert_eq!(q["type"], "query_find", "非法参数不应提前发出查询");
    paired.ws.send(json!({
        "type": "find_result",
        "requestId": q["requestId"],
        "ok": false,
        "error": {"code": "INVALID_PARAMS", "message": "检索值不能为空"},
    }));
    let r = p.await.unwrap();
    assert_eq!(err_code(&r), "INVALID_PARAMS");

    // 执行器在回结果前断开：立即 EXECUTOR_OFFLINE，不等 5 秒超时
    let p2 = spawn_find(&daemon, "text", "y", None).await;
    let q2 = paired.ws.next().await;
    assert_eq!(q2["type"], "query_find");
    paired.ws.close().await;
    let started = std::time::Instant::now();
    let r2 = p2.await.unwrap();
    assert_eq!(err_code(&r2), "EXECUTOR_OFFLINE");
    assert!(started.elapsed() < std::time::Duration::from_millis(2000), "不应等到 5 秒查询超时");
    daemon.close().await;
}

// ---- 调试诊断（run --debug / debug show / debug clear）----

#[tokio::test]
async fn run_debug_forwards_flag_and_returns_summary_for_success_and_failure() {
    let daemon = start_daemon().await;
    let paired = paired_default(&daemon).await;

    // 未带 --debug：invoke 帧不出现 debug 字段，结果也不带摘要
    let d = daemon.clone();
    let p = tokio::spawn(async move {
        d.run_capability_outcome("get-item", json!({"id": "a"}), None, false).await
    });
    let invoke = paired.ws.next().await;
    assert_eq!(invoke["type"], "invoke");
    assert!(invoke.get("debug").is_none(), "未调试不得带 debug 标志：{invoke}");
    paired.ws.send(json!({
        "type": "result", "id": invoke["id"], "result": {"title": "A"}
    }));
    let outcome = p.await.unwrap().unwrap();
    assert_eq!(outcome.result.unwrap(), json!({"title": "A"}));
    assert!(outcome.debug.is_none());

    let summary = json!({
        "debugId": "dbg-1",
        "expiresAt": "2026-01-01T00:05:00.000Z",
        "meta": {"browser": "chrome"},
        "catalog": {"page": [], "request": [], "runtime": []}
    });

    // 带 --debug：invoke 帧带 debug=true，成功结果里的 debug 摘要原样带回
    let d = daemon.clone();
    let p = tokio::spawn(async move {
        d.run_capability_outcome("get-item", json!({"id": "a"}), None, true).await
    });
    let invoke = paired.ws.next().await;
    assert_eq!(invoke["type"], "invoke");
    assert_eq!(invoke["debug"], true);
    paired.ws.send(json!({
        "type": "result", "id": invoke["id"], "result": {"title": "B"}, "debug": summary
    }));
    let outcome = p.await.unwrap().unwrap();
    assert_eq!(outcome.result.unwrap(), json!({"title": "B"}));
    assert_eq!(outcome.debug.unwrap(), summary);

    // 失败调用同样带回 debug 摘要
    let d = daemon.clone();
    let p = tokio::spawn(async move {
        d.run_capability_outcome("get-item", json!({"id": "a"}), None, true).await
    });
    let invoke = paired.ws.next().await;
    assert_eq!(invoke["debug"], true);
    paired.ws.send(json!({
        "type": "invoke_error", "id": invoke["id"], "code": "SCRIPT_ERROR", "message": "boom", "debug": summary
    }));
    let outcome = p.await.unwrap().unwrap();
    let err = outcome.result.unwrap_err();
    assert_eq!(err.code, "SCRIPT_ERROR");
    assert_eq!(outcome.debug.unwrap(), summary);

    daemon.close().await;
}

#[tokio::test]
async fn debug_show_fans_out_across_executors_and_prefers_expired_over_not_found() {
    let daemon = start_daemon().await;
    let chrome = paired_default(&daemon).await;
    let firefox = paired_executor(
        &daemon,
        PairedOptions { name: "firefox".into(), browser: "firefox".into(), ..Default::default() },
    )
    .await;

    // 1) 多执行器未指定 --browser：并行查询；chrome 过期、firefox 不存在 → 优先报过期
    let d = daemon.clone();
    let p = tokio::spawn(async move { d.debug_show("dbg-x".into(), None, vec![], None).await });
    let q1 = chrome.ws.next().await;
    let q2 = firefox.ws.next().await;
    assert_eq!(q1["type"], "query_debug");
    assert_eq!(q1["action"], "show");
    assert_eq!(q1["debugId"], "dbg-x");
    assert!(q1.get("section").is_none());
    assert!(q1.get("ids").is_none());
    assert_eq!(q2["type"], "query_debug");
    assert_ne!(q1["requestId"], q2["requestId"], "每个执行器的请求 id 独立");
    chrome.ws.send(json!({
        "type": "debug_result", "requestId": q1["requestId"], "ok": false,
        "error": {"code": "DEBUG_SNAPSHOT_EXPIRED", "message": "调试快照已过期"}
    }));
    firefox.ws.send(json!({
        "type": "debug_result", "requestId": q2["requestId"], "ok": false,
        "error": {"code": "DEBUG_SNAPSHOT_NOT_FOUND", "message": "没有找到"}
    }));
    let r = p.await.unwrap();
    assert_eq!(err_code(&r), "DEBUG_SNAPSHOT_EXPIRED");

    // 2) --browser 只问指定执行器，并透传 section 与多个 --id；命中者返回完整快照
    let d = daemon.clone();
    let p = tokio::spawn(async move {
        d.debug_show(
            "dbg-y".into(),
            Some("runtime".into()),
            vec!["runtime:error:1".into(), "page:1".into()],
            Some("firefox"),
        )
        .await
    });
    let q = firefox.ws.next().await;
    assert_eq!(q["type"], "query_debug");
    assert_eq!(q["action"], "show");
    assert_eq!(q["debugId"], "dbg-y");
    assert_eq!(q["section"], "runtime");
    assert_eq!(q["ids"], json!(["runtime:error:1", "page:1"]));
    firefox.ws.send(json!({
        "type": "debug_result", "requestId": q["requestId"], "ok": true,
        "debugId": "dbg-y", "capability": "/get-item", "name": "get-item", "browser": "firefox",
        "createdAt": "2026-01-01T00:00:00.000Z", "expiresAt": "2026-01-01T00:05:00.000Z",
        "meta": {"browser": "firefox"},
        "catalog": {"page": [], "request": [], "runtime": [{"id": "runtime:error:1", "kind": "error"}]},
        "details": {"page": [], "request": [], "runtime": [{"id": "runtime:error:1", "kind": "error", "code": "SCRIPT_ERROR"}]},
        "missing": ["page:1"]
    }));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["debugId"], "dbg-y");
    assert_eq!(v["capability"], "/get-item");
    assert_eq!(v["name"], "get-item");
    assert_eq!(v["browser"], "firefox");
    assert_eq!(v["createdAt"], "2026-01-01T00:00:00.000Z");
    assert_eq!(v["expiresAt"], "2026-01-01T00:05:00.000Z");
    assert_eq!(v["meta"]["browser"], "firefox");
    assert_eq!(v["details"]["runtime"][0]["code"], "SCRIPT_ERROR");
    assert_eq!(v["missing"], json!(["page:1"]));

    // 3) debug clear：广播给在线执行器，任一 cleared=true 即整体为 true
    let d = daemon.clone();
    let p = tokio::spawn(async move { d.debug_clear(Some("dbg-y".into()), None).await });
    let c = chrome.ws.next().await;
    let f = firefox.ws.next().await;
    assert_eq!(c["type"], "query_debug");
    assert_eq!(c["action"], "clear");
    assert_eq!(c["debugId"], "dbg-y");
    assert_eq!(f["type"], "query_debug");
    assert_eq!(f["action"], "clear");
    chrome.ws.send(json!({"type": "debug_result", "requestId": c["requestId"], "ok": true, "cleared": false}));
    firefox.ws.send(json!({"type": "debug_result", "requestId": f["requestId"], "ok": true, "cleared": true}));
    let cleared = p.await.unwrap().unwrap();
    assert_eq!(cleared["cleared"], true);

    daemon.close().await;
}

#[tokio::test]
async fn debug_show_validates_params_and_reports_executor_offline_fast() {
    let daemon = start_daemon().await;
    let none = daemon.debug_show("dbg-a".into(), None, vec![], None).await;
    assert_eq!(err_code(&none), "EXECUTOR_OFFLINE");
    assert!(err_message(&none).contains("agentscript pair"), "{}", err_message(&none));
    let unknown = daemon.debug_show("dbg-a".into(), None, vec![], Some("safari")).await;
    assert_eq!(err_code(&unknown), "EXECUTOR_NOT_FOUND");

    let paired = paired_default(&daemon).await;
    for bad in ["cookies", "page,request", "Runtime"] {
        let r = daemon.debug_show("dbg-a".into(), Some(bad.into()), vec![], None).await;
        assert_eq!(err_code(&r), "INVALID_PARAMS", "{bad}: {}", err_message(&r));
    }
    let blank = daemon.debug_show("   ".into(), None, vec![], None).await;
    assert_eq!(err_code(&blank), "INVALID_PARAMS");

    // 执行器在回结果前断开：立即 EXECUTOR_OFFLINE，不等 5 秒超时
    let d = daemon.clone();
    let p = tokio::spawn(async move { d.debug_show("dbg-a".into(), None, vec![], None).await });
    let q = paired.ws.next().await;
    assert_eq!(q["type"], "query_debug");
    paired.ws.close().await;
    let started = std::time::Instant::now();
    let r = p.await.unwrap();
    assert_eq!(err_code(&r), "EXECUTOR_OFFLINE");
    assert!(started.elapsed() < std::time::Duration::from_millis(2000), "不应等到 5 秒查询超时");
    daemon.close().await;
}

// ---- 开发会话观测交付（capture show / wait / clear，P2.4 / ADR-0028）----

#[tokio::test]
async fn capture_show_wait_clear_fans_out_and_prioritizes_errors() {
    let daemon = start_daemon().await;
    let chrome = paired_default(&daemon).await;
    let firefox = paired_executor(
        &daemon,
        PairedOptions { name: "firefox".into(), browser: "firefox".into(), ..Default::default() },
    )
    .await;

    // 1) show 多执行器并行：错误按 DEV_SESSION_ENDED > WAIT_TIMEOUT > DEV_SESSION_REQUIRED 优先
    let d = daemon.clone();
    let p = tokio::spawn(async move { d.capture("show".into(), None, vec![], None, None).await });
    let q1 = chrome.ws.next().await;
    let q2 = firefox.ws.next().await;
    assert_eq!(q1["type"], "query_capture");
    assert_eq!(q1["action"], "show");
    assert!(q1.get("section").is_none());
    assert!(q1.get("ids").is_none());
    assert!(q1.get("waitMs").is_none());
    assert_eq!(q2["type"], "query_capture");
    assert_ne!(q1["requestId"], q2["requestId"]);
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q1["requestId"], "ok": false,
        "error": {"code": "DEV_SESSION_REQUIRED", "message": "没有开发会话"}
    }));
    firefox.ws.send(json!({
        "type": "capture_result", "requestId": q2["requestId"], "ok": false,
        "error": {"code": "DEV_SESSION_ENDED", "message": "开发会话已结束"}
    }));
    let r = p.await.unwrap();
    assert_eq!(err_code(&r), "DEV_SESSION_ENDED");

    // WAIT_TIMEOUT 优先于 DEV_SESSION_REQUIRED
    let d = daemon.clone();
    let p = tokio::spawn(async move { d.capture("show".into(), None, vec![], None, None).await });
    let q1 = chrome.ws.next().await;
    let q2 = firefox.ws.next().await;
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q1["requestId"], "ok": false,
        "error": {"code": "WAIT_TIMEOUT", "message": "等待超时"}
    }));
    firefox.ws.send(json!({
        "type": "capture_result", "requestId": q2["requestId"], "ok": false,
        "error": {"code": "DEV_SESSION_REQUIRED", "message": "没有开发会话"}
    }));
    let r = p.await.unwrap();
    assert_eq!(err_code(&r), "WAIT_TIMEOUT");

    // 2) show 指定 --browser 与 section/ids 透传；命中者返回清单/选读
    let d = daemon.clone();
    let p = tokio::spawn(async move {
        d.capture(
            "show".into(),
            Some("page".into()),
            vec!["page:1".into(), "req:1".into()],
            None,
            Some("firefox"),
        )
        .await
    });
    let q = firefox.ws.next().await;
    assert_eq!(q["type"], "query_capture");
    assert_eq!(q["action"], "show");
    assert_eq!(q["section"], "page");
    assert_eq!(q["ids"], json!(["page:1", "req:1"]));
    firefox.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": true,
        "state": "active", "sessionId": "s1", "revision": 3,
        "createdAt": "2026-01-01T00:00:00.000Z", "expiresAt": "2026-01-01T00:15:00.000Z",
        "observedAt": "2026-01-01T00:01:00.000Z",
        "envelope": {
            "kind": "observation", "version": 1,
            "meta": {"browser": "firefox", "origin": "https://app.test", "endedAt": null},
            "catalog": {"page": [{"id": "page:1"}], "request": [], "runtime": []}
        },
        "details": {"page": [{"id": "page:1", "html": "<p>ok</p>"}], "request": [], "runtime": []},
        "missing": [],
        "unknownField": "dropped",
    }));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["state"], "active");
    assert_eq!(v["sessionId"], "s1");
    assert_eq!(v["revision"], 3);
    assert_eq!(v["envelope"]["catalog"]["page"][0]["id"], "page:1");
    assert_eq!(v["details"]["page"][0]["html"], "<p>ok</p>");
    assert_eq!(v["missing"], json!([]));
    assert!(v.get("unknownField").is_none(), "只转发白名单字段：{v}");

    // 3) wait：默认不传 waitMs 时也显式下发默认 90s？调用方传 waitMs 时透传
    let d = daemon.clone();
    let p = tokio::spawn(async move { d.capture("wait".into(), None, vec![], Some(1500), None).await });
    let q = chrome.ws.next().await;
    let q2 = firefox.ws.next().await;
    assert_eq!(q["type"], "query_capture");
    assert_eq!(q["action"], "wait");
    assert_eq!(q["waitMs"], 1500);
    assert_eq!(q2["action"], "wait");
    assert_eq!(q2["waitMs"], 1500);
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": true,
        "state": "active", "sessionId": "s2", "revision": 1,
        "envelope": {"kind": "observation", "version": 1, "meta": {}, "catalog": {"page": [], "request": [], "runtime": []}},
        "reason": "observations", "waitedMs": 120
    }));
    firefox.ws.send(json!({
        "type": "capture_result", "requestId": q2["requestId"], "ok": false,
        "error": {"code": "WAIT_TIMEOUT", "message": "等待超时"}
    }));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["state"], "active");
    assert_eq!(v["reason"], "observations");
    assert_eq!(v["waitedMs"], 120);
    assert!(v.get("details").is_none(), "未选读时不带 details");

    // 4) wait 未指定 waitMs：宿主补默认值下发
    let d = daemon.clone();
    let p = tokio::spawn(async move { d.capture("wait".into(), None, vec![], None, None).await });
    let q = chrome.ws.next().await;
    let q2 = firefox.ws.next().await;
    assert_eq!(q["action"], "wait");
    assert_eq!(q["waitMs"], 90_000);
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": true,
        "state": "frozen", "snapshotId": "cap-1", "envelope": {"kind": "observation"}, "reason": "frozen"
    }));
    firefox.ws.send(json!({
        "type": "capture_result", "requestId": q2["requestId"], "ok": false,
        "error": {"code": "DEV_SESSION_REQUIRED", "message": "没有开发会话"}
    }));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["state"], "frozen");
    assert_eq!(v["snapshotId"], "cap-1");
    assert_eq!(v["reason"], "frozen");

    // 5) clear：广播给在线执行器，任一 cleared=true 即整体为 true
    let d = daemon.clone();
    let p = tokio::spawn(async move { d.capture("clear".into(), None, vec![], None, None).await });
    let c = chrome.ws.next().await;
    let f = firefox.ws.next().await;
    assert_eq!(c["type"], "query_capture");
    assert_eq!(c["action"], "clear");
    assert!(c.get("waitMs").is_none());
    assert_eq!(f["action"], "clear");
    chrome.ws.send(json!({"type": "capture_result", "requestId": c["requestId"], "ok": true, "cleared": false}));
    firefox.ws.send(json!({"type": "capture_result", "requestId": f["requestId"], "ok": true, "cleared": true}));
    let cleared = p.await.unwrap().unwrap();
    assert_eq!(cleared, json!({"cleared": true}));

    // clear 都没清到时返回 cleared=false
    let d = daemon.clone();
    let p = tokio::spawn(async move { d.capture("clear".into(), None, vec![], None, None).await });
    let c = chrome.ws.next().await;
    let f = firefox.ws.next().await;
    chrome.ws.send(json!({"type": "capture_result", "requestId": c["requestId"], "ok": true, "cleared": false}));
    firefox.ws.send(json!({"type": "capture_result", "requestId": f["requestId"], "ok": true, "cleared": false}));
    let cleared = p.await.unwrap().unwrap();
    assert_eq!(cleared["cleared"], false);

    daemon.close().await;
}

#[tokio::test]
async fn capture_list_merges_with_executor_details_and_empty_hint() {
    let daemon = start_daemon().await;
    let chrome = paired_default(&daemon).await;
    let firefox = paired_executor(
        &daemon,
        PairedOptions { name: "firefox".into(), browser: "firefox".into(), ..Default::default() },
    )
    .await;

    // 1) 有数据：active/snapshots 带 executor；executors 列出各执行器；无 hint
    let d = daemon.clone();
    let p = tokio::spawn(async move { d.capture("list".into(), None, vec![], None, None).await });
    let q1 = chrome.ws.next().await;
    let q2 = firefox.ws.next().await;
    assert_eq!(q1["type"], "query_capture");
    assert_eq!(q1["action"], "list");
    assert_eq!(q2["action"], "list");
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q1["requestId"], "ok": true,
        "active": null,
        "snapshots": [{"snapshotId": "cap-2", "createdAt": "2026-01-02T00:00:00.000Z"}],
        "count": 1, "storageFailed": false
    }));
    firefox.ws.send(json!({
        "type": "capture_result", "requestId": q2["requestId"], "ok": true,
        "active": {"sessionId": "s9", "tabs": 1},
        "snapshots": [{"snapshotId": "cap-1", "createdAt": "2026-01-01T00:00:00.000Z"}],
        "count": 1, "storageFailed": true
    }));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["active"]["sessionId"], "s9");
    assert_eq!(v["active"]["executor"], "firefox");
    assert_eq!(v["count"], 2);
    assert_eq!(v["snapshots"][0]["snapshotId"], "cap-1", "按 createdAt 排序");
    assert_eq!(v["snapshots"][0]["executor"], "firefox");
    assert_eq!(v["snapshots"][1]["executor"], "chrome");
    assert_eq!(v["storageFailed"], true);
    let exec = v["executors"].as_array().expect("list 应带 executors 明细");
    assert_eq!(exec.len(), 2);
    assert_eq!(exec[0]["name"], "chrome");
    assert_eq!(exec[0]["count"], 1);
    assert_eq!(exec[0]["active"], json!(null));
    assert_eq!(exec[1]["active"]["sessionId"], "s9");
    assert_eq!(exec[1]["storageFailed"], true);
    assert!(v.get("hint").is_none(), "有数据时不带 hint：{v}");

    // 2) 空结果：active=null 且无快照 → hint；部分执行器失败保留 error 项
    let d = daemon.clone();
    let p = tokio::spawn(async move { d.capture("list".into(), None, vec![], None, None).await });
    let q1 = chrome.ws.next().await;
    let q2 = firefox.ws.next().await;
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q1["requestId"], "ok": false,
        "error": {"code": "EXECUTOR_OFFLINE", "message": "执行器离线"}
    }));
    firefox.ws.send(json!({
        "type": "capture_result", "requestId": q2["requestId"], "ok": true,
        "active": null, "snapshots": [], "count": 0, "storageFailed": false
    }));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["count"], 0);
    let exec = v["executors"].as_array().unwrap();
    assert_eq!(exec[0]["error"]["code"], "EXECUTOR_OFFLINE");
    let hint = v["hint"].as_str().expect("空结果应带 hint");
    assert!(hint.contains("chrome") && hint.contains("firefox"), "{hint}");
    assert!(hint.contains("部分执行器查询失败"), "{hint}");
    assert!(hint.contains("--browser"), "{hint}");

    // 3) 指定 --browser 的空结果同样带 hint，且只列该执行器
    let d = daemon.clone();
    let p = tokio::spawn(async move {
        d.capture_query(CaptureQuery {
            action: "list".into(),
            browser: Some("firefox".into()),
            ..Default::default()
        })
        .await
    });
    let q = firefox.ws.next().await;
    assert_eq!(q["action"], "list");
    firefox.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": true,
        "active": null, "snapshots": [], "count": 0, "storageFailed": false
    }));
    let v = p.await.unwrap().unwrap();
    let hint = v["hint"].as_str().unwrap();
    assert!(hint.contains("firefox"), "{hint}");
    assert!(!hint.contains("chrome"), "{hint}");
    assert_eq!(v["executors"].as_array().unwrap().len(), 1);

    // 4) --full：items 也带 executor
    let d = daemon.clone();
    let p = tokio::spawn(async move {
        d.capture_query(CaptureQuery { action: "list".into(), full: true, ..Default::default() }).await
    });
    let q1 = chrome.ws.next().await;
    let q2 = firefox.ws.next().await;
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q1["requestId"], "ok": true,
        "active": null, "snapshots": [], "count": 0, "storageFailed": false,
        "items": [{"snapshotId": "cap-a", "envelope": {"kind": "observation"}}]
    }));
    firefox.ws.send(json!({
        "type": "capture_result", "requestId": q2["requestId"], "ok": true,
        "active": null, "snapshots": [], "count": 0, "storageFailed": false,
        "items": [{"snapshotId": "cap-b", "envelope": {"kind": "observation"}}]
    }));
    let v = p.await.unwrap().unwrap();
    let items = v["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["executor"], "chrome");
    assert_eq!(items[1]["executor"], "firefox");
    assert!(v.get("hint").is_some(), "两执行器都为空仍提示");

    daemon.close().await;
}

#[tokio::test]
async fn capture_validates_params_and_reports_executor_offline_fast() {
    let daemon = start_daemon().await;
    let none = daemon.capture("show".into(), None, vec![], None, None).await;
    assert_eq!(err_code(&none), "EXECUTOR_OFFLINE");
    assert!(err_message(&none).contains("agentscript pair"), "{}", err_message(&none));
    let unknown = daemon.capture("show".into(), None, vec![], None, Some("safari")).await;
    assert_eq!(err_code(&unknown), "EXECUTOR_NOT_FOUND");

    let paired = paired_default(&daemon).await;
    for (action, section, ids, wait_ms) in [
        ("freeze", None, vec![], None),
        ("wait", Some("page"), vec![], None),
        ("wait", None, vec!["page:1"], None),
        ("clear", Some("page"), vec![], None),
        ("clear", None, vec!["page:1"], None),
        ("show", Some("cookies"), vec![], None),
        ("show", None, vec![], Some(1000)),
        ("clear", None, vec![], Some(1000)),
        ("wait", None, vec![], Some(0)),
        ("wait", None, vec![], Some(90_001)),
    ] {
        let r = daemon
            .capture(
                action.into(),
                section.map(Into::into),
                ids.iter().map(|s| s.to_string()).collect(),
                wait_ms,
                None,
            )
            .await;
        assert_eq!(
            err_code(&r),
            "INVALID_PARAMS",
            "{action} {section:?} {ids:?} {wait_ms:?}: {}",
            err_message(&r)
        );
    }

    // 执行器在回结果前断开：立即 EXECUTOR_OFFLINE，不等查询超时
    let d = daemon.clone();
    let p = tokio::spawn(async move { d.capture("show".into(), None, vec![], None, None).await });
    let q = paired.ws.next().await;
    assert_eq!(q["type"], "query_capture");
    paired.ws.close().await;
    let started = std::time::Instant::now();
    let r = p.await.unwrap();
    assert_eq!(err_code(&r), "EXECUTOR_OFFLINE");
    assert!(started.elapsed() < std::time::Duration::from_millis(2000), "不应等到查询超时");
    daemon.close().await;
}

#[tokio::test]
async fn capture_query_filters_list_merge_and_wait_after() {
    let daemon = start_daemon().await;
    let chrome = paired_default(&daemon).await;
    let firefox = paired_executor(
        &daemon,
        PairedOptions { name: "firefox".into(), browser: "firefox".into(), ..Default::default() },
    )
    .await;

    // 1) show 新过滤参数透传：帧字段 requestType 不覆盖 type；snapshotId/type/sameOrigin/filter/limit
    let d = daemon.clone();
    let p = tokio::spawn(async move {
        d.capture_query(CaptureQuery {
            action: "show".into(),
            section: Some("request".into()),
            ids: vec!["req:1".into()],
            snapshot_id: Some("cap-7".into()),
            request_type: Some("xhr".into()),
            same_origin: true,
            filter: Some("api".into()),
            limit: Some(5),
            browser: Some("firefox".into()),
            ..Default::default()
        })
        .await
    });
    let q = firefox.ws.next().await;
    assert_eq!(q["type"], "query_capture");
    assert_eq!(q["action"], "show");
    assert_eq!(q["snapshotId"], "cap-7");
    assert_eq!(q["requestType"], "xhr", "{q}");
    assert_eq!(q["sameOrigin"], true);
    assert_eq!(q["filter"], "api");
    assert_eq!(q["limit"], 5);
    assert_eq!(q["section"], "request");
    assert_eq!(q["ids"], json!(["req:1"]));
    firefox.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": true,
        "state": "frozen", "snapshotId": "cap-7",
        "envelope": {"kind": "observation"},
        "details": {"page": [], "request": [{"id": "req:1"}], "runtime": []}
    }));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["snapshotId"], "cap-7");
    assert_eq!(v["details"]["request"][0]["id"], "req:1");

    // 2) list 合并：各执行器快照按 createdAt 排序，count 累加，storageFailed 取或，active 取首个非 null；full 合并 items
    let d = daemon.clone();
    let p = tokio::spawn(async move {
        d.capture_query(CaptureQuery { action: "list".into(), full: true, ..Default::default() }).await
    });
    let q1 = chrome.ws.next().await;
    let q2 = firefox.ws.next().await;
    assert_eq!(q1["type"], "query_capture");
    assert_eq!(q1["action"], "list");
    assert_eq!(q1["full"], true);
    assert_eq!(q2["action"], "list");
    assert_eq!(q2["full"], true);
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q1["requestId"], "ok": true,
        "active": {"sessionId": "s-chrome"},
        "snapshots": [{"snapshotId": "cap-b", "createdAt": "2026-01-01T00:02:00.000Z"}],
        "count": 1, "storageFailed": false,
        "items": [{"snapshotId": "cap-b", "envelope": {"kind": "observation"}}]
    }));
    firefox.ws.send(json!({
        "type": "capture_result", "requestId": q2["requestId"], "ok": true,
        "active": null,
        "snapshots": [{"snapshotId": "cap-a", "createdAt": "2026-01-01T00:01:00.000Z"}],
        "count": 1, "storageFailed": true,
        "items": [{"snapshotId": "cap-a", "envelope": {"kind": "observation"}}]
    }));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["ok"], true);
    assert_eq!(v["active"]["sessionId"], "s-chrome");
    assert_eq!(v["count"], 2);
    assert_eq!(v["snapshots"][0]["snapshotId"], "cap-a", "合并结果按 createdAt 排序");
    assert_eq!(v["snapshots"][1]["snapshotId"], "cap-b");
    assert_eq!(v["storageFailed"], true);
    assert_eq!(v["items"].as_array().unwrap().len(), 2);

    // list 不带 full：不请求 full，也不合并 items
    let d = daemon.clone();
    let p = tokio::spawn(async move {
        d.capture_query(CaptureQuery { action: "list".into(), browser: Some("chrome".into()), ..Default::default() }).await
    });
    let q = chrome.ws.next().await;
    assert!(q.get("full").is_none());
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": true,
        "snapshots": [], "count": 0, "storageFailed": false,
        "items": [{"snapshotId": "should-drop"}]
    }));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["count"], 0);
    assert!(v.get("items").is_none(), "非 full 不返回 items：{v}");

    // list：一个失败一个成功 → 成功优先；全失败按错误优先级（WAIT_TIMEOUT 优先于 DEV_SESSION_REQUIRED）
    let d = daemon.clone();
    let p = tokio::spawn(async move {
        d.capture_query(CaptureQuery { action: "list".into(), ..Default::default() }).await
    });
    let q1 = chrome.ws.next().await;
    let q2 = firefox.ws.next().await;
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q1["requestId"], "ok": false,
        "error": {"code": "DEV_SESSION_REQUIRED", "message": "没有开发会话"}
    }));
    firefox.ws.send(json!({
        "type": "capture_result", "requestId": q2["requestId"], "ok": true,
        "snapshots": [{"snapshotId": "cap-f", "createdAt": "2026-01-01T00:03:00.000Z"}],
        "count": 1, "storageFailed": false
    }));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["count"], 1);
    assert_eq!(v["snapshots"][0]["snapshotId"], "cap-f");

    let d = daemon.clone();
    let p = tokio::spawn(async move {
        d.capture_query(CaptureQuery { action: "list".into(), ..Default::default() }).await
    });
    let q1 = chrome.ws.next().await;
    let q2 = firefox.ws.next().await;
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q1["requestId"], "ok": false,
        "error": {"code": "DEV_SESSION_REQUIRED", "message": "没有开发会话"}
    }));
    firefox.ws.send(json!({
        "type": "capture_result", "requestId": q2["requestId"], "ok": false,
        "error": {"code": "WAIT_TIMEOUT", "message": "等待超时"}
    }));
    let r = p.await.unwrap();
    assert_eq!(err_code(&r), "WAIT_TIMEOUT", "list 全失败按错误优先级");

    // 3) wait --after 透传
    let d = daemon.clone();
    let p = tokio::spawn(async move {
        d.capture_query(CaptureQuery {
            action: "wait".into(),
            after: Some("cap-1".into()),
            wait_ms: Some(2500),
            browser: Some("chrome".into()),
            ..Default::default()
        })
        .await
    });
    let q = chrome.ws.next().await;
    assert_eq!(q["action"], "wait");
    assert_eq!(q["after"], "cap-1");
    assert_eq!(q["waitMs"], 2500);
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": true,
        "state": "frozen", "snapshotId": "cap-2", "reason": "frozen",
        "envelope": {"kind": "observation"}
    }));
    let v = p.await.unwrap().unwrap();
    assert_eq!(v["snapshotId"], "cap-2");
    assert_eq!(v["reason"], "frozen");

    // 4) 宿主侧校验组合非法（直接 INVALID_PARAMS，不下发帧）
    for q in [
        CaptureQuery { action: "list".into(), full: true, after: Some("cap-1".into()), ..Default::default() },
        CaptureQuery { action: "show".into(), full: true, ..Default::default() },
        CaptureQuery { action: "wait".into(), request_type: Some("xhr".into()), ..Default::default() },
        CaptureQuery { action: "clear".into(), limit: Some(2), ..Default::default() },
        CaptureQuery { action: "show".into(), limit: Some(0), ..Default::default() },
    ] {
        let r = daemon.capture_query(q).await;
        assert_eq!(err_code(&r), "INVALID_PARAMS", "{}", err_message(&r));
    }

    daemon.close().await;
}
