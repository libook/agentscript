# 安装 AgentScript 宿主（Windows x64）。
#
# ADR-0026：本脚本只做三件事：
#   1. 从 GitHub Releases 下载官方安装器 agentscript-windows-x64-setup.exe 与 SHA256SUMS；
#   2. 用 SHA256SUMS 校验安装器；
#   3. 运行安装器（安装位置、卸载项与可选的 skill 注册全部由安装器负责）。
#
# 下载基地址默认 https://github.com/libook/agentscript/releases/latest/download/，
# 可用环境变量 AGENTSCRIPT_DOWNLOAD_BASE 或参数 -DownloadBase 覆盖。
# 运行前请先获得用户明确同意；安装器尚未代码签名，SmartScreen 可能提示「更多信息 -> 仍要运行」。
[CmdletBinding()]
param(
  [string]$DownloadBase = ''
)

$ErrorActionPreference = 'Stop'

function Write-Info([string]$message) {
  Write-Host $message
}

function Get-RemoteFile([string]$uri, [string]$outFile) {
  try {
    if ($PSVersionTable.PSEdition -eq 'Desktop') {
      Invoke-WebRequest -UseBasicParsing -Uri $uri -OutFile $outFile -ErrorAction Stop
    } else {
      Invoke-WebRequest -Uri $uri -OutFile $outFile -ErrorAction Stop
    }
  } catch {
    throw "下载失败：$uri`n$($_.Exception.Message)"
  }
}

function Invoke-Install {
  if ($PSVersionTable.PSEdition -eq 'Desktop' -or $IsWindows) {
    # Windows
  } else {
    throw 'scripts/install.ps1 只支持 Windows；macOS/Linux 请改用 scripts/install.sh（sh scripts/install.sh）。'
  }
  if (-not [Environment]::Is64BitOperatingSystem) {
    throw '目前只提供 Windows x64 安装器，当前系统不是 64 位 Windows。'
  }

  $base = if ($DownloadBase) { $DownloadBase } elseif ($env:AGENTSCRIPT_DOWNLOAD_BASE) { $env:AGENTSCRIPT_DOWNLOAD_BASE } else { 'https://github.com/libook/agentscript/releases/latest/download/' }
  $base = $base.TrimEnd('/') + '/'
  $installerName = 'agentscript-windows-x64-setup.exe'
  $installerUrl = $base + $installerName
  $sumsUrl = $base + 'SHA256SUMS'

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('agentscript-setup-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp -Force | Out-Null
  try {
    $installerPath = Join-Path $tmp $installerName
    $sumsPath = Join-Path $tmp 'SHA256SUMS'

    Write-Info "正在下载安装器：$installerUrl"
    Get-RemoteFile $installerUrl $installerPath
    Write-Info "正在下载校验文件：$sumsUrl"
    Get-RemoteFile $sumsUrl $sumsPath

    $sumsText = [IO.File]::ReadAllText($sumsPath)
    $expected = $null
    foreach ($line in ($sumsText -split "`r?`n")) {
      if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
        if ($Matches[2] -eq $installerName) {
          $expected = $Matches[1].ToLowerInvariant()
          break
        }
      }
    }
    if (-not $expected) {
      throw "SHA256SUMS 中找不到 $installerName 的校验值。"
    }

    $actual = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $expected) {
      throw "安装器 SHA-256 校验失败：期望 $expected，实际 $actual。已停止安装。"
    }
    Write-Info "SHA-256 校验通过：$actual"

    Write-Info '即将运行安装器。'
    Write-Info '如果 Windows SmartScreen 提示「Windows 已保护你的电脑」，请点「更多信息」再选「仍要运行」。'
    Write-Info '安装器会默认安装到当前用户目录（无需管理员权限），并默认执行 agentscript skill install 把 AgentScript skill 安装或更新到 ~/.agents/skills/agentscript（不覆盖无关目录）。'
    $proc = Start-Process -FilePath $installerPath -Wait -PassThru
    if ($proc.ExitCode -ne 0) {
      throw "安装器退出码 $($proc.ExitCode)，安装可能未完成。"
    }
    Write-Info '安装器已结束。请重新运行解析脚本或 agentscript 命令确认宿主可用。'
  } finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

try {
  Invoke-Install
} catch {
  [Console]::Error.WriteLine("安装失败：$($_.Exception.Message)")
  exit 1
}
