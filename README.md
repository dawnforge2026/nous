# Nous

English | [简体中文](./README.zh-CN.md)

> Local-first, BYOS (Bring Your Own Subscription), cross-platform (**macOS · Windows · Linux**) multi-machine AI Agent OS control plane.

Nous turns your laptops, workstations, and headless Linux servers into a single unified AI engineering control plane. A lightweight single-authority **Hub** coordinates persistent **Node Agents** over outbound Ed25519-authenticated WebSockets—with zero inbound ports, zero cloud relay lock-in, and defense-in-depth L0/L1/L2 security.

---

## Key Capabilities

- **Multi-Machine Star Topology**: One Hub (`node:sqlite` WAL + 4-lane Outbox + reconnect `active_runs[]` reconciliation + `generation` fencing) orchestrates Node Agents across Linux, macOS, and Windows over outbound reverse WebSockets.
- **ACP-First Provider Runtime**: Unified `@agentclientprotocol/sdk` adapter supporting `agy acp`, `@agentclientprotocol/codex-acp`, `@agentclientprotocol/claude-agent-acp`, mid-session model/effort switching, and cross-provider handoff summaries.
- **Defense-in-Depth L0 / L1 / L2 Security**:
  - Agent child processes run with stripped credentials (`env` sanitization) and OS-level sandboxing (`@anthropic-ai/sandbox-runtime`: macOS Seatbelt / Linux Bubblewrap).
  - High-risk actions pause synchronously via ACP `session/request_permission` or Hub credential-isolated MCP-over-ACP tools until approved by the owner.
- **Remote Browser Engine & Human Takeover**: Built on `vercel-labs/agent-browser` with a 1-profile multi-tab lease pool (preventing Chrome `SingletonLock` collisions), strict end-to-end real-`ack` WebSocket streaming, Chinese IME `insert_text`, and SSO session health probes.
- **Persistent Terminals & Git Time Machine**:
  - `herdr-core` (`hc`) keeps dev servers and watchers alive across Hub restarts on Unix PTY and Windows ConPTY.
  - Per-turn Hidden Git Refs (`refs/agentos/checkpoints/...`) captured via an isolated temporary `GIT_INDEX_FILE` (zero staging-area pollution) enable unified turn diffs and atomic `Edit from here` rollbacks.
- **Pluggable IM Channels & Four-Layer Knowledge**:
  - Channel-agnostic `ChannelGateway` with hard `isOwner` guards and built-in adapters for **Feishu** (`WSClient` + Card 2.0), **Telegram** (`grammY` + Forum Topics + Inline Keyboards), **Webhook** (HMAC-SHA256), and **Web PWA / Tauri v2**.
  - Anti-entropy four-layer knowledge (`SOUL.md`, `INVARIANTS.md` capped at ≤30 rules / ≤2 KB, `agentskills.io` progressive skills, SQLite FTS5 `trigram` bilingual Chinese + code search) with isolated Git-backed self-distillation.
- **Web PWA & ~3 MB Tauri v2 Desktop Cockpit**: Shared React 19 + Vite frontend delivering Sessions (with strictly sandboxed zero-network Inline Visuals), Time Machine, `xterm.js` Live Terminal, Browser Takeover, and direct-SQLite Native Observatory, wrapped in a native Tauri v2 shell with system tray status lamp and true local absolute-path drag-and-drop.
- **100% Physically Isolated Dual Instances (`work` / `home`)**: Separate SQLite DBs, Artifact Stores, Knowledge Git repos, Ed25519 keys, Chrome profiles, `0600` credential files, and Hub ports with automated isolation validation.

---

## Architecture Overview

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ Clients & Channels                                                      │
│ Web PWA · Tauri v2 Desktop (macOS/Win/Linux) · CLI · Feishu · Telegram  │
└────────────────────────────────────┬────────────────────────────────────┘
                                     │ REST / WS (/ws/ui, /ws/browser) / Envelope
                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Hub Control Plane (Single Source of Truth · Node 22 SQLite WAL)         │
│ Orchestrator · 4-Lane Outbox · Reconciler · L2 Controlled MCP · FTS5    │
│ ChannelGateway · Knowledge Git Repo · Artifact Store · Cron · Observatory│
└────────────────────────────────────┬────────────────────────────────────┘
                                     │ Outbound Ed25519 Reverse WS
          ┌──────────────────────────┼──────────────────────────┐
          ▼                          ▼                          ▼
