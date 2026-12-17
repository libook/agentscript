// 状态目录与 IPC 令牌：CLI 与守护进程共用（状态目录格式保持与 JS 宿主兼容）。
use crate::util::{base64url_encode, random_bytes};
use std::fs;
use std::path::{Path, PathBuf};

pub fn default_state_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            if !profile.is_empty() {
                return PathBuf::from(profile).join(".agentscript");
            }
        }
        if let (Some(drive), Some(path)) = (std::env::var_os("HOMEDRIVE"), std::env::var_os("HOMEPATH")) {
            return PathBuf::from(format!("{}{}", drive.to_string_lossy(), path.to_string_lossy()))
                .join(".agentscript");
        }
    }
    if let Some(home) = std::env::var_os("HOME") {
        if !home.is_empty() {
            return PathBuf::from(home).join(".agentscript");
        }
    }
    PathBuf::from(".agentscript")
}

pub fn ensure_ipc_token(state_dir: &Path) -> Result<String, String> {
    let file = state_dir.join("ipc-token");
    if file.exists() {
        return fs::read_to_string(&file)
            .map(|s| s.trim().to_string())
            .map_err(|e| e.to_string());
    }
    let token = base64url_encode(&random_bytes(24));
    fs::write(&file, &token).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&file, fs::Permissions::from_mode(0o600));
    }
    Ok(token)
}
