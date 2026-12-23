import { ProviderError, type Block, type Message, type StreamEvent, type ToolSchema, type Usage } from "../ir.js"
import { parseSSE } from "../sse.js"
import { BaseProvider, fetchWithRetry } from "./base.js"

// Anthropic Messages API 流式适配。
// thinking block 原样回传（含签名）；tool_result 在 user 消息内直通。
export class AnthropicProvider extends BaseProvider {
  async *stream(
    system: string | null,
    messages: Message[],
    tools?: ToolSchema[],
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: this.maxTokens,
      stream: true,
      messages: messages.map(anthropicMessage),
    }
    if (system && system.length > 0) body.system = system
    if (tools && tools.length > 0) {
      body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }))
    }

    const res = await fetchWithRetry(
      `${this.baseUrl}/v1/messages`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
        signal,
      },
      "anthropic",
    )
    if (!res.body) throw new ProviderError("响应无 body 流")

    const blocks: Block[] = []
    const jsonBuf = new Map<number, string>() // tool_use input_json_delta 按 index 累积
    let usage: Usage = { input: 0, output: 0 }
    let stopReason: string | undefined

    for await (const evt of parseSSE(res.body)) {
      if (!evt.data || evt.data === "[DONE]") continue
      const data = JSON.parse(evt.data) as any
      switch (data.type) {
        case "message_start": {
          const u = data.message?.usage ?? {}
          // 部分网关的 usage 字段形态不一（input_tokens / prompt_tokens），兼容缺失（M2 研判：in=0 修复）。
          // cache_creation 按 Anthropic 规范计入全量（部分低版本网关连这两个缓存字段都不给——
          // 那是网关侧缺陷，estimateNow 的 max 兜底负责纠偏，这里把规范内的字段都加上）
          usage.input =
            (u.input_tokens ?? u.prompt_tokens ?? 0) +
            (u.cache_read_input_tokens ?? 0) +
            (u.cache_creation_input_tokens ?? 0)
          if (usage.output === 0 && (u.output_tokens ?? u.completion_tokens ?? 0) > 0)
            usage.output = u.output_tokens ?? u.completion_tokens
          break
        }
        case "content_block_start": {
          const cb = data.content_block
          if (cb.type === "text") blocks[data.index] = { type: "text", text: cb.text ?? "" }
          else if (cb.type === "thinking")
            blocks[data.index] = {
              type: "thinking",
              text: cb.thinking ?? "",
              providerMeta: cb.signature ? { signature: cb.signature } : undefined,
            }
          else if (cb.type === "tool_use") {
            blocks[data.index] = { type: "tool_use", id: cb.id, name: cb.name, input: {} }
            jsonBuf.set(data.index, "")
            yield { kind: "tool-use-start", id: cb.id, name: cb.name }
          }
          break
        }
        case "content_block_delta": {
          const d = data.delta
          const block = blocks[data.index]
          if (d.type === "text_delta" && block?.type === "text") {
            block.text += d.text
            yield { kind: "text-delta", text: d.text }
          } else if (d.type === "thinking_delta" && block?.type === "thinking") {
            block.text += d.thinking
            yield { kind: "thinking-delta", text: d.thinking }
          } else if (d.type === "signature_delta" && block?.type === "thinking") {
            const pm = (block.providerMeta ??= {}) as { signature?: string }
            pm.signature = (pm.signature ?? "") + d.signature
          } else if (d.type === "input_json_delta" && block?.type === "tool_use") {
            jsonBuf.set(data.index, (jsonBuf.get(data.index) ?? "") + d.partial_json)
          }
          break
        }
        case "content_block_stop": {
          if (jsonBuf.has(data.index)) {
            const raw = jsonBuf.get(data.index) ?? ""
            const block = blocks[data.index]
            if (block?.type === "tool_use") {
              block.input = raw.trim() === "" ? {} : JSON.parse(raw)
            }
            jsonBuf.delete(data.index)
          }
          break
        }
        case "message_delta": {
          if (data.usage?.output_tokens != null) usage.output = data.usage.output_tokens
          // 兜底：部分网关把 input usage 放在 message_delta
          if ((usage.input ?? 0) === 0 && data.usage?.input_tokens != null) usage.input = data.usage.input_tokens
          if (data.delta?.stop_reason) stopReason = data.delta.stop_reason
          break
        }
        case "message_stop": {
          yield {
            kind: "done",
            message: { role: "assistant", content: blocks.filter(Boolean), usage, model: this.model, stopReason },
          }
          return
        }
        case "error": {
          throw new ProviderError(`流内错误: ${JSON.stringify(data.error ?? data)}`)
        }
      }
    }
    throw new ProviderError("流中断：未收到 message_stop")
  }
}

function anthropicBlock(b: Block): unknown {
  switch (b.type) {
    case "text":
      return { type: "text", text: b.text }
    case "thinking":
      return { type: "thinking", thinking: b.text, signature: (b.providerMeta as any)?.signature ?? "" }
    case "image":
      return { type: "image", source: { type: "base64", media_type: b.media_type, data: b.data } }
    case "tool_use":
      return { type: "tool_use", id: b.id, name: b.name, input: b.input }
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: b.tool_use_id,
        content: b.content.map(anthropicBlock),
        ...(b.is_error ? { is_error: true } : {}),
      }
  }
}

function anthropicMessage(m: Message) {
  return { role: m.role, content: m.content.map(anthropicBlock) }
}
