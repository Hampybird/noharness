import { Box, Text, type DOMElement } from "ink"
import React, { useEffect, useState } from "react"
import type { FlowItem, Streaming, StatusInfo, AskPrompt, PickerState, ToolLine } from "./bridge.js"
import type { BackgroundTask } from "../background.js"
import { outputTruncatedLine, agentTailLabel, mouseTailLabel, agentQueuedLabel, agentActionsLabel, agentMoreLabel, askHintFree, askHintMulti, askHintSingle, inputHintLine, toolsOverflowLabel, gitDirtyLabel, gitCleanLabel, agentAskLabel, optionsOverflowLabel, customInputPrefix, pickerPageLabel, pickerHintLine, slashCompleteHintLine, linesTruncatedLabel } from "../i18n.js"
import { parseBlocks, layoutTable, padCell, isPipeRow, isTableBlockLines, isFenceOpen, isFenceClose, type MdTableBlock } from "./markdown.js"

// TUI 渲染组件。展示尺度：克制朴素、暗色基底；thinking/工具行均默认折叠一行
// （逐条点击写回展开态，无全局档）、子 Agent 只留状态条。
// ink 5 无内置 Spinner，自绘点阵旋转。
const DIM = "gray"
export const ACCENT = "cyan"
const WARN = "yellow"
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

// 行号台账的 ref 注册器（App 提供，缓存回调防 ref 每帧摘挂导致 Map 迭代序漂移）
export type Reg = (key: string) => (el: DOMElement | null) => void

export function Spinner({ text, color = DIM }: { text: string; color?: string }): React.ReactElement {
  const [i, setI] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setI((v) => (v + 1) % SPINNER_FRAMES.length), 100)
    return () => clearInterval(t)
  }, [])
  return (
    <Text color={color ?? DIM} selectable={false}>
      {SPINNER_FRAMES[i]} {text}
    </Text>
  )
}

// 工具输出档位（状态栏"工具"标签点击循环：collapse 默认 → preview → full）
const PREVIEW_LINES = 3
const PREVIEW_LINE_CHARS = 120

// 展开态模型（2026-12-17 简化）：无全局档，纯逐条——点击写回显式 bool，未点击默认折叠；
// 展开档固定 = 3 行预览（原三档 collapse/preview/full 随全局档一并退役）

function renderInline(text: string, keyBase: string): React.ReactNode[] {
  // 轻量 markdown 行内渲染：**bold**、`code`、[text](url)（克制三项，其余原样）
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]*\))/g)
  return parts.map((p, i) => {
    const key = `${keyBase}-${i}`
    if (p.startsWith("**") && p.endsWith("**") && p.length > 4) return <Text key={key} bold>{p.slice(2, -2)}</Text>
    if (p.startsWith("`") && p.endsWith("`") && p.length > 2) return <Text key={key} color={ACCENT}>{p.slice(1, -1)}</Text>
    const link = p.match(/^\[([^\]]+)\]\(([^)]*)\)$/)
    if (link) {
      return (
        <Text key={key}>
          <Text color={ACCENT} underline>{link[1]}</Text>
          {link[2] && <Text dimColor> ({link[2]})</Text>}
        </Text>
      )
    }
    return <Text key={key}>{p}</Text>
  })
}

/** markdown 表格网格：box-drawing 字符手工拼行——列宽按显示宽预分配（mdtable.ts 布局），
 *  逐字符控制拼装，不让 ink 二次 wrap（网格对齐靠精确列宽，行 Text 用 truncate 兜底防爆炸）。
 *  表头蓝、边框灰；columns 变化 → FlowRow memo 失效 → 此处 useMemo 重算重排（resize 自适应）。 */
