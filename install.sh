#!/usr/bin/env bash
# noharness 快速开始（POSIX 轨：macOS / Linux / git-bash）
# bootstrap 是最后一个手写脚本——装完即把写脚本的权力交还 noharness。
# 流程：deps 检查 → 获取源码（release 快照分支）→ npm ci → build → link → config 模板 → 首跑验证。
#
# 测试/自定义环境变量：
#   NOH_REPO_URL     仓库地址（默认官方仓库；fork 自测时可覆盖）
#   NOH_BRANCH       分支，默认 release（官方发布分支）
#   NOH_INSTALL_DIR  源码目录，默认 ~/.noharness/repo
#   NOH_CONFIG_DIR   config 目录，默认 ~/.noharness（config.json 已存在则保留不动）
#   NOH_SKIP_LINK=1  跳过 npm link（不动全局 PATH）
set -euo pipefail

REPO_URL="${NOH_REPO_URL:-https://github.com/Hampybird/noharness}"
BRANCH="${NOH_BRANCH:-release}"
INSTALL_DIR="${NOH_INSTALL_DIR:-$HOME/.noharness/repo}"

say() { printf '\033[1;36m[noharness]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[noharness]\033[0m %s\n' "$*" >&2; exit 1; }

say "快速开始：deps 检查 → 源码 → 构建 → 注册 PATH → config 模板"
say "安装目录：$INSTALL_DIR（分支 $BRANCH）"

# ── 1. deps 检查 ──────────────────────────────────────────────
command -v node >/dev/null 2>&1 || die "未找到 node。先装 Node.js ≥ 20：https://nodejs.org 或 nvm install 20"
NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
[ "$NODE_MAJOR" -ge 20 ] || die "需要 Node.js ≥ 20，当前 $(node -v)"
command -v git >/dev/null 2>&1 || die "未找到 git。macOS: xcode-select --install；Linux: 包管理器装 git"
say "deps ✓  node $(node -v) / git $(git --version | cut -d' ' -f3)"

# ── 2. 获取源码（release 分发快照，浅克隆）────────────────────
if [ -d "$INSTALL_DIR/.git" ]; then
  say "源码已存在，更新到 origin/$BRANCH 最新快照"
  git -C "$INSTALL_DIR" fetch --depth 1 origin "$BRANCH" || die "fetch 失败：检查网络 / NOH_REPO_URL"
  git -C "$INSTALL_DIR" reset --hard FETCH_HEAD || die "更新失败：$INSTALL_DIR 有本地改动，手动处理后再跑"
else
  say "克隆 $REPO_URL"
  git clone --depth 1 -b "$BRANCH" "$REPO_URL" "$INSTALL_DIR" \
    || die "克隆失败：检查仓库地址与网络（可用 NOH_REPO_URL 覆盖地址）"
fi
cd "$INSTALL_DIR"

# ── 3-4. 依赖 → 构建 ─────────────────────────────────────────
# npm ci 而非 install：严格按 package-lock.json 逐包 sha512 integrity 校验——
# registry 上同版本包内容被替换（供应链投毒）时直接安装失败。分发面防线。
say "npm ci（lock 逐包校验；首次较慢，vendor/ink 为内置 fork 不走网络）"
npm ci --no-fund --no-audit || die "依赖安装失败（lock integrity 校验未通过 = 依赖内容与锁定快照不符，请立即报告官方仓库）"
say "npm run build"
npm run build || die "构建失败"

# ── 5. 注册 PATH ─────────────────────────────────────────────
if [ "${NOH_SKIP_LINK:-0}" = "1" ]; then
  say "跳过 npm link（NOH_SKIP_LINK=1）"
else
  say "npm link：注册 noharness 进 PATH"
  npm link || die "npm link 失败（不影响使用：cd $INSTALL_DIR && npm start）"
fi

# ── 6. config 模板（已存在则不碰）────────────────────────────
CONFIG_DIR="${NOH_CONFIG_DIR:-$HOME/.noharness}"
CONFIG_FILE="$CONFIG_DIR/config.json"
if [ -f "$CONFIG_FILE" ]; then
  say "config 已存在，保留不动：$CONFIG_FILE"
else
  mkdir -p "$CONFIG_DIR"
  cat > "$CONFIG_FILE" <<'TEMPLATE'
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
TEMPLATE
  say "config 模板已生成：$CONFIG_FILE"
fi

# ── 7. 首跑验证 ──────────────────────────────────────────────
if command -v noharness >/dev/null 2>&1; then
  say "验证 ✓  $(noharness --version 2>/dev/null || echo "noharness 已可执行")"
else
  say "noharness 暂不在当前终端 PATH——重开终端生效；或临时用：cd $INSTALL_DIR && npm start"
fi

# ── 尾声：接下来 3 步 ────────────────────────────────────────
say "安装完成 ✓  接下来 3 步："
echo "  1) 设置 API key：export NOH_ANTHROPIC_KEY=sk-...   （写进 ~/.zshrc / ~/.bashrc 持久化）"
echo "  2) 编辑 $CONFIG_FILE：base_url 与模型 id 按你的 provider 调整（anthropic / openai 协议皆可）"
echo "  3) 运行 noharness —— 开始对话"
echo ""
echo "  平台适配（键位/剪贴板/主题）：把 $INSTALL_DIR/PORTING.md 丢给 noharness 自己搞定。"
