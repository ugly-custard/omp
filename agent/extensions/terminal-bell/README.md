# OMP Terminal Bell

A standalone OMP extension that ports the notification behavior from `~/.opencode/plugin/terminal-bell` without embedding audio playback in `bash-policy`.

## Behavior

| OMP signal | Config key | Default sound |
|---|---|---|
| A visible agent run settles successfully | `agent.complete` | `complete.oga` |
| A visible agent run ends with an error | `agent.error` | `message.oga` |
| permission-gate or OMP's native tool approval opens a prompt | `approval.requested` | `minecraft_item_drop.mp3` |
| The agent opens a blocking question with the ask tool, or plan mode opens the plan review | `input.requested` | `minecraft_item_drop.mp3` |

Completion uses OMP's `agent_end` event because it runs after the main-session stop hooks and exposes `willContinue`. Automatic continuations do not ring early. Aborted runs and headless subagents are intentionally silent.

Approvals ring from two sources: a process event emitted by the `permission-gate` extension (`agent/extensions/permission-gate`, which gates `bash`, `edit`, `write`, `ast_edit`, `eval`, `debug`, and `vibe_*`) immediately before it opens its selector, and OMP's `tool_approval_requested` event for native `tools.approvalMode`/`tools.approval` prompts (MCP and other write- or exec-tier tools the gate leaves to OMP). A bash call that trips OMP's critical-pattern check too (e.g. `rm -rf /abs/path`, `sudo rm`) shows two prompts and rings for each.

The ask tool never enters an approval path, so it rings from `tool_call`. Plan review rings from OMP's `plan_review_requested` event, because OMP silently aborts that turn and `agent_end` stays quiet.

Notifications share one debounce window. Audio playback is detached and advisory: a missing audio player never interrupts OMP. Linux uses `paplay`, macOS uses `afplay`, and Windows uses PowerShell `Media.SoundPlayer`.

## Layout

```text
terminal-bell/
├── src/
│   ├── index.ts       # OMP event bindings
│   ├── config.ts      # strict config loading and defaults
│   └── notifier.ts    # playback, terminal focus, and debounce
├── tests/
│   └── terminal-bell.test.ts
├── sounds/
├── config.json
├── config.schema.json
├── package.json
├── bun.lock
├── tsconfig.json
└── README.md
```

## Configuration

Edit `config.json`. Every key is optional: missing keys fall back to the defaults below, built-in sounds (`complete`, `input`, `error`) may override only `enabled` or `file`, and new sounds must set both. Invalid config disables the extension and logs an error. Restart OMP to pick up edits (except `/bell toggle`).

```json
{
  "$schema": "./config.schema.json",
  "enabled": true,
  "debounceMs": 500,
  "focusTerminal": false,
  "sounds": {
    "complete": { "enabled": true, "file": "complete.oga" },
    "input": { "enabled": true, "file": "minecraft_item_drop.mp3" },
    "error": { "enabled": true, "file": "message.oga" }
  },
  "events": {
    "agent.complete": "complete",
    "approval.requested": "input",
    "input.requested": "input",
    "agent.error": "error"
  }
}
```

Relative sound names resolve under `sounds/`. Absolute Unix and Windows paths are also accepted. Set `focusTerminal` to `true` to write ASCII BEL (`\x07`) after dispatching a sound.

## Slash command

The extension registers `/bell`:

- `/bell test` — play the completion sound.
- `/bell toggle` — flip `enabled` in `config.json` (preserving other keys) and apply it live, playing the completion sound when re-enabled. The file is rewritten atomically (temp file + rename); if it cannot be read or parsed, the toggle fails without changing anything.

Other arguments show usage; if config failed to load, both subcommands report the error instead of doing nothing.

## Development

```bash
bun install   # dev types come from node_modules/@oh-my-pi/pi-coding-agent
bun test
bun x tsc --noEmit
bun build src/index.ts --outdir=/tmp/omp-terminal-bell-build --target=bun
```
