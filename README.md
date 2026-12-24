# ALLMIND

Codex-style CLI coding agent powered by the [`flux-mind`](https://github.com/RasakiSSS/flux-mind) v2.1.0 elastic-fiber microkernel.

Built with zero extra runtime dependencies beyond `flux-mind`, ALLMIND combines concurrent elastic fibers, real-time mid-flight steering, and Epoch-guarded writes with a modern agent workflow: global `~/.allmind/` configuration decoupled from target repositories, persistent workspace-scoped sessions, multi-protocol provider & reasoning-effort hot-swapping, 4-tier permissions with interactive approvals & `/undo`, and an anchored-bottom ANSI TUI.

## Highlights (v0.2.0)

- **Workspace-Aware & Persistent Sessions (`~/.allmind/`)**:
  - Automatically detects workspace root, Git branch & dirty status, and merges `~/.allmind/AGENTS.md` with project `<workspace>/AGENTS.md` and `ALLMIND.md`.
  - Auto-saves workspace-scoped sessions (`~/.allmind/sessions/<workspace>/`) including conversation/tool turns and `flux-mind` `BlackboardSerializedState` snapshots (`exportBlackboard` / `importBlackboard`).
  - Resume anytime with `allmind -c` (continue latest), `allmind -r [id]`, or `/sessions` and `/resume` inside the TUI.
- **Multi-Provider, 4 Protocols, Reasoning Effort & Streaming (`flux-mind` v2.1.0)**:
  - Native support for `openai-responses`, `openai-chat`, `anthropic`, and `gemini` protocols with `reasoningEffort` (`none` | `minimal` | `low` | `medium` | `high` | `xhigh`) and SSE streaming (`onStream`).
  - Hot-swap `/provider`, `/model`, and `/effort` live mid-session without resetting Blackboard state or archived Fiber snapshots; optional `probeModel` routes spawned child reader fibers to a lighter model.
- **4-Tier Permissions, Inline Approvals & `/undo`**:
  - `plan` (read-only exploration), `auto-edit` (default in interactive TUI: auto-applies workspace edits with undo snapshots and safe read-only shell commands, prompts for mutating shell commands), `ask` (prompts with Unified Diff preview on edits and shell), `full-auto` (default in headless `exec`, retaining `.git`, `.env`, workspace containment, and destructive-command guards).
  - Supports `"Always allow prefix in this workspace"` persisted under `~/.allmind/approvals/` and `/undo` to revert recent file writes/edits.
- **Zero-Bloat Codex-Style Interactive ANSI TUI**:
  - Scrollback-preserving bottom-anchored HUD with animated multi-fiber status bar, multi-line composer with bracketed-paste protection (pasting multi-line code never splits into separate submissions), live `/` slash-command completion, `@file` fuzzy workspace picker & context injection, colored Unified Diff cards, inline `[y]/[a]/[n]` approvals, and `/studio [port]` live Web DevTools attachment.

## Quick Start

### 1. Install & Build

```bash
npm install
npm run build
```

> `.npmrc` includes `allow-git=root` so npm 12+ can fetch the root `flux-mind` GitHub dependency without permitting transitive git packages.

### 2. Configure Credentials

Either configure providers globally in `~/.allmind/config.json` (or via `/provider set` inside the TUI), set standard environment variables (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, or `LLM_API_KEY`), or copy `.env.example` to `.env`.

### 3. Run ALLMIND

```bash
# Start interactive Codex-style TUI in the current workspace
npm run dev

# Continue the most recent session for this workspace
npm run dev -- -c

# Start in another repository with Anthropic + high reasoning effort + Studio UI
npm run dev -- --cwd /path/to/repo --provider anthropic --effort high --studio 4399

# Run a headless one-shot task (defaults to full-auto; supports --json)
npm run dev -- exec "Inspect src/ and run npm test"

# Or run the compiled binary directly
node dist/cli.js --help
```

## CLI Options

| Flag | Description |
| --- | --- |
| `exec <prompt>` / `-p, --prompt <prompt>` | Run a single headless task and exit when quiescent (`-` reads prompt from stdin) |
| `-c, --continue` | Resume the most recent saved session for the workspace |
| `-r, --resume [id]` | Resume a specific session by ID/prefix (or latest if omitted) |
| `--cwd <dir>` | Set workspace root directory |
| `--provider <name>` | Select a configured provider profile (`openai`, `openai-chat`, `anthropic`, `gemini`, `deepseek`, or custom) |
| `--protocol <protocol>` | Override protocol (`openai-chat` \| `openai-responses` \| `anthropic` \| `gemini`) |
| `--model <name>` | Override model name |
| `--effort <level>` | Set reasoning effort (`none` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh`) |
| `--mode <mode>` | Permission mode: `plan` \| `auto-edit` \| `ask` \| `full-auto` (aliases: `read-only`, `workspace-write`) |
| `--allow-outside` | Permit file paths outside the workspace root |
| `--studio [port]` | Attach `flux-mind` Studio web UI (default port: `4399`) |
| `--trace <file>` | Write `flux-mind` JSONL trace events to a file |
| `-v, --verbose` / `-q, --quiet` / `--json` | Verbose fiber traces / quiet mode / structured JSONL output in `exec` mode |

## Interactive Slash Commands

| Command | Action |
| --- | --- |
| `/help` | List available commands |
| `/workspace` | Show workspace root, Git branch/dirty count, and loaded `AGENTS.md` files |
| `/sessions` | List saved sessions for the current workspace |
| `/resume [id]` | Switch to a saved session and restore its Blackboard snapshot |
| `/rename <title>` | Rename the current session |
| `/provider [name \| set ...]` | List, switch, or add a provider profile in `~/.allmind/config.json` |
| `/model [name]` | Hot-swap the active model mid-session |
| `/effort [level]` | Hot-swap `reasoningEffort` mid-session |
| `/mode [plan\|auto-edit\|ask\|full-auto]` | Show or switch permission mode |
| `/undo` | Revert the most recent file edit or creation |
| `/diff` | Display Unified Diffs recorded in the current session |
| `/board` / `/status` | Inspect Blackboard entries or `FluxEngine` status |
| `/studio [port]` | Attach and open `flux-mind` Studio web UI |
| `/verbose` / `/stop` / `/new` / `/exit` | Toggle traces / abort active fibers & shell / start fresh session / exit |

## Testing

```bash
npm test
```

Runs `tsc -p tsconfig.build.json`, `tsc --noEmit`, and the deterministic offline test suite (`src/test-allmind.ts`) using isolated temporary `homeDir` and workspace directories.
