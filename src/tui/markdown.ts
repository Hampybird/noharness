// markdown 块解析 + 表格布局：纯逻辑层，不含渲染。
// 渲染（MdTable / MarkdownBody）在 views.tsx，流式固化聚合（表格/代码块缓冲）在 bridge.ts。
//
// 设计取舍：
// - 宽度用 string-width（与 ink/WT 渲染同源的 EAW+emoji 宽度数据）：手写区段表对 emoji 会按
//   单宽算（WT 实渲双宽），pad 漏差导致网格行尾竖线错位——2026-12-19 踩坑后根治。
// - 表格单元格渲染为纯文本：行内 **bold**/`code`/链接修饰在宽度计算与渲染前统一 strip（克制：
//   网格内行内分段与 wrap 行边界无法简单对齐，不进网格）。
// - 列宽分配：natural = 各列最大内容宽；总宽超可用时按比例压缩（min 3），西文长 token（URL）
//   硬切，CJK 逐字可断。富余不摊派——表格宽度由内容决定，窄列保持窄。
// - 块级支持（2026-12-19 扩展）：fenced code（``` 对，最优先——代码块内容不被行内渲染污染）、
//   pipe table、heading、hr、quote、list item。setext 标题/嵌套 quote/语法高亮不做（克制）。

import stringWidth from "string-width"

export type Align = "left" | "center" | "right"

/** 显示宽度（string-width：grapheme 级 EAW + emoji 宽度，与 ink 内部同源） */
export function strW(s: string): number {
  return stringWidth(s)
}

export interface MdTableBlock {
  header: string[]
  rows: string[][]
  aligns: Align[]
}

// ---- 解析 ----

/** pipe 行判定：以前导空白 + | 开头 */
export function isPipeRow(line: string): boolean {
  return /^\s*\|/.test(line)
}

/** 行内 md 修饰 strip（**x** → x、`x` → x、[t](u) → t），供宽度计算与网格内纯文本渲染 */
export function stripInline(s: string): string {
  return s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1")
}

/** 解析 pipe 行为 cells：去首尾 |、处理 \| 转义、逐 cell trim */
function parseRow(line: string): string[] {
  let t = line.trim()
  if (t.startsWith("|")) t = t.slice(1)
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1)
  const ESC = "\x00"
  t = t.replace(/\\\|/g, ESC)
  return t.split("|").map((c) => c.trim().replaceAll(ESC, "|"))
}

/** 分隔行判定：| --- | :---: | 形式（cell 只由 : - 空白组成，至少一个 -） */
function isSepRow(line: string): boolean {
  const cells = parseRow(line)
  if (cells.length === 0) return false
  return cells.every((c) => /^:?-+:?$/.test(c))
}

function parseAligns(line: string): Align[] {
  return parseRow(line).map((c) => {
    const l = c.startsWith(":")
    const r = c.endsWith(":")
    if (l && r) return "center"
    if (r) return "right"
    return "left"
  })
}

function normalizeCells(cells: string[], n: number): string[] {
  const out = cells.slice(0, n)
  while (out.length < n) out.push("")
  return out
}

/** pipe 行序列 → 表格块（第二行必须是分隔行）；否则 null（误判还原走普通行） */
export function parseTableBlock(seg: string[]): MdTableBlock | null {
  if (seg.length < 2) return null
  if (!isSepRow(seg[1]!)) return null
  const aligns = parseAligns(seg[1]!)
  const n = aligns.length
  if (n === 0) return null
  const header = normalizeCells(parseRow(seg[0]!), n)
  const rows = seg.slice(2).map((l) => normalizeCells(parseRow(l), n))
  return { header, rows, aligns }
}

/** pipe 行序列是否构成表格块（bridge 聚合判定 + 行数粗估用） */
export function isTableBlockLines(seg: string[]): boolean {
  return seg.length >= 2 && isPipeRow(seg[0]!) && isSepRow(seg[1]!)
}

export type MdBlock =
  | { type: "text"; line: string }
  | { type: "table"; tbl: MdTableBlock }
  | { type: "code"; lang: string; lines: string[] }
  | { type: "heading"; level: number; text: string }
  | { type: "hr" }
  | { type: "quote"; lines: string[] }
  | { type: "list"; indent: number; bullet: string; rest: string }

