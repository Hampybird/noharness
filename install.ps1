# noharness 快速开始（Windows 轨：PowerShell 5.1+）
# bootstrap 是最后一个手写脚本——装完即把写脚本的权力交还 noharness。
# 流程与 install.sh 完全镜像：deps 检查 → 源码 → npm ci → build → link → config 模板 → 首跑验证。
#
# 用法：powershell -ExecutionPolicy Bypass -File install.ps1
#   或在线一行：
#     iex (irm https://raw.githubusercontent.com/Hampybird/noharness/release/install.ps1)
#
# 测试/自定义环境变量：
#   NOH_REPO_URL     仓库地址（默认官方仓库；fork 自测时可覆盖）
#   NOH_BRANCH       分支，默认 release（官方发布分支）
#   NOH_INSTALL_DIR  源码目录，默认 ~\.noharness\repo
#   NOH_SKIP_LINK=1  跳过 npm link（不动全局 PATH）

$ErrorActionPreference = "Stop"

$RepoUrl    = if ($env:NOH_REPO_URL)    { $env:NOH_REPO_URL }    else { "https://github.com/Hampybird/noharness" }
$Branch     = if ($env:NOH_BRANCH)      { $env:NOH_BRANCH }      else { "release" }
$InstallDir = if ($env:NOH_INSTALL_DIR) { $env:NOH_INSTALL_DIR } else { Join-Path $HOME ".noharness\repo" }
$ConfigDir  = if ($env:NOH_CONFIG_DIR)  { $env:NOH_CONFIG_DIR }  else { Join-Path $HOME ".noharness" }
$ConfigFile = Join-Path $ConfigDir "config.json"

function Say([string]$m) { Write-Host "[noharness] $m" -ForegroundColor Cyan }
function Die([string]$m) { Write-Host "[noharness] $m" -ForegroundColor Red; exit 1 }

Say "快速开始：deps 检查 → 源码 → 构建 → 注册 PATH → config 模板"
Say "安装目录：$InstallDir（分支 $Branch）"

# ── 1. deps 检查 ─────────────────────────────────────────────
try { $nodeVer = (& node -v).Trim() } catch {
  Die "未找到 node。先装 Node.js ≥ 20：winget install OpenJS.NodeJS.LTS 或 https://nodejs.org"
}
$nodeMajor = [int]($nodeVer -replace '^v', '' -split '\.')[0]
if ($nodeMajor -lt 20) { Die "需要 Node.js ≥ 20，当前 $nodeVer" }
try { $gitVer = (& git --version) } catch {
  Die "未找到 git。先装：winget install Git.Git 或 https://git-scm.com"
}
Say "deps ✓  node $nodeVer / $($gitVer -replace '^git version ', 'git ')"
# bash（git-bash）存在性：只警告不阻断——noharness 能在 powershell 回退下启动，
# 但 bash 工具会降级（POSIX 命令不可用）。探测逻辑与 src/tools/shell-run.ts 的 detectShell 同构：
# 标准路径候选 + where bash（排除 System32——那是 WSL 启动器）。
$bashHit = (Test-Path "C:\Program Files\Git\bin\bash.exe") -or (Test-Path "C:\Program Files (x86)\Git\bin\bash.exe")
if (-not $bashHit) {
  try {
    $whereBash = (& where.exe bash 2>$null) -split "\r?\n" | Where-Object { $_ -and $_ -notmatch "system32" -and $_ -match "git" }
    if ($whereBash) { $bashHit = $true }
  } catch { }
}
if ($bashHit) {
  Say "bash ✓  git-bash 可用"
} else {
  Say "[!] 未检测到 git-bash——bash 工具将回退 PowerShell，POSIX 命令不可用（安装仍继续）"
  Say "    建议：winget install Git.Git（自带 bash）；WSL-only 环境下 bash 工具会在运行时按 uname -s 确证身份并如实告知语义差异"
}


