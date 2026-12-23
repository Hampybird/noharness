import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { truncateOutput } from "./types.js"

// shell 执行核心：bash 与注册工具共用。
// 平台分派（2026-12-18 跨平台 bootstrap）：win32 走 git-bash/powershell/cmd 探测；
// POSIX 恒走系统 bash（pref 仅 win32 有意义——mac 上配 powershell/cmd 是配置错误，不陪葬）。
export type ShellPref = "git-bash" | "bash" | "powershell" | "cmd" | null

export type ShellChoice =
  | { kind: "git-bash"; bashPath: string }
  | { kind: "bash"; bashPath: string }
  | { kind: "powershell" }
  | { kind: "cmd" }

// ---- ShellFacts：shell 环境单一事实源（2026-12-22）----
// 背景：名字级探测（where/路径）会把 WSL 启动器/cygwin 误标成 git-bash，而信息面
// （工具描述/snapshot）各自为政互相矛盾——工具描述模块期恒说 git-bash，snapshot 说
// 探测结果，模型收到双重告知。修法：一切信息面从 ShellFacts 派生。
// identity 是行为级身份（uname -s 确证，区分 MSYS/WSL/cygwin），verified=false 表示
// 验证未成功（此时描述必须承认不确定并给模型自查引导，不说死）。
export type ShellIdentity = "msys" | "posix" | "wsl" | "cygwin" | "unknown" | "non-bash"

export interface ShellFacts {
  kind: ShellChoice["kind"]
  bashPath?: string
  identity: ShellIdentity
  /** true = 身份已确证（行为级 uname 或平台常识）；false = 不确定，信息面须给自查引导 */
  verified: boolean
}

/** 行为级身份验证：uname -s 一条命令区分 MSYS(MINGW)/WSL(Linux)/cygwin(CYGWIN)。
 *  导出供 smoke 断言（本机真 git-bash/真 WSL 启动器两个真实身份直接可测）。 */
export function verifyBash(bashPath: string): { identity: ShellIdentity; verified: boolean } {
  try {
    const r = spawnSync(bashPath, ["-lc", "uname -s"], { encoding: "utf8", timeout: 3000, windowsHide: true })
    const out = (r.stdout ?? "").trim()
    if (/^(MINGW|MSYS|UMINGW)/i.test(out)) return { identity: "msys", verified: true }
    if (/^Linux/i.test(out)) return { identity: "wsl", verified: true }
    if (/^CYGWIN/i.test(out)) return { identity: "cygwin", verified: true }
    // 有输出但非已知形态（商店 stub 的安装提示、怪异 bash）：不确定，交给描述层引导自查
    return { identity: "unknown", verified: false }
  } catch {
    return { identity: "unknown", verified: false }
  }
}

let factsCached: ShellFacts | null = null

/** 解析 shell 环境事实（探测 + 懒行为验证，进程内缓存单次成本）。
 *  refresh=true 强制重探测（smoke 测多 pref 场景用；生产路径不传——pref 进程内恒定）。
 *  POSIX 平台 /bin/bash 是平台常识（恒普通 bash），免 uname 直接确证；
 *  win32 的 bash（Git 路径候选或 where 抓到的任何 bash）一律过 uname——本机实测：
 *  where bash 的 WindowsApps\bash.exe 是真 WSL 启动器，名字级探测无法区分。 */
export function resolveShellFacts(pref: ShellPref, refresh = false): ShellFacts {
  if (factsCached && !refresh) return factsCached
  const shell = detectShell(pref)
  if (process.platform !== "win32") {
    const bash = shell.kind === "bash" ? shell : { bashPath: "bash" }
    return (factsCached = { kind: "bash", bashPath: bash.bashPath, identity: "posix", verified: true })
  }
  if (shell.kind !== "git-bash" && shell.kind !== "bash") {
    return (factsCached = { kind: shell.kind, identity: "non-bash", verified: false })
  }
  const v = verifyBash(shell.bashPath)
  return (factsCached = { kind: shell.kind, bashPath: shell.bashPath, identity: v.identity, verified: v.verified })
}

let cached: ShellChoice | null = null

