# Nous

English | [简体中文](./README.zh-CN.md)

> Local-first, BYOS (Bring Your Own Subscription), cross-platform (**macOS · Windows · Linux**) multi-machine AI Agent OS control plane.

Nous turns your laptops, workstations, and headless Linux servers into a single unified AI engineering control plane. A lightweight single-authority **Hub** coordinates persistent **Node Agents** over outbound Ed25519-authenticated WebSockets—with zero inbound ports, optional self-hosted E2EE Blind Relay, and canonical 4-mode `SessionPermissionMode` security.

---

## Key Capabilities

- **Multi-Machine Star Topology & E2EE Blind Relay**: One Hub (`node:sqlite` WAL `SCHEMA_VERSION = 46`, 53 tables + 4 FTS5 `trigram` indexes + 4-lane Outbox + reconnect `active_runs[]` reconciliation + `generation` fencing) orchestrates Node Agents across Linux, macOS, and Windows over outbound reverse WebSockets, with optional self-hosted E2EE Blind Relay (`@nous/cloud-relay`) for remote mobile/cross-Hub connectivity.
- **ACP-First Provider Runtime (4 First-Class Providers)**: Unified `@agentclientprotocol/sdk` client supporting **Antigravity** (`agy-acp`), **Codex** (`codex-acp`), **Claude Code** (`claude-acp`), and optional embedded **Pi** (`pi-acp` via `@nous/provider-pi-acp`), with warm ACP process pooling, native slash commands/modes/configOptions, mid-session model/effort switching, multimodal attachments, and seamless cross-provider handoff summaries.
- **First-Class Multi-Bot Workstreams**: Coordinate multi-Bot initiatives via **8 Hub MCP tools (`nous_workstream_*`)**, CLI, and Cockpit UI—featuring a single-writer shared Brief (`<= 8 KiB`), on-demand Docs (`<= 64 KiB`), staged sessions (`standard` vs `minimal` fresh-eyes review mode), cross-repo tracked Worktrees, two-hop FTS5 `trigram` search, closure synthesis, and Git cleanliness/merge-check cold archiving.
- **Structured Decision Cards & One-Shot Delayed Wakeups**:
  - **`nous_ask_decision`**: Free-form single- or multi-select Decision Cards pause a turn via `async_handoff`, surface inline in chat, the unified **Needs You** Inbox, and bound IM channels, and atomically resume the session once answered.
  - **`nous_schedule_{wakeup,list,cancel}` & `nous cron add --once --in/--at`**: Schedule exact-once delayed self-wakeups (`10s–7d` or ISO-8601 `runAt`) alongside recurring cron jobs without burning polling turns.
- **Canonical 4-Mode `SessionPermissionMode` & Cache-Safe MCP `toolGroups`**:
  - **4 Harness-Aligned Modes (`SessionPermissionMode`)**: Sessions use `full_access` (Owner default), `auto_edit`, `ask`, or `read_only`, strictly orthogonal to `/plan`, with monotonic narrowing on delegations and SideChats, irreversible `read_only` locking for non-owner IM guests, 3 immutable Hub redlines (outbound IM `nous_channel_send`, protected devices/credential/2FA/Keychain/upload denylists, and explicit MCP-only Lifecycle Guard Hooks), and cache-weighted root token budgets (`0.1x` cached prompt weighting + clean `--allow-new-root` rotation).
  - **Cache-Safe MCP `toolGroups` Pruning**: Per-Bot tool filtering across **10 default groups** (`core`, `delegation`, `workstream`, `git`, `browser`, `computer`, `mobile`, `channel`, `scheduling`, `decisions`) plus privileged opt-in **`lifecycle`** (`--allow-lifecycle`)—or presets (`all`, `coordinator`, `coder`, `ops-cua`, `readonly`), serialized in deterministic ASCII order (`listChanged: false`) to preserve LLM KV Prefix Cache hit rates.
  - **Subprocess Isolation**: Agent child processes run with stripped credentials (`env` sanitization) and OS-level sandboxing (`@anthropic-ai/sandbox-runtime`: macOS Seatbelt / Linux Bubblewrap).
- **Web CUA (7 MCP Tools) & Non-Blocking Human Takeover**:
  - Built on `vercel-labs/agent-browser` with a loopback CDP hot channel, 1-profile multi-tab lease pool (preventing Chrome `SingletonLock` collisions), Chinese IME `insert_text`, sandboxed Code-Mode `script` & read-only `extract`, 0-LLM compiled flows with single-point self-healing (`nous_browser_flow`), and SSO session probes—exposed to Bots via **7 Hub-controlled MCP tools** (`nous_browser_open`, `nous_browser_act`, `nous_browser_inspect`, `nous_browser_sso_probe`, `nous_browser_close`, `nous_browser_request_takeover`, `nous_browser_flow`) covering **25 structured actions**, hardened credential upload denylists, and remote dependency sync via `nous nodes doctor-sync`.
  - Non-blocking `async_handoff` **Human Takeover Center** separates `spectate` from `interactive` mode with an exclusive profile lock, strict end-to-end real-`ack` WebSocket streaming, and CAS + generation-fenced automatic Bot resume.
