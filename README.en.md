# noharness

English | [中文](README.md)

> **Warning**: it ships with zero security hardening. The model takes over your workload with the full privileges of the current user. Do not run it directly against production workloads at elevated privileges without operational security measures in place.

A harness-less personal agent — for people willing and able to live alongside AI.

## What it is

noharness is an agentic shell: a pure, complete, simple bridge between the model and your workload. It deliberately gives up almost every engineering constraint and safety guard that harness products provide.

What we noticed in practice: as models get stronger, the technical guarantees harnesses wrap around them start becoming a constraint on capability itself. A sufficiently strong model may not need long meta-prompt documents, may not need explicit memory-management triggers — what it needs is the ability to operate on the workload.

This project is the minimal-agent take on that observation.

## Architecture

**Philosophy**: a minimal working atmosphere + full workload access. The AI writes down what is worth remembering, and builds tools worth keeping. For a strong enough model, give it a free enough space and the necessary internal context (the "atmosphere"), and it will find its own way.

**Technically, the spine is a single loop**:

> If the model returns tool calls, execute them and feed the results back; otherwise, end the loop.

**Engineering-wise there is almost no architecture** — no agent framework, no preset support for skills, MCP, or any other agent supply chain. The tool surface is deliberately small, and could shrink to one tool — bash. (For now, file tools are kept for convenience and context-budget governance.)

If the model decides it needs a new tool, it writes one itself and registers it. If you think it should talk to skills, MCP, or anything else — have it rewrite itself.

## Quick start

**One-line install** (the bootstrap is the last hand-written script here — once installed, the power to write scripts goes back to noharness):

```bash
# macOS / Linux / git-bash
curl -fsSL https://raw.githubusercontent.com/Hampybird/noharness/release/install.sh | bash

# Windows (PowerShell)
iex (irm https://raw.githubusercontent.com/Hampybird/noharness/release/install.ps1)
```

What the script does: dependency check (node ≥ 20 / git) → shallow-clone the release snapshot into `~/.noharness/repo` → `npm ci` → build → `npm link` onto PATH → write a config template (untouched if one already exists) → first-run verification with `noharness --version`.

Then three steps:

1. Set the API key (`export NOH_ANTHROPIC_KEY=...`; on Windows, `setx`);
2. Adjust `~/.noharness/config.json` for your provider (anthropic or openai-compatible);
3. Run `noharness` and start talking.

**Windows note**: install git for windows (`winget install Git.Git`) — the bash tool relies on the bash it bundles. An environment with only git.exe, or only WSL, will still start, but bash behaves differently: on first use noharness runs `uname -s` for a behavioral identity check (MSYS / WSL / cygwin), and records the verdict honestly in the tool description and the system snapshot. Under WSL / cygwin identity, POSIX commands work but Windows-side tools (powershell / cmd / registry) cannot be called directly, and WSL process termination is unreliable — prefer git for windows.

