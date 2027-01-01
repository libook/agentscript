// 从 @agentscript/core 移植的宿主子集：脚本解析、match 校验、schema 形状检查、能力标识与匹配。
// 规则与文案必须与 packages/core/src/index.js 保持一致（对拍测试 + 同步护栏）。
use crate::util::{encode_uri_component, f64_to_value, js_string};
use regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptParseError {
    pub code: &'static str,
    pub message: String,
    pub line: Option<usize>,
}

impl ScriptParseError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), line: None }
    }

    pub fn with_line(code: &'static str, message: impl Into<String>, line: Option<usize>) -> Self {
        Self { code, message: message.into(), line }
    }

    pub fn full_message(&self) -> String {
        match self.line {
            Some(line) => format!("{}（第 {} 行）", self.message, line),
            None => self.message.clone(),
        }
    }
}

impl std::fmt::Display for ScriptParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.full_message())
    }
}

impl std::error::Error for ScriptParseError {}

pub const DEFAULT_METHODS: [&str; 2] = ["GET", "HEAD"];
const SUPPORTED_METHODS: [&str; 7] = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"];

const META_BLOCK_PATTERN: &str = r"(?is)//\s*==agentscript==(.*?)//\s*==/agentscript==";
const SCHEMA_BLOCK_PATTERN: &str = r"(?s)/\*\s*@schema\b(.*?)\*/";
const META_LINE_PATTERN: &str = r"^\s*//\s*@([A-Za-z0-9_]+)\s*([^\n\r]*)$";
const PLACEHOLDER_PATTERN: &str = r"\{\{([A-Za-z0-9_]+)\}\}";
const MATCH_PATTERN: &str = r"(?i)^(https?|\*)://([^/]+)(/[^\n\r]*)$";
const SCHEME_PREFIX_PATTERN: &str = r"(?i)^([a-z][a-z0-9+.-]*):";
const HOST_PATTERN: &str = r"(?i)^(\*\.)?[^*]+$";

fn cached<'a>(cell: &'a OnceLock<Regex>, pattern: &str) -> &'a Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("内置正则必须可编译"))
}

fn meta_block_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    cached(&RE, META_BLOCK_PATTERN)
}

fn schema_block_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    cached(&RE, SCHEMA_BLOCK_PATTERN)
}

fn meta_line_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    cached(&RE, META_LINE_PATTERN)
}

fn placeholder_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    cached(&RE, PLACEHOLDER_PATTERN)
}

fn match_pattern_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    cached(&RE, MATCH_PATTERN)
}

fn scheme_prefix_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    cached(&RE, SCHEME_PREFIX_PATTERN)
}

fn host_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    cached(&RE, HOST_PATTERN)
}

#[derive(Debug, Clone)]
pub struct ScriptContract {
    pub params: Value,
    pub returns: Value,
}

#[derive(Debug, Clone)]
pub struct ParsedScript {
    pub id: String,
    pub name: String,
    pub namespace: Option<String>,
    pub description: String,
    pub version: String,
    pub update_url: Option<String>,
    pub matches: Vec<String>,
    pub excludes: Vec<String>,
    pub entry: String,
    pub methods: Vec<String>,
    pub timeout_seconds: f64,
    pub visible: bool,
    pub contract: ScriptContract,
    pub body: String,
}

impl ParsedScript {
    /// 能力对象（脚本解析结果），不含脚本体；键序与 JS 返回对象一致。
    pub fn to_capability_json(&self) -> Value {
        let mut map = Map::new();
        map.insert("id".into(), Value::String(self.id.clone()));
        map.insert("name".into(), Value::String(self.name.clone()));
        map.insert(
            "namespace".into(),
            self.namespace.clone().map(Value::String).unwrap_or(Value::Null),
        );
        map.insert("description".into(), Value::String(self.description.clone()));
        map.insert("version".into(), Value::String(self.version.clone()));
        map.insert(
            "updateUrl".into(),
            self.update_url.clone().map(Value::String).unwrap_or(Value::Null),
        );
        map.insert(
            "matches".into(),
            Value::Array(self.matches.iter().cloned().map(Value::String).collect()),
        );
        map.insert(
            "excludes".into(),
            Value::Array(self.excludes.iter().cloned().map(Value::String).collect()),
        );
        map.insert("entry".into(), Value::String(self.entry.clone()));
        map.insert(
            "methods".into(),
            Value::Array(self.methods.iter().cloned().map(Value::String).collect()),
        );
        map.insert("timeoutSeconds".into(), f64_to_value(self.timeout_seconds));
        map.insert("visible".into(), Value::Bool(self.visible));
        let mut contract = Map::new();
        contract.insert("params".into(), self.contract.params.clone());
        contract.insert("returns".into(), self.contract.returns.clone());
        map.insert("contract".into(), Value::Object(contract));
        Value::Object(map)
    }
}

