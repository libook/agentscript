// 守护进程状态机：单 owner 事件循环（ADR-0024）。
// 所有可变状态都在这里串行迁移；连接任务与 HTTP 处理只负责 IO 与解析。
use crate::protocol::{
    CAPTURE_QUERY_TIMEOUT_MS, DEBUG_QUERY_TIMEOUT_MS, DEFAULT_CONCURRENCY, FIND_QUERY_TIMEOUT_MS,
    HOST_VERSION, INSTALL_OFFER_TIMEOUT_MS, INVOCATION_CANCELLED_QUEUED_MESSAGE, OFFLINE_GRACE_MS,
    PAIR_TOKEN_TTL_MS, QUERY_CAPABILITIES_TIMEOUT_MS, RESULT_LIMIT_BYTES,
};
use crate::util::{
    base64url_encode, iso_now, js_nullish_string, js_string, new_host_session_id, now_ms,
    random_bytes, uuid_v4,
};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

pub type Reply<T> = oneshot::Sender<T>;
pub type ApiResult = Result<Value, ErrorObj>;

// `run --debug` 的调用结果：result 与 debug 摘要（debugId/expiresAt/清单）分开带回，
// 由 /ipc/run 原样并排输出，不污染脚本自身返回值。
#[derive(Debug, Clone)]
pub struct InvocationOutcome {
    pub result: ApiResult,
    pub debug: Option<Value>,
}

#[derive(Debug, Clone)]
pub struct ErrorObj {
    pub code: String,
    pub message: String,
    // 仅解析类错误带行号（`agentscript install` 转发扩展的 JS_SYNTAX_ERROR / JS_ENTRY_SHAPE）
    pub line: Option<u64>,
}

impl ErrorObj {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_string(), message: message.into(), line: None }
    }

    pub fn with_line(code: &str, message: impl Into<String>, line: Option<u64>) -> Self {
        Self { code: code.to_string(), message: message.into(), line }
    }

    pub fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("code".into(), Value::String(self.code.clone()));
        map.insert("message".into(), Value::String(self.message.clone()));
        if let Some(line) = self.line {
            map.insert("line".into(), json!(line));
        }
        Value::Object(map)
    }
}

#[derive(Debug, Clone)]
pub struct CancelOutcome {
    pub id: String,
    pub cancelled: bool,
    pub reason: Option<String>,
}

impl CancelOutcome {
    pub fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("id".into(), Value::String(self.id.clone()));
        map.insert("cancelled".into(), Value::Bool(self.cancelled));
        if let Some(reason) = &self.reason {
            map.insert("reason".into(), Value::String(reason.clone()));
        }
        Value::Object(map)
    }
}

pub enum CancelStep {
    Done(CancelOutcome),
    Wait { id: String, rx: oneshot::Receiver<CancelOutcome> },
}

#[derive(Debug, Clone)]
pub enum OutMsg {
    Text(String),
    Close,
    Terminate,
}

#[derive(Debug, Clone)]
pub struct ExecutorStatus {
    pub name: String,
    pub browser: String,
    pub online: bool,
    pub running: u32,
    pub queued: u32,
    pub concurrency: u32,
    pub extension_version: String,
    pub compatible: Option<bool>,
    pub incompatible_reason: Option<String>,
}

impl ExecutorStatus {
    pub fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("name".into(), Value::String(self.name.clone()));
        map.insert("browser".into(), Value::String(self.browser.clone()));
        map.insert("online".into(), Value::Bool(self.online));
        map.insert("running".into(), json!(self.running));
        map.insert("queued".into(), json!(self.queued));
        map.insert("concurrency".into(), json!(self.concurrency));
        map.insert("extensionVersion".into(), Value::String(self.extension_version.clone()));
        map.insert(
            "compatible".into(),
            self.compatible.map(Value::Bool).unwrap_or(Value::Null),
        );
        map.insert(
            "incompatibleReason".into(),
            self.incompatible_reason.clone().map(Value::String).unwrap_or(Value::Null),
        );
        Value::Object(map)
    }
}

#[derive(Debug, Clone)]
pub struct CredentialInfo {
    pub name: String,
    pub browser: String,
}

#[derive(Debug, Clone)]
pub struct Snapshot {
    pub executors: Vec<ExecutorStatus>,
    pub credentials: Vec<CredentialInfo>,
}

pub enum Event {
    Snapshot { reply: Reply<Snapshot> },
    Tasks { browser: Option<String>, reply: Reply<Vec<Value>> },
    CancelPlan { ids: Vec<String>, reply: Reply<Vec<CancelStep>> },
    CancelQueued { browser: Option<String>, reply: Reply<Vec<String>> },
    CreatePairToken { reply: Reply<String> },
    RequestStop { reply: Reply<Value> },
    IsStopping { reply: Reply<bool> },
    PairStatus { token: String, reply: Reply<Option<String>> },
    Unpair { name: String, reply: Reply<bool> },
    SetConcurrency { name: String, value: Value, reply: Reply<bool> },
    StartQuery {
        executor_name: String,
        include_disabled: bool,
        reply: Reply<Option<oneshot::Receiver<Vec<Value>>>>,
    },
    StartSourceQuery {
        executor_name: String,
        capability: String,
        reply: Reply<Option<oneshot::Receiver<ApiResult>>>,
    },
    // `agentscript install <file>`：把待审草稿发给执行器，等它解析并确认（不开新任务，只是转交给选项页）
    StartInstallOffer {
        executor_name: String,
        source: String,
        filename: String,
        size: usize,
        reply: Reply<Option<oneshot::Receiver<ApiResult>>>,
    },
    // `agentscript find`：只读检索请求（mode = text | url | method），由扩展在本地脚本库里查询
    StartFindQuery {
        executor_name: String,
        mode: String,
        value: String,
        reply: Reply<Option<oneshot::Receiver<ApiResult>>>,
    },
    // `agentscript debug show/clear`：调试快照读取/清除（action = show | clear）
    StartDebugQuery {
        executor_name: String,
        action: String,
        debug_id: Option<String>,
        section: Option<String>,
        ids: Vec<String>,
        reply: Reply<Option<oneshot::Receiver<ApiResult>>>,
    },
    // `agentscript capture`：开发会话观测读取/等待/清除（action = show | list | wait | clear）
    StartCaptureQuery {
        executor_name: String,
        action: String,
        section: Option<String>,
        ids: Vec<String>,
        snapshot_id: Option<String>,
        after: Option<String>,
        request_type: Option<String>,
        same_origin: bool,
        filter: Option<String>,
        limit: Option<u64>,
        full: bool,
        wait_ms: Option<u64>,
        reply: Reply<Option<oneshot::Receiver<ApiResult>>>,
    },
    EnqueueInvocation {
        executor_name: String,
        capability: String,
        params: Value,
        timeout_seconds: f64,
        debug: bool,
        reply: Reply<InvocationOutcome>,
    },
    Close { reply: Reply<Option<oneshot::Receiver<()>>> },
    // WebSocket 连接
    WsConnected { conn: u64, out: mpsc::UnboundedSender<OutMsg>, is_pair_page: bool },
    WsMessage { conn: u64, msg: Value },
    WsClosed { conn: u64, close_code: Option<u16>, close_reason: Option<String> },
    // 定时器到期
    QueryTimeout { request_id: String },
    InvocationTimeout { id: String },
    GraceExpired { id: String },
    CancelConfirmTimeout { pending_id: String, waiter_id: u64 },
    // 停止序列（由后台任务逐步驱动）
    StopBroadcast { reply: Reply<()> },
    StopHasInFlight { reply: Reply<bool> },
    StopFinalize { reply: Reply<()> },
    StopClose { reply: Reply<Option<oneshot::Receiver<()>>> },
}

// 保持 JS Map 的插入顺序（status/credentials 顺序、稳定排序都依赖它）。
#[derive(Debug, Clone)]
pub struct OrderedMap<K, V> {
    entries: Vec<(K, V)>,
}

impl<K: PartialEq, V> OrderedMap<K, V> {
    pub fn new() -> Self {
        Self { entries: Vec::new() }
    }
    pub fn get<Q: ?Sized + PartialEq>(&self, key: &Q) -> Option<&V>
    where
        K: std::borrow::Borrow<Q>,
    {
        self.entries
            .iter()
            .find(|(k, _)| k.borrow() == key)
            .map(|(_, v)| v)
    }
    pub fn get_mut<Q: ?Sized + PartialEq>(&mut self, key: &Q) -> Option<&mut V>
    where
        K: std::borrow::Borrow<Q>,
    {
        self.entries
            .iter_mut()
            .find(|(k, _)| k.borrow() == key)
            .map(|(_, v)| v)
    }
    pub fn insert(&mut self, key: K, value: V) -> Option<V> {
        if let Some((_, v)) = self.entries.iter_mut().find(|(k, _)| *k == key) {
            return Some(std::mem::replace(v, value));
        }
        self.entries.push((key, value));
        None
    }
    pub fn remove<Q: ?Sized + PartialEq>(&mut self, key: &Q) -> Option<V>
    where
        K: std::borrow::Borrow<Q>,
    {
        let idx = self.entries.iter().position(|(k, _)| k.borrow() == key)?;
        Some(self.entries.remove(idx).1)
    }
    pub fn contains_key<Q: ?Sized + PartialEq>(&self, key: &Q) -> bool
    where
        K: std::borrow::Borrow<Q>,
    {
        self.entries.iter().any(|(k, _)| k.borrow() == key)
    }
    pub fn len(&self) -> usize {
        self.entries.len()
    }
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
    pub fn iter(&self) -> impl Iterator<Item = (&K, &V)> {
        self.entries.iter().map(|(k, v)| (k, v))
    }
    pub fn values(&self) -> impl Iterator<Item = &V> {
        self.entries.iter().map(|(_, v)| v)
    }
    pub fn values_mut(&mut self) -> impl Iterator<Item = &mut V> {
        self.entries.iter_mut().map(|(_, v)| v)
    }
}

