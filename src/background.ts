import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ContextGovernor, type ContextThresholds } from "./context.js"
import { runTurn, type TurnDisplay } from "./loop.js"
import type { BaseProvider } from "./providers/base.js"
import type { Message } from "./ir.js"
import type { AgentSlots } from "./agentslots.js"
import type { ToolContext, ToolDef } from "./tools/types.js"
import type { RunMode } from "./systemworld.js"
import type { SignalHub } from "./signals.js"

// 后台任务运行体（异步 spawn，2026-12-15 裁定）：
// spawn_agent 受理即返回（受理≠开跑），子 Agent 占槽位后台执行，槽满在后台排队。
// 完成/失败信号经 onHarvest 回调交主会话调度器（逐条触发一次主 turn）——完工信号可靠送达的唯一通道。
// signal 三层化：每个任务独立 controller（SignalHub.beginAgent），主 turn 中断不影响后台任务。
export interface BackgroundTask {
  id: number
  name: string
  modelRef: string | null
  status: "queued" | "running" | "done" | "failed"
  /** 最近动作（状态条展示） */
  lastAction: string
  toolCalls: number
  acceptedAt: number
  elapsedMs?: number
  finalText?: string
  error?: string
  transcriptPath: string
  scratchDir: string
}

export interface BackgroundDeps {
  /** 默认 provider（子 Agent 未指定 model 时）与窗口 */
  provider: BaseProvider
  window: number
  thresholds: ContextThresholds
  system: string | null
  slots: AgentSlots
  mode: RunMode
  hub: SignalHub
  resolveProvider: (modelRef: string) => { provider: BaseProvider; window: number }
  /** 子 Agent 工具清单构建器（含 spawn_agent 自身 → 递归派发可用；每次任务执行时重建） */
  buildSubTools: () => Promise<ToolDef[]>
  /** 完工/失败信号回调——调度器注册，触发主 turn（收割通道） */
  onHarvest: (task: BackgroundTask) => void
  /** 状态行输出（CLI 单行；TUI 阶段换成状态条订阅）。无头模式不传。 */
  onStatus?: (line: string) => void
}

export class BackgroundAgents {
  private tasks = new Map<number, BackgroundTask>()
  private seq = 0

  constructor(private deps: BackgroundDeps) {}

  get slotStatus(): string {
    return `${this.deps.slots.activeCount}/${this.deps.slots.max}`
  }

  get pendingCount(): number {
    let n = 0
    for (const t of this.tasks.values()) if (t.status === "queued" || t.status === "running") n++
    return n
  }

  /** 全部任务快照（TUI 子 Agent 实时面板数据源） */
  list(): BackgroundTask[] {
    return [...this.tasks.values()].sort((a, b) => a.id - b.id)
  }

  /** spawn_agent 描述注入的状态摘要（每 turn 随 buildTools 刷新） */
  get snapshot(): string {
    const t = this.list()
    if (t.length === 0) return "[后台任务: 无。派发后立即受理，完成时自动汇报到本会话。]"
    const running = t.filter((x) => x.status === "running")
    const queued = t.filter((x) => x.status === "queued")
    const finished = t.length - running.length - queued.length
    const parts: string[] = []
    if (running.length) parts.push(`运行中 ${running.length}（${running.map((x) => `${x.name}: ${x.lastAction}`).join("; ")}）`)
    if (queued.length) parts.push(`排队 ${queued.length}`)
    if (finished) parts.push(`已完结 ${finished}`)
    return `[后台任务: ${parts.join("、")}（槽位 ${this.slotStatus}）。派发即受理不阻塞，完成自动汇报。]`
  }