# ── 2. 获取源码（release 分发快照，浅克隆）────────────────────
if (Test-Path (Join-Path $InstallDir ".git")) {
  Say "源码已存在，更新到 origin/$Branch 最新快照"
  Push-Location $InstallDir
  & git fetch --depth 1 origin $Branch
  if ($LASTEXITCODE -ne 0) { Pop-Location; Die "fetch 失败：检查网络 / NOH_REPO_URL" }
  & git reset --hard FETCH_HEAD
  if ($LASTEXITCODE -ne 0) { Pop-Location; Die "更新失败：有本地改动，手动处理后再跑" }
  Pop-Location
} else {
  Say "克隆 $RepoUrl"
  & git clone --depth 1 -b $Branch $RepoUrl $InstallDir
  if ($LASTEXITCODE -ne 0) { Die "克隆失败：检查仓库地址与网络（可用 NOH_REPO_URL 覆盖地址）" }
}
Push-Location $InstallDir

# ── 3-4. 依赖 → 构建 ─────────────────────────────────────────
# npm ci 而非 install：严格按 package-lock.json 逐包 sha512 integrity 校验——
# registry 上同版本包内容被替换（供应链投毒）时直接安装失败。分发面防线。
Say "npm ci（lock 逐包校验；首次较慢，vendor/ink 为内置 fork 不走网络）"
& npm ci --no-fund --no-audit
if ($LASTEXITCODE -ne 0) { Pop-Location; Die "依赖安装失败（lock integrity 校验未通过 = 依赖内容与锁定快照不符，请立即报告官方仓库）" }
Say "npm run build"
& npm run build
if ($LASTEXITCODE -ne 0) { Pop-Location; Die "构建失败" }

# ── 5. 注册 PATH ─────────────────────────────────────────────
if ($env:NOH_SKIP_LINK -eq "1") {
  Say "跳过 npm link（NOH_SKIP_LINK=1）"
} else {
  Say "npm link：注册 noharness 进 PATH"
  & npm link
  if ($LASTEXITCODE -ne 0) { Pop-Location; Die "npm link 失败（不影响使用：cd $InstallDir; npm start）" }
}

# ── 6. config 模板（已存在则不碰）────────────────────────────
if (Test-Path $ConfigFile) {
  Say "config 已存在，保留不动：$ConfigFile"
} else {
  New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
  # 无 BOM 写入：PS5.1 默认 UTF8 带 BOM，BOM 会让 Node JSON.parse 炸掉
  $template = @'
{
  "default_model": "anthropic/claude-sonnet-4-5",
  "providers": {
    "anthropic": {
      "protocol": "anthropic",
      "base_url": "https://api.anthropic.com",
      "api_key_env": "NOH_ANTHROPIC_KEY",
      "models": [
        { "id": "claude-sonnet-4-5", "display_name": "Claude Sonnet 4.5", "context_window": 200000 }
      ]
    }
  }
}
'@
  [System.IO.File]::WriteAllText($ConfigFile, $template, (New-Object System.Text.UTF8Encoding $false))
  Say "config 模板已生成：$ConfigFile"
}
Pop-Location

# ── 7. 首跑验证 ──────────────────────────────────────────────
$noh = Get-Command noharness -ErrorAction SilentlyContinue
if ($noh) {
  $v = (& noharness --version 2>$null)
  Say "验证 ✓  $v"
} else {
  Say "noharness 暂不在当前终端 PATH——重开终端生效；或临时用：cd $InstallDir; npm start"
}

# ── 尾声：接下来 3 步 ────────────────────────────────────────
Say "安装完成 ✓  接下来 3 步："
Write-Host "  1) 设置 API key：setx NOH_ANTHROPIC_KEY `"sk-...`"   （重开终端生效；或当前会话 `$env:NOH_ANTHROPIC_KEY=...）"
Write-Host "  2) 编辑 $ConfigFile：base_url 与模型 id 按你的 provider 调整（anthropic / openai 协议皆可）"
Write-Host "  3) 运行 noharness（Windows Terminal）—— 开始对话"
Write-Host ""
Write-Host "  平台适配（键位/剪贴板/主题）：把 $(Join-Path $InstallDir 'PORTING.md') 丢给 noharness 自己搞定。"