function MdTable({ tbl, width }: { tbl: MdTableBlock; width: number }): React.ReactElement {
  const avail = Math.max(20, width - 1) // 右侧滚动条占 1 列（与 VP getViewportRect 口径一致）
  const lay = React.useMemo(() => layoutTable(tbl, avail), [tbl, avail])
  const widths = lay.widths
  const bar = (l: string, m: string, r: string, key: string): React.ReactElement => (
    <Text key={key} dimColor wrap="truncate-end">
      {l + widths.map((w) => "─".repeat(w + 2)).join(m) + r}
    </Text>
  )
  const gridLine = (cells: string[][], vi: number, header: boolean, key: string): React.ReactElement => (
    <Text key={key} wrap="truncate-end">
      {cells.map((cl, ci) => (
        <Text key={ci}>
          <Text dimColor>│ </Text>
          <Text color={header ? "blueBright" : undefined}>{padCell(cl[vi] ?? "", widths[ci]!, lay.aligns[ci]!)}</Text>
          <Text dimColor> </Text>
        </Text>
      ))}
      <Text dimColor>│</Text>
    </Text>
  )
  const headerH = Math.max(...lay.header.map((a) => a.length))
  return (
    <Box flexDirection="column">
      {bar("┌", "┬", "┐", "t")}
      {Array.from({ length: headerH }, (_, vi) => gridLine(lay.header, vi, true, `h${vi}`))}
      {bar("├", "┼", "┤", "m")}
      {lay.rows.map((cells, r) => {
        const h = Math.max(...cells.map((a) => a.length))
        const lines = Array.from({ length: h }, (_, vi) => gridLine(cells, vi, false, `${r}:${vi}`))
        // 行间横向分隔（最后一行下是底边框，不画）
        if (r < lay.rows.length - 1) lines.push(bar("├", "┼", "┤", `s${r}`))
        return lines
      })}
      {bar("└", "┴", "┘", "b")}
    </Box>
  )
}

/** fenced code 块：圆角盒 + dim 语言标签，内容原样（不渲染行内 md——代码块的 ### 与 ** 不被污染） */
function CodeBlock({ lang, lines, width }: { lang: string; lines: string[]; width: number }): React.ReactElement {
  const W = Math.max(20, width - 1)
  return (
    <Box borderStyle="round" borderColor="gray" width={W} flexDirection="column" paddingX={1}>
      {lang && <Text dimColor>{lang}</Text>}
      {lines.map((l, j) => (
        <Text key={j} wrap="wrap">{l === "" ? " " : l}</Text>
      ))}
    </Box>
  )
}

/** markdown 正文渲染：parseBlocks 切块（code/table/heading/hr/quote/list/普通行）。
 *  流式固化条目（assistant-line）与整块（assistant 重放）共用——单行/表格块/整篇皆走此入口。 */
function MarkdownBody({ text, columns }: { text: string; columns: number }): React.ReactElement {
  const blocks = React.useMemo(() => parseBlocks(text), [text])
  const W = Math.max(20, columns - 1)
  return (
    <Box flexDirection="column">
      {blocks.map((b, i) => {
        switch (b.type) {
          case "heading":
            // 层级靠色/重区分，不缩放字号：h1 青，h2 白，h3+ 灰
            return b.level === 1 ? (
              <Text key={i} bold color={ACCENT} wrap="wrap">{renderInline(b.text, `h${i}`)}</Text>
            ) : b.level === 2 ? (
              <Text key={i} bold wrap="wrap">{renderInline(b.text, `h${i}`)}</Text>
            ) : (
              <Text key={i} bold dimColor wrap="wrap">{renderInline(b.text, `h${i}`)}</Text>
            )
          case "hr":
            return <Text key={i} dimColor>{"─".repeat(W)}</Text>
          case "code":
            return <CodeBlock key={i} lang={b.lang} lines={b.lines} width={columns} />
          case "quote":
            return (
              <Box key={i} borderStyle="round" borderColor="gray" borderTop={false} borderRight={false} borderBottom={false} paddingLeft={1} flexDirection="column">
                {b.lines.map((l, j) => (
                  <Text key={j} dimColor italic wrap="wrap">{renderInline(l, `q${i}:${j}`)}</Text>
                ))}
              </Box>
            )
          case "list":
            return (
              <Text key={i} wrap="wrap">
                {" ".repeat(b.indent)}
                <Text dimColor>{b.bullet} </Text>
                {renderInline(b.rest, `li${i}`)}
              </Text>
            )
          case "table":
            return <MdTable key={i} tbl={b.tbl} width={columns} />
          default:
            return (
              <Text key={i} wrap="wrap">{renderInline(b.line, String(i))}</Text>
            )
        }
      })}
    </Box>
  )
}

