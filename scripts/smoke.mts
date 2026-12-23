// 工具层回归冒烟：不依赖 LLM，直接调用各工具 execute 验证闭环。npm run smoke
import { mkdtempSync, existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { homedir } from "node:os"
import { readFileTool } from "../src/tools/read-file.js"
import { writeFileTool } from "../src/tools/write-file.js"
import { editFileTool } from "../src/tools/edit-file.js"
import { bashTool } from "../src/tools/bash.js"
import { createSession, appendMessage, listSessions, loadSession, appendSummary } from "../src/session.js"
import { estTokens } from "../src/context.js"
import { SelectionState } from "../src/tui/selection/selection-state.js"
import { snapWideChar, pointInViewport, clampToViewport, type ViewportRect } from "../src/tui/selection/selection-coords.js"
import { wordSpanAt, lineSpanAt } from "../src/tui/selection/selection-span.js"
import { getSelectedText } from "../src/tui/selection/selection-text.js"
import type { Message } from "../src/ir.js"
import { computeWindow, App } from "../src/tui/App.js"
import { render } from "ink"
import React from "react"
import { PassThrough } from "node:stream"
import { TuiBridge, type FlowItem } from "../src/tui/bridge.js"
import { AgentSlots } from "../src/agentslots.js"
import { SignalHub } from "../src/signals.js"
import { TurnScheduler } from "../src/scheduler.js"
import { BackgroundAgents } from "../src/background.js"
import { verifyBash, resolveShellFacts } from "../src/tools/shell-run.js"
import { shellHint } from "../src/tools/bash.js"
import { buildSnapshot } from "../src/systemworld.js"

const dir = mkdtempSync(join(tmpdir(), "noharness-smoke-"))
// 会话隔离：smoke 创建的临时会话落独立根目录，不污染用户真实 resume 列表（session.ts 读此 env）
process.env.NOHARNESS_SESSIONS_ROOT = mkdtempSync(join(tmpdir(), "noharness-sessions-"))
const ctx = {
  cwd: dir,
  scratchDir: join(dir, "scratch"),
  shellPref: null,
  signal: new AbortController().signal,
}
const results: string[] = []
const check = (name: string, ok: boolean, detail = "") =>
  results.push(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`)

// write → read
await writeFileTool.execute({ path: join(dir, "a.txt"), content: "line1\nline2\nline3" }, ctx)
const r1 = await readFileTool.execute({ path: join(dir, "a.txt") }, ctx)
check("write+read", r1.content[0]!.type === "text" && (r1.content[0] as any).text.includes("line2"))

// read 分页
const r2 = await readFileTool.execute({ path: join(dir, "a.txt"), offset: 1, limit: 2 }, ctx)
check("read offset/limit", (r2.content[0] as any).text.includes("line2"))

// edit 唯一替换
const r3 = await editFileTool.execute({ path: join(dir, "a.txt"), old_string: "line2", new_string: "LINE2" }, ctx)
check("edit unique", !r3.is_error && (r3.content[0] as any).text.includes("编辑完成"))

// edit 多匹配报错
await writeFileTool.execute({ path: join(dir, "b.txt"), content: "x\nx\nx" }, ctx)
const r4 = await editFileTool.execute({ path: join(dir, "b.txt"), old_string: "x", new_string: "y" }, ctx)
check("edit multi-match error", r4.is_error === true && (r4.content[0] as any).text.includes("3 处"))

// edit replace_all
const r5 = await editFileTool.execute({ path: join(dir, "b.txt"), old_string: "x", new_string: "y", replace_all: true }, ctx)
check("edit replace_all", !r5.is_error)

// bash：shell 探测 + 中文输出 + exit code
const r6 = await bashTool.execute({ command: "echo 中文OK && exit 7" }, ctx)
const t6 = (r6.content[0] as any).text
check("bash utf8+exitcode", t6.includes("中文OK") && t6.includes("7"), t6.slice(0, 80))

// bash 大输出截断落盘
const r7 = await bashTool.execute({ command: "node -e \"console.log('X'.repeat(50000))\"" }, ctx)
const t7 = (r7.content[0] as any).text
const saved = t7.match(/\[full output saved to (.+)\]/)
check("bash truncation", t7.includes("chars elided") && !!saved && existsSync(saved![1]!), saved?.[1])

// 会话持久化 + resume
const handle = createSession(dir, "test/model")
const msg: Message = { role: "user", content: [{ type: "text", text: "hello" }] }
appendMessage(handle, msg)
appendMessage(handle, { role: "assistant", content: [{ type: "text", text: "hi" }] })
const listed = listSessions()
const loaded = loadSession(handle.meta.id)
check(
  "session persist+resume",
  listed.some((s) => s.handle.meta.id === handle.meta.id) && loaded.messages.length === 2,
  `${loaded.messages.length} msgs`,
)

// ---- M2：ContextGovernor ----
import { ContextGovernor } from "../src/context.js"
import { appendSummary } from "../src/session.js"

// microcompact：早期 tool_result 大文本替换为占位+落盘
const govDir = mkdtempSync(join(tmpdir(), "noharness-gov-"))
const gov = new ContextGovernor({} as any, 200000, join(govDir, "scratch"))
const big = "B".repeat(5000)
const govMsgs: Message[] = [{ role: "user", content: [{ type: "text", text: "task" }] }]
for (let i = 0; i < 10; i++) {
  govMsgs.push({ role: "assistant", content: [{ type: "text", text: "resp " + i }] })
  govMsgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "t" + i, content: [{ type: "text", text: "small " + i }] }] })
  if (i === 1)
    govMsgs.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tbig", content: [{ type: "text", text: big }] }],
    })
}
const vr = gov.computeView(govMsgs)
const elidedCount = vr.view
  .flatMap((m) => m.content)
  .filter((b) => b.type === "tool_result")
  .flatMap((b) => (b as any).content)
  .filter((c: any) => typeof c.text === "string" && c.text.startsWith("[earlier tool output elided")).length
const savedPath = vr.view
  .flatMap((m) => m.content)
  .filter((b) => b.type === "tool_result")
  .flatMap((b) => (b as any).content)
  .map((c: any) => c.text?.match?.(/full text: (.+)\]/)?.[1])
  .find(Boolean)
check("microcompact replace", elidedCount === 1, `elided=${elidedCount}`)
check("microcompact file saved", !!savedPath && existsSync(savedPath!), savedPath)

// read_file 结果豁免折叠（编辑底稿保质期）：≤50k 存活，>50k 仍折叠
const govRead = new ContextGovernor({} as any, 200000, join(govDir, "scratch"))
const readBody = "R".repeat(5000)
const hugeBody = "H".repeat(60000)
const readMsgs: Message[] = [
  { role: "user", content: [{ type: "text", text: "task" }] },
  {
    role: "assistant",
    content: [
      { type: "tool_use", id: "u1", name: "read_file", input: { path: "a.ts" } },
      { type: "tool_use", id: "u2", name: "read_file", input: { path: "huge.ts" } },
      { type: "tool_use", id: "u3", name: "bash", input: { command: "ls" } },
    ],
  },
  {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "u1", content: [{ type: "text", text: readBody }] },
      { type: "tool_result", tool_use_id: "u2", content: [{ type: "text", text: hugeBody }] },
      { type: "tool_result", tool_use_id: "u3", content: [{ type: "text", text: "B".repeat(5000) }] },
    ],
  },
]
for (let i = 0; i < 6; i++) readMsgs.push({ role: "assistant", content: [{ type: "text", text: "pad " + i }] })
const vrRead = govRead.computeView(readMsgs)
const readTexts = vrRead.view
  .flatMap((m) => m.content)
  .filter((b) => b.type === "tool_result")
  .flatMap((b) => (b as any).content)
  .map((c: any) => c.text as string)
check("read exempt (5k survives)", readTexts.some((t) => t === readBody), "read 5k result kept")
check("read huge 60k still folded", readTexts.some((t) => t?.startsWith("[earlier tool output elided") && t.includes("full text:")), "huge read folded with path")
check("bash result folded", readTexts.some((t) => t?.startsWith("[earlier tool output elided") && t !== undefined), "bash 5k folded")
const foldedPaths = readTexts.filter((t) => t?.startsWith("[earlier tool output elided"))
check("two folded (huge read + bash)", foldedPaths.length === 2, `folded=${foldedPaths.length}`)

// summary 截断：view 头部是摘要，其后保留原文；slice(4) 首两条连续 user（small1+big）合并为 1 条
gov.summary = { text: "SUMMARY-CONTENT", untilIndex: 3 }
const vr2 = gov.computeView(govMsgs)
check(
  "summary truncation",
  (vr2.view[0]!.content[0] as any).text.includes("SUMMARY-CONTENT") &&
    vr2.view.length === govMsgs.length - 5, // slice(4)=18 条，两处合并（摘要+u(s1)、u(s1)+u(big)）共 -2，+摘要 1 → 17
  `view=${vr2.view.length} (merged)`,
)

// summary 事件持久化 + 重放
const handle2 = createSession(dir, "test/model")
appendMessage(handle2, { role: "user", content: [{ type: "text", text: "a" }] })
appendMessage(handle2, { role: "user", content: [{ type: "text", text: "b" }] })
appendMessage(handle2, { role: "user", content: [{ type: "text", text: "c" }] })
appendSummary(handle2, "old-stuff-summarized", 1)
const re = loadSession(handle2.meta.id)
check(
  "summary event replay",
  re.summary?.text === "old-stuff-summarized" && re.summary.untilIndex === 1 && re.messages.length === 3,
  JSON.stringify(re.summary),
)

// token 估算非零且量级合理
const est = estTokens([msg])
check("estTokens sane", est > 0 && est < 10, String(est))

// ---- M2.1：压缩切点安全（用户输入边界法） ----
import { findCompactionBoundary } from "../src/context.js"

// 场景：u0(task) → A(tool_use t1) → R(t1) → A(text) → u1(真实输入"继续") → A(tool_use t2) → R(t2) → A(text)
// 消息 index: 0=user 1=assistant 2=user(tool_result) 3=assistant 4=user(真实输入) 5=assistant 6=user(tool_result) 7=assistant
const cutMsgs: Message[] = [
  { role: "user", content: [{ type: "text", text: "task start " + "z".repeat(800) }] },
  { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read_file", input: {} }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "R1 " + "a".repeat(2000) }] }] },
  { role: "assistant", content: [{ type: "text", text: "found something" }] },
  { role: "user", content: [{ type: "text", text: "继续" }] },
  { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "bash", input: {} }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "R2 " + "b".repeat(2000) }] }] },
  { role: "assistant", content: [{ type: "text", text: "done" }] },
]
// 预算紧张（尾部只够保留 u1 起的 3 条）→ 切点必须落在 index 3（u1-1），保留区从 index 4（真实用户输入）开始
const b1 = findCompactionBoundary(cutMsgs, 0, 1000) // tailBudget = min(20000, 200) = 200 → 全压
check("boundary fallback all-compress", b1 === cutMsgs.length - 1, `b1=${b1}`)
// 预算宽松 → 保留从 u1（index 4）起的尾部，切点=3，绝不落在 5/6（tool_use/result 对中间）
const b2 = findCompactionBoundary(cutMsgs, 0, 1000000) // budget = min(20000, 200000) = 20000
check("boundary at real user input", b2 === 3, `b2=${b2}`)
// 切点安全不变量：保留区首条必须是真实用户输入，且保留区内 tool_use 全部有配对 result
if (b2 != null && b2 + 1 < cutMsgs.length) {
  const tailStart = cutMsgs[b2 + 1]!
  const hasToolUse = tailStart.content.some((b) => b.type === "tool_use")
  check(
    "boundary never mid-pair",
    !hasToolUse && tailStart.role === "user" && !tailStart.content.some((b) => b.type === "tool_result"),
    `tailStart role=${tailStart.role}`,
  )
} else {
  check("boundary never mid-pair", false, `b2=${b2} 无保留区`)
}
// 已有摘要滚动：summaryEnd=4 → 压缩区从 4 起，边界只在 4 之后找
const b3 = findCompactionBoundary(cutMsgs, 4, 1000000)
check("boundary respects summaryEnd", b3 === null || b3 >= 4, `b3=${b3}`)

// 摘要接力：第二次压缩的输入必须携带旧摘要（否则早期上下文丢失）
import { BaseProvider } from "../src/providers/base.js"
import type { StreamEvent, ToolSchema } from "../src/ir.js"

let lastPrompt = ""
class FakeProvider extends BaseProvider {
  constructor() {
    super("https://fake", "k", "fake")
  }
  async *stream(system: string | null, messages: Message[], tools?: ToolSchema[]): AsyncGenerator<StreamEvent> {
    lastPrompt = (messages[0]!.content[0] as any).text ?? ""
    yield { kind: "done", message: { role: "assistant", content: [{ type: "text", text: "merged-summary-v" + (Number(lastPrompt.match(/v(\d+)/)?.[1] ?? 0) + 1) }], usage: { input: 0, output: 0 } } }
  }
}
const gov2 = new ContextGovernor(new FakeProvider(), 100, join(govDir, "scratch2"), { warn: 50, auto: 60, hard: 90 })
// 构造足够消息触发多次滚动：每轮 user+assistant，文本 ~300 chars/条 → 全量估算快速超 60%
const relayMsgs: Message[] = []
for (let i = 0; i < 30; i++) {
  relayMsgs.push({ role: "user", content: [{ type: "text", text: `round-${i} ` + "x".repeat(300) }] })
  relayMsgs.push({ role: "assistant", content: [{ type: "text", text: `resp-${i} ` + "y".repeat(300) }] })
}
// 预算：window=100 → tailBudget = min(20000, 20) = 20 tokens → 永远找不到预算内切点 → 全压
await gov2.maybeCompact(relayMsgs)
check("compact relay fired once", gov2.summary?.text === "merged-summary-v1", gov2.summary?.text ?? "none")
// 模拟新对话后再压：输入须含旧摘要（接力不断链）
relayMsgs.push({ role: "user", content: [{ type: "text", text: `round-30 ` + "x".repeat(300) }] })
relayMsgs.push({ role: "assistant", content: [{ type: "text", text: `resp-30 ` + "y".repeat(300) }] })
await gov2.maybeCompact(relayMsgs)
check(
  "compact relay carries prior summary",
  lastPrompt.includes("merged-summary-v1") && gov2.summary?.text === "merged-summary-v2",
  gov2.summary?.text ?? "none",
)

// 连续 user 合并：摘要边界后紧跟真实用户输入（切点保证的形态）→ 合并为一条
gov.summary = { text: "prior-summary", untilIndex: 1 }
const consecutiveMsgs: Message[] = [
  { role: "user", content: [{ type: "text", text: "old-1" }] },
  { role: "assistant", content: [{ type: "text", text: "a1" }] },
  { role: "user", content: [{ type: "text", text: "new task" }] },
  { role: "assistant", content: [{ type: "text", text: "a2" }] },
]
const vr3 = gov.computeView(consecutiveMsgs)
check(
  "consecutive user merged",
  vr3.view[0]!.role === "user" &&
    vr3.view.length === 2 &&
    (vr3.view[0]!.content[0] as any).text.includes("prior-summary") &&
    (vr3.view[0]!.content[1] as any).text === "new task",
  `view=${vr3.view.length}`,
)

// ---- M3：生态工具层 ----
import { registerToolTool, loadRegisteredTools } from "../src/tools/register-tool.js"
import { askUserTool } from "../src/tools/ask-user.js"
import { buildSystemPrompt } from "../src/systemworld.js"

// 注册 → 装载 → 执行（stdin 模式）→ 注销
const regDir = mkdtempSync(join(tmpdir(), "noharness-reg-"))
const regCtx = { ...ctx, cwd: regDir }
// 用户级注册表在 ~/.noharness/tools（跑过一阵的机器上常非空）——本组用例只验证项目级；
// 把 HOME 临时指到空目录，保证判据与用户机器状态无关（hermetic）。
const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
process.env.HOME = regDir
process.env.USERPROFILE = regDir
const r8 = await registerToolTool.execute(
  {
    name: "upper",
    description: "stdin JSON 的 .text 转大写",
    schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    command: "node -e \"let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).text.toUpperCase()))\"",
    input_mode: "stdin",
    scope: "project",
  },
  regCtx,
)
check("register_tool writes", !r8.is_error && existsSync(join(regDir, ".agent", "tools", "upper", "tool.json")))
const loadedReg = loadRegisteredTools(regDir)
check("registered tool loads", loadedReg.length === 1 && loadedReg[0]!.name === "upper", `${loadedReg.length}`)
const r9 = await loadedReg[0]!.execute({ text: "hello noharness" }, regCtx)
check("registered tool runs", (r9.content[0] as any).text.includes("HELLO NOHARNESS"), (r9.content[0] as any).text.slice(0, 60))
// 注销 = 删文件（文件系统语义）
import { rmSync } from "node:fs"
rmSync(join(regDir, ".agent", "tools", "upper"), { recursive: true })
check("unregister by rm", loadRegisteredTools(regDir).length === 0)
if (savedHome.HOME === undefined) delete process.env.HOME
else process.env.HOME = savedHome.HOME
if (savedHome.USERPROFILE === undefined) delete process.env.USERPROFILE
else process.env.USERPROFILE = savedHome.USERPROFILE

// ask_user 降级分支（子 Agent / 无头）
const r10 = await askUserTool.execute({ question: "?" }, { ...regCtx, isSubagent: true })
check("ask_user subagent fallback", (r10.content[0] as any).text.includes("subagent: cannot reach user"))
const r11 = await askUserTool.execute({ question: "?" }, { ...regCtx })
check("ask_user headless fallback", (r11.content[0] as any).text.includes("headless: no user available"))

// project.md 引导态 + 系统提示三区块
const projDir = mkdtempSync(join(tmpdir(), "noharness-proj-"))
const sys1 = buildSystemPrompt({ cwd: projDir, sessionDir: join(projDir, "s1") })
check(
  "project.md guide seeded",
  existsSync(join(projDir, ".agent", "project.md")) &&
    readFileSync(join(projDir, ".agent", "project.md"), "utf8").includes("项目认知") &&
    sys1.includes("项目认知"),
)
// 引导态幂等：第二次启动不再重写（文件已存在则读原文）
const sys2 = buildSystemPrompt({ cwd: projDir, sessionDir: join(projDir, "s2") })
check("project.md stable", sys2.includes("项目认知"))
// 复杂度信号：塞长 project.md → 新会话出现黑板信号
import { appendFileSync } from "node:fs"
appendFileSync(join(projDir, ".agent", "project.md"), "\n" + "p".repeat(9000), "utf8")
const sys3 = buildSystemPrompt({ cwd: projDir, sessionDir: join(projDir, "s3") })
check("complexity signal fires", sys3.includes("或许需要实现一个项目黑板"))
// atmosphere 复杂度信号
appendFileSync(join(projDir, ".agent", "nothing"), "", "utf8")
const atmoPath = join(homedir(), ".noharness", "atmosphere.md")
// 不动用户真实 atmosphere——用副本路径不可行（buildSystemPrompt 读固定路径），此项仅验证 project.md 侧
void atmoPath

// ---- M4：系统世界五区块 + 动态时间戳 ----
import { makeTurnStamp, buildSnapshot } from "../src/systemworld.js"

const sysDir = mkdtempSync(join(tmpdir(), "noharness-sys-"))
const sysInteractive = buildSystemPrompt({ cwd: sysDir, sessionDir: join(sysDir, "s"), mode: "interactive", shellPref: null })
// 五区块顺序：索引 → 氛围（无） → 项目元定义 → 快照 → 模式
const orderOk =
  sysInteractive.indexOf("noharness 中的个人智能体") < sysInteractive.indexOf("项目认知") &&
  sysInteractive.indexOf("项目认知") < sysInteractive.indexOf("[system-world snapshot]") &&
  sysInteractive.indexOf("[system-world snapshot]") < sysInteractive.indexOf("[mode] interactive")
check("five blocks in order", orderOk)
check("snapshot contents", sysInteractive.includes("os:") && sysInteractive.includes("shell: git-bash") && sysInteractive.includes(`cwd: ${sysDir.replace(/\\/g, "\\")}`) || sysInteractive.includes("cwd:"), "")
const sysHeadless = buildSystemPrompt({ cwd: sysDir, sessionDir: join(sysDir, "s"), mode: "headless", shellPref: null })
check("headless mode block", sysHeadless.includes("[mode] headless") && sysHeadless.includes("无用户应答不是故障"))

const stamp = makeTurnStamp("interactive", new Date("2026-12-15T21:34:00"))
check("turn stamp format", stamp.includes("2026-12-15 21:34 周二") && stamp.includes("(interactive)"), stamp)

// ---- M5：signal 三层化 + 异步 spawn + 事件驱动调度器 ----
import { SignalHub, anySignal } from "../src/signals.js"
import { BackgroundAgents, type BackgroundTask } from "../src/background.js"
import { TurnScheduler } from "../src/scheduler.js"
import { createSpawnAgentTool } from "../src/tools/spawn-agent.js"
import { AgentSlots } from "../src/agentslots.js"
import { DEFAULT_THRESHOLDS } from "../src/context.js"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ① signal 三层：mainTurn 中断不影响后台任务；abortAll 级联全部
{
  const hub = new SignalHub()
  const main = hub.beginMainTurn()
  const agent = hub.beginAgent()
  hub.abortMainTurn()
  check("hub mainTurn abort isolated", main.aborted && !agent.signal.aborted)
  hub.abortAll()
  check("hub abortAll cascades", agent.signal.aborted)
  // 每轮 beginMainTurn 返回新 controller（abort 不可复用问题的修复验证）
  const hub2 = new SignalHub()
  const m1 = hub2.beginMainTurn()
  hub2.abortMainTurn()
  check("hub mainTurn fresh per turn", m1.aborted && !hub2.beginMainTurn().aborted)
}

// anySignal 组合：任一源中止即中止；单源直通
{
  const a = new AbortController()
  const b = new AbortController()
  const s = anySignal([a.signal, b.signal])
  b.abort("boom")
  check("anySignal cascade", s.aborted && s.reason === "boom")
  const a2 = new AbortController()
  check("anySignal passthrough", anySignal([a2.signal]) === a2.signal)
}

// ② 异步 spawn：受理立即返回（受理≠开跑），后台完成后收割信号必达
{
  class FakeSubProvider extends BaseProvider {
    constructor() {
      super("https://fake", "k", "fake")
    }
    async *stream(_system: string | null, _messages: Message[]): AsyncGenerator<StreamEvent> {
      yield { kind: "done", message: { role: "assistant", content: [{ type: "text", text: "SUB-DONE" }], usage: { input: 0, output: 0 } } }
    }
  }
  const harvested: BackgroundTask[] = []
  const bgDir = mkdtempSync(join(tmpdir(), "noharness-bg-"))
  const hub = new SignalHub()
  const bg = new BackgroundAgents({
    provider: new FakeSubProvider(),
    window: 100000,
    thresholds: { ...DEFAULT_THRESHOLDS },
    system: null,
    slots: new AgentSlots(2),
    mode: "interactive",
    hub,
    resolveProvider: () => ({ provider: new FakeSubProvider(), window: 100000 }),
    buildSubTools: async () => [],
    onHarvest: (t) => harvested.push(t),
  })
  const t0 = Date.now()
  const receipt = bg.accept({ prompt: "do thing", name: "tester" }, { cwd: bgDir, scratchDir: bgDir, shellPref: null, signal: new AbortController().signal })
  const accepted = Date.now() - t0
  check("bg accept immediate", accepted < 500 && receipt.includes("已派发") && receipt.includes("tester"), `${receipt} (${accepted}ms)`)
  // 收割信号必达（用户点名检查项）：轮询等待后台任务完成回调
  let ok = false
  for (let i = 0; i < 100 && !ok; i++) {
    await sleep(20)
    ok = harvested.length > 0
  }
  check(
    "bg harvest fires reliably",
    ok && harvested[0]!.status === "done" && harvested[0]!.finalText === "SUB-DONE",
    JSON.stringify(harvested.map((t) => [t.status, t.finalText])),
  )
  check("bg transcript saved", ok && !!harvested[0]!.transcriptPath && existsSync(harvested[0]!.transcriptPath))
  check("bg slot released", bg.slotStatus.startsWith("0/"), bg.slotStatus)

  // spawn_agent 工具薄壳：execute 不阻塞，返回受理确认
  const spawnTool = createSpawnAgentTool(bg)
  const rSpawn = await spawnTool.execute({ prompt: "x", name: "t2" }, { cwd: bgDir, scratchDir: bgDir, shellPref: null, signal: new AbortController().signal })
  check("spawn_agent async receipt", !rSpawn.is_error && (rSpawn.content[0] as any).text.includes("已派发"), (rSpawn.content[0] as any).text)
  for (let i = 0; i < 100 && bg.pendingCount > 0; i++) await sleep(20)

  // master 终止：在途任务中止且不入收割队列（进程将退出，收割无意义）——慢 provider 稳定时序
  {
    class SlowProvider extends BaseProvider {
      constructor() {
        super("https://fake", "k", "fake")
      }
      async *stream(_s: string | null, _m: Message[], _t?: ToolSchema[], signal?: AbortSignal): AsyncGenerator<StreamEvent> {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => resolve(), 3000)
          signal?.addEventListener("abort", () => {
            clearTimeout(timer)
            reject(new Error("AbortError"))
          }, { once: true })
        })
        yield { kind: "done", message: { role: "assistant", content: [{ type: "text", text: "LATE" }], usage: { input: 0, output: 0 } } }
      }
    }
    const hub2 = new SignalHub()
    let harvested2 = 0
    const bg2 = new BackgroundAgents({
      provider: new SlowProvider(),
      window: 100000,
      thresholds: { ...DEFAULT_THRESHOLDS },
      system: null,
      slots: new AgentSlots(2),
      mode: "interactive",
      hub: hub2,
      resolveProvider: () => ({ provider: new SlowProvider(), window: 100000 }),
      buildSubTools: async () => [],
      onHarvest: () => harvested2++,
    })
    bg2.accept({ prompt: "will die" }, { cwd: bgDir, scratchDir: bgDir, shellPref: null, signal: new AbortController().signal })
    await sleep(30) // 让任务进入 running（慢流挂起中）
    check("bg slow task running", bg2.pendingCount === 1, String(bg2.pendingCount))
    hub2.abortAll()
    for (let i = 0; i < 50 && bg2.pendingCount > 0; i++) await sleep(20)
    check("bg master abort kills without harvest", bg2.pendingCount === 0 && harvested2 === 0, `harvested=${harvested2}`)
  }
}

// ③ 调度器：串行 turn 锁 + 用户输入最高优先级（用户先于收割，即使收割先到）
{
  const order: string[] = []
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  const sched = new TurnScheduler({
    runJob: async (job) => {
      order.push(`${job.kind}:${job.text}`)
      if (job.text === "first") await gate
    },
  })
  sched.enqueue({ kind: "user", text: "first" })
  await sleep(30) // first turn 进入执行并挂起
  check("scheduler serial lock", sched.isRunning && sched.pending === 0)
  sched.enqueue({ kind: "harvest", text: "h1" }) // 先到
  sched.enqueue({ kind: "user", text: "u1" }) // 后到但优先
  check("scheduler queues while running", sched.pending === 2)
  release()
  let drained = false
  for (let i = 0; i < 100 && !drained; i++) {
    await sleep(20)
    drained = !sched.isRunning && sched.pending === 0
  }
  check(
    "scheduler user priority over harvest",
    order.join("|") === "user:first|user:u1|harvest:h1",
    order.join("|"),
  )
}

// ---- 修复回归：resolveModel 双前缀 ref / 完整形态登记 id / 未登记回退 ----
import { resolveModel } from "../src/config.js"
{
  const cfg = {
    providers: {
      acme: {
        protocol: "anthropic",
        base_url: "https://x",
        api_key: "k",
        models: [{ id: "acme/chat-1m", display_name: "G", context_window: 1000000 }],
      },
    },
    default_model: "acme/chat-1m",
  } as any
  const r1 = resolveModel(cfg, "acme/acme/chat-1m") // 双前缀 ref（picker 旧 bug 形态）
  check("resolveModel dup-prefix ref", r1.modelDef.id === "chat-1m" && r1.modelDef.context_window === 1000000, r1.modelDef.id)
  const r2 = resolveModel(cfg, "acme/chat-1m") // 标准 ref + 完整形态登记条目
  check("resolveModel full-form registry", r2.modelDef.id === "chat-1m", r2.modelDef.id)
  const r3 = resolveModel(cfg, "acme/other-model") // 未登记 → 保守窗口回退
  check("resolveModel unregistered fallback", r3.modelDef.id === "other-model" && r3.modelDef.context_window === 128000, r3.modelDef.id)
}

// ---- 输入框多行光标算术（换行进 buffer 后的 ↑↓ 跨行 / 行首行尾）----
import { moveVertically, lineStartOf, lineEndOf, cursorLineCol } from "../src/tui/editing.js"
{
  const t = "ab\ncdef\ngh" // 行0="ab"(0..1) 行1="cdef"(3..6) 行2="gh"(8..9)，\n 在 2 与 7
  const l1 = cursorLineCol(t, 4)
  check("cursorLineCol mid-line", l1.line === 1 && l1.col === 1, JSON.stringify(l1))
  const nl = cursorLineCol(t, 2)
  check("cursorLineCol before-nl = 行0行尾", nl.line === 0 && nl.col === 2, JSON.stringify(nl))
  const afterNl = cursorLineCol(t, 3)
  check("cursorLineCol after-nl = 行1行首", afterNl.line === 1 && afterNl.col === 0, JSON.stringify(afterNl))
  check("lineStart/End", lineStartOf(t, 5) === 3 && lineEndOf(t, 4) === 7 && lineEndOf(t, 8) === t.length)
  check("moveUp keeps col→clamp EOL", moveVertically(t, 5, -1) === 2, String(moveVertically(t, 5, -1)))
  check("moveDown keeps col", moveVertically(t, 1, 1) === 4, String(moveVertically(t, 1, 1)))
  check("moveDown clamps to short line", moveVertically(t, 6, 1) === 10, String(moveVertically(t, 6, 1)))
  check("moveUp at top stays", moveVertically(t, 0, -1) === 0)
  check("moveDown at bottom stays", moveVertically(t, t.length, 1) === t.length)
  const one = "single"
  check("single-line home/end = 原语义", lineStartOf(one, 3) === 0 && lineEndOf(one, 3) === one.length)
}

// ---- TUI v2 选区纯函数模块（2026-12-17）----
{
  const cell = (value: string, opts: Partial<{ fullWidth: boolean; selectable: boolean; flowId: number | null }> = {}) =>
    ({ value, fullWidth: opts.fullWidth ?? false, styles: [], selectable: opts.selectable ?? true, flowId: opts.flowId ?? null })
  const mkFrame = (rows: ReturnType<typeof cell>[][]) =>
    ({ width: Math.max(...rows.map(r => r.length)), height: rows.length, cells: rows, boundaries: rows.map(r => r.map(() => null)) })

  // SelectionState 状态机
  const st = new SelectionState()
  check("selection state 初始空", st.isEmpty && !st.dragging)
  st.start({ x: 2, y: 0 }); st.extend({ x: 5, y: 1 })
  check("selection extend → normalized 读序", JSON.stringify(st.normalized()) === '{"sx":2,"sy":0,"ex":5,"ey":1}')
  check("dragging 标志", st.dragging)
  st.start({ x: 3, y: 2 }); st.finish()
  check("bare click（单点 char）判定", st.isCollapsed && st.isBareClick)
  st.start({ x: 1, y: 0 }, "line"); st.extend({ x: 1, y: 0 }); st.finish()
  check("word/line 模式塌缩仍是有效 span", st.isCollapsed && !st.isBareClick)
  st.clear(); check("clear 归零", st.isEmpty && st.mode === "char")

  // snapWideChar：CJK 尾半格点击吸附到首格
  const cjkRow = [cell("你", { fullWidth: true }), cell(""), cell("好", { fullWidth: true }), cell(""), cell(" ")]
  const frame1 = mkFrame([cjkRow])
  check("snapWideChar 尾半格吸附", JSON.stringify(snapWideChar(frame1, { x: 1, y: 0 })) === '{"x":0,"y":0}')
  check("snapWideChar 普通字符不动", snapWideChar(frame1, { x: 4, y: 0 }).x === 4)

  // pointInViewport / clampToViewport
  const vp: ViewportRect = { x: 0, y: 0, width: 10, height: 5 }
  check("pointInViewport 边界含头不含尾", pointInViewport({ x: 0, y: 4 }, vp) && !pointInViewport({ x: 0, y: 5 }, vp))
  const clamped = clampToViewport({ x: 20, y: -3 }, vp)
  check("clampToViewport", clamped.x === 9 && clamped.y === 0)

  // wordSpanAt：空白截断 + 尾半格归属前字符
  const wordRow = [cell("h"), cell("i"), cell(" "), cell("y"), cell("o"), cell("u")]
  const frame2 = mkFrame([wordRow])
  check("wordSpanAt 命中词", JSON.stringify(wordSpanAt(frame2, 1, 0)) === '{"sx":0,"sy":0,"ex":1,"ey":0}')
  check("wordSpanAt 空白返回 null", wordSpanAt(frame2, 2, 0) === null)

  // lineSpanAt：整行（含跨 selectable 断裂的邻近内容）
  const lineRow = [cell("a"), cell("b"), cell("x", { selectable: false }), cell("c")]
  const frame3 = mkFrame([lineRow])
  const lineSpan = lineSpanAt(frame3, 1, 0)
  check("lineSpanAt 断裂点截断", !!lineSpan && lineSpan.sx === 0 && lineSpan.ex === 1, JSON.stringify(lineSpan))

  // getSelectedText：跨行 + CJK 去重（尾半格不重复输出）+ 不可选格跳过补空格
  const rows = [
    [cell("你", { fullWidth: true, flowId: 1 }), cell("", { flowId: 1 }), cell("好", { fullWidth: true, flowId: 1 }), cell("", { flowId: 1 })],
    [cell("plain", { flowId: 1 })],
  ]
  const frame4 = mkFrame(rows)
  const text = getSelectedText(frame4, { sx: 0, sy: 0, ex: 1, ey: 1 })
  check("getSelectedText CJK 去重 + 换行", text === "你好\nplain", JSON.stringify(text))
  const text2 = getSelectedText(frame3, { sx: 0, sy: 0, ex: 3, ey: 0 })
  check("getSelectedText 跳过不可选补空格", text2 === "ab c", JSON.stringify(text2))
}

// ---- VP 虚拟化窗口（2026-12-22）：切片纯函数边界 + headless 挂载集成（窗口外不泄漏） ----
{
  // 纯函数：hOf 恒 5、前导 banner 6 → 条目 i 顶部 = 6 + 5i，窗口 [scrollTop-buf, scrollTop+clipH+buf)
  const w1 = computeWindow(100, () => 5, 6, 0, 30, 30)
  check("vp win 顶部覆盖", w1.winStart === 0 && w1.winEnd === 11, JSON.stringify(w1))
  const w2 = computeWindow(100, () => 5, 6, 465, 30, 30)
  check("vp win 中部切片", w2.winStart === 85 && w2.winEnd === 100, JSON.stringify(w2))
  const w3 = computeWindow(100, () => 5, 6, 470, 30, 30)
  check("vp win 滚动步进连续", w3.winStart >= 84 && w3.winStart <= 87, JSON.stringify(w3))
  const w4 = computeWindow(0, () => 5, 6, 0, 30, 30)
  check("vp win 空集防御", w4.winStart === 0 && w4.winEnd === 0, JSON.stringify(w4))

  // headless 挂载集成：300 条 sentinel（零填充编号，防子串碰撞），伪 TTY 捕获输出帧——
  // sticky 贴底：尾部条目（SENTINEL-299）必须可见；首部条目（SENTINEL-000）在窗口外，不得泄漏
  const bridge = new TuiBridge()
  const hub = new SignalHub()
  const sched = new TurnScheduler({ runJob: async () => {} })
  const slots = new AgentSlots(2)
  const bg = new BackgroundAgents({
    provider: {} as any, window: 128000, thresholds: { warn: 70, auto: 85, hard: 95 },
    system: null, slots, mode: "interactive", hub,
    resolveProvider: () => ({ provider: {} as any, window: 128000 }),
    buildSubTools: async () => [], onHarvest: () => {},
  })
  const items: FlowItem[] = Array.from({ length: 300 }, (_, i) => ({
    id: i,
    kind: "user",
    text: `SENTINEL-${String(i).padStart(3, "0")} 第${i}轮提问内容行`,
    tools: [],
  }))
  const cap = new PassThrough()
  ;(cap as any).isTTY = true
  ;(cap as any).columns = 100
  ;(cap as any).rows = 40
  ;(cap as any).ref = () => cap
  ;(cap as any).unref = () => {}
  let capText = ""
  cap.on("data", (d: Buffer) => (capText += String(d)))
  const sin = new PassThrough()
  ;(sin as any).isTTY = true
  ;(sin as any).setRawMode = () => sin
  ;(sin as any).ref = () => sin
  ;(sin as any).unref = () => {}
  const inst = render(
    React.createElement(App, {
      bridge, hub, scheduler: sched, background: bg, command: () => false, commands: [],
      sessionDir: "/tmp/smoke",
      initialStatus: { modelRef: "smoke/model", ctxTokens: 0, ctxWindow: 128000, ctxPct: 0, compacted: 0, totalOutput: 0, warn: false },
      initialFlow: items,
    } as any),
    { stdin: sin, stdout: cap, stderr: new PassThrough() as any, exitOnCtrlC: false, interactive: true } as any,
  )
  await new Promise((r) => setTimeout(r, 500))
  // 滚轮滚动集成：上滚 150 行（50 次 × 3 行，间隔 > 33ms 节流窗），种子数学下视口应从
  // 尾部（[571,606)）移到中部（[421,456) → 条目 i∈[207,225]）。断言用 strip-ANSI 尾部
  // 3KB（≈最后一帧）：SENTINEL-215 可见、SENTINEL-299 移出视口。
  for (let k = 0; k < 50; k++) {
    sin.write("\x1b[<64;1;1M")
    await new Promise((r) => setTimeout(r, 40))
  }
  await new Promise((r) => setTimeout(r, 300))
  inst.unmount()
  await new Promise((r) => setTimeout(r, 100))
  check("vp mount 尾部条目可见（sticky 贴底）", capText.includes("SENTINEL-299"))
  check("vp mount 窗口外条目不泄漏", !capText.slice(0, 6000).includes("SENTINEL-000"), `捕获 ${capText.length} 字节`)
  const tail = capText.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").slice(-3000)
  check("vp scroll 视口随滚动更新（尾部移出）", tail.includes("SENTINEL-215") && !tail.includes("SENTINEL-299"))
  cap.destroy()
  sin.destroy()
}

// ---- ShellFacts 单一事实源（2026-12-22）：uname 行为验证 + 描述同源 + 不确定引导 ----
{
  // 文案分支（纯函数，构造 facts）——每个 identity 的信息面契约
  check("hint msys 同现行文案", shellHint({ kind: "bash", identity: "msys", verified: true }).includes("MSYS"))
  check("hint posix 同现行文案", shellHint({ kind: "bash", identity: "posix", verified: true }).includes("POSIX 路径"))
  check("hint wsl 语义警告", shellHint({ kind: "bash", identity: "wsl", verified: true }).includes("WSL"))
  check("hint cygwin 放行说明", shellHint({ kind: "bash", identity: "cygwin", verified: true }).includes("cygwin"))
  check("hint unknown 承认不确定+自查引导", shellHint({ kind: "bash", identity: "unknown", verified: false }).includes("uname -s"))
  check("hint powershell 语义边界", shellHint({ kind: "powershell", identity: "non-bash", verified: false }).includes("POSIX 语法不可用"))
  check("hint cmd 语义", shellHint({ kind: "cmd", identity: "non-bash", verified: false }).includes("cmd"))

  // 行为级验证：本机真 git-bash（msys）+ 本机真 WSL 启动器（System32\bash.exe → Linux）
  const msys = verifyBash("C:\\Program Files\\Git\\bin\\bash.exe")
  check("verifyBash 真 git-bash → msys", msys.verified && msys.identity === "msys", JSON.stringify(msys))
  if (existsSync("C:\\Windows\\System32\\bash.exe")) {
    const wsl = verifyBash("C:\\Windows\\System32\\bash.exe")
    check("verifyBash WSL 启动器 → wsl", wsl.verified && wsl.identity === "wsl", JSON.stringify(wsl))
  }

  // resolveShellFacts：本机主探测（git-bash 候选命中 → msys 确证）
  const f = resolveShellFacts(null)
  check("resolveShellFacts 本机 msys", f.verified && f.identity === "msys", JSON.stringify(f))

  // buildSnapshot shell 行：powershell 显式 pref → 附注 POSIX 不可用（refresh 强制重探测）
  const snap = buildSnapshot(process.cwd(), "powershell", true)
  check("snapshot powershell 附注", snap.includes("POSIX/bash 语法不可用"))
}

console.log(results.join("\n"))
const failed = results.filter((r) => r.startsWith("FAIL"))
process.exit(failed.length > 0 ? 1 : 0)
