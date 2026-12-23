// 最小 SSE 解析：按空行分块，每块提取 event/data 行。两个协议的流式响应共用。
export interface SSEEvent {
  event: string
  data: string
}

export async function* parseSSE(body: ReadableStream<Uint8Array>): AsyncGenerator<SSEEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let event = ""
  let dataLines: string[] = []

  const flush = function* (): Generator<SSEEvent> {
    if (dataLines.length > 0) {
      yield { event: event || "message", data: dataLines.join("\n") }
    }
    event = ""
    dataLines = []
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let idx: number
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "")
      buffer = buffer.slice(idx + 1)
      if (line === "") {
        yield* flush()
      } else if (line.startsWith("event:")) {
        event = line.slice(6).trim()
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim())
      }
      // 注释行（: ping 等）忽略
    }
  }
  yield* flush()
}