/** 工具输出预览段：展开 = 3 行预览，折叠不显示 */
function ToolPreview({ text, expanded, selectable }: { text: string; expanded: boolean; selectable?: boolean }): React.ReactElement | null {
  if (!text || !expanded) return null
  const lines = text.replace(/\s+$/, "").split("\n")
  const cap = PREVIEW_LINES
  const shown = lines.slice(0, cap).map((l) => (l.length > PREVIEW_LINE_CHARS ? l.slice(0, PREVIEW_LINE_CHARS) + "…" : l))
  const rest = lines.length - shown.length
  return (
    <Box flexDirection="column" paddingLeft={3}>
      {shown.map((l, i) => (
        <Text key={i} dimColor wrap="truncate-end" selectable={selectable}>
          {l}
        </Text>
      ))}
      {rest > 0 && <Text dimColor selectable={selectable}>{outputTruncatedLine(rest)}</Text>}
    </Box>
  )
}

/** 工具类别色（区分性）：执行=黄 / 读=蓝 / 写改=绿 / 代理与交互=青；未知工具回退灰。 */
const TOOL_COLORS: Record<string, string> = {
  bash: WARN,
  read_file: "blueBright",
  write_file: "green",
  edit_file: "green",
  spawn_agent: ACCENT,
  ask_user: ACCENT,
}
const toolColor = (name: string): string => TOOL_COLORS[name] ?? DIM

/** 工具行渲染（三处共用：assistant 固化块 / assistant-tool 终态条 / 动态区执行中行）。
 *  glyph 随展开态：折叠一行 ▸（点击可展开）、展开 ▾、错误恒 ✗。
 *  头行按工具类别着色；展开的输出预览段恒灰（dimColor，内容不抢戏）。
 *  selectable 透传：流式区（动态区）传 false——选区只覆盖已固化文本（简报约束）。 */
function ToolRow({ t, expanded, selectable }: { t: ToolLine; expanded: boolean; selectable?: boolean }): React.ReactElement {
  return (
    <Box flexDirection="column">
      <Text color={t.isError ? "red" : toolColor(t.name)} wrap="truncate-end" selectable={selectable}>
        {t.isError ? "✗" : expanded ? "▾" : "▸"} {t.name}: {t.display}
        {t.ms > 0 ? ` (${(t.ms / 1000).toFixed(1)}s)` : ""}
      </Text>
      {!t.isError && t.preview && <ToolPreview text={t.preview} expanded={expanded} selectable={selectable} />}
    </Box>
  )
}

// ---- thinking 动画（250ms 一拍：星标每 3 拍轮换，点阵每拍前进一档，计时逐秒跳动） ----
// 星标集合注意避开 emoji-capable 字符（✳ U+2733 带 emoji 变体 ✳️，Windows Terminal 会 fallback
// 到彩色 emoji 字体渲染出绿色背景帧——U+2737 及以下无变体，安全）
const THINK_STARS = ["✻", "✽", "✶", "✷"]
const THINK_DOTS = ["", "·", "··", "···"]
const THINK_TICK_MS = 250

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, "0")
  const mm = String(m).padStart(h > 0 ? 2 : 1, "0")
  return h > 0 ? `${h}:${mm}:${sec}` : `${mm}:${sec}`
}

/** thinking 进行中指示（折叠态）：星标旋转 + 点阵出现→消失循环 + 动态计时，行尾 ▸ 提示可点 */
function ThinkingIndicator({ startedAt }: { startedAt: number | null }): React.ReactElement {
  const [i, setI] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setI((v) => (v + 1) % (THINK_STARS.length * 3)), THINK_TICK_MS)
    return () => clearInterval(t)
  }, [])
  const star = THINK_STARS[Math.floor(i / 3) % THINK_STARS.length]
  const dots = THINK_DOTS[i % THINK_DOTS.length]
  const elapsed = startedAt != null ? formatDuration(Date.now() - startedAt) : null
  return (
    <Text dimColor selectable={false}>
      {star} thinking{dots}
      {elapsed ? ` ${elapsed}` : ""} ▸
    </Text>
  )
}

/** FlowRow 的 thinking 呈现：展开 = 全文 italic（VP 视口可滚动，无预算约束）；折叠 = 单行头（▸ 可点提示） */
function ThinkingBlock({ text, expanded }: { text: string; expanded: boolean }): React.ReactElement {
  if (expanded) return <Text dimColor italic wrap="wrap">{text}</Text>
  return <Text dimColor>✻ thinking ▸</Text>
}

