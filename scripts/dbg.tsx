import { render } from "ink"
import React from "react"
import { PassThrough } from "node:stream"
import { TuiBridge, type FlowItem } from "../src/tui/bridge.js"
import { AgentSlots } from "../src/agentslots.js"
import { SignalHub } from "../src/signals.js"
import { TurnScheduler } from "../src/scheduler.js"
import { BackgroundAgents } from "../src/background.js"
import { App } from "../src/tui/App.js"

function makeMockStdin() {
  const st = new PassThrough() as any
  st.isTTY = true; st.setRawMode = () => st; st.ref = () => {}; st.unref = () => {}
  return st
}

async function runCase(name: string, scheduleInject: (push: () => void) => void) {
  const s = new PassThrough() as any
  s.columns = 120; s.rows = 40; s.isTTY = true
  let all = ""
  s.on("data", (d: Buffer) => (all += String(d)))
  let renders = 0
  const bridge = new TuiBridge()
  const hub = new SignalHub()
  const sched = new TurnScheduler({ runJob: async () => {} })
  const bg = new BackgroundAgents({
    provider: {} as any, window: 128000,
    thresholds: { warn: 70, auto: 85, hard: 95 },
    system: null, slots: new AgentSlots(2), mode: "interactive", hub,
    resolveProvider: () => ({ provider: {} as any, window: 128000 }),
    buildSubTools: async () => [], onHarvest: () => {},
  })
  const deps = { bridge, hub, scheduler: sched, background: bg, command: () => false, commands: [], initialStatus: null, initialFlow: [] as FlowItem[] }
  const inst = render(
    React.createElement(React.Profiler, { id: name, onRender: () => renders++ },
      React.createElement(App, { ...deps, onExit: () => {} })),
    { stdout: s, stderr: s, stdin: makeMockStdin(), exitOnCtrlC: false, patchConsole: false },
  )
  scheduleInject(() => bridge.pushFlow("system", `MARK-${name}`))
  await new Promise((r) => setTimeout(r, 500))
  console.error(`[${name}] renders=${renders} hasMark=${all.includes(`MARK-${name}`)} bytes=${all.length}`)
  inst.unmount()
}

await runCase("setImmediate", (push) => setImmediate(push))
await runCase("timeout0", (push) => setTimeout(push, 0))
await runCase("timeout200", (push) => setTimeout(push, 200))
process.exit(0)
