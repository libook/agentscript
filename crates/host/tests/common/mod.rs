#![allow(dead_code)]
// 集成测试共用的 mock 执行器（真实 WebSocket 客户端）与配对辅助。
use agentscript_host::daemon::{Daemon, DaemonOptions};
use agentscript_host::protocol::HOST_VERSION;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message as TMessage;

pub const EXT_ORIGIN: &str = "chrome-extension://testext";

pub fn cap() -> Value {
    json!({
        "name": "get-item",
        "matches": ["https://example.com/items/*"],
        "entry": "https://example.com/items/{{id}}",
        "timeoutSeconds": 30,
        "visible": false,
        "contract": {
            "params": {"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"]},
            "returns": null
        }
    })
}

pub async fn start_daemon() -> Daemon {
    Daemon::start(DaemonOptions { port: 0, state_dir: None, ..Default::default() })
        .await
        .expect("启动守护进程失败")
}

pub struct MockCaps {
    pub caps: Vec<Value>,
    pub caps_all: Option<Vec<Value>>,
}

enum OutCmd {
    Text(String),
    Close,
}

pub struct MockWs {
    out: mpsc::UnboundedSender<OutCmd>,
    incoming: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<Value>>>,
    caps: Arc<Mutex<MockCaps>>,
    task: JoinHandle<()>,
}

pub async fn open_ws(port: u16, origin: &str) -> Result<MockWs, String> {
    let url = format!("ws://127.0.0.1:{port}/executor");
    let mut req = url.into_client_request().map_err(|e| e.to_string())?;
    req.headers_mut()
        .insert("origin", HeaderValue::from_str(origin).map_err(|e| e.to_string())?);
    let (stream, _resp) = connect_async(req).await.map_err(|e| e.to_string())?;
    let (mut sink, mut read) = stream.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutCmd>();
    let (in_tx, in_rx) = mpsc::unbounded_channel::<Value>();
    let caps = Arc::new(Mutex::new(MockCaps { caps: vec![cap()], caps_all: None }));
    let caps_task = caps.clone();
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                out = out_rx.recv() => {
                    match out {
                        Some(OutCmd::Text(text)) => {
                            if sink.send(TMessage::Text(text)).await.is_err() { break; }
                        }
                        _ => {
                            let _ = sink.send(TMessage::Close(None)).await;
                            break;
                        }
                    }
                }
                msg = read.next() => {
                    match msg {
                        Some(Ok(TMessage::Text(text))) => {
                            let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
                            if v.get("type").and_then(|t| t.as_str()) == Some("query_capabilities") {
                                let include_disabled = v.get("includeDisabled") == Some(&Value::Bool(true));
                                let list = {
                                    let guard = caps_task.lock().unwrap();
                                    if include_disabled {
                                        guard.caps_all.clone().unwrap_or_else(|| guard.caps.clone())
                                    } else {
                                        guard.caps.clone()
                                    }
                                };
                                let reply = json!({
                                    "type": "capabilities",
                                    "requestId": v.get("requestId").cloned().unwrap_or(Value::Null),
                                    "capabilities": list
                                });
                                if sink.send(TMessage::Text(reply.to_string())).await.is_err() { break; }
                                continue;
                            }
                            if in_tx.send(v).is_err() { break; }
                        }
                        Some(Ok(TMessage::Close(_))) | None => break,
                        Some(Ok(_)) => {}
                        Some(Err(_)) => break,
                    }
                }
            }
        }
    });
    Ok(MockWs {
        out: out_tx,
        incoming: Arc::new(tokio::sync::Mutex::new(in_rx)),
        caps,
        task,
    })
}

impl MockWs {
    pub fn send(&self, value: Value) {
        let _ = self.out.send(OutCmd::Text(value.to_string()));
    }

    pub fn send_raw(&self, text: &str) {
        let _ = self.out.send(OutCmd::Text(text.to_string()));
    }

    pub fn set_caps(&self, caps: Vec<Value>) {
        self.caps.lock().unwrap().caps = caps;
    }

    pub fn set_caps_all(&self, caps: Vec<Value>) {
        self.caps.lock().unwrap().caps_all = Some(caps);
    }

    pub async fn next(&self) -> Value {
        let mut guard = self.incoming.lock().await;
        let msg = tokio::time::timeout(std::time::Duration::from_secs(10), guard.recv())
            .await
            .expect("等待消息超时")
            .expect("连接已关闭");
        msg
    }

    pub async fn close(&self) {
        let _ = self.out.send(OutCmd::Close);
    }

