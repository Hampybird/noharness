// 复现 cli.ts --resume 路径的竞态：挂载后立即 setImmediate pushFlow（重放历史）
// vs 对照组 setTimeout(200ms)。直接用 ink render 传 mock stdout（renderTui 不透传 stdout）。
import { render } from "ink"
import React from "react"
import { PassThrough } from "node:stream"
import { TuiBridge, type FlowItem } from "../src/tui/bridge.js"
import { AgentSlots } from "../src/agentslots.js"
import { SignalHub } from "../src/signals.js"
import { TurnScheduler } from "../src/scheduler.js"
import { BackgroundAgents } from "../src/background.js"
import { App } from "../src/tui/App.js"

function makeMockStdout() {
  const s = new PassThrough() as any
  s.columns = 120
  s.rows = 40
  s.isTTY = false
  let all = ""
  s.on("data", (d: Buffer) => (all += String(d)))
  s.getAll = () => all
  return s
}

function makeDeps(bridge: TuiBridge) {
  const hub = new SignalHub()
  const sched = new TurnScheduler({ runJob: async () => {} })
  const bg = new BackgroundAgents({
    provider: {} as any, window: 128000,
    thresholds: { warn: 70, auto: 85, hard: 95 },
    system: null, slots: new AgentSlots(2), mode: "interactive", hub,
    resolveProvider: () => ({ provider: {} as any, window: 128000 }),
    buildSubTools: async () => [], onHarvest: () => {},
  })
  return { bridge, hub, scheduler: sched, background: bg, command: () => false, commands: [], initialStatus: null, initialFlow: [] as FlowItem[] }
}

async function runCase(name: string, scheduleInject: (push: () => void) => void): Promise<boolean> {
  const stdout = makeMockStdout()
  const bridge = new TuiBridge()
  const instance = render(<App {...makeDeps(bridge)} onExit={() => {}} />, { stdout, stderr: stdout, stdin: new PassThrough(), exitOnCtrlC: false })
  scheduleInject(() => bridge.pushFlow("system", `REPLAY-MARK-${name}`))
  await new Promise((r) => setTimeout(r, 600))
  instance.unmount()
  const got = stdout.getAll().includes(`REPLAY-MARK-${name}`)
  console.log(`${name}: ${got ? "✓ 显示" : "✗ 丢失"}`)
  return got
}

async function main() {
  const a = await runCase("setImmediate0", (push) => setImmediate(push))
  const b = await runCase("setTimeout200", (push) => setTimeout(push, 200))
  const c = await runCase("setTimeout50", (push) => setTimeout(push, 50))
  console.log(`\n结论：${a ? "setImmediate 正常" : "setImmediate 丢失"}；200ms 对照组 ${b ? "正常" : "也丢"}；50ms ${c ? "正常" : "也丢"}`)
  process.exit(a && b ? 0 : 1)
}
main()

