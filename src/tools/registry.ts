import type { ToolDef } from "./types.js"
import { readFileTool } from "./read-file.js"
import { writeFileTool } from "./write-file.js"
import { editFileTool } from "./edit-file.js"
import { bashTool, bashDescription } from "./bash.js"
import { askUserTool } from "./ask-user.js"
import { registerToolTool, loadRegisteredTools } from "./register-tool.js"
import type { BackgroundAgents } from "../background.js"

// 工具装载：7 个内置 + 注册表（项目级覆盖同名）。spawn_agent 由 CLI 构造注入。
// 每 turn 调用 buildTools（注册表动态变化：写入即注册下一 turn 生效；后台任务状态动态注入 description）。
export function builtInTools(): ToolDef[] {
  // bash 描述每 turn 从 ShellFacts 派生（探测+uname 行为验证，进程内缓存）——模块单例的
  // 静态描述只是兜底占位，真值以这里为准（spawnTool 的动态 description 同款模式）
  const bash = { ...bashTool, description: bashDescription() }
  return [readFileTool, writeFileTool, editFileTool, bash, askUserTool, registerToolTool]
}

export async function buildTools(cwd: string, spawnTool: ToolDef, background?: BackgroundAgents): Promise<ToolDef[]> {
  const registered = await loadRegisteredTools(cwd)
  const spawn: ToolDef = background
    ? { ...spawnTool, description: `${spawnTool.description}\n${background.snapshot}` }
    : spawnTool
  return [...builtInTools(), spawn, ...registered]
}
