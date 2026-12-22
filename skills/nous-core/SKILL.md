---
name: nous-core
description: Operate the Nous multi-machine Agent OS control plane CLI (`nous`) to dispatch remote sessions, run commands across macOS/Windows/Linux nodes, resolve L2 approvals, and search history.
---

# Nous Core CLI Guide (For AI Agents)

Use the `nous` CLI whenever you need to orchestrate work across connected Linux/macOS/Windows nodes, create isolated agent sessions, run remote commands, or query historical knowledge.

## Golden Rules for AI Agents
1. **Always pass `--json`** so stdout is strict machine-readable JSON (errors also return `{"ok":false,"error":"..."}`).
2. **Never guess flags** — run `nous schema` or `nous skills get` to inspect the exact commands matching the installed binary.
3. **Pass `--request-id <unique-id>`** on `nous session send` so retries are 100% idempotent.
4. **Pick the right tool**:
   - One-shot finite command (`npm test`, `git status`) -> `nous exec`
   - Long-lived server / watcher (`vite`, `docker compose`) -> load skill `nous-pty` (`nous pty ...`)
   - Web automation / SSO / screenshots -> load skill `browser-core` (`nous browser ...`)
   - Code rollback / turn diff -> load skill `nous-timemachine` (`nous timemachine ...`)
   - Cluster health / profiles / cron -> load skill `nous-ops`

## Core Workflow
```bash
# 1. Discover online nodes and bots
nous nodes list --json
nous bots list --json

# 2. Create an isolated session and submit an idempotent turn
nous session create --bot <botId> --json
nous session send --session <sessionId> --cwd <absPath> --prompt "<task>" --request-id req_001 --json

# 3. Inspect progress, hot-switch model, or cancel
nous session events --session <sessionId> --json
nous session switch-model --session <sessionId> --model <model> --effort high --json
nous session cancel --session <sessionId> --json

# 4. Run a remote finite command or bilingual FTS5 search
nous exec --node <nodeId> --cwd <absPath> --cmd git --args status --json
nous search "工作区检查点" --json
```
