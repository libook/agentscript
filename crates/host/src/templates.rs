// 脚手架模板（票 20 / P0.1）：与 packages/core/src/authoring.js 同规则的 Rust 移植。
// 两端输出由共享夹具测试保持一致（packages/core/test/fixtures/templates）。
pub const TEMPLATE_NAMES: [&str; 4] = ["read", "write", "visible", "spa"];
pub const DEFAULT_TEMPLATE: &str = "read";

const READ_BODY: &str = r##"({
  // 兼容性断言：每次调用先确认页面仍是脚本期待的结构；必须显式 return true。
  // 抛出的 Error message 会原样作为 PAGE_INCOMPATIBLE 的原因。
  assertCompatible() {
    if (!document.querySelector('main')) {
      throw new Error('页面缺少 main：可能被重定向，或站点已改版');
    }
    return true;
  },
  async run(params) {
    // TODO：把选择器换成目标页面上的真实结构。
    const title = document.querySelector('h1')?.textContent?.trim() ?? '';
    const items = [...document.querySelectorAll('main a')].map((el) => ({
      text: el.textContent?.trim() ?? '',
      href: el.getAttribute('href') ?? '',
    }));
    return { title, items };
  },
})"##;

const WRITE_BODY: &str = r##"({
  async assertCompatible() {
    // 只确认页面结构成立；不填表、不提交、不改数据。轮询上限留在 @timeout 内。
    for (let i = 0; i < 50; i++) {
      if (document.querySelector('form#REPLACE_ME')) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('页面缺少 form#REPLACE_ME：站点可能已改版');
  },
  async run(params) {
    // 写操作约定：只点一次、不自动重试、动作后在页面上确认结果再返回。
    // 如果脚本自己用 fetch/XHR 发写请求（如 POST），必须在元数据块声明 @methods（例如
    // // @methods GET, POST）；只点页面按钮由页面自己发请求时不需要声明。
    const deadline = Date.now() + 8000;
    const form = document.querySelector('form#REPLACE_ME');
    if (!form) throw new Error('未找到 form#REPLACE_ME');
    const submit = form.querySelector('button[type="submit"], input[type="submit"]');
    if (!submit) throw new Error('未找到 form#REPLACE_ME 的提交按钮');
    const statusText = () => document.querySelector('#REPLACE_ME-status')?.textContent?.trim() ?? '';
    submit.click();
    while (Date.now() < deadline) {
      const status = statusText();
      if (status && /已保存|已提交|成功/.test(status)) return { submitted: true, status };
      if (status && /失败|错误|请重试/.test(status)) return { submitted: false, status };
      await new Promise((r) => setTimeout(r, 150));
    }
    return { submitted: false, status: statusText() || '提交后未见结果' };
  },
})"##;

const VISIBLE_BODY: &str = r##"({
  async assertCompatible() {
    // 只确认页面结构，不等待用户操作；轮询上限留在 @timeout 内。
    if (!document.querySelector('main')) throw new Error('页面缺少 main：站点可能已改版');
    return true;
  },
  async run(params) {
    // 可见等待：前台页面轮询成功/失败标记，300–500ms 一次；超时前主动抛出可读错误。
    const successText = () => document.querySelector('#REPLACE_ME-success')?.textContent?.trim();
    const failureText = () => document.querySelector('#REPLACE_ME-failure')?.textContent?.trim();
    const deadline = Date.now() + 150_000; // 早于 @timeout 30 秒，把可读错误留给调用方
    while (Date.now() < deadline) {
      const ok = successText();
      if (ok) return { verified: true, status: ok };
      const failed = failureText();
      if (failed) return { verified: false, reason: failed };
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error('等待用户在页面上完成操作超时：请确认页面是否还在等待，再重试或改由人工处理');
  },
})"##;

const SPA_BODY: &str = r##"({
  async assertCompatible() {
    // 单页应用常在导航后异步渲染：先等容器出现，再进入 run；上限留在 @timeout 内。
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (document.querySelector('main')) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('页面缺少 main：可能仍在加载或站点已改版');
  },
  async run(params) {
    // 轮询等待异步渲染完成的列表；给明确超时错误，不把失败拖到引擎 TIMEOUT。
    const deadline = Date.now() + 10_000;
    let rows = [];
    while (Date.now() < deadline) {
      rows = [...document.querySelectorAll('main [data-item]')];
      if (rows.length) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!rows.length) throw new Error('等待异步列表超时：未找到 main [data-item]');
    return { count: rows.length, items: rows.map((el) => el.textContent?.trim() ?? '') };
  },
})"##;

const READ_SCHEMA: &str = r##"{
  "params": {
    "type": "object",
    "properties": { __PARAMS_PROPERTIES__ },
    "required": [__PARAMS_REQUIRED__],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": {
      "title": { "type": "string" },
      "items": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": { "text": { "type": "string" }, "href": { "type": "string" } },
          "required": ["text", "href"]
        }
      }
    },
    "required": ["title", "items"]
  }
}"##;