/** 台账注册包装：reg 缺省（无鼠标环境/测试）退化为普通 Box */
function RegBox({ reg, rk, children }: { reg?: Reg; rk: string; children: React.ReactNode }): React.ReactElement {
  return reg ? (
    <Box ref={reg(rk)}>{children}</Box>
  ) : (
    <Box>{children}</Box>
  )
}

export const FlowRow = React.memo(function FlowRow({
  item,
  thinkX,
  toolX,
  columns = 80,
}: {
  item: FlowItem
  /** 本条目 thinking 显式展开态（点击写回）；未点击默认折叠 */
  thinkX?: boolean
  /** 本条目工具显式展开态（点击写回）；未点击默认折叠 */
  toolX?: boolean
  /** 视口宽度（列）：markdown 表格自适应重排的驱动源——App 顶层读 stdout.columns，resize 时值
   *  变化使本 memo 失效（ink 自身 resize 重绘不穿透 React.memo），表格随之重排 */
  columns?: number
}): React.ReactElement {
  if (item.kind === "user") {
    return (
      <Box flexDirection="column">
        <Text color={ACCENT} bold wrap="wrap">
          {">"} {item.text}
        </Text>
      </Box>
    )
  }
  if (item.kind === "system") {
    return (
      <Text dimColor>
        · {item.text}
      </Text>
    )
  }
  if (item.kind === "error") {
    return <Text color="red">✗ {item.text}</Text>
  }
  // 流式正文行（行缓冲追加化）：连续紧凑流动；块首条目携带 thinking（本 message 的 thinking 在正文开始前下发）
  // 表格块条目（bridge 聚合的多行 pipe 文本）由 MarkdownBody 网格化渲染
  if (item.kind === "assistant-line") {
    return (
      <Box flexDirection="column">
        {item.thinking && <ThinkingBlock text={item.thinking} expanded={thinkX ?? false} />}
        {item.text && <MarkdownBody text={item.text} columns={columns} />}
      </Box>
    )
  }
  // 工具行终态（toolEnd 即时固化）
  if (item.kind === "assistant-tool") {
    return (
      <Box flexDirection="column">
        {item.tools.map((t, i) => (
          <ToolRow key={i} t={t} expanded={toolX ?? false} />
        ))}
      </Box>
    )
  }
  // assistant（会话历史重放等整条形态）
  return (
    <Box flexDirection="column">
      {item.thinking && <ThinkingBlock text={item.thinking} expanded={thinkX ?? false} />}
      {item.tools.map((t, i) => (
        <ToolRow key={i} t={t} expanded={toolX ?? false} />
      ))}
      {item.text && <MarkdownBody text={item.text} columns={columns} />}
    </Box>
  )
})

/** 滚动内容条目行数粗估（种子，与 FlowRow 渲染结构对齐，误差 ±1~2 行）：VP 滚动数学在条目未测量时
 *  用它参与几何计算，避免首帧闪顶/流式追加时滚动漂移；测量落地后按 key 覆盖。 */
export function estimateItemRows(
  item: FlowItem,
  columns: number,
  thinkExpanded?: boolean,
  toolExpanded?: boolean,
): number {
  const W = Math.max(20, columns - 2)
  const wrap = (text: string) => {
    let n = 0
    for (const l of text.split("\n")) n += Math.max(1, Math.ceil(l.length / W))
    return n
  }
  // 表格块粗估：pipe 行数 + 3（上下边框、表头分隔线；压缩换行增量不计——测量落地后覆盖）
  // 代码块粗估：围栏行数 + 盒边框 2 + 语言标签行
  const wrapMd = (text: string) => {
    const ls = text.split("\n")
    let n = 0
    let i = 0
    while (i < ls.length) {
      if (isFenceOpen(ls[i]!)) {
        let j = i + 1
        while (j < ls.length && !isFenceClose(ls[j]!)) j++
        if (j < ls.length) j++
        n += (j - i) + 2 + (!isFenceClose(ls[i]!) ? 1 : 0)
        i = j
        continue
      }
      if (isPipeRow(ls[i]!)) {
        let j = i
        while (j < ls.length && isPipeRow(ls[j]!)) j++
        if (isTableBlockLines(ls.slice(i, j))) n += (j - i) + 3
        else for (const l of ls.slice(i, j)) n += wrap(l)
        i = j
      } else {
        n += wrap(ls[i]!)
        i++
      }
    }
    return n
  }
  const toolCap = toolExpanded ? PREVIEW_LINES : 0
  const toolRows = item.tools.length * (1 + toolCap + (toolCap > 0 ? 1 : 0)) // 头行 + 预览 + 溢出提示
  // thinking 展开态 = 全文行数（VP 视口无预算约束）；折叠恒 1 行
  const thinkRows = item.thinking ? ((thinkExpanded ?? false) ? wrap(item.thinking) : 1) : 0
  switch (item.kind) {
    case "user":
      return wrap(item.text)
    case "system":
    case "error":
      return wrap(item.text)
    case "assistant-line":
      return thinkRows + (item.text ? wrapMd(item.text) : 0)
    case "assistant-tool":
      return toolRows
    default: // assistant 整块
      return thinkRows + toolRows + (item.text ? wrapMd(item.text) : 0)
  }
}

