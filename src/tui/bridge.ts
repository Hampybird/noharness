// TUI 事件桥：核心（display 回调 / 调度器 / 后台任务 / ask_user）→ React 状态。
// 流式 delta 高频到达，桥内 100ms 节流合并后推送动态区快照（ink setState 每 delta 重绘不可承受）。
//
// 固化模型（批次 3）：动态区永远只装"未完成的东西"——
//   正文：delta 按 \n 行缓冲，整行完成立即固化追加进 Static（单向推进 scrollback），
//         动态区只留未完成行；空行也固化（保留段落间距）。
//   工具行：toolEnd 终态齐备（display/ms/isError/preview）即时固化；动态区只留执行中工具行。
//   thinking：累积期动态区只显示 1 行折叠占位；全文随块首固化条目下发（逐条点击展开，无全局档）。
// 动态区成员因此全部有界（D3）：未完成行 + thinking 占位 + 执行中工具行 + Spinner，不随 turn 增长。
import { isPipeRow, isTableBlockLines, isFenceOpen, isFenceClose } from "./markdown.js"

export interface ToolLine {
  name: string
  display: string
  isError: boolean
  ms: number
  /** 工具结果文本（"默认展开截断后的一段"的数据源；超长由渲染层在展开时按 3 行裁剪） */
  preview?: string
}

export interface FlowItem {
  id: number
  // assistant-line = 流式正文的行条目（行缓冲追加化；text 通常单行，表格块例外——连续 pipe 行
  //   整块固化为一条多行条目，渲染层网格化）；thinking 随块首条目携带
  // assistant-tool = 工具行终态（toolEnd 即时固化，tools 恒单行）
  kind: "user" | "assistant" | "system" | "error" | "assistant-line" | "assistant-tool"
  text: string
  thinking?: string
  tools: ToolLine[]
  /** 直接固化标记（历史重放来源标记）：ink Static 与活窗口已随 VP 虚拟视口退役，渲染层不再区分
   *  solid 与普通条目——字段保留仅作来源语义。 */
  solid?: boolean
}

export interface Streaming {
  /** 未完成行（\n 前的尾段）——动态区唯一正文成员，恒短 */
  text: string
  thinking: string
  tools: ToolLine[]
  activeTool: string | null
  /** 本段 thinking 的起始时刻（ThinkingIndicator 动态计时数据源）；无 thinking 时 null */
  thinkingStart: number | null
}

export interface StatusInfo {
  modelRef: string
  ctxTokens: number
  ctxWindow: number
  ctxPct: number
  compacted: number
  totalOutput: number
  warn: boolean
  /** 状态栏装饰：工作目录尾名 + git 仓库信息（无仓库时 null） */
  cwdName?: string
  git?: { branch: string; dirty: number } | null
}

export interface AskQuestion {
  question: string
  options?: string[]
  multiSelect?: boolean // 多选题：Space 勾选、Enter 提交勾选集合（可另附自由输入）
}

export interface AskPrompt {
  questions: AskQuestion[]
  /** 逐题答案数组；null = 整组取消 */
  resolve: (answers: string[] | null) => void
}

export interface PickerItem {
  label: string
  hint?: string
  value: string
}

export interface PickerState {
  title: string
  items: PickerItem[]
  sel: number
  onPick: (value: string) => void
  /** Esc 关闭 picker 时的回调：设置则优先调用（如启动期 resume picker 关闭即退出应用）；未设置走旧逻辑（仅关 picker）。 */
  onCancel?: () => void
}

type FlowFn = (item: FlowItem) => void
type StreamFn = (s: Streaming | null) => void
type StatusFn = (s: StatusInfo) => void
type AskFn = (a: AskPrompt | null) => void
type PickerFn = (p: PickerState | null) => void

export class TuiBridge {
  private flowFns = new Set<FlowFn>()
  private streamFns = new Set<StreamFn>()
  private statusFns = new Set<StatusFn>()
  private askFns = new Set<AskFn>()
  private pickerFns = new Set<PickerFn>()
  private resetFns = new Set<() => void>()
  private seq = 0