struct MetaInfo {
    meta: Map<String, Value>,
    match_lines: Vec<usize>,
    exclude_lines: Vec<usize>,
    excludes: Vec<String>,
    line_of: std::collections::HashMap<String, usize>,
}

fn parse_metadata(block_text: &str, block_start_line: usize) -> Result<MetaInfo, ScriptParseError> {
    let mut meta = Map::new();
    let mut matches: Vec<String> = Vec::new();
    let mut match_lines = Vec::new();
    let mut excludes = Vec::new();
    let mut exclude_lines = Vec::new();
    let mut line_of = std::collections::HashMap::new();
    let re = meta_line_re();
    for (i, raw_line) in block_text.split('\n').enumerate() {
        // Windows 上编辑的脚本常是 CRLF：去掉行尾 \r，行内容才与 LF 文件一致。
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let Some(caps) = re.captures(line) else { continue };
        let key = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let raw_value = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        let value = raw_value.trim().to_string();
        let line_no = block_start_line + i;
        if key == "match" {
            matches.push(value);
            match_lines.push(line_no);
        } else if key == "exclude" {
            excludes.push(value);
            exclude_lines.push(line_no);
        } else if meta.contains_key(key) {
            return Err(ScriptParseError::with_line(
                "PARSE_DUPLICATE_TAG",
                format!("元数据标签 @{key} 重复"),
                Some(line_no),
            ));
        } else {
            meta.insert(key.to_string(), Value::String(value));
            line_of.insert(key.to_string(), line_no);
        }
    }
    if !matches.is_empty() {
        meta.insert(
            "matches".to_string(),
            Value::Array(matches.into_iter().map(Value::String).collect()),
        );
    }
    Ok(MetaInfo { meta, match_lines, exclude_lines, excludes, line_of })
}

fn meta_str<'a>(meta: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    meta.get(key).and_then(|v| v.as_str())
}

