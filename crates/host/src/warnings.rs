// 静态启发式警告（票 20 / P0.2）：与 packages/core/src/authoring.js 的 scriptWarnings 同规则。
// 只提示、不阻断、不改变退出码。
use crate::script::ParsedScript;
use regex::Regex;
use std::collections::{BTreeMap, HashSet};

#[derive(Debug, Clone)]
pub struct Warning {
    pub code: &'static str,
    pub message: String,
    pub line: Option<usize>,
}

impl Warning {
    fn new(code: &'static str, message: impl Into<String>, line: Option<usize>) -> Self {
        Self { code, message: message.into(), line }
    }
}

// 与 JS 的 stripJsComments 保持同样输出：注释换成空格（保留换行），字符串原样保留。
pub fn strip_js_comments(code: &str) -> String {
    let chars: Vec<char> = code.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    let mut quote: Option<char> = None;
    while i < chars.len() {
        let c = chars[i];
        let next = if i + 1 < chars.len() { Some(chars[i + 1]) } else { None };
        if let Some(q) = quote {
            out.push(c);
            if c == '\\' && i + 1 < chars.len() {
                out.push(chars[i + 1]);
                i += 2;
                continue;
            }
            if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if c == '"' || c == '\'' || c == '`' {
            quote = Some(c);
            out.push(c);
            i += 1;
            continue;
        }
        if c == '/' && next == Some('/') {
            while i < chars.len() && chars[i] != '\n' {
                out.push(' ');
                i += 1;
            }
            continue;
        }
        if c == '/' && next == Some('*') {
            out.push(' ');
            out.push(' ');
            i += 2;
            while i < chars.len() && !(chars[i] == '*' && i + 1 < chars.len() && chars[i + 1] == '/') {
                out.push(if chars[i] == '\n' { '\n' } else { ' ' });
                i += 1;
            }
            if i < chars.len() {
                out.push(' ');
                out.push(' ');
                i += 2;
            }
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

fn entry_placeholders(entry: &str) -> HashSet<String> {
    let re = Regex::new(r"\{\{(\w+)\}\}").expect("内置正则必须可编译");
    re.captures_iter(entry)
        .filter_map(|c| c.get(1).map(|m| m.as_str().to_string()))
        .collect()
}

fn declared_params(cap: &ParsedScript) -> Vec<String> {
    cap.contract
        .params
        .get("properties")
        .and_then(|v| v.as_object())
        .map(|obj| obj.keys().cloned().collect())
        .unwrap_or_default()
}

pub fn script_warnings(source: &str, cap: &ParsedScript) -> Vec<Warning> {
    let mut warnings: Vec<Warning> = Vec::new();
    let description = cap.description.trim();
    let desc_len = description.chars().count();
    if description.is_empty() {
        warnings.push(Warning::new(
            "WARN_DESCRIPTION",
            "缺少 @description：Agent 在能力清单里看不到这个能力是做什么的",
            None,
        ));
    } else if desc_len < 8 {
        warnings.push(Warning::new(
            "WARN_DESCRIPTION",
            "@description 过短：写清做什么、什么时候用、适用哪个站点或页面",
            None,
        ));
    }

    let update_tag_re = Regex::new(r"(?m)^\s*//\s*@updateURL\b([^\n\r]*)")
        .expect("内置正则必须可编译");
    if let Some(caps) = update_tag_re.captures(source) {
        if cap.update_url.is_none() {
            let line = caps
                .get(0)
                .map(|m| source[..m.start()].matches('\n').count() + 1);
            let raw = caps.get(1).map(|m| m.as_str()).unwrap_or("").trim();
            let message = if raw.is_empty() {
                "@updateURL 为空：需要填写 https:// 开头的完整脚本地址"
            } else if raw.to_ascii_lowercase().starts_with("http://") {
                "@updateURL 只支持 https 地址（不支持 http）：请改用 https 链接"
            } else {
                "@updateURL 必须是 https:// 开头的绝对地址，且不能含用户名密码或占位符"
            };
            warnings.push(Warning::new("WARN_BAD_UPDATE_URL", message, line));
        }
    }

    let body = cap.body.as_str();
    let code = strip_js_comments(body);
    let body_offset = source.find(body);
    let base_newlines = body_offset
        .map(|idx| source[..idx].matches('\n').count())
        .unwrap_or(0);
    let body_line = |idx: usize| -> Option<usize> {
        body_offset?;
        let newlines = code[..idx].matches('\n').count();
        Some(base_newlines + 1 + newlines)
    };

    let assert_re = Regex::new(r"\bassertCompatible\b").expect("内置正则必须可编译");
    if !assert_re.is_match(&code) {
        warnings.push(Warning::new(
            "WARN_NO_ASSERT_COMPATIBLE",
            "未写 assertCompatible：站点改版时调用会直接执行 run，而不是先返回 PAGE_INCOMPATIBLE",
            None,
        ));
    }

    let mut write_methods: BTreeMap<String, usize> = BTreeMap::new();
    let fetch_method_re = Regex::new(r#"(?i)\bmethod\s*:\s*['"`](POST|PUT|PATCH|DELETE)['"`]"#)
        .expect("内置正则必须可编译");
    for caps in fetch_method_re.captures_iter(&code) {
        let method = caps.get(1).map(|m| m.as_str().to_uppercase()).unwrap_or_default();
        let idx = caps.get(0).map(|m| m.start()).unwrap_or(0);
        write_methods.entry(method).or_insert(idx);
    }
    let xhr_method_re = Regex::new(r#"(?i)\.open\s*\(\s*['"`](POST|PUT|PATCH|DELETE)['"`]"#)
        .expect("内置正则必须可编译");
    for caps in xhr_method_re.captures_iter(&code) {
        let method = caps.get(1).map(|m| m.as_str().to_uppercase()).unwrap_or_default();
        let idx = caps.get(0).map(|m| m.start()).unwrap_or(0);
        write_methods.entry(method).or_insert(idx);
    }
    let beacon_re = Regex::new(r"\bsendBeacon\b").expect("内置正则必须可编译");
    if let Some(m) = beacon_re.find(&code) {
        write_methods.entry("POST".to_string()).or_insert(m.start());
    }
    let declared_methods: HashSet<String> = cap.methods.iter().map(|m| m.to_uppercase()).collect();
    for (method, idx) in &write_methods {
        if !declared_methods.contains(method) {
            warnings.push(Warning::new(
                "WARN_UNDECLARED_WRITE_METHOD",
                format!("脚本体使用了 {method} 请求但未在 @methods 声明：运行期会被拒绝（PERMISSION_DENIED）"),
                body_line(*idx),
            ));
        }
    }

    let declared = declared_params(cap);
    let declared_set: HashSet<&str> = declared.iter().map(|s| s.as_str()).collect();
    let prop_re = Regex::new(r"\bparams\s*\.\s*([A-Za-z_$][\w$]*)").expect("内置正则必须可编译");
    let index_re = Regex::new(r#"\bparams\s*\[\s*['"]([A-Za-z_$][\w$]*)['"]\s*\]"#)
        .expect("内置正则必须可编译");
    let mut referenced: BTreeMap<String, usize> = BTreeMap::new();
    for caps in prop_re.captures_iter(&code) {
        let name = caps.get(1).map(|m| m.as_str().to_string()).unwrap_or_default();
        let idx = caps.get(0).map(|m| m.start()).unwrap_or(0);
        referenced.entry(name).or_insert(idx);
    }
    for caps in index_re.captures_iter(&code) {
        let name = caps.get(1).map(|m| m.as_str().to_string()).unwrap_or_default();
        let idx = caps.get(0).map(|m| m.start()).unwrap_or(0);
        referenced.entry(name).or_insert(idx);
    }
    for (name, idx) in &referenced {
        if !declared_set.contains(name.as_str()) {
            warnings.push(Warning::new(
                "WARN_UNDECLARED_PARAM_REF",
                format!("脚本体引用了 params.{name}，但 @schema 的 params.properties 未声明该参数"),
                body_line(*idx),
            ));
        }
    }
    let entry_params = entry_placeholders(&cap.entry);
    let unused: Vec<String> = declared
        .iter()
        .filter(|name| !referenced.contains_key(*name) && !entry_params.contains(*name))
        .cloned()
        .collect();
    if !unused.is_empty() {
        warnings.push(Warning::new(
            "WARN_UNUSED_PARAM",
            format!("@schema 声明了未使用的参数：{}", unused.join(", ")),
            None,
        ));
    }

    let has_methods_re = Regex::new(r"(?m)^\s*//\s*@methods\b").expect("内置正则必须可编译");
    let network_patterns = [
        r"\bfetch\s*\(",
        r"\bXMLHttpRequest\b",
        r"\bsendBeacon\s*\(",
        r"\bWebSocket\b",
        r"\bEventSource\b",
        r"\.submit\s*\(",
        r"\.requestSubmit\s*\(",
    ];
    let uses_network = network_patterns.iter().any(|p| {
        Regex::new(p).map(|re| re.is_match(&code)).unwrap_or(false)
    });
    if has_methods_re.is_match(source) && !uses_network {
        warnings.push(Warning::new(
            "WARN_METHODS_UNUSED",
            "声明了 @methods 但脚本体未见网络调用：检查是否多声明了方法白名单",
            None,
        ));
    }
    warnings
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_line_and_block_comments_but_keeps_strings() {
        let out = strip_js_comments("const a = 'http://x'; // c\n/* b\n*/ fetch('u')");
        assert!(out.contains("'http://x'"));
        assert!(!out.contains("// c"));
        assert!(!out.contains("b\n"));
        assert!(out.contains("fetch('u')"));
    }

    #[test]
    fn warning_codes_match_shared_samples() {
        let raw: serde_json::Value =
            serde_json::from_str(include_str!("../../../packages/core/test/fixtures/warning-samples.json"))
                .expect("警告样例夹具应为合法 JSON");
        let samples = raw.as_array().expect("夹具应为数组");
        assert!(!samples.is_empty());
        for sample in samples {
            let name = sample["name"].as_str().unwrap_or("");
            let source = sample["source"].as_str().unwrap_or("");
            let expected: Vec<String> = sample["expect"]
                .as_array()
                .map(|list| list.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                .unwrap_or_default();
            let parsed = crate::script::parse_script(source).unwrap_or_else(|e| panic!("{name}: {e}"));
            let got: Vec<&str> = script_warnings(source, &parsed).iter().map(|w| w.code).collect();
            assert_eq!(got, expected, "样例 {name} 的警告码与共享夹具不一致");
        }
    }
}