  // 动态区缓冲（全部有界）：正文只剩未完成行，工具只剩执行中行
  private pendingLine = "" // 流式正文的未完成行（\n 前的尾段）
  private tableBuf: string[] | null = null // markdown 表格缓冲：连续 pipe 行攒块，块尾整块固化（渲染网格化）
  private tableThinking: string | undefined = undefined // 表格缓冲块携带的 thinking（正文从表格开始时挂起）
  private codeBuf: string[] | null = null // fenced code 缓冲：``` 开栏到闭栏整块固化（代码内容不被行内渲染/表格误判污染）
  private codeThinking: string | undefined = undefined // 代码缓冲块携带的 thinking
  private thinkingBuf = "" // 本条 message 的 thinking 累积（固化时随块首条目下发）
  private thinkingCarried = false // 本条 message 的 thinking 是否已随固化条目下发
  private thinkingStart: number | null = null // 本段 thinking 起始时刻（分段重计时）
  private tools: ToolLine[] = [] // 执行中工具行（toolStart 进、toolEnd 出即固化）
  private activeTool: string | null = null
  private flushTimer: NodeJS.Timeout | null = null

  onFlow(fn: FlowFn): () => void {
    this.flowFns.add(fn)
    return () => this.flowFns.delete(fn)
  }
  onStream(fn: StreamFn): () => void {
    this.streamFns.add(fn)
    return () => this.streamFns.delete(fn)
  }
  onStatus(fn: StatusFn): () => void {
    this.statusFns.add(fn)
    return () => this.statusFns.delete(fn)
  }
  onAsk(fn: AskFn): () => void {
    this.askFns.add(fn)
    return () => this.askFns.delete(fn)
  }
  onPicker(fn: PickerFn): () => void {
    this.pickerFns.add(fn)
    return () => this.pickerFns.delete(fn)
  }

  /** 会话切换清屏（E）：清缓冲与动态区后通知 App 把已固化流归零；调用方随后重放目标会话历史。 */
  onReset(fn: () => void): () => void {
    this.resetFns.add(fn)
    return () => this.resetFns.delete(fn)
  }

  private nextId(): number {
    return ++this.seq
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
  }

  pushFlow(kind: FlowItem["kind"], text: string, extra?: Partial<Pick<FlowItem, "thinking" | "tools">>): void {
    const item: FlowItem = { id: this.nextId(), kind, text, tools: [], ...extra }
    this.flowFns.forEach((fn) => fn(item))
  }

  /** 历史重放通道（原"直接固化"）：VP 模式下所有条目统一进虚拟视口，solid 标记仅作来源标记，
   *  渲染层不再区分。保留独立入口是为了语义清晰（重放内容不走流式缓冲）。 */
  pushStatic(kind: FlowItem["kind"], text: string, extra?: Partial<Pick<FlowItem, "thinking" | "tools">>): void {
    const item: FlowItem = { id: this.nextId(), kind, text, tools: [], solid: true, ...extra }
    this.flowFns.forEach((fn) => fn(item))
  }

