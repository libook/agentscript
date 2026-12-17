fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(|s| s == "__daemon").unwrap_or(false) {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("创建 tokio runtime 失败");
        runtime.block_on(async {
            agentscript_host::daemon_main::run().await;
        });
    } else {
        let code = agentscript_host::cli::run(&args[1..]);
        std::process::exit(code);
    }
}
