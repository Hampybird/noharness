import { ProviderError, type Message, type StreamEvent, type ToolSchema } from "../ir.js"
import { normalizeBaseUrl } from "../config.js"

// 重试语义：连接错误 / 429 / 5xx 指数退避 1s/2s/4s 共 3 次。
// 只覆盖"拿到 Response 之前"的失败；流中途中断直接抛错（断流重试需判已输出内容，防重复执行）。
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  label: string,
): Promise<Response> {
  const backoffs = [1000, 2000, 4000]
  let lastError: unknown
  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    try {
      const res = await fetch(url, init)
      if (res.ok) return res
      const retryable = res.status === 429 || res.status >= 500
      const bodyText = await res.text().catch(() => "")
      if (retryable && attempt < backoffs.length) {
        const retryAfter = res.headers.get("retry-after")
        const wait = retryAfter ? Number(retryAfter) * 1000 : backoffs[attempt]
        console.error(`[${label}] HTTP ${res.status}，${wait}ms 后重试 (${attempt + 1}/3)`)
        await sleep(wait)
        continue
      }
      throw new ProviderError(`HTTP ${res.status}: ${bodyText.slice(0, 500)}`, res.status, retryable)
    } catch (err) {
      if (err instanceof ProviderError && !err.retryable) throw err
      lastError = err
      if (attempt < backoffs.length) {
        console.error(`[${label}] 连接失败，${backoffs[attempt]}ms 后重试 (${attempt + 1}/3)`)
        await sleep(backoffs[attempt])
      }
    }
  }
  throw new ProviderError(`${label} 重试耗尽: ${String(lastError)}`)
}

export abstract class BaseProvider {
  constructor(
    protected baseUrl: string,
    protected apiKey: string,
    protected model: string,
    /** 单次输出预算（基线 64000；config max_output_tokens 可覆盖） */
    protected maxTokens: number = 64000,
  ) {
    this.baseUrl = normalizeBaseUrl(baseUrl)
  }

  abstract stream(
    system: string | null,
    messages: Message[],
    tools?: ToolSchema[],
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent>
}