export function StreamingView({
  s,
  reg,
  thinkExpanded,
  toolX,
}: {
  s: Streaming
  /** 行号台账注册器（App 传入；不传退化为普通 Box） */
  reg?: Reg
  /** thinking 生效展开态（App 算好：streamThinkX ?? false） */
  thinkExpanded?: boolean
  /** 执行中工具行的显式展开态（index 键） */
  toolX?: Map<number, boolean>
}): React.ReactElement {
  const TOOL_CAP = 4
  const shownTools = s.tools.length > TOOL_CAP ? s.tools.slice(0, TOOL_CAP) : s.tools
  return (
    <Box flexDirection="column">
      <RegBox reg={reg} rk="stream:gap">
        <Box height={1} />
      </RegBox>
      {s.thinking && (
        <RegBox reg={reg} rk="stream:think">
          {thinkExpanded ? (
            <Text dimColor italic wrap="wrap" selectable={false}>
              {s.thinking}
            </Text>
          ) : (
            <ThinkingIndicator startedAt={s.thinkingStart} />
          )}
        </RegBox>
      )}
      {shownTools.map((t, i) => (
        <RegBox key={i} reg={reg} rk={`stream:tool:${i}`}>
          <ToolRow t={t} expanded={toolX?.get(i) ?? false} selectable={false} />
        </RegBox>
      ))}
      {s.tools.length > TOOL_CAP && (
        <RegBox reg={reg} rk="stream:overflow">
          <Text dimColor selectable={false}>{toolsOverflowLabel(s.tools.length - TOOL_CAP)}</Text>
        </RegBox>
      )}
      {s.activeTool && (
        <RegBox reg={reg} rk="stream:spinner">
          <Spinner text={`${s.activeTool}…`} />
        </RegBox>
      )}
      {s.text && (
        // 未完成行：截头留尾恒 1 视觉行（truncate-start），防长段落把动态区撑爆；完成即整行固化进 Static 全文
        <RegBox reg={reg} rk="stream:text">
          <Text dimColor wrap="truncate-start" selectable={false}>
            {s.text}
          </Text>
        </RegBox>
      )}
    </Box>
  )
}

/** 状态栏：→目录 · 模型 · 占比 · ↑输出 · 分支（如有）· 后台 · 左键模式
 *  （原右侧全局档位标签已退役——展开态纯逐条，2026-12-17；左键模式尾标是 TUI v2 右键切换器的镜像） */
export function StatusBar({
  status,
  subagents,
  mouseSelectMode,
}: {
  status: StatusInfo | null
  subagents: number
  /** 当前左键模式（右键切换）：false=点击展开，true=拖选复制；undefined 不显示 */
  mouseSelectMode?: boolean
}): React.ReactElement {
  if (!status) return <></>
  const pctColor = status.warn ? WARN : DIM
  return (
    <Box>
      <Box flexGrow={1} flexShrink={1}>
        <Text wrap="truncate-end">
          <Text color={DIM}>→{status.cwdName ?? ""} · </Text>
          <Text color={ACCENT}>{status.modelRef} · </Text>
          <Text color={pctColor}>
            {Math.round(status.ctxTokens / 1000)}k/{Math.round(status.ctxWindow / 1000)}k ({status.ctxPct.toFixed(1)}%)
            {status.compacted > 0 ? ` · mc${status.compacted}` : ""}
          </Text>
          <Text color={DIM}> · ↑{(status.totalOutput / 1000).toFixed(1)}k</Text>
          {status.git && (
            <Text color={status.git.dirty > 0 ? WARN : "green"}>
              {" · "}
              {status.git.dirty > 0
                ? gitDirtyLabel(status.git.branch, status.git.dirty)
                : gitCleanLabel(status.git.branch)}
            </Text>
          )}
          {subagents > 0 && <Text color={ACCENT}>{agentTailLabel(subagents)}</Text>}
          {mouseSelectMode !== undefined && (
            <Text color={mouseSelectMode ? ACCENT : DIM}>{mouseTailLabel(mouseSelectMode)}</Text>
          )}
        </Text>
      </Box>
    </Box>
  )
}

