# AgentScript skill 解析脚本（Resolver）：定位宿主并原样转发参数。
# 查找顺序（ADR-0026）：AGENTSCRIPT_BIN -> PATH 上的 agentscript -> 各平台标准安装位置
# （含 Cargo 用户级安装目录 ~/.cargo/bin、 %USERPROFILE%\.cargo\bin 作为回退）。
# 只调用本机宿主，不下载、不安装、不升级，也不修改 PATH。
# 找不到宿主或 AGENTSCRIPT_BIN 无效时，输出与宿主一致的错误契约：
# stdout 单行 JSON，error.code = HOST_NOT_INSTALLED，退出码 2。

$ErrorActionPreference = 'Stop'
# 脚本级参数先保存下来：函数内的自动变量 $args 是函数自己的参数。
$scriptArgs = @($args)

$platform = if (($PSVersionTable.PSEdition -eq 'Desktop') -or $IsWindows) {
  'windows'
} elseif ($IsMacOS) {
  'macos'
} elseif ($IsLinux) {
  'linux'
} else {
  'unknown'
}

function Write-NotInstalled([string]$message) {
  $payload = [ordered]@{
    ok    = $false
    error = [ordered]@{
      code    = 'HOST_NOT_INSTALLED'
      message = $message
    }
  }
  Write-Output ($payload | ConvertTo-Json -Compress -Depth 4)
  exit 2
}

function Invoke-Host([string]$bin) {
  & $bin @scriptArgs
  if ($null -ne $LASTEXITCODE) {
    exit $LASTEXITCODE
  }
  exit 0
}

# 1) 显式指定：设置后必须是存在的文件；无效时直接报错，不再猜测其它位置。
$explicit = $env:AGENTSCRIPT_BIN
if (-not [string]::IsNullOrEmpty($explicit)) {
  if (Test-Path -LiteralPath $explicit -PathType Leaf) {
    Invoke-Host $explicit
  }
  Write-NotInstalled "AGENTSCRIPT_BIN 指向的文件不存在或不可执行：$explicit。请把 AGENTSCRIPT_BIN 设为 agentscript 可执行文件的完整路径，或取消该环境变量后重试。"
}

# 2) PATH 上的 agentscript.exe / agentscript。
$cmd = Get-Command agentscript -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($cmd -and $cmd.Source) {
  Invoke-Host $cmd.Source
}

# 3) 各平台标准安装位置（按 ADR-0026 的顺序，命中即用）。
$candidates = @()
if ($platform -eq 'windows') {
  if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\AgentScript\agentscript.exe') }
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'AgentScript\agentscript.exe') }
  if ($env:USERPROFILE) { $candidates += (Join-Path $env:USERPROFILE '.cargo\bin\agentscript.exe') }
} elseif ($platform -eq 'macos') {
  if ($HOME) { $candidates += (Join-Path $HOME '.local/bin/agentscript') }
  $candidates += '/usr/local/bin/agentscript'
  $candidates += '/opt/homebrew/bin/agentscript'
  if ($HOME) { $candidates += (Join-Path $HOME '.cargo/bin/agentscript') }
} elseif ($platform -eq 'linux') {
  if ($HOME) { $candidates += (Join-Path $HOME '.local/bin/agentscript') }
  $candidates += '/usr/local/bin/agentscript'
  $candidates += '/usr/bin/agentscript'
  if ($HOME) { $candidates += (Join-Path $HOME '.cargo/bin/agentscript') }
}

foreach ($candidate in $candidates) {
  if (Test-Path -LiteralPath $candidate -PathType Leaf) {
    Invoke-Host $candidate
  }
}

$searched = @('AGENTSCRIPT_BIN', 'PATH') + $candidates
$searchedText = $searched -join '、'
$next = if ($platform -eq 'windows') {
  '请先安装宿主：在用户明确同意后运行本技能目录下的 scripts/install.ps1（例如 powershell -ExecutionPolicy Bypass -File <skill目录>\scripts\install.ps1）；也可以让用户从 https://github.com/libook/agentscript/releases/latest 手动下载 Windows x64 安装器。安装完成后重试本命令。'
} elseif ($platform -eq 'macos' -or $platform -eq 'linux') {
  '请先安装宿主：在用户明确同意后运行本技能目录下的 scripts/install.sh（例如 sh <skill目录>/scripts/install.sh）；也可以让用户从 https://github.com/libook/agentscript/releases/latest 手动下载对应平台的 tar.gz 或 .deb（详见 https://github.com/libook/agentscript）。安装完成后重试本命令。'
} else {
  '当前平台不在官方支持范围内，请查看 https://github.com/libook/agentscript 获取支持的平台列表。'
}
Write-NotInstalled "未找到 AgentScript 宿主（agentscript）。已查找：$searchedText。$next"
