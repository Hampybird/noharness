import type { Block } from "../ir.js"

export interface ToolContext {
  cwd: string
  scratchDir: string
  shellPref: "git-bash" | "bash" | "powershell" | "cmd" | null
  signal: AbortSignal
  /** 进程级终止信号（三层化：master）——执行体 signal 之外的第二中止通道，LLM 流用组合信号 */
  masterSignal?: AbortSignal
  /** 与用户交互的能力（CLI 注入）。子 Agent 与无头模式不带此能力。一次可带多个问题。 */
  askUser?: (questions: { question: string; options?: string[]; multiSelect?: boolean }[]) => Promise<string>
  /** 子 Agent 语境标记（ask_user 的回退文案区分用） */
  isSubagent?: boolean
  /** 子 Agent 运行中的行为展示（spawn_agent 注入，供状态行） */
  subagentLog?: (line: string) => void
}

export interface ToolOutcome {
  content: Block[]
  is_error?: boolean
  /** CLI 单行展示用的摘要（如命令本身），不发给模型 */
  display?: string
}

export interface ToolDef {
  name: string
  description: string
  inputSchema: object
  execute(input: any, ctx: ToolContext): Promise<ToolOutcome>
}

export function textOutcome(text: string, opts?: { is_error?: boolean; display?: string }): ToolOutcome {
  return { content: [{ type: "text", text }], is_error: opts?.is_error, display: opts?.display }
}

export function truncateOutput(text: string, limit = 30000): { text: string; elided: number } {
  if (text.length <= limit) return { text, elided: 0 }
  const head = 15000
  const tail = 15000
  const elided = text.length - head - tail
  return { text: text.slice(0, head) + `\n[...${elided} chars elided...]\n` + text.slice(-tail), elided }
}