    /// 模拟 TCP 被粗暴掐断（不发送关闭帧）。
    pub fn abort(&self) {
        self.task.abort();
    }
}

impl Drop for MockWs {
    fn drop(&mut self) {
        let _ = self.out.send(OutCmd::Close);
    }
}

pub struct PairedOptions {
    pub name: String,
    pub browser: String,
    pub capabilities: Vec<Value>,
    pub concurrency: Option<Value>,
    pub version: Option<String>,
    pub include_version: bool,
}

impl Default for PairedOptions {
    fn default() -> Self {
        Self {
            name: "chrome".into(),
            browser: "chrome".into(),
            capabilities: vec![cap()],
            concurrency: Some(json!(4)),
            version: Some(HOST_VERSION.to_string()),
            include_version: true,
        }
    }
}

pub struct PairedExecutor {
    pub ws: MockWs,
    pub credential: String,
    pub name: String,
    pub paired: Value,
    pub hello: Value,
}

pub async fn paired_executor(daemon: &Daemon, opts: PairedOptions) -> PairedExecutor {
    let token = daemon.create_pair_token().await;
    let page = open_ws(daemon.port(), &format!("http://127.0.0.1:{}", daemon.port()))
        .await
        .expect("连接配对页失败");
    page.send(json!({"type": "pair", "token": token}));
    let confirmed = page.next().await;
    assert_eq!(confirmed["type"], "pair_confirmed");
    let ws = open_ws(daemon.port(), EXT_ORIGIN).await.expect("连接执行器失败");
    ws.set_caps(opts.capabilities.clone());
    ws.send(json!({"type": "pair", "token": token, "browser": opts.browser, "name": opts.name}));
    let paired = ws.next().await;
    assert_eq!(paired["type"], "paired", "配对失败：{paired}");
    let mut hello_msg = serde_json::Map::new();
    hello_msg.insert("type".into(), Value::String("hello".into()));
    hello_msg.insert("credential".into(), paired["credential"].clone());
    hello_msg.insert("capabilities".into(), Value::Array(opts.capabilities.clone()));
    if let Some(c) = &opts.concurrency {
        hello_msg.insert("concurrency".into(), c.clone());
    }
    if opts.include_version {
        if let Some(v) = &opts.version {
            hello_msg.insert("version".into(), Value::String(v.clone()));
        }
    }
    ws.send(Value::Object(hello_msg));
    let hello = ws.next().await;
    if opts.include_version && opts.version.as_deref() == Some(HOST_VERSION) {
        assert_eq!(hello["type"], "hello_ok", "握手失败：{hello}");
    }
    page.close().await;
    PairedExecutor {
        ws,
        credential: paired["credential"].as_str().unwrap_or("").to_string(),
        name: paired["name"].as_str().unwrap_or("").to_string(),
        paired,
        hello,
    }
}

pub async fn paired_default(daemon: &Daemon) -> PairedExecutor {
    paired_executor(daemon, PairedOptions::default()).await
}

pub fn sleep_ms(ms: u64) -> tokio::time::Sleep {
    tokio::time::sleep(std::time::Duration::from_millis(ms))
}

pub fn temp_dir(prefix: &str) -> std::path::PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
        "{prefix}-{}-{}-{}",
        std::process::id(),
        nanos,
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

pub fn version_with(patch_delta: i64, minor_delta: i64, major_delta: i64) -> String {
    let v = agentscript_host::protocol::parse_version(HOST_VERSION).unwrap();
    format!(
        "{}.{}.{}",
        v.major as i64 + major_delta,
        v.minor as i64 + minor_delta,
        std::cmp::max(0, v.patch as i64 + patch_delta)
    )
}

pub fn sorted_keys(v: &Value) -> Vec<String> {
    let mut keys: Vec<String> = v.as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default();
    keys.sort();
    keys
}

pub fn spawn_run(
    daemon: &Daemon,
    query: &str,
    params: Value,
    browser: Option<&str>,
) -> JoinHandle<agentscript_host::state::ApiResult> {
    let d = daemon.clone();
    let q = query.to_string();
    let b = browser.map(|s| s.to_string());
    tokio::spawn(async move { d.run_capability(&q, params, b.as_deref()).await })
}

pub async fn start_daemon_with(port: u16, state_dir: Option<std::path::PathBuf>, stop_grace_ms: u64, cancel_confirm_ms: u64) -> Daemon {
    Daemon::start(DaemonOptions { port, state_dir, stop_grace_ms, cancel_confirm_ms, on_stop: None })
        .await
        .expect("启动守护进程失败")
}

