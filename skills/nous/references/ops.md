# Nous Operations, Dual-Instance Isolation & Cron (`nous-ops`)

## Telemetry & Diagnostics
```bash
# Live multi-machine cluster dashboard (Hub health, nodes, active sessions, Needs You attention; supports --watch [seconds], --no-color, --json)
nous status --json
nous status --watch 3

# Auto-introspected shell tab-completion scripts (bash | zsh | fish) & schema introspection
nous completion bash
nous completion zsh
nous completion fish
nous schema [command]

# Native Observatory (direct Hub SQLite reads: dailyUsage, byBot, recentRuns, toolLatencyByCategory, node matrix, anomalies)
nous observatory --range 7d --bot <botId> --json
nous observatory status [--range today|24h|7d|30d|all] [--bot <botId>] --json
nous observatory compact --days 30 --json
nous observatory anomalies [--status open|acknowledged|resolved|dismissed|all] [--scan] [--auto-distill] --json
nous observatory anomaly-status <id> --status acknowledged --json

# USD Cost Budgets (UTC daily/monthly soft warnings & hard limits; --id updates only specified fields)
nous budget list --json
nous budget status --json
nous budget set --scope global --window daily --soft-warn 5 --hard-limit 15 --action block --json
nous budget set --id <budgetId> --hard-limit 25 --json
nous budget delete <budgetId> --json

# Full-tree multi-Bot collaboration & FinOps traces (accepts any session in the task tree)
nous traces get <rootSessionId> --json

# Local node check, profile/Hub diagnostics & repair, and SHA-256 verified binary alignment
nous doctor --json
nous doctor --fix --profile <name> --check-hub --json
nous doctor --sync --dry-run --json

# Secret-redacted local log inspector (auto-detects newest .log or selects hub|node|all-in-one|lifecycle)
nous logs [hub|node|all-in-one|lifecycle] [--profile <name>] [--operation <lcr_id>] [--lines 100] [--follow|-f] [--stderr] [--all] [--json]

# Hub auth verification (NEVER prints token bytes)
nous auth status --json

# Real-time Needs You live event stream over /ws/ui
nous watch [--kinds approvals,decisions,drafts,takeovers,failed_jobs,terminal_attention] [--json]

# Remote Owner-only online node diagnostics & dependency sync (installs manifest-pinned agent-browser / binaries and refreshes capabilities live)
nous nodes doctor --node <nodeId> --json
nous nodes doctor-sync --node <nodeId> [--scope browser|all] [--dry-run] --json

# Multi-node Agent CLI version audit & account-safe provider plan quota monitor
nous nodes cli-status [--node <nodeId>] [--refresh] --json
nous providers quota [--node <nodeId>] [--provider antigravity|codex|claude|<customId>] [--refresh] --json
nous providers custom-quota list --json
nous providers custom-quota upsert --id <slug> --name "<title>" --kind http_json --scope hub --url https://router.example.com/credits --auth-type bearer_file --token-file ~/.secrets/key.txt --format mapped --field-map '{"limitAmount":"data.total_credits","usedAmount":"data.total_usage","defaultCurrency":"USD"}' --json
nous providers custom-quota upsert --id <slug> --name "<title>" --kind command --scope node --node <nodeId> --command /usr/local/bin/quota-cli --arg --json --json
nous providers custom-quota test <id> --json
nous providers custom-quota delete <id> --json
```

## Physically Isolated Dual Instances (`work` / `home`)
```bash
# Scaffold, inspect, and validate 100% isolated data dirs, SQLite DBs, Knowledge Git repos, keys, browser profiles, and 0600 credentials
nous profile init --profile work --json
nous profile init --profile home --json
nous profile show --profile work --json
nous profile use work --json            # Persist lowest-precedence default profile (<profilesRoot>/current-profile)
nous profile use --clear --json         # Clear default profile pointer
nous profile validate --profiles work,home --json

# Start Hub / Node / All-in-One directly or render verified 3-OS daemon configs (Linux systemd --user, macOS LaunchAgent Aqua, Windows InteractiveToken)
nous hub start --profile work --web-dist apps/web/dist [--allow-public-insecure-cua-transport]
nous node start --profile work [--handover-takeover]   # or NOUS_HANDOVER_TAKEOVER=1 for zero-downtime dual-generation handover
nous all-in-one --profile home --web-dist apps/web/dist [--allow-public-insecure-cua-transport]
nous web-bundle refresh --json                         # Rescan web-dist manifest from disk & broadcast web_bundle_updated without Hub restart
nous deploy render --profile work --os linux --role hub
nous deploy render --profile home --os macos --role all-in-one
nous deploy render --profile work --os windows --role node --node-bin "C:\\Program Files\\nodejs\\node.exe"

# Manage bundled skills discovery & installation
nous skills list --json
nous skills get [name] --json
nous skills install --target claude|codex|antigravity|cursor|agents|all [--include-meta] --json
```

