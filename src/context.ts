import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { BaseProvider } from "./providers/base.js"
import type { Message } from "./ir.js"

// 上下文治理：极简循环的必要组成。三明治结构——
// L0 冻结层（system，本层不管）+ L1 摘要层（滚动摘要）+ L2 近期层（原文）。
// full（真相，append-only，落盘用）与 view（发送视图，确定性重算）分离。

export interface SummaryState {
  text: string
  /** 覆盖 full[0..untilIndex]（含），其后内容保留原文 */
  untilIndex: number
}

export interface ContextThresholds {
  warn: number
  auto: number
  hard: number
}

export const DEFAULT_THRESHOLDS: ContextThresholds = { warn: 70, auto: 85, hard: 95 }

const COMPACT_PROMPT = `以下内容包含此前的会话摘要与摘要之后的新对话历史。请将两者合并为一份新的完整工作摘要，供后续继续工作使用。保留：
任务目标与约束、已完成的动作与结论、关键文件路径与数据取值、
未完成事项、下一步计划。丢弃：中间过程、失败尝试的细节、重复内容。
直接输出摘要正文。

`

const MICROCOMPACT_MIN_CHARS = 500
const MICROCOMPACT_AGE = 6 // 距末尾 ≥6 条消息（3 轮）的 tool_result 才替换
const TAIL_BUDGET_CAP = 20000 // 保留尾部 token 预算上限
// read_file 结果豁免折叠：它是 edit_file 的编辑底稿（old_string 精确匹配要求模型持有原文），
// 折叠它会造成"读取→3轮后过期→重读→再过期"死循环（2026-12-16 自举事故实证：194 次 sed 循环 0 产出）。
// 仅对超大结果设上限防窗口被单文件吃满——超限的仍折叠落盘，路径占位符保留重读通道。
const MICROCOMPACT_READ_EXEMPT_MAX = 50000

function isRealUserInput(m: Message): boolean {
  // 真实用户输入（非 tool_result 载体）——天然的 tool_use/tool_result 配对完整边界
  return m.role === "user" && !m.content.some((b) => b.type === "tool_result")
}

/**
 * 压缩切点选择（用户输入边界法）。
 * 返回 newUntil（摘要覆盖到 full[newUntil] 含），null = 无可压缩。
 * 铁律：never slice a tool call away from its result——切点只落在真实用户输入边界，
 * 保留区从用户输入开始（内部配对天然完整），压缩区整体被摘要吞掉（交界处无残留对）。
 * 保留量按 token 预算（≤ min(TAIL_BUDGET_CAP, window/5)），与消息条数无关。
 */
export function findCompactionBoundary(
  full: Message[],
  summaryEnd: number,
  window: number,
): number | null {
  const tailBudget = Math.min(TAIL_BUDGET_CAP, Math.floor(window / 5))
  const boundaries: number[] = []
  for (let i = summaryEnd; i < full.length; i++) {
    if (isRealUserInput(full[i]!)) boundaries.push(i)
  }
  // 从最大保留（最后边界）往前找第一个预算内的切点
  for (let k = boundaries.length - 1; k >= 0; k--) {
    const b = boundaries[k]!
    if (b - 1 < summaryEnd) continue // 保留区起点之前无压缩空间
    if (estTokens(full.slice(b)) <= tailBudget) return b - 1
  }
  // 全压：保留区为空（摘要覆盖全部），无交界故无配对问题；压缩区必须非空
  if (full.length - 1 >= summaryEnd) return full.length - 1
  return null
}

export function estTokens(messages: Message[]): number {
  let chars = 0
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === "text" || b.type === "thinking") chars += b.text.length
      else if (b.type === "tool_use") chars += JSON.stringify(b.input).length
      else if (b.type === "tool_result")
        for (const c of b.content) chars += c.type === "text" ? c.text.length : 1500
      else if (b.type === "image") chars += 1500
    }
  }
  return Math.ceil(chars / 3.5)
}