const WRITE_SCHEMA: &str = r##"{
  "params": {
    "type": "object",
    "properties": { __PARAMS_PROPERTIES__ },
    "required": [__PARAMS_REQUIRED__],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": {
      "submitted": { "type": "boolean" },
      "status": { "type": "string" }
    },
    "required": ["submitted", "status"]
  }
}"##;

const VISIBLE_SCHEMA: &str = r##"{
  "params": {
    "type": "object",
    "properties": { __PARAMS_PROPERTIES__ },
    "required": [__PARAMS_REQUIRED__],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": {
      "verified": { "type": "boolean" },
      "status": { "type": "string" },
      "reason": { "type": "string" }
    },
    "required": ["verified"]
  }
}"##;

const SPA_SCHEMA: &str = r##"{
  "params": {
    "type": "object",
    "properties": { __PARAMS_PROPERTIES__ },
    "required": [__PARAMS_REQUIRED__],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": {
      "count": { "type": "number" },
      "items": { "type": "array", "items": { "type": "string" } }
    },
    "required": ["count", "items"]
  }
}"##;

fn default_description(template: &str) -> &'static str {
    match template {
        "write" => "TODO：用一句话说明这个能力会修改什么数据、写操作的前置条件、适用于哪个站点或页面",
        "visible" => "TODO：用一句话说明这个能力在可见页面上等待什么（如人工验证/确认）、适用于哪个站点或页面",
        "spa" => "TODO：用一句话说明这个能力读取单页应用里的哪些异步渲染数据、适用于哪个站点或页面",
        _ => "TODO：用一句话说明这个能力读取哪些数据、什么时候用、适用于哪个站点或页面",
    }
}

fn extra_meta(template: &str) -> &'static [&'static str] {
    match template {
        "write" => &["// @timeout     60"],
        "visible" => &["// @visible     true", "// @timeout     180"],
        "spa" => &["// @timeout     60"],
        _ => &["// @timeout     30"],
    }
}

fn template_schema(template: &str) -> &'static str {
    match template {
        "write" => WRITE_SCHEMA,
        "visible" => VISIBLE_SCHEMA,
        "spa" => SPA_SCHEMA,
        _ => READ_SCHEMA,
    }
}

fn template_body(template: &str) -> &'static str {
    match template {
        "write" => WRITE_BODY,
        "visible" => VISIBLE_BODY,
        "spa" => SPA_BODY,
        _ => READ_BODY,
    }
}

pub fn is_template(name: &str) -> bool {
    TEMPLATE_NAMES.contains(&name)
}

