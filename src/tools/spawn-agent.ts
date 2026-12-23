import type { ToolDef } from "./types.js"
import type { BackgroundAgents } from "../background.js"

// spawn_agent（，M5 异步裁定 2026-12-15）：受理即返回，子 Agent 后台占槽位执行，
// 完工/失败信号入收割队列自动触发主 turn。同步阻塞 v1（M3）在此退役——
// 主 Agent 不等待完工，派发后立即空闲；单轮并行派发天然支持。
// 嵌套 spawn 不禁止；并发槽位全局限流（无论谁派发占一槽）；transcript 落盘 scratch。
export function createSpawnAgentTool(background: BackgroundAgents): ToolDef {
  return {
    name: "spawn_agent",
    description:
      "派发子 Agent 后台执行独立任务：立即返回受理确认（不阻塞、不等待完工），完成后自动汇报到本会话。适用于：独立的子任务（并行处理独立目标）、大批量机械操作（隔离上下文避免污染主对话）、需要干净上下文的深度探索。prompt 要写成完整任务书（目标/约束/完成判据/产物要求），子 Agent 看不到主对话。派发后可立即继续做其他事或结束回复；完工信号会自动送达并触发新一轮处理。单轮可并行派发多个。model 可指定其他已配置模型跑轻量任务。允许子 Agent 再派发子 Agent。",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "完整任务书：目标、约束、完成判据、产物要求" },
        name: { type: "string", description: "子 Agent 名称（用于状态展示与 transcript 归档）" },
        model: { type: "string", description: "模型（provider/model_id），默认与主 Agent 相同" },
      },
      required: ["prompt"],
    },
    async execute(input, ctx) {
      const receipt = background.accept(
        {
          prompt: String(input.prompt ?? ""),
          name: typeof input.name === "string" ? input.name : undefined,
          model: typeof input.model === "string" ? input.model : undefined,
        },
        ctx,
      )
      return { content: [{ type: "text", text: receipt }], display: "spawn_agent 已受理（后台运行）" }
    },
  }
}
