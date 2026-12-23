// 终端控制序列解析（纯函数，可测）：SGR 鼠标事件（1000/1006 模式）与 DSR 光标位置应答。
// 形态锚定在 chunk 开头（^）而非全文匹配：滚轮/释放/按下事件可能连续合并进同一 chunk，只取首段；
// 也避免把"用户按键 + 应答"合并 chunk 中应答之后的残字误吞（残字留给 ink 常规路径处理）。
// SGR 编码：\x1b[<button;col;row(M=按下|m=释放)，button 0=左键 1=中键 2=右键 64/65=滚轮上下，≥32 含移动位。

/** SGR 鼠标事件全形态（按下/释放/滚轮/移动）。App 用它做拦截消费——任何鼠标事件都不能漏进
 *  useInput 当文本（ink parse-keypress 不认识这些序列，会把剥掉 \x1b 的残字塞进输入框）。 */
export function parseMouseEvent(chunk: string): { button: number; col: number; row: number; press: boolean } | null {
  const m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(chunk)
  if (!m) return null
  return { button: Number(m[1]), col: Number(m[2]), row: Number(m[3]), press: m[4] === "M" }
}

/** SGR 鼠标左键按下（唯一的点击触发源）：滚轮(64/65)/中键/右键/释放一律 null。 */
export function parseMousePress(chunk: string): { col: number; row: number } | null {
  const ev = parseMouseEvent(chunk)
  return ev && ev.press && ev.button === 0 ? { col: ev.col, row: ev.row } : null
}

/** DSR 光标位置应答（\x1b[6n 的回复）：\x1b[<row>;<col>R，1 基屏幕坐标。帧底锚定的数据源。 */
export function parseCursorReport(chunk: string): { row: number; col: number } | null {
  const m = /^\x1b\[(\d+);(\d+)R/.exec(chunk)
  if (!m) return null
  return { row: Number(m[1]), col: Number(m[2]) }
}
