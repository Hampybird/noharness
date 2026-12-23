import { spawn } from "node:child_process"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

// 剪贴板图片读取（Windows）：powershell -NoProfile -STA -EncodedCommand 调
// [System.Windows.Forms.Clipboard]::GetImage() → Save PNG。有图 exit 0（文件已落盘），无图 exit 1。
// 脚本本体是常量（输出路径经 env 传入，零转义面）；EncodedCommand = Base64(UTF-16LE)，
// 与 clipboard.ts 的 Set-Clipboard 同通道正道——clip.exe 管道代码页的坑不在此复现。
// 非 Windows 恒 false——图片通道各终端行为未实测（WT 空 paste 信号不可移植），按 PORTING.md §6.2 由实例适配。
// 触发信号（App raw 层）：空 bracketed paste——Windows Terminal 对"剪贴板是图片"的
// 粘贴行为（Windows Terminal 实测）。

const PS_SCRIPT = [
  "Add-Type -AssemblyName System.Windows.Forms",
  "Add-Type -AssemblyName System.Drawing",
  "$img = [System.Windows.Forms.Clipboard]::GetImage()",
  "if ($img -eq $null) { exit 1 }",
  "$img.Save($env:NOH_CLIP_IMG, [System.Drawing.Imaging.ImageFormat]::Png)",
  "exit 0",
].join("\n")

const PS_B64 = Buffer.from(PS_SCRIPT, "utf16le").toString("base64")

/** 检测剪贴板图片并落盘 PNG（同步建父目录）。true=有图已落盘，false=无图/失败。 */
export function saveClipboardImage(outPath: string): Promise<boolean> {
  if (process.platform !== "win32") return Promise.resolve(false)
  mkdirSync(dirname(outPath), { recursive: true })
  return new Promise((resolve) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-STA", "-EncodedCommand", PS_B64],
      { env: { ...process.env, NOH_CLIP_IMG: outPath }, windowsHide: true },
    )
    child.on("close", (code) => resolve(code === 0))
    child.on("error", () => resolve(false))
  })
}