- **Native 3-OS Desktop CUA (14 Opt-In MCP Tools)**:
  - Opt-in native OS GUI control across **macOS** (`macos-ax` via `NousCuaHelper.app`), **Windows** (`windows-uia` via `nous-cua-win.exe`), and pure-Rust **Linux** (`linux-atspi` via `nous-cua-linux`), exposing **14 Hub-controlled MCP tools** (`nous_computer_*`, including sandboxed Code-Mode `nous_computer_script` and 0-LLM compiled flows `nous_computer_flow`) and the `nous computer` CLI.
  - Evaluates Default-Allow opt-in policy locally (`enabled: false` by default; `read_only` hard-blocked), enforces an immutable node-side password/elevation/Keychain hard-denylist (`APP_DENYLISTED`), password field redaction (`[REDACTED_PASSWORD]`) and bitmap masking, 15-minute TTL `ArtifactRef` screenshots (zero raw base64), and a non-loopback cleartext `ws://` TLS guard (`INSECURE_TRANSPORT_BLOCKED`).
- **Mobile CUA (7 Opt-In MCP Tools — Android, iOS & HarmonyOS)**:
  - Opt-in native mobile automation supporting **Android** (zero-spawn ADB wire + loopback Scrcpy hot driver), **iOS** (loopback WDA hot driver + `simctl`/`devicectl`/`idb` simulator fallback), and **HarmonyOS** (`hdc`/`uitest` + loopback `:8012` hot driver), exposing **7 Hub-controlled MCP tools** (`nous_mobile_*`, including sandboxed `nous_mobile_script` and 0-LLM `nous_mobile_flow`) and `nous mobile` CLI.
  - Features unified `@mN` password-redacted accessibility trees, fleet-wide device auto-routing, Default-Allow opt-in policy with non-cacheable confirmation for personal `protectedDevices` and immutable password-manager/2FA denylists, and strict real-`ack` live screen streaming over `/ws/mobile/:nodeId/:deviceId`.
- **Optional System 1 Visual Grounding Fallback**:
  - Opt-in read-only `nous_cua_ground_visual` (`nous cua ground-visual`) for `<canvas>`, WebGL, and low-A11y surfaces (`enabled: false` by default), combining zero-cost local OCR (macOS Apple Vision + cross-OS Tesseract) with optional 2-stage crop-zoom VLM refinement, Hub-side secret isolation, and mandatory `untrustedVisualHint: true`.
- **Persistent Terminals & Git Time Machine**:
  - Combines `herdr-core` (`hc`) persistent sessions (Unix PTY & Windows ConPTY) with an automatic built-in zero-dependency interactive PTY fallback over `/ws/pty/:nodeId/:name` and `nous pty` CLI.
  - Per-turn Hidden Git Refs (`refs/agentos/checkpoints/...`) captured via an isolated temporary `GIT_INDEX_FILE` (zero staging-area pollution) enable live `working_tree` / `staged` / `vs_base` diffs, per-turn diffs, and atomic `Edit from here` rollbacks—including non-worktree and `--chat-only` rollbacks.
- **Cross-Platform Detached Self-Lifecycle (Anti-Brick Upgrade & Restart)**:
  - `nous lifecycle upgrade|restart|status --detached` and privileged opt-in `nous_lifecycle_manage` perform detached restarts/upgrades across Linux (`systemd-run --user`), macOS, and Windows with online SQLite `.backup()`, strict `SHA256SUMS.txt` verification, a 30-second health watchdog with automatic anti-brick rollback, and durable `pending_lifecycle_reports` post-restart session resume.
- **Pluggable IM Channels & Four-Layer Knowledge**:
  - Channel-agnostic `ChannelGateway` with hard `isOwner` guards and built-in adapters for **Feishu** (`WSClient` + Card 2.0), **Telegram** (`grammY` + Forum Topics + Inline Keyboards), **Webhook** (HMAC-SHA256), **Web PWA / Tauri v2**, and **Native iOS**.
  - Anti-entropy four-layer knowledge (`SOUL.md`, `INVARIANTS.md` capped at ≤30 rules / ≤2 KB, `agentskills.io` progressive skills, bounded cognitive state memory, hybrid RRF + SQLite FTS5 `trigram` bilingual Chinese + code search) with isolated Git-backed self-distillation.