pub fn parse_script(source: &str) -> Result<ParsedScript, ScriptParseError> {
    let Some(meta_match) = meta_block_re().captures(source) else {
        return Err(ScriptParseError::new(
            "PARSE_MISSING_META_BLOCK",
            "缺少 ==AgentScript== 元数据块（从 Userscript 迁移时，把 ==UserScript== 定界符改成 ==AgentScript== 即可）",
        ));
    };
    let whole = meta_match.get(0).unwrap();
    let meta_end = whole.end();
    let block_start_line = source[..whole.start()].split('\n').count();
    let block_text = meta_match.get(1).map(|m| m.as_str()).unwrap_or("");
    let MetaInfo { meta, match_lines, exclude_lines, excludes, line_of } =
        parse_metadata(block_text, block_start_line)?;

    let Some(name) = meta_str(&meta, "name").filter(|s| !s.is_empty()).map(|s| s.to_string()) else {
        return Err(ScriptParseError::new("PARSE_MISSING_NAME", "缺少 @name"));
    };
    let matches: Vec<String> = match meta.get("matches") {
        Some(Value::Array(items)) => items.iter().map(js_string).collect(),
        _ => Vec::new(),
    };
    if matches.is_empty() {
        return Err(ScriptParseError::new("PARSE_MISSING_MATCH", "缺少 @match"));
    }
    let entry = match meta_str(&meta, "entry").filter(|s| !s.is_empty()) {
        Some(entry) => entry.to_string(),
        None => return Err(ScriptParseError::new("PARSE_MISSING_ENTRY", "缺少 @entry")),
    };
    for (i, pattern) in matches.iter().enumerate() {
        validate_match_pattern(pattern, match_lines.get(i).copied(), "match")?;
    }
    for (i, pattern) in excludes.iter().enumerate() {
        validate_match_pattern(pattern, exclude_lines.get(i).copied(), "exclude")?;
    }

    let mut timeout_seconds = 30.0_f64;
    if let Some(raw_timeout) = meta_str(&meta, "timeout") {
        let parsed = parse_js_number(raw_timeout);
        if !parsed.is_finite() || parsed <= 0.0 {
            return Err(ScriptParseError::new("PARSE_BAD_TIMEOUT", "@timeout 必须为正数（秒）"));
        }
        timeout_seconds = parsed;
    }
    let visible = meta_str(&meta, "visible") == Some("true");

    let mut methods: Vec<String> = DEFAULT_METHODS.iter().map(|s| s.to_string()).collect();
    if let Some(raw_methods) = meta_str(&meta, "methods") {
        let raw = raw_methods.trim();
        let parts: Vec<String> = if raw.is_empty() {
            Vec::new()
        } else {
            raw.split(',').map(|s| s.trim().to_uppercase()).collect()
        };
        if parts.is_empty() || parts.iter().any(|p| !SUPPORTED_METHODS.contains(&p.as_str())) {
            let shown = if raw.is_empty() { "（空）" } else { raw };
            return Err(ScriptParseError::with_line(
                "PARSE_BAD_METHODS",
                format!(
                    "@methods 只接受方法名列表（{}），不支持 * 或未知方法：{}",
                    SUPPORTED_METHODS.join(", "),
                    shown
                ),
                line_of.get("methods").copied(),
            ));
        }
        let mut seen = HashSet::new();
        methods = parts.into_iter().filter(|p| seen.insert(p.clone())).collect();
    }

    // Schema 块：全文仅一个，必须位于元数据块之后。
    let schema_matches: Vec<regex::Captures> = schema_block_re().captures_iter(source).collect();
    if schema_matches.is_empty() {
        return Err(ScriptParseError::new("PARSE_MISSING_SCHEMA", "缺少 /* @schema */ 块"));
    }
    if schema_matches.len() > 1 {
        return Err(ScriptParseError::new("PARSE_MULTIPLE_SCHEMA", "只允许一个 @schema 块"));
    }
    let schema_match = &schema_matches[0];
    let schema_whole = schema_match.get(0).unwrap();
    let schema_start = schema_whole.start();
    let schema_end = schema_whole.end();
    if schema_start < meta_end {
        return Err(ScriptParseError::new(
            "PARSE_SCHEMA_BEFORE_META",
            "@schema 块必须位于元数据块之后",
        ));
    }
    let between = source[meta_end..schema_start].trim();
    if !between.is_empty() {
        return Err(ScriptParseError::new(
            "PARSE_CODE_BEFORE_SCHEMA",
            "元数据块与 @schema 块之间不允许有代码",
        ));
    }
    let schema_text = schema_match.get(1).map(|m| m.as_str()).unwrap_or("");
    let schema_line = source[..schema_start].split('\n').count();
    let schema: Value = match serde_json::from_str(schema_text) {
        Ok(v) => v,
        Err(e) => {
            return Err(ScriptParseError::with_line(
                "PARSE_SCHEMA_BAD_JSON",
                format!("@schema 块不是合法 JSON：{e}"),
                Some(schema_line),
            ));
        }
    };
    let params = match schema.get("params") {
        Some(v @ Value::Object(_)) | Some(v @ Value::Array(_)) => v.clone(),
        _ => {
            return Err(ScriptParseError::with_line(
                "PARSE_SCHEMA_MISSING_PARAMS",
                "@schema 缺少 params",
                Some(schema_line),
            ));
        }
    };
    let returns = match schema.get("returns") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v.clone()),
    };
    if let Err(e) = assert_schema_shape(&params, "params").and_then(|_| {
        if let Some(ret) = &returns {
            assert_schema_shape(ret, "returns")?;
        }
        Ok(())
    }) {
        return Err(ScriptParseError::with_line(
            e.code,
            format!("@schema 不是合法 JSON Schema：{}", e.message),
            Some(schema_line),
        ));
    }
    let contract = ScriptContract { params: params.clone(), returns: returns.unwrap_or(Value::Null) };

    // @entry 占位符必须全部在 params 中声明
    let placeholders: Vec<String> = placeholder_re()
        .captures_iter(&entry)
        .filter_map(|c| c.get(1).map(|m| m.as_str().to_string()))
        .collect();
    let declared: HashSet<String> = params
        .get("properties")
        .and_then(|p| p.as_object())
        .map(|obj| obj.keys().cloned().collect())
        .unwrap_or_default();
    for p in &placeholders {
        if !declared.contains(p) {
            return Err(ScriptParseError::new(
                "PARSE_ENTRY_PLACEHOLDER_UNDECLARED",
                format!("@entry 占位符 {}{}{} 未在 params 中声明", "{{", p, "}}"),
            ));
        }
    }

    // 安装期探针（ADR-0015）：占位值全填 x 后必须落在 @match 内且不落在 @exclude 内。
    let probe_params: Map<String, Value> =
        placeholders.iter().map(|p| (p.clone(), Value::String("x".into()))).collect();
    let probe_url = render_entry(&entry, &probe_params);
    if !matches.iter().any(|pattern| url_matches_pattern(&probe_url, pattern)) {
        return Err(ScriptParseError::with_line(
            "PARSE_ENTRY_OUTSIDE_MATCH",
            format!("@entry 渲染结果 {probe_url} 落在 @match 之外（占位值按 x 计）"),
            line_of.get("entry").copied(),
        ));
    }
    if excludes.iter().any(|pattern| url_matches_pattern(&probe_url, pattern)) {
        return Err(ScriptParseError::with_line(
            "PARSE_ENTRY_EXCLUDED",
            format!("@entry 渲染结果 {probe_url} 落在 @exclude 排除范围内（占位值按 x 计）"),
            line_of.get("entry").copied(),
        ));
    }

    let body = source[schema_end..].trim().to_string();
    if body.is_empty() {
        return Err(ScriptParseError::new("PARSE_MISSING_BODY", "缺少脚本体"));
    }

    // @namespace 写成空值等同于没写：标识前缀留空，分组归「未分组」
    let namespace = meta_str(&meta, "namespace").map(|s| s.trim()).filter(|s| !s.is_empty()).map(|s| s.to_string());
    let id = capability_id(namespace.as_deref(), &name);
    // @updateURL 只接受合法 https 地址；缺失或非法都记为 None（非法值由 WARN_BAD_UPDATE_URL 警告）
    let update_url = meta_str(&meta, "updateURL").and_then(normalize_update_url);
    Ok(ParsedScript {
        id,
        name,
        namespace,
        description: meta_str(&meta, "description").unwrap_or("").to_string(),
        version: meta_str(&meta, "version").unwrap_or("").to_string(),
        update_url,
        matches,
        excludes,
        entry,
        methods,
        timeout_seconds,
        visible,
        contract,
        body,
    })
}

