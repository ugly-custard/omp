# omp

My config for [omp](https://github.com/can1357/oh-my-pi), the oh-my-pi coding harness. Lives at `~/.config/omp`.

My desktop dotfiles are at [ugly-custard/dots](https://github.com/ugly-custard/dots), my nvim config at [ugly-custard/nvim](https://github.com/ugly-custard/nvim).

## Layout

| Path | What |
|---|---|
| `agent/config.yml` | settings: models per role, thinking level, status line, tools |
| `agent/models.yml` | extra providers and models |
| `agent/mcp.json` | MCP servers |
| `agent/lsp.json` | language server overrides |
| `agent/permission-gate.json` | policy for the permission-gate extension |
| `agent/AGENTS.md` | instructions loaded into every session |
| `agent/rules/` | rules loaded when their topic comes up |
| `agent/skills/` | skills, from [emilkowalski/skill](https://github.com/emilkowalski/skill) and [mattpocock/skills](https://github.com/mattpocock/skills), plus REA's |
| `agent/extensions/` | local extensions, below |

### Extensions

- `permission-gate/`: checks every shell, edit and code-running tool call against an autonomy level and a policy file; allows, blocks, or asks. Has its own [README](agent/extensions/permission-gate/README.md).
- `undo-redo/`: snapshots files the agent touches, so a turn can be undone and redone.
- `terminal-bell/`: plays a sound when a run finishes, errors, or needs input.
- `rtk.ts`: rewrites shell commands through [rtk](https://github.com/rtk-ai/rtk) to save tokens.
- `opencode-zen.ts`: OpenCode Zen's free tier as an omp provider.

## Setup

```sh
git clone https://github.com/ugly-custard/omp ~/.config/omp
cd ~/.config/omp/agent/extensions
for d in permission-gate terminal-bell undo-redo; do (cd "$d" && bun install); done
```

omp reads the config dir from the environment, so export these (e.g. in `~/.zshenv`):

```sh
export PI_CONFIG_DIR=.config/omp
export PI_CODING_AGENT_DIR="$HOME/.config/omp/agent"
```

### REA

[REA](https://github.com/morluto/rea) is registered in `mcp.json`; needs a local Ghidra and JDK — point `GHIDRA_INSTALL_DIR`/`JAVA_HOME` in its `env` at yours. Doctor's `config_drift` on the pinned-`npx` registration is expected; ignore it.

Upgrade: bump the pin in `mcp.json` and refresh the vendored skill from the same release, together.

### Secrets

None are in the repo. Every credential is a `${VAR}` reference or an env var name, resolved from your environment when omp starts:

- providers in `models.yml`: `LAYA_API_KEY`, `ORCAROUTER_API_KEY`, `SECRETS_TO_AI_API_KEY`
- MCP servers in `mcp.json`: `STITCH_API_KEY`, `PROD_MONGODB_URI`, `CLICKHOUSE_*`

Servers and providers whose variables are unset just fail to start; disable the ones you don't use.

## Not tracked

Sessions, history, caches, databases, logs and `node_modules` are ignored (see `.gitignore`). Some extensions stay local and untracked on purpose.
