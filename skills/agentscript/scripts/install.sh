#!/bin/sh
# AgentScript 宿主与 skill 安装脚本（macOS Apple Silicon；Linux x64 / arm64，GNU 与 musl）。
# 单一来源：skills/agentscript/scripts/install.sh；发版时原样复制为 Release 资产 install.sh。
# 行为（ADR-0027）：
#   1. 检测平台、架构与 Linux libc，选对应 tar.gz（agentscript-*.tar.gz）；
#   2. 下载该 tar.gz 与 SHA256SUMS 并按 SHA-256 校验；
#   3. 解压并把 agentscript 原子替换到 ${AGENTSCRIPT_INSTALL_DIR:-$HOME/.local/bin}；
#   4. 停止可能正在运行的旧宿主，再调用 `agentscript skill install` 安装/更新 skill
#      （~/.agents/skills/agentscript）。
# 不调用 sudo、不修改 PATH、不改 shell 配置。下载基地址默认 GitHub Releases latest/download，
# 可用 AGENTSCRIPT_DOWNLOAD_BASE 覆盖；--version vX.Y.Z 指定版本。
set -eu

usage() {
  cat <<'EOF'
用法: install.sh [选项]
  --version vX.Y.Z     安装指定版本（默认最新版）
  --no-skill           只装宿主，不安装/更新 skill
  --skill-only         不装宿主，只对已安装的宿主执行 skill install（适用于 deb/AUR 用户）
  --force-skill        覆盖 ~/.agents/skills/agentscript 中非 AgentScript 的内容
  --libc gnu|musl      Linux 上强制指定 libc 类型（默认自动检测）
  -h, --help           显示本帮助

环境变量:
  AGENTSCRIPT_DOWNLOAD_BASE  覆盖下载基地址（默认 GitHub Releases latest/download）
  AGENTSCRIPT_INSTALL_DIR    覆盖宿主安装目录（默认 ~/.local/bin）
EOF
}

die() {
  printf '安装失败：%s\n' "$1" >&2
  exit 1
}

warn() {
  printf '提示：%s\n' "$1" >&2
}

version=''
no_skill=0
skill_only=0
force_skill=0
libc_override=''

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || die "--version 需要一个版本号，例如 v0.7.4"
      version=$2
      shift 2
      ;;
    --version=*)
      version=${1#*=}
      shift
      ;;
    --no-skill)
      no_skill=1
      shift
      ;;
    --skill-only)
      skill_only=1
      shift
      ;;
    --force-skill)
      force_skill=1
      shift
      ;;
    --libc)
      [ $# -ge 2 ] || die "--libc 需要 gnu 或 musl"
      libc_override=$2
      shift 2
      ;;
    --libc=*)
      libc_override=${1#*=}
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "未知参数：$1（运行 --help 查看用法）"
      ;;
  esac
done

if [ "$no_skill" -eq 1 ] && [ "$skill_only" -eq 1 ]; then
  die "--no-skill 与 --skill-only 不能同时使用"
fi

if [ -n "$version" ]; then
  case "$version" in
    v*.*.*) ;;
    [0-9]*.[0-9]*.[0-9]*) version="v$version" ;;
    *) die "--version 必须是 vX.Y.Z 或 X.Y.Z，实际：$version" ;;
  esac
  case "$version" in
    v[0-9]*.[0-9]*.[0-9]*) ;;
    *) die "--version 必须是 vX.Y.Z 或 X.Y.Z，实际：$version" ;;
  esac
fi

case "$libc_override" in
  ''|gnu|musl) ;;
  *) die "--libc 只能是 gnu 或 musl，实际：$libc_override" ;;
esac

if [ -z "${HOME:-}" ]; then
  die "未设置 HOME，无法确定安装目录"
fi

install_dir=${AGENTSCRIPT_INSTALL_DIR:-$HOME/.local/bin}
host_bin="$install_dir/agentscript"
skill_dir="$HOME/.agents/skills/agentscript"

os=$(uname -s 2>/dev/null || echo unknown)
arch=$(uname -m 2>/dev/null || echo unknown)
platform=''
asset=''

detect_libc() {
  if [ -n "$libc_override" ]; then
    printf '%s' "$libc_override"
    return 0
  fi
  if command -v ldd >/dev/null 2>&1; then
    if ldd --version 2>&1 | grep -qi musl; then
      printf 'musl'
      return 0
    fi
    printf 'gnu'
    return 0
  fi
  if ls /lib/ld-musl-*.so.1 >/dev/null 2>&1; then
    printf 'musl'
  else
    printf 'gnu'
  fi
}

resolve_platform() {
  case "$os" in
    Darwin)
      case "$arch" in
        arm64|aarch64)
          platform='macos'
          asset='agentscript-macos-arm64.tar.gz'
          ;;
        *)
          die "暂不支持 macOS $arch：官方只提供 Apple Silicon (arm64) 安装包；详见 https://github.com/libook/agentscript"
          ;;
      esac
      ;;
    Linux)
      case "$arch" in
        x86_64|amd64) larch='x64' ;;
        aarch64|arm64) larch='arm64' ;;
        *) die "暂不支持 Linux $arch：官方只提供 x64 与 arm64 安装包；详见 https://github.com/libook/agentscript" ;;
      esac
      libc=$(detect_libc)
      platform='linux'
      asset="agentscript-linux-${larch}-${libc}.tar.gz"
      ;;
    *)
      die "不支持的平台：$os $arch。支持 macOS Apple Silicon 与 Linux x64/arm64（GNU/musl）"
      ;;
  esac
}

