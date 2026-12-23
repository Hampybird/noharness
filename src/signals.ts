// signal 三层化（M5 裁定 2026-12-15）：
//   master    —— 进程级终止（Ctrl+C ×2 / TUI Esc ×2）：级联终止主 turn 与全部后台任务
//   mainTurn  —— 主 Agent 当前 turn（Ctrl+C ×1 / TUI Esc ×1）：只终止主回复；后台子 Agent 不受影响
//   per-agent —— 每个后台子 Agent 独立 controller
// 原实现"子 Agent 共享主 turn 单 signal"在此拆掉：中断主回复时子 Agent 继续跑照报。
// 工具层仍只看执行体信号（ToolContext.signal）——master 通过级联传导，工具代码零改动。

export function anySignal(signals: (AbortSignal | undefined)[]): AbortSignal {
  const live = signals.filter((s): s is AbortSignal => s != null)
  if (live.length === 0) return new AbortController().signal
  if (live.length === 1) return live[0]!
  const ac = new AbortController()
  for (const s of live) {
    if (s.aborted) {
      ac.abort(s.reason)
      return ac.signal
    }
  }
  for (const s of live) {
    s.addEventListener("abort", () => ac.abort(s.reason), { once: true })
  }
  return ac.signal
}

export class SignalHub {
  readonly master = new AbortController()
  private mainTurn: AbortController | null = null
  private agents = new Map<number, AbortController>()
  private agentSeq = 0

  beginMainTurn(): AbortSignal {
    const ac = new AbortController()
    this.mainTurn = ac
    if (this.master.signal.aborted) ac.abort(this.master.signal.reason)
    else this.master.signal.addEventListener("abort", () => ac.abort(this.master.signal.reason), { once: true })
    return ac.signal
  }

  endMainTurn(): void {
    this.mainTurn = null
  }

  get mainTurnSignal(): AbortSignal | undefined {
    return this.mainTurn?.signal
  }

  /** 后台子 Agent 领取独立信号（master 级联终止；mainTurn 的中断不影响它） */
  beginAgent(): { id: number; signal: AbortSignal } {
    const id = ++this.agentSeq
    const ac = new AbortController()
    if (this.master.signal.aborted) ac.abort(this.master.signal.reason)
    else this.master.signal.addEventListener("abort", () => ac.abort(this.master.signal.reason), { once: true })
    this.agents.set(id, ac)
    return { id, signal: ac.signal }
  }

  endAgent(id: number): void {
    this.agents.delete(id)
  }

  /** 中断主 turn（孤儿配对与中断标记由 runTurn 收尾路径处理）。返回是否有在跑的主 turn。 */
  abortMainTurn(): boolean {
    if (this.mainTurn && !this.mainTurn.signal.aborted) {
      this.mainTurn.abort()
      return true
    }
    return false
  }

  abortAll(): void {
    this.master.abort()
    this.mainTurn?.abort()
    for (const ac of this.agents.values()) ac.abort()
  }
}