fn parse_js_number(raw: &str) -> f64 {
    let s = raw.trim();
    if s.is_empty() {
        return 0.0;
    }
    if s.eq_ignore_ascii_case("infinity") || s == "+infinity" {
        return f64::INFINITY;
    }
    if s.eq_ignore_ascii_case("-infinity") {
        return f64::NEG_INFINITY;
    }
    s.parse::<f64>().unwrap_or(f64::NAN)
}

// 能力标识 = 命名空间 + '/' + 名称（ADR-0007）。命名空间缺省时前缀留空，写作 `/name`。
pub fn capability_id(namespace: Option<&str>, name: &str) -> String {
    format!("{}/{}", namespace.unwrap_or(""), name)
}

// 更新地址（ADR-0033）：只接受 https 绝对地址，不能带内嵌凭据或占位符。
// 语法与 packages/core/src/authoring.js 的 normalizeUpdateUrl 完全一致（可移植子集）。
pub fn normalize_update_url(raw: &str) -> Option<String> {
    let value = raw.trim();
    if value.is_empty() || value.contains("{{") || value.contains("}}") {
        return None;
    }
    static UPDATE_URL_RE: OnceLock<Regex> = OnceLock::new();
    let re = cached(
        &UPDATE_URL_RE,
        r"(?i)^https://(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(?::(\d{1,5}))?(?:[/?#]\S*)?$",
    );
    let caps = re.captures(value)?;
    if let Some(port) = caps.get(1) {
        let port: u32 = port.as_str().parse().ok()?;
        if !(1..=65535).contains(&port) {
            return None;
        }
    }
    Some(value.to_string())
}

fn is_js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn js_string_opt(v: Option<&Value>) -> String {
    match v {
        None => "undefined".to_string(),
        Some(v) => js_string(v),
    }
}

/// 对应 JS 的 `capId(c) = c.id ?? capabilityId(c.namespace ?? null, c.name)`。
pub fn cap_id_from_value(cap: &Value) -> String {
    if let Some(id) = cap.get("id") {
        if !id.is_null() {
            return js_string(id);
        }
    }
    let prefix = match cap.get("namespace") {
        Some(ns) if is_js_truthy(ns) => js_string(ns),
        _ => String::new(),
    };
    format!("{}/{}", prefix, js_string_opt(cap.get("name")))
}

/// 调用方可能给全名（`ns/name`、`/name`），也可能只给短名。全名精确匹配；
/// 短名只在"不含分隔符"时降级为按名称匹配——否则 `a/b` 会被误当成短名 b。
pub fn capability_matches_query(cap: &Value, query: &str) -> bool {
    let id = cap_id_from_value(cap);
    if id == query {
        return true;
    }
    if query.contains('/') {
        return false;
    }
    cap.get("name").and_then(|v| v.as_str()) == Some(query)
}

/// `{{key}}` 替换为 encodeURIComponent(String(params[key]))。
pub fn render_entry(entry: &str, params: &Map<String, Value>) -> String {
    placeholder_re()
        .replace_all(entry, |caps: &regex::Captures| {
            let key = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let value = params.get(key);
            let encoded = match value {
                None => "undefined".to_string(),
                Some(v) => encode_uri_component(&js_string(v)),
            };
            encoded
        })
        .into_owned()
}

#[derive(Debug, PartialEq, Eq)]
enum AuthorityError {
    Host,
    Port,
}

struct Authority {
    host: String,
    port: Option<u32>,
}

fn split_authority(authority: &str) -> Result<Authority, AuthorityError> {
    if authority.contains('[') {
        return Err(AuthorityError::Host);
    }
    let Some(idx) = authority.find(':') else {
        return Ok(Authority { host: authority.to_string(), port: None });
    };
    if authority[idx + 1..].contains(':') {
        return Err(AuthorityError::Host);
    }
    let host = &authority[..idx];
    let port_str = &authority[idx + 1..];
    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err(AuthorityError::Port);
    }
    let port: u32 = port_str.parse().map_err(|_| AuthorityError::Port)?;
    if !(1..=65535).contains(&port) {
        return Err(AuthorityError::Port);
    }
    Ok(Authority { host: host.to_string(), port: Some(port) })
}

