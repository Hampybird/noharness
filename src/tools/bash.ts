import { textOutcome, type ToolDef } from "./types.js"
import { runShellCommand, resolveShellFacts, type ShellFacts } from "./shell-run.js"

const DEFAULT_TIMEOUT_MS = 120000

// shell 身份文案（从 ShellFacts 派生，纯函数可测）。设计原则（2026-12-22）：
// 一切"本地 shell 环境相关情况"与探测结果保持同源，不确定时不说死——承认不确定并给
// 模型自查引导（bash 工具本身就是自查入口：跑 uname -s 看输出）。
export function shellHint(f: ShellFacts): string {
  if (f.kind === "powershell") {
    return "当前 shell：powershell（Windows PowerShell 5.1）。POSIX 语法不可用：不支持 &&/||（用分号或 if）、无 grep/sed/awk/cat -n（用 Select-String、Get-Content）、$VAR 要写 $env:VAR、参数语义不同——按 PowerShell 语义写命令，不要写 bash/POSIX 命令。"
  }
  if (f.kind === "cmd") {
    return "当前 shell：cmd.exe。仅支持 cmd 语法（dir/copy/del，无管道过滤语义）——按 cmd 语义写命令。"
  }
  switch (f.identity) {
    case "msys":
      return "当前 shell：git-bash（MSYS，UTF-8 原生；POSIX 与 Windows 路径皆可）。"
    case "posix":
      return "当前 shell：系统 bash（POSIX 路径）。"
    case "wsl":
      return "当前 shell：bash——实为 WSL Linux 环境（uname 确证），路径经 /mnt/<盘符> 映射。注意：Windows 侧工具（powershell/cmd/注册表/服务管理）在此环境不可直接调用；进程终止对 WSL 内部进程树不可靠，长驻命令建议自行加超时兜底；POSIX 命令语义正常。"
    case "cygwin":
      return "当前 shell：bash——实为 cygwin（uname 确证）。POSIX 命令语义可用，路径用 /cygdrive/<盘符>；进程为 Windows 原生，可正常终止。"
    default:
      return "当前 shell：bash——身份未确证（uname 输出非已知形态或验证失败）。不确定时不要假设 MSYS/WSL/cygwin：可先执行 `uname -s` 确认（MINGW*/MSYS*=git-bash、Linux=WSL、CYGWIN*=cygwin），再决定命令写法。"
  }
}

/** bash 工具描述（懒获取：首次调用触发探测+行为验证，进程内缓存单次成本）。
 *  registry buildTools 每 turn 以此覆盖模块单例的静态描述——SHELL_HINT 模块期定值
 *  已退役（恒说 git-bash 的双重告知是信息面不一致的根源）。 */
export function bashDescription(): string {
  return `在用户机器上执行 shell 命令。${shellHint(resolveShellFacts(null))}超时默认 120000ms，可用 timeout_ms 调整，上限 600000ms（10 分钟硬预算，超出部分被截断）。输出超 30000 字符时保留头尾各 15000 并落盘全文（返回体给出路径）。命令直接生效，无任何审批流程。`
}

export const bashTool: ToolDef = {
  name: "bash",
  description: `在用户机器上执行 shell 命令。${shellHint({ kind: "bash", identity: "msys", verified: true })}超时默认 120000ms，可用 timeout_ms 调整，上限 600000ms（10 分钟硬预算，超出部分被截断）。输出超 30000 字符时保留头尾各 15000 并落盘全文（返回体给出路径）。命令直接生效，无任何审批流程。`,
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "待执行的命令" },
      timeout_ms: { type: "integer", description: "超时毫秒数（默认 120000，上限 600000）" },
    },
    required: ["command"],
  },
  async execute(input, ctx) {
    const command: string = input.command
    const r = await runShellCommand({
      command,
      cwd: ctx.cwd,
      timeoutMs: input.timeout_ms,
      shellPref: ctx.shellPref,
      signal: ctx.signal,
      scratchDir: ctx.scratchDir,
    })
    const suffix = `\n[exit ${r.exit_code ?? "?"}]` + (r.output_file ? `\n[full output saved to ${r.output_file}]` : "")
    return textOutcome(r.output + suffix, {
      is_error: !r.aborted && !r.timedOut && r.exit_code !== 0 && r.exit_code !== null,
      display: `bash ${command.slice(0, 60)}`,
    })
  },
}
