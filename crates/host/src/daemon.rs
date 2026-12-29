// 宿主守护进程：WebSocket 通道 + 配对 + HTTP IPC + 调用路由编排。
// 状态迁移全部在 state.rs 的单 owner 事件循环里；本模块负责 IO、HTTP/WS 接入与
// 需要跨多步事件的调用编排（实时能力查询、寻址、列表投影）。
use crate::paths::ensure_ipc_token;
use crate::protocol::{
    version_incompatible_reason, CANCEL_CONFIRM_MS, CAPTURE_WAIT_DEFAULT_MS, CAPTURE_WAIT_MAX_MS,
    DEFAULT_PORT, HOST_FEATURES, HOST_VERSION, SHUTDOWN_GRACE_MS,
};
use crate::script::{cap_id_from_value, capability_matches_query, is_http_url};
use crate::state::{
    map_cancel_results, resolve_cancel_steps, unique_preserve, ApiResult, ErrorObj, Event,
    ExecutorStatus, InvocationOutcome, OutMsg, Reply, Snapshot, StateConfig, StateMachine,
};
use crate::util::{js_nullish_string, js_string};
use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

const PAIR_PAGE_HTML: &str = include_str!("pair-page.html");
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;

static NEXT_CONN_ID: AtomicU64 = AtomicU64::new(1);

fn next_conn_id() -> u64 {
    NEXT_CONN_ID.fetch_add(1, Ordering::Relaxed)
}

fn extension_origin_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^(chrome-extension|moz-extension|safari-web-extension)://[a-z0-9-]+$").unwrap())
}

fn pair_origin_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^http://127\.0\.0\.1(:\d+)?$").unwrap())
}

fn is_extension_origin(origin: &str) -> bool {
    extension_origin_re().is_match(origin)
}

fn is_pair_origin(origin: &str) -> bool {
    pair_origin_re().is_match(origin)
}

// ---- 能力视图（ADR-0014）----

fn brief_view(cap: &Value) -> Value {
    let mut map = Map::new();
    map.insert("id".into(), Value::String(cap_id_from_value(cap)));
    map.insert(
        "description".into(),
        match cap.get("description") {
            None | Some(Value::Null) => Value::String(String::new()),
            Some(v) => v.clone(),
        },
    );
    Value::Object(map)
}

fn full_view(cap: &Value) -> Value {
    let mut map = Map::new();
    map.insert("id".into(), Value::String(cap_id_from_value(cap)));
    map.insert(
        "description".into(),
        match cap.get("description") {
            None | Some(Value::Null) => Value::String(String::new()),
            Some(v) => v.clone(),
        },
    );
    if let Some(contract) = cap.get("contract") {
        map.insert("contract".into(), contract.clone());
    }
    if let Some(entry) = cap.get("entry") {
        map.insert("entry".into(), entry.clone());
    }
    if let Some(timeout) = cap.get("timeoutSeconds") {
        map.insert("timeoutSeconds".into(), timeout.clone());
    }
    map.insert("visible".into(), Value::Bool(cap.get("visible") == Some(&Value::Bool(true))));
    map.insert(
        "version".into(),
        match cap.get("version") {
            None | Some(Value::Null) => Value::String(String::new()),
            Some(v) => v.clone(),
        },
    );
    Value::Object(map)
}

fn dedupe_by_id(caps: Vec<Value>) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for cap in caps {
        let id = cap_id_from_value(&cap);
        if seen.insert(id) {
            out.push(cap);
        }
    }
    out
}

fn filter_capabilities(caps: Vec<Value>, keywords: &[String]) -> Vec<Value> {
    let terms: Vec<String> = keywords
        .iter()
        .map(|k| k.to_lowercase())
        .filter(|k| !k.is_empty())
        .collect();
    if terms.is_empty() {
        return caps;
    }
    caps.into_iter()
        .filter(|cap| {
            let hay = format!(
                "{}\n{}",
                cap_id_from_value(cap),
                js_nullish_string(cap.get("description"), "")
            )
            .to_lowercase();
            terms.iter().all(|term| hay.contains(term))
        })
        .collect()
}

fn not_found_error(query: &str, any_offline: bool) -> ErrorObj {
    ErrorObj::new(
        "CAPABILITY_NOT_FOUND",
        format!(
            "没有已连接执行器提供能力 {query}{}",
            if any_offline { "（有执行器离线）" } else { "" }
        ),
    )
}

fn disabled_error(caps: &[Value]) -> ErrorObj {
    let ids = unique_preserve(&caps.iter().map(cap_id_from_value).collect::<Vec<_>>());
    ErrorObj::new(
        "CAPABILITY_NOT_FOUND",
        format!("能力 {} 已停用，可在扩展选项页重新启用后调用", ids.join("、")),
    )
}

fn ambiguous_error(query: &str, ids: &[String]) -> ErrorObj {
    ErrorObj::new(
        "AMBIGUOUS_CAPABILITY",
        format!("短名 {query} 对应多个能力：{}，请用完整标识（命名空间/名称）指定", ids.join("、")),
    )
}

fn incompatible_error(executor: &ExecutorStatus) -> ErrorObj {
    let message = executor
        .incompatible_reason
        .clone()
        .unwrap_or_else(|| version_incompatible_reason(&executor.extension_version, HOST_VERSION));
    ErrorObj::new("EXECUTOR_INCOMPATIBLE", message)
}

fn error_value(err: &ErrorObj) -> Value {
    let mut map = Map::new();
    map.insert("ok".into(), Value::Bool(false));
    map.insert("error".into(), err.to_value());
    Value::Object(map)
}

// ---- 选项与句柄 ----

