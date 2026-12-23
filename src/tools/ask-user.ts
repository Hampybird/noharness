import { textOutcome, type ToolDef } from "./types.js"

// ask_user：三合一——决策咨询/长任务挂起恢复点/会话状态机推进器。
// 交互能力由 CLI 注入（ctx.askUser）；子 Agent 与无头模式不带此能力，返回固定事实文本。
// questions[] 一次可带多个问题（TUI 逐个导航作答、一票返回）；旧 question/options 单问题形式保留兼容。

interface AskQuestion {
  question: string
  options?: string[]
  multiSelect?: boolean
}

const normQuestions = (input: Record<string, unknown>): AskQuestion[] => {
  const raw = input.questions
  if (Array.isArray(raw)) {
    return raw
      .filter((q): q is Record<string, unknown> => !!q && typeof (q as { question?: unknown }).question === "string" && ((q as { question: string }).question.trim() !== ""))
      .map((q) => ({
        question: (q.question as string).trim(),
        options: Array.isArray(q.options) && q.options.length ? q.options.map(String) : undefined,
        multiSelect: (q as { multiSelect?: unknown }).multiSelect === true,
      }))
  }
  if (typeof input.question === "string" && input.question.trim()) {
    const options = Array.isArray(input.options) && input.options.length ? input.options.map(String) : undefined
    return [{ question: input.question.trim(), options, multiSelect: input.multiSelect === true }]
  }
  return []
}

export const askUserTool: ToolDef = {
  name: "ask_user",
  description:
    "需要用户敲定或交互时使用（阻塞等待用户应答）。三种用途：决策咨询；长任务的挂起恢复点（耗时不确定的事用它封口当前回合，用户回来答复即续）；需要用户主动操作时（如人工登录、粘贴凭证）。questions 数组可一次发起多个问题（推荐：TUI 逐个导航作答、一票返回，每项可带 options 候选，multiSelect=true 时为多选题）；单个问题也可用旧形式 question+options。子 Agent 或无头模式下不可用，会返回固定提示。",
  inputSchema: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        description: "要问的问题列表（可一次多个，逐个作答一并返回）",
        items: {
          type: "object",
          properties: {
            question: { type: "string", description: "问题文本" },
            options: {
              type: "array",
              items: { type: "string" },
              description: "候选选项（可选；用户可从列表选择或自由输入）",
            },
            multiSelect: {
              type: "boolean",
              description: "多选题（可选，默认 false）：Tab 勾选（空输入时 Space 也可）、Enter 提交勾选集合；答案为勾选项拼接，用户自由输入文本会追加",
            },
          },
          required: ["question"],
        },
      },
      question: { type: "string", description: "（旧形式，单问题文本）" },
      options: { type: "array", items: { type: "string" }, description: "（旧形式，单问题的候选）" },
    },
  },
  async execute(input, ctx) {
    if (!ctx.askUser) {
      const note = ctx.isSubagent
        ? "[subagent: cannot reach user. If user input is needed, end and carry the question in your final reply.]"
        : "[headless: no user available. Decide autonomously or wrap up.]"
      return textOutcome(note, { display: "ask_user (unavailable)" })
    }
    const questions = normQuestions(input)
    if (!questions.length) {
      return textOutcome("[ask_user: 没有有效问题（question/questions 均未提供或为空）]", { display: "ask_user (no question)" })
    }
    const first = questions[0]!.question.slice(0, 40)
    return textOutcome(await ctx.askUser(questions), {
      display: questions.length === 1 ? `ask_user: ${first}` : `ask_user: ${questions.length} 个问题（${first}…）`,
    })
  },
}
