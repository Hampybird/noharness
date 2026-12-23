// ink 渲染探针：FlowRow 渲染 markdown 条目到真实 TTY（winpty 下跑）
import React from "react"
import { render } from "ink"
import { FlowRow } from "../src/tui/views.js"

const SAMPLE = [
  "# 标题一",
  "普通段落，含 **粗体**、`行内码` 与 [链接文字](https://example.com/very-long-url-path) 展示。",
  "",
  "## 标题二",
  "",
  "---",
  "",
  "> 引用第一行",
  "> 引用第二行 **粗体也在**",
  "",
  "- 列表项一",
  "- 列表项二",
  "  1. 嵌套有序项",
  "",
  "```ts",
  'const a = "**这里不是粗体**";',
  "// | 也不是 | 表格 |",
  "```",
  "",
  "| 服务 | 定位 | 默认分支 |",
  "|:---:|:---|:---:|",
  "| 网关 | LLM 聚合网关 | develop |",
  "| 调度 | 任务调度服务 | main |",
  "",
  "| 能力 | 状态 | 现场证据 |",
  "|:---|:---:|:---|",
  "| 标题层级 | ✅ | 你正在看 h2，往下还有 h3 |",
  "| 删除线 | ✅ | ~~寒冷~~ 温暖是可以编译的 |",
  "| 脚注 | 🛠 | 试试看[^1] |",
].join("\n")

const w = Number(process.argv[2] ?? 100)
const item = { id: 1, kind: "assistant-line", text: SAMPLE, tools: [] } as const
render(<FlowRow item={item} columns={w} />, { exitOnCtrlC: true })
setTimeout(() => process.exit(0), 400)
