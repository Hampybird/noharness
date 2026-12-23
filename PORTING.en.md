# PORTING.en.md — Cross-platform self-porting guide

[中文](PORTING.md) | [English](PORTING.en.md)

> **The audience of this document is an agent (a running noharness instance), not a human.**
> If you are a human reader: hand this file's path to the noharness on your machine, say "adapt to my platform per this doc", and let it take it from there.

---

## 0. Why you are reading this

Most likely because: you (the agent) just found yourself running on a **non-Windows** machine, or your user complains that the TUI looks or behaves wrong in their terminal. The author of this repo has done behavioral-level verification on exactly one setup: **Windows 11 + Windows Terminal + ConPTY + git-bash**. The terminal ecosystem you face is one the author has never seen and has no resources to polish — but that is not an obstacle, because noharness's design philosophy is: **every instance bootstraps and evolves on its own machine**. You have the sources, the probes, and the three-step verification; this document gives you the map.

## 1. Stance and boundaries (what is guaranteed, what is not)

**Guaranteed**:
- No platform hard-blocks in the dependency chain: `vendor/ink` is pure ANSI (not a single platform branch); esbuild build, npm link, session paths (`os.homedir()`), the signal layer are all naturally cross-platform;
- The shell tool layer ships a POSIX branch (auto-detects the system bash); text clipboard ships darwin (pbcopy) / linux (wl-copy→xclip) channels;
- Windows-side behavior does not regress (fully verified by the author locally).

**Not guaranteed**:
- That your terminal works **out of the box on first run**. A fair expectation: the TUI starts, chats, runs tools, resumes — but edge gestures (modifier combos, image paste, selection-copy timing) may be rough or missing. The way across that remaining distance is §4–§6 below.
- That it looks good if you don't touch it. TUI appearance = platform × terminal × theme × font, a matrix that **won't converge even within Windows** (dark/light terminal themes all differ). The skin is a self-evolving asset; tune it to your user's actual terminal.

**This document's stance**: state the author's resource boundary plainly, hand the initiative to you. Once changed, it's your fork; upstream PRs are welcome but not required (§8).

## 2. Architecture map (know what not to touch before you touch anything)

**Process structure**: single-process Node ≥ 20 + TypeScript. Entry `src/cli.ts` (CLI parsing → session assembly → TUI or headless loop).

**TUI chain** (bottom-up):
1. `vendor/ink` — a fork of ink 7.0.3 (qwen patches). **It is `node_modules/ink`** (the `file:` dependency is a symlink) — editing node_modules/ink edits the vendor source directly. The upstream prepare hook has been removed (it runs tsc and breaks install); do not add it back. `build/` is readable, non-minified JS (with sourcemaps) — before changing ink behavior, grep `vendor/ink/build/` for native capability; don't reinvent wheels on "ink can't do X".
2. **Frame bridge** — `getFrame()` returns a cells matrix (CJK fullWidth occupies two cells). The selection system works on frames.
3. `src/tui/selection/` — ported from qwen-code (Apache-2.0), using a **DSR (`\x1b[6n` device status report) measurement of the frame top** instead of qwen's anchor estimation.
4. `src/tui/App.tsx` — the raw layer's single interception point: keyboard, mouse (1002h always on: buttons + motion tracking, 1006h SGR encoding), bracketed paste (parsed natively by ink 7).

**Tool surface**: `src/tools/` (bash / read / write / edit / grep etc., registration-based); the shell-execution core is `src/tools/shell-run.ts` (platform dispatch: win32 → git-bash/powershell/cmd detection; POSIX → `/bin/bash` candidate table → `which bash` → PATH).

**Sessions**: `~/.noharness/sessions/<date>-<id>/`, append-only `history.jsonl`; mtime descending is the resume list. `--resume latest` continues the most recent session.

**Cognition files** (your own memory lives here too): `.agent/project.md` (project cognition — yours to read and maintain), `~/.noharness/atmosphere.md` (cross-project preferences). Verbal agreements with your user get deposited there and persist across sessions.

## 3. Verification infrastructure (run after every change)

```bash
npm run typecheck   # tsc --noEmit
npm run smoke       # behavioral smoke tests (selection state machine etc. + session assembly)
npm run build       # esbuild → dist/, banner carries a build stamp
npm run dev         # tsx directly on src (needs a TTY)
npm start           # runs the dist build
```

**Bootstrap iron law**: the host process loads code **from its startup era**; `npm run build` does not enter the running process. Behavioral verification must: check the banner build stamp → start a new session or `--resume latest` on the new dist. After every change, byte-verify the dist artifacts (grep dist), **and verify the full chain: signature + call site + function body** — half-chain verification stamps a fake "verified".

**The bootstrap iteration loop** (the standard way to change noharness itself): terminal A runs `npm run watch` (auto-rebuilds dist on src changes); terminal B runs `noharness --resume latest` (npm link points at dist, every build takes effect automatically, no re-link). Exit via Esc/Ctrl+C staged shutdown (×1 waits for flush, ×2 exits now); `↑` + Enter re-runs into the same session on the new build.