/** fenced code 围栏开启行：``` 开头（info string 随意；流式聚合与块解析共用判定） */
export function isFenceOpen(line: string): boolean {
  return /^\s*```/.test(line)
}

/** fenced code 围栏闭合行：纯 ```（不带 info string） */
export function isFenceClose(line: string): boolean {
  return /^\s*```\s*$/.test(line)
}

/** markdown 文本切块：优先级 fenced code（吸收一切，代码内容不被误判）→ pipe 表格 →
 *  heading / hr / quote / list → 普通行。表格误判还原为普通行。 */
export function parseBlocks(text: string): MdBlock[] {
  const lines = text.split("\n")
  const blocks: MdBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    // fenced code：``` 开栏到闭栏（或文本尾——流式未闭合兜底）
    if (isFenceOpen(line)) {
      const lang = line.replace(/^\s*```/, "").trim()
      const body: string[] = []
      let j = i + 1
      while (j < lines.length && !isFenceClose(lines[j]!)) {
        body.push(lines[j]!)
        j++
      }
      if (j < lines.length) j++ // 闭合行
      blocks.push({ type: "code", lang, lines: body })
      i = j
      continue
    }
    // pipe table（连续 pipe 行）
    if (isPipeRow(line)) {
      let j = i
      while (j < lines.length && isPipeRow(lines[j]!)) j++
      const seg = lines.slice(i, j)
      const tbl = parseTableBlock(seg)
      if (tbl) blocks.push({ type: "table", tbl })
      else for (const l of seg) blocks.push({ type: "text", line: l })
      i = j
      continue
    }
    // heading：# 空格 标题（标准 ATX，要求空格防 #标签 误判）
    const h = line.match(/^(#{1,6})\s+(.*\S)\s*$/)
    if (h) {
      blocks.push({ type: "heading", level: h[1]!.length, text: h[2]! })
      i++
      continue
    }
    // hr：--- / *** / ___ 独占行
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push({ type: "hr" })
      i++
      continue
    }
    // quote：连续 > 行聚合（只剥一层 >）
    if (/^\s*>/.test(line)) {
      const q: string[] = []
      let j = i
      while (j < lines.length && /^\s*>/.test(lines[j]!)) {
        q.push(lines[j]!.replace(/^\s*>\s?/, ""))
        j++
      }
      blocks.push({ type: "quote", lines: q })
      i = j
      continue
    }
    // list item：单行（- / * / 1. / 1)），嵌套缩进保留
    const li = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*\S)\s*$/)
    if (li) {
      blocks.push({ type: "list", indent: li[1]!.length, bullet: li[2]!, rest: li[3]! })
      i++
      continue
    }
    blocks.push({ type: "text", line })
    i++
  }
  return blocks
}

// ---- wrap（按显示宽） ----

// token 三类：西文块（连续非空白非 CJK 全角，整体不拆——URL/路径超宽才硬切）、空白串、其余单字符（CJK 逐字可断）
const TOKEN_RE = /[^\s\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]+|\s+|[\s\S]/gu

/** cell 文本按列宽 wrap：词优先断行（空格处），CJK 逐字可断，超宽西文块硬切 */
export function wrapCell(s: string, w: number): string[] {
  const text = stripInline(s)
  if (w < 1) w = 1
  const out: string[] = []
  let cur = ""
  let curW = 0
  const pushCur = () => {
    out.push(cur)
    cur = ""
    curW = 0
  }
  const tokens = text.match(TOKEN_RE) ?? []
  for (const tk of tokens) {
    if (/^\s+$/.test(tk)) {
      // 空白：行首丢弃；放得下追加，放不下断行丢弃
      const tw = strW(tk)
      if (cur) {
        if (curW + tw <= w) {
          cur += tk
          curW += tw
        } else pushCur()
      }
      continue
    }
    const tw = strW(tk)
    if (tw > w) {
      // 硬切：逐字符填满每行（grapheme 组合 emoji 不拆——切点按码点，组合序列罕见可容忍）
      for (const ch of tk) {
        const cw = stringWidth(ch)
        if (curW + cw > w) pushCur()
        cur += ch
        curW += cw
      }
    } else if (curW + tw > w) {
      pushCur()
      cur = tk
      curW = tw
    } else {
      cur += tk
      curW += tw
    }
  }
  if (cur || out.length === 0) out.push(cur)
  return out
}

// ---- 布局 ----

const MIN_COL = 3

/** 列宽分配：natural 总和 ≤ avail 直接用；溢出按比例压缩 + 迭代修正（保证 Σ ≤ avail，允许 Σ < avail 的富余留白） */
export function layoutWidths(natural: number[], avail: number): number[] {
  const sum = natural.reduce((a, b) => a + b, 0)
  if (sum <= avail || sum === 0) return [...natural]
  let w = natural.map((v) => Math.max(MIN_COL, Math.floor((v * avail) / sum)))
  // 修正轮 ×2：min 卡出来的超额从最宽列扣；压缩省下的富余按缺口比例摊回
  for (let round = 0; round < 2; round++) {
    const s = w.reduce((a, b) => a + b, 0)
    if (s === avail) break
    if (s > avail) {
      let over = s - avail
      const order = [...w.keys()].sort((a, b) => w[b]! - w[a]!)
      for (const i of order) {
        if (over <= 0) break
        const take = Math.min(over, w[i]! - MIN_COL)
        if (take > 0) {
          w[i]! -= take
          over -= take
        }
      }
    } else {
      const gaps = natural.map((n, i) => n - w[i]!)
      const gs = gaps.reduce((a, b) => a + b, 0)
      if (gs <= 0) break
      const free = avail - s
      let rest = free
      for (let i = 0; i < w.length; i++) {
        const give = Math.min(gaps[i]!, Math.floor((gaps[i]! * free) / gs))
        w[i]! += give
        rest -= give
      }
      // 摊派零头从左到右补给有缺口的列
      for (let i = 0; i < w.length && rest > 0; i++) {
        const give = Math.min(gaps[i]! - Math.min(gaps[i]!, Math.floor((gaps[i]! * free) / gs)), rest)
        if (give > 0) {
          w[i]! += give
          rest -= give
        }
      }
    }
  }
  return w
}

export interface TableLayout {
  widths: number[]
  aligns: Align[]
  header: string[][] // header 每格的 wrap 行
  rows: string[][][] // 每数据行每格的 wrap 行
}

/** 表格网格总开销：每格左右各 1 空格（2n）+ 竖线 n+1（首、格间、尾） */
function gridOverhead(n: number): number {
  return 3 * n + 1
}

/** 完整布局：列宽分配 + 全部单元格 wrap */
export function layoutTable(tbl: MdTableBlock, availW: number): TableLayout {
  const n = tbl.header.length
  const allRows = [tbl.header, ...tbl.rows]
  const natural: number[] = []
  for (let c = 0; c < n; c++) {
    let mx = 0
    for (const r of allRows) {
      for (const line of (r[c] ?? "").split("\n")) mx = Math.max(mx, strW(stripInline(line)))
    }
    natural.push(Math.max(mx, 1))
  }
  const availContent = Math.max(MIN_COL, availW - gridOverhead(n))
  const widths = layoutWidths(natural, availContent)
  const wrapCellLines = (cell: string, ci: number): string[] =>
    cell.split("\n").flatMap((l) => wrapCell(l, widths[ci]!))
  return {
    widths,
    aligns: tbl.aligns,
    header: tbl.header.map((cell, ci) => wrapCellLines(cell, ci)),
    rows: tbl.rows.map((row) => row.map((cell, ci) => wrapCellLines(cell, ci))),
  }
}

/** cell 文本按列宽 pad（对齐 + 超宽兜底硬截）——渲染层用 */
export function padCell(text: string, w: number, align: Align): string {
  let t = text
  let tw = strW(t)
  if (tw > w) {
    const chars: string[] = []
    let acc = 0
    for (const ch of t) {
      const cw = stringWidth(ch)
      if (acc + cw > w) break
      chars.push(ch)
      acc += cw
    }
    t = chars.join("")
    tw = acc
  }
  const pad = Math.max(0, w - tw)
  if (align === "right") return " ".repeat(pad) + t
  if (align === "center") {
    const l = Math.floor(pad / 2)
    return " ".repeat(l) + t + " ".repeat(pad - l)
  }
  return t + " ".repeat(pad)
}