## Native Detached Self-Lifecycle (Upgrade / Restart & Anti-Brick Rollback)
```bash
# Detached cross-platform self-restart (escapes Hub/Node process tree, resumes session on healthy startup)
nous lifecycle restart --profile work --target all --detached --report-session <sessionId> --health-timeout-sec 30 --json

# Detached self-upgrade from official GitHub Release (strict SHA256SUMS.txt verification + SQLite .backup() + 30s anti-brick auto-rollback)
nous lifecycle upgrade --from-release v0.9.0 --profile work --detached --report-session <sessionId> --health-timeout-sec 30 --json

# Detached self-upgrade from local built runtime dir or Git ref
nous lifecycle upgrade --from-local /path/to/built-nous --profile work --detached --report-session <sessionId> --json

# Inspect operation phase, backup path, rollback status & logs (works even mid-restart via --local fallback)
nous lifecycle status --profile work --json
nous lifecycle status <operationId> --profile work --local --json

# Graceful drain mode for zero-disruption rebuilds, restarts & upgrades (pauses new turn dispatches without dropping queued turns)
nous lifecycle drain --wait 60 --auto-undrain 600 --reason "build-and-restart" --json
nous lifecycle drain-status --json
nous lifecycle undrain --json

# Dual-generation NodeAgent graceful handover (upgrade NodeAgent with active turns without aborting them)
nous nodes handover-drain <nodeId> [--reason "upgrade"] [--drain-timeout-ms 300000] --json
nous nodes handover-status <nodeId> --json
nous node start --profile work --handover-takeover

# Opt a dedicated maintenance Bot into the Owner-approved `nous_lifecycle_manage` MCP tool (regular bots never see it!)
nous bots update maintenance-bot --allow-lifecycle --json
```

