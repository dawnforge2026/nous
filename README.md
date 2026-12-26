# Nous

English | [简体中文](./README.zh-CN.md)

> Local-first, BYOS (Bring Your Own Subscription), cross-platform (**macOS · Windows · Linux**) multi-machine AI Agent OS control plane.

Nous turns your laptops, workstations, and headless Linux servers into a single unified AI engineering control plane. A lightweight single-authority **Hub** coordinates persistent **Node Agents** over outbound Ed25519-authenticated WebSockets—with zero inbound ports, zero cloud relay lock-in, and defense-in-depth L0/L1/L2 security.

---

## Key Capabilities

- **Multi-Machine Star Topology**: One Hub (`node:sqlite` WAL schema v14 + 4-lane Outbox + reconnect `active_runs[]` reconciliation + `generation` fencing) orchestrates Node Agents across Linux, macOS, and Windows over outbound reverse WebSockets.
- **ACP-First Provider Runtime (5 Built-In Adapters)**: Unified `@agentclientprotocol/sdk` client supporting **Codex** (`codex-acp`), **Claude Code** (`claude-agent-acp`), **Antigravity** (`agy acp`), **Gemini CLI** (`gemini-cli`), and **OpenCode** (`opencode`), with mid-session model/effort switching, multimodal attachments, and seamless cross-provider handoff summaries.
- **First-Class Multi-Bot Workstreams**: Coordinate multi-Bot initiatives via **8 Hub MCP tools (`nous_workstream_*`)**, CLI, and Cockpit UI—featuring a single-writer shared Brief (`<= 8 KiB`), on-demand Docs (`<= 64 KiB`), staged sessions (`standard` vs `minimal` fresh-eyes review mode), cross-repo tracked Worktrees, two-hop FTS5 `trigram` search, closure synthesis, and Git cleanliness/merge-check cold archiving.
- **Structured Decision Cards & One-Shot Delayed Wakeups**:
  - **`nous_ask_decision`**: Free-form single- or multi-select Decision Cards pause a turn via `async_handoff`, surface inline in chat, the unified **Needs You** Inbox, and bound IM channels, and atomically resume the session once answered.
  - **`nous_schedule_{wakeup,list,cancel}` & `nous cron add --once --in/--at`**: Schedule exact-once delayed self-wakeups (`10s–7d` or ISO-8601 `runAt`) alongside recurring cron jobs without burning polling turns.
- **Defense-in-Depth Plan B Permissions & Cache-Safe MCP `toolGroups`**:
  - **Plan B 2-State Permissions**: Bots operate as `L0` (hard read-only) or `L1` (read/write with mandatory `L2` Owner approval on high-risk actions via synchronous ACP `session/request_permission` or Hub credential-isolated MCP-over-ACP tools), with monotonic permission narrowing on delegation and cache-weighted root token budgets (`0.1x` cached prompt weighting + clean `--allow-new-root` rotation).
  - **Cache-Safe MCP `toolGroups` Pruning**: Per-Bot tool filtering across **9 default groups** (`core`, `delegation`, `workstream`, `git`, `browser`, `computer`, `channel`, `scheduling`, `decisions`) plus privileged opt-in **`lifecycle`**—or presets (`all`, `coordinator`, `coder`, `ops-cua`, `readonly`). Effective groups are frozen at session creation in deterministic ASCII order (`listChanged: false`) to preserve LLM KV Prefix Cache hit rates.
  - **Subprocess Isolation**: Agent child processes run with stripped credentials (`env` sanitization) and OS-level sandboxing (`@anthropic-ai/sandbox-runtime`: macOS Seatbelt / Linux Bubblewrap).
- **Web CUA (6 MCP Tools) & Non-Blocking Human Takeover**:
  - Built on `vercel-labs/agent-browser` with a 1-profile multi-tab lease pool (preventing Chrome `SingletonLock` collisions), Chinese IME `insert_text`, and SSO session probes—exposed to Bots via **6 Hub-controlled MCP tools** (`nous_browser_open`, `nous_browser_act`, `nous_browser_inspect`, `nous_browser_sso_probe`, `nous_browser_close`, `nous_browser_request_takeover`) covering **23 structured actions**, with mandatory `L2` Owner approval on file `upload` and remote dependency sync via `nous nodes doctor-sync`.
  - Non-blocking `async_handoff` **Human Takeover Center** separates `spectate` from `interactive` mode with an exclusive profile lock, strict end-to-end real-`ack` WebSocket streaming, and CAS + generation-fenced automatic Bot resume.