  /** spawn_agent 受理：立即返回确认文本，任务后台等槽执行（本方法不阻塞）。 */
  accept(input: { prompt: string; name?: string; model?: string }, parentCtx: ToolContext): string {
    const id = ++this.seq
    const name = (input.name ?? "").trim() || `sub-${id}`
    const modelRef = (input.model ?? "").trim() || null
    const scratchDir = join(parentCtx.scratchDir, `subagent-${name}`)
    mkdirSync(scratchDir, { recursive: true })
    const { id: agentId, signal } = this.deps.hub.beginAgent()
    const task: BackgroundTask = {
      id,
      name,
      modelRef,
      status: "queued",
      lastAction: "排队等待槽位",
      toolCalls: 0,
      acceptedAt: Date.now(),
      scratchDir,
      transcriptPath: join(parentCtx.scratchDir, `subagent-${name}.jsonl`),
    }
    this.tasks.set(id, task)
    void this.runTask(task, input.prompt, agentId, signal, parentCtx)
    return `[已派发 "${name}"（${modelRef ?? "主模型"}）。后台槽位 ${this.slotStatus}，完成时自动汇报，期间可继续对话。]`
  }

  private async runTask(
    task: BackgroundTask,
    prompt: string,
    agentId: number,
    signal: AbortSignal,
    parentCtx: ToolContext,
  ): Promise<void> {
    let subMessages: Message[] = []
    try {
      await this.deps.slots.acquire() // 槽满在后台排队（受理≠开跑）
      if (this.deps.hub.master.signal.aborted) {
        task.status = "failed"
        task.error = "[进程终止]"
        return
      }
      task.status = "running"
      task.lastAction = "开跑"
      this.deps.onStatus?.(`◤ ${task.name} 开跑（${task.modelRef ?? "主模型"}）`)
      const { provider, window } = task.modelRef
        ? this.deps.resolveProvider(task.modelRef)
        : { provider: this.deps.provider, window: this.deps.window }
      const subCtx: ToolContext = {
        cwd: parentCtx.cwd,
        scratchDir: task.scratchDir,
        shellPref: parentCtx.shellPref,
        signal,
        masterSignal: this.deps.hub.master.signal,
        isSubagent: true,
      }
      const gov = new ContextGovernor(provider, window, task.scratchDir, this.deps.thresholds)
      const subTools = await this.deps.buildSubTools()
      const started = Date.now()
      subMessages = [{ role: "user", content: [{ type: "text", text: prompt }] }]
      const subStatus = (line: string) => this.deps.onStatus?.(`◤ ${task.name} ${line}`)
      const display: TurnDisplay = {
        onText() {},
        onThinking() {},
        onToolStart: (n, d) => {
          task.toolCalls++
          task.lastAction = `${n}: ${d.slice(0, 50)}`
          subStatus(`▸ ${n}: ${d.slice(0, 60)}`)
        },
        onToolEnd: (n, _d, err, ms) => {
          subStatus(`${n} ${err ? "×" : "→"} (${(ms / 1000).toFixed(1)}s)`)
        },
        onCompact: (info) => {
          subStatus(info)
        },
      }
      await runTurn({
        provider,
        system: this.deps.system,
        tools: subTools,
        messages: subMessages,
        ctx: subCtx,
        display,
        governor: gov,
        mode: this.deps.mode,
      })
      task.elapsedMs = Date.now() - started
      task.finalText = [...subMessages]
        .reverse()
        .find((m) => m.role === "assistant")
        ?.content.filter((b) => b.type === "text")
        .map((b) => (b as any).text)
        .join("")
      task.status = "done"
    } catch (err) {
      task.status = "failed"
      task.error = signal.aborted && this.deps.hub.master.signal.aborted ? "[进程终止]" : String(err instanceof Error ? err.message : err)
    } finally {
      this.deps.slots.release()
      this.deps.hub.endAgent(agentId)
    }
    // transcript 落盘（失败现场同样归档——中断诊断价值更高）
    try {
      writeFileSync(task.transcriptPath, subMessages.map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8")
    } catch {
      // 落盘失败不阻断收割
    }
    this.deps.onStatus?.(
      task.status === "done"
        ? `◤ ${task.name} 完成（${((task.elapsedMs ?? 0) / 1000).toFixed(1)}s，${task.toolCalls} 次工具调用）`
        : `◤ ${task.name} 失败：${task.error ?? "未知"}`,
    )
    // master 已终止 = 进程即将退出，收割无意义；其余一律入收割队列（完成触发可靠性的唯一要求：不丢信号）
    if (!this.deps.hub.master.signal.aborted) this.deps.onHarvest(task)
  }
}