## Authentication, Live Steer, Bots, Sessions, Knowledge Drafts & Cron
```bash
# Authenticate CLI against Hub control plane (Bearer token from 0600 credentials.env)
export NOUS_API_TOKEN="nous_..." # or pass --token <token>
nous nodes list --json
nous nodes enroll-token --ttl 900 --max-uses 1 --json
nous nodes repos --node <nodeId> --depth 2 --json
nous nodes doctor --node <nodeId> --json
nous nodes doctor-sync --node <nodeId> [--scope browser|all] [--dry-run] --json
nous nodes dismiss-offline <offlineNodeId> --json
nous nodes delete <offlineNodeId> [--force] --json
nous nodes files-tree --node <nodeId> --cwd <absPath> [--path <relPath>] --json
nous nodes files-content --node <nodeId> --cwd <absPath> --path <relPath> --json
nous devices list [--status all|active|revoked] --json
nous devices pair-ticket [--ttl 60] [--hub-name "My Hub"] [--scopes full] --json
nous devices update <deviceId> [--label "My iPad"] [--scopes full,admin] --json
nous devices rotate-token --device <deviceId> --json
nous devices mute-session --device <deviceId> --session <sessionId> [--unmute] --json
nous devices revoke <deviceId> --json
nous providers models --json
# Built-in ACP providers: `agy-acp`, `claude-acp`, `codex-acp`, and optional embedded `pi-acp` (`nous-pi-acp`, models discovered from isolated `<profileRoot>/providers/pi/models.json`; supports `piMcpExposure`: `deferred` | `direct` | `codemode`).
nous providers health [--node <nodeId>] [--provider <name>] [--model <model>] [--reset] --json
nous providers quota [--node <nodeId>] [--provider <name>] [--refresh] --json
nous updates latest [--force] [--endpoint <http(s)Url>] --json

# Canonical 4-Mode `SessionPermissionMode`: `full_access` (Owner default) | `auto_edit` | `ask` | `read_only` (irreversible for non-owner IM guests), strictly orthogonal to `/plan`.
# Delegations & SideChats clamp monotonically (`rank(child) <= rank(parent)`). Nodes default to unrestricted local file access (`allowedRoots: []`) + `workspaceRoots` + sensitive path denylist.
# 3 non-bypassable Hub redlines (never cached via `allow_session`): (1) `nous_channel_send`, (2) personal `protectedDevices` & credential/2FA/Keychain/upload denylists, (3) explicit MCP-only Lifecycle Guard Hooks (`hub_hook:*`).
# Legacy `--policy L0|L1` and `--acp-policy auto_l1|strict_ask|bypass` remain supported as backward-compatible aliases.
# Root Token Budget: `--token-budget <n>` defaults to `10000000` (`0 = unlimited`) using cache-weighted effective token billing where cached tokens count at `0.1x`.
# Cache-Safe MCP Tool Pruning: `--tool-groups <csv|preset|clear>` (presets: all|coordinator|coder|ops-cua|readonly) + `--allow-lifecycle` / `--no-allow-lifecycle`
# Deterministic ASCII ordering & listChanged: false preserve LLM KV Prefix Cache.
nous bots create --name dev --node <nodeId> --provider codex-acp --model <model> --home <dir> \
  --description "Backend specialist" --default-project <projectId> --permission-mode full_access --no-allow-lifecycle --token-budget 10000000 --soft-rollover-steps 180 --tool-groups coder --json
nous bots update dev --description "Lead backend engineer" --default-project <projectId|clear> --model <newModel> --effort high --permission-mode auto_edit --token-budget 0 --soft-rollover-steps <50..500|clear> --tool-groups core,git,scheduling,decisions --json
nous bots failover dev --enable --fallback-providers codex-acp:gpt-5.4:high --max-attempts 2 --json
nous bots mcp list --bot dev --json
nous bots mcp add --bot dev --name docs-mcp --type http --url https://mcp.example.com --header "Authorization=Bearer ..." --probe --json
nous bots mcp probe --bot dev --name docs-mcp --json
nous bots mcp remove --bot dev --name docs-mcp --json
nous bots delete <botId> --json

nous session list --active [--bot <botId>] [--workstream <workstreamId>] [--include-sidechats] --json
nous session create --bot <botId> [--provider <id>] [--model <id>] [--effort off|minimal|low|medium|high|xhigh|max] [--permission-mode full_access|auto_edit|ask|read_only] [--title "<title>"] --json
nous session get --session <sessionId> --json
nous session hydrate <sessionId> [--tail 200] [--turns-limit 10] [--max-events 500] --json   # Single-RTT non-blocking hydration bundle (GET /api/v1/sessions/:id/hydrate)
nous session retry <sessionId> [--cwd <absPath>] [--sandbox|--no-sandbox] --json
nous session subagents <sessionId> [--subagent <subagentId>] [--turn <n>] [--only-errors] [--tail <n>] --json
nous session rollover-chain <sessionId> --json
nous session export <sessionId> [--format markdown|jsonl|trace_bundle|html_report] [--chain|--no-chain] [--out <file>] --json
nous session events --session <sessionId> [--tail 300] [--before-seq <n>] --json
nous session tail <sessionId> [--follow|-f] [--tail 20] [--show-thinking] [--json]
nous artifacts upload <filePath> [--session <sessionId>] [--mime <type>] [--ttl-ms <ms>] --json
nous artifacts sign <artifactId> [--ttl-ms <ms>] --json
nous session update --session <sessionId> --title "Release readiness review" --pin [--permission-mode auto_edit|inherit|clear] [--parent-wakeup-mode delegated_only|always|muted] --json
# Delegated child sessions default to `parentWakeupMode: delegated_only` (direct owner follow-ups do not wake the parent); pass `wakeParentOnComplete: false` on `nous_bot_delegate` for silent one-way handoffs (`muted`).
nous session update --session <sessionId> --workstream <workstreamId|clear> [--include-subtree] --stage review --context-mode minimal --json
nous session update --session <sessionId> --archive --json
nous session clear-plan <sessionId> --json
nous session delete --session <sessionId> --json
# Session Tags, Safe Bulk Operations & Server-Synced Turn Bookmarks
nous session tag <sessionId> [--add <tag>...] [--remove <tag>...] [--set <csv>] --json   # alias: nous sessions tag
nous session bulk --action archive|unarchive|delete|add_tag|remove_tag --ids <id1,id2,...> [--tag <tag>] [--cancel-pending-wakeups] --json   # alias: nous sessions bulk
nous bookmarks list [--session <sessionId>] [--query <q>] [--limit <n>] --json
nous bookmarks add --session <sessionId> --turn <n> [--note "<text>"] --json
nous bookmarks remove --session <sessionId> --turn <n> --json
# Unified ACP Native Slash Commands, Modes, Extra ConfigOptions & Compact–Rollover Synergy
nous session commands <sessionId> --json                          # GET /api/v1/sessions/:id/native-capabilities
nous session mode <sessionId> <modeId> --json                     # POST /api/v1/sessions/:id/mode (orthogonal to SessionPermissionMode; 403 on read_only write modes)
nous session config-option <sessionId> <configId> <value> --json  # POST /api/v1/sessions/:id/config-option
nous session compact <sessionId> --json                           # POST /api/v1/sessions/:id/compact (202; syncs occupancy with rollover)
# Recover from `ROOT_TOKEN_BUDGET_EXCEEDED`, apply per-turn `--effort`/`--fast`/`--permission-mode`, or wait/stream turns (optional --cwd, positional <sessionId> or --session)
nous session send <sessionId> [--cwd <absPath>] --prompt "Continue in fresh root" [--effort off|minimal|low|medium|high|xhigh|max] [--fast] [--permission-mode full_access|auto_edit|ask|read_only] [--client-message-id <id>] --allow-new-root --wait --request-id req_new_root --json
nous session send <sessionId> --prompt-file ./prompt.txt --stream
# Non-interrupting Session Follow-Up Prompt Queue (up to 20 FIFO staged turns; auto-dispatches on clean completion, safely pauses on error/cancel/budget)
nous session send <sessionId> --prompt "Run full test suite next" --queue --json
nous session queue list <sessionId> --json
nous session queue add <sessionId> --prompt "Open PR summary" [--cwd <absPath>] [--artifact <artId...>] --json
nous session queue edit <sessionId> <itemId> [--prompt "<text>"] [--position 0] --json
nous session queue remove <sessionId> <itemId> --json
nous session queue clear <sessionId> --json
nous session queue resume <sessionId> [--cwd <absPath>] --json
nous session queue promote <sessionId> <itemId> --json
nous session broadcast --bots <bot1,bot2> --prompt "Compare two architecture options" [--title "A/B Compare"] [--workstream <workstreamId>] --json
# Unified Multi-Lane Race / Compare Arena (same-Bot heterogeneous CLI/Model/Effort or mixed multi-Bot; default isolated CoW/Git worktree per lane when --project is bound; shared_readonly enforces L0)
nous races create --target <bot>:claude:claude-opus-4-6:high --target <bot>:codex:gpt-5.4:medium --prompt "Implement caching layer" --project <projectId> --blind --json
nous races list [--parent-session <sessionId>] [--status running|completed|decided] --json
nous races get <raceId> --json
nous races followup <raceId> --prompt "Add unit tests" [--lanes lane_1,lane_2] --json
nous races eliminate <raceId> <laneId> [--reason "too slow"] [--cleanup-worktree] --json
nous races reveal <raceId> --json
nous races diffs <raceId> [--base-ref main] [--mode working_tree|staged|vs_base] --json
nous races winner <raceId> <laneId> [--no-archive-losers] [--no-cleanup-worktrees] --json
nous races promote-to-council <raceId> [--title "<title>"] [--chair <handle>] [--auto-wake-critique] [--no-diffs] --json
# Mid-session Fork-to-Race from Turn N into isolated CoW/Git worktree lanes without mutating the source session
nous session fork-race --session <sessionId> --at-turn <n> --target <bot>:claude:claude-opus-4-6:high --target <bot>:codex:gpt-5.4:high --prompt "Try lock-free variant" --json
nous session promote-to-room [sessionId] [--session <sessionId>] [--kind group|council] [--title "<title>"] [--floor-policy directed|council|open] [--bots <csv>] [--objective "<text>"] --json

# Non-intrusive contextual Side Chat (旁聊) attached to a parent session (unlisted by default; dynamically inherits parent SessionPermissionMode clamped monotonically)
nous sidechat list <parentSessionId> --json
nous sidechat create <parentSessionId> [--title "..."] [--provider <id>] [--model <id>] [--effort medium|high] [--permission-mode inherit|full_access|auto_edit|ask|read_only] --json
nous sidechat update <sidechatId> [--title "..."] [--permission-mode inherit|full_access|auto_edit|ask|read_only] [--close|--reopen] --json
nous sidechat ask <parentSessionId> "<question>" [--sidechat <id>] [--model <id>] [--permission-mode inherit|full_access|auto_edit|ask|read_only] [--wait] --json
nous session steer --session <sessionId> --text "Focus only on failing unit tests" [--strategy auto|interrupt|followup] [--steer-id <steerId>] [--artifact <artId>] --json
nous search "query" [--types all|sessions|messages|workstreams|docs] [--bot <botId>] [--workstream <workstreamId>] [--no-archived] [--limit <n>] --json

nous inbox --json
nous inbox answer <decisionId> --option <optionId> [--text "Proceed with staging first"] --json
nous inbox dismiss <decisionId> [--reason "Handled manually"] --json
nous decisions list [--status pending|answered|dismissed|superseded|all] [--session <sessionId>] --json
nous decisions answer <decisionId> --option opt_1 [--option opt_2] [--text "Extra note"] --json
nous decisions dismiss <decisionId> --json
nous approvals list [--session <sessionId>] --json
nous approve --approval <approvalId> --session <sessionId> --decision allow_once|allow_session|reject --json   # legacy allow_tree maps to allow_session
nous jobs retry <jobId> --json
nous jobs dismiss <jobId> --json
nous jobs dismiss-failed [--ids <jobId1,jobId2>] --json
nous knowledge search "query" [--bot <botId>] [--project <projectId>] [--limit 20] --json
nous memory list [--scope global|project|pack|bot|all] [--category preference|env|map|pitfall|decision] [--bot <id>] [--project <id>] [--pack <slug>] [--include-expired] --json
nous memory get [--scope <scope>] [--category <cat>] --key <key|cat/key|scope:cat/key> [--bot <id>] [--project <id>] [--pack <slug>] --json
nous memory set|upsert [--scope <scope>] [--category <cat>] --key <key|cat/key> --summary "<text>" (--content "<md>"|--file <path>) [--bot <id>] [--project <id>] [--pack <slug>] [--ttl-days <n>] [--confidence <0..1>] [--entity <slug>...] [--supersedes <ref>...] [--pinned] [--trigger-keyword <kw>...] [--trigger-error-regex <re>...] [--path-globs <csv>] [--stage-tags <csv>] --json
nous memory delete [--scope <scope>] [--category <cat>] --key <key|cat/key> [--bot <id>] [--project <id>] [--pack <slug>] --json
nous memory promote [--from-scope <scope>] [--category <cat>] --key <key|cat/key> [--to-scope <scope>] [--target-kind skill|invariant] [--bot <id>] [--project <id>] [--pack <slug>] --json
nous memory consolidations [--limit 30] [--session <sessionId>] --json
nous memory consolidate --session <sessionId> --json
nous memory gc [--dry-run] --json
nous knowledge state-board list [--scope global|project|pack|bot|all] [--bot <id>] [--project <id>] [--pack <slug>] --json
nous knowledge state-board get --scope <scope> --key <slug> [--bot <id>] [--project <id>] [--pack <slug>] --json
nous knowledge state-board set --scope <scope> --key <slug> --summary "<text>" (--content "<md>"|--file <path>) [--ttl-days 14] [--bot <id>] [--project <id>] [--pack <slug>] --json
nous knowledge state-board delete --scope <scope> --key <slug> [--bot <id>] [--project <id>] [--pack <slug>] --json
nous knowledge seeds list [--status open|clustered|synthesized|dismissed|all] [--bot <id>] [--project <id>] [--limit 50] --json
nous knowledge health [--stale-days 90] --json
nous knowledge reflection run [--dry-run] [--lookback-days 7] --json
nous knowledge reflection list [--limit 20] --json
nous knowledge context --json
nous knowledge skill <name> [--bot <botId>] [--ref <relPath>] --json
nous knowledge tree --bot <botId> --json
nous knowledge read --bot <botId> --path SOUL.md --json
nous knowledge write --bot <botId> --path SOUL.md --file ./SOUL.md [--allow-empty] --json
nous knowledge delete --bot <botId> --path skills/old/SKILL.md --json
nous knowledge history [--limit 20] [--path <relPath>] --json
nous knowledge diff <sha> --json
nous knowledge revert --sha <sha> --json
nous knowledge doctor [--bot <botId>] [--stale-days 90] --json
nous knowledge verify-invariant --scope global --id <invariantId> --json
nous knowledge distill-trajectory <sessionId> [--max-drafts 3] --json
nous templates list [--bot <botId>] [--category review] --json
nous templates show code-review --json
nous templates create --name release-audit --title "Release Audit" --category ops --body "Audit {{version}} before release." --json
nous templates render code-review --var target="apps/hub" --json
nous templates delete release-audit --scope global --json
nous drafts list --status proposed --json
# Skill/invariant drafts default to `--scope bot` (writes into the source Bot's private knowledge repo); pass `--scope global` to promote globally.
nous drafts approve <draftId> [--scope bot|global] --json
nous drafts reject <draftId> --json
nous cron list [--mode recurring|once] [--session <sessionId>] [--active] [--include-completed] --json
nous cron preview --expr "30 9 * * 1-5" --timezone Asia/Shanghai --count 5 --json
nous cron runs <cronId> [--limit 20] --json
nous cron add --name morning-brief --expr "30 9 * * 1-5" --timezone Asia/Shanghai --kind turn --bot <botId> --prompt "Summarize overnight status" --json
nous cron add --name check-ci --once --in 5m --session <sessionId> --prompt "Verify CI build result and continue" --json
nous cron add --name deploy-followup --once --at "2026-12-27T09:00:00Z" --bot <botId> --prompt "Run post-deploy health check" --json
nous cron cancel <wakeupId> [--reason "Superseded by sibling check"] [--session <sessionId>] --json
nous cron update <cronId> --expr "0 10 * * 1-5" --timezone Asia/Shanghai --enable --json
nous cron run <cronId> --json
nous cron tick --json
nous cron delete <cronId> --json
nous hooks list --json
nous hooks add --name block-rm --event before_tool_call --type declarative --tool run_command --config '{"decision":"deny","inputPattern":"rm -rf"}' --json
nous hooks update <hookId> [--enabled|--disabled] [--name <name>] [--config '<json>'] --json
nous hooks delete <hookId> --json
nous hooks runs [--event before_tool_call] [--kind guard|observer] [--hook <hookId>] [--bot <botId>] [--tool <toolName>] [--outcome deny] [--limit 50] [--offset 0] --json
nous hooks test --event before_tool_call --tool run_command --prompt "rm -rf /tmp/demo" --json
nous relay status --json
nous relay identity [--profile home] [--key-path ~/.nous-profiles/home/keys/hub-relay-ed25519.pem] --json
nous relay peers [--status all|active|revoked] --json
nous relay pair-peer --label remote-hub --pubkey-file ./remote-hub-pub.pem [--scopes full] --json
nous relay update-peer <peerId> [--label "Remote Hub"] [--scopes full,admin] --json
nous relay revoke <peerId> --json
# Local loopback HTTP + /ws/ui + /ws/browser bridge to a remote Hub via E2EE Blind Relay (with optional LAN-direct-first failover)
nous relay proxy --relay-url wss://relay.example.com/ws --hub-pubkey-file ./remote-hub-pub.pem --profile home --port 18787 [--direct-url http://192.168.1.50:8787] [--direct-token-file ~/.nous-profiles/home/credentials.env | --direct-token-env NOUS_HOME_TOKEN] [--direct-probe-timeout-ms 800] [--direct-probe-interval-ms 10000] [--generate-local-token] [--allowed-origin http://localhost:5173]
nous relay server --port 9090 --host 127.0.0.1

# Executable Polymorphic Workflow Recipes v2 (Knowledge Git `recipes/<slug>.json`, bot|shell|cua_flow|federation|race stages, typed JSON outputs, shared worktree, bounded loopBack, MCP tools `nous_recipe_{list,run,status,cancel}`)
nous recipes list --json
nous recipes show pr-audit-pipeline --json
nous recipes save custom-audit --file ./custom-audit.json --json
nous recipes delete custom-audit --json
nous recipes run pr-audit-pipeline --input target="feat/my-pr" --input focus="security,tests" [--workstream <id>] [--worktree-path <absPath>] [--worktree-id <id>] --json
nous recipes runs [--recipe pr-audit-pipeline] [--limit 20] --json
nous recipes approve-gate <runId> [--note "LGTM"] --json
nous recipes cancel <runId> [--reason "Superseded"] --json
```

