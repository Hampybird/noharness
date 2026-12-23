// 界面语言机制（2026-12-22 /lang 斜杠命令配套）：
// 展示文案 zh/en 双语；语言态 = 模块级单值 + listener（App 层订阅触发整树重渲染）。
// 边界裁定：
// - 进上下文的协议文本（[用户中断了当前操作]、[被用户中断]）不双语化——那是给模型看的，
//   语言偏好是展示层概念，模型侧协议保持稳定。
// - 历史已固化消息不追改：文案在产生时刻取当前语言快照，/lang 切换只影响之后的输出。
// - SLASH_COMMANDS 的 desc 在启动时取语言快照（切换后补全描述滞后到下次启动——低频低可见度）。
// 丐版转正条件：需要复数/日期/时区 locale 时换成熟 i18n 库，本文件退役（specs 惯例：转正优先走共享资源申请，自建是兜底）。
export type Lang = "zh" | "en"

let current: Lang = "zh"
const listeners = new Set<(l: Lang) => void>()

export function getLang(): Lang {
  return current
}

export function setLang(l: Lang): void {
  if (l === current) return
  current = l
  listeners.forEach((f) => f(l))
}

export function onLangChange(f: (l: Lang) => void): () => void {
  listeners.add(f)
  return () => {
    listeners.delete(f)
  }
}

/** /lang 参数归一：en/english/英文 → en；zh/cn/chinese/中文 → zh；其余 null */
export function normalizeLang(raw: string): Lang | null {
  const v = raw.trim().toLowerCase()
  if (["en", "english", "英文"].includes(v)) return "en"
  if (["zh", "cn", "chinese", "中文"].includes(v)) return "zh"
  return null
}

// ---- 文案（具名函数：产生时刻取当前语言快照；zh 主场，en 开源并列；英文不逐句直译，保语气） ----

export function interruptedNotice(): string {
  return current === "en"
    ? "✗ Interrupted the current reply (background tasks unaffected)"
    : "✗ 已中断当前回复（后台任务不受影响）"
}

export function queuedNotice(): string {
  return current === "en"
    ? "Input queued: handled after the current reply finishes"
    : "输入已排队：当前回复结束后处理"
}

export function harvestQueued(source: string): string {
  return current === "en"
    ? `${source} signal queued: injected after the current reply finishes`
    : `${source} 信号排队：当前回复结束后注入`
}

export function harvestInjected(source: string): string {
  return current === "en" ? `✉ ${source} → injected into context` : `✉ ${source} → 已注入上下文`
}

export function noSessionsYet(): string {
  return current === "en" ? "No sessions yet" : "尚无历史会话"
}

export function resumedNotice(id: string, count: number): string {
  return current === "en"
    ? `── Session resumed ${id} (${count} messages)`
    : `── 恢复会话 ${id}（${count} 条消息）`
}

export function resumeTitle(scope: "all" | "workspace", mineCount: number): string {
  if (scope === "all") return current === "en" ? "Resume session (all workspaces)" : "恢复会话（全部工作区）"
  if (mineCount > 0)
    return current === "en"
      ? `Resume session (${mineCount} in current workspace)`
      : `恢复会话（当前工作区 ${mineCount} 个）`
  return current === "en"
    ? "Resume session (none in current workspace, showing all)"
    : "恢复会话（当前工作区无历史，显示全部）"
}

export function otherWorkspacesLabel(): string {
  return current === "en" ? "·· Sessions in other workspaces ··" : "·· 其他工作区的会话 ··"
}

export function otherWorkspacesHint(n: number): string {
  return current === "en" ? `See all (${n} more)` : `查看全部（另有 ${n} 个）`
}

export function unknownCommand(cmd: string, available: string): string {
  return current === "en"
    ? `Unknown command: /${cmd} (available: ${available})`
    : `未知命令: /${cmd}（可用：${available}）`
}

export function newSessionNotice(id: string): string {
  return current === "en" ? `── New session ${id}` : `── 新会话 ${id}`
}

export function modelSwitched(ref: string, remembered = true): string {
  if (current === "en") return remembered ? `Model switched → ${ref} (remembered for next startup)` : `Model switched → ${ref}`
  return remembered ? `模型已切换 → ${ref}（已记住，下次启动沿用）` : `模型已切换 → ${ref}`
}

export function modelsEmpty(): string {
  return current === "en"
    ? "No model metadata registered in config (models array) — nothing to list"
    : "config 未登记任何模型元数据（models 数组），无法列出选择"
}

export function undoBusy(): string {
  return current === "en" ? "A task is still running — try again later" : "当前有任务运行中，稍后再试"
}

export function undoNothing(): string {
  return current === "en" ? "No user message to revert" : "没有可撤销的用户消息"
}

export function undoResult(removed: number): string {
  return current === "en"
    ? `↩ Reverted ${removed} messages (conversation rollback; audit file side effects with git)`
    : `↩ 已撤销 ${removed} 条消息（对话回滚；文件副作用请用 git 自查）`
}