pub fn entry_placeholders(entry: &str) -> Vec<String> {
    let re = regex::Regex::new(r"\{\{(\w+)\}\}").expect("内置正则必须可编译");
    let mut out: Vec<String> = Vec::new();
    for caps in re.captures_iter(entry) {
        let name = caps.get(1).map(|m| m.as_str()).unwrap_or("").to_string();
        if !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

// 按 @match 生成占位入口：与 core 的 deriveEntry 保持一致。
pub fn derive_entry(pattern: &str) -> String {
    let re = regex::Regex::new(r"(?i)^(https?|\*):\/\/([^/]+)(\/.*)$").expect("内置正则必须可编译");
    let Some(caps) = re.captures(pattern.trim()) else {
        return "https://example.com/page".to_string();
    };
    let scheme = caps.get(1).map(|m| m.as_str()).unwrap_or("").to_lowercase();
    let scheme = if scheme == "*" { "https".to_string() } else { scheme };
    let authority = caps.get(2).map(|m| m.as_str()).unwrap_or("");
    let port_pos = authority.rfind(':');
    let mut host = authority.to_string();
    let mut port = String::new();
    if let Some(pos) = port_pos {
        let maybe_port = &authority[pos + 1..];
        if !maybe_port.is_empty() && maybe_port.bytes().all(|b| b.is_ascii_digit()) {
            host = authority[..pos].to_string();
            port = authority[pos..].to_string();
        }
    }
    if host == "*" {
        host = "example.com".to_string();
    } else if let Some(base) = host.strip_prefix("*.") {
        host = format!("www.{base}");
    }
    let mut path = caps
        .get(3)
        .map(|m| m.as_str())
        .unwrap_or("")
        .replace('*', "page");
    if !path.starts_with('/') {
        path = format!("/{path}");
    }
    format!("{scheme}://{host}{port}{path}")
}

pub struct TemplateOptions<'a> {
    pub template: &'a str,
    pub name: &'a str,
    pub namespace: Option<&'a str>,
    pub match_pattern: Option<&'a str>,
    pub entry: Option<&'a str>,
}

pub fn build_template(opts: &TemplateOptions) -> String {
    let template = if opts.template.is_empty() { DEFAULT_TEMPLATE } else { opts.template };
    let name = opts.name.trim();
    let namespace = opts.namespace.map(str::trim).unwrap_or("");
    let match_given = opts.match_pattern.map(str::trim).filter(|s| !s.is_empty());
    let entry_given = opts.entry.map(str::trim).filter(|s| !s.is_empty());
    let match_pattern = match_given.unwrap_or("https://example.com/*");
    let entry = match entry_given {
        Some(e) => e.to_string(),
        None => derive_entry(match_pattern),
    };
    let description = default_description(template);

    let mut meta: Vec<String> = vec![
        "// ==AgentScript==".to_string(),
        format!("// @name        {name}"),
    ];
    if namespace.is_empty() {
        meta.push("// 未设置 @namespace（可选；需要分组时在下方加一行 // @namespace 站点名）".to_string());
    } else {
        meta.push(format!("// @namespace   {namespace}"));
    }
    meta.push(format!("// @description {description}"));
    meta.push("// @version     0.1.0".to_string());
    meta.push(format!("// @match       {match_pattern}"));
    if match_given.is_none() {
        meta.push("// 未指定 --match：上面的 @match 是占位，替换为目标站点范围".to_string());
    }
    if entry_given.is_none() {
        meta.push("// 未指定 --entry：上面的 @entry 是按 @match 生成的占位入口，替换为真正要操作的页面".to_string());
    }
    meta.push(format!("// @entry       {entry}"));
    for line in extra_meta(template) {
        meta.push((*line).to_string());
    }
    if template == "write" {
        meta.push("// 若脚本自己用 fetch/XHR 发写请求，在这里声明 @methods（如 // @methods GET, POST）".to_string());
    }
    meta.push("// ==/AgentScript==".to_string());

    let placeholders = entry_placeholders(&entry);
    let properties = placeholders
        .iter()
        .map(|p| format!("\"{p}\": {{ \"type\": \"string\" }}"))
        .collect::<Vec<_>>()
        .join(", ");
    let required = placeholders
        .iter()
        .map(|p| format!("\"{p}\""))
        .collect::<Vec<_>>()
        .join(", ");
    let schema = template_schema(template)
        .replace("__PARAMS_PROPERTIES__", &properties)
        .replace("__PARAMS_REQUIRED__", &required);

    format!(
        "{}\n/* @schema\n{}\n*/\n{}\n",
        meta.join("\n"),
        schema,
        template_body(template)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derives_entry_from_match_patterns() {
        assert_eq!(derive_entry("https://example.com/*"), "https://example.com/page");
        assert_eq!(derive_entry("http://127.0.0.1:8787/items/*"), "http://127.0.0.1:8787/items/page");
        assert_eq!(derive_entry("https://*.example.com/a*"), "https://www.example.com/apage");
        assert_eq!(derive_entry("https://*/*"), "https://example.com/page");
    }

    #[test]
    fn placeholders_are_unique_in_order() {
        assert_eq!(entry_placeholders("https://e.com/{{b}}/{{a}}/{{b}}"), vec!["b", "a"]);
    }

    #[test]
    fn templates_match_shared_fixtures_from_core() {
        for tpl in ["read", "write", "visible", "spa"] {
            let got = build_template(&TemplateOptions {
                template: tpl,
                name: "demo",
                namespace: None,
                match_pattern: None,
                entry: None,
            });
            let want = match tpl {
                "read" => include_str!("../../../packages/core/test/fixtures/templates/read.agent.js"),
                "write" => include_str!("../../../packages/core/test/fixtures/templates/write.agent.js"),
                "visible" => include_str!("../../../packages/core/test/fixtures/templates/visible.agent.js"),
                _ => include_str!("../../../packages/core/test/fixtures/templates/spa.agent.js"),
            };
            assert_eq!(got, want, "模板 {tpl} 与 core 共享夹具不一致");
        }
        let custom = build_template(&TemplateOptions {
            template: "write",
            name: "save-note",
            namespace: Some("demo"),
            match_pattern: Some("http://127.0.0.1:8787/notes/*"),
            entry: Some("http://127.0.0.1:8787/notes/{{id}}"),
        });
        assert_eq!(
            custom,
            include_str!("../../../packages/core/test/fixtures/templates/custom.agent.js"),
            "带占位参数的自定义模板与共享夹具不一致"
        );
    }

    #[test]
    fn generated_templates_parse_and_have_no_warnings() {
        use crate::script::parse_script;
        use crate::warnings::script_warnings;
        for tpl in TEMPLATE_NAMES {
            let src = build_template(&TemplateOptions {
                template: tpl,
                name: "demo",
                namespace: None,
                match_pattern: None,
                entry: None,
            });
            let parsed = parse_script(&src).unwrap_or_else(|e| panic!("{tpl}: {e}"));
            let warnings = script_warnings(&src, &parsed);
            assert!(warnings.is_empty(), "{tpl} 模板不应产生警告：{warnings:?}");
        }
    }
}
