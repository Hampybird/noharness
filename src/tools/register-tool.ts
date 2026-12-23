import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { textOutcome, type ToolContext, type ToolDef, type ToolOutcome } from "./types.js"
import { runShellCommand } from "./shell-run.js"

// register_tool：注册表就是文件系统——写入即注册（下一 turn 生效），删文件即注销。
export interface RegisteredToolDef {
  name: string
  description: string
  schema: object
  command: string
  input_mode: "args" | "stdin"
}

export function registeredToolDirs(cwd: string): string[] {
  return [join(homedir(), ".noharness", "tools"), join(cwd, ".agent", "tools")]
}

export const registerToolTool: ToolDef = {
  name: "register_tool",
  description:
    "把可复用的 CLI 工具注册进工具注册表（注册表就是文件系统）。写入 .agent/tools/{name}/tool.json（项目级）或 ~/.noharness/tools/{name}/tool.json（用户级），下一 turn 生效；删除 tool.json 即注销。执行语义：input_mode=stdin 时工具入参 JSON 全文经 stdin 传入 command；args 时按 schema 属性顺序以位置参数拼接（字符串加引号）。执行环境与 bash 相同（shell/UTF-8/超时/截断）。工具本体（脚本/二进制）由你自行落盘到同目录。",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "工具名（用作目录名）" },
      description: { type: "string", description: "工具用途说明（写给未来调用它的自己）" },
      schema: { type: "object", description: "JSON Schema（工具入参定义）" },
      command: { type: "string", description: "执行命令模板（经 shell 执行）" },
      input_mode: { type: "string", enum: ["args", "stdin"], description: "入参传递方式" },
      scope: { type: "string", enum: ["project", "global"], description: "项目级或用户级" },
    },
    required: ["name", "description", "schema", "command", "input_mode", "scope"],
  },
  async execute(input, ctx) {
    const name: string = String(input.name ?? "").trim()
    if (!/^[a-z0-9_-]+$/i.test(name)) return textOutcome(`工具名只允许字母数字下划线连字符: "${name}"`, { is_error: true })
    const dir =
      input.scope === "global"
        ? join(homedir(), ".noharness", "tools", name)
        : join(ctx.cwd, ".agent", "tools", name)
    mkdirSync(dir, { recursive: true })
    const def: RegisteredToolDef = {
      name,
      description: String(input.description ?? ""),
      schema: input.schema ?? { type: "object", properties: {} },
      command: String(input.command ?? ""),
      input_mode: input.input_mode === "args" ? "args" : "stdin",
    }
    writeFileSync(join(dir, "tool.json"), JSON.stringify(def, null, 2), "utf8")
    return textOutcome(
      `已注册 ${name}（${input.scope}，${dir}）——下一 turn 生效。删除该 tool.json 即注销。`,
      { display: `register_tool ${name}` },
    )
  },
}

function makeRegisteredTool(def: RegisteredToolDef): ToolDef {
  return {
    name: def.name,
    description: `${def.description}\n（注册工具，执行：${def.command}）`,
    inputSchema: def.schema,
    async execute(input: any, ctx: ToolContext): Promise<ToolOutcome> {
      const command =
        def.input_mode === "stdin" ? def.command : withPositionalArgs(def.command, def.schema, input)
      const r = await runShellCommand({
        command,
        cwd: ctx.cwd,
        shellPref: ctx.shellPref,
        signal: ctx.signal,
        scratchDir: ctx.scratchDir,
        scratchNamePrefix: `tool-${def.name}`,
        ...(def.input_mode === "stdin" ? { stdinData: JSON.stringify(input) } : {}),
      })
      const suffix = `\n[exit ${r.exit_code ?? "?"}]` + (r.output_file ? `\n[full output saved to ${r.output_file}]` : "")
      return textOutcome(r.output + suffix, {
        is_error: !r.aborted && !r.timedOut && r.exit_code !== 0 && r.exit_code !== null,
        display: `${def.name} ${def.command.slice(0, 40)}`,
      })
    },
  }
}

function withPositionalArgs(command: string, schema: any, input: any): string {
  const props: string[] = schema?.properties ? Object.keys(schema.properties) : []
  const vals = props.map((p) => {
    const v = input?.[p]
    return typeof v === "string" ? `"${v.replace(/"/g, '\\"')}"` : JSON.stringify(v ?? "")
  })
  return `${command} ${vals.join(" ")}`.trim()
}

/** 装载注册工具（项目级覆盖同名）。 */
export function loadRegisteredTools(cwd: string): ToolDef[] {
  const byName = new Map<string, ToolDef>()
  for (const dir of registeredToolDirs(cwd)) {
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir)) {
      const cfg = join(dir, name, "tool.json")
      if (!existsSync(cfg)) continue
      try {
        const def = JSON.parse(readFileSync(cfg, "utf8")) as RegisteredToolDef
        if (!def.name || !def.command) continue
        byName.set(def.name, makeRegisteredTool(def)) // 项目级目录后扫，同名覆盖
      } catch {
        // 损坏条目跳过
      }
    }
  }
  return [...byName.values()]
}
