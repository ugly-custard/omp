# Permission Gate

An omp extension that checks every `bash`, `edit`, `write`, and `ast_edit` tool call, and every call to a tool that runs code it cannot inspect (`eval`, `debug`, `vibe_spawn`, `vibe_send`), before it runs. Each call is allowed, blocked, or sent to you for approval, based on an autonomy level and a policy file. It runs in every session, subagents included, even when omp's own `tools.approvalMode` is `yolo`.

## Levels

Switch with `/permission [low|medium|high]`, or run `/permission` without an argument to pick from a list. The current level is shown in the status bar.

| level | allows without asking |
|---|---|
| `low` (default) | File edits and known read-only or low-risk commands |
| `medium` | Reversible workspace changes, installs, builds, tests, and local Git |
| `high` | Every command except the blocklist and the `high` denylist |

At `high`, reaching outside the working directory, using a PTY, and running `eval`/`debug`/`vibe_*` no longer ask. `deny` rules still apply at every level.

## What it checks

- **Commands.** Bash is parsed with tree-sitter. Wrappers such as `sudo`, `env`, `timeout`, and `bash -c` are unwrapped before checking. Each command is then matched against the level's allowlist, the level's denylist (which asks), and `commandBlocklist` (which blocks).
- **Catastrophic commands, always blocked:**
  - deleting `/`, `~`, or anything under your home directory with `rm -rf`, however it is spelled
  - fork bombs
  - `curl … | sh`
  - `mkfs`
  - shutdown and reboot commands
  - raw `dd` writes to devices
  - recursive `chmod`/`chown` of `/`
- **Safety floors.** Some flags ask even when the command is otherwise allowed, for example `sed -i`, `find -exec`, shell redirection, and forced `git clean`.
- **Every `rm`** asks, at every level. The approval covers that one request only; it can't be remembered for the session.
- **Paths.**
  - Secrets always block, for reads too: `.env*`, `.ssh/**`, `.gnupg/**`, credential and token files, `.zshenv`, `.zshenv.local`.
  - Paths outside the working directory ask, except at `high`. `/tmp` is allowed.
  - Writes to `/dev/**` ask at every level and can't be remembered for the session. `/dev/null`, `/dev/stdout`, `/dev/stderr`, `/dev/fd/*`, `/dev/shm/**` and the other pseudo-devices pass.
  - Symlinks are judged by where they point.
  - `ast_edit` targets (files, directories, globs) get the same path checks as `edit` and `write`.
- **Code the gate cannot inspect.** `eval` reaches the shell through `sh()` and its language runtime without emitting a `bash` call, so Bash policy never sees it. Below `high`, each `eval`, `vibe_spawn`, `vibe_send`, and `debug` call that runs something (`launch`, `continue`, `evaluate`, …; not `stack_trace` and other inspection) asks, with **Allow `<tool>` for this session** as the reusable grant. Set these tools to `allow` under `tools.approval` in `config.yml` so omp doesn't prompt for them a second time.

## Approval prompt

The first dialog offers:

- **Approve once**
- **Allow `<pattern>` for this session** for a single command, or **Choose commands for this session…** for several. The second option opens a checkbox list of patterns: allow all, apply the selected ones, or allow only the exact request.
- **Allow exact request for this session**
- **Deny** (Esc also denies)

Session grants are shared by the main session and all of its subagents. They are forgotten when the session ends. A main session without a UI (print mode) keeps its own grants and denies anything that needs a prompt. Subagent prompts name the asking agent, e.g. "Subagent 0-Explore: Allow bash?".

## Requirements

- **omp 19.x.** Types come from the `@oh-my-pi/pi-coding-agent` devDependency (`latest`, recorded in `bun.lock`). Run `bun update @oh-my-pi/pi-coding-agent` after upgrading omp so typecheck matches; the running gate always uses omp's own copy. It imports a few internal omp modules (the session's settings, `debug`'s read-only actions); if an update moves them, the gate still loads and falls back to the 30s timeout and asking on every `debug` action.
- **Dependencies:** run `bun install` in this directory. The runtime dependencies are `web-tree-sitter`, `tree-sitter-bash`, and `zod`.
- **Subagent prompt timeout.** omp stops any `tool_call` handler after `extensionHandlers.toolCallTimeoutMs` (default 30s).
  - In the main session this doesn't matter: the clock pauses while a dialog is open, so you can take as long as you need.
  - A subagent has no UI of its own. Its prompts appear on the main session's screen, and nothing pauses the subagent's clock.
  - The gate therefore stops waiting 5s before the limit and blocks the call with "wait for the user to answer the permission prompt, then rerun". Your answer is still recorded for the retry.
  - To give yourself more time, raise the limit in `~/.config/omp/agent/config.yml` (a project's `.omp/config.yml` overrides it):

    ```yaml
    extensionHandlers:
      toolCallTimeoutMs: 3600000
    ```

    This limit applies to every extension's `tool_call` handler, so a hung handler now takes up to an hour to fail.

## Configuration

`~/.config/omp/agent/permission-gate.json` is created with defaults on first run and validated against `config.schema.json`. Unknown keys are rejected.

| key | purpose |
|---|---|
| `defaultLevel` | Level each session starts at |
| `profiles.{low,medium,high}.allowlist` / `denylist` | Command patterns per level. Allowlist entries allow; denylist entries ask. Higher levels include lower levels' allowlists. |
| `commandBlocklist` | Command patterns blocked at every level |
| `paths.denylist` / `allowlist` | Sensitive paths that always block, and exceptions to them (e.g. `.env.example`) |
| `paths.externalDirectory` | `allow` / `ask` / `deny` for paths outside the working directory. `ask` becomes `allow` at `high`. |
| `paths.externalAllowlist` / `externalReadAllowlist` | Outside paths that are allowed (read-only commands only, for the second) |
| `pty` | `allow` / `ask` / `deny` for PTY execution. `ask` becomes `allow` at `high`. |

In patterns, `*` matches anything, and `cmd *` also matches `cmd` alone.

## Development

```sh
bun install
bun test
bun run typecheck
```
