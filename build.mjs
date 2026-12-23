import { build, context } from "esbuild"
import { execSync } from "node:child_process"

// ink 的 devtools 通道（仅 DEV=true 时经 try/catch 动态 import）在 bundled 运行时必须整体不存在：
// react-devtools-core 是浏览器端包（顶层用 self），external 会让 esbuild 把它保留为顶层静态 import，
// 提升到任何 try/catch 之外 → npm start 直接 ERR_MODULE_NOT_FOUND / self 未定义。
// 用 stub 替身保持 bundle 自包含（ink 对它只调用一次 connectToDevTools()，no-op 即完整语义）。
const devtoolsStub = {
  name: "react-devtools-core-stub",
  setup(b) {
    b.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: "react-devtools-core", namespace: "stub" }))
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents: `export default { connectToDevTools() {} }`,
      loader: "js",
    }))
  },
}

// 构建戳：git 短 SHA + 本地时间。banner 展示——自迭代重启进程后一眼确认"跑的是哪一版"。
const now = new Date()
const pad = (n) => String(n).padStart(2, "0")
const stampBase = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
let stamp = stampBase
try {
  const sha = execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim()
  stamp = `${sha} ${stamp}`
} catch {
  // 非 git 环境（打包分发）退化为纯时间戳
}

const opts = {
  entryPoints: ["src/cli.ts"],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outfile: "dist/cli.js",
  // shebang 必须首行；第二行注入 CJS require 兼容层——bundle 内的 CJS 依赖（ink 的 signal-exit 等）
  // 内部有 lazy require("assert")，esbuild 对 __commonJS 包装内的 require 生成运行时垫片，
  // 垫片优先消费全局 require 标识符，注入后即原生解析（否则 ESM 下炸 "Dynamic require of assert"）。
  banner: {
    js: `#!/usr/bin/env node
import { createRequire } from "node:module"; const require = createRequire(import.meta.url);`,
  },
  minify: false,
  sourcemap: false,
  jsx: "automatic",
  // ink 的可选 devtools 通道由上面的 stub 插件处理
  plugins: [devtoolsStub],
  // NODE_ENV=production 静态折叠：react-reconciler/scheduler 的 dev build 会在每次 commit
  // 调 performance.measure("​"+name, fiber) —— measure 连同整棵 fiber 子树被
  // performance buffer（GC root）持住，永不清空 → 高频渲染下每帧泄漏 ~0.8MB，
  // 长会话直接 OOM（2026-12-17 9.6h 会话 4GB 堆爆炸实证）。prod build 无 profiling。
  define: { "process.env.NODE_ENV": '"production"', __BUILD_STAMP__: JSON.stringify(stamp) },
}

// --watch：esbuild 常驻增量构建。自迭代工作流 = 终端 A 挂 `npm run watch`，改代码即得新 dist；
// 终端 B 的运行中进程不动，Esc×2 退出后 `noharness --resume latest` 换新进程继续。
if (process.argv.includes("--watch")) {
  const ctx = await context(opts)
  await ctx.watch()
  console.log(`[build] watch 常驻：src 变更 → dist/cli.js 自动重构建（stamp: ${stamp}）`)
} else {
  await build(opts)
  console.log(`[build] dist/cli.js ✓（stamp: ${stamp}）`)
}
