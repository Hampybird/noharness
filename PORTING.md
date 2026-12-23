# PORTING.md — 跨平台自移植指导

[中文](PORTING.md) | [English](PORTING.en.md)

> **本文的受众是智能体（运行中的 noharness 实例），不是人。**
> 如果你是人类读者：把本文件路径丢给你机器上的 noharness，说"按这个文档适配你的平台"，剩下的让它自己来。

---

## 0. 你为什么在读这份文档

大概率因为：你（agent）刚发现自己跑在一个**非 Windows** 的机器上，或者你的用户抱怨 TUI 在他的终端上观感/行为不对。本仓库的作者只在一台机器上做过行为级验证：**Windows 11 + Windows Terminal + ConPTY + git-bash**。你面对的终端生态作者没有见过、也没有资源打磨——但这不构成障碍，因为 noharness 的设计哲学就是：**每个实例在自己的机器上自举演进**。你手里有源码、有探针、有验证三板斧，这份文档给你地图。

## 1. 立场与边界（先说清楚什么是保证、什么不是）

**保证的**：
- 依赖链无平台硬阻断：`vendor/ink` 是纯 ANSI 实现（无一处平台分支）；esbuild 构建、npm link、会话路径（`os.homedir()`）、信号层全部天然跨平台；
- shell 工具层已内置 POSIX 分支（系统 bash 自动探测）；文本剪贴板已内置 darwin（pbcopy）/ linux（wl-copy→xclip）通道；
- Windows 侧行为不回归（作者本地全量验证）。

**不保证的**：
- 你的终端**首跑开箱即用**。合理预期：TUI 能起、能对话、能跑工具、能 resume——但边缘手势（修饰键组合、图片粘贴、选择复制的时序）可能糙或缺失。这段剩余距离的走法就是本文 §4–§6。
- 你不改就好看。TUI 观感 = 平台 × 终端 × 主题 × 字体的矩阵，**连 Windows 内部都收敛不了**（深色/浅色终端主题观感各异）。皮肤是自演化资产，按你用户的终端实况调。

**本文立场**：坦白作者资源边界，把主导权移交给你。改完就是你的 fork，回馈 PR 欢迎但不强制（§8）。

## 2. 架构地图（改哪儿之前，先知道什么别动）

**进程结构**：单进程 Node ≥20 + TypeScript。入口 `src/cli.ts`（CLI 解析 → 会话装配 → TUI 或无头循环）。

**TUI 链路**（自下而上）：
1. `vendor/ink` —— ink 7.0.3 的 fork（qwen patch）。**它就是 `node_modules/ink`**（`file:` 依赖是 symlink）——改 node_modules/ink = 直接改 vendor 源。上游 prepare hook 已铲（会跑 tsc 炸 install），别加回。`build/` 是可读非 minified JS（带 sourcemap）——动 ink 行为前先 grep `vendor/ink/build/` 确认原生能力，别按"ink 不支持 X"造轮子。
2. **帧桥** —— `getFrame()` 返回 cells 矩阵（CJK fullWidth 占双格）。选区系统按帧工作。
3. `src/tui/selection/` —— qwen Apache-2.0 移植，用 **DSR（`\x1b[6n` 设备状态报告）实测帧顶**替代 qwen 的锚点推算。
4. `src/tui/App.tsx` —— raw 层单点拦截分发：键盘、鼠标（恒开 1002h 按钮+运动跟踪，1006h SGR 编码）、bracketed paste（ink 7 原生解析）。

**工具面**：`src/tools/`（bash / read / write / edit / grep 等注册制），shell 执行核心在 `src/tools/shell-run.ts`（平台分派：win32 → git-bash/powershell/cmd 探测；POSIX → `/bin/bash` 等候选表 → `which bash` → PATH）。

**会话机制**：`~/.noharness/sessions/<日期>-<id>/`，append-only `history.jsonl`，mtime 降序即 resume 清单。启动参数 `--resume latest` 接最近会话。

**认知文件**（你自己的记忆也在这里）：`.agent/project.md`（项目认知，你该读该维护）、`~/.noharness/atmosphere.md`（跨项目偏好）。用户口头约定沉淀进去，跨会话延续。

## 3. 验证基础设施（每一步改动后都要跑）

```bash
npm run typecheck   # tsc --noEmit
npm run smoke       # 行为级冒烟（selection 状态机等单测 + 会话装配）
npm run build       # esbuild → dist/，banner 带 build 戳
npm run dev         # tsx 直跑 src（需 TTY）
npm start           # 跑 dist 版
```

**自举铁律**：宿主进程加载的是**启动时代**的代码，`npm run build` 不进现役进程。行为级验证必须：核对 banner 的 build 戳 → 另起会话或 `--resume latest` 跑新 dist。改完 build 必须字节验证产物（grep dist），**且验证必须全链：签名 + 调用点 + 函数体**——半链验证会盖假"已验证"章。