- **Web PWA, ~3 MB Tauri v2 Desktop & Native Swift 6 iOS App**:
  - Shared React 19 + Vite Cockpit featuring Sessions (with continuous rollover stream, SideChats, Race Arena, and strictly sandboxed zero-network Inline Visuals), unified **Needs You** Inbox, Workstreams, cross-host multi-Bot collaboration graph + 3-layer Token FinOps Sankey, read-only Repo File Browser, Time Machine, Browser/Desktop/Mobile CUA Control Decks, and direct-SQLite Native Observatory.
  - Wrapped in a ~3 MB native Tauri v2 thin shell with **~4s SHA-256-verified Hub Web-Bundle hot-reload** (`nous-app://`, 10s boot-confirm auto-rollback watchdog, tray safe-mode reset), OS native credential store (Keychain / Credential Manager / Secret Service), system tray status lamp, and native local absolute-path drag-and-drop.
  - Paired with a native Swift 6 / SwiftUI iOS & iPadOS app (`apps/ios`) supporting QR pairing, E2EE Cloud Relay transport, lock-screen interactive push actions, offline outbox, diff/checkpoint inspection, and SideChat parity.
- **100% Physically Isolated Dual Instances (`work` / `home`)**: Separate SQLite DBs, Artifact Stores, Knowledge Git repos, Ed25519 keys, Chrome profiles, `0600` credential files, CUA policies, and Hub ports with automated isolation validation.

---

## Architecture Overview

