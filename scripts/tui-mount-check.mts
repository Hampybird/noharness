// TUI 挂载冒烟（独立于 smoke.mts——ink 渲染帧会污染 smoke 输出）：挂载→事件注入→卸载闭环
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TuiBridge } from "../src/tui/bridge.js"
import { AgentSlots } from "../src/agentslots.js"
import { SignalHub } from "../src/signals.js"
import { TurnScheduler } from "../src/scheduler.js"
import { BackgroundAgents } from "../src/background.js"
import { renderTui } from "../src/tui/App.js"

const dir = mkdtempSync(join(tmpdir(), "noharness-tui-"))
const bridge = new TuiBridge()
const hub = new SignalHub()
const sched = new TurnScheduler({ runJob: async () => {} })
const slots = new AgentSlots(2)
const bg = new BackgroundAgents({
  provider: {} as any,
  window: 128000,
  thresholds: { warn: 70, auto: 85, hard: 95 },
  system: null,
  slots,
  mode: "interactive",
  hub,
  resolveProvider: () => ({ provider: {} as any, window: 128000 }),
  buildSubTools: async () => [],
  onHarvest: () => {},
})
const unmount = renderTui(
  {
    bridge,
    hub,
    scheduler: sched,
    background: bg,
    command: () => false,
    commands: [],
    initialStatus: { modelRef: "test/model", ctxTokens: 100, ctxWindow: 128000, ctxPct: 0.1, compacted: 0, totalOutput: 0, warn: false },
    initialFlow: [{ id: 0, kind: "system", text: "会话 banner-initial", tools: [] }],
  },
  () => {},
)
// 模拟真实时序：useEffect 订阅建立后（挂载约几十 ms）才产生事件
setTimeout(() => {
  bridge.pushFlow("user", "hello 中文输入")
  bridge.pushFlow("assistant", "world 回复", { tools: [{ name: "bash", display: "echo hi", isError: false, ms: 100 }] })
  bridge.status({ modelRef: "test/model", ctxTokens: 200, ctxWindow: 128000, ctxPct: 0.2, compacted: 1, totalOutput: 10, warn: false })
  bridge.pushFlow("system", "✉ tester → 已注入上下文")
  bridge.appendText("流式")
  setTimeout(() => {
    bridge.endTurn()
    unmount()
    console.log("TUI mount/unmount OK")
    process.exit(0)
  }, 600)
}, 200)
