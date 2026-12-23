import type { BaseProvider } from "./providers/base.js"
import { ProviderError, type Block, type Message, type ToolSchema } from "./ir.js"
import type { ToolContext, ToolDef } from "./tools/types.js"
import type { ContextGovernor } from "./context.js"
import { makeTurnStamp, type RunMode } from "./systemworld.js"
import { anySignal } from "./signals.js"

// 主循环：无工具调用委托 = turn 结束；有则并行执行全部、结果回填、继续循环。
// 刻意不设 max_iterations / loop detection（§2.3）——止损交给上下文窗口物理上限与在场的人（Ctrl+C）。
// 中断语义（修订：原"中断当前动作后 turn 继续"与撤销/中断子 Agent 诉求冲突，且单 controller 不可复用）：
// Ctrl+C = 终止整个 turn——孤儿 tool_use 补配对、"[用户中断了本轮运行]"入历史；子 Agent 共享信号 → 子 turn 终止、结果带回主 Agent。
export interface TurnDisplay {
  onText(text: string): void
  onThinking(text: string): void
  onToolStart(name: string, display: string): void
  /** outputText = 工具结果全文（文本块拼接），TUI 用于默认展开截断预览段；CLI 忽略 */
  onToolEnd(name: string, display: string, isError: boolean, elapsedMs: number, outputText?: string): void
  /** 一条 assistant message 完整落地（streamOnce done）时触发，msg 为该消息；TUI 用做消息级固化，CLI/headless 忽略 */
  onMessageEnd?(msg: Message): void
  onCompact?(info: string): void
  /** 上下文占用变化钩子：消息进历史（noteUsage 后 / 工具结果回填后）时触发，TUI 用于 turn 内刷新状态栏占用。
   *  缺省时 turn 内不刷新——长 turn（几十轮工具循环）期间状态栏会一直停在启动快照（2026-12-16 状态栏 0k 事故）。 */
  onStatusTick?(): void
}

export interface TurnDeps {
  provider: BaseProvider
  system: string | null
  tools: ToolDef[]
  messages: Message[]
  ctx: ToolContext
  display: TurnDisplay
  governor: ContextGovernor
  mode: RunMode
}

/** 时间戳前缀注入：找视图尾部的真实用户输入消息，text 前缀拼接（view 是副本，不影响 full/落盘）。 */
function injectStamp(view: Message[], stamp: string): Message[] {
  for (let i = view.length - 1; i >= 0; i--) {
    const m = view[i]!
    if (m.role === "user" && !m.content.some((b) => b.type === "tool_result")) {
      const out = [...view]
      const first = m.content[0]
      if (first?.type === "text") {
        out[i] = { ...m, content: [{ type: "text", text: `${stamp}\n\n${first.text}` }, ...m.content.slice(1)] }
      } else {
        out[i] = { ...m, content: [{ type: "text", text: stamp }, ...m.content] }
      }
      return out
    }
  }
  return view
}

const INTERRUPT_TEXT = "[用户中断了当前操作]"

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")
}

export async function runTurn(deps: TurnDeps): Promise<void> {
  const { provider, messages, tools, ctx, display } = deps
  const schemas: ToolSchema[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
  }))

  while (true) {
    if (ctx.signal.aborted) break // 中断快速路径：信号已废，不再进入下一轮（防 turn 续命、中断标记堆积）
    await deps.governor.maybeCompact(deps.messages, (info) => deps.display.onCompact?.(info))
    const view = injectStamp(deps.governor.computeView(deps.messages).view, makeTurnStamp(deps.mode))
    let message: Message
    try {
      message = await streamOnce(deps, schemas, view)
    } catch (err) {
      if (ctx.signal.aborted || isAbortError(err)) break // Ctrl+C：终止整个 turn（孤儿配对在循环外补全）
      throw err
    }
    messages.push(message)
    deps.governor.noteUsage(message.usage, messages.length)
    deps.display.onStatusTick?.()
    // 截断续写（nanobot length_recovery 同语义）：max_tokens 截断 = 被预算切断，事实回给模型继续。
    // 无次数限制，窗口物理上限兜底。
    if (message.stopReason === "max_tokens" || message.stopReason === "length") {
      messages.push({
        role: "user",
        content: [{ type: "text", text: "[输出因 max_output_tokens 预算在句中被截断。从中断处继续，不要重复已输出内容。]" }],
      })
      continue
    }
    const toolUses = message.content.filter((b) => b.type === "tool_use") as Extract<
      Block,
      { type: "tool_use" }
    >[]
    if (toolUses.length === 0) return
    const results = await Promise.all(toolUses.map((tu) => executeToolUse(tu, deps)))
    messages.push({ role: "user", content: results })
    deps.display.onStatusTick?.()
    // 窗口物理上限是唯一循环止损：messages 无界增长至 provider 超窗报错，turn 抛错结束
  }
  // abort 退出路径：孤儿 tool_use 补配对（协议完整性）+ 中断标记入历史
  patchOrphanToolUses(deps.messages, INTERRUPT_TEXT)
  deps.messages.push({ role: "user", content: [{ type: "text", text: INTERRUPT_TEXT }] })
}

