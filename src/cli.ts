// env-prod 必须第一个求值：NODE_ENV=production 决定 react-reconciler 走 prod build
//（dev build 的 profiling 每帧泄漏 fiber 树 → 长会话 OOM，见 env-prod.js 注释）
import "./env-prod.js"
import { loadConfig, resolveModel, configPath } from "./config.js"
import { initialSystemBlock, noResumeLatest, headlessNeedsP, ttyRequiredHint, setLang, normalizeLang, interruptedNotice, queuedNotice, harvestQueued, harvestInjected, noSessionsYet, resumedNotice, resumeTitle, otherWorkspacesLabel, otherWorkspacesHint, unknownCommand, newSessionNotice, modelSwitched, modelsEmpty, modelPickerTitle, undoBusy, undoNothing, undoResult, slashDesc, langUsage, langSwitched, resumeArgError, historyFlushError, exitHint } from "./i18n.js"
import { readFileSync, writeFileSync } from "node:fs"
import { BUILD_STAMP } from "./build-stamp.js"
import { ProviderError, type Block, type Message } from "./ir.js"
import { exec } from "node:child_process"
import { AnthropicProvider } from "./providers/anthropic.js"
import { OpenAIProvider } from "./providers/openai.js"
import { BaseProvider } from "./providers/base.js"
import { buildTools } from "./tools/registry.js"
import { createSpawnAgentTool } from "./tools/spawn-agent.js"
import type { ToolContext } from "./tools/types.js"
import { ContextGovernor, DEFAULT_THRESHOLDS, type ContextThresholds } from "./context.js"
import { AgentSlots } from "./agentslots.js"
import { SignalHub } from "./signals.js"
import { BackgroundAgents } from "./background.js"
import { TurnScheduler, harvestText, type TurnJob } from "./scheduler.js"
import { runTurn, type TurnDisplay } from "./loop.js"
import { buildSystemPrompt } from "./systemworld.js"
import { TuiBridge, type PickerItem } from "./tui/bridge.js"
import {
  accumulateUsage,
  appendMessage,
  appendSummary,
  appendUndo,
  createSession,
  listSessions,
  loadSession,
  setTitle,
  type SessionHandle,
} from "./session.js"

// CLI 入口（M5 事件驱动 + ink TUI）：交互模式走 TUI（tui/App），无头模式文本直出 stdout。
// 主会话 = TurnScheduler 串行 turn 锁（用户输入最高优先级 + 收割信号排队），
// 后台子 Agent = BackgroundAgents（受理即返回，完工信号经 onHarvest 触发主 turn）。

function makeProvider(cfg: ReturnType<typeof loadConfig>, ref: string): { provider: BaseProvider; modelRef: string; window: number } {
  const r = resolveModel(cfg, ref)
  const provider =
    r.def.protocol === "anthropic"
      ? new AnthropicProvider(r.def.base_url, r.apiKey, r.modelDef.id, cfg.max_output_tokens ?? 64000)
      : new OpenAIProvider(r.def.base_url, r.apiKey, r.modelDef.id, cfg.max_output_tokens ?? 64000)
  return { provider, modelRef: ref, window: r.modelDef.context_window }
}

function pickResume(argValue: string | undefined): { id: string } | { pick: true } {
  // --resume latest：最近活跃会话。listSessions() 按 history.jsonl mtime 降序，[0] 即最新。
  // 自迭代重启工作流的主命令——退出后一条命令回到刚才的会话。
  if (argValue === "latest") {
    const latest = listSessions()[0]
    if (latest) return { id: latest.handle.meta.id }
    console.error(noResumeLatest())
    process.exit(1)
  }
  if (argValue && argValue !== "true" && !argValue.startsWith("-")) return { id: argValue }
  // undefined / --resume=true 形式 / 误吞的下一个 flag（如 --resume -p "..."）→ 视为无值，走交互 picker
  return { pick: true }
}

