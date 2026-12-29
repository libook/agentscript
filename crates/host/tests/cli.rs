// 由 packages/host/test/cli.test.js 移植的 CLI 端到端测试（ADR-0022）：
// 通过真实二进制 + 独立端口/状态目录驱动整条链路，模拟扩展用真实 WebSocket 客户端。
mod common;

use agentscript::protocol::HOST_VERSION;
use common::{open_ws, sorted_keys, temp_dir, MockWs, EXT_ORIGIN};
use serde_json::{json, Value};
use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[derive(Clone)]
struct CliEnv {
    state_dir: PathBuf,
    port: u16,
}

impl CliEnv {
    fn new(state_dir: PathBuf, port: u16) -> Self {
        Self { state_dir, port }
    }
}

#[derive(Debug)]
struct CliResult {
    json: Value,
    code: i32,
    stderr: String,
}

fn free_port() -> u16 {
    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("申请空闲端口失败");
    let port = listener.local_addr().expect("读取本地地址失败").port();
    drop(listener);
    port
}

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("无法定位仓库根目录")
        .to_path_buf()
}

fn cli_cap() -> Value {
    json!({
        "name": "get-item",
        "description": "读取一个条目的标题与价格",
        "version": "1.0.0",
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

fn run_cli_sync(args: &[String], env: &CliEnv) -> CliResult {
    run_cli_with_cwd(args, env, None)
}

fn run_cli_with_cwd(args: &[String], env: &CliEnv, cwd: Option<&Path>) -> CliResult {
    let mut command = Command::new(env!("CARGO_BIN_EXE_agentscript"));
    command
        .args(args)
        .env("AGENTSCRIPT_STATE_DIR", &env.state_dir)
        .env("AGENTSCRIPT_PORT", env.port.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = cwd {
        command.current_dir(dir);
    }
    let mut child = command.spawn().expect("启动 CLI 失败");
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        match child.try_wait().expect("等待 CLI 失败") {
            Some(_) => break,
            None => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return CliResult {
                        json: json!({}),
                        code: -1,
                        stderr: format!("CLI 超时：{args:?}"),
                    };
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
    let output = child.wait_with_output().expect("读取 CLI 输出失败");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let json = serde_json::from_str(stdout.trim()).unwrap_or_else(|_| json!({}));
    CliResult {
        json,
        code: output.status.code().unwrap_or(-1),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    }
}

fn run_cli_with_stdin(args: &[String], env: &CliEnv, input: &str) -> CliResult {
    use std::io::Write;
    let mut child = Command::new(env!("CARGO_BIN_EXE_agentscript"))
        .args(args)
        .env("AGENTSCRIPT_STATE_DIR", &env.state_dir)
        .env("AGENTSCRIPT_PORT", env.port.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("启动 CLI 失败");
    {
        let mut stdin = child.stdin.take().expect("stdin 管道未打开");
        stdin.write_all(input.as_bytes()).expect("写入 stdin 失败");
    }
    let output = child.wait_with_output().expect("读取 CLI 输出失败");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let json = serde_json::from_str(stdout.trim()).unwrap_or_else(|_| json!({}));
    CliResult {
        json,
        code: output.status.code().unwrap_or(-1),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    }
}

async fn cli_owned(args: Vec<String>, env: CliEnv) -> CliResult {
    tokio::task::spawn_blocking(move || run_cli_sync(&args, &env))
        .await
        .expect("CLI 任务失败")
}

async fn cli(args: &[&str], env: &CliEnv) -> CliResult {
    cli_owned(args.iter().map(|s| s.to_string()).collect(), env.clone()).await
}

fn spawn_cli(args: &[&str], env: &CliEnv) -> tokio::task::JoinHandle<CliResult> {
    let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let env = env.clone();
    tokio::spawn(async move { cli_owned(args, env).await })
}

async fn cli_in(args: &[&str], env: &CliEnv, cwd: &Path) -> CliResult {
    let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let env = env.clone();
    let cwd = cwd.to_path_buf();
    tokio::task::spawn_blocking(move || run_cli_with_cwd(&args, &env, Some(&cwd)))
        .await
        .expect("CLI 任务失败")
}

fn token_from_pair_url(url: &str) -> String {
    let frag = url.split_once('#').map(|(_, f)| f).unwrap_or("");
    frag.strip_prefix("token=").unwrap_or(frag).to_string()
}

struct Paired {
    ws: MockWs,
    paired: Value,
    hello: Value,
}

async fn pair_executor(
    port: u16,
    token: &str,
    name: &str,
    browser: &str,
    caps: Vec<Value>,
    concurrency: u32,
    version: &str,
) -> Paired {
    let page = open_ws(port, &format!("http://127.0.0.1:{port}"))
        .await
        .expect("连接配对页失败");
    page.send(json!({"type": "pair", "token": token}));
    let confirmed = page.next().await;
    assert_eq!(confirmed["type"], "pair_confirmed");
    let ws = open_ws(port, EXT_ORIGIN).await.expect("连接执行器失败");
    ws.set_caps(caps.clone());
    ws.send(json!({"type": "pair", "token": token, "browser": browser, "name": name}));
    let paired = ws.next().await;
    assert_eq!(paired["type"], "paired", "配对失败：{paired}");
    ws.send(json!({
        "type": "hello",
        "credential": paired["credential"],
        "version": version,
        "capabilities": caps,
        "concurrency": concurrency
    }));
    let hello = ws.next().await;
    page.close().await;
    Paired { ws, paired, hello }
}

fn kill_pid(pid: u32) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(unix)]
    {
        let _ = Command::new("kill").args(["-9", &pid.to_string()]).status();
    }
}

fn cleanup(env: &CliEnv) {
    // 连续读几次 pid：stop 之后 list 重新拉起的守护进程可能稍晚才写 daemon.pid。
    for _ in 0..3 {
        let pid_file = env.state_dir.join("daemon.pid");
        let Ok(text) = fs::read_to_string(&pid_file) else { break };
        let Ok(pid) = text.trim().parse::<u32>() else { break };
        kill_pid(pid);
        std::thread::sleep(Duration::from_millis(120));
    }
    let _ = fs::remove_dir_all(&env.state_dir);
}

#[tokio::test]
async fn validate_reports_parse_errors_without_starting_host() {
    let state_dir = temp_dir("agentscript-validate");
    let scripts = temp_dir("agentscript-scripts");
    let env = CliEnv::new(state_dir.clone(), free_port());

    // 合法脚本：退出 0，输出标识与契约（不回显脚本体）
    let good = workspace_root().join("examples").join("get-item.agent.js");
    let ok = cli(&["validate", good.to_str().unwrap()], &env).await;
    assert_eq!(ok.code, 0, "{}", ok.json);
    assert_eq!(ok.json["ok"], true);
    assert_eq!(ok.json["result"]["id"], "agentscript-examples/get-item");
    assert_eq!(ok.json["result"]["matches"], json!(["http://127.0.0.1/*"]));
    assert_eq!(ok.json["result"]["excludes"], json!([]));
    assert_eq!(ok.json["result"]["methods"], json!(["GET", "HEAD"]), "未声明 @methods 时默认只读");
    assert_eq!(ok.json["result"]["contract"]["params"]["required"][0], "id");
    assert!(!ok.json["result"].as_object().unwrap().contains_key("body"));

    // 不合法的端口：退出 1，错误码与行号来自 core 的解析器
    let bad_file = scripts.join("bad.agent.js");
    fs::write(
        &bad_file,
        [
            "// ==AgentScript==",
            "// @name bad",
            "// @match http://127.0.0.1:99999/*",
            "// @entry http://127.0.0.1:8787/x",
            "// ==/AgentScript==",
            "/* @schema {\"params\":{\"type\":\"object\"}} */",
            "async () => ({})",
        ]
        .join("\n"),
    )
    .unwrap();
    let bad = cli(&["validate", bad_file.to_str().unwrap()], &env).await;
    assert_eq!(bad.code, 1, "{}", bad.json);
    assert_eq!(bad.json["ok"], false);
    assert_eq!(bad.json["error"]["code"], "PARSE_BAD_MATCH_PORT");
    assert_eq!(bad.json["error"]["line"], 3);

    // 文件读不到：系统错误（退出 2）；缺参数也是
    let missing_path = scripts.join("nope.agent.js");
    let missing = cli(&["validate", missing_path.to_str().unwrap()], &env).await;
    assert_eq!(missing.code, 2, "{}", missing.json);
    assert_eq!(missing.json["error"]["code"], "SYSTEM");
    let no_arg = cli(&["validate"], &env).await;
    assert_eq!(no_arg.code, 2, "{}", no_arg.json);

    // 校验只是读文件：不该留下宿主进程或状态目录
    assert!(!state_dir.join("daemon.pid").exists());
    assert_eq!(ok.stderr, "");
    let _ = fs::remove_dir_all(&state_dir);
    let _ = fs::remove_dir_all(&scripts);
}

#[tokio::test]
async fn new_generates_templates_that_validate_and_never_overwrite() {
    let state_dir = temp_dir("agentscript-new-state");
    let work = temp_dir("agentscript-new-work");
    let env = CliEnv::new(state_dir.clone(), free_port());

    // 四个模板都能直接生成并通过 validate：单 JSON 输出、stderr 干净、无警告、占位有标注
    for template in ["read", "write", "visible", "spa"] {
        let name = format!("demo-{template}");
        let created = cli_in(&["new", &name, "--template", template], &env, &work).await;
        assert_eq!(created.code, 0, "{template}: {}", created.json);
        assert_eq!(created.stderr, "", "CLI 不应向 stderr 输出任何内容");
        assert_eq!(created.json["ok"], true);
        assert_eq!(created.json["result"]["template"], template);
        assert_eq!(created.json["result"]["name"], name);
        assert_eq!(created.json["result"]["namespace"], Value::Null);
        assert_eq!(created.json["result"]["id"], format!("/{name}"));
        assert_eq!(created.json["result"]["matches"], json!(["https://example.com/*"]));
        assert_eq!(created.json["result"]["entry"], "https://example.com/page");
        assert_eq!(created.json["result"]["warnings"], json!([]));
        assert_eq!(created.json["result"]["file"], format!("{name}.agent.js"));

        let path = work.join(format!("{name}.agent.js"));
        let source = fs::read_to_string(&path).expect("生成的文件应存在");
        assert!(source.contains("未设置 @namespace"), "{template} 缺少占位提示");
        assert!(source.contains("未指定 --match"), "{template} 缺少占位提示");
        assert!(source.contains("未指定 --entry"), "{template} 缺少占位提示");

        let validated = cli(&["validate", path.to_str().unwrap()], &env).await;
        assert_eq!(validated.code, 0, "{template}: {}", validated.json);
        assert_eq!(validated.json["ok"], true);
        assert_eq!(validated.json["result"]["warnings"], json!([]));
        assert!(
            !validated.json["result"].as_object().unwrap().contains_key("urlCheck"),
            "未传 --url 时不应有 urlCheck"
        );
    }

    // 默认模板是 read
    let default_read = cli_in(&["new", "default-demo"], &env, &work).await;
    assert_eq!(default_read.code, 0, "{}", default_read.json);
    assert_eq!(default_read.json["result"]["template"], "read");

    // 显式参数：namespace / match / entry 占位参数会进入 schema 的 required，且不再写占位提示
    let custom = cli_in(
        &[
            "new",
            "notes-save",
            "--template",
            "write",
            "--namespace",
            "demo",
            "--match",
            "http://127.0.0.1:8787/notes/*",
            "--entry",
            "http://127.0.0.1:8787/notes/{{id}}",
        ],
        &env,
        &work,
    )
    .await;
    assert_eq!(custom.code, 0, "{}", custom.json);
    assert_eq!(custom.json["result"]["id"], "demo/notes-save");
    assert_eq!(custom.json["result"]["namespace"], "demo");
    assert_eq!(custom.json["result"]["matches"], json!(["http://127.0.0.1:8787/notes/*"]));
    assert_eq!(custom.json["result"]["entry"], "http://127.0.0.1:8787/notes/{{id}}");
    assert_eq!(custom.json["result"]["warnings"], json!([]));
    let custom_path = work.join("notes-save.agent.js");
    let custom_source = fs::read_to_string(&custom_path).expect("自定义模板文件应存在");
    assert!(!custom_source.contains("未指定 --match"));
    assert!(!custom_source.contains("未设置 @namespace"));
    let custom_validated = cli(&["validate", custom_path.to_str().unwrap()], &env).await;
    assert_eq!(custom_validated.code, 0, "{}", custom_validated.json);
    assert_eq!(
        custom_validated.json["result"]["contract"]["params"]["required"],
        json!(["id"])
    );

    // 已存在不覆盖：退出 2，文件内容保持不变
    let again = cli_in(&["new", "notes-save", "--template", "read"], &env, &work).await;
    assert_eq!(again.code, 2, "{}", again.json);
    assert_eq!(again.json["error"]["code"], "SYSTEM");
    assert_eq!(fs::read_to_string(&custom_path).unwrap(), custom_source);

    // 未知模板与非法脚本名都是参数错误（退出 1），且不落文件
    let bad_template = cli_in(&["new", "whatever", "--template", "nope"], &env, &work).await;
    assert_eq!(bad_template.code, 1, "{}", bad_template.json);
    assert_eq!(bad_template.json["error"]["code"], "INVALID_PARAMS");
    assert!(!work.join("whatever.agent.js").exists());
    let traversal = cli_in(&["new", "../escape"], &env, &work).await;
    assert_eq!(traversal.code, 1, "{}", traversal.json);
    assert_eq!(traversal.json["error"]["code"], "INVALID_PARAMS");
    assert!(!work.parent().unwrap().join("escape.agent.js").exists());
    let spaced = cli_in(&["new", "has space"], &env, &work).await;
    assert_eq!(spaced.code, 1, "{}", spaced.json);
    assert_eq!(spaced.json["error"]["code"], "INVALID_PARAMS");
    let no_name = cli_in(&["new"], &env, &work).await;
    assert_eq!(no_name.code, 2, "{}", no_name.json);

    // 脚手架只是写当前目录：不该拉起宿主
    assert!(!state_dir.join("daemon.pid").exists(), "new 不得拉起宿主");
    let _ = fs::remove_dir_all(&state_dir);
    let _ = fs::remove_dir_all(&work);
}

#[tokio::test]
async fn validate_url_reports_match_exclude_and_invalid_params() {
    let state_dir = temp_dir("agentscript-validate-url-state");
    let work = temp_dir("agentscript-validate-url-work");
    let env = CliEnv::new(state_dir.clone(), free_port());

    // 带 @match + @exclude 的脚本
    let excluded_file = work.join("excluded.agent.js");
    fs::write(
        &excluded_file,
        [
            "// ==AgentScript==",
            "// @name        excluded-demo",
            "// @description 验证 url 命中与 exclude 排除规则的脚本",
            "// @version     1.0.0",
            "// @match       https://example.com/*",
            "// @exclude     https://example.com/private/*",
            "// @entry       https://example.com/page",
            "// ==/AgentScript==",
            "/* @schema",
            "{",
            "  \"params\": { \"type\": \"object\", \"properties\": {}, \"required\": [], \"additionalProperties\": false },",
            "  \"returns\": null",
            "}",
            "*/",
            "({ assertCompatible() { return true; }, async run() { return { ok: true }; } })",
        ]
        .join("\n"),
    )
    .unwrap();
    let file = excluded_file.to_str().unwrap();

    // 命中：退出 0，urlCheck 标出命中的模式和未排除
    let hit = cli(&["validate", file, "--url", "https://example.com/page/1"], &env).await;
    assert_eq!(hit.code, 0, "{}", hit.json);
    assert_eq!(
        hit.json["result"]["urlCheck"],
        json!({
            "url": "https://example.com/page/1",
            "matched": true,
            "matchedPattern": "https://example.com/*",
            "excluded": false,
        })
    );
    assert!(hit.json["result"]["warnings"].is_array());

    // 未命中任何 @match：URL_NOT_MATCHED，退出 1，带可据以修改模式的细节
    let miss = cli(&["validate", file, "--url", "https://other.test/page/1"], &env).await;
    assert_eq!(miss.code, 1, "{}", miss.json);
    assert_eq!(miss.json["ok"], false);
    assert_eq!(miss.json["error"]["code"], "URL_NOT_MATCHED");
    assert_eq!(miss.json["error"]["url"], "https://other.test/page/1");
    assert_eq!(miss.json["error"]["matchedPattern"], Value::Null);
    assert_eq!(miss.json["error"]["excludedPattern"], Value::Null);
    assert_eq!(miss.json["error"]["matchPatterns"], json!(["https://example.com/*"]));
    assert_eq!(miss.json["error"]["excludePatterns"], json!(["https://example.com/private/*"]));
    assert!(miss.json["error"]["message"].as_str().unwrap().contains("未命中"));

    // 命中 @match 但被 @exclude 排除：同样是 URL_NOT_MATCHED，并给出两个模式
    let excluded = cli(&["validate", file, "--url", "https://example.com/private/secret"], &env).await;
    assert_eq!(excluded.code, 1, "{}", excluded.json);
    assert_eq!(excluded.json["error"]["code"], "URL_NOT_MATCHED");
    assert_eq!(excluded.json["error"]["matchedPattern"], "https://example.com/*");
    assert_eq!(excluded.json["error"]["excludedPattern"], "https://example.com/private/*");
    assert!(excluded.json["error"]["message"].as_str().unwrap().contains("@exclude"));

    // 非法 URL / 缺值都是参数错误（退出 1），不是 URL_NOT_MATCHED
    for bad in ["not-a-url", "ftp://example.com/x", "https://"] {
        let res = cli(&["validate", file, "--url", bad], &env).await;
        assert_eq!(res.code, 1, "{bad}: {}", res.json);
        assert_eq!(res.json["error"]["code"], "INVALID_PARAMS", "{bad}: {}", res.json);
    }
    let no_value = cli(&["validate", file, "--url"], &env).await;
    assert_eq!(no_value.code, 1, "{}", no_value.json);
    assert_eq!(no_value.json["error"]["code"], "INVALID_PARAMS");

    // 只是读文件与比对模式：不拉起宿主
    assert!(!state_dir.join("daemon.pid").exists(), "validate --url 不得拉起宿主");
    let _ = fs::remove_dir_all(&state_dir);
    let _ = fs::remove_dir_all(&work);
}

#[tokio::test]
async fn cli_full_flow_autostart_pair_list_run() {
    let state_dir = temp_dir("agentscript-test");
    let port = free_port();
    let env = CliEnv::new(state_dir.clone(), port);
    let cap = cli_cap();

    // status 不拉起宿主（观察不该有副作用）：这里是 HOST_NOT_RUNNING，而不是悄悄起一个
    let cold = cli(&["status"], &env).await;
    assert_eq!(cold.code, 1, "{}", cold.json);
    assert_eq!(cold.json["error"]["code"], "HOST_NOT_RUNNING");
    assert!(!state_dir.join("daemon.pid").exists(), "status 不得拉起宿主");

    // list 拉起宿主（stderr 必须干净）
    let st = cli(&["list"], &env).await;
    assert_eq!(st.code, 0, "{}", st.json);
    assert_eq!(st.json["result"], json!([]));
    assert_eq!(st.stderr, "", "CLI 不应向 stderr 输出任何内容");

    // pair 生成链接
    let pair = cli(&["pair"], &env).await;
    assert_eq!(pair.code, 0, "{}", pair.json);
    let url = pair.json["result"]["url"].as_str().expect("pair 缺少 url");
    let token = token_from_pair_url(url);
    assert!(!token.is_empty());

    // 模拟用户页面确认 + 扩展认领 + hello
    let p = pair_executor(port, &token, "chrome", "chrome", vec![cap.clone()], 4, HOST_VERSION).await;
    assert_eq!(p.paired["hostVersion"], HOST_VERSION);
    assert_eq!(p.hello["type"], "hello_ok", "握手失败：{}", p.hello);

    // status 列出扩展版本与兼容状态（ADR-0019）
    let status = cli(&["status"], &env).await;
    assert_eq!(status.code, 0, "{}", status.json);
    let st_list = status.json["result"].as_array().expect("status result 不是数组");
    assert_eq!(st_list.len(), 1);
    assert_eq!(st_list[0]["extensionVersion"], HOST_VERSION);
    assert_eq!(st_list[0]["compatible"], true);
    assert_eq!(st_list[0]["incompatibleReason"], Value::Null);

    // list：默认只给判断所需的最小信息（ADR-0014）
    let list = cli(&["list"], &env).await;
    assert_eq!(list.code, 0, "{}", list.json);
    assert_eq!(
        list.json["result"],
        json!([{"id": "/get-item", "description": "读取一个条目的标题与价格"}])
    );

    // 搜索：多词 AND，命中 id 或描述；不命中的空数组不是错误
    let hit_title = cli(&["list", "条目的标题"], &env).await;
    assert_eq!(hit_title.json["result"].as_array().unwrap().len(), 1);
    let hit_both = cli(&["list", "get-item", "价格"], &env).await;
    assert_eq!(hit_both.json["result"].as_array().unwrap().len(), 1);
    let miss = cli(&["list", "get-item", "无关词"], &env).await;
    assert_eq!(miss.json["result"], json!([]));

    // --full：字段与 describe 的成功项一致，且不含站点匹配（那是执行器与审批者的字段）
    let full_res = cli(&["list", "--full"], &env).await;
    assert_eq!(full_res.code, 0, "{}", full_res.json);
    let full = full_res.json["result"][0].clone();
    assert_eq!(
        sorted_keys(&full),
        vec!["contract", "description", "entry", "id", "timeoutSeconds", "version", "visible"]
    );
    assert_eq!(full["id"], "/get-item");

    // describe：逐项返回，打错的那个不影响另一个，整体仍算命令成功（退出码 0）
    let desc = cli(&["describe", "/get-item", "nope"], &env).await;
    assert_eq!(desc.code, 0, "{}", desc.json);
    assert_eq!(desc.json["ok"], true);
    let mut expected = serde_json::Map::new();
    expected.insert("ok".into(), json!(true));
    for (k, v) in full.as_object().unwrap() {
        expected.insert(k.clone(), v.clone());
    }
    assert_eq!(desc.json["result"][0], Value::Object(expected));
    assert_eq!(desc.json["result"][1]["ok"], false);
    assert_eq!(desc.json["result"][1]["error"]["code"], "CAPABILITY_NOT_FOUND");

    // run（异步回结果）
    let run_p = spawn_cli(&["run", "get-item", "--params", "{\"id\":\"a1\"}"], &env);
    let invoke = p.ws.next().await;
    assert_eq!(invoke["type"], "invoke");
    p.ws.send(json!({"type": "result", "id": invoke["id"], "result": {"title": "T"}}));
    let run = run_p.await.unwrap();
    assert_eq!(run.code, 0, "{}", run.json);
    assert_eq!(run.json, json!({"ok": true, "result": {"title": "T"}}));

    // 参数非法 JSON → INVALID_PARAMS 退出码 1
    let bad = cli(&["run", "get-item", "--params", "{oops"], &env).await;
    assert_eq!(bad.code, 1, "{}", bad.json);
    assert_eq!(bad.json["error"]["code"], "INVALID_PARAMS");

    // 能力不存在 → 退出码 1
    let missing = cli(&["run", "nope"], &env).await;
    assert_eq!(missing.code, 1, "{}", missing.json);
    assert_eq!(missing.json["error"]["code"], "CAPABILITY_NOT_FOUND");

    // 未知命令 → 退出码 2
    let unknown = cli(&["nope"], &env).await;
    assert_eq!(unknown.code, 2, "{}", unknown.json);
    assert_eq!(unknown.json["error"]["code"], "SYSTEM");

    // 版本不兼容（ADR-0019）：第二个执行器以不兼容版本握手 → 被记录但不进在线队列
    let pair2 = cli(&["pair"], &env).await;
    assert_eq!(pair2.code, 0, "{}", pair2.json);
    let token2 = token_from_pair_url(pair2.json["result"]["url"].as_str().unwrap());
    let v = agentscript::protocol::parse_version(HOST_VERSION).unwrap();
    let bad_version = format!("{}.{}.0", v.major, v.minor + 1);
    let p2 = pair_executor(port, &token2, "firefox", "firefox", vec![cap.clone()], 4, &bad_version).await;
    assert_eq!(p2.hello["type"], "incompatible", "{}", p2.hello);
    assert_eq!(p2.hello["hostVersion"], HOST_VERSION);
    assert_eq!(p2.hello["extensionVersion"], bad_version);
    p2.ws.close().await;

    // status 如实列出不兼容执行器与原因
    let st2 = cli(&["status"], &env).await;
    assert_eq!(st2.code, 0, "{}", st2.json);
    let firefox = st2.json["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["name"] == "firefox")
        .expect("status 缺少 firefox")
        .clone();
    assert_eq!(firefox["online"], false);
    assert_eq!(firefox["compatible"], false);
    assert_eq!(firefox["extensionVersion"], bad_version);
    assert!(
        firefox["incompatibleReason"].as_str().unwrap().contains("主版本和次版本一致"),
        "原因文案不对：{firefox}"
    );

    // 仍有兼容的 chrome：list 照常成功
    let list_still = cli(&["list"], &env).await;
    assert_eq!(list_still.code, 0, "{}", list_still.json);
    assert_eq!(list_still.json["result"].as_array().unwrap().len(), 1);

    // 明确点名不兼容执行器：退出码 1 + EXECUTOR_INCOMPATIBLE
    let targeted = cli(
        &["run", "get-item", "--params", "{\"id\":\"x\"}", "--browser", "firefox"],
        &env,
    )
    .await;
    assert_eq!(targeted.code, 1, "{}", targeted.json);
    assert_eq!(targeted.json["ok"], false);
    assert_eq!(targeted.json["error"]["code"], "EXECUTOR_INCOMPATIBLE");
    assert!(targeted.json["error"]["message"].as_str().unwrap().contains("主版本和次版本一致"));

    // unpair：名字打错是能力错误（退出码 1），不是系统故障
    let un_missing = cli(&["unpair", "nosuch"], &env).await;
    assert_eq!(un_missing.code, 1, "{}", un_missing.json);
    assert_eq!(un_missing.json["error"]["code"], "EXECUTOR_NOT_FOUND");
    assert!(un_missing.json["error"]["message"].as_str().unwrap().contains("chrome"));

    // unpair
    let un = cli(&["unpair", "chrome"], &env).await;
    assert_eq!(un.code, 0, "{}", un.json);
    assert_eq!(un.stderr, "");
    p.ws.close().await;

    // stop：优雅退出，且此后 status 不会把它叫回来（观察无副作用）
    let stop = cli(&["stop"], &env).await;
    assert_eq!(stop.code, 0, "{}", stop.json);
    assert_eq!(stop.json["result"]["stopped"], true);
    let mut after = None;
    let deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < deadline {
        let r = cli(&["status"], &env).await;
        if r.code == 1 {
            after = Some(r);
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let after = after.expect("stop 之后 status 必须进入 HOST_NOT_RUNNING");
    assert_eq!(after.json["error"]["code"], "HOST_NOT_RUNNING", "{}", after.json);
    assert_eq!(after.stderr, "");

    // 幂等：已经停了再 stop 一次，退出码 0
    let stop_again = cli(&["stop"], &env).await;
    assert_eq!(stop_again.code, 0, "{}", stop_again.json);
    assert_eq!(stop_again.json["result"]["stopped"], false);

    // 下一次实际调用照常拉起（stop 是退出，不是关机）
    let relist = cli(&["list"], &env).await;
    assert_eq!(relist.code, 0, "{}", relist.json);
    assert_eq!(relist.json["result"], json!([]));

    cleanup(&env);
}

#[tokio::test]
async fn tasks_cancel_and_cancel_queued_do_not_autostart_with_per_item_semantics() {
    let state_dir = temp_dir("agentscript-tasks");
    let port = free_port();
    let env = CliEnv::new(state_dir.clone(), port);
    let cap = cli_cap();

    // 观察/取消类命令不拉起宿主：宿主没运行时报 HOST_NOT_RUNNING（退出码 1），不留 daemon.pid
    let cold_tasks = cli(&["tasks"], &env).await;
    assert_eq!(cold_tasks.code, 1, "{}", cold_tasks.json);
    assert_eq!(cold_tasks.json["error"]["code"], "HOST_NOT_RUNNING");
    let cold_cancel = cli(&["cancel", "some-id"], &env).await;
    assert_eq!(cold_cancel.code, 1, "{}", cold_cancel.json);
    assert_eq!(cold_cancel.json["error"]["code"], "HOST_NOT_RUNNING");
    let cold_queued = cli(&["cancel", "--queued"], &env).await;
    assert_eq!(cold_queued.code, 1, "{}", cold_queued.json);
    assert_eq!(cold_queued.json["error"]["code"], "HOST_NOT_RUNNING");
    let usage = cli(&["cancel"], &env).await;
    assert_eq!(usage.code, 2, "{}", usage.json);
    assert_eq!(usage.json["error"]["code"], "SYSTEM");
    assert!(!state_dir.join("daemon.pid").exists(), "tasks/cancel 不得拉起宿主");

    // 拉起宿主并接入一个 concurrency=1 的模拟执行器
    assert_eq!(cli(&["list"], &env).await.code, 0);
    let pair = cli(&["pair"], &env).await;
    assert_eq!(pair.code, 0, "{}", pair.json);
    let token = token_from_pair_url(pair.json["result"]["url"].as_str().unwrap());
    let p = pair_executor(port, &token, "chrome", "chrome", vec![cap.clone()], 1, HOST_VERSION).await;
    assert!(p.paired["hostSessionId"].is_string(), "配对响应缺少 hostSessionId");
    assert_eq!(p.hello["type"], "hello_ok", "握手失败：{}", p.hello);
    assert_eq!(p.hello["hostSessionId"], p.paired["hostSessionId"]);

    // 两个调用：第一个执行中，第二个排队
    let run1_p = spawn_cli(&["run", "get-item", "--params", "{\"id\":\"1\"}"], &env);
    let inv1 = p.ws.next().await;
    assert_eq!(inv1["type"], "invoke");
    let run2_p = spawn_cli(&["run", "get-item", "--params", "{\"id\":\"2\"}"], &env);
    tokio::time::sleep(Duration::from_millis(150)).await;

    let tasks = cli(&["tasks"], &env).await;
    assert_eq!(tasks.code, 0, "{}", tasks.json);
    let rows = tasks.json["result"].as_array().expect("tasks result 不是数组");
    assert_eq!(rows.len(), 2);
    let running = &rows[0];
    let queued = &rows[1];
    assert_eq!(running["id"], inv1["id"]);
    assert_eq!(running["state"], "running");
    assert_eq!(running["capability"], "/get-item");
    assert_eq!(running["executor"], "chrome");
    assert!(running["queuedAt"].is_number());
    assert!(running["startedAt"].is_number());
    assert_eq!(queued["state"], "queued");
    assert!(queued["queuedAt"].is_number());
    assert!(queued.get("startedAt").is_none(), "排队中的调用不应有 startedAt");
    assert!(running.get("params").is_none(), "任务列表不应暴露 params");

    let tasks_chrome = cli(&["tasks", "--browser", "chrome"], &env).await;
    assert_eq!(tasks_chrome.json["result"].as_array().unwrap().len(), 2);
    let tasks_firefox = cli(&["tasks", "--browser", "firefox"], &env).await;
    assert_eq!(tasks_firefox.json["result"], json!([]));

    // 清空排队：只取消未派发的第二个调用
    let cleared = cli(&["cancel", "--queued"], &env).await;
    assert_eq!(cleared.code, 0, "{}", cleared.json);
    assert_eq!(
        cleared.json,
        json!({"ok": true, "result": {"cancelled": 1, "ids": [queued["id"]]}})
    );
    let run2 = run2_p.await.unwrap();
    assert_eq!(run2.code, 1, "{}", run2.json);
    assert_eq!(run2.json["error"]["code"], "INVOCATION_CANCELLED");
    assert!(run2.json["error"]["message"].as_str().unwrap().contains("未执行"));

    let tasks_after_clear = cli(&["tasks"], &env).await;
    assert_eq!(tasks_after_clear.json["result"].as_array().unwrap().len(), 1);

    // 取消执行中：宿主发 cancel；模拟执行器以 INVOCATION_CANCELLED 结算
    let inv1_id = inv1["id"].as_str().unwrap().to_string();
    let cancel_p = spawn_cli(&["cancel", &inv1_id, "bogus-id"], &env);
    let cancel_msg = p.ws.next().await;
    assert_eq!(cancel_msg["type"], "cancel");
    assert_eq!(cancel_msg["id"], inv1["id"]);
    assert_eq!(cancel_msg["reason"], "cancelled");
    p.ws.send(json!({
        "type": "invoke_error",
        "id": inv1["id"],
        "code": "INVOCATION_CANCELLED",
        "message": "调用执行中被取消：临时页面已强制关闭"
    }));
    let cancel = cancel_p.await.unwrap();
    assert_eq!(cancel.code, 0, "{}", cancel.json);
    assert_eq!(
        cancel.json,
        json!({
            "ok": true,
            "result": [
                {"id": inv1["id"], "cancelled": true},
                {"id": "bogus-id", "cancelled": false, "reason": "not_found"}
            ]
        })
    );

    let run1 = run1_p.await.unwrap();
    assert_eq!(run1.code, 1, "{}", run1.json);
    assert_eq!(run1.json["error"]["code"], "INVOCATION_CANCELLED");

    let tasks_end = cli(&["tasks"], &env).await;
    assert_eq!(tasks_end.json["result"], json!([]));

    let stop = cli(&["stop"], &env).await;
    assert_eq!(stop.code, 0, "{}", stop.json);
    p.ws.close().await;

    cleanup(&env);
}

#[tokio::test]
async fn source_command_returns_installed_script_and_supports_line_ranges() {
    let state_dir = temp_dir("agentscript-source");
    let port = free_port();
    let env = CliEnv::new(state_dir.clone(), port);
    let cap = cli_cap();

    // source 是实际命令：宿主没起时自动拉起
    assert_eq!(cli(&["list"], &env).await.code, 0);
    let pair = cli(&["pair"], &env).await;
    assert_eq!(pair.code, 0, "{}", pair.json);
    let token = token_from_pair_url(pair.json["result"]["url"].as_str().unwrap());
    let p = pair_executor(port, &token, "chrome", "chrome", vec![cap.clone()], 4, HOST_VERSION).await;
    assert_eq!(p.hello["type"], "hello_ok", "握手失败：{}", p.hello);

    let source = "line1\nSECRET_SOURCE_MARKER\nline3\nline4";
    let sha = "b".repeat(64);
    let reply = |request_id: &Value| {
        json!({
            "type": "source",
            "requestId": request_id,
            "ok": true,
            "id": "/get-item",
            "version": "1.0.0",
            "installedAt": "2026-12-26T00:00:00.000Z",
            "enabled": true,
            "length": source.len(),
            "sha256": sha,
            "source": source,
        })
    };

    // 默认返回完整原文与元信息（单行 JSON、stdout 干净）
    let p_src = spawn_cli(&["source", "get-item"], &env);
    let q = p.ws.next().await;
    assert_eq!(q["type"], "query_source", "{q}");
    assert_eq!(q["id"], "/get-item");
    p.ws.send(reply(&q["requestId"]));
    let res = p_src.await.unwrap();
    assert_eq!(res.code, 0, "{}", res.json);
    assert_eq!(res.stderr, "");
    assert_eq!(res.json["ok"], true);
    let result = res.json["result"].as_object().expect("result 不是对象");
    assert_eq!(result.len(), 7, "字段应恰为 id/version/installedAt/enabled/length/sha256/source：{result:?}");
    assert_eq!(res.json["result"]["id"], "/get-item");
    assert_eq!(res.json["result"]["version"], "1.0.0");
    assert_eq!(res.json["result"]["installedAt"], "2026-12-26T00:00:00.000Z");
    assert_eq!(res.json["result"]["enabled"], true);
    assert_eq!(res.json["result"]["length"], source.len());
    assert_eq!(res.json["result"]["sha256"], sha);
    assert_eq!(res.json["result"]["source"], source);

    // --lines 2-3：只回片段，仍给完整源码的 length/sha256 与生效范围
    let p_src = spawn_cli(&["source", "get-item", "--lines", "2-3"], &env);
    let q = p.ws.next().await;
    assert_eq!(q["type"], "query_source");
    p.ws.send(reply(&q["requestId"]));
    let lined = p_src.await.unwrap();
    assert_eq!(lined.code, 0, "{}", lined.json);
    assert_eq!(lined.json["result"]["source"], "SECRET_SOURCE_MARKER\nline3");
    assert_eq!(lined.json["result"]["length"], source.len());
    assert_eq!(lined.json["result"]["sha256"], sha);
    assert_eq!(lined.json["result"]["lineRange"], json!({"from": 2, "to": 3, "totalLines": 4}));

    // --browser 指定执行器
    let p_src = spawn_cli(&["source", "get-item", "--browser", "chrome"], &env);
    let q = p.ws.next().await;
    assert_eq!(q["type"], "query_source");
    p.ws.send(reply(&q["requestId"]));
    assert_eq!(p_src.await.unwrap().code, 0);

    // 行范围超出总行数：执行器回包后以 INVALID_PARAMS 失败（退出码 1）
    let p_src = spawn_cli(&["source", "get-item", "--lines", "9-10"], &env);
    let q = p.ws.next().await;
    assert_eq!(q["type"], "query_source");
    p.ws.send(reply(&q["requestId"]));
    let out_of_range = p_src.await.unwrap();
    assert_eq!(out_of_range.code, 1, "{}", out_of_range.json);
    assert_eq!(out_of_range.json["error"]["code"], "INVALID_PARAMS");

    // 格式错误的 --lines：不发查询，直接 INVALID_PARAMS（退出码 1）
    for bad in [vec!["source", "get-item", "--lines", "0-1"], vec!["source", "get-item", "--lines", "abc"], vec!["source", "get-item", "--lines"]] {
        let r = cli(&bad, &env).await;
        assert_eq!(r.code, 1, "{bad:?} → {}", r.json);
        assert_eq!(r.json["error"]["code"], "INVALID_PARAMS", "{bad:?}");
    }

    // 不存在 / 未配对的浏览器 / 缺参数
    let missing = cli(&["source", "nope"], &env).await;
    assert_eq!(missing.code, 1, "{}", missing.json);
    assert_eq!(missing.json["error"]["code"], "CAPABILITY_NOT_FOUND");
    let unknown_browser = cli(&["source", "get-item", "--browser", "safari"], &env).await;
    assert_eq!(unknown_browser.code, 1, "{}", unknown_browser.json);
    assert_eq!(unknown_browser.json["error"]["code"], "EXECUTOR_NOT_FOUND");
    let usage = cli(&["source"], &env).await;
    assert_eq!(usage.code, 2, "{}", usage.json);
    assert_eq!(usage.json["error"]["code"], "SYSTEM");

    // 只读：源码不进 daemon 日志、不写状态目录里的任何文件
    let log = fs::read_to_string(state_dir.join("daemon.log")).unwrap_or_default();
    assert!(!log.contains("SECRET_SOURCE_MARKER"), "源码不得写进 daemon.log");
    for entry in fs::read_dir(&state_dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_file() {
            let content = fs::read(&path).unwrap_or_default();
            assert!(
                !String::from_utf8_lossy(&content).contains("SECRET_SOURCE_MARKER"),
                "源码不得落盘：{}",
                path.display()
            );
        }
    }

    p.ws.close().await;
    cleanup(&env);
}

#[tokio::test]
async fn install_prefills_approval_card_and_rejects_unparsable_files_without_host() {
    let state_dir = temp_dir("agentscript-install");
    let scripts = temp_dir("agentscript-install-scripts");
    let port = free_port();
    let env = CliEnv::new(state_dir.clone(), port);
    let good = workspace_root().join("examples").join("get-item.agent.js");
    let good_str = good.to_str().unwrap().to_string();
    let source_text = fs::read_to_string(&good).unwrap();

    // 1) 宿主解析失败：直接返回错误码与行号，不拉起宿主（也就不开卡）
    let bad_file = scripts.join("bad.agent.js");
    fs::write(
        &bad_file,
        [
            "// ==AgentScript==",
            "// @name bad",
            "// @match http://127.0.0.1:99999/*",
            "// @entry http://127.0.0.1:8787/x",
            "// ==/AgentScript==",
            "/* @schema {\"params\":{\"type\":\"object\"}} */",
            "async () => ({})",
        ]
        .join("\n"),
    )
    .unwrap();
    let bad = cli(&["install", bad_file.to_str().unwrap()], &env).await;
    assert_eq!(bad.code, 1, "{}", bad.json);
    assert_eq!(bad.json["ok"], false);
    assert_eq!(bad.json["error"]["code"], "PARSE_BAD_MATCH_PORT");
    assert_eq!(bad.json["error"]["line"], 3);
    assert!(!state_dir.join("daemon.pid").exists(), "解析失败不应拉起宿主或发送安装请求");

    // 读不到文件 / 缺参数：系统错误（退出 2）
    let missing_path = scripts.join("nope.agent.js");
    let missing = cli(&["install", missing_path.to_str().unwrap()], &env).await;
    assert_eq!(missing.code, 2, "{}", missing.json);
    assert_eq!(missing.json["error"]["code"], "SYSTEM");
    let no_arg = cli(&["install"], &env).await;
    assert_eq!(no_arg.code, 2, "{}", no_arg.json);

    // 2) 合法脚本但还没有执行器：EXECUTOR_OFFLINE + 配对指引（退出 1）
    let offline = cli(&["install", &good_str], &env).await;
    assert_eq!(offline.code, 1, "{}", offline.json);
    assert_eq!(offline.json["error"]["code"], "EXECUTOR_OFFLINE");
    assert!(offline.json["error"]["message"].as_str().unwrap().contains("agentscript pair"), "{}", offline.json);
    assert_eq!(offline.stderr, "", "CLI 不应向 stderr 输出任何内容");

    // 3) 配对后 install：扩展收到待审草稿，确认接收后 CLI 立即返回 pending_approval
    let pair = cli(&["pair"], &env).await;
    assert_eq!(pair.code, 0, "{}", pair.json);
    let token = token_from_pair_url(pair.json["result"]["url"].as_str().unwrap());
    let chrome = pair_executor(port, &token, "chrome", "chrome", vec![cli_cap()], 4, HOST_VERSION).await;
    assert_eq!(chrome.hello["type"], "hello_ok", "握手失败：{}", chrome.hello);

    let install_p = spawn_cli(&["install", &good_str], &env);
    let offer = chrome.ws.next().await;
    assert_eq!(offer["type"], "offer_install", "宿主要把待审草稿转交给执行器：{offer}");
    assert_eq!(offer["source"], source_text);
    assert_eq!(offer["filename"], "get-item.agent.js");
    assert_eq!(offer["size"], fs::read(&good).unwrap().len());
    assert!(offer["requestId"].as_str().is_some_and(|s| !s.is_empty()));
    chrome.ws.send(json!({
        "type": "install_offer",
        "requestId": offer["requestId"],
        "ok": true,
        "id": "agentscript-examples/get-item",
        "name": "get-item",
        "namespace": "agentscript-examples",
    }));
    let r = install_p.await.unwrap();
    assert_eq!(r.code, 0, "{}", r.json);
    assert_eq!(r.json["ok"], true);
    assert_eq!(r.json["result"]["status"], "pending_approval");
    assert_eq!(r.json["result"]["id"], "agentscript-examples/get-item");
    assert_eq!(r.json["result"]["filename"], "get-item.agent.js");
    assert_eq!(r.json["result"]["size"], fs::read(&good).unwrap().len());
    assert_eq!(r.json["result"]["executor"], "chrome");
    assert_eq!(r.json["result"]["browser"], "chrome");
    assert_eq!(r.stderr, "");

    // 未点批准：脚本库（能力清单）保持不变
    let list = cli(&["list"], &env).await;
    assert_eq!(list.json["result"].as_array().unwrap().len(), 1);

    // 4) 扩展解析失败（带行号）：错误码与行号原样出现在 CLI 输出，退出 1
    let install_bad = spawn_cli(&["install", &good_str], &env);
    let offer2 = chrome.ws.next().await;
    assert_eq!(offer2["type"], "offer_install");
    chrome.ws.send(json!({
        "type": "install_offer",
        "requestId": offer2["requestId"],
        "ok": false,
        "error": {"code": "JS_SYNTAX_ERROR", "message": "脚本体不是合法的 JavaScript：Unexpected token", "line": 7},
    }));
    let r2 = install_bad.await.unwrap();
    assert_eq!(r2.code, 1, "{}", r2.json);
    assert_eq!(r2.json["error"]["code"], "JS_SYNTAX_ERROR");
    assert_eq!(r2.json["error"]["line"], 7);

    // 5) 多执行器在线：不带 --browser 报 AMBIGUOUS_EXECUTOR；带 --browser 只发给指定者
    let pair2 = cli(&["pair"], &env).await;
    assert_eq!(pair2.code, 0, "{}", pair2.json);
    let token2 = token_from_pair_url(pair2.json["result"]["url"].as_str().unwrap());
    let firefox = pair_executor(port, &token2, "firefox", "firefox", vec![cli_cap()], 4, HOST_VERSION).await;
    assert_eq!(firefox.hello["type"], "hello_ok", "握手失败：{}", firefox.hello);

    let amb = cli(&["install", &good_str], &env).await;
    assert_eq!(amb.code, 1, "{}", amb.json);
    assert_eq!(amb.json["error"]["code"], "AMBIGUOUS_EXECUTOR");
    let amb_msg = amb.json["error"]["message"].as_str().unwrap();
    assert!(amb_msg.contains("chrome") && amb_msg.contains("firefox"), "{amb_msg}");
    assert!(amb_msg.contains("--browser"), "{amb_msg}");

    let install_ff = spawn_cli(&["install", &good_str, "--browser", "firefox"], &env);
    let offer3 = firefox.ws.next().await;
    assert_eq!(offer3["type"], "offer_install", "应只发给指定的 firefox：{offer3}");
    firefox.ws.send(json!({
        "type": "install_offer",
        "requestId": offer3["requestId"],
        "ok": true,
        "id": "agentscript-examples/get-item",
        "name": "get-item",
        "namespace": "agentscript-examples",
    }));
    let r3 = install_ff.await.unwrap();
    assert_eq!(r3.code, 0, "{}", r3.json);
    assert_eq!(r3.json["result"]["status"], "pending_approval");
    assert_eq!(r3.json["result"]["executor"], "firefox");
    assert_eq!(r3.json["result"]["browser"], "firefox");

    cleanup(&env);
    let _ = fs::remove_dir_all(&scripts);
}

#[tokio::test]
async fn find_validates_args_locally_and_merges_executor_results() {
    let state_dir = temp_dir("agentscript-find");
    let port = free_port();
    let env = CliEnv::new(state_dir.clone(), port);

    // 参数非法在本地就拒（退出 1，不拉起宿主）
    let usage = cli(&["find"], &env).await;
    assert_eq!(usage.code, 2, "{}", usage.json);
    assert_eq!(usage.json["error"]["code"], "SYSTEM");
    for args in [
        vec!["find", "--text", "price", "--method", "GET"],
        vec!["find", "--method", "TRACE"],
        vec!["find", "--url", "not-a-url"],
        vec!["find", "--url", "ftp://example.com/x"],
        vec!["find", "--text", ""],
        vec!["find", "--text"],
    ] {
        let r = cli(&args, &env).await;
        assert_eq!(r.code, 1, "{args:?}: {}", r.json);
        assert_eq!(r.json["ok"], false);
        assert_eq!(r.json["error"]["code"], "INVALID_PARAMS", "{args:?}: {}", r.json);
    }
    assert!(!state_dir.join("daemon.pid").exists(), "参数非法不应拉起宿主");

    // 还没有执行器：EXECUTOR_OFFLINE + 配对指引（退出 1）
    let offline = cli(&["find", "--text", "price"], &env).await;
    assert_eq!(offline.code, 1, "{}", offline.json);
    assert_eq!(offline.json["error"]["code"], "EXECUTOR_OFFLINE");
    assert!(offline.json["error"]["message"].as_str().unwrap().contains("agentscript pair"), "{}", offline.json);

    // 配对后：查询经执行器转发，结果带 executor/browser
    let pair = cli(&["pair"], &env).await;
    assert_eq!(pair.code, 0, "{}", pair.json);
    let token = token_from_pair_url(pair.json["result"]["url"].as_str().unwrap());
    let chrome = pair_executor(port, &token, "chrome", "chrome", vec![cli_cap()], 4, HOST_VERSION).await;
    assert_eq!(chrome.hello["type"], "hello_ok", "握手失败：{}", chrome.hello);

    let find_p = spawn_cli(&["find", "--text", "price"], &env);
    let q = chrome.ws.next().await;
    assert_eq!(q["type"], "query_find", "只读检索要发给执行器：{q}");
    assert_eq!(q["mode"], "text");
    assert_eq!(q["value"], "price");
    chrome.ws.send(json!({
        "type": "find_result",
        "requestId": q["requestId"],
        "ok": true,
        "matches": [{
            "id": "agentscript-examples/get-item",
            "name": "get-item",
            "namespace": "agentscript-examples",
            "description": "读取一个条目的标题与价格",
            "enabled": true,
            "hits": [{"field": "source", "line": 12, "snippet": "const price = document.querySelector('.price');"}],
        }],
        "truncated": false,
    }));
    let r = find_p.await.unwrap();
    assert_eq!(r.code, 0, "{}", r.json);
    assert_eq!(r.json["ok"], true);
    assert_eq!(r.json["result"]["query"], json!({"mode": "text", "value": "price"}));
    assert_eq!(r.json["result"]["truncated"], false);
    let item = &r.json["result"]["matches"][0];
    assert_eq!(item["id"], "agentscript-examples/get-item");
    assert_eq!(item["executor"], "chrome");
    assert_eq!(item["browser"], "chrome");
    assert_eq!(item["hits"][0]["line"], 12);
    assert_eq!(r.stderr, "");

    // --url 查询：mode=url，返回命中模式
    let url_p = spawn_cli(&["find", "--url", "https://example.com/items/1", "--browser", "chrome"], &env);
    let q2 = chrome.ws.next().await;
    assert_eq!(q2["type"], "query_find");
    assert_eq!(q2["mode"], "url");
    assert_eq!(q2["value"], "https://example.com/items/1");
    chrome.ws.send(json!({
        "type": "find_result",
        "requestId": q2["requestId"],
        "ok": true,
        "matches": [{"id": "/get-item", "matchedPattern": "https://example.com/items/*"}],
        "truncated": true,
    }));
    let r2 = url_p.await.unwrap();
    assert_eq!(r2.code, 0, "{}", r2.json);
    assert_eq!(r2.json["result"]["query"], json!({"mode": "url", "value": "https://example.com/items/1"}));
    assert_eq!(r2.json["result"]["truncated"], true);
    assert_eq!(r2.json["result"]["matches"][0]["matchedPattern"], "https://example.com/items/*");
    assert_eq!(r2.json["result"]["matches"][0]["executor"], "chrome");

    cleanup(&env);
}

#[tokio::test]
async fn run_debug_surfaces_summary_and_debug_subcommands_validate_locally() {
    let state_dir = temp_dir("agentscript-debug");
    let port = free_port();
    let env = CliEnv::new(state_dir.clone(), port);

    // 用法/参数非法：本地拒（退出 2 / 1），不拉起宿主
    for args in [
        vec!["debug"],
        vec!["debug", "dump"],
        vec!["debug", "show"],
        vec!["debug", "show", "dbg-1", "extra"],
        vec!["debug", "clear", "dbg-1", "extra"],
    ] {
        let r = cli(&args, &env).await;
        assert_eq!(r.code, 2, "{args:?}: {}", r.json);
        assert_eq!(r.json["error"]["code"], "SYSTEM", "{args:?}: {}", r.json);
    }
    for args in [
        vec!["debug", "show", "dbg-1", "--section", "cookies"],
        vec!["debug", "show", "dbg-1", "--section"],
        vec!["debug", "show", "dbg-1", "--id"],
        vec!["debug", "clear", "dbg-1", "--section", "runtime"],
        vec!["debug", "clear", "dbg-1", "--id", "page:1"],
    ] {
        let r = cli(&args, &env).await;
        assert_eq!(r.code, 1, "{args:?}: {}", r.json);
        assert_eq!(r.json["ok"], false);
        assert_eq!(r.json["error"]["code"], "INVALID_PARAMS", "{args:?}: {}", r.json);
    }
    assert!(!state_dir.join("daemon.pid").exists(), "参数非法不应拉起宿主");

    // 还没有执行器：EXECUTOR_OFFLINE
    let offline = cli(&["debug", "show", "dbg-1"], &env).await;
    assert_eq!(offline.code, 1, "{}", offline.json);
    assert_eq!(offline.json["error"]["code"], "EXECUTOR_OFFLINE");

    // 配对后：run --debug 传 debug 标志，输出并排附 debug 摘要（成功/失败都带）
    let pair = cli(&["pair"], &env).await;
    assert_eq!(pair.code, 0, "{}", pair.json);
    let token = token_from_pair_url(pair.json["result"]["url"].as_str().unwrap());
    let chrome = pair_executor(port, &token, "chrome", "chrome", vec![cli_cap()], 4, HOST_VERSION).await;
    assert_eq!(chrome.hello["type"], "hello_ok", "握手失败：{}", chrome.hello);

    let summary = json!({
        "debugId": "dbg-cli-1",
        "expiresAt": "2026-01-01T00:05:00.000Z",
        "meta": {"browser": "chrome"},
        "catalog": {"page": [], "request": [], "runtime": []}
    });
    let run_p = spawn_cli(&["run", "get-item", "--params", "{\"id\":\"a1\"}", "--debug"], &env);
    let invoke = chrome.ws.next().await;
    assert_eq!(invoke["type"], "invoke");
    assert_eq!(invoke["debug"], true);
    chrome.ws.send(json!({"type": "result", "id": invoke["id"], "result": {"title": "T"}, "debug": summary}));
    let r = run_p.await.unwrap();
    assert_eq!(r.code, 0, "{}", r.json);
    assert_eq!(r.json["ok"], true);
    assert_eq!(r.json["result"], json!({"title": "T"}));
    assert_eq!(r.json["debug"], summary, "debug 摘要与原有结果并排输出");

    let run_err_p = spawn_cli(&["run", "get-item", "--params", "{\"id\":\"a1\"}", "--debug"], &env);
    let invoke2 = chrome.ws.next().await;
    assert_eq!(invoke2["debug"], true);
    chrome.ws.send(json!({"type": "invoke_error", "id": invoke2["id"], "code": "SCRIPT_ERROR", "message": "boom", "debug": summary}));
    let r_err = run_err_p.await.unwrap();
    assert_eq!(r_err.code, 1, "{}", r_err.json);
    assert_eq!(r_err.json["ok"], false);
    assert_eq!(r_err.json["error"]["code"], "SCRIPT_ERROR");
    assert_eq!(r_err.json["debug"], summary, "失败结果同样带 debug 摘要");

    let run_plain_p = spawn_cli(&["run", "get-item", "--params", "{\"id\":\"a1\"}"], &env);
    let invoke3 = chrome.ws.next().await;
    assert!(invoke3.get("debug").is_none(), "未加 --debug 不应带 debug 标志：{invoke3}");
    chrome.ws.send(json!({"type": "result", "id": invoke3["id"], "result": {"title": "T"}}));
    let r_plain = run_plain_p.await.unwrap();
    assert_eq!(r_plain.code, 0, "{}", r_plain.json);
    assert!(!r_plain.json.as_object().unwrap().contains_key("debug"));

    // debug show：section 与重复 --id 透传，输出原样
    let show_p = spawn_cli(
        &["debug", "show", "dbg-cli-1", "--section", "runtime", "--id", "runtime:error:1", "--id", "page:1"],
        &env,
    );
    let q = chrome.ws.next().await;
    assert_eq!(q["type"], "query_debug");
    assert_eq!(q["action"], "show");
    assert_eq!(q["debugId"], "dbg-cli-1");
    assert_eq!(q["section"], "runtime");
    assert_eq!(q["ids"], json!(["runtime:error:1", "page:1"]));
    chrome.ws.send(json!({
        "type": "debug_result", "requestId": q["requestId"], "ok": true,
        "debugId": "dbg-cli-1", "capability": "/get-item", "name": "get-item", "browser": "chrome",
        "createdAt": "2026-01-01T00:00:00.000Z", "expiresAt": "2026-01-01T00:05:00.000Z",
        "meta": {"browser": "chrome"},
        "catalog": {"page": [], "request": [], "runtime": [{"id": "runtime:error:1", "kind": "error"}]},
        "details": {"page": [], "request": [], "runtime": [{"id": "runtime:error:1", "kind": "error", "code": "SCRIPT_ERROR"}]},
        "missing": ["page:1"]
    }));
    let shown = show_p.await.unwrap();
    assert_eq!(shown.code, 0, "{}", shown.json);
    assert_eq!(shown.json["ok"], true);
    assert_eq!(shown.json["result"]["debugId"], "dbg-cli-1");
    assert_eq!(shown.json["result"]["details"]["runtime"][0]["code"], "SCRIPT_ERROR");
    assert_eq!(shown.json["result"]["missing"], json!(["page:1"]));
    assert_eq!(shown.stderr, "");

    // 过期错误原样透传（退出码 1）
    let expired_p = spawn_cli(&["debug", "show", "dbg-cli-1"], &env);
    let q2 = chrome.ws.next().await;
    chrome.ws.send(json!({
        "type": "debug_result", "requestId": q2["requestId"], "ok": false,
        "error": {"code": "DEBUG_SNAPSHOT_EXPIRED", "message": "调试快照已过期（保留 5 分钟），请用 --debug 重新执行调用"}
    }));
    let expired = expired_p.await.unwrap();
    assert_eq!(expired.code, 1, "{}", expired.json);
    assert_eq!(expired.json["error"]["code"], "DEBUG_SNAPSHOT_EXPIRED");

    // debug clear：不带 debugId 清当前快照
    let clear_p = spawn_cli(&["debug", "clear"], &env);
    let q3 = chrome.ws.next().await;
    assert_eq!(q3["type"], "query_debug");
    assert_eq!(q3["action"], "clear");
    assert!(q3.get("debugId").is_none());
    chrome.ws.send(json!({"type": "debug_result", "requestId": q3["requestId"], "ok": true, "cleared": true}));
    let cleared = clear_p.await.unwrap();
    assert_eq!(cleared.code, 0, "{}", cleared.json);
    assert_eq!(cleared.json["result"], json!({"cleared": true}));

    cleanup(&env);
    let _ = fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn capture_subcommand_validates_locally_and_reads_waits_clears() {
    let state_dir = temp_dir("agentscript-capture");
    let port = free_port();
    let env = CliEnv::new(state_dir.clone(), port);

    // 用法/参数非法：本地拒（退出 2 / 1），不拉起宿主
    for args in [
        vec!["capture", "dump"],
        vec!["capture", "show", "extra"],
        vec!["capture", "wait", "extra"],
    ] {
        let r = cli(&args, &env).await;
        assert_eq!(r.code, 2, "{args:?}: {}", r.json);
        assert_eq!(r.json["error"]["code"], "SYSTEM", "{args:?}: {}", r.json);
    }
    for args in [
        vec!["capture", "show", "--section", "cookies"],
        vec!["capture", "show", "--section"],
        vec!["capture", "show", "--id"],
        vec!["capture", "show", "--timeout", "5"],
        vec!["capture", "wait", "--section", "page"],
        vec!["capture", "wait", "--id", "page:1"],
        vec!["capture", "wait", "--timeout"],
        vec!["capture", "wait", "--timeout", "0"],
        vec!["capture", "wait", "--timeout", "91"],
        vec!["capture", "wait", "--timeout", "abc"],
        vec!["capture", "clear", "--section", "page"],
        vec!["capture", "clear", "--id", "page:1"],
        vec!["capture", "clear", "--timeout", "5"],
    ] {
        let r = cli(&args, &env).await;
        assert_eq!(r.code, 1, "{args:?}: {}", r.json);
        assert_eq!(r.json["ok"], false);
        assert_eq!(r.json["error"]["code"], "INVALID_PARAMS", "{args:?}: {}", r.json);
    }
    assert!(!state_dir.join("daemon.pid").exists(), "参数非法不应拉起宿主");

    // 还没有执行器：EXECUTOR_OFFLINE（默认 show）
    let offline = cli(&["capture"], &env).await;
    assert_eq!(offline.code, 1, "{}", offline.json);
    assert_eq!(offline.json["error"]["code"], "EXECUTOR_OFFLINE");

    // 配对后：默认 show 不带 section/ids/waitMs，只返回清单
    let pair = cli(&["pair"], &env).await;
    assert_eq!(pair.code, 0, "{}", pair.json);
    let token = token_from_pair_url(pair.json["result"]["url"].as_str().unwrap());
    let chrome = pair_executor(port, &token, "chrome", "chrome", vec![cli_cap()], 4, HOST_VERSION).await;
    assert_eq!(chrome.hello["type"], "hello_ok", "握手失败：{}", chrome.hello);

    let show_p = spawn_cli(&["capture"], &env);
    let q = chrome.ws.next().await;
    assert_eq!(q["type"], "query_capture", "{q}");
    assert_eq!(q["action"], "show");
    assert!(q.get("section").is_none());
    assert!(q.get("ids").is_none());
    assert!(q.get("waitMs").is_none());
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": true,
        "state": "active", "sessionId": "s1", "revision": 2,
        "createdAt": "2026-01-01T00:00:00.000Z", "expiresAt": "2026-01-01T00:15:00.000Z",
        "observedAt": "2026-01-01T00:01:00.000Z",
        "envelope": {
            "kind": "observation", "version": 1,
            "meta": {"browser": "chrome", "origin": "https://app.test", "endedAt": null},
            "catalog": {"page": [{"id": "page:1"}], "request": [], "runtime": []}
        }
    }));
    let shown = show_p.await.unwrap();
    assert_eq!(shown.code, 0, "{}", shown.json);
    assert_eq!(shown.json["ok"], true);
    assert_eq!(shown.json["result"]["state"], "active");
    assert_eq!(shown.json["result"]["sessionId"], "s1");
    assert_eq!(shown.json["result"]["revision"], 2);
    assert_eq!(shown.json["result"]["envelope"]["catalog"]["page"][0]["id"], "page:1");
    assert!(!shown.json["result"].as_object().unwrap().contains_key("details"), "默认只给清单");
    assert_eq!(shown.stderr, "");

    // show --section / --id 透传并返回选读与 missing
    let sel_p = spawn_cli(
        &["capture", "show", "--section", "page", "--id", "page:1", "--id", "req:1", "--browser", "chrome"],
        &env,
    );
    let q2 = chrome.ws.next().await;
    assert_eq!(q2["type"], "query_capture");
    assert_eq!(q2["action"], "show");
    assert_eq!(q2["section"], "page");
    assert_eq!(q2["ids"], json!(["page:1", "req:1"]));
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q2["requestId"], "ok": true,
        "state": "frozen", "snapshotId": "cap-1", "sessionId": "s1",
        "createdAt": "2026-01-01T00:00:00.000Z", "expiresAt": "2026-01-01T00:05:00.000Z",
        "observedAt": "2026-01-01T00:00:30.000Z",
        "envelope": {
            "kind": "observation", "version": 1,
            "meta": {"browser": "chrome", "origin": "https://app.test", "endedAt": "2026-01-01T00:00:30.000Z"},
            "catalog": {"page": [{"id": "page:1"}], "request": [{"id": "req:1"}], "runtime": []}
        },
        "details": {"page": [{"id": "page:1", "html": "<p>ok</p>"}], "request": [], "runtime": []},
        "missing": ["req:1"],
    }));
    let sel = sel_p.await.unwrap();
    assert_eq!(sel.code, 0, "{}", sel.json);
    assert_eq!(sel.json["result"]["state"], "frozen");
    assert_eq!(sel.json["result"]["snapshotId"], "cap-1");
    assert_eq!(sel.json["result"]["details"]["page"][0]["html"], "<p>ok</p>");
    assert_eq!(sel.json["result"]["missing"], json!(["req:1"]));

    // wait --timeout 秒 → waitMs 毫秒；返回冻结快照
    let wait_p = spawn_cli(&["capture", "wait", "--timeout", "2"], &env);
    let q3 = chrome.ws.next().await;
    assert_eq!(q3["type"], "query_capture");
    assert_eq!(q3["action"], "wait");
    assert_eq!(q3["waitMs"], 2000);
    assert!(q3.get("section").is_none());
    assert!(q3.get("ids").is_none());
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q3["requestId"], "ok": true,
        "state": "frozen", "snapshotId": "cap-2",
        "envelope": {"kind": "observation", "version": 1, "meta": {}, "catalog": {"page": [], "request": [], "runtime": []}},
        "reason": "frozen", "waitedMs": 10
    }));
    let waited = wait_p.await.unwrap();
    assert_eq!(waited.code, 0, "{}", waited.json);
    assert_eq!(waited.json["result"]["state"], "frozen");
    assert_eq!(waited.json["result"]["reason"], "frozen");

    // 错误码原样透传（退出 1）
    let timeout_p = spawn_cli(&["capture", "wait"], &env);
    let q4 = chrome.ws.next().await;
    assert_eq!(q4["action"], "wait");
    assert_eq!(q4["waitMs"], 90_000, "未指定 --timeout 时由宿主补默认 90 秒");
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q4["requestId"], "ok": false,
        "error": {"code": "WAIT_TIMEOUT", "message": "等待超时"}
    }));
    let timeout = timeout_p.await.unwrap();
    assert_eq!(timeout.code, 1, "{}", timeout.json);
    assert_eq!(timeout.json["error"]["code"], "WAIT_TIMEOUT");

    // clear：agent 读完显式清除
    let clear_p = spawn_cli(&["capture", "clear"], &env);
    let q5 = chrome.ws.next().await;
    assert_eq!(q5["type"], "query_capture");
    assert_eq!(q5["action"], "clear");
    assert!(q5.get("waitMs").is_none());
    chrome.ws.send(json!({"type": "capture_result", "requestId": q5["requestId"], "ok": true, "cleared": true}));
    let cleared = clear_p.await.unwrap();
    assert_eq!(cleared.code, 0, "{}", cleared.json);
    assert_eq!(cleared.json["result"], json!({"cleared": true}));

    cleanup(&env);
    let _ = fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn capture_filters_list_params_file_stdin_pretty_out_and_status_features() {
    let state_dir = temp_dir("agentscript-capture-flags");
    let port = free_port();
    let env = CliEnv::new(state_dir.clone(), port);

    // 本地校验：错位/缺值/非法值（退出 1，不拉起宿主）
    for args in [
        vec!["capture", "list", "--section", "page"],
        vec!["capture", "show", "--full"],
        vec!["capture", "wait", "--full"],
        vec!["capture", "clear", "--full"],
        vec!["capture", "wait", "--same-origin"],
        vec!["capture", "wait", "--snapshot", "cap-1"],
        vec!["capture", "list", "--after", "cap-1"],
        vec!["capture", "show", "--after", "cap-1"],
        vec!["capture", "clear", "--after", "cap-1"],
        vec!["capture", "show", "--snapshot"],
        vec!["capture", "show", "--type"],
        vec!["capture", "show", "--filter"],
        vec!["capture", "show", "--limit"],
        vec!["capture", "show", "--limit", "0"],
        vec!["capture", "show", "--limit", "abc"],
        vec!["capture", "wait", "--after"],
        vec!["capture", "show", "--out"],
        vec!["status", "--out"],
    ] {
        let r = cli(&args, &env).await;
        assert_eq!(r.code, 1, "{args:?}: {}", r.json);
        assert_eq!(r.json["ok"], false, "{args:?}: {}", r.json);
        assert_eq!(r.json["error"]["code"], "INVALID_PARAMS", "{args:?}: {}", r.json);
    }
    assert!(!state_dir.join("daemon.pid").exists(), "参数非法不应拉起宿主");

    let pair = cli(&["pair"], &env).await;
    assert_eq!(pair.code, 0, "{}", pair.json);
    let token = token_from_pair_url(pair.json["result"]["url"].as_str().unwrap());
    let chrome = pair_executor(port, &token, "chrome", "chrome", vec![cli_cap()], 4, HOST_VERSION).await;
    assert_eq!(chrome.hello["type"], "hello_ok", "握手失败：{}", chrome.hello);

    // status 顶层带 hostVersion / features（供 skill 探测新能力）；result 仍是执行器数组
    let st = cli(&["status"], &env).await;
    assert_eq!(st.code, 0, "{}", st.json);
    assert_eq!(st.json["hostVersion"], HOST_VERSION);
    assert!(st.json["result"].is_array(), "status result 保持数组：{}", st.json);
    let features = st.json["features"].as_array().expect("status 缺少 features");
    for name in [
        "dev-session-multi-tab",
        "capture-snapshot-queue",
        "capture-list",
        "capture-filters",
        "capture-wait-after",
        "run-params-file",
        "run-params-stdin",
        "output-out",
        "output-pretty",
    ] {
        assert!(features.iter().any(|f| f == name), "features 缺少 {name}：{features:?}");
    }

    // capture list：只发 action=list，不带 full；返回合并队列状态
    let list_p = spawn_cli(&["capture", "list"], &env);
    let q = chrome.ws.next().await;
    assert_eq!(q["type"], "query_capture");
    assert_eq!(q["action"], "list");
    assert!(q.get("full").is_none());
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": true,
        "active": {"sessionId": "s1", "tabs": 2},
        "snapshots": [{"snapshotId": "cap-2", "createdAt": "2026-01-01T00:02:00.000Z"}],
        "count": 1, "storageFailed": false
    }));
    let list = list_p.await.unwrap();
    assert_eq!(list.code, 0, "{}", list.json);
    assert_eq!(list.json["ok"], true);
    assert_eq!(list.json["result"]["active"]["sessionId"], "s1");
    assert_eq!(list.json["result"]["active"]["executor"], "chrome");
    assert_eq!(list.json["result"]["count"], 1);
    assert_eq!(list.json["result"]["snapshots"][0]["snapshotId"], "cap-2");
    assert_eq!(list.json["result"]["snapshots"][0]["executor"], "chrome");
    let exec = list.json["result"]["executors"].as_array().expect("list 应带 executors");
    assert_eq!(exec.len(), 1);
    assert_eq!(exec[0]["name"], "chrome");
    assert_eq!(exec[0]["count"], 1);
    assert!(list.json["result"].get("hint").is_none(), "有数据时不带 hint");

    // capture list --full：帧带 full=true，合并 items 与 storageFailed
    let full_p = spawn_cli(&["capture", "list", "--full"], &env);
    let q = chrome.ws.next().await;
    assert_eq!(q["action"], "list");
    assert_eq!(q["full"], true);
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": true,
        "active": null, "snapshots": [],
        "count": 0, "storageFailed": true,
        "items": [{"snapshotId": "cap-2", "envelope": {"kind": "observation"}}]
    }));
    let full = full_p.await.unwrap();
    assert_eq!(full.code, 0, "{}", full.json);
    assert_eq!(full.json["result"]["items"][0]["snapshotId"], "cap-2");
    assert_eq!(full.json["result"]["items"][0]["executor"], "chrome");
    assert_eq!(full.json["result"]["storageFailed"], true);

    // capture show 新过滤参数：snapshotId / type(帧字段 requestType) / sameOrigin / filter / limit 透传
    let show_p = spawn_cli(
        &[
            "capture", "show", "--snapshot", "cap-1", "--section", "request", "--id", "req:1",
            "--type", "xhr", "--same-origin", "--filter", "api", "--limit", "5",
        ],
        &env,
    );
    let q = chrome.ws.next().await;
    assert_eq!(q["type"], "query_capture");
    assert_eq!(q["action"], "show");
    assert_eq!(q["snapshotId"], "cap-1");
    assert_eq!(q["section"], "request");
    assert_eq!(q["ids"], json!(["req:1"]));
    assert_eq!(q["requestType"], "xhr", "资源类型字段名是 requestType，不得覆盖帧类型：{q}");
    assert_eq!(q["sameOrigin"], true);
    assert_eq!(q["filter"], "api");
    assert_eq!(q["limit"], 5);
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": true,
        "state": "frozen", "snapshotId": "cap-1",
        "envelope": {
            "kind": "observation", "version": 1, "meta": {},
            "catalog": {"page": [], "request": [{"id": "req:1"}], "runtime": []}
        },
        "details": {"page": [], "request": [{"id": "req:1"}], "runtime": []},
        "missing": []
    }));
    let show = show_p.await.unwrap();
    assert_eq!(show.code, 0, "{}", show.json);
    assert_eq!(show.json["result"]["snapshotId"], "cap-1");
    assert_eq!(show.json["result"]["details"]["request"][0]["id"], "req:1");

    // capture wait --after：透传 after 与 waitMs
    let wait_p = spawn_cli(&["capture", "wait", "--timeout", "3", "--after", "cap-1"], &env);
    let q = chrome.ws.next().await;
    assert_eq!(q["type"], "query_capture");
    assert_eq!(q["action"], "wait");
    assert_eq!(q["waitMs"], 3000);
    assert_eq!(q["after"], "cap-1");
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": true,
        "state": "frozen", "snapshotId": "cap-3", "reason": "frozen",
        "envelope": {"kind": "observation"}
    }));
    let waited = wait_p.await.unwrap();
    assert_eq!(waited.code, 0, "{}", waited.json);
    assert_eq!(waited.json["result"]["snapshotId"], "cap-3");

    // --pretty --out：完整 JSON 写入文件（缩进），stdout 只回摘要
    let out_file = state_dir.join("capture-out.json");
    let out_str = out_file.to_string_lossy().into_owned();
    let out_p = spawn_cli(&["capture", "list", "--pretty", "--out", &out_str], &env);
    let q = chrome.ws.next().await;
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": true,
        "snapshots": [{"snapshotId": "cap-9", "createdAt": "2026-01-01T00:00:00.000Z"}],
        "count": 1, "storageFailed": false
    }));
    let out_res = out_p.await.unwrap();
    assert_eq!(out_res.code, 0, "{}", out_res.json);
    assert_eq!(out_res.json["ok"], true);
    assert_eq!(out_res.json["result"]["out"], out_str);
    let bytes = out_res.json["result"]["bytes"].as_u64().expect("缺少 bytes");
    let text = fs::read_to_string(&out_file).expect("应写入输出文件");
    assert_eq!(fs::metadata(&out_file).unwrap().len(), bytes, "bytes 与文件大小一致");
    assert!(text.contains("\n  \"ok\": true"), "--pretty 应缩进输出：{text}");
    let filed: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(filed["ok"], true);
    assert_eq!(filed["result"]["count"], 1);
    assert_eq!(filed["result"]["snapshots"][0]["snapshotId"], "cap-9");
    assert!(out_res.json["result"].get("snapshots").is_none(), "stdout 只有摘要：{}", out_res.json);

    // --out 写文件失败：清掉 out 后报 SYSTEM（退出 2），stdout 输出错误 JSON 而非摘要
    let missing_dir_out = state_dir.join("no-such-dir").join("out.json");
    let bad_out_str = missing_dir_out.to_string_lossy().into_owned();
    let bad_out_p = spawn_cli(&["capture", "list", "--out", &bad_out_str], &env);
    let q = chrome.ws.next().await;
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": true,
        "snapshots": [], "count": 0, "storageFailed": false
    }));
    let bad_out = bad_out_p.await.unwrap();
    assert_eq!(bad_out.code, 2, "{}", bad_out.json);
    assert_eq!(bad_out.json["error"]["code"], "SYSTEM", "{}", bad_out.json);
    assert!(
        bad_out.json["error"]["message"].as_str().unwrap().contains("写入输出文件失败"),
        "{}",
        bad_out.json
    );

    // 失败结果不写 --out 文件，错误直接打印（退出码不变）
    let err_out = state_dir.join("should-not-exist.json");
    let err_out_str = err_out.to_string_lossy().into_owned();
    let err_p = spawn_cli(&["capture", "wait", "--timeout", "1", "--out", &err_out_str], &env);
    let q = chrome.ws.next().await;
    chrome.ws.send(json!({
        "type": "capture_result", "requestId": q["requestId"], "ok": false,
        "error": {"code": "WAIT_TIMEOUT", "message": "等待超时"}
    }));
    let err_res = err_p.await.unwrap();
    assert_eq!(err_res.code, 1, "{}", err_res.json);
    assert_eq!(err_res.json["error"]["code"], "WAIT_TIMEOUT");
    assert!(!err_out.exists(), "失败结果不应写入 --out 文件");

    // run --params-file：读 UTF-8 文件（容忍 BOM）
    let params_file = state_dir.join("params.json");
    fs::write(&params_file, "\u{feff}{\"id\":\"f1\"}").unwrap();
    let params_file_str = params_file.to_string_lossy().into_owned();
    let run_file_p = spawn_cli(&["run", "get-item", "--params-file", &params_file_str], &env);
    let invoke = chrome.ws.next().await;
    assert_eq!(invoke["type"], "invoke");
    assert_eq!(invoke["params"], json!({"id": "f1"}));
    chrome.ws.send(json!({"type": "result", "id": invoke["id"], "result": {"title": "F"}}));
    let run_file = run_file_p.await.unwrap();
    assert_eq!(run_file.code, 0, "{}", run_file.json);
    assert_eq!(run_file.json["result"]["title"], "F");

    // run --params -：从标准输入读 JSON
    let stdin_args: Vec<String> = ["run", "get-item", "--params", "-"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    let env_for_stdin = env.clone();
    let run_stdin_p = tokio::spawn(async move {
        tokio::task::spawn_blocking(move || {
            run_cli_with_stdin(&stdin_args, &env_for_stdin, "{\"id\":\"s1\"}")
        })
        .await
        .expect("CLI 任务失败")
    });
    let invoke = chrome.ws.next().await;
    assert_eq!(invoke["type"], "invoke");
    assert_eq!(invoke["params"], json!({"id": "s1"}));
    chrome.ws.send(json!({"type": "result", "id": invoke["id"], "result": {"title": "S"}}));
    let run_stdin = run_stdin_p.await.unwrap();
    assert_eq!(run_stdin.code, 0, "{}", run_stdin.json);
    assert_eq!(run_stdin.json["result"]["title"], "S");

    // 参数来源互斥与错误
    let both = cli(&["run", "get-item", "--params", "{}", "--params-file", "x.json"], &env).await;
    assert_eq!(both.code, 1, "{}", both.json);
    assert_eq!(both.json["error"]["code"], "INVALID_PARAMS");
    assert!(both.json["error"]["message"].as_str().unwrap().contains("只能二选一"));

    let miss_file = cli(&["run", "get-item", "--params-file", "no-such-params-file.json"], &env).await;
    assert_eq!(miss_file.code, 2, "{}", miss_file.json);
    assert_eq!(miss_file.json["error"]["code"], "SYSTEM");
    assert!(miss_file.json["error"]["message"].as_str().unwrap().contains("读取参数文件失败"));

    let bad_file = state_dir.join("bad-params.json");
    fs::write(&bad_file, "{oops").unwrap();
    let bad_file_res = cli(&["run", "get-item", "--params-file", &bad_file.to_string_lossy()], &env).await;
    assert_eq!(bad_file_res.code, 1, "{}", bad_file_res.json);
    assert_eq!(bad_file_res.json["error"]["code"], "INVALID_PARAMS");
    assert!(bad_file_res.json["error"]["message"].as_str().unwrap().contains("不是合法 JSON"));

    let bad_args: Vec<String> = ["run", "get-item", "--params", "-"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    let env_for_bad_stdin = env.clone();
    let bad_stdin = tokio::task::spawn_blocking(move || {
        run_cli_with_stdin(&bad_args, &env_for_bad_stdin, "{oops")
    })
    .await
    .unwrap();
    assert_eq!(bad_stdin.code, 1, "{}", bad_stdin.json);
    assert_eq!(bad_stdin.json["error"]["code"], "INVALID_PARAMS");
    assert!(bad_stdin.json["error"]["message"].as_str().unwrap().contains("标准输入不是合法 JSON"));

    cleanup(&env);
    let _ = fs::remove_dir_all(&state_dir);
}
