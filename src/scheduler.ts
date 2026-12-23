// 主会话事件驱动调度器（M5 裁定 2026-12-15）：
// 触发源 = 用户输入（最高优先级）/ 完工信号 / 失败信号；串行 turn 锁——同一时刻最多一个主 turn。
// turn 运行中到达的触发入队，turn 结束后按优先级处理（用户输入先于收割信号，各自保持到达顺序）。
// 这是把 CLI 从同步 REPL 重构为事件驱动会话的地基，也是 TUI 事件驱动渲染的地基。
import type { BackgroundAgents, BackgroundTask } from "./background.js"
import type { ImageMediaType } from "./ir.js"

export interface TurnJob {
  kind: "user" | "harvest"
  /** 用户输入原文，或完工/失败信号的注入消息全文 */
  text: string
  /** 剪贴板图片附件（base64 PNG，TUI Ctrl+V 粘贴），user 任务专属；可空 */
  images?: { media_type: ImageMediaType; data: string }[]
  /** 展示来源（收割时为子 Agent 名），不进上下文 */
  source?: string
}

export interface SchedulerDeps {
  runJob: (job: TurnJob) => Promise<void>
  /** turn 运行中到达的触发（排队提示时机） */
  onQueued?: (job: TurnJob) => void
}

export class TurnScheduler {
  private userJobs: TurnJob[] = []
  private harvestJobs: TurnJob[] = []
  private running = false

  constructor(private deps: SchedulerDeps) {}

  /** 入队 + 尝试启动。turn 运行中到达则排队（用户输入在 turn 结束后最高优先级处理）。 */
  enqueue(job: TurnJob): void {
    if (this.running) this.deps.onQueued?.(job)
    ;(job.kind === "user" ? this.userJobs : this.harvestJobs).push(job)
    void this.kick().catch((err) => {
      // kick 链路任何未捕获 rejection 都在此现形（runJob 内部异常曾以静默断链的形态溜走）
      const msg = `[scheduler] runJob 未捕获异常: ${String(err instanceof Error ? err.stack ?? err.message : err)}`
      process.stderr.write(`\n${msg}\n`)
    })
  }

  get pending(): number {
    return this.userJobs.length + this.harvestJobs.length
  }

  get isRunning(): boolean {
    return this.running
  }

  private async kick(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      while (true) {
        const job = this.userJobs.shift() ?? this.harvestJobs.shift()
        if (!job) break
        try {
          await this.deps.runJob(job)
        } catch (err) {
          // 单 job 失败不拖垮队列，但必须现形（静默 = 排查无门）
          const msg = `[scheduler] runJob 未捕获异常: ${String(err instanceof Error ? err.stack ?? err.message : err)}`
          process.stderr.write(`\n${msg}\n`)
        }
      }
    } finally {
      this.running = false
    }
  }

  /** 强终止清空待处理队列（×2 语义：全部终止，排队项不执行） */
  abortPending(): void {
    this.userJobs = []
    this.harvestJobs = []
  }

  /** 排空等待（无头模式退出条件）：调度器空闲 + 队列空 + 后台任务全部完结。
   *  异步 spawn 语义下"主循环自然结束" = turn 结束且无在途后台任务、无待收割信号。 */
  async waitDrain(background?: BackgroundAgents): Promise<void> {
    while (this.running || this.pending > 0 || (background && background.pendingCount > 0)) {
      await new Promise((r) => setTimeout(r, 50))
    }
  }
}

/** 完工/失败信号的注入消息全文（：作为消息注入，模型自主决定汇报/继续/不动） */
export function harvestText(task: BackgroundTask): string {
  if (task.status === "done") {
    return `[后台任务 "${task.name}" 完成（${((task.elapsedMs ?? 0) / 1000).toFixed(1)}s，${task.toolCalls} 次工具调用）]\n最终答复：\n${task.finalText ?? "（无文本输出）"}\n[transcript: ${task.transcriptPath}]`
  }
  return `[后台任务 "${task.name}" 失败]\n错误：${task.error ?? "未知"}\n[transcript: ${task.transcriptPath}]`
}
