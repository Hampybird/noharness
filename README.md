# noharness

[中文](README.md) | [English](README.en.md)

> **注意**：它没有任何安全上的加固，大模型将以当前用户身份完整接管工作负载。不要在没有任何运维安全保障的前提下，将其直接以高权限运行在生产环境工作负载。

一个 harness-less 的个人智能体。面向有意愿、也有能力与 AI 深度伴生的人。

## 它是什么

noharness 是一个 Agentic shell：为大模型提供一条纯粹、完整、简单的桥梁，直连你的工作负载。它几乎放弃了一切 harness 产品提供的工程约束与安全限制。

我们在工程实践中注意到：随着模型本身能力的提升，harness 提供的一系列技术保障机制，正在成为能力本身的制约。对足够强的大模型而言，可能不需要冗长的元定义文档，可能不需要显式的记忆整理触发机制——它只需要操作工作负载的能力。

本项目就是这一判断下的最简智能体实践。

## 架构

**哲学**：极简的工作氛围 + 完整的工作负载。AI 会记下值得记的内容，编写值得长期留存的工具；对足够强的模型，给它一个足够自由的空间和必要的内部信息（"工作氛围"），它会自己发挥。

**技术上，主轴只有一个循环**：

> 若大模型返回了工具调用委派，执行并回复大模型；若没有，结束循环。

**工程上几乎没有架构**——没有使用任何智能体框架，没有预设对 skill、对 MCP 乃至一切可能的智能体供应链的支持。工具面刻意很少，甚至终将收敛成一个：bash。（目前为了使用便利与上下文预算治理，保留了文件读写等工具。）

如果大模型判断这里需要一个新工具，它会自己写一个，然后注册到指定位置。如果你觉得它需要对接 skill、对接 MCP，或者别的什么——让它自己改写自己。

## 快速开始

**一行安装**（bootstrap 是这里最后一个手写脚本——装完即把写脚本的权力交还 noharness）：

```bash
# macOS / Linux / git-bash
curl -fsSL https://raw.githubusercontent.com/Hampybird/noharness/release/install.sh | bash

# Windows（PowerShell）
iex (irm https://raw.githubusercontent.com/Hampybird/noharness/release/install.ps1)
```

脚本会做：deps 检查（node ≥ 20 / git）→ 浅克隆 release 分发快照到 `~/.noharness/repo` → `npm ci` → build → `npm link` 注册 PATH → 生成 config 模板（已有则不碰）→ `noharness --version` 首跑验证。

接下来 3 步：

1. 设置 API key（`export NOH_ANTHROPIC_KEY=...`，Windows 用 `setx`）；
2. 按你的 provider 调整 `~/.noharness/config.json`（anthropic / openai 兼容协议皆可）；
3. 运行 `noharness`，开始对话。

**Windows 环境要求**：git for windows 官方包（`winget install Git.Git`）——它自带 bash，bash 工具依赖它。仅有 git.exe、或只装了 WSL 的环境也能启动，但 bash 工具行为会不同：noharness 首次使用 bash 时会自动执行 `uname -s` 做行为级身份确证（MSYS / WSL / cygwin），并把结论如实写进工具说明与系统快照。WSL / cygwin 身份下 POSIX 命令可用，但 Windows 侧工具（powershell / cmd / 注册表）不可直接调用，WSL 的进程终止也不可靠——建议优先装 git for windows。

**开发者路线**（改代码就别走安装脚本了）：

```bash
git clone https://github.com/Hampybird/noharness && cd noharness
npm install
npm run dev          # 开发态运行（tsx 直跑源码，需要真实终端 TTY）
```

首次运行会生成 `~/.noharness/config.json` 模板（anthropic 示例）：按你的 provider（anthropic / openai 兼容）改 base_url 与模型即可。API key 只存环境变量或本地 config，绝不进上下文与日志。重启即用。

常驻使用：

```bash
npm run link         # 一次性：构建并把 noharness 注册进 PATH
noharness            # 任意目录唤起
noharness --resume latest   # 接续最近会话
```

一键安装脚本就是这么诞生的——"让它自己给你写一个"不是修辞，是这里的日常用法。安装体验本身也会继续交给它迭代。

## 使用方式

