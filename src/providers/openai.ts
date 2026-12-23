import { ProviderError, type Block, type Message, type StreamEvent, type ToolSchema, type Usage } from "../ir.js"
import { parseSSE } from "../sse.js"
import { BaseProvider, fetchWithRetry } from "./base.js"

// OpenAI 兼容 chat/completions 流式适配（Qwen/DeepSeek/GLM OpenAI 形态）。
// reasoning_content → thinking（不回传）；tool_result 拆 role:"tool" 消息。
export class OpenAIProvider extends BaseProvider {
  async *stream(
    system: string | null,
    messages: Message[],
    tools?: ToolSchema[],
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: openaiMessages(system, messages),
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: this.maxTokens,
    }
    if (tools && tools.length > 0) {
      body.tools = tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.input_schema },
      }))
    }

    const res = await fetchWithRetry(
      `${this.baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
        signal,
      },
      "openai",
    )
    if (!res.body) throw new ProviderError("响应无 body 流")

    const content: string[] = []
    const thinking: string[] = []
    const toolCalls = new Map<number, { id: string; name: string; args: string }>()
    let usage: Usage | undefined
    let stopReason: string | undefined

    for await (const evt of parseSSE(res.body)) {
      if (!evt.data) continue
      if (evt.data === "[DONE]") break
      const data = JSON.parse(evt.data) as any
      if (data.usage) {
        usage = {
          input: data.usage.prompt_tokens ?? 0,
          output: data.usage.completion_tokens ?? 0,
          cached: data.usage.prompt_tokens_details?.cached_tokens,
        }
      }
      const choice = data.choices?.[0]
      if (choice?.finish_reason) stopReason = choice.finish_reason
      const delta = choice?.delta
      if (!delta) continue
      if (delta.reasoning_content) {
        thinking.push(delta.reasoning_content)
        yield { kind: "thinking-delta", text: delta.reasoning_content }
      }
      if (delta.content) {
        content.push(delta.content)
        yield { kind: "text-delta", text: delta.content }
      }
      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          let entry = toolCalls.get(tc.index)
          if (!entry) {
            entry = { id: tc.id ?? "", name: "", args: "" }
            toolCalls.set(tc.index, entry)
            if (entry.id) yield { kind: "tool-use-start", id: entry.id, name: entry.name }
          }
          if (tc.id) entry.id = tc.id
          if (tc.function?.name) {
            const wasEmpty = entry.name === ""
            entry.name += tc.function.name
            if (wasEmpty && entry.id) yield { kind: "tool-use-start", id: entry.id, name: entry.name }
          }
          if (tc.function?.arguments) entry.args += tc.function.arguments
        }
      }
    }

    const blocks: Message["content"] = []
    if (thinking.length > 0) blocks.push({ type: "thinking", text: thinking.join("") })
    if (content.length > 0) blocks.push({ type: "text", text: content.join("") })
    for (const [, tc] of [...toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
      let input: unknown = {}
      try {
        input = tc.args.trim() === "" ? {} : JSON.parse(tc.args)
      } catch {
        throw new ProviderError(`tool_use 参数解析失败: ${tc.name} ${tc.args.slice(0, 200)}`)
      }
      blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input })
    }
    if (blocks.length === 0) throw new ProviderError("流结束但无任何内容")

    yield { kind: "done", message: { role: "assistant", content: blocks, usage, model: this.model, stopReason } }
  }
}

function openaiMessages(system: string | null, messages: Message[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  if (system && system.length > 0) out.push({ role: "system", content: system })

  for (const m of messages) {
    if (m.role === "assistant") {
      const text = m.content.filter((b) => b.type === "text").map((b) => (b as any).text).join("")
      const toolUses = m.content.filter((b) => b.type === "tool_use") as Extract<Block, { type: "tool_use" }>[]
      const msg: Record<string, unknown> = { role: "assistant", content: text || null }
      if (toolUses.length > 0) {
        msg.tool_calls = toolUses.map((tu) => ({
          id: tu.id,
          type: "function",
          function: { name: tu.name, arguments: JSON.stringify(tu.input) },
        }))
      }
      out.push(msg)
      continue
    }

    // user：拆开——tool_result 每个一条 role:"tool"；text/image 组装一条 user 消息
    const toolResults = m.content.filter((b) => b.type === "tool_result") as Extract<
      Block,
      { type: "tool_result" }
    >[]
    const plain = m.content.filter((b) => b.type !== "tool_result")

    for (const tr of toolResults) {
      const text = tr.content
        .filter((b) => b.type === "text")
        .map((b) => (b as any).text)
        .join("\n")
      const images = tr.content.filter((b) => b.type === "image") as Extract<Block, { type: "image" }>[]
      const body = (text || "[empty]") + (images.length > 0 ? `\n[${images.length} image(s) attached below]` : "")
      out.push({ role: "tool", tool_call_id: tr.tool_use_id, content: body, ...(tr.is_error ? {} : {}) })
      // OpenAI tool 消息不支持 image content，图片拆成紧跟的 user 消息
      if (images.length > 0) {
        out.push({
          role: "user",
          content: images.map((img) => ({
            type: "image_url",
            image_url: { url: `data:${img.media_type};base64,${img.data}` },
          })),
        })
      }
    }

    if (plain.length > 0) {
      const textOnly = plain.every((b) => b.type === "text")
      if (textOnly) {
        out.push({ role: "user", content: plain.map((b) => (b as any).text).join("") })
      } else {
        out.push({
          role: "user",
          content: plain.map((b) => {
            if (b.type === "text") return { type: "text", text: b.text }
            if (b.type === "image")
              return { type: "image_url", image_url: { url: `data:${b.media_type};base64,${b.data}` } }
            return { type: "text", text: `[unsupported block: ${b.type}]` }
          }),
        })
      }
    }
  }
  return out
}