const SLASH_DESC: Record<string, { zh: string; en: string }> = {
  model: { zh: "切换模型", en: "switch model" },
  resume: { zh: "恢复历史会话", en: "resume a past session" },
  new: { zh: "开新会话（清屏）", en: "start a new session (clears the view)" },
  undo: { zh: "回滚上一轮", en: "revert the last turn" },
  lang: { zh: "切换界面语言（zh/en）", en: "switch UI language (zh/en)" },
}

/** SLASH_COMMANDS 的 desc：启动时取当前语言快照（切换后滞后到下次启动） */
export function slashDesc(cmd: string): string {
  const d = SLASH_DESC[cmd.slice(1)]
  return d ? d[current] : ""
}

export function langUsage(): string {
  return current === "en" ? "Usage: /lang zh|en" : "用法：/lang zh|en"
}

export function langSwitched(l: Lang): string {
  const label = l === "zh" ? "中文" : "English"
  return current === "en" ? `UI language → ${label}` : `界面语言 → ${label}`
}

export function attachmentLabel(): string {
  return current === "en" ? "Attachments: " : "附件： "
}

export function modelPickerTitle(): string {
  return current === "en" ? "Switch model (takes effect next turn)" : "切换模型（下一 turn 生效）"
}

export function runningQueuedHint(): string {
  return current === "en" ? "(running — input is queued)" : "（运行中，输入自动排队）"
}

export function bannerTagline(): string {
  return current === "en"
    ? "── Skip the harness. Think you're smarter than AI?"
    : "── 别 harness 了，你还能有AI聪明？"
}

export function inputHintLine(): string {
  return current === "en"
    ? "Type a message · / + Tab completes commands (/lang switches UI language) · Ctrl+Enter newline · wheel/PgUp history · click ▸/✻ to expand"
    : "输入消息 · / + Tab 补全命令（/lang 切换中英界面） · Ctrl+Enter 换行 · 滚轮/PgUp 滚历史 · 点击 ▸/✻ 展开"
}

export function mouseTailLabel(select: boolean): string {
  return current === "en"
    ? select
      ? " · left=drag-copy"
      : " · left=click-expand"
    : select
      ? " · 左键=拖选复制"
      : " · 左键=点击展开"
}

export function agentTailLabel(n: number): string {
  return current === "en" ? ` · agents ${n}` : ` · 后台 ${n}`
}

export function agentMoreLabel(n: number): string {
  return current === "en" ? `… ${n} more background tasks` : `… 还有 ${n} 个后台任务`
}

export function agentQueuedLabel(): string {
  return current === "en" ? "queued" : "排队"
}

export function agentActionsLabel(n: number): string {
  return current === "en" ? `${n} actions` : `${n} 动作`
}

export function askHintFree(): string {
  return current === "en"
    ? "Type your answer · ←/→ cursor · Enter to confirm · Esc cancels all"
    : "输入回答 · ←/→ 光标 · Enter 确认 · Esc 全部取消"
}

export function askHintMulti(): string {
  return current === "en"
    ? "↑/↓ move · Tab to check (works while typing) · Space checks when input is empty · typing = extra note · Enter to submit · Esc cancels"
    : "↑/↓ 移动 · Tab 勾选（打字中也可用）· 空输入时 Space 也可勾选 · 打字=附言 · Enter 提交 · Esc 取消"
}

export function askHintSingle(): string {
  return current === "en"
    ? "↑/↓ options · type = custom answer · ←/→ cursor · Enter to confirm · Esc cancels all"
    : "↑/↓ 选项 · 直接输入=自定义 · ←/→ 光标 · Enter 确认 · Esc 全部取消"
}

export function outputTruncatedLine(n: number): string {
  return current === "en" ? `… ${n} more lines` : `… ${n} 行略`
}

export function mouseNoSelection(): string {
  return current === "en"
    ? "🖱 No selection: drag with left, copy with right"
    : "🖱 无选区：左键拖选后右键复制"
}

export function mouseSelectModeOn(): string {
  return current === "en"
    ? "🖱 Selection mode: left-drag (release to copy) · double-click word / triple-click line · right-click to copy or exit · Esc exits"
    : "🖱 进入选取模式：左键拖选（释放即复制）· 双击词 / 三击行 · 右键复制或退出 · Esc 退出"
}

export function mouseSelectModeOff(): string {
  return current === "en"
    ? "🖱 Selection mode off: left restores click-expand/collapse · right-click re-enters"
    : "🖱 已退出选取模式：左键恢复点击展开/收起 · 右键可再进入"
}

export function clipboardImageMiss(): string {
  return current === "en"
    ? "🖱 No image detected on clipboard (after screenshotting, make sure it's copied — some apps send to chat instead of the clipboard)"
    : "🖱 未检测到剪贴板图片（截图完成后需确认已复制——企微/飞书默认发送到聊天的话不会进剪贴板）"
}

