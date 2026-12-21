#!/bin/sh
# AgentScript skill 解析脚本（Resolver）：定位宿主并原样转发参数。
# 查找顺序（ADR-0026）：AGENTSCRIPT_BIN -> PATH 上的 agentscript -> 各平台标准安装位置
# （含 Cargo 用户级安装目录 ~/.cargo/bin、 %USERPROFILE%\.cargo\bin 作为回退）。
# 只调用本机宿主，不下载、不安装、不升级，也不修改 PATH。
# 找不到宿主或 AGENTSCRIPT_BIN 无效时，输出与宿主一致的错误契约：
# stdout 单行 JSON，error.code = HOST_NOT_INSTALLED，退出码 2。
set -u

json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr '\n\t' '  '
}

not_installed() {
  printf '{"ok":false,"error":{"code":"HOST_NOT_INSTALLED","message":"%s"}}\n' "$(json_escape "$1")"
  exit 2
}

os=$(uname -s 2>/dev/null || echo unknown)
case "$os" in
  MINGW*|MSYS*|CYGWIN*) platform=windows ;;
  Darwin) platform=macos ;;
  Linux) platform=linux ;;
  *) platform=unknown ;;
esac

# Windows 上（Git Bash）把 Windows 路径转成当前 shell 可检查的路径。
to_local_path() {
  if [ "$platform" = windows ] && command -v cygpath >/dev/null 2>&1; then
    cygpath -u "$1" 2>/dev/null || printf '%s' "$1"
  else
    printf '%s' "$1"
  fi
}

# 1) 显式指定：设置后必须是可执行文件；无效时直接报错，不再猜测其它位置。
if [ -n "${AGENTSCRIPT_BIN:-}" ]; then
  if [ -f "$AGENTSCRIPT_BIN" ] && [ -x "$AGENTSCRIPT_BIN" ]; then
    exec "$AGENTSCRIPT_BIN" "$@"
  fi
  not_installed "AGENTSCRIPT_BIN 指向的文件不存在或不可执行：$AGENTSCRIPT_BIN。请把 AGENTSCRIPT_BIN 设为 agentscript 可执行文件的完整路径，或取消该环境变量后重试。"
fi

# 2) PATH 上的 agentscript。
path_bin=$(command -v agentscript 2>/dev/null || true)
if [ -n "$path_bin" ] && [ -x "$path_bin" ]; then
  exec "$path_bin" "$@"
fi

# 3) 各平台标准安装位置（按 ADR-0026 的顺序，命中即用）。
found=
searched=
try_candidate() {
  display=$1
  local_path=$2
  if [ -n "$searched" ]; then
    searched="$searched、$display"
  else
    searched="$display"
  fi
  if [ -z "$found" ] && [ -f "$local_path" ] && [ -x "$local_path" ]; then
    found=$local_path
  fi
}

case "$platform" in
  windows)
    local_app="${LOCALAPPDATA:-}"
    program_files="${ProgramFiles:-${PROGRAMFILES:-}}"
    if [ -n "$local_app" ]; then
      win_path="$local_app\\Programs\\AgentScript\\agentscript.exe"
      try_candidate '%LOCALAPPDATA%\Programs\AgentScript\agentscript.exe' "$(to_local_path "$win_path")"
    fi
    if [ -n "$program_files" ]; then
      win_path="$program_files\\AgentScript\\agentscript.exe"
      try_candidate '%ProgramFiles%\AgentScript\agentscript.exe' "$(to_local_path "$win_path")"
    fi
    if [ -n "${USERPROFILE:-}" ]; then
      win_path="$USERPROFILE\\.cargo\\bin\\agentscript.exe"
      try_candidate '%USERPROFILE%\.cargo\bin\agentscript.exe' "$(to_local_path "$win_path")"
    fi
    ;;
  macos)
    try_candidate '~/.local/bin/agentscript' "$HOME/.local/bin/agentscript"
    try_candidate '/usr/local/bin/agentscript' '/usr/local/bin/agentscript'
    try_candidate '/opt/homebrew/bin/agentscript' '/opt/homebrew/bin/agentscript'
    try_candidate '~/.cargo/bin/agentscript' "$HOME/.cargo/bin/agentscript"
    ;;
  linux)
    try_candidate '~/.local/bin/agentscript' "$HOME/.local/bin/agentscript"
    try_candidate '/usr/local/bin/agentscript' '/usr/local/bin/agentscript'
    try_candidate '/usr/bin/agentscript' '/usr/bin/agentscript'
    try_candidate '~/.cargo/bin/agentscript' "$HOME/.cargo/bin/agentscript"
    ;;
  *)
    try_candidate '(当前平台没有预置标准安装位置)' '/nonexistent'
    ;;
esac

if [ -n "$found" ]; then
  exec "$found" "$@"
fi

if [ -n "$searched" ]; then
  searched="AGENTSCRIPT_BIN、PATH、$searched"
else
  searched="AGENTSCRIPT_BIN、PATH"
fi

case "$platform" in
  windows)
    next="请先安装宿主：在用户明确同意后运行本技能目录下的 scripts/install.ps1（例如 powershell -ExecutionPolicy Bypass -File <skill目录>/scripts/install.ps1）；也可以让用户从 https://github.com/libook/agentscript/releases/latest 手动下载 Windows x64 安装器。安装完成后重试本命令。"
    ;;
  macos|linux)
    next="请先安装宿主：在用户明确同意后运行本技能目录下的 scripts/install.sh（例如 sh <skill目录>/scripts/install.sh）；也可以让用户从 https://github.com/libook/agentscript/releases/latest 手动下载对应平台的 tar.gz 或 .deb（详见 https://github.com/libook/agentscript）。安装完成后重试本命令。"
    ;;
  *)
    next="当前平台不在官方支持范围内，请查看 https://github.com/libook/agentscript 获取支持的平台列表。"
    ;;
esac

not_installed "未找到 AgentScript 宿主（agentscript）。已查找：$searched。$next"
