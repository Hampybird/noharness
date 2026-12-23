// 输入框多行编辑的纯光标算术：text 允许含 \n（换行进 buffer），cursor 是字符串索引
// （代码单元）。无 React 依赖——useInput 键盘分支与 smoke 用例共用，保证语义一致。
// 语义约定：caret 夹在 \n 与下一字符之间 = 下一行的行首（与主流编辑器一致）。

/** cursor 所在行号/列号（列按代码单元计，与 cursor 同基） */
export function cursorLineCol(text: string, cursor: number): { line: number; col: number } {
  const before = text.slice(0, cursor)
  const line = before.split("\n").length - 1
  return { line, col: cursor - (before.lastIndexOf("\n") + 1) }
}

/** 当前行起点；单行文本即文首 */
export function lineStartOf(text: string, cursor: number): number {
  return text.slice(0, cursor).lastIndexOf("\n") + 1
}

/** 当前行终点（下一个 \n 前）；末行到文末 */
export function lineEndOf(text: string, cursor: number): number {
  const nl = text.indexOf("\n", cursor)
  return nl === -1 ? text.length : nl
}

/** ↑↓ 跨行移动：保列，目标行更短则 clamp 到其行尾；已在首/末行则原地不动（可预期性优先） */
export function moveVertically(text: string, cursor: number, dir: -1 | 1): number {
  const { line, col } = cursorLineCol(text, cursor)
  const lines = text.split("\n")
  const target = line + dir
  if (target < 0 || target >= lines.length) return cursor
  let acc = 0
  for (let i = 0; i < target; i++) acc += lines[i]!.length + 1
  return acc + Math.min(col, lines[target]!.length)
}
