// shell-run 行为回归探针（2026-12-21 bash 卡死根治配套）：
// case A 正常路径 / case B 孤儿孙进程持管道（close 永不触发的真实卡死机理）+ 超时强收
// / case C abort 杀树快速返回。孤儿进程带 shellprobe-orphan 标记，跑完统一扫杀。
// 跑法：npx tsx scripts/shellprobe.mts
import { spawn } from "node:child_process"
import { runShellCommand } from "../src/tools/shell-run.js"

const cwd = process.cwd()
let failed = 0

function check(name: string, cond: boolean, detail?: string): void {
  const mark = cond ? "PASS" : "FAIL"
  console.log(`[${mark}] ${name}${detail ? ` (${detail})` : ""}`)
  if (!cond) failed++
}

// case A：正常命令
{
  const t0 = Date.now()
  const r = await runShellCommand({ command: "echo shellprobe-ok", cwd, shellPref: null })
  const dt = Date.now() - t0
  check("A exit_code=0", r.exit_code === 0, `exit=${r.exit_code}`)
  check("A output 含标记", r.output.includes("shellprobe-ok"))
  check("A 快速返回", dt < 10000, `${dt}ms`)
}

// case B：孤儿孙进程持有 stdout 管道 → bash/内层 node 死后 close 永不触发。
// 机理：孙 P 是 M 的孩子，M 先死 → taskkill /T 从 bash 活子快照枚举，走不到 P → P 活着持管道。
// 老代码此处 Promise 永挂（= 会话卡死）；新代码 exit 宽限 2s + kill 宽限 3s 强收。
{
  const cmd =
    `node -e "require('child_process').spawn(process.execPath,` +
    `['-e','/*shellprobe-orphan*/setInterval(()=>{},3600000)'],` +
    `{detached:true,stdio:['ignore','inherit','inherit']}).unref()"`
  const t0 = Date.now()
  const r = await runShellCommand({ command: cmd, cwd, timeoutMs: 1200, shellPref: null })
  const dt = Date.now() - t0
  check("B timedOut=true", r.timedOut === true, JSON.stringify({ exit: r.exit_code, out: r.output.slice(0, 120) }))
  check("B 宽限强收（1200+3000+缓冲 内返回）", dt < 1200 + 3000 + 1500, `${dt}ms`)
  check("B 标记 timed out", r.output.includes("timed out"))
}

// case C：abort → killTree → 快速返回（Esc 中断链路）
{
  const ac = new AbortController()
  const t0 = Date.now()
  setTimeout(() => ac.abort(), 800)
  const r = await runShellCommand({ command: "sleep 30", cwd, shellPref: null, signal: ac.signal })
  const dt = Date.now() - t0
  check("C aborted=true", r.aborted === true)
  check("C 快速返回（800+3000+缓冲 内）", dt < 800 + 3000 + 1500, `${dt}ms`)
  check("C 标记被用户中断", r.output.includes("被用户中断"))
}

// 清理 case B 的孤儿标记进程
await new Promise<void>((resolve) => {
  const p = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*shellprobe-orphan*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`,
    ],
    { windowsHide: true, stdio: "ignore" },
  )
  p.on("close", () => resolve())
  p.on("error", () => resolve())
})

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
