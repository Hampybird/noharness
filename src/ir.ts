// 统一消息中间表示
export type ImageMediaType = "image/png" | "image/jpeg" | "image/webp" | "image/gif"

export type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string; providerMeta?: unknown }
  | { type: "image"; media_type: ImageMediaType; data: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: Block[]; is_error?: boolean }

export interface Usage {
  input: number
  output: number
  cached?: number
}

export interface Message {
  role: "user" | "assistant"
  content: Block[]
  usage?: Usage
  model?: string
  /** 停止原因：end_turn/stop=正常；max_tokens/length=输出预算截断（runTurn 触发续写） */
  stopReason?: string
}

export type StreamEvent =
  | { kind: "text-delta"; text: string }
  | { kind: "thinking-delta"; text: string }
  | { kind: "tool-use-start"; id: string; name: string }
  | { kind: "done"; message: Message }

export interface ToolSchema {
  name: string
  description: string
  input_schema: object
}

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly retryable = false,
  ) {
    super(message)
  }
}
