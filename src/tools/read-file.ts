import { existsSync, readFileSync, statSync } from "node:fs"
import { extname } from "node:path"
import { textOutcome, type ToolContext, type ToolDef, type ToolOutcome } from "./types.js"
import type { Block, ImageMediaType } from "../ir.js"

const IMAGE_TYPES: Record<string, ImageMediaType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
}

const MAX_LINES = 1000
const MAX_LINE_CHARS = 2000
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

export const readFileTool: ToolDef = {
  name: "read_file",
  description:
    "读取文件内容。文本文件默认返回全文；超过 1000 行只返回前 1000 行并提示用 offset/limit 续读；单行超 2000 字符会被截断。图片文件（png/jpg/jpeg/webp/gif，≤5MB）以图像返回。路径用绝对路径，Windows 下 \\ 与 / 皆可。",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "绝对路径" },
      offset: { type: "integer", description: "起始行（0 起），配合 limit 分页读大文件" },
      limit: { type: "integer", description: "读取行数" },
    },
    required: ["path"],
  },
  async execute(input, _ctx: ToolContext): Promise<ToolOutcome> {
    const path: string = input.path
    if (!existsSync(path)) return textOutcome(`文件不存在: ${path}`, { is_error: true })
    const st = statSync(path)
    if (st.isDirectory()) return textOutcome(`目标是目录: ${path}`, { is_error: true })

    const ext = extname(path).toLowerCase()
    const media = IMAGE_TYPES[ext]
    if (media) {
      if (st.size > MAX_IMAGE_BYTES) return textOutcome(`图片超过 5MB: ${path}`, { is_error: true })
      const data = readFileSync(path).toString("base64")
      const content: Block[] = [{ type: "image", media_type: media, data }]
      return { content, display: `read ${path}` }
    }

    const raw = readFileSync(path, "utf8")
    const allLines = raw.split("\n")
    const total = allLines.length
    let offset = typeof input.offset === "number" && input.offset >= 0 ? input.offset : 0
    let limit = typeof input.limit === "number" && input.limit > 0 ? input.limit : MAX_LINES
    if (offset === 0 && limit >= MAX_LINES && total <= MAX_LINES) {
      // 全文直读
      const text = allLines.map((l) => (l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) : l)).join("\n")
      return textOutcome(text, { display: `read ${path} (${total} lines)` })
    }
    const slice = allLines.slice(offset, offset + limit)
    const text = slice.map((l) => (l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) : l)).join("\n")
    const note =
      offset + limit < total
        ? `\n[truncated at line ${offset + slice.length} of ${total} — use offset=${offset + slice.length} to continue]`
        : ""
    return textOutcome(text + note, { display: `read ${path} (lines ${offset}-${offset + slice.length}/${total})` })
  },
}
