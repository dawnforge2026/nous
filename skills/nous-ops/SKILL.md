---
name: nous-ops
description: Inspect Nous Observatory telemetry, sync SHA-256 pinned dependencies (`doctor --sync`), manage physically isolated `work`/`home` profiles, render 3-OS daemon templates, and schedule Hub cron jobs.
---

# Nous Operations & Dual-Instance Ops (`nous-ops`)

Use this skill for cluster diagnostics, dependency alignment, isolated `work`/`home` lifecycle management, and scheduled jobs.

## Commands
```bash
# Native Observatory (direct Hub SQLite telemetry: tokens, cache hit rate, tool latencies, node matrix)
nous observatory status --json
nous observatory compact --days 30 --json

# Node diagnostics & SHA-256 verified dependency sync against binary-manifest.json
nous doctor --json
nous doctor --sync --dry-run --json

# Physically isolated work / home dual instances (zero shared DB, keys, credentials, or ports)
nous profile init --profile work --json
nous profile init --profile home --json
nous profile validate --profiles work,home --json

# Render verified 3-OS daemon definitions (Linux systemd --user, macOS LaunchAgent Aqua, Windows InteractiveToken)
nous deploy render --profile work --os linux --role hub
nous deploy render --profile home --os macos --role all-in-one
nous deploy render --profile work --os windows --role node

# Hub Cron management
nous cron list --json
nous cron add --name nightly-compact --expr "0 3 * * *" --kind compaction --json
```
