import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { textOutcome, type ToolDef } from "./types.js"

export const writeFileTool: ToolDef = {
  name: "write_file",
  description:
    "覆盖写文件（UTF-8 无 BOM），父目录不存在则自动创建。路径用绝对路径。返回写入字节数。",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "绝对路径" },
      content: { type: "string", description: "完整文件内容（覆盖写）" },
    },
    required: ["path", "content"],
  },
  async execute(input) {
    const path: string = input.path
    const content: string = input.content
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content, "utf8")
    const bytes = Buffer.byteLength(content, "utf8")
    return textOutcome(`已写入 ${path}（${bytes} bytes）`, { display: `write ${path}` })
  },
}