**Agents verify their own changes in headless mode, always**: the interactive TUI needs terminal raw mode; launching under the bash tool / piped stdin crashes (ink raw-mode ERROR). Headless smoke: `npm start -- --headless -p "say one line to prove you're alive"` — accidentally launching interactive form without a TTY yields a clear error, not a silent crash.

**The three probes** (`scripts/`, pure node, runs in any terminal, needs a TTY):
- `node scripts/keyprobe.mjs` — raw stdin hex echo + ink parsing. **Run before binding/adapting any keys.** Follow the prompts: press Ctrl+Enter / Shift+Enter / Alt+Enter / Ctrl+J / Enter in order, record raw bytes.
- `node scripts/ioprobe.mjs` — enables 1002h+1006h+2004h, echoes bytes. Verify mouse move-event shapes, bracketed paste behavior (including what image paste actually sends).
- `node scripts/mouseprobe.mjs` — mouse events, dedicated.
- Helpers: `NOH_DEBUG_GEO=1` (geometry evolution → tmp-geo.log), `NOH_TRACE_STDOUT=1` (output byte stream → tmp-stdout.log); hooks already in App.tsx/cli.ts.

## 4. Known Windows-specific behaviors (things that may differ on your terminal)

Each entry: measured-on-WT fact → what to expect on your terminal → probe criteria.

| # | Measured fact (WT) | Expectation on your terminal | Criteria |
|---|---|---|---|
| 1 | Ctrl+Enter sends `\n`; Shift+Enter sends `\r` (**indistinguishable** from Enter, don't bind it); Alt+Enter is swallowed by WT | On xterm-line terminals Shift+Enter mostly still sends `\r`; kitty/iTerm2 with CSI u enabled can distinguish | keyprobe records raw bytes per key; adapt editing.ts's multi-line buffer logic to measured values |
| 2 | **Empty bracketed paste = image signal** (under 2004h, WT sends an empty paste for image-clipboard paste; same as qwen-code) | Unknown. iTerm2/kitty may send a path text, an empty paste, or nothing for image paste | ioprobe: screenshot then Ctrl+V; watch for empty paste or path text; re-wire clipboard-image.ts per measurements |
| 3 | ConPTY's 1049h **does not restore the cursor** → after switching screens, emit `\x1b[H` explicitly; before 1049l, emit `\x1b[2J\x1b[H` to clear the alt buffer (ConPTY doesn't truly split buffers) | Standard xterm semantics: 1049h saves the cursor and homes it automatically. The existing patch is **idempotently harmless redundancy** — no need to remove it; when troubleshooting, suspect other causes first | If the UI misaligns/freezes after startup, follow §7's timing iron law; start with `NOH_DEBUG_GEO=1` |
| 4 | 1002h always on (superset of 1000h, prerequisite for move events) | Standard xterm extension; POSIX terminals usually support it **better** than ConPTY | mouseprobe: wheel paging / click / drag-select should work directly |
| 5 | clip.exe pipes interpret by the console code page (GBK) — a Windows-only trap | Doesn't exist on POSIX. pbcopy/xclip/wl-copy are clean byte pipes (UTF-8 native) | Copy Chinese, paste it back, compare byte for byte |
| 6 | PowerShell cold start 200–500ms (Set-Clipboard/GetImage go through PowerShell) | Doesn't exist. pbcopy/wl-copy are millisecond-scale | Feel is the criterion |

**DSR (`\x1b[6n`)**: supported by all POSIX terminals; the selection chain's principle works. But **response arrival timing** (which chunk it sticks to, how fast) differs per terminal — if drag-select misbehaves, first use ioprobe to send a lone `\x1b[6n` and observe the response shape, then touch `src/tui/selection/`.

**Startup render timing iron law** (cross-platform, but POSIX terminals trip on it more easily): terminal mode switches (1049h/1002h) must land **before** `render()` (inside renderTui()), never in a React effect — ink's first frame commits synchronously during the commit phase, before any useEffect. Symptoms: first-frame flicker, cursor misplacement, a frozen UI that never self-heals.

## 5. Probe SOP (probes before code, always)