/** POSIX bash 探测：常见绝对路径表 → which → PATH 兜底。mac /bin/bash 恒在（系统自带 3.2）。 */
function detectPosixBash(): ShellChoice {
  const candidates = ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash", "/opt/homebrew/bin/bash"]
  for (const p of candidates) {
    if (existsSync(p)) return (cached = { kind: "bash", bashPath: p })
  }
  try {
    const which = spawnSync("which", ["bash"], { encoding: "utf8" })
    if (which.status === 0 && which.stdout.trim()) {
      return (cached = { kind: "bash", bashPath: which.stdout.trim().split("\n")[0]! })
    }
  } catch {
    // which 不可用走 PATH 兜底
  }
  return (cached = { kind: "bash", bashPath: "bash" })
}

export function detectShell(pref: ShellPref): ShellChoice {
  if (process.platform !== "win32") return detectPosixBash()
  if (pref === "powershell") return { kind: "powershell" }
  if (pref === "cmd") return { kind: "cmd" }
  if (cached) return cached
  const candidates = ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files (x86)\\Git\\bin\\bash.exe"]
  for (const p of candidates) {
    if (existsSync(p)) return (cached = { kind: "git-bash", bashPath: p })
  }
  try {
    const where = spawnSync("where", ["bash"], { encoding: "utf8" })
    if (where.status === 0) {
      const lines = where.stdout.split("\n").map((l) => l.trim()).filter(Boolean)
      const gitBash = lines.find((l) => /git/i.test(l) && !/system32/i.test(l))
      if (gitBash) return (cached = { kind: "git-bash", bashPath: gitBash })
      // 任意非 system32 的 bash（可能是 WSL 启动器/cygwin/MSYS2）：kind 不谎称 git-bash，
      // 真实身份由 resolveShellFacts 的 uname 行为验证裁决（本机实证 WindowsApps\bash.exe
      // 是真 WSL 启动器，名字级探测无法区分）
      const anyBash = lines.find((l) => !/system32/i.test(l))
      if (anyBash) return (cached = { kind: "bash", bashPath: anyBash })
    }
  } catch {
    // where 不可用走回退
  }
  return { kind: "powershell" }
}

export function killTree(child: ChildProcess): void {
  if (child.pid == null) return
  if (process.platform !== "win32") {
    // POSIX：spawn 时 detached=true（独立进程组），负 pid 杀整组——等价 taskkill /T
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch {
      try {
        child.kill("SIGKILL")
      } catch {
        // 已退出，忽略
      }
    }
    return
  }
  try {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true })
  } catch {
    child.kill("SIGKILL")
  }
}

export interface ShellRunOptions {
  command: string
  cwd: string
  timeoutMs?: number
  shellPref: ShellPref
  signal?: AbortSignal
  /** 大输出落盘目录（缺省不落盘） */
  scratchDir?: string
  scratchNamePrefix?: string
  /** 经进程 stdin 直接写入的数据（不经 shell，避免转义） */
  stdinData?: string
}

export interface ShellRunResult {
  exit_code: number | null
  output: string
  output_file?: string
  timedOut: boolean
  aborted: boolean
}

const DEFAULT_TIMEOUT_MS = 120000
// 时间预算硬上限（2026-12-21 bash 卡死根治）：模型传多大 timeout_ms 都不越过——
// 预算要可信，上限必须握在宿主手里，不能握在被执行的模型手里。
const MAX_TIMEOUT_MS = 600000
// kill 后宽限：close 不来则补杀 + destroy 流 + 强收（Esc 中断后最多卡 3s 必恢复）
const KILL_GRACE_MS = 3000
// exit 后宽限：进程已退但 stdio 被漏网孙进程持住时强收
const EXIT_GRACE_MS = 2000
const MAX_OUTPUT_CHARS = 30000

function destroyStreams(child: ChildProcess): void {
  try {
    child.stdin?.destroy()
    child.stdout?.destroy()
    child.stderr?.destroy()
  } catch {
    // 已销毁，忽略
  }
}

