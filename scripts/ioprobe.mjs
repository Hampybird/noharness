// IO 探针：开 1002h（按钮运动跟踪，noharness 同款）+ 1006h（SGR）+ 2004h（bracketed paste），
// raw 回显字节。动 move/paste 语义前先探明，不猜。
// 目的：①拖拽时 move 事件的真实形态（button 编码 / 粘包 / 频率）
//      ②WT 对图片剪贴板按 Ctrl+V 到底发什么（空 paste 假定实证）
// 用法：node scripts/ioprobe.mjs → ①按住左键拖动几秒 → ②截图(Win+Shift+S 或企微/飞书)后按 Ctrl+V 两次 → ③q 退出
process.stdin.setRawMode(true)
process.stdin.setEncoding("latin1")
process.stdout.write("\x1b[?1002h\x1b[?1006h\x1b[?2004h")
console.log("IO 探针运行中：")
console.log("  ① 按住左键拖动几秒（模拟拖滚动条）")
console.log("  ② 截图（Win+Shift+S / 企微 / 飞书）后按 Ctrl+V，再按一次 Ctrl+V")
console.log("  ③ 按 q 退出\n")

const decode = (s) => {
  const parts = []
  for (const m of s.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)) {
    const n = Number(m[1])
    const kind = n & 64 ? `滚轮${n & 1 ? "↓" : "↑"}` : n & 32 ? "移动" : ["左", "中", "右"][n & 3]
    parts.push(`${kind}${m[4] === "M" ? "按下" : "释放"}@${m[2]},${m[3]}(b=${n})`)
  }
  if (s.includes("\x1b[200~")) parts.push("[paste开始]")
  if (s.includes("\x1b[201~")) parts.push("[paste结束]")
  return parts.join(" | ")
}

let lines = 0
process.stdin.on("data", (buf) => {
  const s = buf.toString("latin1")
  const hex = [...buf].map((b) => b.toString(16).padStart(2, "0")).join(" ")
  const show = hex.length > 200 ? hex.slice(0, 200) + ` …(+${hex.length - 200} hex)` : hex
  console.log(`raw: ${show}`)
  const d = decode(s)
  if (d) console.log(`  ⇢ ${d}`)
  if (lines++ > 200) process.stdout.write("…输出过多，已够诊断\r\n")
  if (s.includes("q")) {
    process.stdout.write("\x1b[?2004l\x1b[?1002l\x1b[?1006l") // 还终端，别把捕获泄露给 shell
    process.stdin.setRawMode(false)
    process.exit(0)
  }
})