export function SubagentBar({ tasks }: { tasks: BackgroundTask[] }): React.ReactElement {
  const live = tasks.filter((t) => t.status === "running" || t.status === "queued")
  if (live.length === 0) return <></>
  // D3：动态区成员预算——后台任务行 cap 4，溢出汇总 1 行
  const CAP = 4
  const shown = live.length > CAP ? live.slice(0, CAP) : live
  return (
    <Box flexDirection="column">
      {shown.map((t) => (
        <Text key={t.id} color={t.status === "running" ? ACCENT : DIM} wrap="truncate-end">
          {t.status === "running" ? "◤" : "◔"} {t.name} [{t.status === "queued" ? agentQueuedLabel() : agentActionsLabel(t.toolCalls)}] {t.lastAction}
        </Text>
      ))}
      {live.length > CAP && <Text dimColor>{agentMoreLabel(live.length - CAP)}</Text>}
    </Box>
  )
}

export function AskOverlay({
  ask,
  idx,
  sel,
  inputs,
  answers,
  cursors,
  checks,
}: {
  ask: AskPrompt
  idx: number
  sel: number
  inputs: string[]
  answers: string[]
  cursors: number[]
  checks: boolean[][]
}): React.ReactElement {
  // 问题列表分色（已答绿 ✓、当前黄、未到 dim），选中项 ❯ + 反色。
  // 数字直达已退役（2026-12-18 陷阱题实锤：空 buffer 按数字即提交，自由文本无法以数字开头）。
  // D3：每问题选项行预算 cap 8（超出折叠计数）。
  // 多选题（multiSelect）：☐/☑ 勾选（Tab 全时 / Space 空输入时）；自定义输入行内光标（反色块）。
  const qs = ask.questions
  const cur = Math.min(idx, qs.length - 1)
  const multi = qs.length > 1
  return (
    <Box borderStyle="round" borderColor={WARN} flexDirection="column" paddingX={1}>
      <Text color={WARN} bold>
        ? {agentAskLabel(multi ? qs.length : 0)}
      </Text>
      {qs.map((q, i) => {
        const opts = q.options ?? []
        const active = i === cur
        const done = i < cur
        const typed = (inputs[i] ?? "").trim()
        const shown = opts.length > 8 ? opts.slice(0, 8) : opts
        const isMulti = q.multiSelect === true
        return (
          <Box key={i} flexDirection="column" marginTop={i === 0 ? 1 : 0}>
            {done ? (
              <>
                <Text color="green">✓ {q.question}</Text>
                <Text color="green">  → {answers[i] ?? ""}</Text>
              </>
            ) : active ? (
              <>
                <Text bold color="yellow">
                  {multi ? `${i + 1}. ` : ""}
                  {q.question}
                </Text>
                {shown.map((o, j) => {
                  const on = j === sel && (!typed || isMulti) // 多选：打字时高亮保留（Space 要对准目标）
                  return (
                    <Text key={j} inverse={on}>
                      {on ? "❯ " : "  "}
                      {isMulti ? `${checks[i]?.[j] ? "☑" : "☐"} ` : ""}
                      {o}
                    </Text>
                  )
                })}
                {opts.length > 8 && <Text dimColor>{optionsOverflowLabel(opts.length)}</Text>}
                {(() => {
                  const t = inputs[i] ?? ""
                  const c = Math.min(cursors[i] ?? t.length, t.length)
                  return (
                    <Text dimColor>
                      {customInputPrefix()}{t.slice(0, c)}
                      <Text inverse>{c < t.length ? t[c] : " "}</Text>
                      {t.slice(c + 1)}
                    </Text>
                  )
                })()}
              </>
            ) : (
              <Text dimColor>
                {multi ? `${i + 1}. ` : ""}
                {q.question}
              </Text>
            )}
          </Box>
        )
      })}
      <Box marginTop={1}>
        <Text dimColor>
          {(() => {
            const q = qs[cur]
            if (!q?.options?.length) return askHintFree()
            return q.multiSelect
              ? askHintMulti()
              : askHintSingle()
          })()}
        </Text>
      </Box>
    </Box>
  )
}