- 交互 TUI：Enter 提交、Ctrl+Enter 换行、Esc / Ctrl+C 分层中断（按一次中断当前回复，1 秒内连按两次强退）；右键切换点击 / 拖选模式，可拖选复制对话内容；滚轮翻页。
- 会话：`--resume latest` 接最近、`--resume` 无参出选择器；`/new` 开新会话、`/undo` 撤销。
- 模型与语言：`/model` 切换模型（选择会记住，下次启动沿用）；`/lang zh|en` 切换界面语言。
- 附件：剪贴板有图时 Ctrl+V 直接贴图（Windows Terminal 实测；其他平台见 PORTING.md）。
- 子 Agent：复杂任务让它自己派发后台子 Agent，结果回传主会话。

但最关键的使用方式不在操作本身，而在于一种与 AI 伴生的哲学：

如上所说——如果你觉得它应当有某种新能力，或者哪里不好用，**让它自己改写自己**。每个人的诉求和偏好都不一样，智能体产品一天迭代好几个小版本，最终触达终端用户的手感，可能没几个人会在意。所以也别给我提 issue，**给它自己提**，让它去满足你的心愿。

这里只有一个具备自举能力的主轴。我不会用它打造某种共识——每个人应当服务于每个人自己的主观。

和你的 AI 伴生。

## 安全问题

我们不设定任何安全机制，并且不会对安全做出任何承诺。工作负载的运维安全，应当由工作负载的负责人负责。

也别给它提什么任意命令执行的漏洞——Agentic shell 当然是 shell。

把生产环境 root 权限分配给实习生导致线上资源被彻底清空——这样的安全责任，不应当追责到 Linux 操作系统的开发者。同理，本项目的安全责任不在作者，在运维它的人。

我们强烈建议：在将其投入生产环境前，为它分配一个资源隔离的安全工作负载。

## 这个项目会更新吗

如果你认可它的哲学，认可这种和 AI 伴生的思路，那么它属于你。你可以自己打造自己喜欢的迭代版本，和我一样。

你可以尽情 fork 它，也可以分享给别人。但作者本人不会常态维护社区，也不会回应任何优化需求——做属于你自己的优化，满足你自己的需求。

## 官方分发与信任

noharness 被投毒的后果比一般项目严重——它天生就是"在你机器上执行任意命令"的主轴，被植入后门等于一次主动授权的整机沦陷。所以分发纪律在这里不是合规偏好，是安全边界：

- **官方仓库唯一**。安装命令只从本 README 发出；官方 install 脚本只认主仓 release 分支的快照。从其他地址拿到的"noharness 安装源"都不是官方发行——用不用随你，但**安全责任由使用者与该安装源的提供者承担，与作者无关**。
- **fork 自由，发布自便**。任何人都可以 fork、魔改、另行发布——改出来的东西属于你。但魔改版我不管：官方渠道不背书，作者不认领也不兜底。仿冒可辨识：banner 的 build 戳含 commit sha，可对照官方仓库的 git log。
- **供应链防线**。安装走 `npm ci`，按 package-lock.json 对依赖逐包 sha512 校验——registry 上同版本包内容被偷换时直接安装失败，而不是悄悄装进去。不发布 npm 包：安装只认 git clone，不发明新的供应链面。
- **该防的防，防不了的坦白**。`curl | bash` 的入口本身无法密码学自证——脚本即信任根；账号接管与平台层事件不归我们控制。2FA 与分支保护是底线，剩下的靠可辨识性与你的判断。

## 许可证

[MIT](LICENSE)

## 借物与版权

- `vendor/ink`：ink 7 的 fork（含帧桥适配补丁），上游 MIT。
- `src/tui/selection/`：移植自 QwenLM 的 qwen-code（Apache-2.0），版权与许可声明保留于各源文件头部。
- 技术路线参考过若干前人的 agentic CLI；成品已按自己的哲学重构，源于社区的部分以标准版权头致谢。

## 给改它的人

- 入口 `src/cli.ts`；TUI 在 `src/tui/`；工具在 `src/tools/`；探针与冒烟在 `scripts/`；`vendor/ink` 是 ink 7 的 fork（也就是 `node_modules/ink`）。
- 验证三板斧：`npm run typecheck` / `npm run smoke` / `npm run build`。

跨平台（macOS / Linux）的 TUI 行为没有作者打磨——`PORTING.md` 是一份**面向智能体**的自移植指导：架构地图、探针 SOP、平台差异判据都在里面。把它的路径丢给你的 noharness，让它自己适配自己的终端。
