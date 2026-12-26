# my-pi

A collection of [pi](https://pi.dev) extensions for an enhanced coding experience.

![Screenshot](https://github.com/user-attachments/assets/e8766ffd-3ff5-474b-a876-3b8f78bfd069)

## Quick Start

### Install with pi

```bash
pi install https://github.com/Loongphy/my-pi
```

Then reload pi:

```
/reload
```

How it shows up in pi:

- `pi list` → the source string you installed (`https://github.com/Loongphy/my-pi`) with install path `~/.pi/agent/git/github.com/Loongphy/my-pi`
- loaded-resources panel (compact labels) → `Loongphy/my-pi:editor.ts`, `Loongphy/my-pi:status`

> [!NOTE]
> The git clone is managed by pi — updating runs `git clean -fdx` + `git pull`, so **don't edit files inside `~/.pi/agent/git/`**. Keep personal customizations in `~/.pi/agent/extensions/` (loaded alongside packages).

### Update with pi

`pi update` on its own only updates pi — it skips extensions outright (`Extensions are skipped. Run pi update --extensions …`). Use `--extensions` for packages alone, or `--all` for both.

All packages:

```bash
pi update --all
```

Only this package:

```bash
pi update https://github.com/Loongphy/my-pi
```

### Choose which extensions load

`pi install` loads every entry in the package manifest by default. Every top-level plugin is its own entry, so you can narrow what loads from an installed package in `~/.pi/agent/settings.json` (or toggle entries interactively with `pi config`):

Exclude specific plugins and keep the rest:

```json
{
  "packages": [
    {
      "source": "https://github.com/Loongphy/my-pi",
      "extensions": ["-429-retry.ts"]
    }
  ]
}
```

Or list only the files you want (this applies to all of the package's extensions, not just the ones mentioned):

```json
{
  "packages": [
    {
      "source": "https://github.com/Loongphy/my-pi",
      "extensions": ["status/parts/header.ts", "bash-default-timeout.ts"]
    }
  ]
}
```

## status/index.ts

A status bar suite, loaded globally as a full package by default (`"./status/"` in the manifest resolves to `status/index.ts`):

- **Header above the editor**: model and reasoning level, working directory and git branch/status, token stats, cache hit rate, context usage, live and final generation speed (TPS) and TTFT, and a "Working for / Worked for" timer.
- **Footer slots**: replaces pi's built-in footer with a passive slot area that renders other plugins' `ctx.ui.setStatus()` text and stays invisible when nothing is published.
- **Terminal title**: `π` with working directory and session name, a `⏎N` badge for queued messages, and a `◉` unread dot when activity finishes while the terminal is unfocused.
- **`/statusline`**: interactive toggles for what the header shows, saved to `~/.pi/agent/statusline-config.json` (follows `--agent-dir` / `PI_CODING_AGENT_DIR`).

| Module | What it does |
|--------|--------------|
| index | Default full-suite entry point |
| runtime | Shared state and pluggable feature registrars behind `index.ts` and `parts/` |
| header | Status header rendering, model display name, and `statusline-config.json` load/save |
| git | Branch, ahead/behind, staged/modified/deleted/untracked counts |
| tps | Monotonic (`performance.now()`) wire-level TPS + TTFT estimator (via `provider_stream_event`, with `message_update` fallback). Coalesces ≤1 ms bursts into distinct arrival ticks (`K ≥ 5`, `decode ≥ 60 ms`), deducts tick-1 weight (`N - max(1, N·w₁)`) to fix fencepost and head-buffering inflation, detects mid/tail flushes, honors server-reported timings (Ollama/llama.cpp/Groq/Cerebras), and computes per-phase `answerTps` for all reasoning turns. `~` marks a whole-turn rate, `≈` marks a calibrated token-count estimate; sub-8-token acknowledgements and short prefill-dominated replies show TTFT only |
| timing-protocol | Public zero-dependency provider timing contract (`@loongphy/my-pi/timing`): live `pi.events` channels (`pi.timing:wait_start`, `pi.timing:wait_end`, `pi.timing:attempt_start`, outbound `pi.timing:turn_metrics`), persistent `pi.timing` schema v2 diagnostic (raw facts — providers never duplicate TPS heuristics), and `createTimingRecorder()` |
| title | Terminal tab title formatting and animation |
| statusline | `/statusline` config command |
| parts/ | Standalone entry points for loading only selected pieces |

### Loading only parts of `status`

`header.ts`, `tps.ts`, `git.ts`, `title.ts`, `statusline.ts`, and `timing-protocol.ts` inside `status/` are helper/library modules and cannot be loaded directly as plugins. To run just one piece or a few pieces of `status`, use the entries under `status/parts/`:

| Entry (relative to package root) | What it runs | What it leaves alone |
|---|---|---|
| `status/index.ts` (or `status/`) | Full suite (default) | Replaces built-in footer with footer slots and updates terminal title |
| `status/parts/header.ts` | Status header above the editor (with live TPS and git tracking) plus `/statusline` | Keeps pi's built-in footer and terminal title |
| `status/parts/tps.ts` | TPS/TTFT engine: listens to `pi.timing:*` events and emits `pi.timing:turn_metrics` on each assistant turn | Makes no UI changes; feeds the header automatically if the header part is also loaded |
| `status/parts/title.ts` | Terminal title (`π`, `⏎N` queue badge, `◉` unread dot) | Header and footer |
| `status/parts/statusline.ts` | `/statusline` command only | Saves `statusline-config.json`; applies to header and footer slots when those are loaded |

Any mix of these entries (including loading them together with `index.ts`) shares one set of timers, git watcher, and TPS engine, so commands and `pi.timing:turn_metrics` never fire twice and `/reload` keeps working.

Example — from an installed `my-pi` package, load just the status header (keeping pi's built-in footer) and terminal title, plus one other plugin:

```json
{
  "packages": [
    {
      "source": "https://github.com/Loongphy/my-pi",
      "extensions": ["status/parts/header.ts", "status/parts/title.ts", "bash-default-timeout.ts"]
    }
  ]
}
```

---

## editor.ts

![editor](https://github.com/user-attachments/assets/37fdd8a3-f924-4829-a4eb-ad9b2f42c187)

A Codex-style composer: a filled panel with a bold `❯` prompt (green in `!bash` mode). `$skill` mentions highlight in the theme accent, and typing `$` opens a picker over every indexed skill (agents, codex, claude, pi); unknown tokens stay untouched. Chinese IME aliases `￥` → `$` and leading `！` → `!` are rewritten in place.

Pasted images become `[Image #N]` chips and are attached to the prompt on submit. When a clipboard carries both a file path and the bitmap (PixPin, Explorer), the terminal-pasted path is folded into the same chip instead of appearing next to it.

Typing `@name` also offers directories pi already knows — trusted paths from `trust.json` plus the working directories of recent sessions — with their absolute path in the picker. Selecting one inserts the complete path and a space, so projects outside the current cwd need no manual path assembly. Ordinary `@` file/path completion still works.

![@directory aliases](https://github.com/user-attachments/assets/4cfbbfce-e365-43f2-903c-6e372f04deed)

In fullscreen mode, `Enter` on a transcript selection quotes it into the composer as a Markdown blockquote with a blank line, ready for your question. Any other key dismisses the selection.

---

## tool-tui.ts

![tool-tui](https://github.com/user-attachments/assets/98b2ad67-d45f-47a4-b4ce-30bc24f4f7b0)

Tool calls render as one compact line instead of pi's multi-line block; `Ctrl+O` hands a row back to pi's own renderers, so the full command, file content or diff and the complete output appear unabridged. Tool behavior is untouched.

![tool-tui-collapse](https://github.com/user-attachments/assets/e5f76c57-8f54-4800-bcf2-7b9aef3a3d1f)

Consecutive tool rows collapse into a single summary line by default (`⠸ 2 commands, 1 thought, 5 reads`). That default comes from how models behave now: DeepSeek-V4.1 works almost entirely through tool calls and writes no prose at all, so a long run of them is pure clutter. Click the summary — or press `Ctrl+O` — to open a scrollable detail view with the full content behind it, in chronological order.

---

## session-workbench.ts

`Alt+H` / `/workbench` lists every user turn newest first; selecting one expands the user message plus the final reply, `Enter` opens the turn's step-by-step process, and `V` shows the final reply verbatim. A live activity line in the status bar shows the running tool or command.

Keys: `↑↓` select · `PgUp`/`PgDn` scroll · `V` read reply · `Enter` detail · `C` copy · `Esc`/`Q` close

---

## handoff.ts

> Use this when you come back to a long session after its prompt cache has expired.

`/handoff` opens a new session and automatically sends it an English prompt pointing to the current session's JSONL transcript, so it can pick up the previous task right away. Anything you pass after `/handoff` is appended on the next line:

```text
Continue the previous task from the session referenced below:
/path/to/current-session.jsonl
```

Only works once the current session is saved to disk.

---

## thinking-level.ts

![thinking-level /model picker](https://github.com/user-attachments/assets/f29e4266-933a-42c9-a712-e2ee0b75a475)

- Remembers the reasoning level per model and restores it when switching back or starting a new session.
- Defaults each model to its highest supported reasoning level.
- Keeps your currently selected model when starting a new conversation (`/new`).

Notes:

- Reasoning levels are saved in `~/.pi/agent/thinking-level-memory.json`. The remembered model is kept in process memory only: `/reload` keeps it, but restarting the terminal starts again from the configured default model.
- If the remembered model is unavailable or has no configured auth on `/new`, the session falls back to its default model (which becomes the new memory).
- `/model` lists supported levels for each model with the current one highlighted.

---

## pure-mode.ts

> Use this to test a specific model's raw behavior.

`/pure` strips the system prompt (`AGENTS.md`, skills, tool guidelines) and all tools, leaving only your messages and the model's own replies. Tool calls it still tries to emit are blocked.

- `/pure` toggles; `/pure on` / `/pure off` sets it explicitly; `/pure status` checks it (only while idle). Turning it off restores your previous tools.
- The state sticks to the current session across `/reload`, `--resume`, and model switches, but is not carried into `/new`.
- Non-interactive runs: `pi --pure -p "your question"` (keep `--pure` before `-p` or after the prompt, not right after `-p`) or `PI_PURE=1 pi -p "your question"`.
- Anthropic OAuth requests keep their mandatory Claude Code identity line. Auto-compaction near the context limit still uses its own summary prompt.

---

## 429-retry.ts

![429 limit](https://github.com/user-attachments/assets/907d920d-5d20-4193-b298-416179fc0c69)

> Use this to handle HTTP 429 rate limits automatically without getting stuck on permanent limits.

Retries other HTTP 429s with an incremental wait (`5s → 10s → 20s → 30s → 60s → 90s …`, up to 15 attempts) or the server's `Retry-After` / body reset time, with a live countdown. Waits over 10 minutes fail fast with the reset time. `/429-retry` toggles it; `/429-retry <seconds>` sets a fixed wait.

Some 429 responses are passed straight back instead of retried, matched by API response:

| API source | 429 responses passed back |
|---|---|
| `workbuddy` (`copilot.tencent.com`) | Frequency limit (`6000`, `6004`); capacity queue (`6020`, `6021`, `6022`); quota exhausted (`14018` or quota wording) |
| `workbuddy-ai` (`codebuddy.ai` / `workbuddy.ai`) | Frequency limit (`6000`, `6004`); capacity queue (`6020`, `6021`, `6022`); quota exhausted (`14018` or quota/frequency wording) |
| `devin` (`server.codeium.com`) | All HTTP 429s |
| `opencode` (`opencode.ai`) | All HTTP 429s, untouched (handled by its own provider) |

These rules only match HTTP URLs, status codes, and response bodies — the related provider plugins are not public and are not included in this package, and none of them are needed for these rules to apply.

---

## bash-default-timeout.ts

pi ships no default shell timeout, so a model that omits it can hang a tool call. This injects 60s (600s for installs, builds and test runs), fixes millisecond mixups (`180000` means 3 minutes, not 50 hours), and caps everything at 7200s. The `timeout` schema text and the rendered call are updated to match the deadline that actually applies; `tool-tui` shows it only while the call is still running.

The `tool_call` hook covers nested calls from codemode and subagents; `!command` runs are left alone. `powershell` is Windows-only.

| Env var | Default | Description |
|---------|---------|-------------|
| `PI_BASH_TIMEOUT_SECONDS` | `60` | Deadline injected when the model omits `timeout` |
| `PI_BASH_LONG_TIMEOUT_SECONDS` | `600` | Deadline for installs, builds and test runs |
| `PI_BASH_MAX_TIMEOUT_SECONDS` | `7200` | Hard ceiling applied to every value |
| `PI_BASH_NO_MS_HEURISTIC` | unset | Keep millisecond-looking numbers as seconds |

---

## shortcuts.ts

`Alt+C` copies the editor content (Windows Terminal intercepts `Ctrl+Shift+C` whenever text is selected). `Alt+K` / `Alt+J` jump between final assistant answers in fullscreen mode, skipping user prompts and intermediate tool-call turns — unlike pi's built-in OSC 133 jumps, which stop twice per queued prompt.

### Built-in keybindings

`~/.pi/agent/keybindings.json` remaps two pi built-ins to match codex-cli:

```json
{
  "app.message.followUp": "ctrl+enter",
  "app.message.dequeue": "alt+up"
}
```

| Action | Key here | pi default | Why |
|---|---|---|---|
| `app.message.followUp` — queue the draft (`Enter` while streaming steers instead) | `Ctrl+Enter` | `Alt+Enter` / `Ctrl+Q` | Usual "send without interrupting" chord; frees `Alt+Enter` |
| `app.message.dequeue` — pull queued messages back | `Alt+↑` | `Alt+↑` / `Alt+Q` | Matches codex; explicit so WSL gets `Alt+↑` too |

`Ctrl+Enter` needs a terminal that reports modified Enter distinctly (Kitty keyboard protocol); xfce4-terminal and terminator cannot. Run `/reload` after editing the file.

---

## auto-update.ts

![auto-update](https://github.com/user-attachments/assets/16b9a2b2-3475-4861-8f93-b7703e875d73)

Checks pi itself and the extension packages on TUI startup. When updates exist it runs the matching `pi update` command in a separate process, pipes stdout/stderr so nothing touches the terminal or the composer, and appends the result to the transcript as a custom entry (not sent to the LLM). With no updates or a failed check it stays silent.

The pi check uses the same endpoint, User-Agent, timeout and gates as pi's own `Update Available` banner. A new pi version needs a restart (the running process keeps its loaded modules); updated packages are picked up by `/reload`. `/ext-update` runs it for everything, `/ext-update <package>` for one package. Installation is `pi update`'s decision, so non-npm setups need [`selfUpdateCommand`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli.md) in `settings.json`.

| Env var | Default | Description |
|---------|---------|-------------|
| `PI_AUTO_UPDATE_EXTENSIONS` | `update` | `update` runs it, `check` only notifies, `off` skips the package check |
| `PI_AUTO_UPDATE_PI` | `update` | Same three values for pi itself |
| `PI_OFFLINE` / `PI_SKIP_VERSION_CHECK` | unset | Skip the startup check |

---

## theme-follow.ts

On Windows Terminal (including WSL/ConPTY), pi's `system` theme does not follow live light/dark switches: user messages and the composer keep the startup palette while the rest of the UI changes. The extension fixes that.

pi re-queries OSC 10/11/4 only on startup, `/reload`, or a `CSI ?997;1n|2n` report. Windows Terminal answers OSC 11 but never sends that report ([microsoft/terminal#18375](https://github.com/microsoft/terminal/issues/18375); [PR #20335](https://github.com/microsoft/terminal/pull/20335) rejected: apps should query `11;?` themselves). Terminals that implement DECSET 2031 already get this from pi and do not need the extension.

It polls the same color query every 3 seconds; when the answer changes it updates pi's live `terminalColors` in place and calls `setTheme("system")` to rebuild every token. Only active with `theme: "system"`.

By default (`PI_THEME_FOLLOW=auto`) it is enabled only when Windows Terminal is detected (`WT_SESSION` / `WT_PROFILE_ID`, also exported inside WSL, or `TERM_PROGRAM=Windows_Terminal`). Polling is skipped while the TUI is stopped (quit/suspend/external editor), because stdin is paused then and the terminal reply would be echoed or queued for the parent shell. Use `on` to force it in other terminals that lack DECSET 2031.

| Env var | Default | Description |
|---------|---------|-------------|
| `PI_THEME_FOLLOW` | `auto` | `auto` = Windows Terminal only; `on` = always; `off` = disable |
| `PI_THEME_FOLLOW_POLL_MS` | `3000` | Interval between queries (`0` disables) |
| `PI_THEME_FOLLOW_DELAY_MS` | `2000` | Delay before the first query, so pi's startup query finishes first |
| `PI_THEME_FOLLOW_TIMEOUT_MS` | `150` | Per-query timeout |

---

## request-logger.ts

Logs every provider request to `~/.pi/agent/requests/<session>/requests-<session>.log` — HTTP status, headers, token counts, model info and a **redacted** request body (message text, tool arguments, images and opaque encrypted payloads such as `bodyBase64` are replaced by their sizes), with sensitive query parameters and auth headers sanitized.

Request bodies are the whole conversation, so they reach tens of megabytes once a few screenshots are in context. The logger therefore bounds its own cost: entries are written asynchronously (never blocking the TUI), bodies above the parse limit are not decoded/parsed at all, the redacted body is truncated, and a session log rotates at the size limit. Across sessions, the total size of `~/.pi/agent/requests` is capped; the oldest logs are pruned in the background at session start and after rotation, keeping the current session log and files touched in the last five minutes.

| Env var | Default | Description |
|---------|---------|-------------|
| `PI_REQUEST_LOG_MAX_BODY_CHARS` | `32768` | Redacted body kept per request |
| `PI_REQUEST_LOG_MAX_PARSE_MB` | `2` | Bodies above this are not decoded/parsed (size only) |
| `PI_REQUEST_LOG_MAX_ENTRY_CHARS` | `262144` | Hard cap for one log entry |
| `PI_REQUEST_LOG_MAX_MB` | `32` | Rotate the session log at this size (keeps one `.1` generation) |
| `PI_REQUEST_LOG_TOTAL_MB` | `1024` | Cap for all request logs together; oldest are pruned first |
| `PI_REQUEST_LOG_DEBUG` | unset | `1` adds a lifecycle/stall timeline to the log |
