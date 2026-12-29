# ALLMIND

Codex-style CLI coding agent powered by the [`flux-mind`](https://github.com/RasakiSSS/flux-mind) v3.0.0 single-step thought microkernel.

Built with zero extra runtime dependencies beyond `flux-mind`, ALLMIND combines single-step peer thoughts, async tool relays, priority queue scheduling, per-turn depth budgets, and Epoch-guarded writes with a modern CLI workflow: global `~/.allmind/config.toml` configuration decoupled from target repositories, persistent workspace-scoped sessions, multi-protocol provider & `off`-default reasoning-effort switching, automatic remote model discovery when `models` is empty, 4-tier permissions with interactive approvals & `/undo`, a 4-tab pure-CLI Flux Inspector, per-node `.jsonl` `.zip` session export, and an anchored-bottom ANSI TUI.

## Highlights (v0.4.0)

- **Native `flux-mind v3.0.0` Runtime Integration**:
  - Single-step peer thoughts with async tool relays (`onResultFocus`), tiered blackboard slicing, priority queue scheduling (`high | normal | low`), per-turn depth budgets (`/depth [unlimited|quick|standard|deep|long|<n>]` & `--depth`), and single-node termination (`/kill <thoughtId>` or `K` in Inspector).
- **Pure-CLI `Flux Inspector` (`Ctrl+G` / `/inspect`) & Live Pulse HUD**:
  - Keeps 1D terminal scrollback focused on clean dialogue, tool trees, and diffs while surfacing concurrent `flux-mind` internals inside a zero-jump, height-bounded 4-tab bottom drawer (`←/→` or `Alt+1..4` to switch tabs, `↑/↓` to browse, `Enter` to drill into a node, `K` to kill a node, `Del`/`Ctrl+X` to supersede a blackboard entry, `Esc` to close):
    - **`[1 拓扑]`**: Real-time Unicode node tree (`★` mainline, `●` running, `◐` tool relay, `⏳` queued, `✓` dead, `✗` killed/error, `parentId`, `[relay]`/`[spawn]`/`[role]`, relay depth & priority).
    - **`[2 节点]`**: Selected node's `focusPrompt`, relay source/tools, `contextTags`, token/board counts, and scrollable reasoning & tool timeline.
    - **`[3 黑板]`**: Active & superseded Blackboard entries with full-content preview and interactive override (`/board supersede <id>`).
    - **`[4 遥测&能量]`**: Antigravity-style live LLM telemetry (`tok/s`, `TTFT`, KV cache hit rate, compaction waterline) paired with `flux-mind`'s `EnergyLedger` (`Ctrl+T` opens directly to this tab).
  - `/studio [port]` remains available whenever you want `flux-mind`'s built-in live Web demo without duplicating Web UI code.
- **Per-Node `.jsonl` ZIP Session Export (`/export [path]` & `allmind export [id] [-o file.zip]`)**:
  - Zero-dependency PKZIP archive writer built on Node's `node:zlib`, exporting `manifest.json` (session metadata + telemetry + node lineage graph), `main.jsonl` (dialogue, diffs, turns), `blackboard.jsonl` (write/supersede evolution + final entries), and `nodes/<NN>-<thoughtId>.jsonl` (one independent `.jsonl` per thought node with steps, reasoning, tool calls, surfaces, and transcript).

- **Clean Global TOML Config (`~/.allmind/config.toml`) & `/config` Hot-Reload**:
  - Auto-created on first run with official `openai` (`openai-responses`) and `deepseek` (`openai-chat`) presets plus clear inline comments; also supports `anthropic` and `gemini` protocols.
  - Edit anytime via `/config open` and apply live without restarting via `/config` (or `/config reload`).
  - **Codex-Style Reasoning Effort (`off` default)**: Unconfigured `reasoning_effort` defaults strictly to `off` (omitted from API requests); configure `default_reasoning_effort` or per-provider `reasoning_effort` (`off` | `low` | `medium` | `high` | `xhigh` | `max` | custom via `More reasoning...`), and unsupported models fail fast in red with no silent mutation.
  - **Persistent Selection Memory**: Switching `/provider`, `/model`, `/effort`, or `/permissions` automatically saves your selection to `~/.allmind/config.toml` so the next `allmind` launch restores it automatically.
  - **Automatic Model List Discovery**: When a provider's `models` array is empty/omitted in `config.toml`, `/model` automatically fetches available models from the provider's remote `/models` endpoint with live type-to-filter search (`Ctrl+R` refreshes); when `models = [...]` is explicitly configured, `/model` displays your curated shortlist directly.
- **Antigravity-Style Live LLM Telemetry (`Ctrl+T` / `/stats`)**:
  - Real-time compact status strip (`tok/s · TTFT · Ctx/Waterline (%) · Out`) directly in the bottom HUD.
  - Press `Ctrl+T` anytime (even mid-stream) to toggle the live 2-section telemetry card showing current generation (`流式 tok/s`, `端到端 tok/s`, `TTFT`, `当前上下文 + KV 缓存命中率`, `思考链/正文输出量`, `本轮合计`) and cumulative session totals (`压缩水位线`, `累计输入与缓存命中率`, `累计输出量`), persisted across sessions.
- **Refined Terminal HCI & Interactive Pickers**:
  - Opening `ALLMIND` ASCII banner, clear visual turn hierarchy (`❯` user turns, tree-indented `├─`/`└─` tool logs, ANSI Markdown headings/code blocks, red/green Unified Diff cards), and zero-jump scrollback rendering.
  - Inline arrow-key HUD selectors for `/permissions` (`/mode`), `/effort`, `/provider` (with paste-enabled wizard supporting direct API keys or env vars), `/model` (searchable), and `/resume`.
- **Workspace-Aware Sessions & 4-Tier Permissions**:
  - Auto-detects Git root/branch/dirty status, merges `~/.allmind/AGENTS.md` with `<workspace>/AGENTS.md` and `ALLMIND.md`, and saves sessions + `flux-mind` Blackboard snapshots under `~/.allmind/sessions/` (`allmind -c`, `allmind -r [id]`).
  - Modes (aligned with Codex / DSH): `read-only` (read-only + safe read-only shell commands), `ask` (confirm every file edit and shell command), `workspace-write` (default: auto-edit & routine commands inside workspace, prompt on high-risk or outside-workspace commands), `full-access` (unrestricted inside and outside workspace).

## Quick Start

### 1. Install & Build

```bash
npm install
npm run build
# Optional: expose `allmind` globally on PATH
npm link
```

> `.npmrc` includes `allow-git=root` so npm 12+ can fetch the root `flux-mind` GitHub dependency without permitting transitive git packages.

### 2. Configure `~/.allmind/config.toml`

Run `allmind` once (or `/config open` inside the TUI) to generate `~/.allmind/config.toml`:

```toml
default_provider = "openai"
default_mode = "workspace-write"
# default_model = "gpt-5-codex"
# default_reasoning_effort = "off" # off | low | medium | high | xhigh | max

[providers.openai]
protocol = "openai-responses"
base_url = "https://api.openai.com/v1"
api_key_env = "OPENAI_API_KEY" # or set api_key = "sk-..." directly
default_model = "gpt-5-codex"
# models = ["gpt-5-codex", "gpt-5"] # Leave omitted/empty to auto-fetch from /models

[providers.deepseek]
protocol = "openai-chat"
base_url = "https://api.deepseek.com/v1"
api_key_env = "DEEPSEEK_API_KEY"
default_model = "deepseek-chat"
```

### 3. Run ALLMIND

```bash
allmind                                  # Interactive TUI in current workspace
allmind -c                               # Continue latest workspace session
allmind --provider deepseek              # Launch with DeepSeek preset
allmind exec "Inspect src/ and run tests" # Headless one-shot execution
allmind export -o session.zip            # Export latest workspace session as node-split .zip
```

## Key Shortcuts & Slash Commands

- **Shortcuts**: `Enter` send / smart-complete · `Alt+Enter` or `\` newline · `Tab` complete `/` or `@file` · `Ctrl+G` toggle 4-tab Flux Inspector (`←/→` tabs, `↑/↓` select, `Enter` inspect node, `K` kill node, `Del`/`Ctrl+X` supersede board entry) · `Ctrl+T` toggle Telemetry & Energy tab · `Ctrl+R` refresh remote models in `/model` · `Ctrl+C` stop / clear / exit
- **Config & Models**: `/config [reload|open|path]`, `/provider`, `/model [name|list|refresh]`, `/models [refresh]`, `/effort [off|low|medium|high|xhigh|max|<custom>]`, `/depth [unlimited|quick|standard|deep|long|<n>]`
- **Inspector, Control & Export**: `/inspect [topo|node|board|stats]`, `/kill <thoughtId> [reason]`, `/board [json|supersede <id>]`, `/stats [live]`, `/context [tokens]`, `/export [path]`
- **Workspace & Session**: `/workspace`, `/sessions`, `/resume [id]`, `/rename <title>`, `/permissions` (`/mode`), `/undo`, `/diff`, `/status`, `/studio [port]`, `/verbose`, `/stop`, `/new`, `/exit`

## Testing

```bash
npm test
```

Runs `tsc -p tsconfig.build.json`, `tsc --noEmit`, and the deterministic offline test suite (`src/test-allmind.ts`) using isolated temporary `homeDir` and workspace directories.
