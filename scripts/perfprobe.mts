// perfprobe.mts —— 会话规模 vs 帧耗时定量探针（真 TTY 路径，winpty 跑）
// 背景：headless 伪造 TTY 下 ink 帧调度失真（最小复现 2 帧即停），改走 winpty 真 TTY。
// 计量：ink onRender 的 renderTime，分阶段——
//   mount 阶段 = initialFlow 一次性灌入（模拟 resume 加载）
//   tick 阶段 = bridge.pushFlow 每 60ms 一条（与滚轮帧同阶：全树 yoga 布局 + 全树渲染遍历，
//               仅多一条新条目 JSX 的差量，量级可代理滚动帧成本）
// 结果落盘 tmp-perf.log，屏幕只留一行摘要。
import { render } from "ink"
import React from "react"
import { appendFileSync } from "node:fs"
import { TuiBridge, type FlowItem } from "../src/tui/bridge.js"
import { AgentSlots } from "../src/agentslots.js"
import { SignalHub } from "../src/signals.js"
import { TurnScheduler } from "../src/scheduler.js"
import { BackgroundAgents } from "../src/background.js"
import { App } from "../src/tui/App.js"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const LOG = "tmp-perf.log"
const say = (s: string) => appendFileSync(LOG, s + "\n")

const BODY = `## 分析结论

排查完成，根因是配置项缺失导致回退路径未生效。${"这段回复正文用来模拟真实的 markdown 输出体量，中文按显示宽度换行。".repeat(4)}

- **结论一**：\`init\` 阶段缺少必要的环境变量，导致默认分支未生效
- **结论二**：回退逻辑位置不对，应当前移到加载器入口处统一处理

| 维度 | 表现 | 说明 |
| --- | --- | --- |
| 加载 | 慢 | 首帧明显等待 |
| 滚动 | 卡 | 每帧超过一帧预算 |

\`\`\`ts
const x = compute(a, b) // 伪代码示意
\`\`\`
`

function makeFlow(n: number): FlowItem[] {
  const items: FlowItem[] = []
  let id = 0
  for (let i = 0; i < n; i++) {
    const r = i % 10
    if (r < 1)
      items.push({ id: id++, kind: "user", text: `第 ${i} 轮：这个函数为什么返回 NaN？${"帮我排查一下并给出修复建议 ".repeat(4)}`, tools: [] })
    else if (r < 6) items.push({ id: id++, kind: "assistant-line", text: BODY, tools: [] })
    else if (r < 9)
      items.push({
        id: id++,
        kind: "assistant-tool",
        text: "",
        tools: [
          { name: "bash", display: "npm run typecheck", isError: false, ms: 1200, preview: "error TS2321: 两个参数，但需要三个。\nerror TS2345: 类型不匹配。" },
          { name: "read_file", display: "src/tui/App.tsx", isError: false, ms: 50 },
        ],
      })
    else items.push({ id: id++, kind: "system", text: "✉ 已注入上下文（compaction）· 2.3k tokens", tools: [] })
  }
  return items
}

function summarize(label: string, ms: number[]): string {
  if (!ms.length) return `${label}: (0 帧)`
  const s = [...ms].sort((a, b) => a - b)
  const p = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))!]!
  return `${label}: n=${s.length} p50=${p(0.5).toFixed(1)}ms p90=${p(0.9).toFixed(1)}ms max=${s[s.length - 1]!.toFixed(1)}ms sum=${s.reduce((a, b) => a + b, 0).toFixed(0)}ms`
}

async function probe(n: number) {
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
  const frames: { t: number; ms: number }[] = []
  const t0 = performance.now()
  const inst = render(
    React.createElement(App, {
      bridge,
      hub,
      scheduler: sched,
      background: bg,
      command: () => false,
      commands: [],
      sessionDir: "/tmp/probe",
      initialStatus: { modelRef: "probe/model", ctxTokens: 0, ctxWindow: 128000, ctxPct: 0, compacted: 0, totalOutput: 0, warn: false },
      initialFlow: makeFlow(n),
    } as any),
    {
      exitOnCtrlC: false,
      interactive: true,
      onRender: ({ renderTime }: { renderTime: number }) => frames.push({ t: performance.now() - t0, ms: renderTime }),
    } as any,
  )

  await sleep(500)
  const mount = frames.filter((f) => f.t < 500).map((f) => f.ms)

  // tick 代理帧：pushFlow 每 60ms 一条（默认 30fps 节流会合并部分——间隔 > 33ms 保证逐帧）
  const before = frames.length
  for (let k = 0; k < 20; k++) {
    bridge.pushFlow("system", `tick ${k}：状态同步一条普通长度的消息，用于触发帧`)
    await sleep(60)
  }
  await sleep(200)
  const tick = frames.slice(before).map((f) => f.ms)

  inst.unmount()
  await sleep(100)
  say(`—— N=${n}（总帧数 ${frames.length}）——`)
  say(summarize(`  mount(挂载灌入)`, mount))
  say(summarize(`  tick(代理帧)  `, tick))
}

for (const n of [30, 100, 300, 600]) {
  await probe(n)
  await sleep(100)
}
say("done")
process.exit(0)
