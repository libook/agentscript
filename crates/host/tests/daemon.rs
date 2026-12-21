// 由 packages/host/test/daemon.test.js 与 channel.test.js 移植的行为测试（ADR-0022）。
mod common;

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
