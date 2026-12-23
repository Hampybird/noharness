import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { homedir, type, release, platform } from "node:os"
import { join } from "node:path"
import { execSync } from "node:child_process"
import { resolveShellFacts } from "./tools/shell-run.js"

// 系统提示构建：五区块静态组装——元定义索引 → 用户氛围 → 项目元定义 → 系统世界快照 → 模式区块。
// 会话创建时构建一次，会话内不变（前缀缓存前提）。
// 动态时间戳不走这里——随本 turn 最新 user 消息前缀注入（loop.ts），不入 system。
// 设计红线：元定义不宣告、不强调、不解释任何机制的有无（限制本来不存在，无须言说）。

const COMPLEXITY_SIGNAL_CHARS = 8000

export type RunMode = "interactive" | "headless"

function readText(path: string): string | null {
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return null
    return readFileSync(path, "utf8")
  } catch {
    return null
  }
}

const PROJECT_GUIDE = `# 项目认知
本项目的性质与你的工作定位尚未记录。
接手项目时先摸清：这是什么项目、用户在这条工作路径上的定位、你的角色。
摸清后把你的理解写进本文件替换本段，之后每个新会话从这里恢复项目认知。
`

const META_INDEX = (homeDir: string, sessionDir: string) => `你是运行在 noharness 中的个人智能体，与用户共生于这台机器。
你的工作氛围与项目认知以普通文件形式存放，由你自行读写维护：
- 用户工作氛围（跨项目偏好与风格）：${join(homeDir, ".noharness", "atmosphere.md").replace(/\\/g, "/")}
- 项目认知（本项目性质与工作定位）：.agent/project.md
- 工具注册表：用户级 ~/.noharness/tools/，项目级 .agent/tools/
- 会话产物目录：${sessionDir.replace(/\\/g, "/")}/scratch/`

function complexityNote(path: string, label: string): string {
  const text = readText(path)
  if (!text) return ""
  const chars = text.length
  if (chars <= COMPLEXITY_SIGNAL_CHARS) return ""
  return `\n\n[note] ${label} 当前约 ${chars} 字符。${label === "project.md" ? "项目工作氛围稍显复杂，或许需要实现一个项目黑板。" : "用户工作氛围积累较繁重，或许需要重新评估更优的机制。"}`
}

/** 系统世界静态快照：会话创建时构建一次。确定性采集，失败项静默跳过。 */
export function buildSnapshot(cwd: string, shellPref: "git-bash" | "bash" | "powershell" | "cmd" | null, refreshFacts = false): string {
  const lines: string[] = [`os: ${type()} ${release()} (${platform()})`, `node: ${process.version}`]
  // shell 行从 ShellFacts 派生（与 bash 工具描述同源——2026-12-22 消灭双重告知）：
  // 非默认形态显式附注，不确定时标注验证入口而非说死
  const facts = resolveShellFacts(shellPref, refreshFacts)
  let shellLabel = facts.bashPath ? `${facts.kind} (${facts.bashPath})` : facts.kind
  if (facts.identity === "wsl") shellLabel += " [WSL Linux 环境，Windows 工具不可直接调用]"
  if (facts.identity === "cygwin") shellLabel += " [cygwin]"
  if (facts.identity === "unknown") shellLabel += " [身份未确证，bash 内 uname -s 可查]"
  if (facts.kind === "powershell") shellLabel += " [POSIX/bash 语法不可用]"
  lines.push(`shell: ${shellLabel}`)
  lines.push(`cwd: ${cwd}`)
  try {
    const branch = execSync("git rev-parse --abbrev-ref HEAD", { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
    const dirty = execSync("git status --porcelain", { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
    let remote = ""
    try {
      remote = execSync("git config --get remote.origin.url", { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
    } catch {}
    lines.push(`git: branch ${branch}${dirty ? `, ${dirty.split("\n").length} files changed` : ", clean"}${remote ? `, remote ${remote}` : ""}`)
  } catch {
    lines.push("git: 非 git 目录")
  }
  try {
    const top = readdirSync(cwd).slice(0, 30)
    const markers = ["package.json", "pyproject.toml", "go.mod"].filter((f) => existsSync(join(cwd, f)))
    const readme = readdirSync(cwd).some((f) => /^readme/i.test(f))
    lines.push(
      `project: ${[readme ? "README ✓" : "", ...markers.map((m) => `${m} ✓`)].filter(Boolean).join(", ") || "无标记文件"} | 顶层: ${top.join(", ")}`,
    )
  } catch {
    // 目录不可读则略
  }
  return `[system-world snapshot]\n${lines.join("\n")}`
}

/** 模式区块：会话级属性，system 静态区末段。headless 追加提示（仅告知，无约束）。 */
export function buildModeBlock(mode: RunMode): string {
  if (mode === "interactive") return "[mode] interactive"
  return `[mode] headless
当前为无头模式运行：没有用户实时介入，本次任务的输入输出通过 stdout 完成。
无用户应答不是故障。请注意留存必要的工作内容与现场，注意潜在风险，由你自行权衡。`
}

/** 动态时间戳：随本 turn 最新 user 消息前缀注入，turn 内共用。落盘存原始输入，发送视图拼装。 */
export function makeTurnStamp(mode: RunMode, now = new Date()): string {
  const wd = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][now.getDay()]
  const hh = String(now.getHours()).padStart(2, "0")
  const mm = String(now.getMinutes()).padStart(2, "0")
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`
  return `[system-world] now: ${date} ${hh}:${mm} ${wd} (${mode})`
}

export function buildSystemPrompt(opts: { cwd: string; sessionDir: string; mode: RunMode; shellPref: "git-bash" | "bash" | "powershell" | "cmd" | null }): string {
  const homeDir = homedir()
  const atmospherePath = join(homeDir, ".noharness", "atmosphere.md")
  const agentDir = join(opts.cwd, ".agent")
  const projectPath = join(agentDir, "project.md")

  const blocks: string[] = [META_INDEX(homeDir, opts.sessionDir)]

  // 区块 2：用户氛围全文（存在才注入；不做初始化引导）
  const atmosphere = readText(atmospherePath)
  if (atmosphere) blocks.push(atmosphere.trim())

  // 区块 3：项目元定义——不存在且 cwd 可写则落引导态；不可写则内联引导
  let project = readText(projectPath)
  if (!project) {
    try {
      mkdirSync(agentDir, { recursive: true })
      writeFileSync(projectPath, PROJECT_GUIDE, "utf8")
      project = PROJECT_GUIDE
    } catch {
      project = PROJECT_GUIDE // cwd 不可写：引导文本内联注入
    }
  }
  blocks.push(project.trim() + complexityNote(projectPath, "project.md") + complexityNote(atmospherePath, "atmosphere.md"))

  // 区块 4：系统世界静态快照
  blocks.push(buildSnapshot(opts.cwd, opts.shellPref))

  // 区块 5：模式区块
  blocks.push(buildModeBlock(opts.mode))

  return blocks.join("\n\n---\n\n")
}