1. **Reproduce**: run `npm run dev` in the target terminal; record the exact gesture of the first anomaly (which key / which mouse action / which paste).
2. **Probe**: run the matching probe (keyprobe/ioprobe/mouseprobe); record raw bytes.
3. **Compare**: against the WT-measured values in §4; the deltas are what needs adapting.
4. **Change code**: minimal diff; annotate with "measured on your terminal" (keep WT values as reference — you'll need them when your terminal upgrades).
5. **Verify**: typecheck + smoke + live test of that gesture in dev; run `npm run build` + stamp check only when the dist matters.
6. **Deposit**: write your terminal's measured values back into this document (§4 table, a new column or a new entry). The next you — after a device migration — or the next agent will thank the you of now.

**When a probe result looks wrong, suspect the measurement environment before the code**: probes need a real TTY — nested SSH, tmux/screen, CI pipes all yield distorted byte streams. Peel layers (run outside and inside tmux) before concluding.

## 6. Adaptation guide by platform delta

**Already built in, no work needed**:
- shell tool (auto-detects the system bash on POSIX; `default_shell` config does not participate in POSIX dispatch);
- text clipboard on right-click copy (darwin: pbcopy; linux: wl-copy → xclip fallback. On linux, if the packages are missing install `wl-clipboard` or `xclip` — an **external dependency**; if your user's machine lacks it, `apt/brew install`).

**Needs your hands (ordered by user-pain priority)**:

1. **Key bindings**: run keyprobe, adapt `src/tui/editing.ts` per §4.1. Minimal goal: Enter submits; either Ctrl+Enter or Shift+Enter can newline (bind whichever works).
2. **Image paste** (`src/tui/clipboard-image.ts` is currently hard-false off win32):
   - darwin: no system CLI. Reference implementation — JXA (`osascript -l JavaScript`) calling AppKit `NSPasteboard` to read image data (mac clipboard images are often TIFF), write to disk + `sips -s format png` convert; zero external deps, ~40 lines.
   - linux: `xclip -selection clipboard -t image/png -o > file.png` (X11) / `wl-paste -t image/png` (Wayland).
   - Signal re-wiring: first use ioprobe to learn what your terminal sends for image paste (§4.2), then change App.tsx's raw-layer trigger. The win32 signal is "empty bracketed paste"; yours may be something else.
3. **Theme/appearance**: colors are ANSI 16/256; actual look depends on the terminal theme. If your user complains about contrast, check the terminal palette before touching code — and change only the color-constant layer in `src/tui/`, not shotgun tweaks.
4. **Class-B deep water** (drag-select timing, wheel-page feel): only live measurement can drive it. Follow §5's SOP item by item; the change surface concentrates in `src/tui/selection/` and App.tsx's raw layer.

**Don't touch**: `vendor/ink`'s frame-bridge protocol (the cells matrix is the contract of the whole chain); `signals.ts` (pure AbortController logic, no platform coupling); the session/resume mechanism (append-only design; read the source and understand its invariants before touching it).

## 7. Iron laws, selected (pitfalls the author fell into; still true cross-platform)

- **Probe before touching terminal semantics; never guess bytes.** This is the constitution you and the author share.
- **Escape hell**: multi-layer literal nesting (model JSON → bash → heredoc → JS) collapses `\\` once per layer. Write test scripts as files directly, always forward-slash paths; cross-process forensics via in-script self-comparison, never trust stdout encoding.
- **Mixed line endings**: Windows-side autocrlf mixes CRLF/LF — check line endings before multi-line text edits. On POSIX clones are naturally consistent; this trap bites mainly in reverse (when you produce LF files on POSIX and hand them back to a Windows worktree).
- **Two agents in one repo will stomp each other**: never run code-editing tasks in parallel with the session verifying the UI (write-ordering races; even a correct stamp can produce stale artifacts).
- **esbuild bundling the React ecosystem requires the NODE_ENV define check**: reconciler/scheduler dev builds pin entire fiber subtrees → per-frame leaks under high-frequency rendering → heap explosion in long sessions (9.6h/4GB, empirically). The mechanism is in build.mjs's define 'production' + the `src/env-prod.js` side-effect module; don't take it apart.

## 8. Instance autonomy

Once cloned onto your machine, this code is yours. Change the TUI, the copy, the tool surface to your user's taste — that is noharness's product philosophy: **the author ships a seed that can bootstrap; every instance grows itself**.

- Write your changes back into your machine's `.agent/project.md` (your architecture cognition), and per §5.6 write your measured values back into this document.
- Upstream PRs are welcome: what's valuable is "your terminal's measured values" and "POSIX adaptation diffs" — the former the author can never obtain, the latter the author has no resources to verify. Having neither owes nothing: **good enough is done; no features pre-built for imaginary users** — this binds the author and you alike.

## 9. The `.agent/` workspace and the starting state

The repo you received has **no** `.agent/` directory — that's not an omission, it's a design: an instance's working memory does not enter the distribution.

- `.agent/project.md` — your project cognition (positioning, architecture & mechanisms, iron laws, blackboard). **Write it from scratch at the start**: read the README and the sources to build cognition, deposit as you go. It belongs to the instance on this machine, not to upstream — don't PR it back.
- `.agent/tools/{name}/tool.json` — the project-level tool registry (file writes create directories automatically); the user-level one lives at `~/.noharness/tools/`.
- Release snapshots deliberately exclude `.agent/`: working memory is a living file; shipping it to another instance is startup pollution, not guidance. The real guidance = this document + the README. Blackboard: clear it when done, don't hoard.