┌───────────────────┐      ┌───────────────────┐      ┌───────────────────┐
│ Linux Node Agent  │      │ macOS Node Agent  │      │ Windows Node Agent│
│ ACP · herdr-core  │      │ ACP · herdr-core  │      │ ACP · herdr-core  │
│ agent-browser     │      │ agent-browser     │      │ agent-browser     │
│ bwrap · Git Refs  │      │ Seatbelt · APFS   │      │ ConPTY · longpaths│
└───────────────────┘      └───────────────────┘      └───────────────────┘
```

---

## Quick Start

### 1. Desktop Installers (Recommended for Cockpit UI)

Download prebuilt, SHA-256 checksummed installers from [GitHub Releases](https://github.com/dawnforge2026/nous/releases):
- **macOS**: `Nous_*_aarch64.dmg` (Apple Silicon) / `Nous_*_x64.dmg` (Intel)
- **Windows**: `Nous_*_x64-setup.exe` (NSIS) / `Nous_*_x64_en-US.msi` (WiX)
- **Linux**: `Nous_*_amd64.deb` / `Nous_*_amd64.AppImage`

### 2. Run Hub, Node Agent & CLI from Source

**Prerequisites**: Node.js `>= 22.12.0`, `pnpm` `12.x`, Git. (Rust toolchain is only required if building the Tauri desktop shell.)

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

For production background service setup across Linux (`systemd --user`), macOS (`LaunchAgent Aqua`), and Windows (Task Scheduler `InteractiveToken`), see [deploy/README.md](./deploy/README.md).

### 3. Connect External AI Agents (Claude Code · Codex · Antigravity · Cursor)

Nous ships a single mainstream `agentskills.io` entrypoint skill ([`skills/nous/SKILL.md`](./skills/nous/SKILL.md), ~50 tokens always-loaded) with zero-overhead on-demand sub-references (`references/{browser,pty,timemachine,ops}.md`):

```bash
# Install the single `nous` skill into Claude Code, Codex, Antigravity, Cursor, and .agents/skills
node apps/cli/dist/index.js skills install --target all --json

# Or inspect available commands / schema directly
node apps/cli/dist/index.js schema
node apps/cli/dist/index.js skills get nous
```

---

## Repository Structure

| Path | Package / Role |
| :--- | :--- |
| [`packages/protocol`](./packages/protocol) | Shared Zod v4 contracts (WS RPC, Canonical Events, Policy, Channel, Knowledge, Browser, Observatory, Profiles) |
| [`packages/core-engine`](./packages/core-engine) | Platform-agnostic Hub core: SQLite WAL (13 tables), EventSink, 4-lane Outbox, Reconciler, FTS5 `trigram`, ArtifactStore, Cron, Observatory |
| [`packages/provider-acp`](./packages/provider-acp) | Unified ACP client adapter (`@agentclientprotocol/sdk`), env credential stripping, L2 approval bridge, MCP-over-ACP |
| [`packages/git-workspace`](./packages/git-workspace) | Cross-platform Git worktrees (APFS CoW / Linux reflink / Windows `longpaths`) and isolated-index Hidden Git Refs |
| [`packages/node-runtimes`](./packages/node-runtimes) | Cross-platform process-tree termination, `hostExec`, `herdr-core` PTY bridge, `agent-browser` bridge, `srt` sandbox, `doctor --sync` |
| [`packages/knowledge`](./packages/knowledge) | Four-layer knowledge repository (`SOUL.md`, `INVARIANTS.md`, `agentskills.io` skills, friction distillation, Git commit/revert) |
| [`packages/channel-sdk`](./packages/channel-sdk) | Platform-agnostic `ChannelGateway`, `isOwner` guard, code-fence-aware chunker, offline contract test helpers |
| [`packages/channel-feishu`](./packages/channel-feishu) | Feishu/Lark adapter (`@larksuiteoapi/node-sdk` outbound `WSClient` + Card 2.0) |
| [`packages/channel-telegram`](./packages/channel-telegram) | Telegram adapter (`grammY` Long Polling + Forum Topics + Inline Keyboards) |
| [`packages/channel-webhook`](./packages/channel-webhook) | HMAC-SHA256 verified Webhook ingress adapter |
| [`apps/hub`](./apps/hub) | Central Hub server (Hono REST + Ed25519 WS Gateway + `/ws/ui` + `/ws/browser` real-ack proxy + L2 MCP Gateway + PWA hosting) |
| [`apps/node-agent`](./apps/node-agent) | Execution node daemon (outbound Ed25519 WS, capability probing, ACP/PTY/Browser/Worktree RPCs) |
| [`apps/cli`](./apps/cli) | Machine-readable `--json` CLI covering 100% of Hub APIs, `doctor --sync`, profile isolation, deploy rendering, and skill installer |
| [`apps/web`](./apps/web) | Responsive React 19 + Vite PWA cockpit (Sessions + Inline Visuals, Time Machine, Terminal, Browser Takeover, Observatory) |
| [`apps/desktop-tauri`](./apps/desktop-tauri) | Tauri v2 thin desktop shell wrapping `apps/web/dist` (tray status lamp, profile switcher, native absolute-path drag-and-drop) |
| [`skills/`](./skills) | Generic platform skills (`skills/nous/` single external CLI skill + internal `bot-architect` and `skill-distiller` meta-skills) |
| [`deploy/`](./deploy) | Physically isolated `work`/`home` profile examples and 3-OS production daemon templates |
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