```text
┌───────────────────────────────────────────────────────────────────────────────────┐
│ Clients & Channels                                                                │
│ Web PWA · Tauri v2 (~4s Hot-Reload) · iOS App · CLI · Feishu · Telegram · Webhook │
└─────────────────────────────────────────┬─────────────────────────────────────────┘
                                          │ REST / WS (/ws/ui, /ws/pty, /ws/browser, /ws/mobile)
                                          │ + Optional E2EE Blind Relay (@nous/cloud-relay)
                                          ▼
┌───────────────────────────────────────────────────────────────────────────────────┐
│ Hub Control Plane (Single Source of Truth · Node 22 SQLite WAL v46)               │
│ Orchestrator · Workstreams · Decisions · 4-Lane Outbox · Reconciler · 4x FTS5     │
│ Controlled MCP (toolGroups) · Visual Grounding · ChannelGateway · Knowledge Git   │
└─────────────────────────────────────────┬─────────────────────────────────────────┘
                                          │ Outbound Ed25519 Reverse WS
            ┌─────────────────────────────┼─────────────────────────────┐
            ▼                             ▼                             ▼
┌─────────────────────────┐ ┌─────────────────────────┐ ┌─────────────────────────┐
│ Linux Node Agent        │ │ macOS Node Agent        │ │ Windows Node Agent      │
│ 4 ACP Providers · PTY   │ │ 4 ACP Providers · PTY   │ │ 4 ACP Providers · PTY   │
│ Web/Mobile/linux-atspi  │ │ Web/Mobile/macos-ax     │ │ Web/Mobile/windows-uia  │
│ bwrap · Git Refs        │ │ Seatbelt · APFS         │ │ ConPTY · longpaths      │
└─────────────────────────┘ └─────────────────────────┘ └─────────────────────────┘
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

Nous ships a single mainstream `agentskills.io` entrypoint skill ([`skills/nous/SKILL.md`](./skills/nous/SKILL.md), ~50 tokens always-loaded) with 7 zero-overhead on-demand sub-references (`references/{browser,computer,mobile,cua-visual,pty,timemachine,ops}.md`):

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
| [`packages/protocol`](./packages/protocol) | Shared Zod v4 contracts (WS RPC, Canonical Events, `SessionPermissionMode` & `toolGroups`, Workstreams, Decisions, Web/Desktop/Mobile CUA, Visual Grounding, Recipes, Lifecycle, Relay, Channel, Knowledge, Observatory, Profiles) |
| [`packages/core-engine`](./packages/core-engine) | Platform-agnostic Hub core: SQLite WAL (`SCHEMA_VERSION = 46`, 53 tables + 4 FTS5 `trigram` indexes covering sessions, bots, projects, workstreams & docs, races, workflow runs, delegation batches, browser takeovers/profiles, decisions, wakeups, memory/state boards, hooks, relay peers, and lifecycle reports), EventSink, 4-lane Outbox, Reconciler, ArtifactStore, Observatory |
| [`packages/provider-acp`](./packages/provider-acp) | Unified ACP client adapter (`@agentclientprotocol/sdk`) for Antigravity (`agy-acp`), Codex (`codex-acp`), Claude Code (`claude-acp`), and Pi (`pi-acp`), `AcpWarmPool`, env credential stripping, permission bridge, MCP-over-ACP |
| [`packages/provider-pi-acp`](./packages/provider-pi-acp) | First-party optional embedded Pi 1.12 SDK ACP server (`nous-pi-acp`) with isolated model discovery and MCP exposure modes |
| [`packages/cloud-relay`](./packages/cloud-relay) | Self-hosted E2EE Blind Relay server, client tunnel, and local proxy for remote mobile and Cross-Hub Federation transport |
| [`packages/git-workspace`](./packages/git-workspace) | Cross-platform Git worktrees (APFS CoW / Linux reflink / Windows `longpaths`), pre-warmed worktree pools, live `working_tree`/`staged`/`vs_base` diffs, and isolated-index Hidden Git Refs |
| [`packages/node-runtimes`](./packages/node-runtimes) | Cross-platform process-tree termination, `hostExec`, `herdr-core` + built-in interactive PTY fallback, `agent-browser` CDP hot bridge, Desktop & Mobile CUA runners, local OCR (Apple Vision / Tesseract), `srt` sandbox, `doctor --sync`, detached self-lifecycle supervisor |
| [`packages/knowledge`](./packages/knowledge) | Four-layer knowledge & Memory OS v2 (`SOUL.md`, `INVARIANTS.md`, `agentskills.io` skills, cognitive memory cards, hybrid RRF/BM25 search, sleep reflection, Git commit/revert) |
| [`packages/channel-sdk`](./packages/channel-sdk) | Platform-agnostic `ChannelGateway`, `isOwner` guard, code-fence-aware chunker, offline contract test helpers |
| [`packages/channel-feishu`](./packages/channel-feishu) | Feishu/Lark adapter (`@larksuiteoapi/node-sdk` outbound `WSClient` + Card 2.0) |
| [`packages/channel-telegram`](./packages/channel-telegram) | Telegram adapter (`grammY` Long Polling + Forum Topics + Inline Keyboards) |
| [`packages/channel-webhook`](./packages/channel-webhook) | HMAC-SHA256 verified Webhook ingress adapter |
| [`native/`](./native) | Opt-in native 3-OS Desktop CUA helpers: macOS Swift `NousCuaHelper.app` (`native/nous-cua-macos`), Windows UIA `nous-cua-win` (`native/nous-cua-win`), pure-Rust Linux AT-SPI `nous-cua-linux` (`native/nous-cua-linux`) |
| [`apps/hub`](./apps/hub) | Central Hub server (Hono REST + Ed25519 WS Gateway + `/ws/ui` + `/ws/pty` + `/ws/browser` & `/ws/mobile` real-ack proxies + `toolGroups`-pruned Controlled MCP Gateway + Visual Grounding + Web-Bundle server + PWA hosting) |
| [`apps/node-agent`](./apps/node-agent) | Execution node daemon (outbound Ed25519 WS, capability probing, ACP/PTY/Browser/Desktop & Mobile CUA/Worktree/File-Browser RPCs, remote `doctor-sync`) |
| [`apps/cli`](./apps/cli) | Machine-readable `--json` CLI covering 100% of Hub APIs (`workstreams`, `races`, `recipes`, `decisions`, `inbox`, `browser`, `computer`, `mobile`, `cua`, `memory`, `relay`, `lifecycle`, `timemachine`, `cron`, `doctor --sync`, profile isolation, deploy rendering, skill installer) |
| [`apps/web`](./apps/web) | Responsive React 19 + Vite PWA Cockpit (Sessions + continuous rollover stream + SideChats + Race Arena + Inline Visuals, Needs You Inbox, Workstreams, Collaboration Graph & 3-layer Token FinOps Sankey, Repo File Browser, Time Machine, Browser/Desktop/Mobile CUA Decks, Observatory) |
| [`apps/desktop-tauri`](./apps/desktop-tauri) | ~3 MB Tauri v2 thin desktop shell (`nous-app://` SHA-256-verified Hub Web-Bundle hot-reload with 10s boot watchdog, OS native credential store, tray status lamp & safe-mode reset, Global Spotlight HUD, profile switcher, native absolute-path drag-and-drop) |
| [`apps/ios`](./apps/ios) | Native Swift 6 / SwiftUI iPhone & iPad companion app (QR pairing, E2EE Cloud Relay transport, interactive push & offline outbox, Diff/Time Machine, Race Arena, SideChats, Observatory) |
| [`e2e/`](./e2e) | Real-environment black-box E2E harness (CLI, Web, SideChat, Desktop) |
| [`skills/`](./skills) | Generic platform skills (`skills/nous/` single external CLI skill + 7 on-demand `references/*.md` + internal `bot-architect` and `skill-distiller` meta-skills) |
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