function hash8(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

// 合并连续同角色 user 消息（Anthropic 协议要求角色交替；摘要消息后紧跟真实用户输入的
// 场景是压缩视图的常态——内置合并（mergeConsecutiveUserMessages），不赌网关容忍度）。
// 拼接保持 content block 顺序，tool_result 与 text 的相对次序不变。
function mergeConsecutiveSameRole(messages: Message[]): Message[] {
  const out: Message[] = []
  for (const m of messages) {
    const last = out[out.length - 1]
    if (last && last.role === "user" && m.role === "user") {
      last.content = [...last.content, ...m.content]
    } else {
      out.push(m)
    }
  }
  return out
}

function serializeForCompact(m: Message): string {
  const role = m.role === "user" ? "USER" : "ASSISTANT"
  const parts: string[] = []
  for (const b of m.content) {
    if (b.type === "text") parts.push(b.text.slice(0, 3000))
    else if (b.type === "thinking") parts.push("[thinking 略]")
    else if (b.type === "tool_use") parts.push(`[tool_use: ${b.name} ${JSON.stringify(b.input).slice(0, 500)}]`)
    else if (b.type === "tool_result") {
      const t = b.content
        .filter((c) => c.type === "text")
        .map((c) => (c as any).text)
        .join(" ")
        .slice(0, 1000)
      parts.push(`[tool_result${b.is_error ? " ERROR" : ""}: ${t}]`)
    } else if (b.type === "image") parts.push("[image]")
  }
  return `【${role}】${parts.join("\n")}`
}

export interface ViewResult {
  view: Message[]
  tokens: number
  microcompacted: number
}

export class ContextGovernor {
  summary: SummaryState | null = null
  lastPct = 0
  compactedTotal = 0
  /** 压缩发生后的落盘回调（CLI 接 session.appendSummary） */
  onCompacted?: (state: SummaryState, info: string) => void

  private lastInput = 0
  private lastCount = 0
  private compactFailures = 0 // 熔断：连续失败 3 次禁用自动压缩

  constructor(
    private provider: BaseProvider,
    public window: number,
    private scratchDir: string,
    public thresholds: ContextThresholds = { ...DEFAULT_THRESHOLDS },
  ) {
    mkdirSync(scratchDir, { recursive: true })
  }

  /** summary 截断（独立步骤，避免与估算互调递归） */
  private summaryView(full: Message[]): Message[] {
    if (this.summary && this.summary.untilIndex >= 0 && this.summary.untilIndex < full.length - 1) {
      return [
        { role: "user", content: [{ type: "text", text: `[context summary]\n${this.summary.text}` }] },
        ...full.slice(this.summary.untilIndex + 1),
      ]
    }
    return full
  }

  /** 发送视图：summary 截断 + microcompact。不改 full，纯函数确定性重算。 */
  computeView(full: Message[]): ViewResult {
    let view = this.summaryView(full)
    let compacted = 0
    const cutoff = view.length - MICROCOMPACT_AGE
    if (cutoff > 0) {
      // read_file 结果的豁免判定：按 tool_use_id 反查发起方工具名
      const readerIds = new Set<string>()
      for (const m of view) {
        for (const b of m.content) {
          if (b.type === "tool_use" && b.name === "read_file") readerIds.add(b.id)
        }
      }
      view = view.map((m, idx) => {
        if (idx >= cutoff || m.role !== "user") return m
        let changed = false
        const content = m.content.map((b, bi) => {
          if (b.type !== "tool_result") return b
          let subChanged = false
          const exempt = readerIds.has(b.tool_use_id)
          const inner = b.content.map((c, ci) => {
            if (c.type !== "text" || c.text.length <= MICROCOMPACT_MIN_CHARS) return c
            if (exempt && c.text.length <= MICROCOMPACT_READ_EXEMPT_MAX) return c
            const path = join(this.scratchDir, `mc-${hash8(c.text)}.txt`)
            if (!existsSync(path)) writeFileSync(path, c.text, "utf8")
            subChanged = true
            return { type: "text" as const, text: `[earlier tool output elided — full text: ${path}]` }
          })
          if (!subChanged) return b
          changed = true
          return { ...b, content: inner }
        })
        if (!changed) return m
        compacted++
        return { ...m, content }
      })
    }
    return {
      view: mergeConsecutiveSameRole(view),
      tokens: this.estimateNow(full),
      microcompacted: compacted,
    }
  }

  /** 估算当前全量上下文 token：上次精确 usage + 增量估算，与全量估算取大者。
   *  网关口径包容（部分网关实证）：缓存命中时 usage.input 只报未命中增量，且不给 cache_read/cache_creation
   *  字段可加回——客户端无法还原全量，只能兜底。"精确基线"含系统提示+工具定义，正常网关下必然 ≥ 全量
   *  消息估算，max 恒走精确路径（零行为变化）；异常网关下全量估算胜出，杜绝"增量+增量"的荒谬小值
   *  （表现：状态栏 1k/1000k 而真实 8%，且 maybeCompact 阈值永不触发）。 */
  estimateNow(full: Message[]): number {
    const incremental =
      this.lastInput > 0 && this.lastCount > 0 && full.length >= this.lastCount
        ? this.lastInput + estTokens(full.slice(this.lastCount))
        : 0
    return Math.max(incremental, estTokens(this.summaryView(full)))
  }

  noteUsage(usage: { input: number; output: number } | undefined, fullLen: number): void {
    if (usage && usage.input > 0) this.lastInput = usage.input
    this.lastCount = fullLen
  }

  /** 三级阈值：pct ≥ auto 触发滚动摘要压缩（hard 同路径——压缩后必然回落）。 */
  async maybeCompact(full: Message[], onInfo?: (info: string) => void): Promise<boolean> {
    if (this.compactFailures >= 3) return false // 熔断：连续失败禁用，防止每轮重试烧钱
    const tokens = this.estimateNow(full)
    const pct = (tokens / this.window) * 100
    this.lastPct = pct
    if (pct < this.thresholds.auto) return false

    const summaryEnd = this.summary ? this.summary.untilIndex + 1 : 0
    const newUntil = findCompactionBoundary(full, summaryEnd, this.window)
    if (newUntil == null || newUntil < summaryEnd) return false
    const l1 = full.slice(summaryEnd, newUntil + 1)
    if (l1.length === 0) return false

    // 摘要接力（滚动摘要必须显式携带，否则第二次压缩丢失早期上下文）
    const priorSummary = this.summary
      ? `【先前摘要（更早上下文的压缩，其要点必须并入新摘要）】\n${this.summary.text}\n\n【摘要之后的新对话】\n`
      : ""
    const transcript = priorSummary + l1.map(serializeForCompact).join("\n\n")
    let summaryText = ""
    try {
      for await (const evt of this.provider.stream(null, [
        { role: "user", content: [{ type: "text", text: COMPACT_PROMPT + transcript }] },
      ])) {
        if (evt.kind === "done")
          summaryText = evt.message.content.filter((b) => b.type === "text").map((b) => (b as any).text).join("")
      }
    } catch {
      this.compactFailures++
      return false
    }
    if (!summaryText.trim()) {
      this.compactFailures++
      return false
    }
    this.compactFailures = 0
    const saved = estTokens(l1) - Math.ceil(summaryText.length / 3.5)
    this.summary = { text: summaryText, untilIndex: newUntil }
    this.lastInput = 0 // 压缩后旧 usage 失效，回退全量估算
    this.lastCount = 0
    this.compactedTotal++
    const info = `✂ 压缩 ${l1.length} 条消息 → 摘要（估算节省 ~${Math.max(saved, 0)} tokens，压缩前 ${Math.round(pct)}%）`
    onInfo?.(info)
    this.onCompacted?.(this.summary, info)
    return true
  }
}
