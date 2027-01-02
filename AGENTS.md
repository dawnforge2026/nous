# AGENTS.md — AI Coding Agent Guide for Nous

This file is the single source of truth for AI coding agents (**Codex**, **Antigravity**, **Claude Code**, **Cursor**, **OpenCode**) contributing to `nous`.

## 1. Project Overview & Scope

Nous is a **generic, business-agnostic**, local-first, cross-platform (**macOS · Windows · Linux**) multi-machine AI Agent OS control plane.
- **Repository boundary**: Keep this repository 100% generic platform infrastructure. Do **not** commit company-specific bots, private workflows, business skills, internal IPs, domain names, or credentials. User-specific bots live in runtime SQLite; custom business skills live in each user's isolated private Knowledge Git repo.
- **Primary languages**: TypeScript (Node.js `>= 22.12.0`, ESM `NodeNext`, `pnpm` monorepo), Rust (`apps/desktop-tauri/src-tauri`, Tauri v2; `native/nous-cua-linux`), and Swift (`apps/ios`, Swift 6 / SwiftUI; `native/nous-cua-macos`).

## 2. Workspace Dependency Graph

Respect strict layering (no circular dependencies, no platform leakage downward):

```text
packages/protocol                       # Layer 0: Zod v4 schemas & shared types (zero runtime deps beyond zod)
  ├── packages/core-engine              # Layer 1: Hub SQLite WAL state machine (ZERO OS/channel-platform conditionals!)
  ├── packages/git-workspace            # Layer 1: Worktrees & isolated-index Hidden Git Refs
  ├── packages/knowledge                # Layer 1: Four-layer knowledge repo & friction distiller
  ├── packages/node-runtimes            # Layer 1: OS abstraction (platform/process-tree.ts), PTY, BrowserBridge, Desktop/Mobile CUA, srt, doctor
  ├── packages/channel-sdk              # Layer 1: ChannelAdapter contract, ChannelGateway, isOwner guard
  ├── packages/cloud-relay              # Layer 1: Self-hosted E2EE Blind Relay & federation transport
  ├── packages/provider-acp             # Layer 2: Unified ACP client (@agentclientprotocol/sdk)
  ├── packages/provider-pi-acp          # Layer 2: Embedded Pi SDK ACP server (nous-pi-acp)
  ├── packages/channel-{feishu,telegram,webhook}  # Layer 2: Thin SDK adapters implementing ChannelAdapter
  ├── apps/{hub,node-agent,cli,web,desktop-tauri,ios} # Layer 3: Executables, Web/Desktop Cockpit & Swift 6 iOS app
  ├── native/nous-cua-{macos,win,linux} # Native 3-OS Desktop CUA helpers (Swift, WinUIA, Rust)
  └── e2e/                              # Real-environment black-box E2E harness (CLI, Web, SideChat, Desktop)
```

## 3. Essential Commands

```bash
# Full verification (must pass before opening/merging any PR)
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
pnpm test:rust                          # cargo test --manifest-path apps/desktop-tauri/src-tauri/Cargo.toml

# Fast targeted iteration
pnpm --filter @nous/protocol build && pnpm --filter @nous/protocol test
pnpm --filter @nous/core-engine test
pnpm --filter @nous/node-agent test     # Full multi-component E2E tests
pnpm --filter @nous/web build && pnpm --filter @nous/web test
pnpm --filter @nous/cli test
```

## 4. Non-Negotiable Architecture & Security Invariants

1. **Protocol-First Typing**: Define/update Zod schemas in `packages/protocol/src/` before changing any WS RPC, REST contract, Channel Envelope, Canonical Event, or persisted JSON structure. Never pass untyped `any` across boundaries.
2. **Reuse Boundaries**: Do not reimplement internals of `@agentclientprotocol/sdk`, `herdr-core` (`hc`), `vercel-labs/agent-browser`, `@anthropic-ai/sandbox-runtime`, `@larksuiteoapi/node-sdk`, or `grammy`. Pin external versions & SHA-256 digests in `binary-manifest.json`.
3. **Zero Platform Leakage in Core**:
   - `packages/core-engine` must NEVER branch on IM platform names (`feishu`, `telegram`, etc.) or host OS quirks.
   - All OS differences (paths, `PATHEXT`, signals, process-tree kills, sandboxes) belong in `packages/node-runtimes/src/platform/` or `packages/git-workspace/`. Never call bare `child.kill()` or hardcode `/` / `/tmp`.
4. **Hot/Cold Event Split & Reconcile Safety**:
   - Never persist high-frequency `text_delta` / `thinking_delta` chunks to SQLite; broadcast them via in-memory `CoreEventBus` (`onDelta`) only.
   - Never blindly replay `inflight` turns after Hub restart or reconnect—always reconcile against the node's reported `activeRuns[]` and enforce `generation` fencing.
