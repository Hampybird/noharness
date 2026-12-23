import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Message, Usage } from "./ir.js"

// 会话持久化。M1 范围：message 事件 append-only + meta.json 状态；summary/title 事件随 M2/M4。
export interface SessionMeta {
  id: string
  created_at: string
  title: string
  model: string
  cwd: string
  total_input: number
  total_output: number
}

export interface SessionHandle {
  dir: string
  scratchDir: string
  meta: SessionMeta
}

export function sessionsRoot(): string {
  // 测试隔离口：smoke 等测试进程设 NOHARNESS_SESSIONS_ROOT 指向临时目录，
  // 避免临时会话污染真实会话列表（实证：smoke 会话 a/b/c 曾混进用户 resume 列表）
  return process.env.NOHARNESS_SESSIONS_ROOT ?? join(homedir(), ".noharness", "sessions")
}

function slugify(cwd: string): string {
  const base = cwd.split(/[\\/]/).filter(Boolean).pop() ?? "session"
  return base.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-").slice(0, 24) || "session"
}

export function createSession(cwd: string, model: string): SessionHandle {
  const now = new Date()
  const date = now.toISOString().slice(0, 10)
  const id8 = Math.random().toString(36).slice(2, 10)
  const id = `${date}-${slugify(cwd)}-${id8}`
  const dir = join(sessionsRoot(), id)
  const scratchDir = join(dir, "scratch")
  mkdirSync(scratchDir, { recursive: true })
  const meta: SessionMeta = {
    id,
    created_at: now.toISOString(),
    title: "（未命名）",
    model,
    cwd,
    total_input: 0,
    total_output: 0,
  }
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8")
  return { dir, scratchDir, meta }
}

export function appendMessage(handle: SessionHandle, msg: Message): void {
  appendFileSync(
    join(handle.dir, "history.jsonl"),
    JSON.stringify({ seq: nextSeq(handle.dir), type: "message", data: msg }) + "\n",
    "utf8",
  )
}

function nextSeq(dir: string): number {
  const path = join(dir, "history.jsonl")
  if (!existsSync(path)) return 0
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean)
  if (lines.length === 0) return 0
  const last = JSON.parse(lines[lines.length - 1]!)
  return (last.seq ?? 0) + 1
}

export function accumulateUsage(handle: SessionHandle, usage: Usage | undefined): void {
  if (!usage) return
  handle.meta.total_input += usage.input ?? 0
  handle.meta.total_output += usage.output ?? 0
  writeFileSync(join(handle.dir, "meta.json"), JSON.stringify(handle.meta, null, 2), "utf8")
}

export function setTitle(handle: SessionHandle, title: string): void {
  handle.meta.title = title
  writeFileSync(join(handle.dir, "meta.json"), JSON.stringify(handle.meta, null, 2), "utf8")
}

export function loadSession(id: string): {
  handle: SessionHandle
  messages: Message[]
  summary: { text: string; untilIndex: number } | null
} {
  const dir = join(sessionsRoot(), id)
  const metaPath = join(dir, "meta.json")
  if (!existsSync(metaPath)) throw new Error(`会话不存在: ${id}`)
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as SessionMeta
  const handle: SessionHandle = { dir, scratchDir: join(dir, "scratch"), meta }
  const messages: Message[] = []
  let summary: { text: string; untilIndex: number } | null = null
  const historyPath = join(dir, "history.jsonl")
  if (existsSync(historyPath)) {
    for (const line of readFileSync(historyPath, "utf8").split("\n")) {
      if (!line.trim()) continue
      const evt = JSON.parse(line)
      if (evt.type === "message") messages.push(evt.data as Message)
      else if (evt.type === "summary") summary = { text: evt.data.text, untilIndex: evt.data.until_seq }
      else if (evt.type === "undo") messages.length = Math.min(messages.length, evt.data.until_index)
    }
  }
  return { handle, messages, summary }
}

export function appendSummary(handle: SessionHandle, text: string, untilSeq: number): void {
  appendFileSync(
    join(handle.dir, "history.jsonl"),
    JSON.stringify({ seq: nextSeq(handle.dir), type: "summary", data: { text, until_seq: untilSeq } }) + "\n",
    "utf8",
  )
}

/** /undo 撤销事件（M5）：append-only 落盘，resume 重放时截断视图。untilIndex = 保留的消息数。 */
export function appendUndo(handle: SessionHandle, untilIndex: number): void {
  appendFileSync(
    join(handle.dir, "history.jsonl"),
    JSON.stringify({ seq: nextSeq(handle.dir), type: "undo", data: { until_index: untilIndex } }) + "\n",
    "utf8",
  )
}

export function listSessions(): { handle: SessionHandle; mtime: number }[] {
  const root = sessionsRoot()
  if (!existsSync(root)) return []
  const out: { handle: SessionHandle; mtime: number }[] = []
  for (const name of readdirSync(root)) {
    const metaPath = join(root, name, "meta.json")
    if (!existsSync(metaPath)) continue
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as SessionMeta
      const mtime = statSync(join(root, name, "history.jsonl")).mtimeMs
      out.push({ handle: { dir: join(root, name), scratchDir: join(root, name, "scratch"), meta }, mtime })
    } catch {
      // 损坏条目跳过
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}
