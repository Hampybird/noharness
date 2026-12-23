import { Box, Text, useInput, usePaste, useStdin, useStdout, render, measureElement, type DOMElement } from "ink"
import React, { useCallback, useEffect, useRef, useState } from "react"
import type { EventEmitter } from "node:events"
import { readFileSync } from "node:fs"
import { TuiBridge, type AskPrompt, type PickerState, type StatusInfo, type FlowItem, type Streaming } from "./bridge.js"
import { StreamingView, StatusBar, SubagentBar, AskOverlay, PickerOverlay, InputView, FlowRow, Spinner, estimateItemRows, ACCENT, type Reg } from "./views.js"
import { tips as tipsList } from "./tips.js"
import { tipPrefix, attachmentLabel, runningQueuedHint, onLangChange, mouseNoSelection, mouseSelectModeOn, mouseSelectModeOff, clipboardImageMiss, imagePlaceholder } from "../i18n.js"
import { Banner } from "./banner.js"
import { parseMouseEvent, parseCursorReport } from "./mouse.js"
import { copyToClipboard } from "./clipboard.js"
import { saveClipboardImage } from "./clipboard-image.js"
import {
  TextSelectionController,
  type MouseHandler,
  type SelectionQuery,
} from "./selection/use-text-selection.js"
import { moveVertically, lineStartOf, lineEndOf } from "./editing.js"
import type { SignalHub } from "../signals.js"
import type { TurnScheduler } from "../scheduler.js"
import type { BackgroundAgents, BackgroundTask } from "../background.js"

// TUI 顶层（M5 Esc 分层裁定 + VP 虚拟视口）：
//   Esc ×1 / Ctrl+C ×1 = 中断主 turn（后台任务照跑照报）；1s 内 ×2 = 强终止全部退出（防手滑同窗判定）
//   展开态纯逐条（无全局档，2026-12-17 退役）：点击 thinking/工具行写回显式值，未点击默认折叠；
//   Tab = 斜杠命令补全；PgUp/PgDn = 视口翻页
//   滚轮 = 滚动虚拟视口；鼠标左键 = 点击 thinking/工具行展开收起（最右列 = 滚动条跳转）
//   选取模式（TUI v2）：右键 = 模式切换器；选取模式内左键拖选字符级选区
//   （ink patch 帧桥反色高亮，释放即复制），右键 = 复制选区（无选区则退出模式），Esc = 清选区退出
//   流式区不可选（StreamingView selectable={false}，只选已固化文本）
//   斜杠命令由 cli 侧 command 回调处理
//   退格/Del/Home/End 按原始字节路由（lastRaw）：ink parseKeypress 丢序列——\x7f 被解析成 key.delete、
//   fn 键的 inp 被清空，光靠 (inp, key) 无法区分退格与真 Del（\x1b[3~）
//
// VP 虚拟视口（2026-12-22 真虚拟化：窗口切片渲染——视口 ± 一屏缓冲的条目真实渲染，窗口外
// 定高占位；此前"全量渲染 + overflow 裁剪"每帧 yoga 布局/渲染遍历 O(会话行数)，是长会话
// 滚轮/加载卡顿的根源，探针 scripts/perfprobe.mts 定量实证）：
// 应用拥有对话滚动——全部历史挂进定高 overflow="hidden" 裁剪容器，滚动 = 内层列 marginTop={-scrollTop}
// 平移（ink 输出层 output.clip 真裁剪），滚轮/PgUp/PgDn/滚动条驱动。终端原生 scrollback 不再承载对话
// （ink Static 已弃用），1000h 鼠标捕获与滚轮滚动因此共存——"滚轮滚历史 vs 鼠标点击"互斥的唯一解法。
// 旧的"行号台账 + 活窗口 + Static 固化定格"模型整体退役：展开态全量即时生效；DSR 锚定保留（帧尾无
// 换行 → cursorRow = 帧底），点击映射加滚动偏移修正。sticky = 钉底跟随新内容，向上滚动即脱离。
export interface TuiDeps {
  bridge: TuiBridge
  hub: SignalHub
  scheduler: TurnScheduler
  background: BackgroundAgents
  /** 斜杠命令处理（cli 侧实现）。返回 true = 已消费，不进调度器。 */
  command: (input: string) => boolean
  /** 斜杠命令表（Tab 补全数据源） */
  commands: { cmd: string; desc: string }[]
  /** 退出（cli 侧：abortAll + unmount + exit） */
  onExit: () => void
  /** 会话目录（剪贴板图片附件落盘：<sessionDir>/scratch/clipboard/） */
  sessionDir: string
  initialStatus: StatusInfo | null
  /** 挂载期 banner（React useEffect 订阅建立前的事件会丢失，故随 props 传入） */
  initialFlow?: FlowItem[]
}

const DSR_THROTTLE_MS = 120

/** VP 视口几何（纯函数，可测）：clipH 收紧到内容实际高（不足一屏不留空洞），滚动钳制在 [0, maxScroll]。
 *  非有限输入一律归零兜底：NaN 会让钳制数学全链路失效（scrollTop 越过内容末尾 → 大片越界空白）。 */
export function computeViewport(
  contentH: number,
  chromeH: number,
  rows: number,
  sticky: boolean,
  scrollTop: number,
): { clipH: number; maxScroll: number; clampedScrollTop: number } {
  if (!Number.isFinite(contentH) || contentH < 0) contentH = 0
  if (!Number.isFinite(chromeH) || chromeH < 0) chromeH = 0
  if (!Number.isFinite(scrollTop) || scrollTop < 0) scrollTop = 0
  const availH = Math.max(1, rows - chromeH)
  const clipH = Math.max(1, Math.min(availH, contentH))
  const maxScroll = Math.max(0, contentH - clipH)
  const clampedScrollTop = Math.max(0, Math.min(sticky ? maxScroll : scrollTop, maxScroll))
  return { clipH, maxScroll, clampedScrollTop }
}

/** VP 窗口切片（纯函数，可测）：视口 ± 行缓冲覆盖的条目索引区间 [winStart, winEnd)。
 *  hOf(i) = 第 i 条条目高（测量真值优先/种子兜底，由调用方注入 itemH）；leadH = 窗口前导
 *  内容高（banner）。命中判定：条目区间 [top, top+h) 与窗口 [scrollTop-buf, scrollTop+clipH+buf)
 *  相交。无命中（flow 空/防御）返回空区间。 */
export function computeWindow(
  count: number,
  hOf: (i: number) => number,
  leadH: number,
  scrollTop: number,
  clipH: number,
  bufH: number,
): { winStart: number; winEnd: number } {
  let winStart = count
  let winEnd = 0
  let acc = leadH
  for (let i = 0; i < count; i++) {
    const top = acc
    acc += hOf(i)
    if (top < scrollTop + clipH + bufH && acc > scrollTop - bufH) {
      if (i < winStart) winStart = i
      winEnd = i + 1
    }
  }
  if (winEnd < winStart) {
    winStart = 0
    winEnd = 0
  }
  return { winStart, winEnd }
}