async function main() {
  const argv = process.argv.slice(2)
  // --version 在 loadConfig 之前：安装脚本首跑验证用，裸机无 config 也要能应答
  if (argv.includes("--version")) {
    console.log(`noharness (build ${BUILD_STAMP})`)
    return
  }
  const headless = argv.includes("--headless")
  const pIdx = argv.indexOf("-p")
  const headlessTask = headless && pIdx >= 0 ? argv[pIdx + 1] : undefined
  if (headless && !headlessTask) {
    console.error(headlessNeedsP())
    process.exit(1)
  }
  const resumeIdx = argv.indexOf("--resume")
  const mode: "interactive" | "headless" = headless ? "headless" : "interactive"
  const cfg = loadConfig()
  setLang(cfg.ui_language ?? "zh") // /lang 界面语言：config 持久化字段，启动时初始化模块态
  const init = makeProvider(cfg, cfg.default_model)
  const slots = new AgentSlots(cfg.max_concurrent_agents ?? 4)
  const thresholds: ContextThresholds = {
    ...DEFAULT_THRESHOLDS,
    ...(cfg.thresholds?.warn != null ? { warn: cfg.thresholds.warn } : {}),
    ...(cfg.thresholds?.auto != null ? { auto: cfg.thresholds.auto } : {}),
    ...(cfg.thresholds?.hard != null ? { hard: cfg.thresholds.hard } : {}),
  }
  let handle: SessionHandle
  let messages: Message[]
  let pendingSummary: { text: string; untilIndex: number } | null = null

  let startedWithPicker = false // --resume 无值：TUI 启动后弹 resume picker，Esc 退出应用
  if (resumeIdx >= 0) {
    const choice = pickResume(argv[resumeIdx + 1])
    if ("id" in choice) {
      const loaded = loadSession(choice.id)
      handle = loaded.handle
      messages = loaded.messages
      pendingSummary = loaded.summary
    } else if (headless) {
      console.error(resumeArgError())
      process.exit(1)
    } else {
      // 占位会话先行装配 bridge/governor；picker 选中后由 resumeSession 切到目标会话
      handle = createSession(process.cwd(), cfg.default_model)
      messages = []
      startedWithPicker = true
    }
  } else {
    handle = createSession(process.cwd(), cfg.default_model)
    messages = []
  }

  const hub = new SignalHub()
  const bridge = new TuiBridge()
  // 当前模型容器（/model 切换换实例；governor 窗口同步）——provider/governor 为 let，重建于 /new /resume /model
  const active: { provider: BaseProvider; window: number; modelRef: string } = { ...init }
  let governor = attachGovernor(handle, pendingSummary)

  function attachGovernor(h: SessionHandle, summary: { text: string; untilIndex: number } | null): ContextGovernor {
    const g = new ContextGovernor(active.provider, active.window, h.scratchDir, thresholds)
    g.onCompacted = (state) => appendSummary(h, state.text, state.untilIndex)
    if (summary) g.summary = summary
    return g
  }

  const system = buildSystemPrompt({ cwd: process.cwd(), sessionDir: handle.dir, mode, shellPref: cfg.default_shell ?? null })
  let headlessFailed = false

  const stdoutDisplay: TurnDisplay = {
    onText(text) {
      process.stdout.write(text)
    },
    onThinking(text) {
      process.stdout.write("\x1b[2m" + text + "\x1b[0m")
    },
    onToolStart(name, d) {
      process.stdout.write(`\n\x1b[33m▸ ${name}: ${d}\x1b[0m\n`)
    },
    onToolEnd(name, d, isError, ms) {
      process.stdout.write(`\x1b[33m▸ ${name} ${isError ? "× error" : "→ ok"} (${(ms / 1000).toFixed(1)}s)\x1b[0m\n`)
    },
    onCompact(info) {
      process.stdout.write(`\n\x1b[33m${info}\x1b[0m\n`)
    },
  }
  const bridgeDisplay: TurnDisplay = {
    onText: (t) => bridge.appendText(t),
    onThinking: (t) => bridge.appendThinking(t),
    onToolStart: (n, d) => bridge.toolStart(n, d),
    onToolEnd: (n, d, e, ms, outputText) => bridge.toolEnd(n, d, e, ms, outputText),
    onMessageEnd: () => bridge.messageEnd(),
    onCompact: (info) => bridge.compactInfo(info),
    onStatusTick: () => bridge.status(computeStatus()),
  }
  const display = headless ? stdoutDisplay : bridgeDisplay

  // ask_user：TUI overlay 交付；无头模式不注入此能力。
  // 多问题一票返回：单问题 → 纯字符串；多问题 → [{question,answer}] JSON。
  const askUser = (questions: { question: string; options?: string[]; multiSelect?: boolean }[]) =>
    new Promise<string>((resolve) => {
      bridge.ask({
        questions,
        resolve: (answers) =>
          resolve(
            answers === null
              ? "[用户跳过了这些问题]"
              : questions.length === 1
                ? answers[0] ?? ""
                : JSON.stringify(questions.map((q, i) => ({ question: q.question, answer: answers[i] ?? "" }))),
          ),
      })
    })

  // ---- M5 事件驱动核心：BackgroundAgents + TurnScheduler ----
  let scheduler!: TurnScheduler
  const background: BackgroundAgents = new BackgroundAgents({
    provider: active.provider,
    window: active.window,
    thresholds,
    system,
    slots,
    mode,
    hub,
    resolveProvider: (ref) => makeProvider(cfg, ref),
    buildSubTools: async () => buildTools(process.cwd(), spawnTool, background),
    onHarvest: (task) => scheduler.enqueue({ kind: "harvest", text: harvestText(task), source: task.name }),
    onStatus: headless ? undefined : (line) => bridge.pushFlow("system", line),
  })
  const spawnTool = createSpawnAgentTool(background)

  // git 仓库状态（状态栏装饰）：异步采集不阻塞启动；每 turn 结束后刷新（Agent 可能改动文件）
  let gitInfo: { branch: string; dirty: number } | null = null
  function refreshGitInfo(): void {
    exec("git rev-parse --abbrev-ref HEAD 2>nul & git status --porcelain", { cwd: process.cwd(), timeout: 3000 }, (err, stdout) => {
      if (err || !stdout.trim()) return // 非仓库或 git 缺失：状态栏不显示分支
      const lines = stdout.trim().split("\n")
      const branch = lines[0]?.trim() ?? ""
      const dirty = lines.slice(1).filter((l) => l.trim()).length
      if (branch) {
        gitInfo = { branch, dirty }
        if (!headless) bridge.status(computeStatus())
      }
    })
  }

  function computeStatus() {
    const tokens = governor.estimateNow(messages)
    const pct = (tokens / active.window) * 100
    return {
      modelRef: active.modelRef,
      ctxTokens: tokens,
      ctxWindow: active.window,
      ctxPct: Math.round(pct * 10) / 10,
      compacted: governor.compactedTotal,
      totalOutput: handle.meta.total_output,
      warn: pct >= thresholds.warn,
      cwdName: process.cwd().split(/[\\/]/).filter(Boolean).pop() ?? "",
      git: gitInfo,
    }
  }

  // 主 turn 执行体：用户输入与收割信号共用（push user 消息 → runTurn → 落盘/计量/标题/状态）
  const runJob = async (job: TurnJob) => {
    if (!headless && job.kind === "harvest") bridge.pushFlow("system", harvestInjected(job.source ?? ""))
    const firstTurn = job.kind === "user" && handle.meta.title === "（未命名）"
    if (firstTurn) setTitle(handle, job.text.slice(0, 30) || "（剪贴板图片）")
    // 图片附件在前、文本在后（provider 层各自映射 base64）；纯图提交时无 text block
    const userBlocks: Block[] = []
    for (const im of job.images ?? []) userBlocks.push({ type: "image", media_type: im.media_type, data: im.data })
    if (job.text) userBlocks.push({ type: "text", text: job.text })
    const userMsg: Message = {
      role: "user",
      content: userBlocks.length > 0 ? userBlocks : [{ type: "text", text: job.text }],
    }
    messages.push(userMsg)
    appendMessage(handle, userMsg)

    const mainSignal = hub.beginMainTurn()
    const ctx: ToolContext = {
      cwd: process.cwd(),
      scratchDir: handle.scratchDir,
      shellPref: cfg.default_shell ?? null,
      signal: mainSignal,
      masterSignal: hub.master.signal,
      ...(headless ? {} : { askUser }),
    }
    const tools = await buildTools(process.cwd(), spawnTool, background)
    try {
      await runTurn({
        provider: active.provider,
        system,
        tools,
        messages,
        ctx,
        display,
        governor,
        mode,
      })
    } catch (err) {
      headlessFailed = true
      const text = err instanceof ProviderError ? `[provider error] ${err.message}` : `[error] ${String(err instanceof Error ? err.message : err)}`
      if (headless) process.stdout.write(`\n${text}\n`)
      else bridge.pushFlow("error", text)
    } finally {
      hub.endMainTurn()
      const startIdx = messages.findIndex((m) => m === userMsg) + 1
      try {
        for (const m of messages.slice(startIdx)) appendMessage(handle, m)
      } catch (err) {
        // 落盘失败绝不能静默：静默 = resume 空白的直接来源（历史停在 N 条而无人知晓）。
        // 可见化后至少能定位（磁盘满/句柄/路径异常都会在这里现形）。
        const msg = historyFlushError(String(err instanceof Error ? err.message : err), messages.length - startIdx)
        if (headless) process.stdout.write(`\n${msg}\n`)
        else bridge.pushFlow("error", msg)
      }
      const lastUsage = [...messages].reverse().find((m) => m.usage)?.usage
      accumulateUsage(handle, lastUsage)
      // 标题生成：首轮 turn 后一次无工具调用生成 ≤12 字标题
      if (firstTurn) {
        try {
          const firstReply = [...messages].reverse().find((m) => m.role === "assistant")
          const replyText =
            firstReply?.content
              .filter((b) => b.type === "text")
              .map((b) => (b as any).text)
              .join(" ")
              .slice(0, 300) ?? ""
          for await (const evt of active.provider.stream(null, [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: `为以下对话生成不超过12字的中文标题。直接输出标题本身，不要引号和其他内容。\n用户：${job.text.slice(0, 200)}\n助手：${replyText}`,
                },
              ],
            },
          ])) {
            if (evt.kind === "done") {
              const t = evt.message.content
                .filter((b) => b.type === "text")
                .map((b) => (b as any).text)
                .join("")
                .trim()
                .replace(/^["'「]|["'」]$/g, "")
              if (t) setTitle(handle, t.slice(0, 20))
            }
          }
        } catch {
          // 生成失败保留占位标题
        }
      }
      bridge.endTurn()
      if (hub.mainTurnSignal?.aborted && !headless) bridge.pushFlow("system", interruptedNotice())
      if (headless) {
        const s = computeStatus()
        process.stdout.write(`\n\x1b[2m[ctx ~${(s.ctxTokens / 1000).toFixed(1)}k/${Math.round(s.ctxWindow / 1000)}k (${s.ctxPct}%)]\x1b[0m`)
      } else {
        bridge.status(computeStatus())
        refreshGitInfo() // turn 后刷新分支/dirty（Agent 可能改了文件）
      }
    }
  }

  scheduler = new TurnScheduler({
    runJob,
    onQueued: (job) => {
      if (headless) return
      if (job.kind === "user") bridge.pushFlow("system", queuedNotice())
      else bridge.pushFlow("system", harvestQueued(job.source ?? ""))
    },
  })

  if (headless) {
    // 无头模式：排空语义——主 turn 结束且后台任务完结、收割队列清空才退出
    // SIGINT 渐进退出（与 TUI exitApp 同一语义）：×1 中断 turn 并等收尾落盘（孤儿 tool_use 补配对
    // + 中断标记 + finally 落盘，后台 transcript 归档，2s 兜底），×2 立即强杀。
    let lastSigint = 0
    process.on("SIGINT", () => {
      if (Date.now() - lastSigint < 1000) process.exit(130)
      lastSigint = Date.now()
      hub.abortAll()
      const deadline = Date.now() + 2000
      const wait = () => {
        const drained = !scheduler.isRunning && background.pendingCount === 0
        if (drained || Date.now() >= deadline) process.exit(130)
        setTimeout(wait, 50)
      }
      wait()
    })
    scheduler.enqueue({ kind: "user", text: headlessTask! })
    await scheduler.waitDrain(background)
    process.stdout.write("\n")
    process.exit(headlessFailed ? 1 : 0)
  }

  // 非 TTY 保护：交互 TUI 依赖 raw mode，管道/脚本 stdin 下 ink 必崩（自举测试误跑 dev 的崩溃形态——
  // bash 工具的 stdin 是管道，raw mode ERROR 启动即死，会话只留 meta 无消息）。
  // Agent 验证自己的改动走无头模式——它本来就是为"被其他程序（包括 Agent 自己）调用"设计的。
  if (!process.stdin.isTTY) {
    console.error(ttyRequiredHint())
    process.exit(1)
  }

  // ---- 斜杠命令（最小集 + M5 /undo） ----
  // 命令表同时是 TUI Tab 补全的数据源（deps.commands），错误提示从这里拼
  const SLASH_COMMANDS: { cmd: string; desc: string }[] = [
    { cmd: "/model", desc: slashDesc("/model") },
    { cmd: "/resume", desc: slashDesc("/resume") },
    { cmd: "/new", desc: slashDesc("/new") },
    { cmd: "/undo", desc: slashDesc("/undo") },
    { cmd: "/lang", desc: slashDesc("/lang") },
  ] // desc 为启动语言快照（slashDesc），/lang 切换后滞后到下次启动——低频低可见度
  function handleCommand(input: string): boolean {
    if (!input.startsWith("/")) return false
    const cmd = input.slice(1).split(/\s+/)[0]!
    if (cmd === "model") {
      const items: PickerItem[] = []
      for (const [pname, pdef] of Object.entries(cfg.providers)) {
        for (const m of pdef.models ?? []) {
          // models 条目 id 允许 "provider/model" 完整形态——拼接前去掉已有 provider 前缀，杜绝双前缀 ref
          const pureId = m.id.includes("/") ? (m.id.split("/").pop() as string) : m.id
          items.push({ label: `${pname}/${pureId}`, hint: `${Math.round((m.context_window ?? 128000) / 1000)}k`, value: `${pname}/${pureId}` })
        }
      }
      if (items.length === 0) {
        bridge.pushFlow("system", modelsEmpty())
        return true
      }
      bridge.picker({
        title: modelPickerTitle(),
        items,
        sel: Math.max(0, items.findIndex((i) => i.value === active.modelRef)),
        onPick: (ref) => {
          const r = makeProvider(cfg, ref)
          active.provider = r.provider
          active.window = r.window
          active.modelRef = r.modelRef
          governor.window = r.window
          // 记住最近手动指定的模型：写回 config.json 的 default_model，下次启动直接沿用（与 /lang 同款直读-改-写）。
          // 写盘失败不阻塞切换（本会话已生效，下次启动回落旧默认）。
          let remembered = true
          try {
            const raw = JSON.parse(readFileSync(configPath(), "utf8")) as Record<string, unknown>
            raw.default_model = r.modelRef
            writeFileSync(configPath(), JSON.stringify(raw, null, 2) + "\n")
            cfg.default_model = r.modelRef
          } catch {
            remembered = false
          }
          bridge.pushFlow("system", modelSwitched(ref, remembered))
          bridge.status(computeStatus())
        },
      })
      return true
    }
    if (cmd === "resume") {
      openResumePicker()
      return true
    }
    if (cmd === "new") {
      bridge.resetFlow() // 清屏：旧会话内容不残留（E）
      handle = createSession(process.cwd(), active.modelRef)
      messages = []
      governor = attachGovernor(handle, null)
      bridge.pushFlow("system", newSessionNotice(handle.meta.id))
      return true
    }
    if (cmd === "undo") {
      bridge.pushFlow("system", doUndo())
      return true
    }
    if (cmd === "lang") {
      const target = normalizeLang(input.slice(1).trim().split(/\s+/).slice(1).join(" ") ?? "")
      if (!target) {
        bridge.pushFlow("error", langUsage())
        return true
      }
      setLang(target)
      try {
        const raw = JSON.parse(readFileSync(configPath(), "utf8")) as Record<string, unknown>
        raw.ui_language = target
        writeFileSync(configPath(), JSON.stringify(raw, null, 2) + "\n")
      } catch {
        // config 写盘失败不阻塞切换（本会话已生效，下次启动回落）
      }
      bridge.pushFlow("system", langSwitched(target))
      return true
    }
    bridge.pushFlow("error", unknownCommand(cmd, SLASH_COMMANDS.map((c) => c.cmd).join(" ")))
    return true
  }

  /** 历史重放（共用）：把当前 messages 渲染进流，tool_result 载体不重复渲染。/resume 斜杠命令与启动期 --resume 共用。
   *  重放内容走 pushStatic（直接固化）：大体量块不进活窗口行数预算（帧高必须 ≤ 视口），且重放块本就不可点击。 */
  function replayHistory(): void {
    for (const m of messages) {
      if (m.role === "user") {
        if (m.content.some((b) => b.type === "tool_result")) continue // tool_result 载体不重复渲染
        const text = m.content
          .filter((b) => b.type === "text")
          .map((b) => (b as any).text)
          .join("\n")
        if (text) bridge.pushStatic("user", text)
      } else {
        const text = m.content
          .filter((b) => b.type === "text")
          .map((b) => (b as any).text)
          .join("")
        const tools = m.content
          .filter((b) => b.type === "tool_use")
          .map((b) => {
            const inp = (b as any).input ?? {}
            // 重放 display 与 turn 内形态一致：主参数（path/command/prompt）优先，退化才用 JSON
            const d = String(inp.path ?? inp.command ?? inp.prompt ?? JSON.stringify(inp)).slice(0, 80)
            return { name: (b as any).name, display: d, isError: false, ms: 0 }
          })
        if (text || tools.length) bridge.pushStatic("assistant", text, { tools })
      }
    }
  }

  /** resume 会话选择器：/resume 命令与启动期 --resume 无值共用。onCancel 存在时 Esc 由其接管（启动期 = 退出应用）。
   *  默认按当前工作区（启动目录）过滤——聚焦工作区时只回放本工作区会话；底部"其他工作区"入口兜底跨区查找，
   *  本工作区无历史则直接显示全部（标题注明）。--resume latest 不受影响（显式语义 = 全局最近）。 */
  function openResumePicker(onCancel?: () => void, scope: "workspace" | "all" = "workspace"): void {
    const sessions = listSessions() // 全量：磁盘本就全保留，picker 视口自会滚动（D3 滑动窗口）
    if (sessions.length === 0) {
      bridge.pushFlow("system", noSessionsYet())
      return
    }
    const norm = (p: string) => p.replace(/[\\/]+/g, "/").replace(/\/$/, "").toLowerCase()
    const cwdNow = norm(process.cwd())
    const mine = sessions.filter((s) => norm(s.handle.meta.cwd) === cwdNow)
    const title = resumeTitle(scope, mine.length)
    const scoped = scope === "workspace" && mine.length > 0 ? mine : sessions
    const items: Array<{ label: string; hint: string; value: string }> = scoped.map((s) => ({
      label: s.handle.meta.title,
      hint: `${s.handle.meta.created_at.slice(0, 16).replace("T", " ")} · ${s.handle.meta.model} · ↑${(s.handle.meta.total_output / 1000).toFixed(1)}k`,
      value: s.handle.meta.id,
    }))
    if (scope === "workspace" && mine.length > 0 && mine.length < sessions.length) {
      items.push({
        label: otherWorkspacesLabel(),
        hint: otherWorkspacesHint(sessions.length - mine.length),
        value: "__all__",
      })
    }
    bridge.picker({
      title,
      items,
      sel: 0,
      onPick: (v) => (v === "__all__" ? openResumePicker(onCancel, "all") : resumeSession(v)),
      ...(onCancel ? { onCancel } : {}),
    })
  }

  function resumeSession(id: string): void {
    const loaded = loadSession(id)
    handle = loaded.handle
    messages = loaded.messages
    governor = attachGovernor(handle, loaded.summary)
    bridge.resetFlow() // 清屏：先归零当前流（含旧会话残留与本会话已固化 turn），再重放历史——同会话 /resume 不双显（E）
    bridge.pushFlow("system", resumedNotice(id, messages.length))
    replayHistory()
    bridge.status(computeStatus())
  }

  /** /undo（M5 裁定）：对话级回滚到上一用户消息之前；文件副作用由 git 兜底（不做文件快照）。 */
  function doUndo(): string {
    if (scheduler.isRunning) return undoBusy()
    let cut = -1
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!
      if (m.role === "user" && !m.content.some((b) => b.type === "tool_result")) {
        cut = i
        break
      }
    }
    if (cut < 0) return undoNothing()
    const removed = messages.length - cut
    messages.length = cut
    appendUndo(handle, cut)
    return undoResult(removed)
  }

  // ---- TUI 挂载 ----
  // banner 随 initialFlow 传入（React useEffect 订阅建立前 bridge.pushFlow 会丢失）
  // 诊断探针（NOH_TRACE_STDOUT=1）：ink 输出层原始字节流 dump 到 tmp-stdout.log——
  // 帧序列 / eraseLines 行数 / 光标序列逐帧分析（resume 空白排查新增，保留为诊断设施）。
  if (process.env.NOH_TRACE_STDOUT) {
    const fs = await import("node:fs")
    const origWrite = process.stdout.write.bind(process.stdout)
    let wseq = 0
    ;(process.stdout as unknown as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => {
      try {
        const s2 = typeof chunk === "string" ? chunk : Buffer.from(chunk as string).toString("utf-8")
        fs.appendFileSync("tmp-stdout.log", `
===W${wseq++} ${s2.length}B===
${s2}`)
      } catch {
        /* 探针自身绝不干扰主流程 */
      }
      return (origWrite as (c: unknown, ...r: unknown[]) => boolean)(chunk, ...rest)
    }
  }
  refreshGitInfo()
  const { renderTui } = await import("./tui/App.js")
  let unmountTui: () => void = () => {}
  const exitApp = () => {
    // 兜底关闭鼠标捕获 + 退出 alternate screen（App unmount 的 effect 清理理论已写；×2 强杀
    // 路径可能绕过 React 清理，残留会让宿主 shell 停在黑屏缓冲/持续发鼠标序列）
    // 清屏序（2026-12-17）：1049l 前先 \x1b[2J\x1b[H 清空 alt 缓冲——ConPTY 不真正分离
    // alt buffer，进程退出时会把内部缓冲（TUI 最后一帧）dump 给宿主终端当主屏内容，
    // 症状 = 退出后 PS 里残留整屏 TUI 帧碎片 + 提示符打进帧中间。先清空再退，泄漏即空屏。
    if (process.stdout.isTTY) process.stdout.write("\x1b[?1002l\x1b[?1006l\x1b[2J\x1b[H\x1b[?1049l")
    hub.abortAll()
    scheduler.abortPending()
    // ×2 强终止仍需等收尾：主 turn 的孤儿 tool_use 补配对 + 中断标记 + finally 落盘；
    // 后台子 Agent 被中止后 runTask finally 写 transcript 归档——都等到了再退。
    // 直接 process.exit 会丢掉整个 turn 的已完成消息（va3qqppn 会话实证）。2s 兜底防收尾卡死。
    const deadline = Date.now() + 2000
    const wait = () => {
      const drained = !scheduler.isRunning && background.pendingCount === 0
      if (drained || Date.now() >= deadline) {
        unmountTui()
        process.stderr.write(exitHint(handle.meta.id))
        process.exit(0)
      }
      setTimeout(wait, 50)
    }
    wait()
  }
  unmountTui = renderTui(
    {
      bridge,
      hub,
      scheduler,
      background,
      command: handleCommand,
      commands: SLASH_COMMANDS,
      sessionDir: handle.dir,
      initialStatus: computeStatus(),
      initialFlow: [
        {
          id: 0,
          kind: "system",
          text: initialSystemBlock(
            handle.meta.id,
            SLASH_COMMANDS.map((c) => c.cmd).join(" "),
          ).join("\n"),
          tools: [],
        },
      ],
    },
    exitApp,
  )
  if (startedWithPicker) {
    // 等 App 挂载并注册 bridge.onPicker 后再弹（下一帧）
    setImmediate(() => openResumePicker(exitApp))
  } else if (resumeIdx >= 0) {
    // 启动期历史重放（E 一致性）：--resume <id> 启动后历史入流，与 /resume 行为一致
    setImmediate(() => {
      bridge.pushFlow("system", resumedNotice(handle.meta.id, messages.length))
      replayHistory()
      bridge.status(computeStatus())
    })
  }
}

main().catch((err) => {
  console.error(String(err.message ?? err))
  process.exit(1)
})