5. **Credential Isolation & L2 Safety**:
   - Secrets (`FEISHU_APP_SECRET`, `TELEGRAM_BOT_TOKEN`, `GITHUB_TOKEN`, API keys, cookies) MUST NEVER enter agent child process `env`, `session_events`, logs, `INVARIANTS.md`, or `skill_drafts`.
   - External write actions must go through Hub-side `ControlledToolGateway` (MCP-over-ACP) or synchronous ACP `session/request_permission`.
   - Non-owner IM messages default to `L0` read-only or `ignore`.
6. **Strict Real-`ack` Browser Streaming**:
   - `BrowserBridge` and Hub `/ws/browser/:nodeId/:profileId` MUST NEVER fabricate synthetic `ack` frames. Only forward real `ack` messages sent by the client `<canvas>` after `drawImage()` completes.
7. **Inline Visuals Sandbox**:
   - `apps/web/src/components/InlineVisualCard.tsx` MUST keep `sandbox="allow-scripts"` (NEVER add `allow-same-origin`) and enforce the zero-network CSP (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;`).
8. **Dual-Instance Physical Isolation (`work` / `home`) & Windows Session Rule**:
   - `work` and `home` profiles must share zero directories, DBs, keys, credentials, browser profiles, or ports (`assertProfilesPhysicallyIsolated`).
   - On Windows, NEVER register `node-agent` as a non-interactive Session 0 Windows Service; always use Task Scheduler `InteractiveToken`.

## 5. Known Cross-Platform Pitfalls (Already Solved — Don't Regress!)

- **ESM Import Extensions**: All TypeScript packages use `"moduleResolution": "NodeNext"`. Relative imports MUST end in `.js` (e.g. `import { foo } from "./bar.js"`).
- **WebSocket Immediate-Frame Race**: In Node `ws`, ALWAYS attach `ws.on("message", ...)` **before** awaiting `ws.once("open", ...)`, or immediate server frames (`hello`, browser frame `#1`) will be silently dropped.
- **Windows `EBUSY` Directory Cleanup**: Subprocess wrappers (e.g. `AcpProviderAdapter`) must wire `AbortSignal` during initialization AND await child `"close"` after `killProcessTree` so Windows releases `cwd` directory handles before teardown deletes temp directories.
- **Git Racy-Git Checkpoints**: When copying `.git/index` to a temporary `GIT_INDEX_FILE`, preserve the original `mtime` via `utimesSync` so same-second same-size edits are never missed.
- **Linux AppArmor `bwrap`**: Never assume `bwrap` works merely because the binary exists—probe `bwrap --unshare-user --unshare-net` live (Ubuntu 24.04 restricts unprivileged user namespaces).
- **Cross-Shell GitHub Actions YAML**: Keep multi-OS workflow `run:` commands on a single line (or explicitly set `shell: bash`/`pwsh`); Bash `\` line continuations fail in Windows PowerShell.

## 6. Bundled AI Skills & External Agent Ergonomics

- External AI tools use the single entrypoint skill [`skills/nous/SKILL.md`](./skills/nous/SKILL.md) (~50 tokens always-loaded) with 7 on-demand sub-references in `skills/nous/references/{browser,computer,mobile,cua-visual,pty,timemachine,ops}.md`.
- Whenever adding a new Hub REST API endpoint, expose the matching `--json` subcommand in `apps/cli/src/index.ts`, update `apps/cli/src/skills-doc.ts`, and update the relevant `skills/nous/references/*.md` file.

## 7. Git, CI & Release Workflow

- Use feature branches + Pull Requests with Conventional Commits (`feat(...)`, `fix(...)`, `refactor(...)`, `docs(...)`).
- Never use `git push --force` or `--no-verify`.
- PR CI in `.github/workflows/ci.yml` computes an incremental affected-DAG plan via `verify-affected` (`pnpm verify:affected` / `node scripts/verify-affected.mjs`) across Ubuntu shards only (never auto-queuing `verify-macos-swift` on routine PRs). Every `push` to `main` enforces the full 3-shard Ubuntu CI safety net, a daily Nightly `schedule` (`0 20 * * *` UTC) enforces full 3-OS + Rust verification (all 3 Ubuntu shards + `verify-macos` + `verify-macos-swift` + `verify-windows` + all Rust crates), and PRs carrying the `run-cross-os-ci` label (or `workflow_dispatch` opt-in inputs) enable full cross-OS verification on demand.
- Tagging `v*` on `main` triggers `.github/workflows/release.yml` to build and publish 3-OS desktop installers (DMG/app, MSI/NSIS, deb/AppImage), runtime tarball, AI skills tarball, and `SHA256SUMS.txt`.
