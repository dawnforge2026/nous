---
name: nous
description: Control the Nous multi-machine Agent OS CLI (`nous`) to run remote sessions, commands, persistent PTYs, browsers, Git rollbacks, and diagnostics across Linux/macOS/Windows nodes.
---

# Nous Multi-Machine Agent OS CLI (`nous`)

Use `nous` whenever you need to dispatch AI sessions, run commands, manage persistent background terminals, drive remote browsers, inspect Hidden Git Ref checkpoints, or manage isolated `work`/`home` nodes across Linux, macOS, and Windows.

## Golden Rules
1. **Always pass `--json`** so output is strict JSON (errors also return `{"ok":false,"error":"..."}`).
2. **Never guess flags** — run `nous schema` or `nous skills get` to inspect commands matching this binary.
3. **Pass `--request-id <id>`** on `nous session send` for 100% idempotent retries.
4. **Load sub-references on demand** (zero context cost until needed):
   - Remote browser (`agent-browser`, SSO, Chinese `insert_text`, `chrome-devtools-mcp`) -> read `references/browser.md`
   - Native desktop CUA (`nous_computer_*` MCP / `nous computer`, opt-in macOS/Windows/Linux) -> read `references/computer.md`
   - Mobile CUA (`nous_mobile_*` MCP / `nous mobile`, opt-in Android ADB-wire & iOS WDA/simctl) -> read `references/mobile.md`
   - Optional System 1 visual grounding (`nous_cua_ground_visual` / `nous cua ground-visual`, `<canvas>`/low-A11y fallback) -> read `references/cua-visual.md`
   - Persistent background terminals (`herdr-core` / `nous pty`) -> read `references/pty.md`
   - Per-turn Hidden Git Refs & atomic rollback (`nous timemachine`) -> read `references/timemachine.md`
   - Generic Plugin System (`nous plugins`, manifest approval gate, SWR data sources) -> read `references/plugins.md`
   - Workstreams, Observatory, `doctor --sync`, dual-instance `work`/`home` profiles, 3-OS deploy, `lifecycle`, Cron -> read `references/ops.md`

## Core Commands
```bash
# Live cluster dashboard & discover online nodes / registered bots
nous status --json
nous nodes list --json
nous bots list --json

# Create an isolated session & submit an idempotent turn (optional --permission-mode / --cwd / --wait / --stream)
nous session create --bot <botId> [--permission-mode full_access|auto_edit|ask|read_only] [--title "<title>"] --json
nous session send <sessionId> [--cwd <absPath>] --prompt "<task>" [--permission-mode full_access|auto_edit|ask|read_only] [--wait|--stream] --request-id req_001 --json

# Inspect latest events (--tail / --after-seq), hot-switch model, resolve approval, or cancel
nous session events <sessionId> --tail 50 --json
nous session switch-model <sessionId> --model <model> --effort high --json
nous approve --approval <approvalId> --session <sessionId> --decision allow_once|allow_session|reject --json
nous session cancel <sessionId> --json

# One-shot finite remote command (use references/pty.md for long-lived servers!) & bilingual FTS5 search
nous exec [--node <nodeId>] --cwd <absPath> --cmd git --args status --json
nous search "工作区检查点" --json
```
