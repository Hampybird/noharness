// 剪贴板写入（跨平台 bootstrap，2026-12-18）：
//   win32 —— powershell -EncodedCommand 调 Set-Clipboard。
//     为什么不用 clip.exe：管道输入按控制台代码页（中文 Windows = GBK）解释，UTF-8 中文乱码，
//     FF FE BOM 的 Unicode 路径实测（2026-12-17）不生效。EncodedCommand 是 Base64(UTF-16LE)
//     整体传令，零代码页损耗、零 shell 转义地狱，是向 PS 传任意文本的标准正道。
//     代价：PS 冷启动 ~200-500ms——右键复制是低频手势，可接受。
//   darwin —— pbcopy（系统自带，UTF-8 原生字节管道）。
//   linux —— wl-copy（Wayland）→ xclip -selection clipboard（X11）退链。
//     wl-copy 读完 stdin 会 fork 后台持有选区（Wayland 语义：内容须有进程持有直到被接管），
//     主进程正常退出 close 0——不必等 fork 副本。3s 超时兜底防异常挂死（低频手势不追求快）。
import { spawn } from "node:child_process"

function copyViaPipe(cmd: string, args: string[], text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"] })
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      reject(new Error(`${cmd} 3s 未退出`))
    }, 3000)
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`${cmd} 退出码 ${code}`))
    })
    child.on("error", (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.stdin.write(text, "utf8")
    child.stdin.end()
  })
}

export function copyToClipboard(text: string): Promise<void> {
  if (process.platform === "win32") {
    return new Promise((resolve, reject) => {
      // PowerShell 单引号字符串内部 ' 需双写转义
      const escaped = text.replace(/'/g, "''")
      const cmd = `Set-Clipboard -Value '${escaped}'`
      const b64 = Buffer.from(cmd, "utf16le").toString("base64")
      const child = spawn("powershell", ["-NoProfile", "-EncodedCommand", b64], {
        stdio: "ignore",
        windowsHide: true,
      })
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`Set-Clipboard 退出码 ${code}`))))
      child.on("error", (err) => reject(err))
    })
  }
  if (process.platform === "darwin") return copyViaPipe("pbcopy", [], text)
  if (process.platform === "linux") {
    return copyViaPipe("wl-copy", [], text).catch(() =>
      copyViaPipe("xclip", ["-selection", "clipboard"], text),
    )
  }
  return Promise.reject(new Error("剪贴板：平台未实现（win32/darwin/linux 之外）"))
}