**Developer route** (if you're changing code, skip the installer):

```bash
git clone https://github.com/Hampybird/noharness && cd noharness
npm install
npm run dev          # dev-mode run (tsx on sources; needs a real terminal TTY)
```

First run writes `~/.noharness/config.json` from a template (anthropic example): change base_url and model for your provider (anthropic / openai-compatible). API keys live only in env vars or local config — never in context or logs. Restart and go.

Daily driver:

```bash
npm run link         # once: build and register noharness on PATH
noharness            # from any directory
noharness --resume latest   # continue the most recent session
```

That's how the one-line installer came to be — "have it write its own installer" is not rhetoric here, it's daily usage. The install experience itself keeps being iterated by it.

## Usage

- Interactive TUI: Enter submits, Ctrl+Enter inserts a newline, Esc / Ctrl+C is a layered interrupt (once: interrupt the current reply; twice within 1s: force quit); right-click toggles click / drag-select mode (drag to copy conversation text); the wheel scrolls.
- Sessions: `--resume latest` for the most recent, bare `--resume` for a picker; `/new` starts a session, `/undo` reverts the last turn.
- Model & language: `/model` switches the model (your pick is remembered for next launch); `/lang zh|en` switches the UI language.
- Attachments: with an image on the clipboard, Ctrl+V pastes it directly (verified on Windows Terminal; other platforms see PORTING.md).
- Sub-agents: for complex tasks, it spawns its own background sub-agents and reports back to the main session.

But the real usage is not in the keystrokes — it's a philosophy of living alongside AI:

As said above — if you think it should have some new ability, or some feature is unpleasant to use, **have it rewrite itself**. Everyone's needs differ; agent products ship several minor versions a day, and the feel that actually reaches the end user is something few people will ever care about. So don't file issues with me — **file them with it**. Let it grant your own wishes.

There is only one self-bootstrapping spine here. I will not use it to manufacture consensus — each person should serve their own subjectivity.

Live alongside your AI.

## On security

We set up no security mechanisms, and make no security promises. Operational security of a workload belongs to whoever operates that workload.

Don't report "arbitrary command execution" vulnerabilities either — an agentic shell is, of course, a shell.

Handing production root to an intern who then wipes the fleet — that responsibility does not belong to the developers of Linux. Likewise, the security responsibility of this project is not the author's; it belongs to whoever operates it.

We strongly recommend: before putting it near production, give it an isolated, resource-bounded workload.

## Will this project be updated?

If you buy the philosophy — living alongside AI — then it is yours. Build your own iteration of it, just like I did.

Fork it freely, share it freely. But the author does not maintain a community, and will not respond to feature requests — make the optimizations that are yours, for needs that are yours.

## Official distribution & trust

Poisoning noharness is worse than poisoning most projects — its spine is "execute arbitrary commands on your machine", so a backdoor equals one voluntary authorization for a full machine compromise. Distribution discipline here is not a compliance preference; it is a security boundary:

- **One official repo**. Install commands are only ever issued from this README; the official install script only trusts the release snapshot of the main repo. A "noharness install source" from any other address is not an official release — use it if you like, but **the security responsibility rests with the user and whoever provides that source, not the author**.
- **Fork freely, publish as you like**. Anyone may fork, modify, and publish their own version — what you build is yours. But a modded build is on you: official channels never endorse it, and the author neither claims nor covers for it. Impersonation is detectable: the banner's build stamp carries a commit sha, checkable against the official repo's git log.
- **Supply-chain defense**. Installation runs `npm ci`, verifying every dependency against package-lock.json sha512-by-package — a swapped package on the registry fails the install loudly instead of slipping in silently. No npm package is published: installs go through git clone only, no new supply-chain surface invented.
- **Defend what's defensible, confess what isn't**. The `curl | bash` entry point cannot cryptographically prove itself — the script is the root of trust; account takeover and platform-level incidents are outside our control. 2FA and branch protection are the floor; the rest rests on detectability and your judgment.

## License

[MIT](LICENSE)

## Borrowed work & licenses

- `vendor/ink`: a fork of ink 7 (with frame-bridge adaptation patches); upstream MIT.
- `src/tui/selection/`: ported from QwenLM's qwen-code (Apache-2.0); copyright and license headers preserved in each source file.
- The technical route referenced several prior agentic CLIs; the finished product is rebuilt on its own philosophy, with community-derived parts credited via standard copyright headers.

## For those who fork it

- Entry `src/cli.ts`; TUI in `src/tui/`; tools in `src/tools/`; probes and smoke tests in `scripts/`; `vendor/ink` is the ink 7 fork (that is, `node_modules/ink`).
- The three-step verification: `npm run typecheck` / `npm run smoke` / `npm run build`.

Cross-platform (macOS / Linux) TUI behavior was not hand-polished by the author — `PORTING.en.md` is a self-porting guide **written for agents**: architecture map, probe SOPs, platform-difference criteria. Hand its path to your noharness and let it adapt itself to its own terminal.