export function PickerOverlay({ picker }: { picker: PickerState }): React.ReactElement {
  // D3：视口窗口——列表超长（resume 会话可能几十条）时只渲染 sel 附近的 12 行，动态区恒有界
  const MAX = 12
  const total = picker.items.length
  const start = total > MAX ? Math.max(0, Math.min(picker.sel - Math.floor(MAX / 2), total - MAX)) : 0
  const shown = picker.items.slice(start, start + MAX)
  return (
    <Box borderStyle="round" borderColor={ACCENT} flexDirection="column" paddingX={1}>
      <Text color={ACCENT} bold>
        {picker.title}
      </Text>
      {shown.map((it, i) => {
        const idx = start + i
        const sel = idx === picker.sel
        return (
          <Text key={idx} color={sel ? ACCENT : undefined} wrap="truncate-end">
            {sel ? "❯ " : "  "}
            {it.label}
            {it.hint ? `  ${it.hint}` : ""}
          </Text>
        )
      })}
      {total > MAX && (
        <Text dimColor>
          {pickerPageLabel(start + 1, start + shown.length, total)}
        </Text>
      )}
      <Text dimColor>{pickerHintLine()}</Text>
    </Box>
  )
}

/** 输入框渲染窗口行数上限：多行编辑用滑动窗口兜住长文本，光标行恒可见 */
const INPUT_MAX_ROWS = 10

export function InputView({
  input,
  running,
  hint,
  completions,
}: {
  input: { text: string; cursor: number }
  running: boolean
  hint?: string
  /** Tab 补全候选块（"/" 前缀 + Tab 呼出；文本变化/提交即清空） */
  completions?: string[]
}): React.ReactElement {
  const { text, cursor } = input
  const multiline = text.includes("\n")
  const lines = text.split("\n")
  // 光标行/列：caret 夹在 \n 与下一字符之间算下一行行首（同主流编辑器，见 editing.ts）
  const cl = Math.min(text.slice(0, cursor).split("\n").length - 1, lines.length - 1)
  const cc = cursor - lines.slice(0, cl).reduce((n, l) => n + l.length + 1, 0)
  // 滑动窗口：行数超上限时窗口随光标平移（上下省略号标记截断方向）
  const start = Math.max(0, Math.min(cl - Math.floor(INPUT_MAX_ROWS / 2), lines.length - INPUT_MAX_ROWS))
  const end = Math.min(lines.length, start + INPUT_MAX_ROWS)
  const promptColor = running ? WARN : ACCENT
  return (
    <Box flexDirection="column">
      <Text dimColor>{"─".repeat(40)}</Text>
      {completions && completions.length > 0 && (
        <Box flexDirection="column">
          {completions.map((c, i) => (
            <Text key={i} color={ACCENT} wrap="truncate-end">
              {"  "}
              {c}
            </Text>
          ))}
          <Text dimColor>{slashCompleteHintLine()}</Text>
        </Box>
      )}
      {lines.map((row, i) => {
        if (i < start || i >= end) return null
        return (
          <Box key={i}>
            <Text color={promptColor} bold>
              {i === 0 ? (running ? "▌" : "> ") : "  "}
            </Text>
            {text === "" && i === 0 ? (
              <Text dimColor>{inputHintLine()}</Text>
            ) : (
              <Text>
                {start > 0 && i === start && <Text dimColor>… </Text>}
                {i === cl ? (
                  <>
                    {row.slice(0, cc)}
                    <Text inverse>{row[cc] ?? " "}</Text>
                    {row.slice(cc + 1)}
                  </>
                ) : row.length > 0 ? (
                  row
                ) : (
                  " " // 空行渲染一个空格，防行高塌陷错位
                )}
              </Text>
            )}
            {i === 0 && !multiline && hint && <Text dimColor> {hint}</Text>}
          </Box>
        )
      })}
      {end < lines.length && <Text dimColor>{linesTruncatedLabel(lines.length - end)}</Text>}
      {multiline && hint && <Text dimColor> {hint}</Text>}
    </Box>
  )
}

// banner 在 VP 模式下作为滚动内容首条目渲染（Static 已弃用——应用拥有全部滚动）