#[derive(Debug, Clone)]
struct Credential {
    name: String,
    browser: String,
    created_at: String,
}

#[derive(Debug, Clone)]
struct Executor {
    uid: u64,
    name: String,
    browser: String,
    online: bool,
    conn: Option<u64>,
    concurrency: u32,
    running: u32,
    queue: VecDeque<String>,
    extension_version: String,
    compatible: Option<bool>,
    incompatible_reason: Option<String>,
}

struct CancelWaiter {
    id: u64,
    tx: oneshot::Sender<CancelOutcome>,
}

struct Pending {
    id: String,
    capability: String,
    executor_uid: u64,
    executor_name: String,
    executor_browser: String,
    params: Value,
    timeout_seconds: f64,
    queued_at: i64,
    started_at: Option<i64>,
    dispatched: bool,
    grace_scheduled: bool,
    debug: bool,
    debug_summary: Option<Value>,
    reply: Option<oneshot::Sender<InvocationOutcome>>,
    cancel_waiters: Vec<CancelWaiter>,
}

struct QueryEntry {
    conn: u64,
    reply: oneshot::Sender<Vec<Value>>,
}

struct SourceQueryEntry {
    conn: u64,
    reply: oneshot::Sender<ApiResult>,
}

struct InstallOfferEntry {
    conn: u64,
    reply: oneshot::Sender<ApiResult>,
}

struct FindQueryEntry {
    conn: u64,
    reply: oneshot::Sender<ApiResult>,
}

struct DebugQueryEntry {
    conn: u64,
    reply: oneshot::Sender<ApiResult>,
}

struct CaptureQueryEntry {
    conn: u64,
    reply: oneshot::Sender<ApiResult>,
}

struct ConnInfo {
    out: mpsc::UnboundedSender<OutMsg>,
    is_pair_page: bool,
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
struct LogEntry {
    at: String,
    event: String,
    detail: Option<String>,
}

pub struct StateConfig {
    pub state_dir: Option<PathBuf>,
    pub stop_grace_ms: u64,
    pub cancel_confirm_ms: u64,
    pub on_stop: Option<Arc<dyn Fn() + Send + Sync>>,
}

pub struct StateMachine {
    tx: mpsc::UnboundedSender<Event>,
    host_session_id: String,
    state_dir: Option<PathBuf>,
    stop_grace_ms: u64,
    cancel_confirm_ms: u64,
    on_stop: Option<Arc<dyn Fn() + Send + Sync>>,
    credentials: OrderedMap<String, Credential>,
    pair_tokens: HashMap<String, i64>,
    pending_pairs: HashMap<String, i64>,
    paired_by_token: HashMap<String, String>,
    executors: OrderedMap<String, Executor>,
    pending: OrderedMap<String, Pending>,
    stopping: bool,
    log_ring: VecDeque<LogEntry>,
    conns: HashMap<u64, ConnInfo>,
    authed_conns: HashSet<u64>,
    conn_owner: HashMap<u64, (u64, String)>,
    queries: HashMap<String, QueryEntry>,
    source_queries: HashMap<String, SourceQueryEntry>,
    install_offers: HashMap<String, InstallOfferEntry>,
    find_queries: HashMap<String, FindQueryEntry>,
    debug_queries: HashMap<String, DebugQueryEntry>,
    capture_queries: HashMap<String, CaptureQueryEntry>,
    next_uid: u64,
    next_waiter: u64,
    server_stop: Option<oneshot::Sender<()>>,
    server_done: Option<oneshot::Receiver<()>>,
}

impl StateMachine {
    pub fn new(
        config: StateConfig,
        tx: mpsc::UnboundedSender<Event>,
        server_stop: oneshot::Sender<()>,
        server_done: oneshot::Receiver<()>,
    ) -> Result<Self, String> {
        let mut credentials = OrderedMap::new();
        if let Some(dir) = &config.state_dir {
            fs::create_dir_all(dir).map_err(|e| format!("创建状态目录失败：{e}"))?;
            let cred_file = dir.join("credentials.json");
            if cred_file.exists() {
                let text = fs::read_to_string(&cred_file).map_err(|e| e.to_string())?;
                let parsed: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
                let obj = parsed
                    .as_object()
                    .ok_or_else(|| "credentials.json 必须是对象".to_string())?;
                for (token, rec) in obj {
                    credentials.insert(
                        token.clone(),
                        Credential {
                            name: js_string(rec.get("name").unwrap_or(&Value::Null)),
                            browser: js_string(rec.get("browser").unwrap_or(&Value::Null)),
                            created_at: js_nullish_string(rec.get("createdAt"), ""),
                        },
                    );
                }
            }
        }
        let mut machine = Self {
            tx,
            host_session_id: new_host_session_id(),
            state_dir: config.state_dir,
            stop_grace_ms: config.stop_grace_ms,
            cancel_confirm_ms: config.cancel_confirm_ms,
            on_stop: config.on_stop,
            credentials,
            pair_tokens: HashMap::new(),
            pending_pairs: HashMap::new(),
            paired_by_token: HashMap::new(),
            executors: OrderedMap::new(),
            pending: OrderedMap::new(),
            stopping: false,
            log_ring: VecDeque::new(),
            conns: HashMap::new(),
            authed_conns: HashSet::new(),
            conn_owner: HashMap::new(),
            queries: HashMap::new(),
            source_queries: HashMap::new(),
            install_offers: HashMap::new(),
            find_queries: HashMap::new(),
            debug_queries: HashMap::new(),
            capture_queries: HashMap::new(),
            next_uid: 1,
            next_waiter: 1,
            server_stop: Some(server_stop),
            server_done: Some(server_done),
        };
        // 配对过的执行器先登记为"离线"：宿主重启后到执行器重连之间有个窗口，status 应显示"配过但没连上"。
        let initial: Vec<(String, String)> =
            machine.credentials.values().map(|c| (c.name.clone(), c.browser.clone())).collect();
        for (name, browser) in initial {
            if machine.executors.contains_key(&name) {
                continue;
            }
            let uid = machine.alloc_uid();
            machine.executors.insert(name.clone(), new_executor(uid, &name, &browser));
        }
        Ok(machine)
    }

    pub fn host_session_id(&self) -> &str {
        &self.host_session_id
    }

    fn alloc_uid(&mut self) -> u64 {
        let uid = self.next_uid;
        self.next_uid += 1;
        uid
    }

    fn alloc_waiter(&mut self) -> u64 {
        let id = self.next_waiter;
        self.next_waiter += 1;
        id
    }

    pub fn log(&mut self, event: &str, detail: Option<String>) {
        let at = iso_now();
        self.log_ring.push_back(LogEntry {
            at: at.clone(),
            event: event.to_string(),
            detail: detail.clone(),
        });
        if self.log_ring.len() > 500 {
            self.log_ring.pop_front();
        }
        if let Some(dir) = &self.state_dir {
            let line = match &detail {
                Some(d) => format!("{at} {event} {d}\n"),
                None => format!("{at} {event}\n"),
            };
            append_line(&dir.join("daemon.log"), &line);
        }
    }

    fn save_credentials(&mut self) {
        let Some(dir) = &self.state_dir else { return };
        let mut obj = Map::new();
        for (token, rec) in self.credentials.iter() {
            let mut m = Map::new();
            m.insert("name".into(), Value::String(rec.name.clone()));
            m.insert("browser".into(), Value::String(rec.browser.clone()));
            m.insert("createdAt".into(), Value::String(rec.created_at.clone()));
            obj.insert(token.clone(), Value::Object(m));
        }
        let text = serde_json::to_string_pretty(&Value::Object(obj)).unwrap_or_else(|_| "{}".into());
        if let Err(e) = fs::write(dir.join("credentials.json"), text) {
            self.log("handler_error", Some(e.to_string()));
        }
    }

    fn send_out(&self, conn: u64, msg: OutMsg) {
        if let Some(info) = self.conns.get(&conn) {
            let _ = info.out.send(msg);
        }
    }

    fn send_text(&self, conn: u64, text: String) {
        self.send_out(conn, OutMsg::Text(text));
    }

    fn send_json(&self, conn: u64, value: &Value) {
        self.send_text(conn, value.to_string());
    }

    fn find_executor_by_uid(&self, uid: u64) -> Option<&Executor> {
        self.executors.values().find(|e| e.uid == uid)
    }

    fn find_executor_by_uid_mut(&mut self, uid: u64) -> Option<&mut Executor> {
        self.executors.values_mut().find(|e| e.uid == uid)
    }