// 导出以便无头集成测试注入 stdin 挂载（正式入口走 renderTui）
export function App(deps: TuiDeps): React.ReactElement {
  const [flow, setFlow] = useState<FlowItem[]>(deps.initialFlow ?? [])
  const [streaming, setStreaming] = useState<Streaming | null>(null)
  const [status, setStatus] = useState<StatusInfo | null>(deps.initialStatus)
  const [subagents, setSubagents] = useState<BackgroundTask[]>([])
  const [running, setRunning] = useState(false)
  const [input, setInput] = useState({ text: "", cursor: 0 })
  const [ask, setAsk] = useState<AskPrompt | null>(null)
  const [askIdx, setAskIdx] = useState(0) // 当前问题索引（多问题逐个推进）
  const [askSel, setAskSel] = useState(-1) // 当前问题的选中选项（-1 无）
  const [askInputs, setAskInputs] = useState<string[]>([]) // 每问题的自定义输入
  const [askCursors, setAskCursors] = useState<number[]>([]) // 每问题自定义输入的光标位（缺省=末尾）
  const [askChecks, setAskChecks] = useState<boolean[][]>([]) // 每问题多选勾选态（对齐 options 下标）
  const [askAnswers, setAskAnswers] = useState<string[]>([]) // 已答（渲染 ✓ 用）
  const [picker, setPicker] = useState<PickerState | null>(null)
  // 展开态：纯逐条显式值（点击写回），未点击默认折叠（全局档已退役 2026-12-17）
  const [toolX, setToolX] = useState(() => new Map<number, boolean>())
  const [thinkX, setThinkX] = useState(() => new Map<number, boolean>())
  const [streamToolX, setStreamToolX] = useState(() => new Map<number, boolean>())
  const [streamThinkX, setStreamThinkX] = useState<boolean | null>(null)
  const [completions, setCompletions] = useState<string[] | null>(null)
  // 实用提示：展示态绑 streaming（用户感知工作态）——messageEnd 即消失，不等 scheduler 收尾（落盘等）。
  // /lang 切换：i18n 模块态变化 → tick 触发整树重渲染（文案函数读模块态取新语言）
  const [, setLangTick] = useState(0)
  useEffect(() => onLangChange(() => setLangTick((v) => v + 1)), [])
  // 轮换：10s 随机换一条（不与当前重复），亮紫 spinner 打头（tips.ts 文案库）。
  const [tipIdx, setTipIdx] = useState(0)
  const tipsActive = streaming !== null && !ask && !picker && tipsList().length > 0
  useEffect(() => {
    if (!tipsActive || tipsList().length <= 1) return
    const t = setInterval(() => {
      setTipIdx((v) => {
        let n = v
        while (n === v) n = Math.floor(Math.random() * tipsList().length)
        return n
      })
    }, 10_000)
    return () => clearInterval(t)
  }, [tipsActive])
  // VP 滚动状态：sticky = 钉在底部跟随新内容；scrollTop 仅在脱离底部（向上滚）后生效
  const [sticky, setSticky] = useState(true)
  const [scrollTop, setScrollTop] = useState(0)
  const escAt = useRef(0)
  const ctrlCAt = useRef(0)

  // 鼠标/点击路径的"最新值"镜像：raw 监听 effect 只注册一次，闭包不能依赖渲染期 state
  const latest = useRef({ flow, ask, picker, toolX, thinkX, streamToolX, streamThinkX, sticky, scrollTop, streaming })
  latest.current = { flow, ask, picker, toolX, thinkX, streamToolX, streamThinkX, sticky, scrollTop, streaming }

  // ---- TUI v2 选区交互状态（简报 §二 定稿）----
  // 显式模式：selectMode=false 左键=点击语义；true 左键=选区语义。右键=切换器。
  const [selectMode, setSelectMode] = useState(false)
  // Esc 逃生舱：递增信号强制 hook 清选区（阈值模式下 isActive 恒真，需显式通道）
  const [escTick, setEscTick] = useState(0)
  // 待实验（简报 §二）：位移阈值方案（左键自动分流：拖≥阈值=选区，点按=点击）。
  // 实验开关——true 时 selectMode 退场（左键无需模式门禁，右键专职复制）。
  const DRAG_THRESHOLD_MODE = false
  const DRAG_THRESHOLD = 1
  // 选区状态机的鼠标事件入口（raw 层 → hook 的单点通道，stable 引用）
  const mouseHandlerRef = useRef<MouseHandler | null>(null)
  const subscribeMouse = useCallback((h: MouseHandler) => {
    mouseHandlerRef.current = h
    return () => {
      if (mouseHandlerRef.current === h) mouseHandlerRef.current = null
    }
  }, [])
  const selectionQueryRef = useRef<SelectionQuery | null>(null)
  // 阈值模式：press 落点暂存，move 达阈值才进状态机（选区从按下点起步）
  const pendingPress = useRef<{ col: number; row: number; started: boolean } | null>(null)
  const scrollbarDragRef = useRef(false) // 点击模式：滚动条拖拽态（press 最右列进入，move 跟随，release 退出）
  const [attachments, setAttachments] = useState<string[]>([]) // 剪贴板图片附件（绝对路径，提交时转 base64 image block）
  const pasteInFlight = useRef(false) // 剪贴板图片检测防重入（PS 冷启动 ~300ms）
  const selectModeRef = useRef(selectMode)
  selectModeRef.current = selectMode

  useEffect(() => {
    const unsubs = [
      deps.bridge.onFlow((item) => setFlow((f) => [...f, item])),
      deps.bridge.onStream((s) => {
        setStreaming(s)
        if (s === null) {
          // 流式段清空（messageEnd/endTurn/resetFlow）：显式展开态随之作废
          setStreamToolX(new Map())
          setStreamThinkX(null)
          // turn 结束即时翻转 running（200ms 轮询降级为兜底）——tips 行/状态标签不滞留
          setRunning(deps.scheduler.isRunning)
        }
      }),
      deps.bridge.onStatus((s) => setStatus(s)),
      deps.bridge.onAsk((a) => {
        setAsk(a)
        setAskIdx(0)
        setAskSel(-1)
        setAskInputs(a?.questions.map(() => "") ?? [])
        setAskCursors([])
        setAskChecks([])
        setAskAnswers([])
      }),
      deps.bridge.onPicker((p) => setPicker(p)),
      deps.bridge.onReset(() => {
        setFlow([])
        setStreaming(null)
        setToolX(new Map())
        setThinkX(new Map())
        setStreamToolX(new Map())
        setStreamThinkX(null)
        setCompletions(null)
        setSticky(true)
        setScrollTop(0)
      }),
    ]
    const iv = setInterval(() => {
      setSubagents(deps.background.list())
      setRunning(deps.scheduler.isRunning)
    }, 200)
    return () => {
      unsubs.forEach((u) => u())
      clearInterval(iv)
    }
  }, [deps])

  // ---- 展开态翻转（点击写回显式值 = 翻转当前生效值；默认折叠兜底 false。
  // functional setState + latest 镜像防闭包过期） ----
  const toggleThink = useCallback((id: number) => {
    const { thinkX } = latest.current
    const eff = thinkX.get(id) ?? false
    setThinkX((m) => {
      const n = new Map(m)
      n.set(id, !eff)
      return n
    })
  }, [])
  const toggleTool = useCallback((id: number) => {
    const { toolX } = latest.current
    const eff = toolX.get(id) ?? false
    setToolX((m) => {
      const n = new Map(m)
      n.set(id, !eff)
      return n
    })
  }, [])
  const toggleStreamThink = useCallback(() => {
    const { streamThinkX } = latest.current
    setStreamThinkX(!(streamThinkX ?? false))
  }, [])
  const toggleStreamTool = useCallback((i: number) => {
    const { streamToolX } = latest.current
    const eff = streamToolX.get(i) ?? false
    setStreamToolX((m) => {
      const n = new Map(m)
      n.set(i, !eff)
      return n
    })
  }, [])

  // ---- VP 几何与台账 ----
  const { stdout } = useStdout()
  const els = useRef(new Map<string, DOMElement>())
  const regCache = useRef(new Map<string, (el: DOMElement | null) => void>())
  const heights = useRef(new Map<string, number>()) // key → 测量高（每帧 ledger effect 刷新）
  const contentLedger = useRef<{ key: string; h: number }[]>([])
  const chromeLedger = useRef<{ key: string; h: number }[]>([])
  // 渲染树序台账索引（render 期构建，effect 消费）：虚拟化后 els Map 迭代序 ≠ 视觉序——
  // 条目进出窗口会重排 ref 挂载序，台账序必须显式锁定。content = banner + item:<id>（flow
  // 全量、含窗口外占位、按 flow 序）+ stream:*；chrome = return JSX 固定顺序。
  const ledgerOrder = useRef<{ content: { key: string; h: number }[]; chrome: string[] }>({ content: [], chrome: [] })
  const geo = useRef({ contentH: 0, chromeH: 0, clipH: 0, frameH: 0 }) // render 期写、effect/scrollBy 读（一帧滞后收敛）
  const cursorRow = useRef(0)
  const suppress = useRef(false)
  const suppressFallback = useRef<NodeJS.Timeout | null>(null)
  const dsrTimer = useRef<NodeJS.Timeout | null>(null)
  const lastDsrAt = useRef(0)

  // ref 注册器：回调按 key 缓存（每次渲染返回同一函数，避免 React 摘挂 ref 导致 Map 迭代序漂移——
  // Map 重 set 已存在的 key 会挪到末尾）。Map 迭代序 = ref 挂载序 = 内容视觉序（兄弟按树序 attach）。
  const reg = useCallback<Reg>((key) => {
    let fn = regCache.current.get(key)
    if (!fn) {
      fn = (el) => {
        if (el) els.current.set(key, el)
        else els.current.delete(key)
      }
      regCache.current.set(key, fn)
    }
    return fn
  }, [])

  // DSR 光标查询（领先沿+尾随沿节流）：流式期间帧高每帧都变，窗口内排尾随一拍防锚点持续滞后。
  // 非 TTY（管道/测试挂载）不写——没有应答方，纯污染输出。
  const sendDsr = useCallback(() => {
    if (!stdout.isTTY) return
    if (dsrTimer.current) return
    const wait = Math.max(0, lastDsrAt.current + DSR_THROTTLE_MS - Date.now())
    dsrTimer.current = setTimeout(() => {
      dsrTimer.current = null
      lastDsrAt.current = Date.now()
      stdout.write("\x1b[6n")
    }, wait)
  }, [stdout])

  const armSuppressFallback = useCallback(() => {
    // suppress 正常由 useInput 顶部消费清除；此处兜底——若 ink 未派发该 chunk，下一拍自动清除，
    // 防止标记滞留吞掉用户下一次真实按键
    if (suppressFallback.current) clearTimeout(suppressFallback.current)
    suppressFallback.current = setTimeout(() => {
      suppress.current = false
    }, 0)
  }, [])

  // ---- VP 滚动动作（raw listener 路径调用，读 geo 镜像防闭包过期） ----
  const scrollBy = useCallback((delta: number) => {
    const max = Math.max(0, geo.current.contentH - geo.current.clipH)
    const cur = latest.current.sticky ? max : latest.current.scrollTop
    const next = Math.max(0, cur + delta)
    setScrollTop(next)
    setSticky(next >= max)
  }, [])
  const scrollToRatio = useCallback((ratio: number) => {
    const max = Math.max(0, geo.current.contentH - geo.current.clipH)
    const next = Math.max(0, Math.min(max, Math.round(ratio * max)))
    setScrollTop(next)
    setSticky(next >= max)
  }, [])

  // 右键 = 切换当前左键模式（TUI v2 定稿；探针实证：WT 捕获下右键正常上报 button=2，
  // 按下/释放齐全）。点击模式 → 进入选取；选取模式 → 有选区则复制，无选区退出模式。
  // 旧"右键=复制所指"（条目级源文本复制）已退役——被字符级选区取代（91484c2 的 hit-test
  // 手法仅存于 handleClick）。当前左键模式镜像在状态栏尾标（StatusBar mouseSelectMode）。
  const handleRightClick = useCallback(
    (_col: number, _row: number) => {
      scrollbarDragRef.current = false // 防御：release 丢失场景下右键也终止拖拽态
      const L = latest.current
      if (L.ask || L.picker) return // overlay 遮挡下右键不路由
      if (DRAG_THRESHOLD_MODE) {
        // 阈值模式：左键自动分流（点击/拖选），右键专职复制选区
        if (selectionQueryRef.current?.copy()) return
        deps.bridge.pushFlow("system", mouseNoSelection())
        return
      }
      if (!selectModeRef.current) {
        setSelectMode(true)
        deps.bridge.pushFlow(
          "system",
          mouseSelectModeOn(),
        )
        return
      }
      // 选取模式：有选区 → 复制（选区保留，可重复右键复制）；无 → 退出模式
      if (selectionQueryRef.current?.copy()) return
      setSelectMode(false)
      deps.bridge.pushFlow(
        "system",
        mouseSelectModeOff(),
      )
    },
    [deps],
  )

  const handleClick = useCallback(
    (col: number, row: number) => {
      const L = latest.current
      if (L.ask || L.picker) return // overlay 遮挡下的点击不路由到底层条目
      const cur = cursorRow.current
      const frameH = geo.current.frameH
      if (!cur || frameH <= 0) return // DSR 锚点未就绪：忽略（1s 轮询很快补上）
      const frameTop = cur - frameH + 1
      const rel = row - frameTop // 帧内偏移（0 基）
      if (rel < 0) return // 命中帧上方（VP 模式基本为空，防御）
      const clipH = geo.current.clipH
      const scroll = L.sticky ? Math.max(0, geo.current.contentH - clipH) : L.scrollTop
      if (rel < clipH) {
        if (col >= (stdout.columns ?? 80)) {
          // 最右列 = 滚动条：按点击行比例跳转；返回 true 供分发器进入拖拽态（move 跟随）
          scrollToRatio(rel / Math.max(1, clipH - 1))
          return true
        }
        const contentRow = rel + scroll // 负 margin 平移修正 → 内容坐标
        const routeClick = (key: string) => {
          if (key === "stream:think") return toggleStreamThink()
          if (key.startsWith("stream:tool:")) return toggleStreamTool(Number(key.slice("stream:tool:".length)))
          if (key.startsWith("item:")) {
            const id = Number(key.slice("item:".length))
            const item = L.flow.find((f) => f.id === id)
            if (!item) return
            if (item.kind === "assistant-line" && item.thinking) toggleThink(id)
            else if (item.kind === "assistant-tool") toggleTool(id)
          }
        }
        let acc = 0
        for (const e of contentLedger.current) {
          if (contentRow < acc + e.h) return routeClick(e.key)
          acc += e.h
        }
        return
      }
      let rel2 = rel - clipH
      for (const e of chromeLedger.current) {
        if (rel2 < e.h) {
          // status 块：状态栏整条不可点击（原右侧"思考/工具"全局档位标签已随全局档退役，2026-12-17）
          return false
        }
        rel2 -= e.h
      }
      return false
    },
    [toggleThink, toggleTool, toggleStreamThink, toggleStreamTool, scrollToRatio, stdout],
  )

  // 滚动条拖拽（点击模式）：press 命中最右列 → handleClick 跳转 + 进入拖拽态；move 期间
  // 持续以 row 比例跟随（clamp 进帧区——拖拽可滑出对话区）；release 退出。row→ratio 换算
  // 与 handleClick 同构（frameTop/clipH），改动命中逻辑时两处必须同步。
  const handleScrollbarDrag = useCallback(
    (row: number) => {
      const cur = cursorRow.current
      const frameH = geo.current.frameH
      const clipH = geo.current.clipH
      if (!cur || frameH <= 0 || clipH <= 0) return
      const frameTop = cur - frameH + 1
      const rel = Math.min(Math.max(row - frameTop, 0), clipH - 1)
      scrollToRatio(rel / Math.max(1, clipH - 1))
    },
    [scrollToRatio],
  )

  // 剪贴板图片粘贴：空 bracketed paste（raw 层，WT 对图片剪贴板的行为）或 Ctrl+V 按键触发。
  // PS 冷启动 ~300ms，防重入；附件上限 8 张防手滑刷屏；无图静默。
  const handleClipboardPaste = useCallback(() => {
    if (process.platform !== "win32") return
    if (pasteInFlight.current) return
    pasteInFlight.current = true
    const out = `${deps.sessionDir}/scratch/clipboard/clipboard-${Date.now()}.png`
    saveClipboardImage(out)
      .then((ok) => {
        if (ok) setAttachments((a) => (a.length >= 8 ? a : [...a, out]))
        else deps.bridge.pushFlow("system", clipboardImageMiss())
      })
      .finally(() => {
        pasteInFlight.current = false
      })
  }, [deps.sessionDir])

  // 原始字节路由判据：在同一 'input' 事件流上挂只读监听记录原始 chunk。本 effect 声明在
  // useInput 之前 → 先注册 → 同一事件内先于 useInput 的解析执行。鼠标/DSR 序列在此拦截消费
  // （parseMouseEvent 全形态拦——滚轮/释放/移动也不能漏进 useInput 当文本），消费后置 suppress。
  // 滚轮 64/65 = VP 视口滚动（应用拥有滚轮——终端原生 scrollback 已不承载对话）。
  // ink 7：internal_eventEmitter 仍在 stdin context 值里（App.js 的 stdinContextValue），
  // 但公共类型 PublicProps 不再暴露——用窄断言取回，不依赖深路径导入。
  const { internal_eventEmitter } = useStdin() as unknown as { internal_eventEmitter: EventEmitter }
  const lastRaw = useRef("")
  useEffect(() => {
    const onRaw = (chunk: string | Buffer) => {
      const s = String(chunk)
      lastRaw.current = s
      // （空 bracketed paste 检测已退役：ink 7 input-parser 原生解析 2004h wrapper，
      //  空粘贴以 {paste:""} 走 'paste' 通道，由下方 usePaste 接管——此处不再观察。）
      const ev = parseMouseEvent(s)
      if (ev) {
        suppress.current = true
        lastRaw.current = ""
        armSuppressFallback()
        // move 事件（1002h 按钮运动跟踪：button ≥32 且非滚轮）→ 滚动条拖拽 / 选区状态机
        if (ev.press && ev.button >= 32 && ev.button < 64) {
          if (scrollbarDragRef.current) {
            handleScrollbarDrag(ev.row)
            return
          }
          if (DRAG_THRESHOLD_MODE && pendingPress.current) {
            const p = pendingPress.current
            if (!p.started) {
              // 位移阈值：max(|dx|,|dy|) ≥ 阈值 才进选区（点按手抖通常 ≤1 格）
              const dx = Math.abs(ev.col - p.col)
              const dy = Math.abs(ev.row - p.row)
              if (Math.max(dx, dy) < DRAG_THRESHOLD) return
              // 达阈值：从按下点起步（选区起点 = 按下位置，不是 move 位置）
              mouseHandlerRef.current?.({ name: "left-press", col: p.col, row: p.row })
              p.started = true
            }
            mouseHandlerRef.current?.({ name: "move", col: ev.col, row: ev.row })
            return
          }
          if (selectModeRef.current || DRAG_THRESHOLD_MODE) {
            mouseHandlerRef.current?.({ name: "move", col: ev.col, row: ev.row })
          }
          return
        }
        if (ev.press && ev.button === 0) {
          // 左键按下：阈值模式 → pending（release 定分流）；选取模式 → 状态机；否则点击语义
          if (DRAG_THRESHOLD_MODE) {
            pendingPress.current = { col: ev.col, row: ev.row, started: false }
          } else if (selectModeRef.current) {
            mouseHandlerRef.current?.({ name: "left-press", col: ev.col, row: ev.row })
          } else {
            // 点击模式：命中滚动条 → 跳转并进入拖拽态；普通点击 → handleClick 内路由
            if (handleClick(ev.col, ev.row)) scrollbarDragRef.current = true
          }
        } else if (!ev.press && ev.button === 0) {
          if (scrollbarDragRef.current) {
            scrollbarDragRef.current = false // 拖拽释放：press 已即时跳转，不再触发点击
            return
          }
          // 左键释放：pending 未起步 = 点击语义；其余 → 状态机 release
          const p = DRAG_THRESHOLD_MODE ? pendingPress.current : null
          pendingPress.current = null
          if (p && !p.started) handleClick(p.col, p.row)
          else if (selectModeRef.current || DRAG_THRESHOLD_MODE) {
            mouseHandlerRef.current?.({ name: "left-release", col: ev.col, row: ev.row })
          }
        } else if (ev.press && ev.button === 2) handleRightClick(ev.col, ev.row) // v2：模式切换器/复制选区
        else if (ev.press && ev.button === 64) scrollBy(-3)
        else if (ev.press && ev.button === 65) scrollBy(3)
        return
      }
      const cpr = parseCursorReport(s)
      if (cpr) {
        suppress.current = true
        lastRaw.current = ""
        armSuppressFallback()
        cursorRow.current = cpr.row
        return
      }
    }
    internal_eventEmitter.on("input", onRaw)
    return () => {
      internal_eventEmitter.off("input", onRaw)
    }
  }, [internal_eventEmitter, handleClick, handleRightClick, handleScrollbarDrag, handleClipboardPaste, armSuppressFallback, scrollBy])

  // bracketed paste 通道（ink 7 usePaste：自动开/还 2004h，wrapper 由 input-parser 剥离，
  // 粘贴体走独立 'paste' 事件——不再进 useInput）。空粘贴 = WT 对"剪贴板是图片"的 Ctrl+V
  // 行为（探针实证 \x1b[200~\x1b[201~ 零内容），贴图主路径；Ctrl+V 裸 \x16 兜底在 useInput。
  usePaste((pasted) => {
    if (pasted === "") {
      handleClipboardPaste()
      return
    }
    // ask overlay 激活：paste 路由进当前问题的自定义输入（与键盘分支同款单行语义）。
    // paste 与 useInput 是独立通道（ink 7 设计）——键盘走 ask 分支，paste 漏路由会把
    // 文本溜进被遮挡的主输入框（2026-12-22 实测：问答框 Ctrl+V 无效）。
    // useEffectEvent 保证回调取最新闭包，直接读 ask 态安全。
    if (ask) {
      const idx = Math.min(askIdx, ask.questions.length - 1)
      const typed = askInputs[idx] ?? ""
      const cur = Math.min(askCursors[idx] ?? typed.length, typed.length)
      const t = pasted.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n+/g, " ")
      setAskInputs((arr) => arr.map((s, i) => (i === idx ? s.slice(0, cur) + t + s.slice(cur) : s)))
      setAskCursors((arr) => {
        const next = [...arr] // 空数组坑：函数式 setState 展开赋值（map 不回调写不进）
        next[idx] = cur + t.length
        return next
      })
      return
    }
    if (picker) return // 纯选择器无自由输入，粘贴无意义，静默丢弃
    setCompletions(null)
    setInput(({ text, cursor }) => {
      const t = pasted.replace(/\r\n/g, "\n").replace(/\r/g, "\n") // 粘贴体归一换行，整体进 buffer
      return { text: text.slice(0, cursor) + t + text.slice(cursor), cursor: cursor + t.length }
    })
  })

  // 台账重建（每次渲染后）：遍历 els 测量 → heights 更新；台账序 = render 期锁定的
  // ledgerOrder（虚拟化后 Map 迭代序不再等于视觉序——条目进出窗口会重排 ref 挂载序，
  // 台账必须显式按 flow 序构建，hit-test 的 contentRow 累计才与滚动数学一致）。
  // 未测量条目回退 render 期种子（口径与 contentH 统一——旧版台账未测量记 0，与
  // contentH 的种子口径不一致，hit-test 有错位隐患，虚拟化改造顺带修复）。
  useEffect(() => {
    for (const [key, el] of els.current) {
      const m = measureElement(el)
      // 测量值防御：非有限（yogaNode 未就绪等）→ 删除条目回退种子。一个 NaN 混进 heights
      // 会把 contentH/maxScroll/clampedScrollTop 全链路污染成 NaN——视口滚过内容末尾、
      // 大片越界空白的形态（用户截图实证）。
      if (Number.isFinite(m.height) && m.height >= 0) heights.current.set(key, m.height)
      else heights.current.delete(key)
    }
    const cl = ledgerOrder.current.content.map(({ key, h }) => ({ key, h: heights.current.get(key) ?? h }))
    const fl = ledgerOrder.current.chrome.map((key) => ({ key, h: heights.current.get(key) ?? 0 }))
    contentLedger.current = cl
    chromeLedger.current = fl
    geo.current.chromeH = fl.reduce((a, b) => a + b.h, 0)
    const frameH = geo.current.clipH + geo.current.chromeH
    if (frameH !== geo.current.frameH) {
      geo.current.frameH = frameH
      sendDsr()
    }
  })

  // （终端缓冲/鼠标模式切换已上移到 renderTui：ink 首帧在 render() 内同步落盘，先于一切
  // useEffect——换屏若放在挂载 effect 里，首帧会先污染主缓冲区，且光标残留行号会被带进
  // alt buffer 导致整幅 UI 钉在错误位置。关闭序列仍由 unmount 闭包 + cli exitApp 兜底负责。）

  // 锚点自愈轮询：终端滚动/截断等造成的漂移，1s 内收敛
  useEffect(() => {
    const iv = setInterval(sendDsr, 1000)
    return () => clearInterval(iv)
  }, [sendDsr])

  useInput((inp, key) => {
    const raw = lastRaw.current
    if (suppress.current) {
      suppress.current = false // 鼠标/DSR chunk 已被 raw 监听消费，别把残字当按键
      return
    }
    // ask overlay：输入定向到 resolver（唯一阻塞点）。多问题逐个推进：
    // Enter 作答当前问题并前进，Esc 整组取消；自定义输入优先于列表选中。
    if (ask) {
      const qs = ask.questions
      const idx = Math.min(askIdx, qs.length - 1)
      const q = qs[idx]!
      const opts = q.options ?? []
      const multi = q.multiSelect === true
      const finish = (answers: string[] | null) => {
        ask.resolve(answers)
        deps.bridge.ask(null)
      }
      const answerCurrent = (ans: string) => {
        setAskAnswers((arr) => {
          const next = [...arr]
          next[idx] = ans
          if (idx === qs.length - 1) finish(next.slice(0, qs.length))
          return next
        })
        if (idx < qs.length - 1) {
          setAskIdx(idx + 1)
          setAskSel(-1)
        }
      }
      if (key.escape) {
        finish(null)
        return
      }
      const typed = askInputs[idx] ?? ""
      const cur0 = Math.min(askCursors[idx] ?? typed.length, typed.length)
      if (key.return) {
        if (multi) {
          // 多选：勾选集合 + 自由输入附言，一并拼接提交
          const checks = askChecks[idx] ?? []
          const parts = opts.filter((_, j) => checks[j])
          if (typed.trim()) parts.push(typed.trim())
          const ans = parts.join("、")
          if (ans) answerCurrent(ans)
        } else {
          const ans = typed.trim() || (askSel >= 0 && askSel < opts.length ? opts[askSel]! : "")
          if (ans) answerCurrent(ans)
        }
        return
      }
      if (key.upArrow && opts.length) {
        setAskSel((s) => (s <= 0 ? opts.length - 1 : s - 1)) // 循环
        return
      }
      if (key.downArrow && opts.length) {
        setAskSel((s) => (s >= opts.length - 1 ? 0 : s + 1))
        return
      }
      // 自定义输入光标编辑：←/→ 移动、Home/End 跳首尾（2026-12-18 用户实测反馈）
      // 坑（11:39 实测 ABCDEX 实锤）：askCursors 起步是空数组，函数式 setState 里 arr.map 对
      // 空数组不执行回调——光标从未写入，按键全部无效。必须用展开赋值写法。
      const setCur = (v: number) =>
        setAskCursors((arr) => {
          const next = [...arr]
          next[idx] = v
          return next
        })
      if (key.leftArrow) {
        setCur(Math.max(0, cur0 - 1))
        return
      }
      if (key.rightArrow) {
        setCur(Math.min(typed.length, cur0 + 1))
        return
      }
      if (key.home) {
        setCur(0)
        return
      }
      if (key.end) {
        setCur(typed.length)
        return
      }
      const toggleAt = (j: number) => {
        setAskSel(j)
        setAskChecks((arr) => {
          const row = [...(arr[idx] ?? [])]
          while (row.length < opts.length) row.push(false)
          row[j] = !row[j]!
          const next = [...arr]
          next[idx] = row
          return next
        })
      }
      if (inp === " " && multi && opts.length && !typed) {
        // 多选题：Space = 勾选/取消高亮项——仅在自定义输入为空时生效；
        // 开始打字后 Space 归还输入（附言可以带空格），想再勾选先清空附言。
        if (askSel >= 0 && askSel < opts.length) toggleAt(askSel)
        return
      }
      if (key.tab && multi && opts.length) {
        // Tab = 全时勾选键（2026-12-18 用户追问「打字后想再选怎么办」）：
        // 勾选不触碰文本与光标，附言打到一半也能随时 ↑/↓ 对准目标 Tab 勾上。
        // 未导航过（askSel=-1）时默认勾第 1 项——Tab 是显式勾选意图，无 surprise 面。
        toggleAt(askSel >= 0 && askSel < opts.length ? askSel : 0)
        return
      }
      if (key.backspace) {
        // 删光标前一字符（\x7f/\x08）
        if (cur0 <= 0) return
        setAskInputs((arr) => arr.map((s, i) => (i === idx ? s.slice(0, cur0 - 1) + s.slice(cur0) : s)))
        setCur(cur0 - 1)
        return
      }
      if (key.delete) {
        // 删光标处字符（\x1b[3~），光标不动
        if (cur0 >= typed.length) return
        setAskInputs((arr) => arr.map((s, i) => (i === idx ? s.slice(0, cur0) + s.slice(cur0 + 1) : s)))
        return
      }
      if (inp && !key.ctrl) {
        const ins = inp.replace(/[\r\n]+/g, " ")
        setAskInputs((arr) => arr.map((s, i) => (i === idx ? s.slice(0, cur0) + ins + s.slice(cur0) : s)))
        setCur(cur0 + ins.length)
      }
      return
    }
    // picker overlay：↑↓ 选择
    if (picker) {
      if (key.escape) {
        // onCancel 存在则优先（如启动期 resume picker：Esc = 退出应用）；否则仅关 picker
        if (picker.onCancel) picker.onCancel()
        else deps.bridge.picker(null)
        return
      }
      if (key.upArrow) setPicker((p) => (p ? { ...p, sel: Math.max(0, p.sel - 1) } : p))
      else if (key.downArrow) setPicker((p) => (p ? { ...p, sel: Math.min(p.items.length - 1, p.sel + 1) } : p))
      else if (key.return) {
        const it = picker.items[picker.sel]
        deps.bridge.picker(null)
        if (it) picker.onPick(it.value)
      }
      return
    }
    // 中断键位
    const now = Date.now()
    if (key.ctrl && inp === "c") {
      if (now - ctrlCAt.current < 1000) {
        deps.onExit() // ×2 退出（abortAll 由 cli 侧执行）
        return
      }
      ctrlCAt.current = now
      if (running) {
        deps.hub.abortMainTurn() // ×1 中断主 turn，后台照跑
        setRunning(false) // 乐观置位：UI 立即响应；若未真停，200ms 轮询纠正回来
        setStreaming(null) // 展示层（tips/标签）同拍消失，不等收尾
      } else setInput({ text: "", cursor: 0 })
      return
    }
    if (key.escape) {
      // v2 逃生舱（简报 §二）：Esc = 清选区/退出选取模式，优先于中断语义
      if (!DRAG_THRESHOLD_MODE && selectModeRef.current) {
        setSelectMode(false)
        deps.bridge.pushFlow("system", mouseSelectModeOff())
        return
      }
      if (DRAG_THRESHOLD_MODE && selectionQueryRef.current?.getRange()) {
        setEscTick((t) => t + 1) // 仅清选区，不触碰中断/退出
        return
      }
      if (now - escAt.current < 1000) {
        deps.onExit() // Esc ×2 强终止全部
        return
      }
      escAt.current = now
      if (running) {
        deps.hub.abortMainTurn()
        setRunning(false) // 乐观置位：同 Ctrl+C
        setStreaming(null)
      }
      return
    }
    if (key.leftArrow) {
      setInput(({ text, cursor }) => ({ text, cursor: Math.max(0, cursor - 1) }))
      return
    }
    if (key.rightArrow) {
      setInput(({ text, cursor }) => ({ text, cursor: Math.min(text.length, cursor + 1) }))
      return
    }
    if (raw === "\x1b[H" || raw === "\x1b[1~" || raw === "\x1bOH") {
      // Home 跳行首（终端原始序列；ink key 对象无 home/end 且序列被清空，只能看原始字节）。
      // 多行 = 当前行首（与编辑器一致）；单行 = 文首（原语义不变）。
      setInput(({ text, cursor }) => ({ text, cursor: lineStartOf(text, cursor) }))
      return
    }
    if (raw === "\x1b[F" || raw === "\x1b[4~" || raw === "\x1bOF") {
      // End 跳行尾（多行 = 当前行行尾；单行 = 文末，原语义不变）
      setInput(({ text, cursor }) => ({ text, cursor: lineEndOf(text, cursor) }))
      return
    }
    if (raw === "\n" || raw === "\x1b\r") {
      // 换行进 buffer（多行编辑）。探针实测（scripts/keyprobe.mjs，2026-12-16）：
      // - Windows Terminal 下 Ctrl+Enter 发 \n，与回车 \r 可区分 → 本分支主路径；
      // - Ctrl+J 全终端恒发 \n（兜底键）；
      // - Shift+Enter 发 \r（与回车不可区分，勿绑——按了就是提交）；
      // - Alt+Enter 被 WT 默认全屏切换吞掉，\x1b\r 分支留给不占它的终端。
      // 回车 \r 不在此列——仍走提交。
      setCompletions(null)
      setInput(({ text, cursor }) => ({
        text: text.slice(0, cursor) + "\n" + text.slice(cursor),
        cursor: cursor + 1,
      }))
      return
    }
    if (key.ctrl && inp === "v") {
      // Ctrl+V 裸 \x16 兜底（终端拦 Ctrl+V 不透传 bracketed paste 时）——usePaste 没接住才走到这。
      // Alt+V 兜底已退役（2026-12-18）：Ctrl+V 主路径稳定后用户定夺，教 Alt+V 的文案随之删除
      handleClipboardPaste()
      return
    }
    if (key.return) {
      const text = input.text.trim()
      setInput({ text: "", cursor: 0 })
      setCompletions(null)
      if (!text && attachments.length === 0) return
      if (text && attachments.length === 0 && deps.command(text)) return // 斜杠命令不载图
      const images = attachments.map((p) => ({ media_type: "image/png" as const, data: readFileSync(p).toString("base64") }))
      deps.bridge.pushFlow("user", text || imagePlaceholder(images.length))
      deps.scheduler.enqueue({ kind: "user", text, images: images.length > 0 ? images : undefined })
      setAttachments([])
      return
    }
    if (key.backspace || key.delete) {
      // 退格家族 = \b（key.backspace）+ \x7f / \x1b\x7f（ink 误标成 key.delete）；只剩
      // \x1b[3~（真 Del）走"删光标处字符"。Alt+退格（\x1b\x7f）按退格处理。
      const bs = key.backspace || raw.includes("\x7f") || raw.includes("\b")
      // 输入框空 + 有附件 → 退格删除最后一个附件（附件管理键位）
      if (bs && input.text === "" && attachments.length > 0) {
        setCompletions(null)
        setAttachments((a) => a.slice(0, -1))
        return
      }
      setCompletions(null)
      setInput(({ text, cursor }) => {
        if (bs) {
          return cursor === 0
            ? { text, cursor }
            : { text: text.slice(0, cursor - 1) + text.slice(cursor), cursor: cursor - 1 }
        }
        return cursor >= text.length
          ? { text, cursor }
          : { text: text.slice(0, cursor) + text.slice(cursor + 1), cursor }
      })
      return
    }
    if (key.tab) {
      // 斜杠命令 Tab 补全：仅命令首 token（无空白）参与；唯一候选 → 补全+尾随空格并清候选，
      // 多候选 → 候选块进 InputView；无候选 → 清空。放早退之前（key.tab 会被无条件早退吞掉）。
      const text = input.text
      if (text.startsWith("/") && !/\s/.test(text)) {
        const matches = deps.commands.filter((c) => c.cmd.startsWith(text) && c.cmd !== text)
        if (matches.length === 1) {
          const cmd = matches[0]!.cmd
          setInput({ text: cmd + " ", cursor: cmd.length + 1 })
          setCompletions(null)
        } else if (matches.length > 1) {
          setCompletions(matches.map((c) => `${c.cmd}  ${c.desc}`))
        } else {
          setCompletions(null)
        }
        return
      }
      setCompletions(null)
      return
    }
    if (key.pageUp) {
      scrollBy(-Math.max(1, geo.current.clipH - 1))
      return
    }
    if (key.pageDown) {
      scrollBy(Math.max(1, geo.current.clipH - 1))
      return
    }
    if (key.upArrow || key.downArrow) {
      // 多行编辑：↑↓ 跨行移动光标（保列，clamp 到目标行行尾，见 editing.ts）；单行维持
      // 无操作——没有历史导航语义，不给"按↑弹历史"的意外
      setInput(({ text, cursor }) =>
        text.includes("\n")
          ? { text, cursor: moveVertically(text, cursor, key.upArrow ? -1 : 1) }
          : { text, cursor },
      )
      return
    }
    if (key.ctrl || key.meta || key.pageUp || key.pageDown) return
    if (inp) {
      // 插入到光标处（粘贴多字符整体插入）；快打/粘贴把退格字节合并进同一 chunk 时（ink
      // parseKeypress 走到兜底分支、key.delete 不置位）在这里按退格兜底，避免打出 \x7f 乱码
      setCompletions(null)
      setInput(({ text, cursor }) => {
        // 粘贴保留换行（长文本/代码块编辑）：\r\n / 孤 \r 统一成 \n。快打把回车合并进
        // 同一 chunk 的场景会从"提交"降级为"插换行"——与退格合并同理，可接受的合并代价
        const s = inp.replace(/\r\n?/g, "\n")
        let t = text
        let c = cursor
        for (const ch of s) {
          if (ch === "\x7f" || ch === "\b") {
            if (c > 0) {
              t = t.slice(0, c - 1) + t.slice(c)
              c--
            }
          } else {
            t = t.slice(0, c) + ch + t.slice(c)
            c += ch.length // 增补平面字符（emoji 等）按代码单元步进，防光标落进代理对中间
          }
        }
        return { text: t, cursor: c }
      })
    }
  })

  // ---- VP 几何（render 期）：内容高 = 测量值 ?? 估算种子（未测量的新条目/流式段参与滚动数学，
  // 测量落地后一帧内收敛）；clipH 收紧到内容实际高；sticky 时视口钉在 maxScroll。
  const columns = stdout.columns ?? 80
  const rows = stdout.rows ?? 30
  const liveCount = subagents.filter((t) => t.status === "running" || t.status === "queued").length
  const bannerH = heights.current.get("banner") ?? 6 // banner 种子（渐变条×2 + 标题行 + 上下边距）
  // 条目高度（测量真值优先，种子兜底）——切片、占位、台账、contentH 四处统一口径
  const itemH = (it: FlowItem): number => {
    const gap = it.kind === "user" || it.kind === "assistant" ? 1 : 0
    // 测量值 = 包装 Box 高，已含 gap 行（渲染层 gap 在包装层内，"父高=子高之和"）；
    // 估算种子 = FlowRow 行数，不含 gap → 未测量条目手动补。
    // 病史：gap 移进包装层后求和侧 +gap 忘删 → 测量条目双记 1 行 → resume 批量条目
    // 累计虚高几十行 → sticky 贴底视口整体落进内容末尾之下 = 大片越界空白（2026-12-17）。
    const measured = heights.current.get(`item:${it.id}`)
    return measured ?? gap + estimateItemRows(it, columns, thinkX.get(it.id), toolX.get(it.id))
  }
  let contentH = bannerH
  for (const it of flow) contentH += itemH(it)
  if (streaming) {
    // 流式段种子按 1 行/成员粗估（测量落地后按键覆盖；sticky 跟随对种子误差不敏感）
    contentH += heights.current.get("stream:gap") ?? 1
    if (streaming.thinking) contentH += heights.current.get("stream:think") ?? 1
    contentH += Math.min(streaming.tools.length, 4) * 2
    if (streaming.tools.length > 4) contentH += 1
    if (streaming.activeTool) contentH += heights.current.get("stream:spinner") ?? 1
    if (streaming.text) contentH += heights.current.get("stream:text") ?? 1
  }
  const chromeEst =
    5 +
    (completions && completions.length > 0 ? 6 : 0) +
    (ask ? 14 : 0) +
    (picker ? 17 : 0) +
    (liveCount > 0 ? 5 : 0) +
    (tipsActive ? 1 : 0)
  const chromeH = chromeLedger.current.length > 0 ? geo.current.chromeH : chromeEst
  const { clipH, maxScroll, clampedScrollTop } = computeViewport(contentH, chromeH, rows, sticky, scrollTop)
  // 求和链兜底：任何一条测量 NaN 都会把 contentH 带成 NaN，污染 thumbLen/geo（视口越界空白的根源之一）
  if (!Number.isFinite(contentH) || contentH < 0) contentH = 0
  geo.current.contentH = contentH

  // ---- VP 虚拟化窗口切片（2026-12-22）：只渲染视口 ± 缓冲的条目，窗口外定高占位（高度
  // = itemH 同口径，测量真值优先），树规模与会话长度解耦。此前"全量渲染 + overflow 裁剪"
  // 每帧 yoga 全树布局 + 全树渲染遍历 O(会话行数)，长会话滚轮/加载卡顿的根源（探针实测
  // 每 100 条 +35-40ms/帧，N=600 单帧 220-460ms）。占位同样挂台账 ref（显式 height，
  // measureElement 幂等回写）；台账序由 ledgerOrder 锁定（见 ledger effect）。凡进过窗口
  // 的条目测量真值留在 heights——看过的区域全真值，未看过的区域种子兜底（±1-2 行/条）。
  const VP_BUF = Math.max(1, clipH) // 上下各一屏行缓冲：滚轮 3 行/次，一屏缓冲覆盖连续滚动
  const { winStart, winEnd } = computeWindow(
    flow.length,
    (i) => itemH(flow[i]!),
    bannerH,
    clampedScrollTop,
    clipH,
    VP_BUF,
  )
  const contentEntries: { key: string; h: number }[] = [{ key: "banner", h: bannerH }]
  for (let i = 0; i < flow.length; i++) {
    const it = flow[i]!
    contentEntries.push({ key: `item:${it.id}`, h: itemH(it) })
  }
  // stream 段条目（h 种子与 contentH 流式段数学对齐；渲染条件与 StreamingView 严格同步——
  // 两处改动必须一起改）
  const streamEntries: { key: string; h: number }[] = []
  if (streaming) {
    streamEntries.push({ key: "stream:gap", h: heights.current.get("stream:gap") ?? 1 })
    if (streaming.thinking) streamEntries.push({ key: "stream:think", h: heights.current.get("stream:think") ?? 1 })
    for (let i = 0; i < Math.min(streaming.tools.length, 4); i++)
      streamEntries.push({ key: `stream:tool:${i}`, h: heights.current.get(`stream:tool:${i}`) ?? 2 })
    if (streaming.tools.length > 4) streamEntries.push({ key: "stream:overflow", h: heights.current.get("stream:overflow") ?? 1 })
    if (streaming.activeTool) streamEntries.push({ key: "stream:spinner", h: heights.current.get("stream:spinner") ?? 1 })
    if (streaming.text) streamEntries.push({ key: "stream:text", h: heights.current.get("stream:text") ?? 1 })
  }
  contentEntries.push(...streamEntries)
  // chrome 键序 = return JSX 固定顺序（改动 JSX 块顺序时此处必须同步）
  const chromeKeys: string[] = ["subagents"]
  if (ask) chromeKeys.push("ask")
  if (picker) chromeKeys.push("picker")
  if (status) chromeKeys.push("status")
  if (tipsActive) chromeKeys.push("tips")
  chromeKeys.push("input")
  ledgerOrder.current = { content: contentEntries, chrome: chromeKeys }
  // 诊断探针（NOH_DEBUG_GEO=1）：几何演化全链路 dump 到 cwd 下 tmp-geo.log（写文件，
  // 不走 stdout/stderr——conpty 混流会自污染屏幕快照）。meas 后第三个数 = 测量高度和，
  // contentH - banner - meas 高度和 - streaming 高度 = 估算种子贡献；虚高即越界空白区高度。
  if (process.env.NOH_DEBUG_GEO) {
    let measured = 0
    let estimated = 0
    let measuredH = 0
    for (const it of flow) {
      const mm = heights.current.get(`item:${it.id}`)
      if (mm !== undefined) { measured++; measuredH += mm }
      else estimated++
    }
    import("node:fs").then((fs) =>
      fs.appendFileSync(
        "tmp-geo.log",
        `t=${Date.now() % 100000} flow=${flow.length} meas=${measured}(${measuredH}) est=${estimated} contentH=${contentH} clipH=${clipH} maxScroll=${maxScroll} sticky=${sticky} scrollTop=${scrollTop} clamped=${clampedScrollTop}
`,
      ),
    )
  }
  geo.current.clipH = clipH

  // 滚动条：恒占最右 1 列（布局稳定不 reflow），maxScroll>0 时显示 track/thumb
  const thumbLen = contentH > 0 ? Math.max(1, Math.round((clipH * clipH) / contentH)) : clipH
  const thumbTop = maxScroll > 0 ? Math.round((clampedScrollTop / maxScroll) * (clipH - thumbLen)) : 0
  const scrollbar = (
    <Box width={1} flexDirection="column" flexShrink={0}>
      {Array.from({ length: clipH }, (_, i) => {
        const inThumb = maxScroll > 0 && i >= thumbTop && i < thumbTop + thumbLen
        return (
          <Text key={i} dimColor={!inThumb}>
            {inThumb ? "█" : maxScroll > 0 ? "│" : " "}
          </Text>
        )
      })}
    </Box>
  )

  return (
    <>
      {/* TUI v2 选区控制器（headless）：状态机/高亮/复制全部经帧桥，不渲染任何节点 */}
      <TextSelectionController
        isActive={(selectMode || DRAG_THRESHOLD_MODE) && !ask && !picker}
        getFrameTopRow={() => {
          const cur = cursorRow.current
          const fh = geo.current.frameH
          return cur > 0 && fh > 0 ? cur - fh + 1 : null
        }}
        getViewportRect={() => ({
          x: 0,
          y: 0,
          width: (stdout.columns ?? 80) - 1,
          height: geo.current.clipH,
        })}
        getScrollState={() => {
          const clipH = geo.current.clipH
          return {
            scrollTop: sticky
              ? Math.max(0, geo.current.contentH - clipH)
              : scrollTop,
            scrollHeight: geo.current.contentH,
            innerHeight: clipH,
          }
        }}
        hitTestScrollbar={(loc) => loc.col >= (stdout.columns ?? 80)}
        subscribeMouse={subscribeMouse}
        clearSignal={escTick}
        selectionQueryRef={selectionQueryRef}
      />
      <Box flexDirection="column">
      <Box flexDirection="row">
        <Box flexGrow={1} height={clipH} overflow="hidden" flexDirection="column">
          <Box flexDirection="column" flexShrink={0} marginTop={-clampedScrollTop}>
            <Box ref={reg("banner")}>
              <Banner />
            </Box>
            {flow.map((item, i) => {
              // VP 虚拟化：窗口外定高占位（树规模 O(窗口) 恒定），窗口内原样渲染。
              // 占位挂同一台账 ref（显式 height，测量幂等回写）；进出窗口 = Box 同型
              // update（children/height 变），FlowRow 挂载/卸载由 React 正常处理。
              if (i < winStart || i >= winEnd) {
                return <Box key={item.id} ref={reg(`item:${item.id}`)} height={itemH(item)} flexShrink={0} />
              }
              // user/assistant 类 gap 行在包装层内（measureElement 不含 margin，台账要求父高=子高之和）
              const gap = item.kind === "user" || item.kind === "assistant"
              return (
                <Box key={item.id} ref={reg(`item:${item.id}`)} flexDirection="column">
                  {gap && <Box height={1} />}
                  <FlowRow item={item} thinkX={thinkX.get(item.id)} toolX={toolX.get(item.id)} columns={columns} />
                </Box>
              )
            })}
            {streaming && (
              <StreamingView s={streaming} reg={reg} thinkExpanded={streamThinkX ?? false} toolX={streamToolX} />
            )}
          </Box>
        </Box>
        {scrollbar}
      </Box>
      <Box ref={reg("subagents")} flexDirection="column">
        <SubagentBar tasks={subagents} />
      </Box>
      {ask && (
        <Box ref={reg("ask")} flexDirection="column">
          <Box height={1} />
          <AskOverlay
            ask={ask}
            idx={askIdx}
            sel={askSel}
            inputs={askInputs}
            answers={askAnswers}
            cursors={askCursors}
            checks={askChecks}
          />
        </Box>
      )}
      {picker && (
        <Box ref={reg("picker")} flexDirection="column">
          <Box height={1} />
          <PickerOverlay picker={picker} />
        </Box>
      )}
      {status && (
        <Box ref={reg("status")} flexDirection="column">
          <Box height={1} />
          <StatusBar status={status} subagents={liveCount} mouseSelectMode={selectMode} />
        </Box>
      )}
      {tipsActive && (
        <Box ref={reg("tips")} flexDirection="column">
          <Spinner color="#C77DFF" text={tipPrefix() + (tipsList()[tipIdx % tipsList().length] ?? "")} />
        </Box>
      )}
      <Box ref={reg("input")} flexDirection="column">
        <Box height={1} />
        {attachments.length > 0 && (
          <Text color={ACCENT}>
            {attachmentLabel()}
            {attachments.map((p) => `[${p.split(/[\\/]/).pop()}]`).join(" ")}
          </Text>
        )}
        <InputView
          input={ask ? { text: "", cursor: 0 } : input}
          running={running}
          hint={streaming !== null ? runningQueuedHint() : undefined}
          completions={completions ?? undefined}
        />
      </Box>
      </Box>
    </>
  )
}