export function imagePlaceholder(n: number): string {
  return current === "en" ? `[image ×${n}]` : `[图片 ×${n}]`
}

export function toolsOverflowLabel(n: number): string {
  return current === "en" ? `… ${n} more tools running` : `… 还有 ${n} 个工具执行中`
}

export function gitDirtyLabel(branch: string, n: number): string {
  return current === "en" ? `${branch} · ${n} uncommitted files` : `${branch} 有 ${n} 个文件未提交`
}

export function gitCleanLabel(branch: string): string {
  return current === "en" ? `${branch} worktree clean` : `${branch} 工作区干净`
}

export function agentAskLabel(qn: number): string {
  return current === "en"
    ? qn > 0
      ? `asking user · ${qn} question(s)`
      : "asking user"
    : qn > 0
      ? `询问用户 · ${qn} 个问题`
      : "询问用户"
}

export function optionsOverflowLabel(n: number): string {
  return current === "en" ? `… ${n} options in total` : `… 共 ${n} 个选项`
}

export function customInputPrefix(): string {
  return current === "en" ? "custom: " : "自定义: "
}

export function pickerPageLabel(a: number, b: number, total: number): string {
  return current === "en"
    ? `↑↓ scroll · items ${a}–${b} of ${total}`
    : `↑↓ 滚动，第 ${a}–${b} 项 / 共 ${total} 项`
}

export function pickerHintLine(): string {
  return current === "en" ? "↑↓ to move · Enter to confirm · Esc to cancel" : "↑↓ 选择，Enter 确认，Esc 取消"
}

export function slashCompleteHintLine(): string {
  return current === "en"
    ? "  Tab completes (single candidate completes and adds a space)"
    : "  Tab 补全（唯一候选直接补全并加空格）"
}

export function linesTruncatedLabel(n: number): string {
  return current === "en" ? `  … +${n} lines` : `  … +${n} 行`
}

export function resumeArgError(): string {
  return current === "en"
    ? "--resume needs an explicit session id or --resume latest (interactive picker needs a TTY)"
    : "--resume 需要显式会话 id 或 --resume latest（交互式选会话需 TTY）"
}

export function historyFlushError(errText: string, n: number): string {
  return current === "en"
    ? `[history write failed] ${errText} (${n} messages of this turn not written to history.jsonl)`
    : `[落盘失败] ${errText}（本 turn ${n} 条消息未写入 history.jsonl）`
}

export function exitHint(id: string): string {
  return current === "en"
    ? `\nTo resume: noharness --resume latest (this session ${id})\n`
    : `\n下次恢复：noharness --resume latest（本会话 ${id}）\n`
}

export function tipPrefix(): string {
  return current === "en" ? "Tip: " : "实用提示："
}

// ---- 启动面补充（2026-12-22 收口第二轮：initialFlow 提示块 + 非 TTY stderr——首轮漏网，用户截图圈出） ----

/** initialFlow 系统提示块（纯展示，不进模型上下文）。commandList 由调用方从 SLASH_COMMANDS 动态拼——加命令不再漏清单 */
export function initialSystemBlock(sessionId: string, commandList: string): string[] {
  return current === "en"
    ? [
        `Session ${sessionId}`,
        `Esc/Ctrl+C interrupts the current reply · press twice within 1s to quit`,
        `Wheel/PgUp scrolls history`,
        `Click ▸/✻ to expand/collapse details`,
        `Right-click: toggle left-click mode`,
        `Slash commands: ${commandList}`,
      ]
    : [
        `会话 ${sessionId}`,
        `Esc/Ctrl+C 中断当前回复，1s内连按2次退出`,
        `滚轮/PgUp 滚历史`,
        `点击 ▸/✻ 展开收起详情`,
        `右键：切换左键模式`,
        `斜杠命令：${commandList}`,
      ]
}

export function noResumeLatest(): string {
  return current === "en"
    ? "No resumable sessions (no history.jsonl under the sessions root)"
    : "没有可恢复的会话（sessions 根目录下无 history.jsonl）"
}

export function headlessNeedsP(): string {
  return current === "en"
    ? '--headless needs -p "task description"'
    : '--headless 需要 -p "任务描述"'
}

export function ttyRequiredHint(): string {
  return current === "en"
    ? "Interactive TUI needs a TTY terminal: stdin is not a terminal (raw mode unavailable under pipe/script invocation).\n" +
        'Verify changes in headless mode: npm start -- --headless -p "task" (or npm run typecheck && npm run smoke && npm run build)'
    : "交互 TUI 需要 TTY 终端：当前 stdin 不是终端（管道/脚本调用下 raw mode 不可用）。\n" +
        '验证改动请用无头模式：npm start -- --headless -p "任务描述"（或 npm run typecheck && npm run smoke && npm run build）'
}
