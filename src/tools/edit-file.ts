import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { textOutcome, type ToolDef } from "./types.js"

export const editFileTool: ToolDef = {
  name: "edit_file",
  description:
    "精确替换编辑：old_string 必须在文件中唯一匹配；存在多处匹配且未声明 replace_all 时报错并列出匹配数；未命中报错。适用于小改动——大段重写请用 write_file。返回变更摘要。",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "绝对路径" },
      old_string: { type: "string", description: "待替换原文（含足够上下文以保证唯一）" },
      new_string: { type: "string", description: "替换为" },
      replace_all: { type: "boolean", description: "替换全部匹配（默认 false）" },
    },
    required: ["path", "old_string", "new_string"],
  },
  async execute(input) {
    const path: string = input.path
    const oldStr: string = input.old_string
    const newStr: string = input.new_string
    const replaceAll: boolean = input.replace_all === true
    if (!existsSync(path)) return textOutcome(`文件不存在: ${path}`, { is_error: true })
    const raw = readFileSync(path, "utf8")
    const count = raw.split(oldStr).length - 1
    if (count === 0) return textOutcome(`old_string 未命中（0 处匹配）: ${path}`, { is_error: true })
    if (count > 1 && !replaceAll) {
      return textOutcome(
        `old_string 命中 ${count} 处，需要更长的上下文保证唯一，或声明 replace_all=true`,
        { is_error: true },
      )
    }
    const next = replaceAll ? raw.replaceAll(oldStr, newStr) : raw.replace(oldStr, newStr)
    writeFileSync(path, next, "utf8")
    const before = raw.split("\n").length
    const after = next.split("\n").length
    return textOutcome(
      `编辑完成: ${path}（替换 ${replaceAll ? count : 1} 处，${before} 行 → ${after} 行）`,
      { display: `edit ${path}` },
    )
  },
}