  // ---- 流式缓冲（动态区快照 100ms 节流；固化不受节流，整行/终态立即入 Static） ----
  private scheduleFlush(): void {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      const snap: Streaming = {
        // 缓冲期（表格/代码块攒块）动态区显示缓冲尾行——攒块期动态区不空屏
        text: this.pendingLine || this.codeBuf?.[this.codeBuf.length - 1] || this.tableBuf?.[this.tableBuf.length - 1] || "",
        thinking: this.thinkingBuf,
        tools: [...this.tools],
        activeTool: this.activeTool,
        thinkingStart: this.thinkingBuf ? this.thinkingStart : null,
      }
      this.streamFns.forEach((fn) => fn(snap))
    }, 100)
  }

  appendText(t: string): void {
    this.pendingLine += t
    const parts = this.pendingLine.split("\n")
    this.pendingLine = parts.pop()! // 尾段 = 未完成行，留动态区
    if (parts.length > 0) this.emitLines(parts) // 整行完成 → 立即固化（不等节流），推进 scrollback
    this.scheduleFlush()
  }

  /** 固化 N 个完整正文行（D2 核心）：首条带走本 message 的 thinking（块首条目）；空行照固化（段落间距）。
   *  缓冲机制（渲染需要整块上下文，流式逐行固化会打散块结构）：
   *  - code 模式最高优先：``` 开栏吸收一切行直到闭栏——代码内容里的 | 表格、# 标题不误判；
   *  - pipe 行（表格候选）攒块，块尾冲刷：构成表格 → 整块固化（渲染层网格化）；误判 → 还原逐行；
   *  - 缓冲期动态区显示缓冲尾行（snap.text 兜底），块尾一次性整块上屏。 */
  private emitLines(lines: string[]): void {
    for (const raw of lines) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
      const thinking = !this.thinkingCarried && this.thinkingBuf ? this.thinkingBuf : undefined
      if (thinking) {
        this.thinkingBuf = ""
        this.thinkingCarried = true
      }
      if (this.codeBuf) {
        this.codeBuf.push(line)
        if (isFenceClose(line)) this.flushCode()
        continue
      }
      if (isFenceOpen(line)) {
        this.flushTable()
        this.codeBuf = [line]
        if (thinking) this.codeThinking = thinking
        continue
      }
      if (isPipeRow(line)) {
        if (!this.tableBuf) this.tableBuf = []
        this.tableBuf.push(line)
        if (thinking) this.tableThinking = thinking
        continue
      }
      this.flushTable()
      this.pushFlow("assistant-line", line, { thinking })
    }
  }

  /** 冲刷表格缓冲：构成表格块 → 整块固化；否则还原逐行（thinking 挂起值随首条带走） */
  private flushTable(): void {
    const buf = this.tableBuf
    if (!buf) return
    this.tableBuf = null
    const thinking = this.tableThinking
    this.tableThinking = undefined
    if (isTableBlockLines(buf)) {
      this.pushFlow("assistant-line", buf.join("\n"), { thinking })
    } else {
      buf.forEach((l, i) => this.pushFlow("assistant-line", l, thinking && i === 0 ? { thinking } : undefined))
    }
  }

  /** 冲刷代码块缓冲：整块原样固化（含围栏行——渲染层 parseBlocks 重解析；未闭合围栏由 messageEnd/endTurn 兜底） */
  private flushCode(): void {
    const buf = this.codeBuf
    if (!buf) return
    this.codeBuf = null
    const thinking = this.codeThinking
    this.codeThinking = undefined
    this.pushFlow("assistant-line", buf.join("\n"), { thinking })
  }

  appendThinking(t: string): void {
    // 计时起点 = 本段 thinking 的首个 delta；thinking 被正文打断后再次出现（分段）→ 重计时
    if (this.thinkingStart === null || this.thinkingCarried) this.thinkingStart = Date.now()
    this.thinkingBuf += t
    this.scheduleFlush()
  }

  toolStart(name: string, display: string): void {
    this.tools.push({ name, display, isError: false, ms: 0 })
    this.activeTool = name
    this.scheduleFlush()
  }

  toolEnd(name: string, display: string, isError: boolean, ms: number, outputText?: string): void {
    // D1：终态即时固化——display/ms/isError/preview 在 toolEnd 齐备，立刻滚进 Static 推进 scrollback
    let idx = -1
    for (let i = this.tools.length - 1; i >= 0; i--) {
      const t = this.tools[i]!
      if (t.name === name && t.ms === 0) {
        idx = i
        break
      }
    }
    if (idx >= 0) this.tools.splice(idx, 1)
    this.pushFlow("assistant-tool", "", {
      tools: [{ name, display, isError, ms, ...(outputText ? { preview: outputText } : {}) }],
    })
    // Spinner 跟随仍在执行的工具（并行时结束一条不熄 Spinner——旧实现置 null 的修正）
    this.activeTool = this.tools.length > 0 ? (this.tools[this.tools.length - 1]!.name as string) : null
    this.scheduleFlush()
  }

  compactInfo(info: string): void {
    this.pushFlow("system", info)
  }

  /** 消息级固化（批次 2 的 onMessageEnd 钩子保留）：一条 assistant message 完成（streamOnce done）时触发。
   *  行缓冲模型下正文已随流固化；这里只兜两样——行中结束的残留未完成行、纯 thinking 消息。 */
  messageEnd(): void {
    this.clearFlushTimer()
    if (this.pendingLine) {
      const rest = this.pendingLine
      this.pendingLine = ""
      this.emitLines([rest])
    }
    this.flushTable() // 表格缓冲兜底：行中结束的表格块在此上屏
    this.flushCode() // 代码块兜底：行中结束/未闭合围栏在此上屏（渲染层对未闭合围栏照常渲染）
    if (!this.thinkingCarried && this.thinkingBuf) {
      // 纯 thinking 消息（或 thinking 与正文罕见交织、后于正文到达）：单独固化为块首条目
      const thinking = this.thinkingBuf
      this.thinkingBuf = ""
      this.thinkingCarried = true
      this.pushFlow("assistant-line", "", { thinking })
    }
    this.thinkingCarried = false // thinking 是 per-message 的，下一条重新携带
    this.thinkingStart = null
    // 先清动态区防同帧双显固化内容，再让残留（执行中工具等）下一拍重新上屏
    this.streamFns.forEach((fn) => fn(null))
    if (this.pendingLine || this.thinkingBuf || this.tools.length > 0) this.scheduleFlush()
  }

  /** turn 收尾兜底：行缓冲模型下动态区常态已空；这里兜中断/异常残留（未完成行、未带走 thinking、未终结工具行）。 */
  endTurn(): void {
    this.clearFlushTimer()
    if (this.pendingLine) {
      const rest = this.pendingLine
      this.pendingLine = ""
      this.emitLines([rest])
    }
    this.flushTable() // turn 中断时表格缓冲兜底
    this.flushCode() // turn 中断时代码块兜底
    if (!this.thinkingCarried && this.thinkingBuf) {
      const thinking = this.thinkingBuf
      this.thinkingBuf = ""
      this.thinkingCarried = true
      this.pushFlow("assistant-line", "", { thinking })
    }
    if (this.tools.length > 0) {
      // turn 被中断时 onToolEnd 可能未触发：按现状固化执行中行（不把 running 状态留进新 turn）
      const tools = this.tools
      this.tools = []
      this.pushFlow("assistant-tool", "", { tools })
    }
    this.thinkingCarried = false
    this.thinkingStart = null
    this.activeTool = null
    this.streamFns.forEach((fn) => fn(null))
  }

  /** 会话切换清屏（E）：流式缓冲、动态区、已固化流全部归零。/resume、/new 与启动期 picker 选中后共用。 */
  resetFlow(): void {
    this.clearFlushTimer()
    this.pendingLine = ""
    this.tableBuf = null
    this.tableThinking = undefined
    this.codeBuf = null
    this.codeThinking = undefined
    this.thinkingBuf = ""
    this.thinkingCarried = false
    this.thinkingStart = null
    this.tools = []
    this.activeTool = null
    this.streamFns.forEach((fn) => fn(null))
    this.resetFns.forEach((fn) => fn())
  }

  // ---- 直通通道 ----
  status(info: StatusInfo): void {
    this.statusFns.forEach((fn) => fn(info))
  }

  ask(prompt: AskPrompt | null): void {
    this.askFns.forEach((fn) => fn(prompt))
  }

  picker(state: PickerState | null): void {
    this.pickerFns.forEach((fn) => fn(state))
  }
}