    pub async fn run(mut self, mut rx: mpsc::UnboundedReceiver<Event>) {
        while let Some(event) = rx.recv().await {
            let is_close = matches!(event, Event::Close { .. });
            self.handle_event(event);
            if is_close {
                break;
            }
        }
    }

    fn handle_event(&mut self, event: Event) {
        match event {
            Event::Snapshot { reply } => {
                let snapshot = Snapshot {
                    executors: self.executors.values().map(executor_status).collect(),
                    credentials: self
                        .credentials
                        .values()
                        .map(|c| CredentialInfo { name: c.name.clone(), browser: c.browser.clone() })
                        .collect(),
                };
                let _ = reply.send(snapshot);
            }
            Event::Tasks { browser, reply } => {
                let _ = reply.send(self.list_tasks(browser.as_deref()));
            }
            Event::CancelPlan { ids, reply } => {
                let steps = self.start_cancel_plan(&ids);
                let _ = reply.send(steps);
            }
            Event::CancelQueued { browser, reply } => {
                let ids = self.cancel_queued(browser.as_deref());
                let _ = reply.send(ids);
            }
            Event::CreatePairToken { reply } => {
                let token = self.create_pair_token();
                let _ = reply.send(token);
            }
            Event::RequestStop { reply } => {
                let result = self.request_stop();
                let _ = reply.send(result);
            }
            Event::IsStopping { reply } => {
                let _ = reply.send(self.stopping);
            }
            Event::PairStatus { token, reply } => {
                let _ = reply.send(self.paired_by_token.get(&token).cloned());
            }
            Event::Unpair { name, reply } => {
                let removed = self.unpair(&name);
                let _ = reply.send(removed);
            }
            Event::SetConcurrency { name, value, reply } => {
                let Some(ex) = self.executors.get_mut(&name) else {
                    let _ = reply.send(false);
                    return;
                };
                ex.concurrency = clamp_concurrency(Some(&value));
                let uid = ex.uid;
                let _ = reply.send(true);
                self.pump_queue(uid);
            }
            Event::StartQuery { executor_name, include_disabled, reply } => {
                self.handle_start_query(&executor_name, include_disabled, reply);
            }
            Event::StartSourceQuery { executor_name, capability, reply } => {
                self.handle_start_source_query(&executor_name, &capability, reply);
            }
            Event::StartInstallOffer { executor_name, source, filename, size, reply } => {
                self.handle_start_install_offer(&executor_name, source, filename, size, reply);
            }
            Event::StartFindQuery { executor_name, mode, value, reply } => {
                self.handle_start_find_query(&executor_name, &mode, &value, reply);
            }
            Event::StartDebugQuery { executor_name, action, debug_id, section, ids, reply } => {
                self.handle_start_debug_query(
                    &executor_name,
                    &action,
                    debug_id.as_deref(),
                    section.as_deref(),
                    &ids,
                    reply,
                );
            }
            Event::StartCaptureQuery {
                executor_name, action, section, ids, snapshot_id, after, request_type,
                same_origin, filter, limit, full, wait_ms, reply,
            } => {
                self.handle_start_capture_query(
                    &executor_name,
                    &action,
                    section.as_deref(),
                    &ids,
                    snapshot_id.as_deref(),
                    after.as_deref(),
                    request_type.as_deref(),
                    same_origin,
                    filter.as_deref(),
                    limit,
                    full,
                    wait_ms,
                    reply,
                );
            }
            Event::EnqueueInvocation { executor_name, capability, params, timeout_seconds, debug, reply } => {
                self.handle_enqueue(executor_name, capability, params, timeout_seconds, debug, reply);
            }
            Event::Close { reply } => {
                self.stopping = true;
                let conns: Vec<u64> = self.conns.keys().copied().collect();
                for conn in conns {
                    self.send_out(conn, OutMsg::Terminate);
                }
                self.conns.clear();
                let done = self.take_server_done();
                let _ = reply.send(done);
            }
            Event::WsConnected { conn, out, is_pair_page } => {
                self.conns.insert(conn, ConnInfo { out, is_pair_page });
            }
            Event::WsMessage { conn, msg } => {
                self.handle_ws_message(conn, msg);
            }
            Event::WsClosed { conn, close_code, close_reason } => {
                self.handle_ws_closed(conn, close_code, close_reason);
            }
            Event::QueryTimeout { request_id } => {
                if let Some(entry) = self.debug_queries.remove(&request_id) {
                    let _ = entry.reply.send(Err(ErrorObj::new(
                        "TIMEOUT",
                        "执行器未在时限内返回调试数据",
                    )));
                } else if let Some(entry) = self.capture_queries.remove(&request_id) {
                    let _ = entry.reply.send(Err(ErrorObj::new(
                        "TIMEOUT",
                        "执行器未在时限内返回开发会话采集数据",
                    )));
                } else if let Some(entry) = self.find_queries.remove(&request_id) {
                    let _ = entry.reply.send(Err(ErrorObj::new(
                        "TIMEOUT",
                        "执行器未在时限内返回检索结果",
                    )));
                } else if let Some(entry) = self.install_offers.remove(&request_id) {
                    let _ = entry.reply.send(Err(ErrorObj::new(
                        "TIMEOUT",
                        "执行器未在时限内确认安装请求；请确认浏览器扩展已打开并重试",
                    )));
                } else if let Some(entry) = self.source_queries.remove(&request_id) {
                    let _ = entry.reply.send(Err(ErrorObj::new(
                        "TIMEOUT",
                        "执行器未在时限内返回脚本源码",
                    )));
                } else if let Some(entry) = self.queries.remove(&request_id) {
                    let _ = entry.reply.send(Vec::new());
                }
            }
            Event::InvocationTimeout { id } => {
                self.handle_invocation_timeout(&id);
            }
            Event::GraceExpired { id } => {
                if self.pending.contains_key(&id) {
                    self.finish(
                        &id,
                        Err(ErrorObj::new(
                            "EXECUTOR_OFFLINE",
                            "执行器掉线且宽限期内未恢复。结果未知：副作用可能已发生，请勿盲目重试写操作",
                        )),
                    );
                }
            }
            Event::CancelConfirmTimeout { pending_id, waiter_id } => {
                self.handle_cancel_confirm_timeout(&pending_id, waiter_id);
            }
            Event::StopBroadcast { reply } => {
                let conns: Vec<u64> = self.conns.keys().copied().collect();
                let frame = json!({"type": "shutting_down"}).to_string();
                for conn in conns {
                    self.send_text(conn, frame.clone());
                }
                let _ = reply.send(());
            }
            Event::StopHasInFlight { reply } => {
                let in_flight = self.pending.values().any(|p| p.dispatched);
                let _ = reply.send(in_flight);
            }
            Event::StopFinalize { reply } => {
                let ids: Vec<String> = self.pending.iter().map(|(id, _)| id.clone()).collect();
                for id in ids {
                    let info = self.pending.get(&id).map(|p| {
                        (p.executor_uid, p.dispatched)
                    });
                    let Some((uid, dispatched)) = info else { continue };
                    if dispatched {
                        if let Some(conn) =
                            self.find_executor_by_uid(uid).and_then(|e| if e.online { e.conn } else { None })
                        {
                            let frame = json!({"type": "cancel", "id": id, "reason": "shutdown"});
                            self.send_json(conn, &frame);
                        }
                    }
                    self.finish(
                        &id,
                        Err(ErrorObj::new(
                            "EXECUTOR_OFFLINE",
                            "宿主停止时调用仍未完成。结果未知：副作用可能已发生，请勿盲目重试写操作",
                        )),
                    );
                }
                let _ = reply.send(());
            }
            Event::StopClose { reply } => {
                let conns: Vec<u64> = self.conns.keys().copied().collect();
                for conn in conns {
                    self.send_out(conn, OutMsg::Close);
                }
                let done = self.take_server_done();
                self.log("daemon_stopped", Some(format!("pid={}", std::process::id())));
                let _ = reply.send(done);
            }
        }
    }

    fn take_server_done(&mut self) -> Option<oneshot::Receiver<()>> {
        if let Some(stop) = self.server_stop.take() {
            let _ = stop.send(());
            self.server_done.take()
        } else {
            None
        }
    }

    // ---- 配对 ----

    fn create_pair_token(&mut self) -> String {
        let token = base64url_encode(&random_bytes(24));
        self.pair_tokens.insert(token.clone(), now_ms() + PAIR_TOKEN_TTL_MS);
        token
    }

