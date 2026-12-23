# Nous Operations, Dual-Instance Isolation & Cron (`nous-ops`)

## Telemetry & Diagnostics
```bash
# Native Observatory (direct Hub SQLite reads: tokens, cache hit rate, tool latencies, node matrix)
nous observatory status --json
nous observatory compact --days 30 --json

# Local node check & SHA-256 verified binary alignment against binary-manifest.json
nous doctor --json
nous doctor --sync --dry-run --json
```

## Physically Isolated Dual Instances (`work` / `home`)
```bash
# Scaffold 100% isolated data dirs, SQLite DBs, Knowledge Git repos, keys, browser profiles, and 0600 credentials
nous profile init --profile work --json
nous profile init --profile home --json
nous profile validate --profiles work,home --json

# Render verified 3-OS daemon configs (Linux systemd --user, macOS LaunchAgent Aqua, Windows InteractiveToken)
nous deploy render --profile work --os linux --role hub
nous deploy render --profile home --os macos --role all-in-one
nous deploy render --profile work --os windows --role node --node-bin "C:\\Program Files\\nodejs\\node.exe"
```

## Authentication, Live Steer, Bots, Sessions, Knowledge Drafts & Cron
```bash
# Authenticate CLI against Hub control plane (Bearer token from 0600 credentials.env)
export NOUS_API_TOKEN="nous_..." # or pass --token <token>
nous nodes enroll-token --ttl 900 --max-uses 1 --json
nous nodes repos --node <nodeId> --depth 2 --json
nous providers models --json
nous updates latest --json

nous bots create --name dev --node <nodeId> --provider codex-acp --model <model> --home <dir> --policy L1 --acp-policy auto_l1 --json
nous bots update dev --model <newModel> --effort high --acp-policy bypass --json
nous bots delete <botId> --json

nous session list --active --json
nous session update --session <sessionId> --title "Release readiness review" --pin --json
nous session update --session <sessionId> --archive --json
nous session delete --session <sessionId> --json
nous session steer --session <sessionId> --text "Focus only on failing unit tests" [--artifact <artId>] --json
nous search "query" --json

nous inbox --json
nous knowledge context --json
nous knowledge tree --bot <botId> --json
nous knowledge read --bot <botId> --path SOUL.md --json
nous knowledge write --bot <botId> --path SOUL.md --file ./SOUL.md --json
nous knowledge revert <commitOid> --json
nous drafts list --status proposed --json
nous drafts approve <draftId> --json
nous cron list --json
nous cron add --name morning-brief --expr "30 9 * * 1-5" --timezone Asia/Shanghai --kind turn --bot <botId> --prompt "Summarize overnight status" --json
nous cron update <cronId> --expr "0 10 * * 1-5" --timezone Asia/Shanghai --enable --json
nous cron run <cronId> --json
```