/** 挂载 TUI。返回 unmount（cli 侧退出路径调用）。 */
export function renderTui(deps: Omit<TuiDeps, "onExit">, onExit: () => void): () => void {
  // 终端模式必须在 ink 首帧之前落盘。ink 首帧在 render() 内同步写入（commit 阶段
  // onImmediateRender，先于一切 useEffect）——若换屏写在挂载 effect 里，首帧会先画进
  // 主缓冲区的 shell 光标残留处；且 1049h 按 xterm 语义不归位光标，残留行号被带进
  // alt buffer，ink 重绘（eraseLines 相对当前光标上擦再画）从此永远钉在残留位置：
  // 启动即"整个框架卡在屏幕中部、上方大片空白"（用户截图 + 字节捕获实证：首帧
  // #000 先于 1049h #002）。故：先换屏 + 显式归位，再挂载 React。
  const stdout = process.stdout
  if (stdout.isTTY) {
    stdout.write("\x1b[?1049h") // alternate screen：与宿主 shell 主缓冲区隔离，退出恢复宿主现场
    stdout.write("\x1b[H") // 1049h 不归位光标（xterm 语义）——必须显式回原点，否则首帧钉在残留行号上
    stdout.write("\x1b[?1000l\x1b[?1006l") // 清残留鼠标捕获：旧版本进程退出未清理会让新会话鼠标形态错乱（老窗口滚轮失效实证）
    stdout.write("\x1b[?1002h\x1b[?1006h") // SGR 鼠标 + 按钮运动跟踪恒开（1002h=1000h 超集：滚轮/按下/释放不变，多了按住移动——滚动条拖拽与选区拖选共用；ioprobe 实证 move 事件形态）
  }
  const instance = render(<App {...deps} onExit={onExit} />, { exitOnCtrlC: false })
  return () => {
    instance.unmount() // ink 收尾（log.done / 最终帧）先完成
    // 1049l 前先清空 alt 缓冲（\x1b[2J\x1b[H）——ConPTY 退出时会把内部缓冲 dump 给宿主
    // 终端当主屏内容（不真正分离 alt buffer），不清则 PS 里残留整屏 TUI 帧碎片
    if (stdout.isTTY) stdout.write("\x1b[?1002l\x1b[?1006l\x1b[2J\x1b[H\x1b[?1049l") // 清 alt 缓冲后退回主缓冲区
    // ×2 强杀路径可能绕过此闭包——cli exitApp 兜底写同一组关闭序列
  }
}