    fn handle_pair(&mut self, conn: u64, msg: &Value) {
        let is_pair_page = self.conns.get(&conn).map(|c| c.is_pair_page).unwrap_or(false);
        let token = msg.get("token").and_then(|v| v.as_str());
        if is_pair_page {
            let valid = token
                .and_then(|t| self.pair_tokens.get(t).copied())
                .map(|expires| expires >= now_ms())
                .unwrap_or(false);
            if !valid {
                self.send_json(
                    conn,
                    &json!({"type": "pair_rejected", "message": "配对令牌无效或已过期，请重新运行 agentscript pair"}),
                );
                return;
            }
            let token = token.unwrap().to_string();
            let expires = self.pair_tokens.get(&token).copied().unwrap_or(0);
            self.pending_pairs.insert(token, expires);
            self.log("pair_confirmed_by_user", None);
            self.send_json(conn, &json!({"type": "pair_confirmed"}));
            return;
        }
        // 第二步：扩展认领已确认的令牌。
        let pending = token.and_then(|t| self.pending_pairs.get(t).copied());
        let valid = pending.map(|expires| expires >= now_ms()).unwrap_or(false);
        if !valid {
            self.log("pair_rejected", Some("令牌未经用户确认或已过期".to_string()));
            self.send_json(
                conn,
                &json!({
                    "type": "pair_rejected",
                    "message": "配对令牌未经确认或已过期。请先在浏览器打开 agentscript pair 给出的链接并点击确认"
                }),
            );
            return;
        }
        let token = token.unwrap().to_string();
        self.pending_pairs.remove(&token);
        self.pair_tokens.remove(&token); // 一次性
        let credential = base64url_encode(&random_bytes(32));
        let browser = string_or_default(msg.get("browser"), "unknown");
        let browser: String = browser.chars().take(32).collect();
        let initial_name = match msg.get("name") {
            None | Some(Value::Null) => browser.clone(),
            Some(other) => js_string(other),
        };
        let mut name: String = initial_name.chars().take(64).collect();
        let taken: HashSet<String> = self.credentials.values().map(|c| c.name.clone()).collect();
        let mut n = 2u64;
        while taken.contains(&name) {
            name = format!("{browser}-{n}");
            n += 1;
        }
        self.credentials.insert(
            credential.clone(),
            Credential { name: name.clone(), browser, created_at: iso_now() },
        );
        self.paired_by_token.insert(token.clone(), name.clone());
        self.save_credentials();
        self.log("paired", Some(name.clone()));
        self.send_json(
            conn,
            &json!({
                "type": "paired",
                "credential": credential,
                "name": name,
                "hostVersion": HOST_VERSION,
                "hostSessionId": self.host_session_id
            }),
        );
    }

    fn handle_hello(&mut self, conn: u64, msg: &Value) {
        let Some(rec) = msg
            .get("credential")
            .and_then(|v| v.as_str())
            .and_then(|cred| self.credentials.get(cred))
            .cloned()
        else {
            self.log("hello_rejected", Some("凭据无效".to_string()));
            self.send_json(conn, &json!({"type": "hello_rejected", "message": "凭据已失效，请重新配对"}));
            return;
        };
        let extension_version = msg
            .get("version")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_default();
        let existing_uid = self.executors.get(&rec.name).map(|e| e.uid);

        // 版本不兼容（ADR-0019）：发 incompatible 而不是 hello_rejected——后者会让扩展删掉仍有效的凭据。
        if !crate::protocol::is_version_compatible(HOST_VERSION, &extension_version) {
            let reason = crate::protocol::version_incompatible_reason(&extension_version, HOST_VERSION);
            let mut old_conn = None;
            if let Some(uid) = existing_uid {
                if let Some(ex) = self.find_executor_by_uid_mut(uid) {
                    if ex.conn.is_some() && ex.conn != Some(conn) {
                        old_conn = ex.conn;
                    }
                    ex.conn = None;
                    ex.online = false;
                    ex.extension_version = extension_version.clone();
                    ex.compatible = Some(false);
                    ex.incompatible_reason = Some(reason.clone());
                }
            } else {
                let uid = self.alloc_uid();
                let mut ex = new_executor(uid, &rec.name, &rec.browser);
                ex.extension_version = extension_version.clone();
                ex.compatible = Some(false);
                ex.incompatible_reason = Some(reason.clone());
                self.executors.insert(rec.name.clone(), ex);
            }
            if let Some(old) = old_conn {
                self.authed_conns.remove(&old);
                self.conn_owner.remove(&old);
                self.send_out(old, OutMsg::Close);
            }
            self.log("executor_incompatible", Some(format!("{}: {}", rec.name, reason)));
            self.send_json(
                conn,
                &json!({"type": "incompatible", "hostVersion": HOST_VERSION, "extensionVersion": extension_version}),
            );
            self.send_out(conn, OutMsg::Close);
            return;
        }

        let (uid, old_conn) = match self.executors.get(&rec.name) {
            Some(ex) => {
                let old = if ex.conn.is_some() && ex.conn != Some(conn) { ex.conn } else { None };
                (ex.uid, old)
            }
            None => {
                let uid = self.alloc_uid();
                self.executors.insert(rec.name.clone(), new_executor(uid, &rec.name, &rec.browser));
                (uid, None)
            }
        };
        if let Some(old) = old_conn {
            self.authed_conns.remove(&old);
            self.conn_owner.remove(&old);
            self.send_out(old, OutMsg::Close);
        }
        let concurrency = clamp_concurrency(msg.get("concurrency"));
        if let Some(ex) = self.find_executor_by_uid_mut(uid) {
            ex.conn = Some(conn);
            ex.online = true;
            ex.concurrency = concurrency;
            ex.extension_version = extension_version.clone();
            ex.compatible = Some(true);
            ex.incompatible_reason = None;
        }
        self.conn_owner.insert(conn, (uid, rec.name.clone()));
        self.authed_conns.insert(conn);
        self.log("executor_online", Some(rec.name.clone()));
        self.send_json(
            conn,
            &json!({
                "type": "hello_ok",
                "name": rec.name,
                "hostVersion": HOST_VERSION,
                "hostSessionId": self.host_session_id
            }),
        );
        self.pump_queue(uid);
    }

    // ---- WebSocket 消息 ----

