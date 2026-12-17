// 守护进程入口：由 CLI detached 拉起（`agentscript __daemon`）。单实例靠端口占用天然保证。
use crate::daemon::{Daemon, DaemonOptions};
use crate::paths::default_state_dir;
use crate::protocol::{CANCEL_CONFIRM_MS, DEFAULT_PORT, SHUTDOWN_GRACE_MS};
use crate::state::append_line;
use crate::util::iso_now;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

fn log_line(log_file: &PathBuf, line: &str) {
    append_line(log_file, &format!("{} {}\n", iso_now(), line));
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = match signal(SignalKind::terminate()) {
            Ok(s) => s,
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
                return;
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

pub async fn run() -> ! {
    let state_dir = std::env::var("AGENTSCRIPT_STATE_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_state_dir);
    let port = std::env::var("AGENTSCRIPT_PORT")
        .ok()
        .filter(|s| !s.is_empty())
        .and_then(|s| s.trim().parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT);
    let _ = fs::create_dir_all(&state_dir);
    let log_file = state_dir.join("daemon.log");
    let log_file_for_panic = log_file.clone();
    std::panic::set_hook(Box::new(move |info| {
        log_line(&log_file_for_panic, &format!("uncaught exception: {info}"));
        std::process::exit(1);
    }));
    let log_file_for_stop = log_file.clone();
    let on_stop: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        log_line(&log_file_for_stop, "daemon stopping");
        std::process::exit(0);
    });
    match Daemon::start(DaemonOptions {
        port,
        state_dir: Some(state_dir.clone()),
        stop_grace_ms: SHUTDOWN_GRACE_MS,
        cancel_confirm_ms: CANCEL_CONFIRM_MS,
        on_stop: Some(on_stop),
    })
    .await
    {
        Ok(daemon) => {
            let actual_port = daemon.port();
            let _ = fs::write(state_dir.join("daemon.pid"), std::process::id().to_string());
            log_line(&log_file, &format!("daemon started on 127.0.0.1:{actual_port}"));
            let client = daemon.client();
            let log_file_for_signal = log_file.clone();
            tokio::spawn(async move {
                wait_for_shutdown_signal().await;
                let _ = client.request_stop().await;
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(SHUTDOWN_GRACE_MS + 2000)).await;
                    log_line(&log_file_for_signal, "daemon forced exit");
                    std::process::exit(0);
                });
            });
            // 保持守护进程存活（server 与状态循环任务在后台运行）。
            std::future::pending::<()>().await;
            std::process::exit(0);
        }
        Err(e) => {
            log_line(&log_file, &format!("daemon failed to start: {e}"));
            std::process::exit(1);
        }
    }
}
