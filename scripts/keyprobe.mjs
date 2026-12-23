// 按键探针：raw stdin 十六进制回显 + ink 解析结果。用来确认终端对修饰键组合
// （Ctrl+Enter / Shift+Enter / Alt+Enter 等）实际发送的字节——绑定新键位前先探明，不猜。
import readline from "node:readline"

process.stdin.setRawMode(true)
readline.emitKeypressEvents(process.stdin)
console.log("依次按：Ctrl+Enter / Shift+Enter / Alt+Enter / Ctrl+J / Enter，Ctrl+C 退出")
console.log("（每键两行：raw 字节十六进制 + ink 解析）\n")
process.stdin.on("data", (buf) => {
  const hex = [...buf].map((b) => b.toString(16).padStart(2, "0")).join(" ")
  console.log(`raw  : ${hex}   ${JSON.stringify(buf.toString("utf8"))}`)
  if (buf.toString("latin1").includes("\x03")) {
    console.log("\nbye")
    process.exit(0)
  }
})
process.stdin.on("keypress", (_s, k) => {
  console.log(`parsed: name=${k.name} ctrl=${k.ctrl} meta=${k.meta} shift=${k.shift}`)
})
