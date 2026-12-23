// 并发槽位（2026-12-15 M3 验收裁定）：一切工作中 Agent 无论由谁 spawn 占用一个槽位，
// 主 Agent 是调度者不占槽。槽满排队（同步阻塞语义下自然），状态注入工具描述供模型决策。
export class AgentSlots {
  private active = 0
  private queue: (() => void)[] = []

  constructor(public readonly max: number) {}

  get activeCount(): number {
    return this.active
  }

  get snapshot(): string {
    return `[并发槽位: ${this.active}/${this.max} 被运行中的 Agent 占用；槽满时排队等待。]`
  }

  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active++
      return
    }
    await new Promise<void>((r) => this.queue.push(r))
    this.active++
  }

  release(): void {
    this.active = Math.max(0, this.active - 1)
    const next = this.queue.shift()
    if (next) next()
  }
}
