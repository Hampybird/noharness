// 鼠标探针：开 SGR 鼠标捕获（1000h+1006h），raw 回显鼠标字节——确认 WT 在捕获模式下
// 右键是否上报、SGR 形态（button 编码）、滚轮与 Shift+左键的实际字节。动鼠标语义前先探明，不猜。
// 用法：node scripts/mouseprobe.mjs，然后依次操作：左键点两下 → 右键点两下 → 滚轮 → Shift+左键拖 → Ctrl+C 退出
import readline from "node:readline"

process.stdin.setRawMode(true)
process.stdout.write("\x1b[?1000h\x1b[?1006h") // normal tracking + SGR 编码，与 noharness 现状同款
console.log("依次操作（每步两行：raw 字节 + 解读）：")
console.log("  ① 左键点两下  ② 右键点两下  ③ 滚轮上下  ④ Shift+左键拖一下  → Ctrl+C 退出\n")

const decode = (s) => {
  // SGR: ESC [ < b ; col ; row (M=按下, m=释放)
  const m = [...s.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)]
  return m
    .map(([, b, c, r, t]) => {
      const n = +b
      const kind =
        n & 64 ? `滚轮${n & 1 ? "↓" : "↑"}` : n & 32 ? "移动" : ["左", "中", "右"][n & 3]
      return `${kind} ${t === "M" ? "按下" : "释放"} @${c},${r}${n & 4 ? " shift" : ""}${n & 8 ? " meta" : ""}${n & 16 ? " ctrl" : ""}`
    })
    .join(" | ")
}

process.stdin.on("data", (buf) => {
  const s = buf.toString("latin1")
  console.log(`raw  : ${[...buf].map((b) => b.toString(16).padStart(2, "0")).join(" ")}`)
  const d = decode(s)
  if (d) console.log(`parsed: ${d}\n`)
  if (s.includes("\x03")) {
    process.stdout.write("\x1b[?1000l\x1b[?1006l") // 还终端，别把捕获泄露给 shell
    console.log("\nbye（已关闭鼠标捕获）")
    process.exit(0)
  }
})