## Multi-Bot Collaboration Rooms (`nous rooms`)
```bash
# List, create, inspect, and update collaboration rooms (swarm | group | council)
nous rooms list [--status active|paused|review|done|archived|all] [--kind swarm|group|council] [--workstream <id>] [--project <id>] [--parent-session <id>] [--limit <n>] --json
nous rooms create --title "Architecture Council" [--kind group|council|swarm] [--floor-policy directed|council|open] [--workstream <id>] [--project <id>] [--parent-session <id>] [--objective "<text>"] [--member alice:bot_a:researcher:gpt-5.4] [--bot bot_b] --json
nous rooms get <roomId> [--include-unrevealed] --json
nous rooms update <roomId> [--title "<title>"] [--floor-policy directed|council|open] [--status active|paused|review|done|archived] --json

# Post messages, inspect board history, and manage room members
nous rooms post <roomId> (--content "<text>" | --message "<text>") [--channel main] [--kind chat|brief|finding|critique|decision|handoff|synthesis|task_report|system] [--author <memberId>] [--no-wake] --json
nous rooms posts <roomId> [--channel main] [--after-seq <n>] [--limit <n>] [--include-unrevealed] --json
nous rooms members list <roomId> --json
nous rooms members add <roomId> --handle reviewer [--bot <botId>] [--display-name "Reviewer"] [--role reviewer] [--runtime nous_bot] [--node <id>] [--peer <id>] [--model <m>] [--workspace-mode inherit|readonly|worktree_cow] --json
nous rooms members remove <roomId> <memberId> --json

# Council blind/reveal/synthesis/decide workflow, shared Goal Blackboard, and DAG task dispatch
nous rooms council <roomId> --action start_blind|reveal|start_synthesis|decide|reset [--round-id <id>] [--participants alice,bob] [--chair alice] [--summary "<text>"] [--decided-by alice] [--prompt "<text>"] [--no-wake] --json
nous rooms goal <roomId> [--title "<title>"] [--objective "<text>"] [--acceptance "crit1,crit2"] [--decision "<summary>" [--decided-by owner]] [--resolve-question <id>] [--expected-revision <n>] --json
nous rooms task <roomId> --task-id t1 --title "Implement API" [--assignee coder] [--depends-on t0] [--status todo|running|review|done|failed|cancelled] [--verify-command "pnpm test"] [--verify-passed] [--summary "<text>"] --json
nous rooms dispatch <roomId> [--tasks t1,t2] [--cwd <dir>] [--sandbox|--no-sandbox] --json
nous rooms pause <roomId> --json
nous rooms resume <roomId> --json
nous rooms archive <roomId> --json

# Promote an existing session or Multi-Lane Race into a Collaboration Room / Council
nous session promote-to-room --session <sessionId> [--kind group|council] [--title "<title>"] [--floor-policy directed|council|open] [--bots bot_a,bot_b] [--objective "<text>"] --json
nous races promote-to-council <raceId> [--title "<title>"] [--chair <handle>] [--auto-wake-critique] [--no-diffs] --json
```