- **Native 3-OS Desktop CUA (12 Opt-In MCP Tools)**:
  - Opt-in native OS GUI control across **macOS** (`macos-ax` via `NousCuaHelper.app`), **Windows** (`windows-uia` via `nous-cua-win.exe`), and pure-Rust **Linux** (`linux-atspi` via `nous-cua-linux`), exposing **12 Hub-controlled MCP tools** (`nous_computer_*`, including `nous_computer_launch_app`) and the `nous computer` CLI.
  - Enforces OS-verified app identity policies (`allowlistApps` at `L1`, unlisted/sensitive apps gated by scoped `L2`), an immutable node-side hard-denylist (`APP_DENYLISTED`), password field redaction (`[REDACTED_PASSWORD]`) and bitmap masking, 15-minute TTL `ArtifactRef` screenshots (zero raw base64), and a non-loopback cleartext `ws://` TLS guard (`INSECURE_TRANSPORT_BLOCKED`).
- **Persistent Terminals & Git Time Machine**:
  - Combines `herdr-core` (`hc`) persistent sessions (Unix PTY & Windows ConPTY) with an automatic built-in zero-dependency interactive PTY fallback over bidirectional `/ws/pty/:nodeId/:name`.
  - Per-turn Hidden Git Refs (`refs/agentos/checkpoints/...`) captured via an isolated temporary `GIT_INDEX_FILE` (zero staging-area pollution) enable live `working_tree` / `staged` / `vs_base` diffs, per-turn diffs, and atomic `Edit from here` rollbacks—including non-worktree and `--chat-only` rollbacks.
- **Cross-Platform Detached Self-Lifecycle (Anti-Brick Upgrade & Restart)**:
  - `nous lifecycle upgrade|restart|status --detached` and privileged opt-in `L2`-gated `nous_lifecycle_manage` perform detached restarts/upgrades across Linux (`systemd-run --user`), macOS, and Windows with online SQLite `.backup()`, strict `SHA256SUMS.txt` verification, a 30-second health watchdog with automatic anti-brick rollback, and durable `pending_lifecycle_reports` post-restart session resume.
- **Pluggable IM Channels & Four-Layer Knowledge**:
  - Channel-agnostic `ChannelGateway` with hard `isOwner` guards and built-in adapters for **Feishu** (`WSClient` + Card 2.0), **Telegram** (`grammY` + Forum Topics + Inline Keyboards), **Webhook** (HMAC-SHA256), and **Web PWA / Tauri v2**.
  - Anti-entropy four-layer knowledge (`SOUL.md`, `INVARIANTS.md` capped at ≤30 rules / ≤2 KB, `agentskills.io` progressive skills, SQLite FTS5 `trigram` bilingual Chinese + code search) with isolated Git-backed self-distillation.
- **Web PWA & ~3 MB Tauri v2 Desktop Cockpit (~4s Web-Bundle Hot-Reload)**:
  - Shared React 19 + Vite Cockpit featuring Sessions (with continuous rollover stream and strictly sandboxed zero-network Inline Visuals), unified **Needs You** Inbox, Workstreams, cross-host multi-Bot collaboration graph + 3-layer Token FinOps Sankey, read-only Repo File Browser, Time Machine, `xterm.js` Live Terminal, Browser Takeover, and direct-SQLite Native Observatory.
  - Wrapped in a ~3 MB native Tauri v2 thin shell with **~4s SHA-256-verified Hub Web-Bundle hot-reload** (`nous-app://`, 10s boot-confirm auto-rollback watchdog, tray safe-mode reset), OS native credential store (Keychain / Credential Manager / Secret Service), system tray status lamp, and native local absolute-path drag-and-drop.
- **100% Physically Isolated Dual Instances (`work` / `home`)**: Separate SQLite DBs, Artifact Stores, Knowledge Git repos, Ed25519 keys, Chrome profiles, `0600` credential files, Desktop CUA `allowlistApps`, and Hub ports with automated isolation validation.

---

## Architecture Overview

```text
┌─────────────────────────────────────────────────────────────────────────────┐
│ Clients & Channels                                                          │
│ Web PWA · Tauri v2 (~4s Hot-Reload) · CLI · Feishu · Telegram · Webhook     │
└──────────────────────────────────────┬──────────────────────────────────────┘
                                       │ REST / WS (/ws/ui, /ws/pty, /ws/browser)
                                       ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ Hub Control Plane (Single Source of Truth · Node 22 SQLite WAL v14)         │
│ Orchestrator · Workstreams · Decisions · 4-Lane Outbox · Reconciler · FTS5  │
│ Controlled MCP (toolGroups) · ChannelGateway · Knowledge Git · Lifecycle    │
└──────────────────────────────────────┬──────────────────────────────────────┘
                                       │ Outbound Ed25519 Reverse WS
            ┌──────────────────────────┼──────────────────────────┐
            ▼                          ▼                          ▼
┌───────────────────────┐  ┌───────────────────────┐  ┌───────────────────────┐
│ Linux Node Agent      │  │ macOS Node Agent      │  │ Windows Node Agent    │
│ ACP · PTY (hc / auto) │  │ ACP · PTY (hc / auto) │  │ ACP · PTY (hc / auto) │
│ Web CUA · linux-atspi │  │ Web CUA · macos-ax    │  │ Web CUA · windows-uia │
│ bwrap · Git Refs      │  │ Seatbelt · APFS       │  │ ConPTY · longpaths    │
└───────────────────────┘  └───────────────────────┘  └───────────────────────┘
```