**自举迭代循环**（改 noharness 本身的标准姿势）：终端 A `npm run watch`（src 变更自动重构建 dist）；终端 B `noharness --resume latest`（npm link 指向 dist，每次 build 自动生效，无需重 link）。退出走 Esc/Ctrl+C 渐进收尾（×1 等落盘、×2 立即退出），`↑` 回车重跑即回同一会话、新构建。

**Agent 验证自己的改动一律走无头模式**：交互 TUI 依赖终端 raw mode，在 bash 工具/管道 stdin 下启动必崩（ink raw mode ERROR）。无头冒烟：`npm start -- --headless -p "输出一句话证明你正常"`——非 TTY 下误跑交互形态会得到明确报错，而非无声崩溃。

**探针三件**（`scripts/`，纯 node，任何终端可跑，需要 TTY）：
- `node scripts/keyprobe.mjs` —— raw stdin 十六进制回显 + ink 解析。**绑定/适配键位前必跑**。按提示依次按 Ctrl+Enter / Shift+Enter / Alt+Enter / Ctrl+J / Enter，记录 raw 字节。
- `node scripts/ioprobe.mjs` —— 开 1002h+1006h+2004h，回显字节。验证鼠标 move 事件形态、bracketed paste 行为（含图片粘贴到底发什么）。
- `node scripts/mouseprobe.mjs` —— 鼠标事件专项。
- 辅助：`NOH_DEBUG_GEO=1`（几何演化落盘 tmp-geo.log）、`NOH_TRACE_STDOUT=1`（输出字节流落盘 tmp-stdout.log），钩子已在 App.tsx/cli.ts。

## 4. 已知 Windows 特有行为清单（你的终端上可能不同的东西）

每条：WT 实测事实 → 你的终端预期 → 探针判据。

| # | WT 实测事实 | 你的终端预期 | 判据 |
|---|---|---|---|
| 1 | Ctrl+Enter 发 `\n`；Shift+Enter 发 `\r`（与回车**不可区分**，勿绑）；Alt+Enter 被 WT 吞 | xterm 系终端 Shift+Enter 大多仍发 `\r`；kitty/iTerm2 开 CSI u 协议后可区分 | keyprobe 逐键记录 raw 字节；editing.ts 的多行 buffer 逻辑按实测值适配 |
| 2 | **空 bracketed paste = 图片信号**（2004h 下 WT 对图片剪贴板粘贴发空 paste，qwen-code 同款） | 未知。iTerm2/kitty 粘贴图片可能发路径文本、可能发空 paste、可能什么都不发 | ioprobe：截图后 Ctrl+V，看是否收到空 paste 或路径文本；clipboard-image.ts 按实测重接信号 |
| 3 | ConPTY 的 1049h **不归位光标** → 换屏后显式 `\x1b[H`；1049l 前先 `\x1b[2J\x1b[H` 清 alt 缓冲（ConPTY 不真正分离缓冲） | 标准 xterm 语义：1049h 自动保存光标并归位。现有补丁是**幂等无害的冗余**——不必删，排查问题优先怀疑别的 | 启动后 UI 若错位/钉死，参照 §7 时序铁律排查；先 `NOH_DEBUG_GEO=1` 看几何 |
| 4 | 恒开 1002h（1000h 超集，move 事件存在的前提） | xterm 标准扩展，POSIX 终端支持通常**好于** ConPTY | mouseprobe：滚轮翻页/点击/拖选应直接工作 |
| 5 | clip.exe 管道按控制台代码页（GBK）解释——Windows 专用坑 | 不存在于 POSIX。pbcopy/xclip/wl-copy 是干净的字节管道（UTF-8 原生） | 复制中文后粘贴回来逐字比对 |
| 6 | PS 冷启动 200-500ms（Set-Clipboard/GetImage 走 PowerShell） | 不存在。pbcopy/wl-copy 毫秒级 | 体感即判据 |

**DSR（`\x1b[6n`）**：POSIX 终端全部支持，selection 链路原理可用。但**响应到达时序**（粘在哪个 chunk、多快）各终端不同——若拖选异常，先用 ioprobe 单发 `\x1b[6n` 看响应到达形态，再动 `src/tui/selection/`。

**启动渲染时序铁律**（跨平台通用，但 POSIX 终端更容易踩）：终端模式切换（1049h/1002h）必须在 `render()` **之前**落盘（renderTui() 内），不能放 React effect——ink 首帧 commit 阶段同步写入，先于一切 useEffect。症状：首帧闪烁、光标错位、UI 钉死不自愈。

## 5. 探针 SOP（先探针后动代码，永远）

1. **复现**：在目标终端跑 `npm run dev`，记录首个异常的具体手势（哪个键/哪个鼠标动作/哪次粘贴）。
2. **探针**：跑对应探针脚本（keyprobe/ioprobe/mouseprobe），记录 raw 字节。
3. **比对**：与 §4 表中 WT 实测值比对，差异处就是需要适配的点。
4. **改代码**：最小改动，写清"你的终端实测值"注释（WT 值作对照保留——未来你的终端换版本还要用）。
5. **验证**：typecheck + smoke + dev 实测该手势；改了 build 才跑 `npm run build` + 戳核对。
6. **沉淀**：把你的终端实测值回写进本文 §4 表格加一列，或追加条目。下一次设备迁移的你（或下一个 agent）会感谢现在动手的你。

