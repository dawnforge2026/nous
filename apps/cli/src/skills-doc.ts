export const CLI_VERSION = "0.9.0";

export const CLI_SKILLS_MANUAL = `# Nous Agent OS CLI Skill Manual (v${CLI_VERSION})

This manual is version-bound to the installed \`nous\` binary. Always use \`--json\` when calling from an AI agent (errors also emit \`{"ok":false,"error":"..."}\`).

## Skill Discovery & External AI Integration (\`agentskills.io\`)

- \`nous skills list --json\` — List bundled skills (single external entrypoint \`nous\` with on-demand \`references/*.md\` + internal platform meta-skills).
- \`nous skills get [name] --json\` — Print this full CLI manual (no args), a skill (\`nous\`), or an on-demand reference (\`nous/browser\`, \`nous/computer\`, \`nous/pty\`, \`nous/timemachine\`, \`nous/ops\`).
- \`nous skills install --target claude|codex|antigravity|cursor|agents|all [--include-meta] --json\` — Install the single \`nous\` skill (~55 tokens always-loaded + zero-cost \`references/*.md\`) into external AI auto-discovery directories.
- \`nous schema\` — Print JSON metadata for all CLI commands, bundled skills, and RPC methods.
- \`nous status [--watch [seconds]] [--no-color] [--json]\` — Live cluster dashboard showing Hub health, execution nodes (CPU/RAM/CUA badges), active & needs-you sessions, and Needs You attention counts/summaries.
- \`nous completion <bash|zsh|fish>\` — Generate auto-introspected shell completion scripts dynamically from live CLI commands, subcommands, aliases, and flags.

## Node Diagnostics, Dual-Instance Profiles & 3-OS Deployment

- \`nous doctor --json\` — Inspect local node capabilities (Node, Git, herdr-core, agent-browser, ACP adapters, OS sandbox, Chrome, desktop-cua).
- \`nous doctor --sync [--dry-run] [--install-npm] --json\` — Align local node binaries to \`binary-manifest.json\` with strict SHA-256 verification.
- \`nous profile init --profile work|home --json\` — Scaffold a 100% physically isolated instance (separate DB, Artifact Store, Knowledge Git repo, Keys, Browser profiles, 0600 credentials).
- \`nous profile validate --profiles work,home --json\` — Assert zero shared paths, credentials, or ports between dual instances.
- \`nous deploy render --profile work|home --os linux|macos|windows --role hub|node|all-in-one [--cli-entry <path>] [--node-bin <path>]\` — Render 3-OS daemon definitions.
- \`nous all-in-one --profile home --web-dist apps/web/dist [--public-base-url <url>]\` — Start Hub + local Node Agent + Web PWA together.
- \`nous hub start --profile work --web-dist apps/web/dist [--public-base-url <url>]\` / \`nous node start --profile work [--enroll-token <token>]\`.
- \`nous lifecycle restart [--profile <name>] [--target hub|node|all] [--detached] [--report-session <id>] [--health-timeout-sec 30] --json\` — Cross-platform detached self-restart (Linux \`systemd-run --user\`, macOS detached/LaunchAgent, Windows detached/Scheduled Task) with post-restart session resume.
- \`nous lifecycle upgrade --from-release <vX.Y.Z> | --from-local <dir-or-ref> [--profile <name>] [--target hub|node|all] [--detached] [--report-session <id>] [--health-timeout-sec 30] [--no-rollback] --json\` — Safe self-upgrade with online SQLite \`.backup()\`, strict \`SHA256SUMS.txt\` verification, 30s anti-brick auto-rollback watchdog, and durable post-restart session resume.
- \`nous lifecycle status [<operationId>] [--profile <name>] [--local] --json\` — Inspect lifecycle progress & rollback diagnostics (queries Hub API with local status JSON + SQLite fallback during restarts).
- **Controlled Self-Lifecycle MCP Tool (\`nous_lifecycle_manage\`)**: Privileged opt-in tool gated behind \`toolGroups: ["lifecycle"]\` (never exposed to regular bots or default presets), hard-blocked for \`L0\`, with mandatory per-call Owner \`L2\` approval for \`restart\` and \`upgrade\` (\`status\` read-only) returning an \`async_handoff\` receipt for automatic post-restart resume.

## Sessions, Bots, Projects, Workstreams, Inbox & Execution

- \`nous inbox --json\` — Unified Needs You inbox (pending structured decisions \`pendingDecisions\`, pending L2 approvals with \`matchedRule\`/\`matchedSnippet\`, pending browser takeovers \`pendingTakeovers\`, proposed knowledge drafts with source Bot, offline nodes, active failed jobs).
- \`nous inbox answer <decisionId> [--option <id...>] [--text "<text>"] --json\` / \`nous inbox dismiss <decisionId> [--reason "<text>"] --json\`
- \`nous decisions list [--status pending|answered|dismissed|superseded|all] [--session <sessionId>] [--bot <botId>] --json\` / \`nous decisions answer <decisionId> [--option <id...>] [--text "<text>"] --json\` / \`nous decisions dismiss <decisionId> [--reason "<text>"] --json\`
- **Structured Decision Cards (\`nous_ask_decision\`)**: Base \`L1\` Hub MCP tool (\`L0\` blocked) enabling Bots to pause via \`async_handoff\` and ask structured single-select or multi-select questions (2..8 options + optional custom text) in chat and Needs You; answering atomically resolves and resumes the session.
- \`nous approvals list [--session <sessionId>] [--limit 50] --json\` / \`nous jobs dismiss <jobId> --json\` / \`nous jobs dismiss-failed [--ids <csv>] --json\`
- \`nous nodes list --json\` / \`nous nodes repos --node <nodeId> [--depth 2] --json\` / \`nous nodes enroll-token [--ttl 900] [--max-uses 1] --json\` / \`nous nodes doctor --node <nodeId> --json\` (Owner-only remote node capability & dependency diagnostics) / \`nous nodes doctor-sync --node <nodeId> [--scope browser|all] [--dry-run] --json\` (Owner-only remote dependency sync; refreshes node capabilities without restarting) / \`nous nodes dismiss-offline <nodeId> --json\` / \`nous nodes delete <nodeId> [--force] --json\`
- \`nous nodes files-tree --node <nodeId> --cwd <absPath> [--path <relPath>] --json\` / \`nous nodes files-content --node <nodeId> --cwd <absPath> --path <relPath> --json\`
- \`nous devices list [--status all|active|revoked] --json\` / \`nous devices pair-ticket [--ttl <15..300>] [--hub-name "<name>"] [--scopes full] --json\` / \`nous devices rotate-token --device <deviceId> --json\` / \`nous devices mute-session --device <deviceId> --session <sessionId> [--unmute] --json\` / \`nous devices revoke <deviceId> --json\` — Manage QR-paired mobile/desktop client devices, one-time 60s pairing tickets, zero-downtime token rotation, per-session push mute, and instant revocation.
- \`nous bots list --json\`
- \`nous bots create --name dev --node node-local --provider codex-acp --model gpt-5.4 --home ~/.nous/bots/dev [--description "<role>"] [--default-project <projectId>] [--policy L0|L1] [--acp-policy auto_l1|strict_ask|bypass] [--token-budget <n>] [--tool-groups <csv|preset>] --json\`
- \`nous bots update <idOrName> [--description "<role>"] [--default-project <projectId|clear>] [--model <model>] [--effort <effort>] [--node <nodeId>] [--policy L0|L1] [--acp-policy auto_l1|strict_ask|bypass|clear] [--token-budget <n>] [--tool-groups <csv|preset|clear>] [--skills <csv>] --json\`
- \`nous bots mcp list|add|remove|probe --bot <idOrName> [--name <name>] [--type http|sse|stdio] [--url <url>] [--header k=v] [--command <cmd>] [--args <csv|json>] [--env k=v] [--probe] --json\` — Manage and connectivity-probe per-Bot external MCP servers (sensitive headers/env masked in responses; \`nous-hub\` reserved; cloud-metadata SSRF blocked).
- **Cache-Safe MCP Tool Pruning (\`toolGroups\`)**: Configure per-Bot MCP tool groups (\`core,delegation,workstream,git,browser,computer,channel,scheduling,decisions\`, plus privileged opt-in \`lifecycle\`) or role presets (\`all\`, \`coordinator\`, \`coder\`, \`ops-cua\`, \`readonly\`). Effective groups are frozen onto each session at creation time, intersected with \`L0\` read-only bounds and cluster \`desktopCua\` capability, and serialized in deterministic ASCII order with \`listChanged: false\` so LLM KV Prefix Cache hit rates stay optimal.
- \`nous bots delete <idOrName> --json\`
- **Plan B Permissions**: Bot capability is two-state (\`L0\` hard read-only vs \`L1\` read/write with mandatory Owner approval on all \`L2\` high-risk actions; legacy \`L2\` behaves identically to \`L1\`). Local \`--acp-policy bypass\` never overrides \`L0\` read-only bounds or Hub \`L2\` tools, and delegations monotonically narrow permissions.
- **Root Token Budget & Recovery**: Bots default to \`--token-budget 10000000\` (\`0 = unlimited\`) using cache-weighted effective token billing where cached prompt tokens count at \`0.1x\`. When a session tree hits \`ROOT_TOKEN_BUDGET_EXCEEDED\`, pass \`nous session send ... --allow-new-root\` to rotate cleanly to a fresh root session while preserving unconsumed child reports and IM channel bindings.
- \`nous providers models --json\` / \`nous updates latest [--force] [--endpoint <http(s)Url>] --json\`
- \`nous projects list --json\` / \`nous projects add --name <name> --node <nodeId> --repo <absPath> [--branch main] [--bot <botId>] --json\`
- \`nous projects update <projectId> [--name <name>] [--branch <branch>] [--bot <botId>] --json\` / \`nous projects delete <projectId> --json\`
- \`nous projects session <projectId> [--mode new_worktree|main_checkout|existing_worktree] [--worktree <absPath>] [--bot <botId>] [--branch <branch>] [--title "<title>"] [--workstream <workstreamId>] [--stage <tag>] [--context-mode standard|minimal] --json\`
- \`nous session list [--active|--archived] --json\` / \`nous session get --session <sessionId> --json\` / \`nous session rollover-chain <sessionId> --json\` / \`nous session export --session <sessionId> [--format markdown|jsonl|trace_bundle] [--chain|--no-chain] [--out <file>]\` / \`nous session create --bot <botId> [--title "<title>"] [--workstream <workstreamId>] [--stage <tag>] [--context-mode standard|minimal] --json\`
- \`nous session update --session <sessionId> [--title "<title>"] [--archive|--unarchive] [--pin|--unpin] [--workstream <workstreamId|clear> [--include-subtree]] [--stage <tag|clear>] [--context-mode standard|minimal] --json\` / \`nous session delete --session <sessionId> --json\`
- \`nous session send --session <sessionId> [--cwd <absPath>] --prompt "<text>" [--artifact <artId...>] [--acp-policy <policy>] [--allow-new-root] --request-id <id> --json\`
- \`nous session broadcast --bots <id1,id2,...> --prompt "<text>" [--title "<title>"] [--workstream <workstreamId>] [--project <projectId>] [--artifact <artId...>] [--request-id <id>] --json\` — Fan out the same prompt concurrently to 2..6 Bots in independent sessions for parallel comparison.
- \`nous session steer --session <sessionId> [--text "<instruction>"] [--artifact <artId...>] --json\`
- \`nous session events --session <sessionId> [--tail <n>] [--after-seq <n>] [--before-seq <n>] [--limit <n>] [--include-superseded] --json\`
- \`nous session switch-model --session <sessionId> --model <model> [--provider <provider>] [--effort low|medium|high|xhigh] --json\`
- \`nous session cancel --session <sessionId> --json\`
- \`nous approve --approval <approvalId> --session <sessionId> --decision allow_once|allow_session|allow_tree|reject --json\`
- \`nous approval-grants list [--session <sessionId>] [--bot <botId>] [--scope-kind lane|tree|bot] --json\`
- \`nous approval-grants revoke <grantId> --json\`
- \`nous bots approval-rules <botIdOrName> [--safe-clean-roots <csv>] [--protected-branches <csv>] [--rule-override rule=mode] --json\`
- \`nous exec --node <nodeId> --cwd <absPath> --cmd <binary> [--args "..."] [--sandbox|--no-sandbox] --json\`
- Pass \`--token <token>\` or set \`NOUS_API_TOKEN\` (auto-loaded from profile \`0600 credentials.env\` when \`NOUS_PROFILE\` is set).

## Workstreams (Multi-Bot Workflows, On-Demand Docs & Cold Archiving)

- \`nous workstreams blueprints --json\` — List built-in workstream blueprints/playbooks with default briefs and starter docs.
- \`nous workstreams list [--status active|archived|all] --json\` — List active or archived workstreams with session/doc/worktree counts.
- \`nous workstreams create --title "<title>" [--blueprint <id>] [--phase planning|in_progress|verifying|ready_to_archive] [--coordinator <botId>] [--brief "<md>"|--brief-file <path>] [--tags <csv>] --json\` — Create a workstream (optionally seeding default brief & starter docs from a built-in blueprint; single-writer \`briefMd\` <= 8 KiB when \`--coordinator\` is set).
- \`nous workstreams get <workstreamId> --json\` — Inspect workstream brief, on-demand docs index, staged sessions, and tracked cross-repo worktrees.
- \`nous workstreams trace <workstreamId> --json\` — Inspect aggregated multi-Bot collaboration topology, 4-quadrant FinOps token costs, and anomalies across all task trees in a workstream.
- \`nous workstreams update <workstreamId> [--title "<title>"] [--phase planning|in_progress|verifying|ready_to_archive] [--coordinator <botId|clear>] [--brief "<md>"|--brief-file <path>] [--tags <csv>] --json\`
- \`nous workstreams bind <workstreamId> <sessionId> [--include-subtree] --json\` — Bind an existing session (and optionally its entire delegation/rollover subtree) to an active workstream.
- \`nous workstreams delete <workstreamId> --json\` — Delete workstream record (detaches sessions/worktrees without deleting code on disk).
- \`nous workstreams search "<query>" [--status active|archived|all] [--limit <n>] --json\` — Two-hop cold search (hop 1: workstream titles, briefs, docs, and closure summaries via FTS5).
- \`nous workstreams session <workstreamId> [--bot <botId>] [--title "<title>"] [--stage <tag>] [--context-mode standard|minimal] [--project <projectId>] [--mode new_worktree|existing_worktree|main_checkout] [--branch <branch>] [--base-ref <ref>] [--worktree-path <path>] --json\` — Launch a staged session (use \`--context-mode minimal\` for fresh-eyes review or \`--mode existing_worktree\` to reuse a tracked worktree).
- \`nous workstreams doc list <workstreamId> --json\` / \`nous workstreams doc read <workstreamId> <slug> --json\`
- \`nous workstreams doc write <workstreamId> <slug> --title "<title>" [--content "<md>"|--file <path>] --json\` / \`nous workstreams doc delete <workstreamId> <slug> --json\`
- \`nous workstreams generate-closure <workstreamId> [--mode deterministic|bot] --json\` — Synthesize structured closure summary and candidate reusable Skill drafts from brief, docs, and session conclusions.
- \`nous workstreams archive-preview <workstreamId> --json\` — Probe live Git health (clean/dirty/unmerged/offline) across linked worktrees and preview deterministic closure summary.
- \`nous workstreams archive <workstreamId> [--summary "<md>"|--summary-file <path>] [--keep-sessions] [--cancel-running] [--remove-worktrees <csv>] [--force-worktrees <csv>] --json\` — Freeze brief, archive sessions, index closure summary, and safely reclaim selected worktrees.
- \`nous workstreams reopen <workstreamId> [--restore-sessions] --json\` — Reactivate an archived workstream.
- \`nous federation peers --json\` / \`nous federation delegations [--status active|pending|running|completed|failed|cancelled] [--limit <n>] --json\` / \`nous federation overview [--limit <n>] --json\` — Inspect sanitized Cross-Hub Federation peers, DLP status, summary counters, and external delegations.

## Remote Browser (\`agent-browser\`), Persistent PTY (\`herdr-core\` + built-in interactive PTY) & Git Time Machine

- **Native MCP Browser Tools (for Bots via Hub ControlledToolGateway)**: \`nous_browser_open\`, \`nous_browser_act\`, \`nous_browser_inspect\`, \`nous_browser_sso_probe\`, \`nous_browser_close\`, \`nous_browser_request_takeover\` — base level \`L1\` (Owner sessions only; \`L0\` blocked), automatic session-bound lease lifecycle & \`node.register\` reconcile; \`nous_browser_act(action="upload")\` escalates to \`L2\` Owner approval with fail-closed \`allowedRoots\` + sensitive-file blocking; \`screenshot\` returns compact \`ArtifactRef\` (never raw base64).
- **Async Human Takeover Lifecycle (\`nous_browser_request_takeover\`)**: Non-blocking handoff — Bot requests takeover and ends its turn immediately; Hub pauses the lease & session (\`paused\`), captures an optional redacted thumbnail, and notifies Cockpit (\`#/browser?node=<nodeId>&profile=<profileId>&lease=<leaseId>&takeover=<takeoverId>\`), Needs You, and bound IM channels (zero \`apiToken\` in links); while the user interacts, Hub holds an exclusive \`interactiveProfileLock\` so sibling Bots fast-fail instead of hijacking input focus; once the user completes/hands back, Hub validates generation fencing and automatically resumes the Bot with an idempotent continuation turn.
- \`nous browser profiles [--node <nodeId>] [--include-size] --json\` / \`nous browser tabs --profile <profileId> [--node <nodeId>] --json\` (non-launching live profile/tab inspection)
- \`nous browser tabs focus --profile <profileId> --target <tabId|label> [--node <nodeId>] --json\` / \`nous browser tabs close --profile <profileId> --target <tabId|label> [--node <nodeId>] --json\`
- \`nous browser navigate --profile <profileId> --action open|back|forward|reload [--url <url>] [--lease <leaseId>] [--node <nodeId>] --json\`
- \`nous browser takeovers list [--status open|all|waiting_human|in_progress|completed|cancelled|expired|superseded] [--session <sessionId>] [--node <nodeId>] [--profile <profileId>] --json\`
- \`nous browser takeovers complete <takeoverId> [--probe] [--check-url <url>] [--login-pattern <regex>] [--note <text>] --json\` / \`nous browser takeovers cancel <takeoverId> [--reason <text>] --json\`
- \`nous browser lease --node <nodeId> --profile <profileId> --session <sessionId> [--url <url>] [--allowed-domains <domains...>] [--ephemeral] --json\` (\`--ephemeral\` enables stateless native \`--allowed-domains\` containment without \`--profile\`)
- \`nous browser action --node <nodeId> --lease <leaseId> --action <action> [--target <ref>] [--value <text>] [--selector <css>] [--direction up|down|left|right] [--amount <px>] [--by value|label] [--files <p1,p2>] [--wait-mode selector|text|url|load] [--wait-state visible|hidden|attached|detached] [--load-state domcontentloaded|load|networkidle] [--timeout-ms <ms>] [--dialog-action status|accept|dismiss] [--filter <pat>] [--limit <n>] [--clear] [--delta] [--full-page] [--annotate] [--no-observe] --json\` (all 23 actions: \`open|back|forward|reload|get_url|snapshot|get_text|screenshot|errors|console|network|click|dblclick|hover|fill|insert_text|press|select|scroll|upload|wait|frame|dialog\`)
- \`nous browser sso-probe --node <nodeId> --profile <profileId> --url <checkUrl> [--login-pattern /login] [--expected-selector <sel>] --json\`
- \`nous browser release --node <nodeId> --lease <leaseId> --json\`
- \`nous pty list|run|read|write|kill --node <nodeId> ... --json\` (\`run\` supports optional \`--cwd\`/\`--cmd\`/\`--mode auto|interactive|herdr\`)
- \`nous worktree create|list|remove|status|diff|commits|commit-diff|stage --node <nodeId> ... --json\` (\`status\` accepts optional \`--repo <absPath> --base <ref>\` for merge-base checks; \`commits\` lists branch commit log; \`commit-diff --sha <sha>\` inspects a single commit patch; \`stage --paths <csv> [--unstage]\` safely stages/unstages files)
- \`nous timemachine checkpoints|diff|rollback --session <sessionId> [--worktree <dir>] [--turn <n>] [--ref <refName>] [--chat-only] --json\` (supports non-worktree chat-only rollback, \`--chat-only\` on worktree sessions to leave files untouched, and automatic checkpoint ref lookup when \`--ref\` is omitted; \`--turn 0\` restores \`HEAD\` on worktree sessions)

## Native Desktop CUA (Opt-In macOS / Windows GUI Control)

- **Native MCP Desktop CUA Tools (for Bots via Hub ControlledToolGateway)**: \`nous_computer_capabilities\`, \`nous_computer_apps\`, \`nous_computer_windows\`, \`nous_computer_snapshot\`, \`nous_computer_screenshot\`, \`nous_computer_click\`, \`nous_computer_type_text\`, \`nous_computer_press_key\`, \`nous_computer_scroll\`, \`nous_computer_focus\`, \`nous_computer_move_resize\`, \`nous_computer_launch_app\` — opt-in (\`profile.node.desktopCua.enabled: false\` by default), all base \`L1\` (\`L0\` hard-blocked), async \`computer.preflight\` policy evaluation (\`L1\` on explicit verified \`allowlistApps\`, per-app scoped \`L2\` with \`approvalScopeKey = verifiedAppId\` & \`denyAllowSession\` on unlisted/sensitive apps), immutable node-side hard-denylist (\`APP_DENYLISTED\` for password managers & OS security agents), password field redaction (\`[REDACTED_PASSWORD]\`) + bitmap masking + \`PASSWORD_FIELD_BLOCKED\`, 15m TTL \`ArtifactRef\` screenshots (zero raw base64), \`type_text\` redaction from approval summaries & SQLite logs, non-loopback cleartext \`ws://\` TLS guard (\`INSECURE_TRANSPORT_BLOCKED\`), and strict disjoint \`allowlistApps\` isolation when dual \`work\`/\`home\` profiles both enable Desktop CUA.
- \`nous computer capabilities [--node <nodeId>] --json\` — Probe desktop CUA provider (\`macos-ax\`|\`windows-uia\`|\`linux-atspi\`), TCC/session permissions, and lock state (\`DESKTOP_SESSION_LOCKED\`, \`NO_ACTIVE_DISPLAY\`, \`WINDOWS_SESSION_0_UNSUPPORTED\`).
- \`nous computer apps [--node <nodeId>] --json\` — List running desktop applications with OS-verified identities.
- \`nous computer windows [--node <nodeId>] [--app <appId>] [--no-minimized] --json\` — List desktop windows with logical bounds, DPI scale, minimized, focused, and elevated flags.
- \`nous computer snapshot --window <windowId> [--node <nodeId>] [--max-depth <1..16>] [--all-nodes] [--delta] [--base-snapshot <id>] --json\` — Capture password-redacted accessibility tree (\`@uN\` refs, optional \`treeDiff\`).
- \`nous computer screenshot --window <windowId> [--node <nodeId>] [--annotated] [--format jpeg|png] [--quality <30..95>] [--max-width <320..1920>] --json\` — Capture password-masked window screenshot stored as 15m TTL \`ArtifactRef\`.
- \`nous computer action --action <click|double_click|right_click|set_value|type_text|press_key|scroll|focus|move_resize|launch_app> [--window <windowId>] [--node <nodeId>] [--target <@uN>] [--snapshot <id>] [--point-x <n> --point-y <n> --point-space image_px|window_norm] [--screenshot <id>] [--text <text>] [--keys <k1,k2>] [--direction up|down|left|right] [--amount <1..20000>] [--bounds <x,y,w,h>] [--app <appId>] [--focus-policy background_only|allow_focus] --json\` — Execute a structured native GUI action (see \`nous skills get nous/computer\` for macOS \`NousCuaHelper.app\` & Windows \`InteractiveToken\` operational notes).

## Knowledge, FTS5 Search, Traces, Observatory & Cron

- \`nous search "<query>" [--bot <botId>] [--workstream <workstreamId>] [--no-archived] [--limit <n>] --json\` — Bilingual Chinese + code FTS5 trigram search with \`<mark>\` snippets & per-session deduplication.
- \`nous knowledge context [--bot <botId>] --json\` / \`nous knowledge doctor [--bot <botId>] [--stale-days 90] --json\` / \`nous knowledge skill <name> [--bot <botId>] [--ref <path>] --json\`
- \`nous knowledge tree [--bot <botId>] --json\` / \`nous knowledge read [--bot <botId>] --path <relPath> --json\`
- \`nous knowledge write [--bot <botId>] --path <relPath> --content "<md>"|--file <absPath> [--confirm-global] --json\`
- \`nous knowledge delete [--bot <botId>] --path <relPath> [--confirm-global] --json\` / \`nous knowledge revert --sha <sha> --json\`
- \`nous knowledge history [--limit 20] [--path <relPath>] --json\` / \`nous knowledge diff <sha> --json\`
- \`nous knowledge doctor [--stale-days 90] --json\` / \`nous knowledge verify-invariant --scope <global|bot:slug> --id <invariantId> [--date YYYY-MM-DD] --json\`
- \`nous templates list [--bot <botId>] [--category <cat>] --json\` / \`nous templates show <slug> [--bot <botId>] --json\` / \`nous templates create --name <slug> --title "<title>" [--category <cat>] [--scope global|bot] [--bot <botId>] [--body "<text>"|--file <path>] --json\` / \`nous templates delete <slug> [--scope global|bot] [--bot <botId>] --json\` / \`nous templates render <slug> [--var key=val...] --json\` — Manage Git-backed slash prompt templates with \`{{variable}}\` substitution and built-in read-only fallbacks.
- \`nous drafts list [--status proposed] --json\` / \`nous drafts approve <draftId> [--scope bot|global] [--remove-invariants <ids...>] --json\` / \`nous drafts reject <draftId> --json\` (skill/invariant drafts default to \`--scope bot\`, writing to the source Bot's private knowledge repo)
- \`nous traces get <rootSessionId> --json\` — Inspect full-tree multi-Bot collaboration topology, 4-quadrant FinOps tokens, delegation edges, and anomalies.
- \`nous observatory [--range today|24h|7d|30d|all] [--bot <botId>] --json\` / \`nous observatory status [--range today|24h|7d|30d|all] [--bot <botId>] --json\` / \`nous observatory compact [--days 30] --json\`
- \`nous budget list|status|set|delete --json\` — Manage UTC daily/monthly USD cost budgets for global, bot, or workstream scopes and inspect live spend vs thresholds.
- \`nous cron list [--mode recurring|once] [--session <sessionId>] [--bot <botId>] [--active] --json\` / \`nous cron preview --expr "<5-field>" [--timezone <IANA>] [--count 5] --json\` / \`nous cron runs <cronId> [--limit 20] --json\` / \`nous cron add --name <name> [--expr "<5-field>" --timezone <IANA> | --once --in <dur>|--at <ISO> [--session <id>] [--auto-delete]] --kind turn --prompt "<text>" --json\` / \`nous cron update|run|tick|delete --json\`
- \`nous hooks list --json\` / \`nous hooks runs [--event <eventName>] [--hook <hookId>] [--session <sessionId>] [--outcome <outcome>] [--limit 50] --json\` / \`nous hooks test --event <eventName> [--tool <name>] [--prompt "<text>"] [--args '<json>'] [--bot <botId>] [--hook <hookId>] --json\` — Inspect, audit, and read-only dry-run Hub Lifecycle Hooks (Guard + Observer) with zero side effects.
- **One-Shot Delayed Wakeups (\`nous_schedule_wakeup\`, \`nous_schedule_list\`, \`nous_schedule_cancel\`)**: Native Hub MCP tools allowing L1+ Bots to schedule exact-once delayed self-wakeups (10s..7d or ISO-8601 \`runAt\`, capped at 20 pending per session) that automatically resume the target session without polling turns.
`;