## Workstreams (Multi-Bot Workflows, On-Demand Docs & Cold Archiving)
```bash
# List built-in workstream blueprints, and create/inspect/manage workstreams
nous workstreams blueprints --json
nous workstreams list [--status active|archived|all] --json
nous workstreams create --title "Auth v2 Migration" [--blueprint feature-delivery] --phase planning --coordinator <botId> \
  [--brief "# Goals\n..." | --brief-file ./brief.md] --tags auth,backend --json
nous workstreams get <workstreamId> --json
nous workstreams trace <workstreamId> --json
nous workstreams update <workstreamId> [--title "<title>"] [--phase planning|in_progress|verifying|ready_to_archive] \
  [--coordinator <botId|clear>] [--brief "<md>" | --brief-file ./brief.md] [--tags <csv>] --json
nous workstreams bind <workstreamId> <sessionId> [--include-subtree] --json
nous workstreams search "Auth v2" [--status active|archived|all] [--limit 20] --json
nous workstreams delete <workstreamId> --json

# Launch staged sessions (use --context-mode minimal for independent review; --mode existing_worktree to reuse tracked worktree)
nous workstreams session <workstreamId> --bot <botId> --title "Implementation" --stage dev \
  --context-mode standard --project <projectId> --mode new_worktree --branch feat/auth-v2 --base-ref main --json
nous workstreams session <workstreamId> --bot <reviewerBotId> --title "Independent Review" --stage review \
  --context-mode minimal --project <projectId> --mode existing_worktree [--worktree-path <absPath>] --json

# Manage on-demand workstream docs (<= 64 KiB each, loaded on demand to keep prompts lean)
nous workstreams doc list <workstreamId> --json
nous workstreams doc write <workstreamId> api-contract --title "API Contract" [--content "<md>" | --file ./api.md | --allow-empty] --json
nous workstreams doc read <workstreamId> api-contract --json
nous workstreams doc delete <workstreamId> api-contract --json

# Closure synthesis & safe cold archiving (probes live Git cleanliness/merge status across linked worktrees)
nous workstreams generate-closure <workstreamId> [--mode deterministic|bot] --json
nous workstreams archive-preview <workstreamId> --json
nous workstreams archive <workstreamId> [--summary "<md>" | --summary-file ./closure.md] \
  [--keep-sessions] [--cancel-running] [--remove-worktrees <wtId1,wtId2>] [--force-worktrees <wtId2>] --json
nous workstreams reopen <workstreamId> [--restore-sessions] --json

# Pre-warmed Git worktree pools (preserves root & workspace sub-package node_modules; opt-in --hydrate-deps runs pnpm install --frozen-lockfile --prefer-offline inside slots lacking node_modules)
nous worktree pool warmup [--node <nodeId>] --repo <absRepoPath> --pool <absPoolRoot> --slots 3 [--base main] [--hydrate-deps] --json
```

## Cross-Hub Federation Observability
```bash
# Inspect sanitized configured federation peers, DLP status, and cross-Hub delegations
nous federation peers --json
nous federation delegations [--status active|pending|running|completed|failed|cancelled] [--limit 50] --json
nous federation overview [--limit 50] --json
```

## IM Channel Bridge Management Console
```bash
# List registered IM channel adapters with sanitized live health, binding counts, and runtime routing config (zero secrets)
nous channels list --json

# Inspect, rebind, or unbind external conversation -> Nous session bindings
nous channels bindings <channelId> --json
nous channels rebind <channelId> --key <conversationKey> --session <sessionId> --json
nous channels unbind <channelId> --key <conversationKey> --json

# Send an owner-only connectivity test ping through a channel adapter (returns 501 NOT_SUPPORTED if unimplemented)
nous channels test <channelId> [--chat <targetChatId>] [--text "Ping from Nous"] --json

# Live-update non-owner security policy (`read_only_l0` | `ignore`) or default routing Bot without Hub restart
nous channels config --non-owner-mode read_only_l0 --default-bot <botId> --json
```