---

## Quick Start

### 1. Desktop Installers (Recommended for Cockpit UI)

Download prebuilt, `SHA256SUMS.txt`-verified installers from [GitHub Releases](https://github.com/dawnforge2026/nous/releases):
- **macOS**: `Nous_*_aarch64.dmg` (Apple Silicon) / `Nous_*_x64.dmg` (Intel)
- **Windows**: `Nous_*_x64-setup.exe` (NSIS) / `Nous_*_x64_en-US.msi` (WiX)
- **Linux**: `Nous_*_amd64.deb` / `Nous_*_amd64.AppImage`

Once connected to a Hub, the Tauri v2 desktop shell can hot-reload updated Cockpit UI bundles straight from the Hub (`nous-app://`) in seconds without reinstalling the desktop binary, and running Hubs/Nodes can self-upgrade via `nous lifecycle upgrade --from-release <vX.Y.Z> --detached`.

### 2. Run Hub, Node Agent & CLI from Source

**Prerequisites**: Node.js `>= 22.12.0`, `pnpm` `12.x`, Git. (Rust/Swift toolchains are only required if building the Tauri v2 desktop shell or native Desktop CUA helpers.)

```bash
git clone https://github.com/dawnforge2026/nous.git
cd nous
pnpm install
pnpm build

# Verify local node dependencies against binary-manifest.json (SHA-256 locked)
node apps/cli/dist/index.js doctor --json
node apps/cli/dist/index.js doctor --sync --dry-run --json

# Initialize and verify 100% physically isolated work & home profiles
node apps/cli/dist/index.js profile init --profile work --json
node apps/cli/dist/index.js profile init --profile home --json
node apps/cli/dist/index.js profile validate --profiles work,home --json

# Start single-machine Hub + local Node Agent + Web PWA Cockpit
node apps/cli/dist/index.js all-in-one --profile home --web-dist apps/web/dist
```

For production background service setup across Linux (`systemd --user`), macOS (`LaunchAgent Aqua`), and Windows (Task Scheduler `InteractiveToken` & `bootstrap-nous-node.ps1`), plus detached self-lifecycle upgrades, see [deploy/README.md](./deploy/README.md).

### 3. Connect External AI Agents (Claude Code · Codex · Antigravity · Cursor)

Nous ships a single mainstream `agentskills.io` entrypoint skill ([`skills/nous/SKILL.md`](./skills/nous/SKILL.md), ~50 tokens always-loaded) with zero-overhead on-demand sub-references (`references/{browser,computer,pty,timemachine,ops}.md`):

```bash
# Install the single `nous` skill into Claude Code, Codex, Antigravity, Cursor, and .agents/skills
node apps/cli/dist/index.js skills install --target all --json

# Or inspect available commands / schema / references directly
node apps/cli/dist/index.js schema
node apps/cli/dist/index.js skills get nous
```

---

## Repository Structure

| Path | Package / Role |
| :--- | :--- |
| [`packages/protocol`](./packages/protocol) | Shared Zod v4 contracts (WS RPC, Canonical Events, Plan B Policy & `toolGroups`, Workstreams, Decisions, Web & Desktop CUA, Lifecycle, Channel, Knowledge, Observatory, Profiles) |
| [`packages/core-engine`](./packages/core-engine) | Platform-agnostic Hub core: SQLite WAL (schema v14, 22 tables + 3 FTS5 `trigram` indexes covering sessions, bots, projects, workstreams & docs, delegation batches, pending child reports, browser takeovers/profiles, structured decision requests, one-shot/recurring cron wakeups, and durable self-lifecycle reports), EventSink, 4-lane Outbox, Reconciler, ArtifactStore, Observatory |
| [`packages/provider-acp`](./packages/provider-acp) | Unified ACP client adapter (`@agentclientprotocol/sdk`) for Codex, Claude Code, Antigravity, Gemini CLI & OpenCode, env credential stripping, L2 approval bridge, MCP-over-ACP |
| [`packages/git-workspace`](./packages/git-workspace) | Cross-platform Git worktrees (APFS CoW / Linux reflink / Windows `longpaths`), live `working_tree`/`staged`/`vs_base` diffs, and isolated-index Hidden Git Refs |
| [`packages/node-runtimes`](./packages/node-runtimes) | Cross-platform process-tree termination, `hostExec`, `herdr-core` + built-in interactive PTY fallback, `agent-browser` bridge, Desktop CUA runner, `srt` sandbox, `doctor --sync`, detached self-lifecycle supervisor |
| [`packages/knowledge`](./packages/knowledge) | Four-layer knowledge repository (`SOUL.md`, `INVARIANTS.md`, `agentskills.io` skills, friction distillation, Git commit/revert) |
| [`packages/channel-sdk`](./packages/channel-sdk) | Platform-agnostic `ChannelGateway`, `isOwner` guard, code-fence-aware chunker, offline contract test helpers |
| [`packages/channel-feishu`](./packages/channel-feishu) | Feishu/Lark adapter (`@larksuiteoapi/node-sdk` outbound `WSClient` + Card 2.0) |
| [`packages/channel-telegram`](./packages/channel-telegram) | Telegram adapter (`grammY` Long Polling + Forum Topics + Inline Keyboards) |
| [`packages/channel-webhook`](./packages/channel-webhook) | HMAC-SHA256 verified Webhook ingress adapter |
| [`native/`](./native) | Opt-in native 3-OS Desktop CUA helpers: macOS Swift `NousCuaHelper.app` (`native/nous-cua-macos`), Windows UIA `nous-cua-win` (`native/nous-cua-win`), pure-Rust Linux AT-SPI `nous-cua-linux` (`native/nous-cua-linux`) |
| [`apps/hub`](./apps/hub) | Central Hub server (Hono REST + Ed25519 WS Gateway + `/ws/ui` + `/ws/pty` + `/ws/browser` real-ack proxy + `toolGroups`-pruned Controlled MCP Gateway + Web-Bundle manifest/file server + PWA hosting) |
| [`apps/node-agent`](./apps/node-agent) | Execution node daemon (outbound Ed25519 WS, capability probing, ACP/PTY/Browser/Desktop CUA/Worktree/File-Browser RPCs, remote `doctor-sync`) |
| [`apps/cli`](./apps/cli) | Machine-readable `--json` CLI covering 100% of Hub APIs (`workstreams`, `decisions`, `inbox`, `browser`, `computer`, `lifecycle`, `timemachine`, `cron`, `doctor --sync`, profile isolation, deploy rendering, skill installer) |
| [`apps/web`](./apps/web) | Responsive React 19 + Vite PWA Cockpit (Sessions + continuous rollover stream + Inline Visuals, Needs You Inbox, Workstreams, Collaboration Graph & 3-layer Token FinOps Sankey, Repo File Browser, Time Machine, Live Terminal, Browser Takeover, Observatory) |
| [`apps/desktop-tauri`](./apps/desktop-tauri) | ~3 MB Tauri v2 thin desktop shell (`nous-app://` SHA-256-verified Hub Web-Bundle hot-reload with 10s boot watchdog, OS native credential store, tray status lamp & safe-mode reset, profile switcher, native absolute-path drag-and-drop) |
| [`skills/`](./skills) | Generic platform skills (`skills/nous/` single external CLI skill + 5 on-demand `references/*.md` + internal `bot-architect` and `skill-distiller` meta-skills) |
| [`deploy/`](./deploy) | Physically isolated `work`/`home` profile examples, 3-OS production daemon templates, and Windows onboarding bootstrap (`bootstrap-nous-node.ps1`) |
| [`docs/external-client-integration.md`](./docs/external-client-integration.md) | REST + `/ws/ui` Bearer Token integration guide for external services and multi-channel routing |
| [`docs/design/`](./docs/design) | System architecture specification, benchmarking analysis, and ADRs |

---

## Development & Verification

```bash
# Build, typecheck, and run all TypeScript unit + E2E tests
pnpm build && pnpm typecheck && pnpm test

# Compile and run Tauri v2 Rust unit tests
pnpm test:rust

# Run targeted package tests during iteration
pnpm --filter @nous/core-engine test
pnpm --filter @nous/cli test
```

- **AI Coding Agents (Claude Code, Codex, Antigravity, Cursor)**: read [`AGENTS.md`](./AGENTS.md) (and [`CLAUDE.md`](./CLAUDE.md)) before making changes.
- **Human Contributors**: see [`CONTRIBUTING.md`](./CONTRIBUTING.md) for architecture guidelines, adding channels/providers, and release workflows.

---

## License

Licensed under the [Apache License, Version 2.0](./LICENSE).