resolve_platform
printf '检测到平台：%s %s（%s）\n' "$os" "$arch" "$asset"

base=''
if [ -n "${AGENTSCRIPT_DOWNLOAD_BASE:-}" ]; then
  base="${AGENTSCRIPT_DOWNLOAD_BASE%/}/"
elif [ -n "$version" ]; then
  base="https://github.com/libook/agentscript/releases/download/${version}/"
else
  base='https://github.com/libook/agentscript/releases/latest/download/'
fi

tmp=''
cleanup() {
  if [ -n "$tmp" ] && [ -d "$tmp" ]; then
    rm -rf "$tmp"
  fi
}
trap cleanup EXIT HUP INT TERM

download() {
  url=$1
  dest=$2
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$dest" "$url"
  else
    die "需要 curl 或 wget 才能下载：$url"
  fi
}

sha256_of() {
  file=$1
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print $NF}'
  else
    die "找不到 sha256sum / shasum / openssl，无法校验下载内容"
  fi
}

find_host() {
  for candidate in "$host_bin" /usr/local/bin/agentscript /usr/bin/agentscript "$HOME/.local/bin/agentscript" "$HOME/.cargo/bin/agentscript"; do
    if [ -x "$candidate" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  if command -v agentscript >/dev/null 2>&1; then
    command -v agentscript
    return 0
  fi
  return 1
}

run_skill_install() {
  bin=$1
  if [ "$force_skill" -eq 1 ]; then
    if out=$("$bin" skill install --force 2>&1); then
      return 0
    fi
  else
    if out=$("$bin" skill install 2>&1); then
      return 0
    fi
  fi
  printf '%s\n' "$out" >&2
  return 1
}

next_steps() {
  pair_bin=$1
  printf '\n下一步：\n'
  printf '  1) 安装浏览器扩展：Chrome/Edge 从 https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj 安装；Firefox 从 https://addons.mozilla.org/addon/agentscript/ 安装。\n'
  printf '  2) 配对（一次）：运行\n       %s pair\n     或让已安装 AgentScript skill 的 Agent 生成配对链接，在已装扩展的浏览器中打开并点「确认连接」。\n' "$pair_bin"
  printf '  3) 把需求交给 Agent；skill 位于 %s\n' "$skill_dir"
}

if [ "$skill_only" -eq 1 ]; then
  host=$(find_host) || die "没有找到已安装的宿主，无法执行 --skill-only；请先安装宿主（或去掉 --skill-only）"
  if ! run_skill_install "$host"; then
    die "skill install 失败（宿主：$host）"
  fi
  printf '已安装/更新 skill：%s\n' "$skill_dir"
  next_steps "$host"
  exit 0
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/agentscript-install.XXXXXX")
sums_path="$tmp/SHA256SUMS"
asset_path="$tmp/$asset"

printf '正在下载 %s%s\n' "$base" "$asset"
download "${base}${asset}" "$asset_path" || die "下载失败：${base}${asset}"
download "${base}SHA256SUMS" "$sums_path" || die "下载失败：${base}SHA256SUMS"

expected=$(awk -v name="$asset" '$2 == name || $2 == ("*" name) { print $1; exit }' "$sums_path")
if [ -z "$expected" ]; then
  die "SHA256SUMS 中找不到 $asset 的校验值"
fi
expected=$(printf '%s' "$expected" | tr 'A-F' 'a-f')
actual=$(sha256_of "$asset_path" | tr 'A-F' 'a-f')
if [ "$actual" != "$expected" ]; then
  die "$asset 的 SHA-256 校验失败（期望 $expected，实际 $actual），已停止安装"
fi
printf 'SHA-256 校验通过：%s\n' "$actual"

mkdir -p "$tmp/extract"
if ! tar -xzf "$asset_path" -C "$tmp/extract" agentscript; then
  die "解压 $asset 失败（需要 tar 与 gzip）"
fi
new_bin="$tmp/extract/agentscript"
if [ ! -f "$new_bin" ]; then
  die "安装包内没有 agentscript 可执行文件"
fi

mkdir -p "$install_dir"
staged="$install_dir/.agentscript.new.$$"
cp "$new_bin" "$staged"
chmod 755 "$staged"
mv -f "$staged" "$host_bin"
printf '已安装宿主：%s\n' "$host_bin"

# 若旧宿主正在运行，先让它优雅退出，下一次调用会启动刚装好的新版本。
"$host_bin" stop >/dev/null 2>&1 || true

if [ "$no_skill" -eq 0 ]; then
  if ! run_skill_install "$host_bin"; then
    die "宿主已安装，但 skill install 失败（宿主：$host_bin）"
  fi
  printf '已安装/更新 skill：%s\n' "$skill_dir"
else
  printf '已按 --no-skill 跳过 skill 安装\n'
fi

next_steps "$host_bin"