/** 补全最后一条 assistant 中未配对的 tool_use（协议完整性：Anthropic 要求 tool_result 紧随 tool_use）。 */
export function patchOrphanToolUses(messages: Message[], interruptText: string): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role === "user") {
      if (m.content.some((b) => b.type === "tool_result")) continue // tool_result 载体，再往前找 assistant
      break // 真实用户输入——无孤儿
    }
    // assistant：检查其 tool_use 是否全部有配对 result
    const orphans = m.content
      .filter((b) => b.type === "tool_use")
      .filter(
        (b) =>
          !messages
            .slice(i + 1)
            .some((mm) => mm.content.some((bb) => bb.type === "tool_result" && (bb as any).tool_use_id === (b as any).id)),
      )
    if (orphans.length > 0) {
      messages.push({
        role: "user",
        content: orphans.map((b) => ({
          type: "tool_result" as const,
          tool_use_id: (b as any).id,
          content: [{ type: "text" as const, text: interruptText }],
          is_error: true,
        })),
      })
    }
    return // 只处理最后一条 assistant
  }
}

async function streamOnce(deps: TurnDeps, schemas: ToolSchema[], view: Message[]): Promise<Message> {
  // LLM 流挂组合信号：执行体 signal（主 turn 或子 Agent）+ master（进程级终止）双层可中止
  for await (const evt of deps.provider.stream(
    deps.system,
    view,
    schemas,
    anySignal([deps.ctx.signal, deps.ctx.masterSignal]),
  )) {
    if (evt.kind === "text-delta") deps.display.onText(evt.text)
    else if (evt.kind === "thinking-delta") deps.display.onThinking(evt.text)
    // tool-use-start 不打显示行：executeToolUse 的 onToolStart 才有真实参数 display（否则每工具双行）
    else if (evt.kind === "done") {
      deps.display.onMessageEnd?.(evt.message)
      return evt.message
    }
  }
  throw new ProviderError("流结束但无完整消息")
}

async function executeToolUse(tu: Extract<Block, { type: "tool_use" }>, deps: TurnDeps): Promise<Block> {
  const { tools, ctx, display } = deps
  const started = Date.now()
  const def = tools.find((t) => t.name === tu.name)
  let outcome: Awaited<ReturnType<ToolDef["execute"]>> | undefined
  let displayText = String((tu.input as any)?.path ?? (tu.input as any)?.command ?? "")

  if (ctx.signal.aborted) {
    // 中断后不再执行新工具：立即按中断收口（协议完整性仍由 tool_result 配对保证）
    outcome = { content: [{ type: "text", text: INTERRUPT_TEXT }], is_error: true }
  } else if (!def) {
    outcome = { content: [{ type: "text", text: `未知工具: ${tu.name}` }], is_error: true }
  } else {
    display.onToolStart(tu.name, displayText)
    try {
      outcome = await def.execute(tu.input, ctx)
      if (outcome.display) displayText = outcome.display
    } catch (err) {
      if (ctx.signal.aborted) {
        outcome = { content: [{ type: "text", text: INTERRUPT_TEXT }], is_error: true }
      } else {
        outcome = {
          content: [{ type: "text", text: `tool error: ${String(err instanceof Error ? err.message : err)}` }],
          is_error: true,
        }
      }
    }
  }
  display.onToolEnd(
    tu.name,
    displayText,
    outcome.is_error === true,
    Date.now() - started,
    outcome.content
      .filter((c) => c.type === "text")
      .map((c) => (c as any).text)
      .join("\n"),
  )
  // outcome.content 原样作为 tool_result content（text 与 image 都保留，read_file 图片由此送达模型）
  return {
    type: "tool_result",
    tool_use_id: tu.id,
    content: outcome.content,
    is_error: outcome.is_error,
  }
}