export async function runShellCommand(opts: ShellRunOptions): Promise<ShellRunResult> {
  const timeoutMs = Math.min(
    opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  )
  const shell = detectShell(opts.shellPref)
  const child =
    shell.kind === "git-bash"
      ? spawn(shell.bashPath, ["-lc", opts.command], {
          cwd: opts.cwd,
          windowsHide: true,
          env: { ...process.env, LANG: "zh_CN.UTF-8", LC_ALL: "zh_CN.UTF-8" },
        })
      : shell.kind === "bash"
        ? spawn(shell.bashPath, ["-lc", opts.command], {
            cwd: opts.cwd,
            detached: true, // 独立进程组，killTree 负 pid 杀整组
          })
        : shell.kind === "powershell"
          ? spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", opts.command], {
              cwd: opts.cwd,
              windowsHide: true,
            })
          : spawn("cmd.exe", ["/c", opts.command], { cwd: opts.cwd, windowsHide: true })

  return await new Promise<ShellRunResult>((resolve) => {
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let timedOut = false
    let aborted = false
    let settled = false
    let exitCode: number | null = null
    let spawnError: string | null = null
    let killGraceTimer: ReturnType<typeof setTimeout> | undefined
    let exitGraceTimer: ReturnType<typeof setTimeout> | undefined

    // 收口唯一入口（幂等）：close 正常触发 / exit 宽限超时 / kill 宽限超时三路汇合。
    // 背景（2026-12-21 bash 卡死根治）：close = 进程退出 + stdio 全关；Windows taskkill /T
    // 漏杀的孙进程会持有管道写端句柄 → stdout 永不 end → close 永不触发 → Promise 永挂
    // → scheduler 串行锁死（Esc 中断后"输入已排队"永不处理的根源）。故 kill/exit 后
    // 各设宽限期，到点补杀 + destroy 流 + 强 resolve，不再把收口押在 close 单点上。
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killGraceTimer) clearTimeout(killGraceTimer)
      if (exitGraceTimer) clearTimeout(exitGraceTimer)
      opts.signal?.removeEventListener("abort", onAbort)
      const stdout = Buffer.concat(outChunks).toString("utf8")
      const stderr = Buffer.concat(errChunks).toString("utf8")
      let combined = spawnError ?? stdout
      if (!spawnError && stderr.trim()) combined += (combined ? "\n" : "") + "[stderr]\n" + stderr
      if (aborted) combined += "\n[被用户中断]"
      if (timedOut) combined += `\n[timed out after ${timeoutMs}ms]`

      const { text, elided } = truncateOutput(combined)
      let outputFile: string | undefined
      if (elided > 0 && opts.scratchDir) {
        mkdirSync(opts.scratchDir, { recursive: true })
        outputFile = join(opts.scratchDir, `${opts.scratchNamePrefix ?? "cmd"}-${Date.now()}-${Math.floor(Math.random() * 1e4)}.txt`)
        writeFileSync(outputFile, combined, "utf8")
      }
      resolve({ exit_code: exitCode, output: text, output_file: outputFile, timedOut, aborted })
    }

    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
      killGraceTimer = setTimeout(() => {
        killTree(child) // 二次补杀
        destroyStreams(child)
        finish()
      }, KILL_GRACE_MS)
    }, timeoutMs)
    const onAbort = () => {
      aborted = true
      killTree(child)
      killGraceTimer = setTimeout(() => {
        killTree(child) // 二次补杀
        destroyStreams(child)
        finish()
      }, KILL_GRACE_MS)
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true })

    child.stdout?.on("data", (c: Buffer) => outChunks.push(c))
    child.stderr?.on("data", (c: Buffer) => errChunks.push(c))
    if (opts.stdinData != null) {
      child.stdin?.write(opts.stdinData)
      child.stdin?.end()
    }
    child.on("error", (err) => {
      spawnError = `进程启动失败: ${String(err)}`
      finish()
    })
    child.on("exit", (code) => {
      exitCode = code
      // 进程已退但 stdio 可能被漏网孙进程持住：宽限内 close 不来则 destroy 强收
      exitGraceTimer = setTimeout(() => {
        destroyStreams(child)
        finish()
      }, EXIT_GRACE_MS)
    })
    child.on("close", (code) => {
      exitCode = code
      finish()
    })
  })
}