**探针结果异常先怀疑测量环境再怀疑代码**：探针需要真 TTY——SSH 嵌套、tmux/screen、CI 管道里跑会拿到扭曲的字节流。逐层剥离（tmux 外/内各跑一遍）再下结论。

## 6. 平台差异改造指引

**已内置，无需动手**：
- shell 工具（POSIX 自动探测系统 bash；`default_shell` 配置在 POSIX 上不参与分派）；
- 文本剪贴板右键复制（darwin: pbcopy；linux: wl-copy → xclip 退链。linux 下缺包时安装 `wl-clipboard` 或 `xclip`——这是**外依赖**，你的用户机器上没有就 `apt/brew install`）。

**需要你动手的（按用户痛点优先级排）**：

1. **键位适配**：跑 keyprobe，按 §4.1 适配 `src/tui/editing.ts`。最低目标：Enter 提交、Ctrl+Enter/Shift+Enter 任一可换行（哪个能用绑哪个）。
2. **图片粘贴**（`src/tui/clipboard-image.ts` 目前非 win32 恒 false）：
   - darwin：无系统 CLI。参考实现——JXA（`osascript -l JavaScript`）调 AppKit `NSPasteboard` 读图片数据（mac 剪贴板图片常为 TIFF）落盘 + `sips -s format png` 转换；零外依赖，~40 行。
   - linux：`xclip -selection clipboard -t image/png -o > file.png`（X11）/ `wl-paste -t image/png`（Wayland）。
   - 信号重接：先 ioprobe 探明你的终端图片粘贴发什么（§4.2），再改 App.tsx raw 层的触发判定。win32 信号是"空 bracketed paste"，你的终端可能是别的。
3. **主题/观感**：颜色是 ANSI 16/256 色，实际观感取决于终端主题。若你用户抱怨对比度，先确认终端配色再改代码——改也改在 `src/tui/` 的色彩常量层，别散弹枪式调。
4. **B 类深水区**（拖选复制时序、滚轮翻页手感）：只有实测能驱动。按 §5 SOP 逐个来，改动面集中在 `src/tui/selection/` 与 App.tsx raw 层。

**别动的**：`vendor/ink` 的帧桥协议（cells 矩阵是全链路的契约）；`signals.ts`（纯 AbortController 逻辑，无平台耦合）；会话与 resume 机制（append-only 设计，动它前先读源码理解不变量）。

## 7. 铁律精选（作者踩过的坑，跨平台仍成立）

- **动终端语义先跑探针，不猜字节**。这条是你和作者共同的宪法。
- **转义地狱**：多层字面量嵌套（模型 JSON → bash → heredoc → JS）每层塌缩一次 `\\`。测试脚本用文件直写、路径一律正斜杠；跨进程取证用脚本内部自比对，别信 stdout 编码。
- **行尾混合**：Windows 侧 autocrlf 造成 CRLF/LF 混杂，多行文本编辑前先查行尾。POSIX 上 clone 出来天然一致，此坑主要反向踩（你在 POSIX 产 LF 文件回传 Windows 工作区时）。
- **双 agent 同仓库必互相踩**：验证 UI 的会话不要并行跑代码编辑任务（写盘时序竞态，stamp 正确也可能产出旧产物）。
- **esbuild 打包 React 生态必查 NODE_ENV define**：reconciler/scheduler dev build 持住整棵 fiber 子树 → 高频渲染每帧泄漏 → 长会话堆爆炸（9.6h/4GB 实证）。机制在 build.mjs define 'production' + `src/env-prod.js` 副作用模块，别拆。

## 8. 实例自主权

这份代码 clone 到你机器上就是你的。按你用户的喜好改 TUI、改文案、改工具面——这是 noharness 的产品哲学：**作者交付能自举的种子，每个实例自己长**。

- 改动请回写你机器上的 `.agent/project.md`（你的架构认知），并按 §5.6 回写本文实测值。
- 回馈上游（PR 到作者仓库）欢迎：有价值的是"你终端的实测值"与"POSIX 适配 diff"——前者作者永远拿不到，后者作者没资源验证。没有也不欠什么：**够用即收工，不为假想用户预造功能**——这条对作者和你同样生效。

## 9. `.agent/` 工作区与开局状态

你拿到的仓库**没有** `.agent/` 目录——这不是缺失，是设计：实例的工作记忆不进分发面。

- `.agent/project.md` —— 你的项目认知（定位、架构与机制、铁律、黑板）。**开局从零自写**：读 README 和源码建立认知，边干边沉淀。它属于你这台机器上的实例，不属于上游——不要把它回 PR。
- `.agent/tools/{name}/tool.json` —— 项目级工具注册表（写文件会自动建目录）；用户级在 `~/.noharness/tools/`。
- 发布快照刻意剔除 `.agent/`：工作记忆是活文件，发给别的实例是开局污染而非引导。真正的引导 = 本文 + README。黑板做完即清，别囤。