pub fn validate_match_pattern(pattern: &str, line: Option<usize>, tag: &str) -> Result<(), ScriptParseError> {
    let raw = pattern;
    if raw.trim().to_lowercase() == "<all_urls>" {
        return Err(ScriptParseError::with_line(
            "PARSE_MATCH_ALL_URLS",
            format!("@{tag} 不支持 <all_urls>，请改用 *://*/*"),
            line,
        ));
    }
    let Some(caps) = match_pattern_re().captures(raw) else {
        if let Some(scheme) = scheme_prefix_re().captures(raw).and_then(|c| c.get(1)) {
            let scheme_name = scheme.as_str().to_lowercase();
            if !matches!(scheme_name.as_str(), "http" | "https" | "*") {
                return Err(ScriptParseError::with_line(
                    "PARSE_MATCH_SCHEME",
                    format!("@{tag} 只支持 http、https 与 * 三种 scheme，不支持 {scheme_name}://：{raw}"),
                    line,
                ));
            }
        }
        return Err(ScriptParseError::with_line(
            "PARSE_BAD_MATCH_PATTERN",
            format!("非法 @{tag} 模式（要写成 scheme://host[:port]/path，例如 https://example.com/*）：{raw}"),
            line,
        ));
    };
    let authority = caps.get(2).map(|m| m.as_str()).unwrap_or("");
    match split_authority(authority) {
        Err(AuthorityError::Host) => {
            return Err(ScriptParseError::with_line(
                "PARSE_BAD_MATCH_HOST",
                format!("非法 @{tag} 主机（只允许主机名、* 或 *.域名；不支持 IPv6 字面量）：{raw}"),
                line,
            ));
        }
        Err(AuthorityError::Port) => {
            return Err(ScriptParseError::with_line(
                "PARSE_BAD_MATCH_PORT",
                format!("非法 @{tag} 端口：端口必须是 1–65535 的整数：{raw}"),
                line,
            ));
        }
        Ok(parsed) => {
            if parsed.host != "*" && !host_re().is_match(&parsed.host) {
                return Err(ScriptParseError::with_line(
                    "PARSE_BAD_MATCH_HOST",
                    format!("非法 @{tag} 主机：{raw}"),
                    line,
                ));
            }
        }
    }
    Ok(())
}

struct ParsedUrl {
    scheme: String,
    hostname: String,
    effective_port: String,
    path_and_search: String,
}

fn parse_url_like_js(input: &str) -> Option<ParsedUrl> {
    // 只实现站点匹配需要的部分（http/https 等绝对 URL）。
    let colon = input.find(':')?;
    let scheme_raw = &input[..colon];
    if scheme_raw.is_empty() {
        return None;
    }
    let mut chars = scheme_raw.chars();
    let first = chars.next()?;
    if !first.is_ascii_alphabetic() {
        return None;
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-')) {
        return None;
    }
    let scheme = scheme_raw.to_ascii_lowercase();
    let rest = &input[colon + 1..];
    let rest = rest.trim_start_matches(['/', '\\']);
    let rest = if let Some(after) = rest.strip_prefix('/') { after } else { rest };
    // 对 http/https 等特殊协议，JS URL 把反斜杠视作斜杠；这里已剥去开头的斜杠。
    let rest = if scheme == "http" || scheme == "https" {
        // 允许 "http:example.com" 这类写法被规范化，但必须有 authority
        rest
    } else {
        // 非特殊协议必须形如 scheme://...
        return None;
    };
    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let mut authority = &rest[..auth_end];
    if let Some(at) = authority.rfind('@') {
        authority = &authority[at + 1..];
    }
    let (host_raw, port_raw): (String, Option<&str>) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let end = after_bracket.find(']')?;
        let host = format!("[{}]", &after_bracket[..end]);
        let remainder = &after_bracket[end + 1..];
        let port = remainder.strip_prefix(':');
        (host, port)
    } else if let Some(pos) = authority.rfind(':') {
        (authority[..pos].to_string(), Some(&authority[pos + 1..]))
    } else {
        (authority.to_string(), None)
    };
    let hostname = host_raw.to_ascii_lowercase();
    if hostname.is_empty() {
        return None;
    }
    let port: Option<u32> = match port_raw {
        Some("") | None => None,
        Some(p) => {
            if !p.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            Some(p.parse().ok()?)
        }
    };
    let default_port = match scheme.as_str() {
        "http" => Some(80),
        "https" => Some(443),
        "ws" => Some(80),
        "wss" => Some(443),
        "ftp" => Some(21),
        _ => None,
    };
    let effective_port = match port {
        Some(p) if Some(p) != default_port => p.to_string(),
        Some(_) => default_port.map(|p| p.to_string()).unwrap_or_default(),
        None => default_port.map(|p| p.to_string()).unwrap_or_default(),
    };
    let tail = &rest[auth_end..];
    let tail = match tail.find('#') {
        Some(i) => &tail[..i],
        None => tail,
    };
    let (pathname, search) = match tail.find('?') {
        Some(i) => (&tail[..i], &tail[i..]),
        None => (tail, ""),
    };
    let pathname = if pathname.is_empty() { "/" } else { pathname };
    Some(ParsedUrl {
        scheme,
        hostname,
        effective_port,
        path_and_search: format!("{pathname}{search}"),
    })
}