    fn handle_ws_message(&mut self, conn: u64, msg: Value) {
        if !msg.is_object() {
            return;
        }
        let from_pair_page = self.conns.get(&conn).map(|c| c.is_pair_page).unwrap_or(false);
        let msg_type = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if from_pair_page && msg_type != "pair" {
            self.send_json(
                conn,
                &json!({"type": "error", "code": "UNAUTHORIZED", "message": "配对页连接只能发起配对"}),
            );
            return;
        }
        match msg_type {
            "pair" => self.handle_pair(conn, &msg),
            "hello" => self.handle_hello(conn, &msg),
            "result" => self.handle_result(&msg),
            "invoke_error" => self.handle_invoke_error(&msg),
            "query_tasks" => {
                if !self.authed_conns.contains(&conn) {
                    self.send_json(
                        conn,
                        &json!({"type": "error", "code": "UNAUTHORIZED", "message": "未认证连接不能查询任务"}),
                    );
                    return;
                }
                let mut map = Map::new();
                map.insert("type".into(), Value::String("tasks".into()));
                if let Some(rid) = msg.get("requestId") {
                    map.insert("requestId".into(), rid.clone());
                }
                map.insert("tasks".into(), Value::Array(self.list_tasks(None)));
                self.send_json(conn, &Value::Object(map));
            }
            "cancel_invocations" => {
                if !self.authed_conns.contains(&conn) {
                    self.send_json(
                        conn,
                        &json!({"type": "error", "code": "UNAUTHORIZED", "message": "未认证连接不能取消调用"}),
                    );
                    return;
                }
                let list = match msg.get("ids") {
                    Some(Value::Array(items)) => items.iter().map(js_string).collect::<Vec<_>>(),
                    _ => Vec::new(),
                };
                let unique = unique_preserve(&list);
                let steps = self.start_cancel_plan(&unique);
                let out = self.conns.get(&conn).map(|c| c.out.clone());
                let request_id = msg.get("requestId").cloned();
                if let Some(out) = out {
                    tokio::spawn(async move {
                        let outcomes = resolve_cancel_steps(steps).await;
                        let result = map_cancel_results(&list, &unique, &outcomes);
                        let mut map = Map::new();
                        map.insert("type".into(), Value::String("cancel_result".into()));
                        if let Some(rid) = request_id {
                            map.insert("requestId".into(), rid);
                        }
                        map.insert("result".into(), Value::Array(result));
                        let _ = out.send(OutMsg::Text(Value::Object(map).to_string()));
                    });
                }
            }
            "cancel_queued" => {
                if !self.authed_conns.contains(&conn) {
                    self.send_json(
                        conn,
                        &json!({"type": "error", "code": "UNAUTHORIZED", "message": "未认证连接不能清空排队"}),
                    );
                    return;
                }
                let ids = self.cancel_queued(None);
                let mut map = Map::new();
                map.insert("type".into(), Value::String("cancel_result".into()));
                if let Some(rid) = msg.get("requestId") {
                    map.insert("requestId".into(), rid.clone());
                }
                map.insert(
                    "result".into(),
                    json!({"cancelled": ids.len(), "ids": ids}),
                );
                self.send_json(conn, &Value::Object(map));
            }
            "capabilities" => {
                let Some(request_id) = msg.get("requestId").and_then(|v| v.as_str()) else { return };
                let matches_conn = self
                    .queries
                    .get(request_id)
                    .map(|q| q.conn == conn)
                    .unwrap_or(false);
                if !matches_conn {
                    return;
                }
                let entry = self.queries.remove(request_id).unwrap();
                let caps = match msg.get("capabilities") {
                    Some(Value::Array(items)) => items.clone(),
                    _ => Vec::new(),
                };
                let _ = entry.reply.send(caps);
            }
            "source" => {
                let Some(request_id) = msg.get("requestId").and_then(|v| v.as_str()) else { return };
                let matches_conn = self
                    .source_queries
                    .get(request_id)
                    .map(|q| q.conn == conn)
                    .unwrap_or(false);
                if !matches_conn {
                    return;
                }
                let entry = self.source_queries.remove(request_id).unwrap();
                let result = if msg.get("ok") == Some(&Value::Bool(true)) {
                    let mut map = Map::new();
                    for key in ["id", "version", "installedAt", "enabled", "length", "sha256", "source"] {
                        if let Some(v) = msg.get(key) {
                            map.insert(key.to_string(), v.clone());
                        }
                    }
                    Ok(Value::Object(map))
                } else {
                    let code = msg
                        .get("error")
                        .and_then(|e| e.get("code"))
                        .and_then(|c| c.as_str())
                        .unwrap_or("SYSTEM")
                        .to_string();
                    let message = msg
                        .get("error")
                        .and_then(|e| e.get("message"))
                        .and_then(|m| m.as_str())
                        .unwrap_or("执行器返回脚本源码失败")
                        .to_string();
                    Err(ErrorObj { code, message, line: None })
                };
                let _ = entry.reply.send(result);
            }
            "find_result" => {
                let Some(request_id) = msg.get("requestId").and_then(|v| v.as_str()) else { return };
                let matches_conn = self
                    .find_queries
                    .get(request_id)
                    .map(|q| q.conn == conn)
                    .unwrap_or(false);
                if !matches_conn {
                    return;
                }
                let entry = self.find_queries.remove(request_id).unwrap();
                let result = if msg.get("ok") == Some(&Value::Bool(true)) {
                    let matches = match msg.get("matches") {
                        Some(Value::Array(items)) => Value::Array(items.clone()),
                        _ => Value::Array(Vec::new()),
                    };
                    let truncated = msg.get("truncated") == Some(&Value::Bool(true));
                    Ok(json!({"matches": matches, "truncated": truncated}))
                } else {
                    let err = msg.get("error");
                    let code = err
                        .and_then(|e| e.get("code"))
                        .and_then(|c| c.as_str())
                        .unwrap_or("SYSTEM")
                        .to_string();
                    let message = err
                        .and_then(|e| e.get("message"))
                        .and_then(|m| m.as_str())
                        .unwrap_or("执行器返回检索结果失败")
                        .to_string();
                    let line = err.and_then(|e| e.get("line")).and_then(|l| l.as_u64());
                    Err(ErrorObj { code, message, line })
                };
                let _ = entry.reply.send(result);
            }
            "debug_result" => {
                let Some(request_id) = msg.get("requestId").and_then(|v| v.as_str()) else { return };
                let matches_conn = self
                    .debug_queries
                    .get(request_id)
                    .map(|q| q.conn == conn)
                    .unwrap_or(false);
                if !matches_conn {
                    return;
                }
                let entry = self.debug_queries.remove(request_id).unwrap();
                let result = if msg.get("ok") == Some(&Value::Bool(true)) {
                    let mut map = Map::new();
                    for key in [
                        "debugId", "capability", "name", "browser", "createdAt", "expiresAt",
                        "meta", "catalog", "details", "missing", "cleared",
                    ] {
                        if let Some(v) = msg.get(key) {
                            map.insert(key.to_string(), v.clone());
                        }
                    }
                    Ok(Value::Object(map))
                } else {
                    let err = msg.get("error");
                    let code = err
                        .and_then(|e| e.get("code"))
                        .and_then(|c| c.as_str())
                        .unwrap_or("SYSTEM")
                        .to_string();
                    let message = err
                        .and_then(|e| e.get("message"))
                        .and_then(|m| m.as_str())
                        .unwrap_or("执行器返回调试数据失败")
                        .to_string();
                    let line = err.and_then(|e| e.get("line")).and_then(|l| l.as_u64());
                    Err(ErrorObj { code, message, line })
                };
                let _ = entry.reply.send(result);
            }
            "capture_result" => {
                let Some(request_id) = msg.get("requestId").and_then(|v| v.as_str()) else { return };
                let matches_conn = self
                    .capture_queries
                    .get(request_id)
                    .map(|q| q.conn == conn)
                    .unwrap_or(false);
                if !matches_conn {
                    return;
                }
                let entry = self.capture_queries.remove(request_id).unwrap();
                let result = if msg.get("ok") == Some(&Value::Bool(true)) {
                    let mut map = Map::new();
                    for key in [
                        "state", "snapshotId", "sessionId", "createdAt", "expiresAt", "observedAt",
                        "revision", "envelope", "details", "missing", "cleared", "reason", "waitedMs",
                        "active", "snapshots", "count", "storageFailed", "items",
                    ] {
                        if let Some(v) = msg.get(key) {
                            map.insert(key.to_string(), v.clone());
                        }
                    }
                    Ok(Value::Object(map))
                } else {
                    let err = msg.get("error");
                    let code = err
                        .and_then(|e| e.get("code"))
                        .and_then(|c| c.as_str())
                        .unwrap_or("SYSTEM")
                        .to_string();
                    let message = err
                        .and_then(|e| e.get("message"))
                        .and_then(|m| m.as_str())
                        .unwrap_or("执行器返回开发会话采集数据失败")
                        .to_string();
                    let line = err.and_then(|e| e.get("line")).and_then(|l| l.as_u64());
                    Err(ErrorObj { code, message, line })
                };
                let _ = entry.reply.send(result);
            }
            "install_offer" => {
                let Some(request_id) = msg.get("requestId").and_then(|v| v.as_str()) else { return };
                let matches_conn = self
                    .install_offers
                    .get(request_id)
                    .map(|q| q.conn == conn)
                    .unwrap_or(false);
                if !matches_conn {
                    return;
                }
                let entry = self.install_offers.remove(request_id).unwrap();
                let result = if msg.get("ok") == Some(&Value::Bool(true)) {
                    let mut map = Map::new();
                    for key in ["id", "name", "namespace"] {
                        if let Some(v) = msg.get(key) {
                            map.insert(key.to_string(), v.clone());
                        }
                    }
                    Ok(Value::Object(map))
                } else {
                    let err = msg.get("error");
                    let code = err
                        .and_then(|e| e.get("code"))
                        .and_then(|c| c.as_str())
                        .unwrap_or("SYSTEM")
                        .to_string();
                    let message = err
                        .and_then(|e| e.get("message"))
                        .and_then(|m| m.as_str())
                        .unwrap_or("扩展未能接收安装请求")
                        .to_string();
                    let line = err.and_then(|e| e.get("line")).and_then(|l| l.as_u64());
                    Err(ErrorObj { code, message, line })
                };
                let _ = entry.reply.send(result);
            }
            "pong" => {}
            _ => {
                if !self.authed_conns.contains(&conn) {
                    self.send_json(
                        conn,
                        &json!({"type": "error", "code": "UNAUTHORIZED", "message": "未认证连接只能发起配对"}),
                    );
                    return;
                }
                let mut map = Map::new();
                map.insert("type".into(), Value::String("error".into()));
                map.insert("code".into(), Value::String("UNKNOWN_MESSAGE".into()));
                if let Some(kind) = msg.get("type") {
                    map.insert("message".into(), kind.clone());
                }
                self.send_json(conn, &Value::Object(map));
            }
        }
    }

    fn handle_result(&mut self, msg: &Value) {
        let Some(id) = msg.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()) else {
            return;
        };
        if !self.pending.contains_key(&id) {
            return;
        }
        // 调试摘要（有就保留，随结果一起回给 /ipc/run；明细不在宿主落盘/记录）
        if let Some(debug) = msg.get("debug").filter(|v| !v.is_null()).cloned() {
            if let Some(p) = self.pending.get_mut(&id) {
                p.debug_summary = Some(debug);
            }
        }
        let result = msg.get("result").cloned().unwrap_or(Value::Null);
        let result = if result.is_null() { Value::Null } else { result };
        let serialized = serde_json::to_string(&result).unwrap_or_else(|_| "null".into());
        if serialized.len() > RESULT_LIMIT_BYTES {
            self.finish(
                &id,
                Err(ErrorObj::new("RESULT_TOO_LARGE", "结果超过 1 MiB 上限")),
            );
            return;
        }
        self.finish(&id, Ok(result));
    }

