// 表格布局探针：不同宽度下渲染 ASCII 网格，验证解析/列宽/wrap/对齐（不进 ink）
import { parseBlocks, layoutTable, padCell, isPipeRow, isTableBlockLines } from "../src/tui/markdown.js"

const sample = `| 服务 | 定位 | 仓库地址 | 默认分支 | 本地克隆 |
|:---:|:---|:---|:---:|:---|
| 网关 | LLM 聚合网关（gateway monorepo，~20 个子模块） | https://git.example.com/platform/gateway.git | develop | D:\\work\\gateway |
| 调度 | 任务调度服务 | https://git.example.com/platform/scheduler.git | main | 无 |
| 文档 | 站点文档生成器 | https://git.example.com/docs/site.git | master | /srv/docs |
| 注册中心 | 服务注册与发现 | https://git.example.com/platform/registry.git | master | /srv/registry |`

const narrow = `| 名 | 值 |
|---|---|
| 一个非常长的中文值会被逐字断行看看效果如何嗯 | short |`

function renderAscii(tblText: string, availW: number): string[] {
  const blocks = parseBlocks(tblText)
  const t = blocks[0]!.type === "table" ? blocks[0].tbl : null
  if (!t) throw new Error("not a table")
  const lay = layoutTable(t, availW)
  const out: string[] = []
  const bar = (l: string, m: string, r: string) =>
    out.push(l + lay.widths.map((w) => "─".repeat(w + 2)).join(m) + r)
  const line = (cells: string[][], vi: number) => {
    let s = ""
    for (let ci = 0; ci < cells.length; ci++) s += "│ " + padCell(cells[ci]![vi] ?? "", lay.widths[ci]!, lay.aligns[ci]!) + " "
    out.push(s + "│")
  }
  bar("┌", "┬", "┐")
  const headerH = Math.max(...lay.header.map((a) => a.length))
  for (let vi = 0; vi < headerH; vi++) line(lay.header, vi)
  bar("├", "┼", "┤")
  for (let r = 0; r < lay.rows.length; r++) {
    const cells = lay.rows[r]!
    const h = Math.max(...cells.map((a) => a.length))
    for (let vi = 0; vi < h; vi++) line(cells, vi)
    if (r < lay.rows.length - 1) bar("├", "┼", "┤") // 行间横向分隔（最后一行下是底边框）
  }
  bar("└", "┴", "┘")
  return out
}

function show(label: string, tblText: string, availW: number): void {
  console.log(`==== ${label} (avail ${availW}) ====`)
  for (const l of renderAscii(tblText, availW)) console.log(l)
  console.log()
}

// 判定函数冒烟
console.log("isPipeRow(' | a |') =", isPipeRow(" | a |"))
console.log("isTableBlockLines(header,sep) =", isTableBlockLines(["| a | b |", "|---|---|", "| 1 | 2 |"]))
console.log("isTableBlockLines(单行pipe) =", isTableBlockLines(["| a | b |"]))
console.log()

show("示例表(复刻截图)", sample, 100)
show("示例表窄窗", sample, 70)
show("窄窗更窄", sample, 48)
show("CJK 硬断", narrow, 40)

// 行宽断言：每行显示宽 ≤ availW
import { strW } from "../src/tui/markdown.js"
// 宽度断言：emoji 双宽（串行根因——手写 charW 对 emoji 算单宽，pad 漏差导致行尾竖线错位）
console.log("strW('✅') =", strW("✅"), "(期望 2)")
console.log("strW('✗') =", strW("✗"), "(期望 1)")
console.log("strW('中') =", strW("中"), "(期望 2)")
if (strW("✅") !== 2) console.error("FAIL: emoji 宽度仍为单宽")
const cases: Array<[string, string, number]> = [
  ["示例表", sample, 100],
  ["示例表", sample, 70],
  ["示例表", sample, 48],
  ["窄表", narrow, 40],
  ["窄表", narrow, 120],
]
let over = 0
for (const [label, t, w] of cases) {
  for (const l of renderAscii(t, w)) {
    const lw = strW(l)
    if (lw > w) {
      over++
      console.error(`OVER [${label} avail=${w}] 行宽=${lw}: ${l}`)
    }
  }
}
console.log(over === 0 ? "OK: 所有行宽 ≤ 可用宽" : `FAIL: ${over} 行溢出`)

// 块级解析验证：fenced code（吸收一切）/ heading / hr / quote / list / table 优先级
const mdSample = `# 标题一
普通段落，含 **粗体** 和 \`行内码\` 与 [链接文字](https://example.com/x)。

## 标题二

---

> 引用第一行
> 引用第二行

- 列表项一
- 列表项二
  1. 嵌套有序
3. 三级数字列表

\`\`\`ts
const a = "**这里不是粗体**";
// | 也不是 | 表格 |
\`\`\`

| 列A | 列B |
|:---|---:|
| 1 | 2 |`

for (const b of parseBlocks(mdSample)) {
  if (b.type === "text") console.log(`text  : ${b.line}`)
  else if (b.type === "heading") console.log(`h${b.level}    : ${b.text}`)
  else if (b.type === "hr") console.log("hr")
  else if (b.type === "code") console.log(`code  : lang=${b.lang} lines=${b.lines.length}`)
  else if (b.type === "quote") console.log(`quote : lines=${b.lines.length}`)
  else if (b.type === "list") console.log(`list  : indent=${b.indent} bullet=${b.bullet} rest=${b.rest}`)
  else if (b.type === "table") console.log(`table : ${b.tbl.rows.length} 行数据`)
}