pub struct DaemonOptions {
    pub port: u16,
    /// None 表示不读写状态目录（测试/内嵌场景）；默认使用 ~/.agentscript。
    pub state_dir: Option<PathBuf>,
    pub stop_grace_ms: u64,
    pub cancel_confirm_ms: u64,
    pub on_stop: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl Default for DaemonOptions {
    fn default() -> Self {
        Self {
            port: DEFAULT_PORT,
            state_dir: Some(crate::paths::default_state_dir()),
            stop_grace_ms: SHUTDOWN_GRACE_MS,
            cancel_confirm_ms: CANCEL_CONFIRM_MS,
            on_stop: None,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct CaptureQuery {
    pub action: String,
    pub section: Option<String>,
    pub ids: Vec<String>,
    pub snapshot_id: Option<String>,
    pub after: Option<String>,
    pub request_type: Option<String>,
    pub same_origin: bool,
    pub filter: Option<String>,
    pub limit: Option<u64>,
    pub full: bool,
    pub wait_ms: Option<u64>,
    pub browser: Option<String>,
}

fn capture_error_rank(code: &str) -> u8 {
    match code {
        "DEV_SESSION_ENDED" => 0,
        "WAIT_TIMEOUT" => 1,
        "DEV_SESSION_REQUIRED" => 2,
        _ => 3,
    }
}

fn choose_capture_error(best: &mut Option<ErrorObj>, candidate: ErrorObj) {
    let replace = match best {
        None => true,
        Some(cur) => capture_error_rank(&candidate.code) < capture_error_rank(&cur.code),
    };
    if replace {
        *best = Some(candidate);
    }
}

#[derive(Clone)]
pub struct DaemonClient {
    tx: mpsc::UnboundedSender<Event>,
    port: u16,
    host_session_id: String,
}

impl DaemonClient {
    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn host_session_id(&self) -> &str {
        &self.host_session_id
    }

    pub fn pair_url(&self, token: &str) -> String {
        format!("http://127.0.0.1:{}/pair#token={}", self.port, token)
    }

    async fn request<T>(&self, build: impl FnOnce(Reply<T>) -> Event) -> Result<T, ErrorObj> {
        let (tx, rx) = oneshot::channel();
        if self.tx.send(build(tx)).is_err() {
            return Err(ErrorObj::new("SYSTEM", "宿主已停止"));
        }
        rx.await.map_err(|_| ErrorObj::new("SYSTEM", "宿主已停止"))
    }

    pub async fn snapshot(&self) -> Result<Snapshot, ErrorObj> {
        self.request(|reply| Event::Snapshot { reply }).await
    }

    pub async fn status_values(&self) -> Result<Vec<Value>, ErrorObj> {
        let snapshot = self.snapshot().await?;
        Ok(snapshot.executors.iter().map(|e| e.to_value()).collect())
    }

    async fn query_many(&self, names: &[String], include_disabled: bool) -> Vec<Vec<Value>> {
        let mut receivers: Vec<Option<oneshot::Receiver<Vec<Value>>>> = Vec::with_capacity(names.len());
        for name in names {
            let (tx, rx) = oneshot::channel();
            if self
                .tx
                .send(Event::StartQuery {
                    executor_name: name.clone(),
                    include_disabled,
                    reply: tx,
                })
                .is_err()
            {
                receivers.push(None);
                continue;
            }
            match rx.await {
                Ok(Some(inner)) => receivers.push(Some(inner)),
                _ => receivers.push(None),
            }
        }
        let futures = receivers.into_iter().map(|opt| async move {
            match opt {
                Some(rx) => rx.await.unwrap_or_default(),
                None => Vec::new(),
            }
        });
        futures_util::future::join_all(futures).await
    }

    fn merge_caps(snapshot: &Snapshot, names: &[String], lists: Vec<Vec<Value>>) -> Vec<Value> {
        let mut out = Vec::new();
        for (name, list) in names.iter().zip(lists.into_iter()) {
            let browser = snapshot
                .executors
                .iter()
                .find(|e| &e.name == name)
                .map(|e| e.browser.clone())
                .unwrap_or_default();
            for cap in list {
                let mut cap = cap;
                if let Value::Object(map) = &mut cap {
                    map.insert("browser".into(), Value::String(browser.clone()));
                    map.insert("executor".into(), Value::String(name.clone()));
                }
                out.push(cap);
            }
        }
        out
    }

    /// 实时向所有在线执行器查询能力，合并 browser/executor（不去重、不投影）。
    pub async fn list_capabilities_raw(&self, include_disabled: bool) -> Vec<Value> {
        let Ok(snapshot) = self.snapshot().await else { return Vec::new() };
        let names: Vec<String> = snapshot.executors.iter().filter(|e| e.online).map(|e| e.name.clone()).collect();
        let lists = self.query_many(&names, include_disabled).await;
        Self::merge_caps(&snapshot, &names, lists)
    }

    pub async fn capability_list(&self, full: bool, keywords: Vec<String>) -> Result<Value, ErrorObj> {
        let snapshot = self.snapshot().await?;
        let any_online = snapshot.executors.iter().any(|e| e.online);
        let incompatible: Vec<&ExecutorStatus> =
            snapshot.executors.iter().filter(|e| e.compatible == Some(false)).collect();
        if !any_online {
            if let Some(first) = incompatible.first() {
                return Err(incompatible_error(first));
            }
        }
        let names: Vec<String> = snapshot.executors.iter().filter(|e| e.online).map(|e| e.name.clone()).collect();
        let lists = self.query_many(&names, false).await;
        let caps = dedupe_by_id(Self::merge_caps(&snapshot, &names, lists));
        let filtered = filter_capabilities(caps, &keywords);
        let out: Vec<Value> = filtered
            .iter()
            .map(|c| if full { full_view(c) } else { brief_view(c) })
            .collect();
        Ok(Value::Array(out))
    }

    pub async fn describe_capabilities(&self, queries: Vec<String>) -> Result<Vec<Value>, ErrorObj> {
        let snapshot1 = self.snapshot().await?;
        let names: Vec<String> =
            snapshot1.executors.iter().filter(|e| e.online).map(|e| e.name.clone()).collect();
        let lists = self.query_many(&names, true).await;
        let all = dedupe_by_id(Self::merge_caps(&snapshot1, &names, lists));
        let snapshot2 = self.snapshot().await?;
        let executors = &snapshot2.executors;
        let active_caps: Vec<&Value> =
            all.iter().filter(|c| c.get("enabled") != Some(&Value::Bool(false))).collect();
        let any_offline = executors.iter().any(|e| !e.online);
        let has_online = executors.iter().any(|e| e.online);
        let incompatible = if has_online {
            None
        } else {
            executors.iter().find(|e| e.compatible == Some(false)).map(incompatible_error)
        };
        Ok(queries
            .iter()
            .map(|q| describe_one(q, &active_caps, &all, any_offline, incompatible.clone()))
            .collect())
    }

    async fn resolve_executor(
        &self,
        query: &Value,
        browser: Option<&str>,
        include_disabled: bool,
    ) -> Result<(String, Value), ErrorObj> {
        let snapshot = self.snapshot().await?;
        let all = &snapshot.executors;
        let online: Vec<&ExecutorStatus> = all.iter().filter(|e| e.online).collect();
        let targets: Vec<&ExecutorStatus> = match browser {
            Some(b) => online
                .iter()
                .copied()
                .filter(|e| e.name == b || e.browser == b)
                .collect(),
            None => online.clone(),
        };
        if let Some(b) = browser {
            if targets.is_empty() {
                if let Some(inc) =
                    all.iter().find(|e| e.compatible == Some(false) && (e.name == b || e.browser == b))
                {
                    return Err(incompatible_error(inc));
                }
            }
        } else if online.is_empty() {
            if let Some(inc) = all.iter().find(|e| e.compatible == Some(false)) {
                return Err(incompatible_error(inc));
            }
        }
        if let Some(b) = browser {
            if targets.is_empty() {
                let known = snapshot.credentials.iter().any(|c| c.name == b || c.browser == b);
                if !known {
                    let names: Vec<&str> = snapshot.credentials.iter().map(|c| c.name.as_str()).collect();
                    let hint = if names.is_empty() {
                        "尚未配对任何浏览器".to_string()
                    } else {
                        format!("可用：{}", names.join(", "))
                    };
                    return Err(ErrorObj::new(
                        "EXECUTOR_NOT_FOUND",
                        format!("没有名为 {b} 的执行器，{hint}"),
                    ));
                }
                return Err(ErrorObj::new(
                    "EXECUTOR_OFFLINE",
                    format!(
                        "执行器 {b} 未连接。若浏览器开着，扩展可能正在重连或已被挂起：点一下浏览器里的 AgentScript 图标即可立刻唤醒"
                    ),
                ));
            }
        }
        let target_names: Vec<String> = targets.iter().map(|e| e.name.clone()).collect();
        let lists = self.query_many(&target_names, include_disabled).await;
        let match_query = if query.is_null() { String::new() } else { js_string(query) };
        let display_query = js_string(query);
        let mut hits: Vec<(String, Value)> = Vec::new();
        for (i, list) in lists.iter().enumerate() {
            for cap in list.iter() {
                if capability_matches_query(cap, &match_query) {
                    hits.push((target_names[i].clone(), cap.clone()));
                }
            }
        }
        if hits.is_empty() {
            if !include_disabled {
                let disabled_lists = self.query_many(&target_names, true).await;
                let mut disabled = Vec::new();
                for list in disabled_lists.iter() {
                    for cap in list.iter() {
                        if cap.get("enabled") == Some(&Value::Bool(false))
                            && capability_matches_query(cap, &match_query)
                        {
                            disabled.push(cap.clone());
                        }
                    }
                }
                if !disabled.is_empty() {
                    return Err(disabled_error(&disabled));
                }
            }
            let fresh = self.snapshot().await.unwrap_or(snapshot);
            let any_offline = fresh.executors.iter().any(|e| !e.online);
            return Err(not_found_error(&display_query, any_offline));
        }
        let ids = unique_preserve(&hits.iter().map(|(_, cap)| cap_id_from_value(cap)).collect::<Vec<_>>());
        if ids.len() > 1 {
            return Err(ambiguous_error(&display_query, &ids));
        }
        let exec_names = unique_preserve(&hits.iter().map(|(name, _)| name.clone()).collect::<Vec<_>>());
        if exec_names.len() > 1 {
            return Err(ErrorObj::new(
                "AMBIGUOUS_CAPABILITY",
                format!(
                    "能力 {} 在多个执行器上可用：{}，请用 --browser 指定",
                    ids[0],
                    exec_names.join(", ")
                ),
            ));
        }
        let hit = hits.into_iter().next().unwrap();
        Ok(hit)
    }

    pub async fn run_capability_value(
        &self,
        query: Value,
        params: Value,
        browser: Option<String>,
    ) -> ApiResult {
        match self.run_capability_outcome(query, params, browser, false).await? {
            InvocationOutcome { result, .. } => result,
        }
    }

    // 调用执行并带回 debug 摘要（仅 debug=true 时扩展才会附 debugId/expiresAt/清单）。
    pub async fn run_capability_outcome(
        &self,
        query: Value,
        params: Value,
        browser: Option<String>,
        debug: bool,
    ) -> Result<InvocationOutcome, ErrorObj> {
        if self.is_stopping().await? {
            return Err(ErrorObj::new("HOST_STOPPING", "宿主正在停止，调用未执行，可安全重试"));
        }
        let (executor_name, cap) = self.resolve_executor(&query, browser.as_deref(), false).await?;
        let capability = cap_id_from_value(&cap);
        let timeout_seconds = match cap.get("timeoutSeconds") {
            None | Some(Value::Null) => 30.0,
            Some(Value::Number(n)) => n.as_f64().unwrap_or(30.0),
            Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(30.0),
            _ => 30.0,
        };
        let (tx, rx) = oneshot::channel();
        if self
            .tx
            .send(Event::EnqueueInvocation {
                executor_name,
                capability,
                params,
                timeout_seconds,
                debug,
                reply: tx,
            })
            .is_err()
        {
            return Err(ErrorObj::new("SYSTEM", "宿主已停止"));
        }
        match rx.await {
            Ok(outcome) => Ok(outcome),
            Err(_) => Err(ErrorObj::new("SYSTEM", "宿主已停止")),
        }
    }

    pub async fn run_capability(&self, query: &str, params: Value, browser: Option<&str>) -> ApiResult {
        self.run_capability_value(Value::String(query.to_string()), params, browser.map(|s| s.to_string()))
            .await
    }

    // 向单个执行器要已安装脚本源码。只读：不在宿主落盘、不写日志或调用记录。
    async fn query_source(&self, executor_name: &str, capability: &str) -> ApiResult {
        let (tx, rx) = oneshot::channel();
        if self
            .tx
            .send(Event::StartSourceQuery {
                executor_name: executor_name.to_string(),
                capability: capability.to_string(),
                reply: tx,
            })
            .is_err()
        {
            return Err(ErrorObj::new("SYSTEM", "宿主已停止"));
        }
        let inner = match rx.await {
            Ok(Some(inner)) => inner,
            Ok(None) => {
                return Err(ErrorObj::new("EXECUTOR_OFFLINE", "执行器离线，未返回脚本源码"));
            }
            Err(_) => return Err(ErrorObj::new("SYSTEM", "宿主已停止")),
        };
        match inner.await {
            Ok(result) => result,
            Err(_) => Err(ErrorObj::new("SYSTEM", "宿主已停止")),
        }
    }

    /// `agentscript source`：读取已安装脚本完整源码与元信息（含停用脚本）。
    /// 只读；`lines` 为 1-based 闭区间行范围，返回片段但保留完整源码的 length/sha256。
    pub async fn source_capability(
        &self,
        query: &str,
        browser: Option<&str>,
        lines: Option<(usize, usize)>,
    ) -> ApiResult {
        if let Some((from, to)) = lines {
            if from == 0 || to < from {
                return Err(ErrorObj::new(
                    "INVALID_PARAMS",
                    "--lines 格式应为 <A>-<B>（1-based，A ≤ B）",
                ));
            }
        }
        let (executor_name, cap) = self
            .resolve_executor(&Value::String(query.to_string()), browser, true)
            .await?;
        let capability = cap_id_from_value(&cap);
        let source = self.query_source(&executor_name, &capability).await?;
        match lines {
            Some((from, to)) => apply_line_range(source, from, to),
            None => Ok(source),
        }
    }

    // 只读检索的目标执行器：多个在线时全部查询（结果按执行器标注来源），--browser 时只取匹配的
    async fn resolve_find_executors(&self, browser: Option<&str>) -> Result<Vec<(String, String)>, ErrorObj> {
        let snapshot = self.snapshot().await?;
        let all = &snapshot.executors;
        let online: Vec<&ExecutorStatus> = all.iter().filter(|e| e.online).collect();
        let targets: Vec<&ExecutorStatus> = match browser {
            Some(b) => online.iter().copied().filter(|e| e.name == b || e.browser == b).collect(),
            None => online,
        };
        if let Some(b) = browser {
            if targets.is_empty() {
                if let Some(inc) = all
                    .iter()
                    .find(|e| e.compatible == Some(false) && (e.name == b || e.browser == b))
                {
                    return Err(incompatible_error(inc));
                }
                let known = snapshot.credentials.iter().any(|c| c.name == b || c.browser == b);
                if !known {
                    let names: Vec<&str> = snapshot.credentials.iter().map(|c| c.name.as_str()).collect();
                    let hint = if names.is_empty() {
                        "尚未配对任何浏览器".to_string()
                    } else {
                        format!("可用：{}", names.join(", "))
                    };
                    return Err(ErrorObj::new(
                        "EXECUTOR_NOT_FOUND",
                        format!("没有名为 {b} 的执行器，{hint}"),
                    ));
                }
                return Err(ErrorObj::new(
                    "EXECUTOR_OFFLINE",
                    format!(
                        "执行器 {b} 未连接。若浏览器开着，扩展可能正在重连或已被挂起：点一下浏览器里的 AgentScript 图标即可立刻唤醒"
                    ),
                ));
            }
        } else if targets.is_empty() {
            if let Some(inc) = all.iter().find(|e| e.compatible == Some(false)) {
                return Err(incompatible_error(inc));
            }
            if snapshot.credentials.is_empty() {
                return Err(ErrorObj::new(
                    "EXECUTOR_OFFLINE",
                    "没有已连接的执行器：请先在浏览器安装并打开 AgentScript 扩展，再运行 agentscript pair 完成配对",
                ));
            }
            let names: Vec<&str> = snapshot.credentials.iter().map(|c| c.name.as_str()).collect();
            return Err(ErrorObj::new(
                "EXECUTOR_OFFLINE",
                format!(
                    "执行器离线（已配对：{}）：请打开对应的浏览器；若浏览器已打开，点一下工具栏的 AgentScript 图标唤醒扩展",
                    names.join(", ")
                ),
            ));
        }
        Ok(targets.into_iter().map(|e| (e.name.clone(), e.browser.clone())).collect())
    }

    async fn query_find_on(&self, executor_name: &str, mode: &str, value: &str) -> ApiResult {
        let (tx, rx) = oneshot::channel();
        if self
            .tx
            .send(Event::StartFindQuery {
                executor_name: executor_name.to_string(),
                mode: mode.to_string(),
                value: value.to_string(),
                reply: tx,
            })
            .is_err()
        {
            return Err(ErrorObj::new("SYSTEM", "宿主已停止"));
        }
        let inner = match rx.await {
            Ok(Some(inner)) => inner,
            Ok(None) => return Err(ErrorObj::new("EXECUTOR_OFFLINE", "执行器离线，未返回检索结果")),
            Err(_) => return Err(ErrorObj::new("SYSTEM", "宿主已停止")),
        };
        match inner.await {
            Ok(result) => result,
            Err(_) => Err(ErrorObj::new("SYSTEM", "宿主已停止")),
        }
    }

    /// `agentscript find`：只读检索已装脚本。text 搜标识/描述/源码，url 查 @match 影响面，
    /// method 按声明方法过滤。多执行器在线时逐个查询并合并（每条结果带 executor/browser）；
    /// 不落盘、不写调用记录。
    pub async fn find_scripts(&self, mode: String, value: String, browser: Option<&str>) -> ApiResult {
        if self.is_stopping().await? {
            return Err(ErrorObj::new("HOST_STOPPING", "宿主正在停止，检索请求未执行，可安全重试"));
        }
        let mode = mode.trim().to_ascii_lowercase();
        let value = match mode.as_str() {
            "text" => value,
            "url" => value.trim().to_string(),
            "method" => value.trim().to_ascii_uppercase(),
            _ => return Err(ErrorObj::new("INVALID_PARAMS", "检索方式必须是 text / url / method 之一")),
        };
        if value.trim().is_empty() {
            return Err(ErrorObj::new("INVALID_PARAMS", "检索值不能为空"));
        }
        match mode.as_str() {
            "url" if !is_http_url(&value) => {
                return Err(ErrorObj::new(
                    "INVALID_PARAMS",
                    format!("--url 需要合法的 http/https URL：{value}"),
                ));
            }
            "method"
                if !matches!(
                    value.as_str(),
                    "GET" | "HEAD" | "OPTIONS" | "POST" | "PUT" | "PATCH" | "DELETE"
                ) =>
            {
                return Err(ErrorObj::new(
                    "INVALID_PARAMS",
                    format!("不支持的 HTTP 方法：{value}（可用：GET HEAD OPTIONS POST PUT PATCH DELETE）"),
                ));
            }
            _ => {}
        }
        let targets = self.resolve_find_executors(browser).await?;
        let futures = targets.iter().map(|(name, _)| {
            let mode = mode.clone();
            let value = value.clone();
            async move { self.query_find_on(name, &mode, &value).await }
        });
        let results = futures_util::future::join_all(futures).await;
        let mut merged: Vec<Value> = Vec::new();
        let mut truncated = false;
        for ((name, browser_type), result) in targets.iter().zip(results.into_iter()) {
            let payload = result?;
            if payload.get("truncated") == Some(&Value::Bool(true)) {
                truncated = true;
            }
            if let Some(items) = payload.get("matches").and_then(|v| v.as_array()) {
                for item in items {
                    let mut item = item.clone();
                    if let Some(obj) = item.as_object_mut() {
                        obj.insert("executor".into(), Value::String(name.clone()));
                        obj.insert("browser".into(), Value::String(browser_type.clone()));
                    }
                    merged.push(item);
                }
            }
        }
        Ok(json!({
            "query": {"mode": mode, "value": value},
            "matches": merged,
            "truncated": truncated,
        }))
    }

    async fn query_debug_on(
        &self,
        executor_name: &str,
        action: &str,
        debug_id: Option<&str>,
        section: Option<&str>,
        ids: &[String],
    ) -> ApiResult {
        let (tx, rx) = oneshot::channel();
        if self
            .tx
            .send(Event::StartDebugQuery {
                executor_name: executor_name.to_string(),
                action: action.to_string(),
                debug_id: debug_id.map(|s| s.to_string()),
                section: section.map(|s| s.to_string()),
                ids: ids.to_vec(),
                reply: tx,
            })
            .is_err()
        {
            return Err(ErrorObj::new("SYSTEM", "宿主已停止"));
        }
        let inner = match rx.await {
            Ok(Some(inner)) => inner,
            Ok(None) => return Err(ErrorObj::new("EXECUTOR_OFFLINE", "执行器离线，未返回调试数据")),
            Err(_) => return Err(ErrorObj::new("SYSTEM", "宿主已停止")),
        };
        match inner.await {
            Ok(result) => result,
            Err(_) => Err(ErrorObj::new("SYSTEM", "宿主已停止")),
        }
    }

    /// `agentscript debug show`：向在线执行器（或 `--browser` 指定的一个）读取调试快照。
    /// debugId 随机且每次调试只保留最近一个，多执行器时并行查询、取命中者；
    /// 都没命中时优先报过期（DEBUG_SNAPSHOT_EXPIRED），其次不存在（DEBUG_SNAPSHOT_NOT_FOUND）。
    pub async fn debug_show(
        &self,
        debug_id: String,
        section: Option<String>,
        ids: Vec<String>,
        browser: Option<&str>,
    ) -> ApiResult {
        if self.is_stopping().await? {
            return Err(ErrorObj::new("HOST_STOPPING", "宿主正在停止，调试查询未执行，可安全重试"));
        }
        let debug_id = debug_id.trim().to_string();
        if debug_id.is_empty() {
            return Err(ErrorObj::new("INVALID_PARAMS", "缺少 debugId"));
        }
        let section = match section.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            None => None,
            Some(s) if matches!(s, "page" | "request" | "runtime") => Some(s.to_string()),
            Some(_) => {
                return Err(ErrorObj::new("INVALID_PARAMS", "section 只能是 page / request / runtime 之一"))
            }
        };
        let ids: Vec<String> = ids
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let targets = self.resolve_find_executors(browser).await?;
        let futures = targets.iter().map(|(name, _)| {
            let debug_id = debug_id.clone();
            let section = section.clone();
            let ids = ids.clone();
            async move {
                self.query_debug_on(name, "show", Some(&debug_id), section.as_deref(), &ids)
                    .await
            }
        });
        let results = futures_util::future::join_all(futures).await;
        let mut hit: Option<Value> = None;
        let mut expired: Option<ErrorObj> = None;
        let mut not_found: Option<ErrorObj> = None;
        let mut other: Option<ErrorObj> = None;
        for result in results {
            match result {
                Ok(v) => {
                    if hit.is_none() {
                        hit = Some(v);
                    }
                }
                Err(e) => match e.code.as_str() {
                    "DEBUG_SNAPSHOT_EXPIRED" => {
                        if expired.is_none() {
                            expired = Some(e);
                        }
                    }
                    "DEBUG_SNAPSHOT_NOT_FOUND" => {
                        if not_found.is_none() {
                            not_found = Some(e);
                        }
                    }
                    _ => {
                        if other.is_none() {
                            other = Some(e);
                        }
                    }
                },
            }
        }
        if let Some(v) = hit {
            return Ok(v);
        }
        if let Some(e) = expired {
            return Err(e);
        }
        if let Some(e) = not_found {
            return Err(e);
        }
        Err(other.unwrap_or_else(|| ErrorObj::new("DEBUG_SNAPSHOT_NOT_FOUND", "没有找到该调试快照")))
    }

    /// `agentscript debug clear`：清除执行器内存里的调试快照（不带 id 清当前快照）。
    pub async fn debug_clear(&self, debug_id: Option<String>, browser: Option<&str>) -> ApiResult {
        let debug_id = debug_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let targets = self.resolve_find_executors(browser).await?;
        let futures = targets.iter().map(|(name, _)| {
            let debug_id = debug_id.clone();
            async move { self.query_debug_on(name, "clear", debug_id.as_deref(), None, &[]).await }
        });
        let results = futures_util::future::join_all(futures).await;
        let mut cleared = false;
        let mut any_ok = false;
        let mut first_err: Option<ErrorObj> = None;
        for result in results {
            match result {
                Ok(v) => {
                    any_ok = true;
                    if v.get("cleared") == Some(&Value::Bool(true)) {
                        cleared = true;
                    }
                }
                Err(e) => {
                    if first_err.is_none() {
                        first_err = Some(e);
                    }
                }
            }
        }
        if !any_ok {
            return Err(first_err.unwrap_or_else(|| ErrorObj::new("SYSTEM", "未能清除调试快照")));
        }
        Ok(json!({ "cleared": cleared }))
    }

    // 向单个执行器发送开发会话观测查询（show/list/wait/clear；只读中转，不落盘/不写日志/调用记录）
    async fn query_capture_on(&self, executor_name: &str, q: &CaptureQuery) -> ApiResult {
        let (tx, rx) = oneshot::channel();
        if self
            .tx
            .send(Event::StartCaptureQuery {
                executor_name: executor_name.to_string(),
                action: q.action.clone(),
                section: q.section.clone(),
                ids: q.ids.clone(),
                snapshot_id: q.snapshot_id.clone(),
                after: q.after.clone(),
                request_type: q.request_type.clone(),
                same_origin: q.same_origin,
                filter: q.filter.clone(),
                limit: q.limit,
                full: q.full,
                wait_ms: q.wait_ms,
                reply: tx,
            })
            .is_err()
        {
            return Err(ErrorObj::new("SYSTEM", "宿主已停止"));
        }
        let inner = match rx.await {
            Ok(Some(inner)) => inner,
            Ok(None) => {
                return Err(ErrorObj::new(
                    "EXECUTOR_OFFLINE",
                    "执行器离线，未返回开发会话采集数据",
                ));
            }
            Err(_) => return Err(ErrorObj::new("SYSTEM", "宿主已停止")),
        };
        match inner.await {
            Ok(result) => result,
            Err(_) => Err(ErrorObj::new("SYSTEM", "宿主已停止")),
        }
    }

    /// `agentscript capture`（兼容旧调用形式）：等价于只带 action/section/ids/waitMs/browser 的 capture_query。
    pub async fn capture(
        &self,
        action: String,
        section: Option<String>,
        ids: Vec<String>,
        wait_ms: Option<u64>,
        browser: Option<&str>,
    ) -> ApiResult {
        self.capture_query(CaptureQuery {
            action,
            section,
            ids,
            wait_ms,
            browser: browser.map(|s| s.to_string()),
            ..Default::default()
        })
        .await
    }

    /// `agentscript capture`：读取/等待/清除/列出开发会话观测快照（只读中转，脱敏后输出）。
    /// 多执行器在线时并行查询：show/wait 取命中者，错误按 DEV_SESSION_ENDED > WAIT_TIMEOUT >
    /// DEV_SESSION_REQUIRED 优先；list 合并各执行器队列并附 `executors` 明细（每条 active/snapshot
    /// 带 `executor`，空结果带 `hint`）；clear 任一 cleared=true 即整体为 true。
    pub async fn capture_query(&self, q: CaptureQuery) -> ApiResult {
        if self.is_stopping().await? {
            return Err(ErrorObj::new(
                "HOST_STOPPING",
                "宿主正在停止，开发会话采集查询未执行，可安全重试",
            ));
        }
        let action = q.action.trim().to_string();
        if !matches!(action.as_str(), "show" | "list" | "wait" | "clear") {
            return Err(ErrorObj::new(
                "INVALID_PARAMS",
                "action 必须是 show / list / wait / clear 之一",
            ));
        }
        let section = q.section.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let ids: Vec<String> = q
            .ids
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let snapshot_id = q.snapshot_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let after = q.after.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let request_type = q.request_type.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let filter = q.filter.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let has_show_opt = section.is_some()
            || !ids.is_empty()
            || snapshot_id.is_some()
            || request_type.is_some()
            || q.same_origin
            || filter.is_some()
            || q.limit.is_some();
        if let Some(0) = q.limit {
            return Err(ErrorObj::new("INVALID_PARAMS", "limit 必须是正整数"));
        }
        match action.as_str() {
            "show" => {
                if let Some(s) = section.as_deref() {
                    if !matches!(s, "page" | "request" | "runtime") {
                        return Err(ErrorObj::new(
                            "INVALID_PARAMS",
                            "section 只能是 page / request / runtime 之一",
                        ));
                    }
                }
                if q.wait_ms.is_some() {
                    return Err(ErrorObj::new("INVALID_PARAMS", "waitMs 只适用于 capture wait"));
                }
                if after.is_some() {
                    return Err(ErrorObj::new("INVALID_PARAMS", "--after 只适用于 capture wait"));
                }
                if q.full {
                    return Err(ErrorObj::new("INVALID_PARAMS", "--full 只适用于 capture list"));
                }
            }
            "list" => {
                if has_show_opt {
                    return Err(ErrorObj::new(
                        "INVALID_PARAMS",
                        "--section / --id / --snapshot / --type / --same-origin / --filter / --limit 只适用于 capture show",
                    ));
                }
                if q.wait_ms.is_some() {
                    return Err(ErrorObj::new("INVALID_PARAMS", "waitMs 只适用于 capture wait"));
                }
                if after.is_some() {
                    return Err(ErrorObj::new("INVALID_PARAMS", "--after 只适用于 capture wait"));
                }
            }
            "wait" => {
                if has_show_opt {
                    return Err(ErrorObj::new(
                        "INVALID_PARAMS",
                        "--section / --id / --snapshot / --type / --same-origin / --filter / --limit 只适用于 capture show",
                    ));
                }
                if q.full {
                    return Err(ErrorObj::new("INVALID_PARAMS", "--full 只适用于 capture list"));
                }
            }
            _ => {
                if has_show_opt {
                    return Err(ErrorObj::new(
                        "INVALID_PARAMS",
                        "--section / --id / --snapshot / --type / --same-origin / --filter / --limit 只适用于 capture show",
                    ));
                }
                if q.full {
                    return Err(ErrorObj::new("INVALID_PARAMS", "--full 只适用于 capture list"));
                }
                if q.wait_ms.is_some() || after.is_some() {
                    return Err(ErrorObj::new(
                        "INVALID_PARAMS",
                        "--timeout / --after 只适用于 capture wait",
                    ));
                }
            }
        }
        let wait_ms = if action == "wait" {
            let ms = q.wait_ms.unwrap_or(CAPTURE_WAIT_DEFAULT_MS);
            if ms == 0 || ms > CAPTURE_WAIT_MAX_MS {
                return Err(ErrorObj::new(
                    "INVALID_PARAMS",
                    format!("等待时限应在 1-{CAPTURE_WAIT_MAX_MS} 毫秒之间"),
                ));
            }
            Some(ms)
        } else {
            None
        };
        let normalized = CaptureQuery {
            action: action.clone(),
            section,
            ids,
            snapshot_id,
            after,
            request_type,
            same_origin: q.same_origin,
            filter,
            limit: q.limit,
            full: q.full,
            wait_ms,
            browser: q.browser.clone(),
        };
        let targets = self.resolve_find_executors(q.browser.as_deref()).await?;
        let futures = targets.iter().map(|(name, _)| {
            let q = normalized.clone();
            async move { (name.clone(), self.query_capture_on(name, &q).await) }
        });
        let results = futures_util::future::join_all(futures).await;
        if action == "clear" {
            let mut cleared = false;
            let mut any_ok = false;
            let mut first_err: Option<ErrorObj> = None;
            for (_, result) in results {
                match result {
                    Ok(v) => {
                        any_ok = true;
                        if v.get("cleared") == Some(&Value::Bool(true)) {
                            cleared = true;
                        }
                    }
                    Err(e) => {
                        if first_err.is_none() {
                            first_err = Some(e);
                        }
                    }
                }
            }
            if !any_ok {
                return Err(first_err.unwrap_or_else(|| ErrorObj::new("SYSTEM", "未能清除开发会话快照")));
            }
            return Ok(json!({ "cleared": cleared }));
        }
        if action == "list" {
            let mut merged_active: Option<Value> = None;
            let mut snapshots: Vec<Value> = Vec::new();
            let mut items: Vec<Value> = Vec::new();
            let mut executors: Vec<Value> = Vec::new();
            let mut errors: Vec<String> = Vec::new();
            let mut storage_failed = false;
            let mut best_err: Option<ErrorObj> = None;
            let mut any_ok = false;
            for (name, result) in results {
                match result {
                    Ok(v) => {
                        any_ok = true;
                        let mut active_v = v.get("active").cloned().unwrap_or(Value::Null);
                        if let Some(obj) = active_v.as_object_mut() {
                            obj.insert("executor".into(), Value::String(name.clone()));
                        }
                        let count = v.get("count").and_then(|c| c.as_u64()).unwrap_or(0);
                        let failed = v.get("storageFailed") == Some(&Value::Bool(true));
                        if failed {
                            storage_failed = true;
                        }
                        executors.push(json!({
                            "name": name,
                            "active": active_v,
                            "count": count,
                            "storageFailed": failed,
                        }));
                        if merged_active.is_none() && !active_v.is_null() {
                            merged_active = Some(active_v.clone());
                        }
                        if let Some(arr) = v.get("snapshots").and_then(|x| x.as_array()) {
                            for mut s in arr.iter().cloned() {
                                if let Some(o) = s.as_object_mut() {
                                    o.insert("executor".into(), Value::String(name.clone()));
                                }
                                snapshots.push(s);
                            }
                        }
                        if normalized.full {
                            if let Some(arr) = v.get("items").and_then(|x| x.as_array()) {
                                for mut it in arr.iter().cloned() {
                                    if let Some(o) = it.as_object_mut() {
                                        o.insert("executor".into(), Value::String(name.clone()));
                                    }
                                    items.push(it);
                                }
                            }
                        }
                    }
                    Err(e) => {
                        errors.push(format!("{}（{}）", name, e.code));
                        executors.push(json!({
                            "name": name,
                            "active": Value::Null,
                            "count": 0,
                            "storageFailed": false,
                            "error": { "code": e.code.clone(), "message": e.message.clone() },
                        }));
                        choose_capture_error(&mut best_err, e);
                    }
                }
            }
            if !any_ok {
                return Err(best_err.unwrap_or_else(|| {
                    ErrorObj::new("SYSTEM", "没有可查询的开发会话（执行器未响应）")
                }));
            }
            snapshots.sort_by(|a, b| {
                let ka = a.get("createdAt").and_then(|x| x.as_str()).unwrap_or("");
                let kb = b.get("createdAt").and_then(|x| x.as_str()).unwrap_or("");
                ka.cmp(kb)
            });
            let count = snapshots.len();
            let mut merged = Map::new();
            merged.insert("ok".into(), Value::Bool(true));
            merged.insert(
                "active".into(),
                merged_active.clone().unwrap_or(Value::Null),
            );
            merged.insert("snapshots".into(), Value::Array(snapshots));
            merged.insert("count".into(), json!(count));
            merged.insert("storageFailed".into(), Value::Bool(storage_failed));
            merged.insert("executors".into(), Value::Array(executors));
            if normalized.full {
                merged.insert("items".into(), Value::Array(items));
            }
            if merged_active.is_none() && count == 0 {
                let names: Vec<&str> = normalized
                    .browser
                    .as_deref()
                    .map(|b| vec![b])
                    .unwrap_or_else(|| targets.iter().map(|(n, _)| n.as_str()).collect());
                let mut hint = format!(
                    "已查询执行器 {}：没有活跃开发会话，也没有冻结快照。",
                    names.join("、")
                );
                if !errors.is_empty() {
                    hint.push_str(&format!("部分执行器查询失败：{}。", errors.join("；")));
                }
                hint.push_str(
                    "请确认用户在哪个浏览器开启了开发会话（或点「完成并交给 Agent」冻结）；\
                     可用 --browser <执行器名> 指定查询，或先用 agentscript status 查看执行器列表。\
                     Agent/CLI 不能开启、冻结或延长会话。",
                );
                merged.insert("hint".into(), json!(hint));
            }
            return Ok(Value::Object(merged));
        }
        let mut hit: Option<Value> = None;
        let mut best_err: Option<ErrorObj> = None;
        for (_, result) in results {
            match result {
                Ok(v) => {
                    if hit.is_none() {
                        hit = Some(v);
                    }
                }
                Err(e) => choose_capture_error(&mut best_err, e),
            }
        }
        if let Some(v) = hit {
            return Ok(v);
        }
        if let Some(e) = best_err {
            return Err(e);
        }
        Err(ErrorObj::new(
            "DEV_SESSION_REQUIRED",
            "当前没有开发会话或可读快照",
        ))
    }

    pub async fn tasks(&self, browser: Option<String>) -> Result<Vec<Value>, ErrorObj> {
        self.request(|reply| Event::Tasks { browser, reply }).await
    }

    // 只为 `agentscript install` 选目标执行器：不按能力匹配，只看在线状态与 `--browser` 消歧。
    // 在线匹配必须唯一；都没匹配时按「不兼容 / 已配对离线 / 从未配对」给出可操作的错误。
    async fn resolve_offer_executor(&self, browser: Option<&str>) -> Result<(String, String), ErrorObj> {
        let snapshot = self.snapshot().await?;
        let all = &snapshot.executors;
        if let Some(b) = browser {
            // 执行器名字优先（名字在库里唯一），否则按浏览器类型匹配
            if let Some(ex) = all.iter().find(|e| e.name == b && e.online) {
                return Ok((ex.name.clone(), ex.browser.clone()));
            }
            let by_browser: Vec<&ExecutorStatus> = all.iter().filter(|e| e.browser == b && e.online).collect();
            if by_browser.len() == 1 {
                return Ok((by_browser[0].name.clone(), by_browser[0].browser.clone()));
            }
            if by_browser.len() > 1 {
                let names: Vec<&str> = by_browser.iter().map(|e| e.name.as_str()).collect();
                return Err(ErrorObj::new(
                    "AMBIGUOUS_EXECUTOR",
                    format!("有多个 {b} 执行器在线（{}），请用执行器名称指定", names.join(", ")),
                ));
            }
            let matching: Vec<&ExecutorStatus> =
                all.iter().filter(|e| e.name == b || e.browser == b).collect();
            if let Some(inc) = matching.iter().find(|e| e.compatible == Some(false)) {
                return Err(incompatible_error(inc));
            }
            let known = snapshot.credentials.iter().any(|c| c.name == b || c.browser == b);
            if !known {
                let names: Vec<&str> = snapshot.credentials.iter().map(|c| c.name.as_str()).collect();
                let hint = if names.is_empty() {
                    "尚未配对任何浏览器".to_string()
                } else {
                    format!("可用：{}", names.join(", "))
                };
                return Err(ErrorObj::new(
                    "EXECUTOR_NOT_FOUND",
                    format!("没有名为 {b} 的执行器，{hint}"),
                ));
            }
            return Err(ErrorObj::new(
                "EXECUTOR_OFFLINE",
                format!(
                    "执行器 {b} 未连接。若浏览器开着，扩展可能正在重连或已被挂起：点一下浏览器里的 AgentScript 图标即可立刻唤醒"
                ),
            ));
        }
        let online: Vec<&ExecutorStatus> = all.iter().filter(|e| e.online).collect();
        if online.is_empty() {
            if let Some(inc) = all.iter().find(|e| e.compatible == Some(false)) {
                return Err(incompatible_error(inc));
            }
            if snapshot.credentials.is_empty() {
                return Err(ErrorObj::new(
                    "EXECUTOR_OFFLINE",
                    "没有已连接的执行器：请先在浏览器安装并打开 AgentScript 扩展，再运行 agentscript pair 完成配对",
                ));
            }
            let names: Vec<&str> = snapshot.credentials.iter().map(|c| c.name.as_str()).collect();
            return Err(ErrorObj::new(
                "EXECUTOR_OFFLINE",
                format!(
                    "执行器离线（已配对：{}）：请打开对应的浏览器；若浏览器已打开，点一下工具栏的 AgentScript 图标唤醒扩展",
                    names.join(", ")
                ),
            ));
        }
        if online.len() > 1 {
            let names: Vec<&str> = online.iter().map(|e| e.name.as_str()).collect();
            return Err(ErrorObj::new(
                "AMBIGUOUS_EXECUTOR",
                format!("有多个执行器在线（{}），请用 --browser <name> 指定其一", names.join(", ")),
            ));
        }
        Ok((online[0].name.clone(), online[0].browser.clone()))
    }

    /// `agentscript install <file>`：把待审草稿交给执行器，由扩展打开选项页批准卡片。
    /// 只转交草稿、不批准也不入库：默认立即返回 `pending_approval`；解析失败由扩展返错。
    pub async fn offer_install(
        &self,
        source: String,
        filename: String,
        size: usize,
        browser: Option<&str>,
    ) -> ApiResult {
        if self.is_stopping().await? {
            return Err(ErrorObj::new("HOST_STOPPING", "宿主正在停止，安装请求未发送，可安全重试"));
        }
        let (executor_name, executor_browser) = self.resolve_offer_executor(browser).await?;
        let (tx, rx) = oneshot::channel();
        if self
            .tx
            .send(Event::StartInstallOffer {
                executor_name: executor_name.clone(),
                source,
                filename: filename.clone(),
                size,
                reply: tx,
            })
            .is_err()
        {
            return Err(ErrorObj::new("SYSTEM", "宿主已停止"));
        }
        let inner = match rx.await {
            Ok(Some(inner)) => inner,
            Ok(None) => return Err(ErrorObj::new("EXECUTOR_OFFLINE", "执行器离线，安装请求未送达")),
            Err(_) => return Err(ErrorObj::new("SYSTEM", "宿主已停止")),
        };
        let info = match inner.await {
            Ok(result) => result?,
            Err(_) => return Err(ErrorObj::new("SYSTEM", "宿主已停止")),
        };
        Ok(json!({
            "status": "pending_approval",
            "id": info.get("id").cloned().unwrap_or(Value::Null),
            "name": info.get("name").cloned().unwrap_or(Value::Null),
            "namespace": info.get("namespace").cloned().unwrap_or(Value::Null),
            "filename": filename,
            "size": size,
            "browser": executor_browser,
            "executor": executor_name,
        }))
    }

    pub async fn cancel_invocations(&self, ids: Vec<String>) -> Result<Vec<Value>, ErrorObj> {
        let unique = unique_preserve(&ids);
        let steps = self
            .request(|reply| Event::CancelPlan { ids: unique.clone(), reply })
            .await?;
        let outcomes = resolve_cancel_steps(steps).await;
        Ok(map_cancel_results(&ids, &unique, &outcomes))
    }

    pub async fn cancel_queued(&self, browser: Option<String>) -> Result<Value, ErrorObj> {
        let ids = self.request(|reply| Event::CancelQueued { browser, reply }).await?;
        Ok(json!({"cancelled": ids.len(), "ids": ids}))
    }

    pub async fn create_pair_token(&self) -> Result<String, ErrorObj> {
        self.request(|reply| Event::CreatePairToken { reply }).await
    }

    pub async fn request_stop(&self) -> Result<Value, ErrorObj> {
        self.request(|reply| Event::RequestStop { reply }).await
    }

    pub async fn is_stopping(&self) -> Result<bool, ErrorObj> {
        self.request(|reply| Event::IsStopping { reply }).await
    }

    pub async fn pair_status(&self, token: String) -> Result<Option<String>, ErrorObj> {
        self.request(|reply| Event::PairStatus { token, reply }).await
    }

    pub async fn unpair(&self, name: String) -> Result<bool, ErrorObj> {
        self.request(|reply| Event::Unpair { name, reply }).await
    }

    pub async fn set_concurrency(&self, name: String, value: Value) -> Result<bool, ErrorObj> {
        self.request(|reply| Event::SetConcurrency { name, value, reply }).await
    }
}

fn apply_line_range(mut value: Value, from: usize, to: usize) -> ApiResult {
    let text = value
        .get("source")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let raw_lines: Vec<&str> = if text.is_empty() { Vec::new() } else { text.split('\n').collect() };
    let total = if text.is_empty() {
        0
    } else if text.ends_with('\n') {
        raw_lines.len() - 1
    } else {
        raw_lines.len()
    };
    if from > total {
        return Err(ErrorObj::new(
            "INVALID_PARAMS",
            format!("行范围超出源码范围：共 {total} 行，请求起始行 {from}"),
        ));
    }
    let end = to.min(total);
    let slice = raw_lines[from - 1..end].join("\n");
    if let Value::Object(map) = &mut value {
        map.insert("source".into(), Value::String(slice));
        map.insert(
            "lineRange".into(),
            json!({"from": from, "to": end, "totalLines": total}),
        );
    }
    Ok(value)
}

fn describe_one(
    q: &str,
    caps: &[&Value],
    all_caps: &[Value],
    any_offline: bool,
    incompatible: Option<ErrorObj>,
) -> Value {
    let hits: Vec<&&Value> = caps.iter().filter(|c| capability_matches_query(c, q)).collect();
    if hits.is_empty() {
        let off: Vec<Value> = all_caps
            .iter()
            .filter(|c| {
                c.get("enabled") == Some(&Value::Bool(false)) && capability_matches_query(c, q)
            })
            .cloned()
            .collect();
        let err = if !off.is_empty() {
            disabled_error(&off)
        } else if let Some(inc) = incompatible {
            inc
        } else {
            not_found_error(q, any_offline)
        };
        let mut map = Map::new();
        map.insert("id".into(), Value::String(q.to_string()));
        map.insert("ok".into(), Value::Bool(false));
        map.insert("error".into(), err.to_value());
        return Value::Object(map);
    }
    let ids = unique_preserve(&hits.iter().map(|c| cap_id_from_value(c)).collect::<Vec<_>>());
    if ids.len() > 1 {
        let mut map = Map::new();
        map.insert("id".into(), Value::String(q.to_string()));
        map.insert("ok".into(), Value::Bool(false));
        map.insert("error".into(), ambiguous_error(q, &ids).to_value());
        return Value::Object(map);
    }
    let full = full_view(hits[0]);
    let mut map = Map::new();
    map.insert("ok".into(), Value::Bool(true));
    if let Value::Object(fields) = full {
        for (k, v) in fields {
            map.insert(k, v);
        }
    }
    Value::Object(map)
}

#[derive(Clone)]
pub struct Daemon {
    client: DaemonClient,
}

impl Daemon {
    pub async fn start(options: DaemonOptions) -> Result<Daemon, String> {
        let DaemonOptions { port, state_dir, stop_grace_ms, cancel_confirm_ms, on_stop } = options;
        if let Some(dir) = &state_dir {
            fs::create_dir_all(dir).map_err(|e| format!("创建状态目录失败：{e}"))?;
        }
        let ipc_token = match &state_dir {
            Some(dir) => Some(ensure_ipc_token(dir)?),
            None => None,
        };
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
            .await
            .map_err(|e| e.to_string())?;
        let actual_port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let (tx, rx) = mpsc::unbounded_channel::<Event>();
        let (server_stop, server_stop_rx) = oneshot::channel::<()>();
        let (server_done_tx, server_done_rx) = oneshot::channel::<()>();
        let config = StateConfig { state_dir, stop_grace_ms, cancel_confirm_ms, on_stop };
        let machine = StateMachine::new(config, tx.clone(), server_stop, server_done_rx)?;
        let host_session_id = machine.host_session_id().to_string();
        tokio::spawn(machine.run(rx));
        let client = DaemonClient { tx: tx.clone(), port: actual_port, host_session_id };
        let app = AppState { client: client.clone(), ipc_token };
        let router = Router::new()
            .route("/executor", get(ws_handler))
            .route("/pair", get(pair_handler))
            .route("/pair-status", get(pair_status_handler))
            .route("/ipc/*rest", any(ipc_handler))
            .fallback(fallback_handler)
            .with_state(app);
        tokio::spawn(async move {
            let server = axum::serve(listener, router).with_graceful_shutdown(async move {
                let _ = server_stop_rx.await;
            });
            let _ = server.await;
            let _ = server_done_tx.send(());
        });
        Ok(Daemon { client })
    }

    pub fn client(&self) -> DaemonClient {
        self.client.clone()
    }

    pub fn port(&self) -> u16 {
        self.client.port()
    }

    pub fn host_session_id(&self) -> &str {
        self.client.host_session_id()
    }

    pub async fn close(&self) {
        let (tx, rx) = oneshot::channel();
        if self.client.tx.send(Event::Close { reply: tx }).is_ok() {
            if let Ok(Some(done)) = rx.await {
                let _ = tokio::time::timeout(Duration::from_secs(5), done).await;
            }
        }
    }

    // ---- 测试友好的直达方法（与 JS daemonApi 对齐）----

    pub async fn status(&self) -> Vec<Value> {
        self.client.status_values().await.unwrap_or_default()
    }

    pub async fn run_capability(&self, query: &str, params: Value, browser: Option<&str>) -> ApiResult {
        self.client.run_capability(query, params, browser).await
    }

    pub async fn source_capability(
        &self,
        query: &str,
        browser: Option<&str>,
        lines: Option<(usize, usize)>,
    ) -> ApiResult {
        self.client.source_capability(query, browser, lines).await
    }

    pub async fn offer_install(
        &self,
        source: String,
        filename: String,
        size: usize,
        browser: Option<&str>,
    ) -> ApiResult {
        self.client.offer_install(source, filename, size, browser).await
    }

    pub async fn find_scripts(&self, mode: String, value: String, browser: Option<&str>) -> ApiResult {
        self.client.find_scripts(mode, value, browser).await
    }

    // 带调试诊断的调用（`run --debug`）：返回结果/错误与 debug 摘要
    pub async fn run_capability_outcome(
        &self,
        query: &str,
        params: Value,
        browser: Option<&str>,
        debug: bool,
    ) -> Result<InvocationOutcome, ErrorObj> {
        self.client
            .run_capability_outcome(
                Value::String(query.to_string()),
                params,
                browser.map(|s| s.to_string()),
                debug,
            )
            .await
    }

    pub async fn debug_show(
        &self,
        debug_id: String,
        section: Option<String>,
        ids: Vec<String>,
        browser: Option<&str>,
    ) -> ApiResult {
        self.client.debug_show(debug_id, section, ids, browser).await
    }

    pub async fn debug_clear(&self, debug_id: Option<String>, browser: Option<&str>) -> ApiResult {
        self.client.debug_clear(debug_id, browser).await
    }

    pub async fn capture(
        &self,
        action: String,
        section: Option<String>,
        ids: Vec<String>,
        wait_ms: Option<u64>,
        browser: Option<&str>,
    ) -> ApiResult {
        self.client
            .capture(action, section, ids, wait_ms, browser)
            .await
    }

    pub async fn capture_query(&self, q: CaptureQuery) -> ApiResult {
        self.client.capture_query(q).await
    }

    pub async fn list_capabilities(&self, include_disabled: bool) -> Vec<Value> {
        self.client.list_capabilities_raw(include_disabled).await
    }

    pub async fn capability_list(&self, full: bool, keywords: Vec<String>) -> ApiResult {
        self.client.capability_list(full, keywords).await
    }

    pub async fn describe_capabilities(&self, queries: Vec<String>) -> Result<Vec<Value>, ErrorObj> {
        self.client.describe_capabilities(queries).await
    }

    pub async fn tasks(&self, browser: Option<&str>) -> Vec<Value> {
        self.client.tasks(browser.map(|s| s.to_string())).await.unwrap_or_default()
    }

    pub async fn cancel_invocations(&self, ids: Vec<String>) -> Vec<Value> {
        self.client.cancel_invocations(ids).await.unwrap_or_default()
    }

    pub async fn cancel_queued(&self, browser: Option<&str>) -> Value {
        self.client
            .cancel_queued(browser.map(|s| s.to_string()))
            .await
            .unwrap_or_else(|_| json!({"cancelled": 0, "ids": []}))
    }

    pub async fn create_pair_token(&self) -> String {
        self.client.create_pair_token().await.unwrap_or_default()
    }

    pub async fn request_stop(&self) -> Value {
        self.client.request_stop().await.unwrap_or(Value::Null)
    }

    pub async fn is_stopping(&self) -> bool {
        self.client.is_stopping().await.unwrap_or(false)
    }

    pub fn pair_url(&self, token: &str) -> String {
        self.client.pair_url(token)
    }

    pub async fn unpair(&self, name: &str) -> bool {
        self.client.unpair(name.to_string()).await.unwrap_or(false)
    }

    pub async fn set_concurrency(&self, name: &str, value: Value) -> bool {
        self.client.set_concurrency(name.to_string(), value).await.unwrap_or(false)
    }

    pub async fn pair_status(&self, token: &str) -> Option<String> {
        self.client.pair_status(token.to_string()).await.unwrap_or(None)
    }
}

// ---- HTTP / WebSocket 接入 ----

#[derive(Clone)]
struct AppState {
    client: DaemonClient,
    ipc_token: Option<String>,
}

async fn fallback_handler() -> Response {
    StatusCode::NOT_FOUND.into_response()
}

async fn ws_handler(State(app): State<AppState>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    let origin = headers.get("origin").and_then(|v| v.to_str().ok()).unwrap_or("");
    if !(is_extension_origin(origin) || is_pair_origin(origin)) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let is_pair_page = is_pair_origin(origin);
    let tx = app.client.tx.clone();
    ws.on_upgrade(move |socket| handle_socket(socket, tx, is_pair_page))
}

async fn handle_socket(socket: WebSocket, tx: mpsc::UnboundedSender<Event>, is_pair_page: bool) {
    let (mut sink, mut stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutMsg>();
    let conn = next_conn_id();
    if tx.send(Event::WsConnected { conn, out: out_tx.clone(), is_pair_page }).is_err() {
        return;
    }
    // 对端 Close 帧的 code/reason（P5 诊断）：只记录，不参与状态判定
    let mut close_frame: Option<(u16, String)> = None;
    loop {
        tokio::select! {
            out = out_rx.recv() => {
                match out {
                    Some(OutMsg::Text(text)) => {
                        if sink.send(Message::Text(text)).await.is_err() { break; }
                    }
                    Some(OutMsg::Close) => { let _ = sink.close().await; break; }
                    Some(OutMsg::Terminate) | None => { break; }
                }
            }
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(msg) = serde_json::from_str::<Value>(&text) {
                            let _ = tx.send(Event::WsMessage { conn, msg });
                        }
                    }
                    Some(Ok(Message::Binary(bytes))) => {
                        if let Ok(text) = std::str::from_utf8(&bytes) {
                            if let Ok(msg) = serde_json::from_str::<Value>(text) {
                                let _ = tx.send(Event::WsMessage { conn, msg });
                            }
                        }
                    }
                    Some(Ok(Message::Close(frame))) => {
                        if let Some(frame) = frame {
                            close_frame = Some((u16::from(frame.code), frame.reason.to_string()));
                        }
                        break;
                    }
                    None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
        }
    }
    let _ = sink.close().await;
    let (close_code, close_reason) = match close_frame {
        Some((code, reason)) => (Some(code), Some(reason)),
        None => (None, None),
    };
    let _ = tx.send(Event::WsClosed { conn, close_code, close_reason });
}

async fn pair_handler() -> Response {
    let mut headers = HeaderMap::new();
    headers.insert("content-type", HeaderValue::from_static("text/html; charset=utf-8"));
    headers.insert(
        "content-security-policy",
        HeaderValue::from_static(
            "frame-ancestors 'none'; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
        ),
    );
    headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
    (StatusCode::OK, headers, PAIR_PAGE_HTML).into_response()
}

fn json_response(status: StatusCode, value: &Value) -> Response {
    let mut res = (status, value.to_string()).into_response();
    res.headers_mut()
        .insert("content-type", HeaderValue::from_static("application/json"));
    res
}

async fn pair_status_handler(State(app): State<AppState>, headers: HeaderMap) -> Response {
    let token = headers
        .get("x-agentscript-pair-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let name = app.client.pair_status(token).await.ok().flatten();
    let body = match name {
        Some(name) => json!({"paired": true, "name": name}),
        None => json!({"paired": false}),
    };
    json_response(StatusCode::OK, &body)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok();
            if let Some(v) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        if b == b'+' {
            out.push(b' ');
        } else {
            out.push(b);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query(query: &str) -> Vec<(String, String)> {
    if query.is_empty() {
        return Vec::new();
    }
    query
        .split('&')
        .filter(|part| !part.is_empty())
        .map(|part| match part.split_once('=') {
            Some((k, v)) => (percent_decode(k), percent_decode(v)),
            None => (percent_decode(part), String::new()),
        })
        .collect()
}

fn query_get_all(params: &[(String, String)], key: &str) -> Vec<String> {
    params.iter().filter(|(k, _)| k == key).map(|(_, v)| v.clone()).collect()
}

fn query_get_first(params: &[(String, String)], key: &str) -> Option<String> {
    params.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone())
}

fn opt_truthy_string(v: Option<&Value>) -> Option<String> {
    match v {
        None | Some(Value::Null) => None,
        Some(Value::Bool(false)) => None,
        Some(Value::Number(n)) if n.as_f64() == Some(0.0) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(other) => Some(js_string(other)),
    }
}

async fn read_json_body(body: Body) -> Result<Value, String> {
    let mut stream = body.into_data_stream();
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(bytes) => {
                if buf.len() + bytes.len() > MAX_BODY_BYTES {
                    return Err("请求体过大".to_string());
                }
                buf.extend_from_slice(&bytes);
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    let text = String::from_utf8_lossy(&buf);
    if text.is_empty() {
        return Ok(Value::Object(Map::new()));
    }
    serde_json::from_str::<Value>(&text).map_err(|e| e.to_string())
}

fn reply_ok(value: Value) -> Response {
    let mut map = Map::new();
    map.insert("ok".into(), Value::Bool(true));
    map.insert("result".into(), value);
    json_response(StatusCode::OK, &Value::Object(map))
}

fn reply_error(err: &ErrorObj) -> Response {
    json_response(StatusCode::OK, &error_value(err))
}

fn reply_body_error(message: &str) -> Response {
    json_response(StatusCode::OK, &error_value(&ErrorObj::new("SYSTEM", message)))
}

async fn ipc_handler(
    State(app): State<AppState>,
    method: Method,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(ipc_token) = app.ipc_token.clone() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let provided = headers
        .get("x-agentscript-ipc")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if provided != ipc_token {
        return json_response(
            StatusCode::FORBIDDEN,
            &error_value(&ErrorObj::new("SYSTEM", "IPC 令牌无效")),
        );
    }
    let path = uri.path().to_string();
    let params = parse_query(uri.query().unwrap_or(""));
    let method_str = method.as_str();
    let client = &app.client;

    if method_str == "POST" && path == "/ipc/stop" {
        return match client.request_stop().await {
            Ok(v) => reply_ok(v),
            Err(e) => reply_error(&e),
        };
    }
    if method_str == "GET" && path == "/ipc/list" {
        let full = query_get_first(&params, "full").as_deref() == Some("true");
        let keywords = query_get_all(&params, "q");
        return match client.capability_list(full, keywords).await {
            Ok(v) => reply_ok(v),
            Err(e) => reply_error(&e),
        };
    }
    if method_str == "POST" && path == "/ipc/describe" {
        let parsed = read_json_body(body).await;
        return match parsed {
            Err(msg) => reply_body_error(&msg),
            Ok(body) => {
                let ids: Vec<String> = match body.get("ids") {
                    Some(Value::Array(items)) => items
                        .iter()
                        .map(|v| if v.is_null() { String::new() } else { js_string(v) })
                        .collect(),
                    _ => Vec::new(),
                };
                match client.describe_capabilities(ids).await {
                    Ok(v) => reply_ok(Value::Array(v)),
                    Err(e) => reply_error(&e),
                }
            }
        };
    }
    if method_str == "GET" && path == "/ipc/status" {
        return match client.status_values().await {
            Ok(v) => {
                let mut map = Map::new();
                map.insert("ok".into(), Value::Bool(true));
                map.insert("result".into(), Value::Array(v));
                map.insert("hostVersion".into(), Value::String(HOST_VERSION.to_string()));
                map.insert(
                    "features".into(),
                    Value::Array(
                        HOST_FEATURES
                            .iter()
                            .map(|f| Value::String((*f).to_string()))
                            .collect(),
                    ),
                );
                json_response(StatusCode::OK, &Value::Object(map))
            }
            Err(e) => reply_error(&e),
        };
    }
    // 只读源码查询：观察性质，不写 daemon 日志/调用记录，停止过程中也可读
    if method_str == "POST" && path == "/ipc/source" {
        let parsed = read_json_body(body).await;
        return match parsed {
            Err(msg) => reply_body_error(&msg),
            Ok(body) => {
                let id = match body.get("id") {
                    None | Some(Value::Null) => String::new(),
                    Some(v) => js_string(v),
                };
                let browser = opt_truthy_string(body.get("browser"));
                let lines = match body.get("lines") {
                    None | Some(Value::Null) => Ok(None),
                    Some(v) => {
                        let from = v.get("from").and_then(|n| n.as_u64());
                        let to = v.get("to").and_then(|n| n.as_u64());
                        match (from, to) {
                            (Some(f), Some(t)) if f >= 1 && t >= f => {
                                Ok(Some((f as usize, t as usize)))
                            }
                            _ => Err(ErrorObj::new(
                                "INVALID_PARAMS",
                                "--lines 格式应为 <A>-<B>（1-based，A ≤ B）",
                            )),
                        }
                    }
                };
                match lines {
                    Err(e) => reply_error(&e),
                    Ok(lines) => match client.source_capability(&id, browser.as_deref(), lines).await
                    {
                        Ok(v) => reply_ok(v),
                        Err(e) => reply_error(&e),
                    },
                }
            }
        };
    }
    // 只读检索（`agentscript find`）：把查询转给在线执行器，结果按执行器合并；不改脚本库、不写日志/调用记录
    if method_str == "POST" && path == "/ipc/find" {
        let parsed = read_json_body(body).await;
        return match parsed {
            Err(msg) => reply_body_error(&msg),
            Ok(body) => {
                let mode = body.get("mode").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let value = body.get("value").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let browser = opt_truthy_string(body.get("browser"));
                match client.find_scripts(mode, value, browser.as_deref()).await {
                    Ok(v) => reply_ok(v),
                    Err(e) => reply_error(&e),
                }
            }
        };
    }
    // 调试快照（`agentscript debug show/clear`）：只读扩展内存/会话存储，不写日志/调用记录
    if method_str == "POST" && path == "/ipc/debug" {
        let parsed = read_json_body(body).await;
        return match parsed {
            Err(msg) => reply_body_error(&msg),
            Ok(body) => {
                let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                let debug_id = opt_truthy_string(body.get("debugId"));
                let section = opt_truthy_string(body.get("section"));
                let ids: Vec<String> = match body.get("ids") {
                    Some(Value::Array(items)) => items.iter().map(js_string).collect(),
                    _ => Vec::new(),
                };
                let browser = opt_truthy_string(body.get("browser"));
                match action.as_str() {
                    "show" => {
                        let Some(id) = debug_id else {
                            return reply_error(&ErrorObj::new("INVALID_PARAMS", "缺少 debugId"));
                        };
                        match client.debug_show(id, section, ids, browser.as_deref()).await {
                            Ok(v) => reply_ok(v),
                            Err(e) => reply_error(&e),
                        }
                    }
                    "clear" => match client.debug_clear(debug_id, browser.as_deref()).await {
                        Ok(v) => reply_ok(v),
                        Err(e) => reply_error(&e),
                    },
                    _ => reply_error(&ErrorObj::new("INVALID_PARAMS", "action 必须是 show 或 clear")),
                }
            }
        };
    }
    // 开发会话观测（`agentscript capture`）：只读中转脱敏快照/等待/清除，不写日志/调用记录
    if method_str == "POST" && path == "/ipc/capture" {
        let parsed = read_json_body(body).await;
        return match parsed {
            Err(msg) => reply_body_error(&msg),
            Ok(body) => {
                let action = body
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let section = opt_truthy_string(body.get("section"));
                let ids: Vec<String> = match body.get("ids") {
                    Some(Value::Array(items)) => items
                        .iter()
                        .map(js_string)
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect(),
                    None | Some(Value::Null) => Vec::new(),
                    Some(_) => {
                        return reply_error(&ErrorObj::new("INVALID_PARAMS", "ids 必须是字符串数组"));
                    }
                };
                let wait_ms = match body.get("waitMs") {
                    None | Some(Value::Null) => None,
                    Some(v) => match v.as_u64() {
                        Some(n) => Some(n),
                        None => {
                            return reply_error(&ErrorObj::new(
                                "INVALID_PARAMS",
                                "waitMs 必须是正整数（毫秒）",
                            ));
                        }
                    },
                };
                let snapshot_id = opt_truthy_string(body.get("snapshotId"));
                let after = opt_truthy_string(body.get("after"));
                let request_type = opt_truthy_string(body.get("type"));
                let filter = opt_truthy_string(body.get("filter"));
                let same_origin = match body.get("sameOrigin") {
                    None | Some(Value::Null) => false,
                    Some(Value::Bool(b)) => *b,
                    Some(_) => {
                        return reply_error(&ErrorObj::new(
                            "INVALID_PARAMS",
                            "sameOrigin 必须是布尔值",
                        ));
                    }
                };
                let full = match body.get("full") {
                    None | Some(Value::Null) => false,
                    Some(Value::Bool(b)) => *b,
                    Some(_) => {
                        return reply_error(&ErrorObj::new(
                            "INVALID_PARAMS",
                            "full 必须是布尔值",
                        ));
                    }
                };
                let limit = match body.get("limit") {
                    None | Some(Value::Null) => None,
                    Some(v) => match v.as_u64() {
                        Some(n) if n >= 1 => Some(n),
                        _ => {
                            return reply_error(&ErrorObj::new(
                                "INVALID_PARAMS",
                                "limit 必须是正整数",
                            ));
                        }
                    },
                };
                let browser = opt_truthy_string(body.get("browser"));
                let query = CaptureQuery {
                    action,
                    section,
                    ids,
                    snapshot_id,
                    after,
                    request_type,
                    same_origin,
                    filter,
                    limit,
                    full,
                    wait_ms,
                    browser,
                };
                match client.capture_query(query).await {
                    Ok(v) => reply_ok(v),
                    Err(e) => reply_error(&e),
                }
            }
        };
    }
    // 安装预填：把本地脚本转交给执行器，由扩展在选项页打开批准卡片（点击批准前不入库）
    if method_str == "POST" && path == "/ipc/install" {
        let parsed = read_json_body(body).await;
        return match parsed {
            Err(msg) => reply_body_error(&msg),
            Ok(body) => {
                let source = body.get("source").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if source.is_empty() {
                    return reply_error(&ErrorObj::new("INVALID_PARAMS", "缺少脚本源码（source）"));
                }
                let filename = body
                    .get("filename")
                    .and_then(|v| v.as_str())
                    .unwrap_or("script.agent.js")
                    .to_string();
                let size = body
                    .get("size")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize)
                    .unwrap_or_else(|| source.len());
                let browser = opt_truthy_string(body.get("browser"));
                match client.offer_install(source, filename, size, browser.as_deref()).await {
                    Ok(v) => reply_ok(v),
                    Err(e) => reply_error(&e),
                }
            }
        };
    }
    // 任务视图与取消是观察/收尾性质：宿主停止过程中仍可用，故放在 isStopping 拦截之前
    if method_str == "GET" && path == "/ipc/tasks" {
        let browser = query_get_first(&params, "browser").filter(|s| !s.is_empty());
        return match client.tasks(browser).await {
            Ok(v) => reply_ok(Value::Array(v)),
            Err(e) => reply_error(&e),
        };
    }
    if method_str == "POST" && path == "/ipc/cancel" {
        let parsed = read_json_body(body).await;
        return match parsed {
            Err(msg) => reply_body_error(&msg),
            Ok(body) => {
                if body.get("queued") == Some(&Value::Bool(true)) {
                    let browser = opt_truthy_string(body.get("browser"));
                    match client.cancel_queued(browser).await {
                        Ok(v) => reply_ok(v),
                        Err(e) => reply_error(&e),
                    }
                } else {
                    let ids: Vec<String> = match body.get("ids") {
                        Some(Value::Array(items)) => items.iter().map(js_string).collect(),
                        _ => Vec::new(),
                    };
                    match client.cancel_invocations(ids).await {
                        Ok(v) => reply_ok(Value::Array(v)),
                        Err(e) => reply_error(&e),
                    }
                }
            }
        };
    }
    // 停止过程中不再接新活：这些调用根本没派发，给一个能安全重试的码（ADR-0008）
    if client.is_stopping().await.unwrap_or(false) {
        return json_response(
            StatusCode::OK,
            &error_value(&ErrorObj::new(
                "HOST_STOPPING",
                "宿主正在停止，调用未执行，可安全重试（下一条实际命令会自动重新拉起）",
            )),
        );
    }
    if method_str == "POST" && path == "/ipc/pair" {
        return match client.create_pair_token().await {
            Ok(token) => reply_ok(json!({
                "url": client.pair_url(&token),
                "expiresInMinutes": 5
            })),
            Err(e) => reply_error(&e),
        };
    }
    if method_str == "POST" && path == "/ipc/unpair" {
        let parsed = read_json_body(body).await;
        return match parsed {
            Err(msg) => reply_body_error(&msg),
            Ok(body) => {
                let name_val = body.get("name");
                let name_opt = name_val.and_then(|v| v.as_str());
                let removed = match name_opt {
                    Some(name) => client.unpair(name.to_string()).await.unwrap_or(false),
                    None => false,
                };
                let snapshot = client.snapshot().await.unwrap_or(Snapshot { executors: Vec::new(), credentials: Vec::new() });
                let names: Vec<String> = snapshot.executors.iter().map(|e| e.name.clone()).collect();
                let hint = if names.is_empty() {
                    "尚未配对任何浏览器".to_string()
                } else {
                    format!("可用：{}", names.join(", "))
                };
                if removed {
                    let mut map = Map::new();
                    map.insert("ok".into(), Value::Bool(true));
                    let mut result = Map::new();
                    if let Some(v) = name_val {
                        result.insert("unpaired".into(), v.clone());
                    }
                    map.insert("result".into(), Value::Object(result));
                    json_response(StatusCode::OK, &Value::Object(map))
                } else {
                    let shown = match name_val {
                        Some(v) => js_string(v),
                        None => "undefined".to_string(),
                    };
                    reply_error(&ErrorObj::new(
                        "EXECUTOR_NOT_FOUND",
                        format!("没有名为 {shown} 的配对，{hint}"),
                    ))
                }
            }
        };
    }
    if method_str == "POST" && path == "/ipc/run" {
        let parsed = read_json_body(body).await;
        return match parsed {
            Err(msg) => reply_body_error(&msg),
            Ok(body) => {
                let name = body.get("name").cloned().unwrap_or(Value::Null);
                let params = match body.get("params") {
                    None | Some(Value::Null) => json!({}),
                    Some(v) => v.clone(),
                };
                let browser = opt_truthy_string(body.get("browser"));
                let debug = body.get("debug") == Some(&Value::Bool(true));
                match client.run_capability_outcome(name, params, browser, debug).await {
                    Ok(outcome) => {
                        let mut map = Map::new();
                        match outcome.result {
                            Ok(v) => {
                                map.insert("ok".into(), Value::Bool(true));
                                map.insert("result".into(), v);
                            }
                            Err(e) => {
                                map.insert("ok".into(), Value::Bool(false));
                                map.insert("error".into(), e.to_value());
                            }
                        }
                        // `--debug`：原有结果/错误之外并排附 debug 摘要（debugId/expiresAt/清单）
                        if let Some(debug_summary) = outcome.debug {
                            map.insert("debug".into(), debug_summary);
                        }
                        json_response(StatusCode::OK, &Value::Object(map))
                    }
                    Err(e) => reply_error(&e),
                }
            }
        };
    }
    if method_str == "POST" && path == "/ipc/concurrency" {
        let parsed = read_json_body(body).await;
        return match parsed {
            Err(msg) => reply_body_error(&msg),
            Ok(body) => {
                let value = body.get("concurrency").cloned().unwrap_or(Value::Null);
                let ok = match body.get("name").and_then(|v| v.as_str()) {
                    Some(name) => client.set_concurrency(name.to_string(), value).await.unwrap_or(false),
                    None => false,
                };
                if ok {
                    reply_ok(Value::Bool(true))
                } else {
                    reply_error(&ErrorObj::new("SYSTEM", "执行器不存在"))
                }
            }
        };
    }
    StatusCode::NOT_FOUND.into_response()
}

#[allow(dead_code)]
pub fn default_port() -> u16 {
    DEFAULT_PORT
}