    fn handle_invoke_error(&mut self, msg: &Value) {
        let Some(id) = msg.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()) else {
            return;
        };
        if !self.pending.contains_key(&id) {
            return;
        }
        if let Some(debug) = msg.get("debug").filter(|v| !v.is_null()).cloned() {
            if let Some(p) = self.pending.get_mut(&id) {
                p.debug_summary = Some(debug);
            }
        }
        let code = match msg.get("code") {
            None | Some(Value::Null) => "SCRIPT_ERROR".to_string(),
            Some(Value::String(s)) => s.clone(),
            Some(other) => js_string(other),
        };
        let message = match msg.get("message") {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(s)) => s.clone(),
            Some(other) => js_string(other),
        };
        self.finish(&id, Err(ErrorObj { code, message, line: None }));
    }

    fn handle_ws_closed(&mut self, conn: u64, close_code: Option<u16>, close_reason: Option<String>) {
        self.conns.remove(&conn);
        self.authed_conns.remove(&conn);
        if let Some(code) = close_code {
            // 仅诊断日志：记录对端 WS Close 帧的 code/reason（不参与任何状态判定）
            let reason = close_reason.unwrap_or_default();
            self.log("ws_closed", Some(format!("conn={conn} code={code} reason={reason:?}")));
        }
        // 该连接上挂起的实时能力查询立即按空返回，不必等超时。
        let query_ids: Vec<String> = self
            .queries
            .iter()
            .filter(|(_, q)| q.conn == conn)
            .map(|(k, _)| k.clone())
            .collect();
        for key in query_ids {
            if let Some(entry) = self.queries.remove(&key) {
                let _ = entry.reply.send(Vec::new());
            }
        }
        // 源码查询同样立即以执行器离线收场，不必等 3 秒超时
        let source_ids: Vec<String> = self
            .source_queries
            .iter()
            .filter(|(_, q)| q.conn == conn)
            .map(|(k, _)| k.clone())
            .collect();
        for key in source_ids {
            if let Some(entry) = self.source_queries.remove(&key) {
                let _ = entry.reply.send(Err(ErrorObj::new(
                    "EXECUTOR_OFFLINE",
                    "执行器离线，未返回脚本源码",
                )));
            }
        }
        // 安装请求等扩展确认：连接在确认前断掉就立即失败，不必干等 5 秒超时
        let offer_ids: Vec<String> = self
            .install_offers
            .iter()
            .filter(|(_, q)| q.conn == conn)
            .map(|(k, _)| k.clone())
            .collect();
        for key in offer_ids {
            if let Some(entry) = self.install_offers.remove(&key) {
                let _ = entry.reply.send(Err(ErrorObj::new(
                    "EXECUTOR_OFFLINE",
                    "执行器离线，安装请求未送达；待浏览器恢复连接后重试",
                )));
            }
        }
        // 只读检索同样立即以执行器离线收场，不必等 5 秒超时
        let find_ids: Vec<String> = self
            .find_queries
            .iter()
            .filter(|(_, q)| q.conn == conn)
            .map(|(k, _)| k.clone())
            .collect();
        for key in find_ids {
            if let Some(entry) = self.find_queries.remove(&key) {
                let _ = entry.reply.send(Err(ErrorObj::new(
                    "EXECUTOR_OFFLINE",
                    "执行器离线，未返回检索结果",
                )));
            }
        }
        // 调试快照查询同样立即以执行器离线收场，不必等 5 秒超时
        let debug_ids: Vec<String> = self
            .debug_queries
            .iter()
            .filter(|(_, q)| q.conn == conn)
            .map(|(k, _)| k.clone())
            .collect();
        for key in debug_ids {
            if let Some(entry) = self.debug_queries.remove(&key) {
                let _ = entry.reply.send(Err(ErrorObj::new(
                    "EXECUTOR_OFFLINE",
                    "执行器离线，未返回调试数据",
                )));
            }
        }
        // 开发会话观测查询立即以执行器离线收场（wait 可能挂起至 100 秒，不能等超时）
        let capture_ids: Vec<String> = self
            .capture_queries
            .iter()
            .filter(|(_, q)| q.conn == conn)
            .map(|(k, _)| k.clone())
            .collect();
        for key in capture_ids {
            if let Some(entry) = self.capture_queries.remove(&key) {
                let _ = entry.reply.send(Err(ErrorObj::new(
                    "EXECUTOR_OFFLINE",
                    "执行器离线，未返回开发会话采集数据",
                )));
            }
        }
        let Some((uid, name)) = self.conn_owner.remove(&conn) else { return };
        let still_bound = self
            .executors
            .values()
            .find(|e| e.uid == uid)
            .map(|e| e.conn == Some(conn))
            .unwrap_or(false);
        if still_bound {
            if let Some(ex) = self.find_executor_by_uid_mut(uid) {
                ex.conn = None;
                ex.online = false;
            }
            self.log("executor_offline", Some(name));
            self.on_executor_offline(uid);
        } else if !self.executors.values().any(|e| e.uid == uid) {
            // 执行器记录已被 unpair 删除：旧连接关闭仍要收场它名下的调用。
            self.log("executor_offline", Some(name));
            self.on_executor_offline(uid);
        }
    }

    fn on_executor_offline(&mut self, uid: u64) {
        // 执行中掉线：10s 宽限等重连补交结果（ADR-0002）
        let ids: Vec<String> = self
            .pending
            .iter()
            .filter(|(_, p)| p.executor_uid == uid)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            let schedule = self
                .pending
                .get(&id)
                .map(|p| p.dispatched && !p.grace_scheduled)
                .unwrap_or(false);
            if schedule {
                if let Some(p) = self.pending.get_mut(&id) {
                    p.grace_scheduled = true;
                }
                let tx = self.tx.clone();
                let pid = id.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(OFFLINE_GRACE_MS)).await;
                    let _ = tx.send(Event::GraceExpired { id: pid });
                });
            }
        }
        // 排队中的调用直接失败
        let queued: Vec<String> = self
            .pending
            .iter()
            .filter(|(_, p)| p.executor_uid == uid && !p.dispatched)
            .map(|(id, _)| id.clone())
            .collect();
        for id in queued {
            let still_queued = self.pending.get(&id).map(|p| !p.dispatched).unwrap_or(false);
            if still_queued {
                self.finish(
                    &id,
                    Err(ErrorObj::new("EXECUTOR_OFFLINE", "执行器离线，调用未执行")),
                );
            }
        }
    }

    // ---- 实时能力查询 ----

    fn handle_start_query(
        &mut self,
        executor_name: &str,
        include_disabled: bool,
        reply: Reply<Option<oneshot::Receiver<Vec<Value>>>>,
    ) {
        let Some(ex) = self.executors.get(executor_name) else {
            let _ = reply.send(None);
            return;
        };
        if !ex.online || ex.conn.is_none() {
            let _ = reply.send(None);
            return;
        }
        let conn = ex.conn.unwrap();
        let request_id = uuid_v4();
        let (qtx, qrx) = oneshot::channel();
        self.queries.insert(request_id.clone(), QueryEntry { conn, reply: qtx });
        let frame = json!({
            "type": "query_capabilities",
            "requestId": request_id,
            "includeDisabled": include_disabled
        });
        self.send_json(conn, &frame);
        let tx = self.tx.clone();
        let rid = request_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(QUERY_CAPABILITIES_TIMEOUT_MS)).await;
            let _ = tx.send(Event::QueryTimeout { request_id: rid });
        });
        let _ = reply.send(Some(qrx));
    }

    fn handle_start_source_query(
        &mut self,
        executor_name: &str,
        capability: &str,
        reply: Reply<Option<oneshot::Receiver<ApiResult>>>,
    ) {
        let Some(ex) = self.executors.get(executor_name) else {
            let _ = reply.send(None);
            return;
        };
        if !ex.online || ex.conn.is_none() {
            let _ = reply.send(None);
            return;
        }
        let conn = ex.conn.unwrap();
        let request_id = uuid_v4();
        let (qtx, qrx) = oneshot::channel();
        self.source_queries.insert(request_id.clone(), SourceQueryEntry { conn, reply: qtx });
        let frame = json!({
            "type": "query_source",
            "requestId": request_id,
            "id": capability
        });
        self.send_json(conn, &frame);
        let tx = self.tx.clone();
        let rid = request_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(QUERY_CAPABILITIES_TIMEOUT_MS)).await;
            let _ = tx.send(Event::QueryTimeout { request_id: rid });
        });
        let _ = reply.send(Some(qrx));
    }

    fn handle_start_find_query(
        &mut self,
        executor_name: &str,
        mode: &str,
        value: &str,
        reply: Reply<Option<oneshot::Receiver<ApiResult>>>,
    ) {
        let Some(ex) = self.executors.get(executor_name) else {
            let _ = reply.send(None);
            return;
        };
        if !ex.online || ex.conn.is_none() {
            let _ = reply.send(None);
            return;
        }
        let conn = ex.conn.unwrap();
        let request_id = uuid_v4();
        let (qtx, qrx) = oneshot::channel();
        self.find_queries.insert(request_id.clone(), FindQueryEntry { conn, reply: qtx });
        let frame = json!({
            "type": "query_find",
            "requestId": request_id,
            "mode": mode,
            "value": value
        });
        self.send_json(conn, &frame);
        let tx = self.tx.clone();
        let rid = request_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(FIND_QUERY_TIMEOUT_MS)).await;
            let _ = tx.send(Event::QueryTimeout { request_id: rid });
        });
        let _ = reply.send(Some(qrx));
    }

    fn handle_start_debug_query(
        &mut self,
        executor_name: &str,
        action: &str,
        debug_id: Option<&str>,
        section: Option<&str>,
        ids: &[String],
        reply: Reply<Option<oneshot::Receiver<ApiResult>>>,
    ) {
        let Some(ex) = self.executors.get(executor_name) else {
            let _ = reply.send(None);
            return;
        };
        if !ex.online || ex.conn.is_none() {
            let _ = reply.send(None);
            return;
        }
        let conn = ex.conn.unwrap();
        let request_id = uuid_v4();
        let (qtx, qrx) = oneshot::channel();
        self.debug_queries.insert(request_id.clone(), DebugQueryEntry { conn, reply: qtx });
        let mut frame = Map::new();
        frame.insert("type".into(), Value::String("query_debug".into()));
        frame.insert("requestId".into(), Value::String(request_id.clone()));
        frame.insert("action".into(), Value::String(action.to_string()));
        if let Some(id) = debug_id {
            frame.insert("debugId".into(), Value::String(id.to_string()));
        }
        if let Some(section) = section {
            frame.insert("section".into(), Value::String(section.to_string()));
        }
        if !ids.is_empty() {
            frame.insert(
                "ids".into(),
                Value::Array(ids.iter().map(|s| Value::String(s.clone())).collect()),
            );
        }
        self.send_json(conn, &Value::Object(frame));
        let tx = self.tx.clone();
        let rid = request_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(DEBUG_QUERY_TIMEOUT_MS)).await;
            let _ = tx.send(Event::QueryTimeout { request_id: rid });
        });
        let _ = reply.send(Some(qrx));
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_start_capture_query(
        &mut self,
        executor_name: &str,
        action: &str,
        section: Option<&str>,
        ids: &[String],
        snapshot_id: Option<&str>,
        after: Option<&str>,
        request_type: Option<&str>,
        same_origin: bool,
        filter: Option<&str>,
        limit: Option<u64>,
        full: bool,
        wait_ms: Option<u64>,
        reply: Reply<Option<oneshot::Receiver<ApiResult>>>,
    ) {
        let Some(ex) = self.executors.get(executor_name) else {
            let _ = reply.send(None);
            return;
        };
        if !ex.online || ex.conn.is_none() {
            let _ = reply.send(None);
            return;
        }
        let conn = ex.conn.unwrap();
        let request_id = uuid_v4();
        let (qtx, qrx) = oneshot::channel();
        self.capture_queries
            .insert(request_id.clone(), CaptureQueryEntry { conn, reply: qtx });
        let mut frame = Map::new();
        frame.insert("type".into(), Value::String("query_capture".into()));
        frame.insert("requestId".into(), Value::String(request_id.clone()));
        frame.insert("action".into(), Value::String(action.to_string()));
        if let Some(section) = section {
            frame.insert("section".into(), Value::String(section.to_string()));
        }
        if !ids.is_empty() {
            frame.insert(
                "ids".into(),
                Value::Array(ids.iter().map(|s| Value::String(s.clone())).collect()),
            );
        }
        if let Some(id) = snapshot_id {
            frame.insert("snapshotId".into(), Value::String(id.to_string()));
        }
        if let Some(after) = after {
            frame.insert("after".into(), Value::String(after.to_string()));
        }
        if let Some(t) = request_type {
            frame.insert("requestType".into(), Value::String(t.to_string()));
        }
        if same_origin {
            frame.insert("sameOrigin".into(), Value::Bool(true));
        }
        if let Some(f) = filter {
            frame.insert("filter".into(), Value::String(f.to_string()));
        }
        if let Some(n) = limit {
            frame.insert("limit".into(), Value::from(n));
        }
        if full {
            frame.insert("full".into(), Value::Bool(true));
        }
        if let Some(ms) = wait_ms {
            frame.insert("waitMs".into(), Value::from(ms));
        }
        self.send_json(conn, &Value::Object(frame));
        let tx = self.tx.clone();
        let rid = request_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(CAPTURE_QUERY_TIMEOUT_MS)).await;
            let _ = tx.send(Event::QueryTimeout { request_id: rid });
        });
        let _ = reply.send(Some(qrx));
    }

    fn handle_start_install_offer(
        &mut self,
        executor_name: &str,
        source: String,
        filename: String,
        size: usize,
        reply: Reply<Option<oneshot::Receiver<ApiResult>>>,
    ) {
        let Some(ex) = self.executors.get(executor_name) else {
            let _ = reply.send(None);
            return;
        };
        if !ex.online || ex.conn.is_none() {
            let _ = reply.send(None);
            return;
        }
        let conn = ex.conn.unwrap();
        let request_id = uuid_v4();
        let (qtx, qrx) = oneshot::channel();
        self.install_offers.insert(request_id.clone(), InstallOfferEntry { conn, reply: qtx });
        let frame = json!({
            "type": "offer_install",
            "requestId": request_id,
            "source": source,
            "filename": filename,
            "size": size
        });
        self.send_json(conn, &frame);
        let tx = self.tx.clone();
        let rid = request_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(INSTALL_OFFER_TIMEOUT_MS)).await;
            let _ = tx.send(Event::QueryTimeout { request_id: rid });
        });
        let _ = reply.send(Some(qrx));
    }

    fn handle_invocation_timeout(&mut self, id: &str) {
        let Some(uid) = self.pending.get(id).map(|p| p.executor_uid) else { return };
        let conn = self
            .find_executor_by_uid(uid)
            .and_then(|e| if e.online { e.conn } else { None });
        self.finish(id, Err(ErrorObj::new("TIMEOUT", "能力执行超过超时上限")));
        if let Some(conn) = conn {
            self.send_json(conn, &json!({"type": "cancel", "id": id}));
        }
    }

    fn handle_cancel_confirm_timeout(&mut self, pending_id: &str, waiter_id: u64) {
        let Some(p) = self.pending.get_mut(pending_id) else { return };
        let Some(pos) = p.cancel_waiters.iter().position(|w| w.id == waiter_id) else {
            return;
        };
        let waiter = p.cancel_waiters.remove(pos);
        let _ = waiter.tx.send(CancelOutcome {
            id: pending_id.to_string(),
            cancelled: false,
            reason: Some("unconfirmed".to_string()),
        });
    }

    // ---- 调用入队与调度 ----

    fn handle_enqueue(
        &mut self,
        executor_name: String,
        capability: String,
        params: Value,
        timeout_seconds: f64,
        debug: bool,
        reply: Reply<InvocationOutcome>,
    ) {
        if self.stopping {
            let _ = reply.send(InvocationOutcome {
                result: Err(ErrorObj::new(
                    "HOST_STOPPING",
                    "宿主正在停止，调用未执行，可安全重试",
                )),
                debug: None,
            });
            return;
        }
        let Some(ex) = self.executors.get(&executor_name) else {
            let _ = reply.send(InvocationOutcome {
                result: Err(ErrorObj::new("EXECUTOR_OFFLINE", "执行器离线，调用未执行")),
                debug: None,
            });
            return;
        };
        let (uid, ex_name, ex_browser) = (ex.uid, ex.name.clone(), ex.browser.clone());
        let id = uuid_v4();
        let queued_at = now_ms();
        self.pending.insert(
            id.clone(),
            Pending {
                id: id.clone(),
                capability,
                executor_uid: uid,
                executor_name: ex_name,
                executor_browser: ex_browser,
                params,
                timeout_seconds: if timeout_seconds.is_finite() && timeout_seconds > 0.0 {
                    timeout_seconds
                } else {
                    30.0
                },
                queued_at,
                started_at: None,
                dispatched: false,
                grace_scheduled: false,
                debug,
                debug_summary: None,
                reply: Some(reply),
                cancel_waiters: Vec::new(),
            },
        );
        if let Some(ex) = self.find_executor_by_uid_mut(uid) {
            ex.queue.push_back(id);
        }
        self.pump_queue(uid);
    }

    fn pump_queue(&mut self, uid: u64) {
        loop {
            let next = {
                let Some(ex) = self.find_executor_by_uid_mut(uid) else { return };
                if !ex.online || ex.running >= ex.concurrency || ex.queue.is_empty() {
                    return;
                }
                let id = ex.queue.pop_front().unwrap();
                ex.running += 1;
                (id, ex.conn)
            };
            let (id, conn) = next;
            let details = {
                let Some(p) = self.pending.get_mut(&id) else { continue };
                p.dispatched = true;
                p.started_at = Some(now_ms());
                (
                    p.id.clone(),
                    p.capability.clone(),
                    p.params.clone(),
                    p.timeout_seconds,
                    p.debug,
                )
            };
            let (pid, capability, params, timeout_seconds, debug) = details;
            let delay_ms = (timeout_seconds * 1000.0 + 15_000.0).max(0.0);
            let tx = self.tx.clone();
            let timer_id = pid.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs_f64(delay_ms / 1000.0)).await;
                let _ = tx.send(Event::InvocationTimeout { id: timer_id });
            });
            let mut frame = Map::new();
            frame.insert("type".into(), Value::String("invoke".into()));
            frame.insert("id".into(), Value::String(pid));
            frame.insert("capability".into(), Value::String(capability));
            frame.insert("params".into(), params);
            if debug {
                frame.insert("debug".into(), Value::Bool(true));
            }
            if let Some(conn) = conn {
                self.send_json(conn, &Value::Object(frame));
            }
        }
    }

    fn finish(&mut self, id: &str, reply: ApiResult) {
        let Some(pending) = self.pending.remove(id) else { return };
        let uid = pending.executor_uid;
        if let Some(ex) = self.find_executor_by_uid_mut(uid) {
            if pending.dispatched {
                ex.running = ex.running.saturating_sub(1);
            } else {
                ex.queue.retain(|qid| qid != id);
            }
        }
        self.pump_queue(uid);
        let cancelled = matches!(&reply, Err(e) if e.code == "INVOCATION_CANCELLED");
        let outcome = CancelOutcome {
            id: id.to_string(),
            cancelled,
            reason: if cancelled { None } else { Some("not_found".to_string()) },
        };
        for waiter in pending.cancel_waiters {
            let _ = waiter.tx.send(outcome.clone());
        }
        if let Some(reply_tx) = pending.reply {
            let _ = reply_tx.send(InvocationOutcome { result: reply, debug: pending.debug_summary });
        }
    }

    // ---- 任务与取消 ----

    fn list_tasks(&self, browser: Option<&str>) -> Vec<Value> {
        let mut rows: Vec<(i64, Value)> = Vec::new();
        for (_, p) in self.pending.iter() {
            if let Some(b) = browser {
                if p.executor_name != b && p.executor_browser != b {
                    continue;
                }
            }
            let mut map = Map::new();
            map.insert("id".into(), Value::String(p.id.clone()));
            map.insert("capability".into(), Value::String(p.capability.clone()));
            map.insert("executor".into(), Value::String(p.executor_name.clone()));
            map.insert(
                "state".into(),
                Value::String(if p.dispatched { "running" } else { "queued" }.into()),
            );
            map.insert("queuedAt".into(), json!(p.queued_at));
            if p.dispatched {
                map.insert("startedAt".into(), json!(p.started_at.unwrap_or(p.queued_at)));
            }
            rows.push((p.queued_at, Value::Object(map)));
        }
        rows.sort_by_key(|(q, _)| *q);
        rows.into_iter().map(|(_, v)| v).collect()
    }

    fn start_cancel_plan(&mut self, ids: &[String]) -> Vec<CancelStep> {
        let mut steps = Vec::new();
        for id in ids {
            let Some(p) = self.pending.get(id) else {
                steps.push(CancelStep::Done(CancelOutcome {
                    id: id.clone(),
                    cancelled: false,
                    reason: Some("not_found".to_string()),
                }));
                continue;
            };
            if !p.dispatched {
                self.finish(
                    id,
                    Err(ErrorObj::new("INVOCATION_CANCELLED", INVOCATION_CANCELLED_QUEUED_MESSAGE)),
                );
                steps.push(CancelStep::Done(CancelOutcome {
                    id: id.clone(),
                    cancelled: true,
                    reason: None,
                }));
                continue;
            }
            let uid = p.executor_uid;
            let online_conn = self
                .find_executor_by_uid(uid)
                .and_then(|e| if e.online { e.conn } else { None });
            let Some(conn) = online_conn else {
                steps.push(CancelStep::Done(CancelOutcome {
                    id: id.clone(),
                    cancelled: false,
                    reason: Some("unconfirmed".to_string()),
                }));
                continue;
            };
            let waiter_id = self.alloc_waiter();
            let (wtx, wrx) = oneshot::channel();
            if let Some(p) = self.pending.get_mut(id) {
                p.cancel_waiters.push(CancelWaiter { id: waiter_id, tx: wtx });
            }
            let tx = self.tx.clone();
            let pid = id.clone();
            let confirm_ms = self.cancel_confirm_ms;
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(confirm_ms)).await;
                let _ = tx.send(Event::CancelConfirmTimeout { pending_id: pid, waiter_id });
            });
            self.send_json(conn, &json!({"type": "cancel", "id": id, "reason": "cancelled"}));
            steps.push(CancelStep::Wait { id: id.clone(), rx: wrx });
        }
        steps
    }

    fn cancel_queued(&mut self, browser: Option<&str>) -> Vec<String> {
        let mut targets: Vec<(i64, usize, String)> = Vec::new();
        for (idx, (id, p)) in self.pending.iter().enumerate() {
            if p.dispatched {
                continue;
            }
            if let Some(b) = browser {
                if p.executor_name != b && p.executor_browser != b {
                    continue;
                }
            }
            targets.push((p.queued_at, idx, id.clone()));
        }
        targets.sort_by_key(|(q, idx, _)| (*q, *idx));
        let mut ids = Vec::new();
        for (_, _, id) in targets {
            ids.push(id.clone());
            self.finish(
                &id,
                Err(ErrorObj::new("INVOCATION_CANCELLED", INVOCATION_CANCELLED_QUEUED_MESSAGE)),
            );
        }
        ids
    }

    // ---- 停止 ----

    fn request_stop(&mut self) -> Value {
        if self.stopping {
            return json!({"stopped": false, "alreadyStopping": true});
        }
        self.stopping = true;
        let pending_count = self.pending.len();
        self.log("daemon_stopping", Some(format!("pending={pending_count}")));
        let queued: Vec<String> = self
            .executors
            .values()
            .flat_map(|e| e.queue.iter().cloned())
            .collect();
        for id in queued {
            let still_queued = self.pending.get(&id).map(|p| !p.dispatched).unwrap_or(false);
            if still_queued {
                self.finish(
                    &id,
                    Err(ErrorObj::new("HOST_STOPPING", "宿主正在停止，调用未执行，可安全重试")),
                );
            }
        }
        self.spawn_stop_sequence();
        let grace_seconds = ((self.stop_grace_ms as f64) / 1000.0).round() as i64;
        json!({"stopped": true, "graceSeconds": grace_seconds})
    }

    fn spawn_stop_sequence(&self) {
        let tx = self.tx.clone();
        let grace_ms = self.stop_grace_ms;
        let on_stop = self.on_stop.clone();
        tokio::spawn(async move {
            let (r, rx) = oneshot::channel();
            if tx.send(Event::StopBroadcast { reply: r }).is_err() {
                return;
            }
            let _ = rx.await;
            let deadline = now_ms() + grace_ms as i64;
            loop {
                if now_ms() >= deadline {
                    break;
                }
                let (r, rx) = oneshot::channel();
                if tx.send(Event::StopHasInFlight { reply: r }).is_err() {
                    return;
                }
                match rx.await {
                    Ok(true) => {}
                    _ => break,
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            let (r, rx) = oneshot::channel();
            if tx.send(Event::StopFinalize { reply: r }).is_err() {
                return;
            }
            let _ = rx.await;
            tokio::time::sleep(Duration::from_millis(80)).await;
            let (r, rx) = oneshot::channel();
            if tx.send(Event::StopClose { reply: r }).is_err() {
                return;
            }
            if let Ok(Some(done)) = rx.await {
                let _ = done.await;
            }
            if let Some(cb) = on_stop {
                cb();
            }
        });
    }

    // ---- unpair ----

    fn unpair(&mut self, name: &str) -> bool {
        let mut removed = false;
        let tokens: Vec<String> = self
            .credentials
            .iter()
            .filter(|(_, rec)| rec.name == name)
            .map(|(t, _)| t.clone())
            .collect();
        for token in tokens {
            self.credentials.remove(&token);
            removed = true;
        }
        if removed {
            self.save_credentials();
            if let Some(conn) = self.executors.get(name).and_then(|e| e.conn) {
                self.send_out(conn, OutMsg::Close);
            }
            self.executors.remove(name);
            self.log("unpaired", Some(name.to_string()));
        }
        removed
    }
}

fn new_executor(uid: u64, name: &str, browser: &str) -> Executor {
    Executor {
        uid,
        name: name.to_string(),
        browser: browser.to_string(),
        online: false,
        conn: None,
        concurrency: DEFAULT_CONCURRENCY,
        running: 0,
        queue: VecDeque::new(),
        extension_version: String::new(),
        compatible: None,
        incompatible_reason: None,
    }
}

fn executor_status(ex: &Executor) -> ExecutorStatus {
    ExecutorStatus {
        name: ex.name.clone(),
        browser: ex.browser.clone(),
        online: ex.online,
        running: ex.running,
        queued: ex.queue.len() as u32,
        concurrency: ex.concurrency,
        extension_version: ex.extension_version.clone(),
        compatible: ex.compatible,
        incompatible_reason: ex.incompatible_reason.clone(),
    }
}

fn string_or_default(v: Option<&Value>, fallback: &str) -> String {
    match v {
        None | Some(Value::Null) => fallback.to_string(),
        Some(other) => js_string(other),
    }
}

fn clamp_concurrency(v: Option<&Value>) -> u32 {
    let n: Option<f64> = match v {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(if *b { 1.0 } else { 0.0 }),
        Some(Value::Number(num)) => num.as_f64(),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                Some(0.0)
            } else {
                t.parse::<f64>().ok().filter(|f| f.is_finite())
            }
        }
        _ => None,
    };
    match n {
        Some(x) if x.fract() == 0.0 && (1.0..=64.0).contains(&x) => x as u32,
        _ => DEFAULT_CONCURRENCY,
    }
}

pub fn unique_preserve(list: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in list {
        if seen.insert(item.clone()) {
            out.push(item.clone());
        }
    }
    out
}

pub async fn resolve_cancel_steps(steps: Vec<CancelStep>) -> Vec<CancelOutcome> {
    let futures = steps.into_iter().map(|step| async move {
        match step {
            CancelStep::Done(outcome) => outcome,
            CancelStep::Wait { id, rx } => rx.await.unwrap_or(CancelOutcome {
                id,
                cancelled: false,
                reason: Some("unconfirmed".to_string()),
            }),
        }
    });
    futures_util::future::join_all(futures).await
}

pub fn map_cancel_results(list: &[String], unique: &[String], outcomes: &[CancelOutcome]) -> Vec<Value> {
    list.iter()
        .map(|id| {
            unique
                .iter()
                .position(|u| u == id)
                .and_then(|idx| outcomes.get(idx))
                .map(|o| o.to_value())
                .unwrap_or_else(|| {
                    json!({"id": id, "cancelled": false, "reason": "not_found"})
                })
        })
        .collect()
}

pub fn append_line(path: &Path, line: &str) {
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = file.write_all(line.as_bytes());
    }
}