// 把 path 通配模式（`*` → `.*`）按 JS 正则 `^...$` 的语义匹配。
fn wildcard_path_matches(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star: Option<usize> = None;
    let mut mark = 0usize;
    while ti < t.len() {
        if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            pi += 1;
            mark = ti;
        } else if pi < p.len() && p[pi] == t[ti] {
            pi += 1;
            ti += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

pub fn is_http_url(url: &str) -> bool {
    match parse_url_like_js(url) {
        Some(u) => u.scheme == "http" || u.scheme == "https",
        None => false,
    }
}

pub fn url_matches_pattern(url: &str, pattern: &str) -> bool {
    let Some(u) = parse_url_like_js(url) else { return false };
    let Some(caps) = match_pattern_re().captures(pattern) else { return false };
    let parsed = match split_authority(&caps.get(2).map(|m| m.as_str()).unwrap_or("").to_lowercase()) {
        Ok(p) => p,
        Err(_) => return false,
    };
    let scheme = caps.get(1).map(|m| m.as_str()).unwrap_or("").to_lowercase();
    let host = parsed.host.to_lowercase();
    let path = caps.get(3).map(|m| m.as_str()).unwrap_or("");
    let hostname = u.hostname.to_lowercase();
    if scheme == "*" && u.scheme != "http" && u.scheme != "https" {
        return false;
    }
    if scheme != "*" && u.scheme != scheme {
        return false;
    }
    if host != "*" {
        if let Some(base) = host.strip_prefix("*.") {
            if hostname != base && !hostname.ends_with(&format!(".{base}")) {
                return false;
            }
        } else if hostname != host {
            return false;
        }
    }
    if let Some(port) = parsed.port {
        if u.effective_port != port.to_string() {
            return false;
        }
    }
    wildcard_path_matches(path, &u.path_and_search)
}

const TYPES: [&str; 7] = ["object", "array", "string", "number", "integer", "boolean", "null"];
const SUBSCHEMA_KEYWORDS: [&str; 3] = ["properties", "patternProperties", "dependentSchemas"];
const SUBSCHEMA_LIST_KEYWORDS: [&str; 3] = ["anyOf", "oneOf", "allOf"];

// 安装时的形状检查：把作者写错 Schema 的情况挡在安装阶段，而不是等到调用时才怪。
pub fn assert_schema_shape(schema: &Value, path: &str) -> Result<(), ScriptParseError> {
    let at = if path.is_empty() { "(根)" } else { path };
    if let Value::Bool(_) = schema {
        return Ok(()); // JSON Schema 允许布尔 Schema
    }
    let Value::Object(obj) = schema else {
        return Err(ScriptParseError::new("SCHEMA_NOT_OBJECT", format!("{at} 必须是对象")));
    };
    if let Some(type_value) = obj.get("type") {
        let types: Vec<&Value> = match type_value {
            Value::Array(items) => items.iter().collect(),
            other => vec![other],
        };
        if types.is_empty() {
            return Err(ScriptParseError::new(
                "SCHEMA_TYPE_EMPTY",
                format!("{at}.type 不能为空数组"),
            ));
        }
        for t in types {
            let valid = t.as_str().map(|s| TYPES.contains(&s)).unwrap_or(false);
            if !valid {
                let rendered = serde_json::to_string(t).unwrap_or_else(|_| "undefined".to_string());
                return Err(ScriptParseError::new(
                    "SCHEMA_TYPE_INVALID",
                    format!("{at}.type 取值非法：{rendered}"),
                ));
            }
        }
    }
    if let Some(required) = obj.get("required") {
        let ok = matches!(required, Value::Array(items) if items.iter().all(|k| k.is_string()));
        if !ok {
            return Err(ScriptParseError::new(
                "SCHEMA_REQUIRED_INVALID",
                format!("{at}.required 必须是字符串数组"),
            ));
        }
    }
    if let Some(enum_value) = obj.get("enum") {
        let ok = matches!(enum_value, Value::Array(items) if !items.is_empty());
        if !ok {
            return Err(ScriptParseError::new(
                "SCHEMA_ENUM_INVALID",
                format!("{at}.enum 必须是非空数组"),
            ));
        }
    }
    if let Some(pattern_value) = obj.get("pattern") {
        let Some(pattern) = pattern_value.as_str() else {
            return Err(ScriptParseError::new(
                "SCHEMA_PATTERN_NOT_STRING",
                format!("{at}.pattern 必须是字符串"),
            ));
        };
        if let Err(e) = Regex::new(pattern) {
            if !looks_like_valid_js_only_regex(pattern) {
                return Err(ScriptParseError::new(
                    "SCHEMA_PATTERN_BAD_REGEX",
                    format!("{at}.pattern 不是合法正则：{e}"),
                ));
            }
        }
    }
    for key in ["minimum", "maximum"] {
        if let Some(v) = obj.get(key) {
            if !v.is_number() {
                return Err(ScriptParseError::new(
                    "SCHEMA_NUMBER_EXPECTED",
                    format!("{at}.{key} 必须是数字"),
                ));
            }
        }
    }
    for key in ["minLength", "maxLength", "minItems", "maxItems"] {
        if let Some(v) = obj.get(key) {
            if !is_non_negative_integer(v) {
                return Err(ScriptParseError::new(
                    "SCHEMA_INTEGER_EXPECTED",
                    format!("{at}.{key} 必须是非负整数"),
                ));
            }
        }
    }
    for key in SUBSCHEMA_KEYWORDS {
        let Some(v) = obj.get(key) else { continue };
        let Value::Object(children) = v else {
            return Err(ScriptParseError::new(
                "SCHEMA_OBJECT_EXPECTED",
                format!("{at}.{key} 必须是对象"),
            ));
        };
        for (k, sub) in children {
            assert_schema_shape(sub, &format!("{at}.{key}.{k}"))?;
        }
    }
    for key in SUBSCHEMA_LIST_KEYWORDS {
        let Some(v) = obj.get(key) else { continue };
        let Value::Array(items) = v else {
            return Err(ScriptParseError::new(
                "SCHEMA_ARRAY_EXPECTED",
                format!("{at}.{key} 必须是非空数组"),
            ));
        };
        if items.is_empty() {
            return Err(ScriptParseError::new(
                "SCHEMA_ARRAY_EXPECTED",
                format!("{at}.{key} 必须是非空数组"),
            ));
        }
        for (i, sub) in items.iter().enumerate() {
            assert_schema_shape(sub, &format!("{at}.{key}[{i}]"))?;
        }
    }
    if let Some(items) = obj.get("items") {
        match items {
            Value::Array(list) => {
                for (i, sub) in list.iter().enumerate() {
                    assert_schema_shape(sub, &format!("{at}.items[{i}]"))?;
                }
            }
            other => assert_schema_shape(other, &format!("{at}.items"))?,
        }
    }
    if let Some(ap) = obj.get("additionalProperties") {
        if !ap.is_boolean() {
            assert_schema_shape(ap, &format!("{at}.additionalProperties"))?;
        }
    }
    if let Some(not) = obj.get("not") {
        assert_schema_shape(not, &format!("{at}.not"))?;
    }
    Ok(())
}

fn is_non_negative_integer(v: &Value) -> bool {
    if let Some(i) = v.as_i64() {
        return i >= 0;
    }
    if v.as_u64().is_some() {
        return true;
    }
    if let Some(f) = v.as_f64() {
        return f.is_finite() && f.fract() == 0.0 && f >= 0.0;
    }
    false
}

// regex crate 不支持但 JS RegExp 合法的构造（前瞻/后顾/反向引用/空字符类）。
fn looks_like_valid_js_only_regex(pattern: &str) -> bool {
    if pattern.contains("(?=")
        || pattern.contains("(?!")
        || pattern.contains("(?<=")
        || pattern.contains("(?<!")
        || pattern.contains("\\k<")
        || pattern.contains("[]")
        || pattern.contains("[^]")
    {
        return true;
    }
    let bytes = pattern.as_bytes();
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'\\' {
            let next = bytes[i + 1];
            if (b'1'..=b'9').contains(&next) {
                return true;
            }
            i += 2;
        } else {
            i += 1;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOOD: &str = r#"// ==AgentScript==
// @name        get-item
// @namespace   agentscript-examples
// @description 读取演示站点单个条目的标题与价格
// @version     1.0.0
// @match       http://127.0.0.1/*
// @entry       http://127.0.0.1:8787/items/{{id}}
// @timeout     30
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": { "id": { "type": "string" } },
    "required": ["id"],
    "additionalProperties": false
  }
}
*/
({ run(params) { return params; } })
"#;

    #[test]
    fn parses_example_script() {
        let cap = parse_script(GOOD).unwrap();
        assert_eq!(cap.id, "agentscript-examples/get-item");
        assert_eq!(cap.matches, vec!["http://127.0.0.1/*"]);
        assert!(cap.excludes.is_empty());
        assert_eq!(cap.methods, vec!["GET", "HEAD"]);
        assert_eq!(cap.timeout_seconds, 30.0);
        assert!(!cap.visible);
        assert_eq!(cap.contract.params["required"][0], "id");
    }

    #[test]
    fn bad_port_reports_line() {
        let src = [
            "// ==AgentScript==",
            "// @name bad",
            "// @match http://127.0.0.1:99999/*",
            "// @entry http://127.0.0.1:8787/x",
            "// ==/AgentScript==",
            "/* @schema {\"params\":{\"type\":\"object\"}} */",
            "async () => ({})",
        ]
        .join("\n");
        let err = parse_script(&src).unwrap_err();
        assert_eq!(err.code, "PARSE_BAD_MATCH_PORT");
        assert_eq!(err.line, Some(3));
    }

    #[test]
    fn parses_crlf_script_like_lf() {
        let lf = parse_script(GOOD).unwrap();
        let crlf = GOOD.replace('\n', "\r\n");
        let parsed = parse_script(&crlf).unwrap();
        assert_eq!(parsed.to_capability_json(), lf.to_capability_json());

        // 报错行号不因 CRLF 偏移（GOOD 的 @match 在第 6 行）
        let bad = crlf.replace(
            "// @match       http://127.0.0.1/*",
            "// @match       http://127.0.0.1:99999/*",
        );
        let err = parse_script(&bad).unwrap_err();
        assert_eq!(err.code, "PARSE_BAD_MATCH_PORT");
        assert_eq!(err.line, Some(6));
    }

    #[test]
    fn update_url_is_validated_like_js() {
        for ok in [
            "https://example.com/x.agent.js",
            "https://example.com:8443/x.agent.js?v=1",
            "HTTPS://Example.com/x.agent.js",
            "https://127.0.0.1/x.agent.js",
            "https://[::1]/x.agent.js",
        ] {
            assert_eq!(normalize_update_url(ok), Some(ok.to_string()), "{ok}");
        }
        for bad in [
            "",
            "http://example.com/x.agent.js",
            "/relative/x.agent.js",
            "https://user:secret@example.com/x.agent.js",
            "https://@example.com/x.agent.js",
            "https://example.com/{{id}}.agent.js",
            "https://example.com:0/x.agent.js",
            "https://example.com:70000/x.agent.js",
            "https://example.com/a b.agent.js",
            "https:///no-host",
        ] {
            assert_eq!(normalize_update_url(bad), None, "{bad}");
        }

        let src = GOOD.replace(
            "// @version     1.0.0",
            "// @version     1.0.0\n// @updateURL   https://example.com/scripts/get-item.agent.js",
        );
        let parsed = parse_script(&src).unwrap();
        assert_eq!(
            parsed.update_url.as_deref(),
            Some("https://example.com/scripts/get-item.agent.js")
        );
        assert_eq!(
            parsed.to_capability_json().get("updateUrl"),
            Some(&Value::String("https://example.com/scripts/get-item.agent.js".into()))
        );
        // 非法值不阻断解析，只是 updateUrl 为 null
        let bad = GOOD.replace(
            "// @version     1.0.0",
            "// @version     1.0.0\n// @updateURL   http://example.com/scripts/get-item.agent.js",
        );
        let parsed = parse_script(&bad).unwrap();
        assert!(parsed.update_url.is_none());
        assert_eq!(parsed.to_capability_json().get("updateUrl"), Some(&Value::Null));
    }

    #[test]
    fn match_patterns() {
        assert!(validate_match_pattern("https://example.com/*", None, "match").is_ok());
        assert_eq!(
            validate_match_pattern("<all_urls>", Some(2), "match").unwrap_err().code,
            "PARSE_MATCH_ALL_URLS"
        );
        assert_eq!(
            validate_match_pattern("ftp://example.com/*", Some(2), "match").unwrap_err().code,
            "PARSE_MATCH_SCHEME"
        );
        assert_eq!(
            validate_match_pattern("https://example.com", Some(2), "match").unwrap_err().code,
            "PARSE_BAD_MATCH_PATTERN"
        );
        assert_eq!(
            validate_match_pattern("http://[::1]/*", Some(2), "match").unwrap_err().code,
            "PARSE_BAD_MATCH_HOST"
        );
    }

    #[test]
    fn url_matching() {
        assert!(url_matches_pattern("http://127.0.0.1:8787/items/x", "http://127.0.0.1/*"));
        assert!(url_matches_pattern("https://sub.example.com/a?b=1", "https://*.example.com/a*"));
        assert!(url_matches_pattern("http://example.com/a", "*://*/*"));
        assert!(!url_matches_pattern("http://example.com/a", "https://example.com/*"));
        assert!(!url_matches_pattern("http://example.com:8787/a", "http://example.com:8788/*"));
        assert!(url_matches_pattern("http://example.com:80/a", "http://example.com/*"));
    }
}
