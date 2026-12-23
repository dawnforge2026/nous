export const CLI_VERSION = "0.6.1";

export const CLI_SKILLS_MANUAL = `# Nous Agent OS CLI Skill Manual (v${CLI_VERSION})

This manual is version-bound to the installed \`nous\` binary. Always use \`--json\` when calling from an AI agent (errors also emit \`{"ok":false,"error":"..."}\`).

## Skill Discovery & External AI Integration (\`agentskills.io\`)

- \`nous skills list --json\` — List bundled skills (single external entrypoint \`nous\` with on-demand \`references/*.md\` + internal platform meta-skills).
- \`nous skills get [name] --json\` — Print this full CLI manual (no args), a skill (\`nous\`), or an on-demand reference (\`nous/browser\`, \`nous/pty\`, \`nous/timemachine\`, \`nous/ops\`).
- \`nous skills install --target claude|codex|antigravity|cursor|agents|all [--include-meta] --json\` — Install the single \`nous\` skill (~55 tokens always-loaded + zero-cost \`references/*.md\`) into external AI auto-discovery directories.
- \`nous schema\` — Print JSON metadata for all CLI commands, bundled skills, and RPC methods.

## Node Diagnostics, Dual-Instance Profiles & 3-OS Deployment

- \`nous doctor --json\` — Inspect local node capabilities (Node, Git, herdr-core, agent-browser, ACP adapters, OS sandbox, Chrome).
- \`nous doctor --sync [--dry-run] [--install-npm] --json\` — Align local node binaries to \`binary-manifest.json\` with strict SHA-256 verification.
- \`nous profile init --profile work|home --json\` — Scaffold a 100% physically isolated instance (separate DB, Artifact Store, Knowledge Git repo, Keys, Browser profiles, 0600 credentials).
- \`nous profile validate --profiles work,home --json\` — Assert zero shared paths, credentials, or ports between dual instances.
- \`nous deploy render --profile work|home --os linux|macos|windows --role hub|node|all-in-one [--cli-entry <path>] [--node-bin <path>]\` — Render 3-OS daemon definitions.
- \`nous all-in-one --profile home --web-dist apps/web/dist [--public-base-url <url>]\` — Start Hub + local Node Agent + Web PWA together.
- \`nous hub start --profile work --web-dist apps/web/dist [--public-base-url <url>]\` / \`nous node start --profile work [--enroll-token <token>]\`.

## Sessions, Bots, Projects, Inbox & Execution

- \`nous inbox --json\` — Unified Needs You inbox (pending L2 approvals, proposed knowledge drafts, offline nodes, failed jobs).
- \`nous nodes list --json\` / \`nous nodes repos --node <nodeId> [--depth 2] --json\` / \`nous nodes enroll-token [--ttl 900] [--max-uses 1] --json\` / \`nous bots list --json\`
- \`nous bots create --name dev --node node-local --provider codex-acp --model gpt-5.4 --home ~/.nous/bots/dev [--acp-policy auto_l1|strict_ask|bypass] --json\`
- \`nous bots update <idOrName> [--model <model>] [--effort <effort>] [--node <nodeId>] [--policy L0|L1|L2] [--acp-policy auto_l1|strict_ask|bypass|clear] [--skills <csv>] --json\`
- \`nous bots delete <idOrName> --json\`
- \`nous providers models --json\` / \`nous updates latest [--force] --json\`
- \`nous projects list --json\` / \`nous projects add --name <name> --node <nodeId> --repo <absPath> [--branch main] [--bot <botId>] --json\`
- \`nous projects update <projectId> [--name <name>] [--branch <branch>] [--bot <botId>] --json\` / \`nous projects delete <projectId> --json\`
- \`nous projects session <projectId> [--mode new_worktree|main_checkout|existing_worktree] [--worktree <absPath>] [--bot <botId>] [--branch <branch>] [--title "<title>"] --json\`
- \`nous session list [--active|--archived] --json\` / \`nous session create --bot <botId> [--title "<title>"] --json\`
- \`nous session update --session <sessionId> [--title "<title>"] [--archive|--unarchive] [--pin|--unpin] --json\` / \`nous session delete --session <sessionId> --json\`
- \`nous session send --session <sessionId> [--cwd <absPath>] --prompt "<text>" [--artifact <artId...>] [--acp-policy <policy>] --request-id <id> --json\`
- \`nous session steer --session <sessionId> [--text "<instruction>"] [--artifact <artId...>] --json\`
- \`nous session events --session <sessionId> [--tail <n>] [--after-seq <n>] [--limit <n>] [--include-superseded] --json\`
- \`nous session switch-model --session <sessionId> --model <model> [--provider <provider>] [--effort low|medium|high|xhigh] --json\`
- \`nous session cancel --session <sessionId> --json\`
- \`nous approve --approval <approvalId> --session <sessionId> --decision allow_once|allow_session|reject --json\`
- \`nous exec --node <nodeId> --cwd <absPath> --cmd <binary> [--args "..."] [--sandbox|--no-sandbox] --json\`
- Pass \`--token <token>\` or set \`NOUS_API_TOKEN\` (auto-loaded from profile \`0600 credentials.env\` when \`NOUS_PROFILE\` is set).

## Remote Browser (\`agent-browser\`), Persistent PTY (\`herdr-core\` + built-in interactive PTY) & Git Time Machine

- \`nous browser lease --node <nodeId> --profile <profileId> --session <sessionId> [--url <url>] --json\`
- \`nous browser action --node <nodeId> --lease <leaseId> --action open|snapshot|click|fill|get_text|errors|insert_text [--target <ref>] [--value <text>] [--delta] --json\`
- \`nous browser sso-probe --node <nodeId> --profile <profileId> --url <checkUrl> --json\`
- \`nous browser release --node <nodeId> --lease <leaseId> --json\`
- \`nous pty list|run|read|write|kill --node <nodeId> ... --json\` (\`run\` supports optional \`--cwd\`/\`--cmd\`/\`--mode auto|interactive|herdr\`)
- \`nous worktree create|list|remove|status|diff --node <nodeId> ... --json\`
- \`nous timemachine checkpoints|diff|rollback --session <sessionId> [--worktree <dir>] ... --json\` (\`rollback --turn 0\` restores \`HEAD\`)

## Knowledge, FTS5 Search, Observatory & Cron

- \`nous search "<query>" --json\` — Bilingual Chinese + code FTS5 trigram search with \`<mark>\` snippets & per-session deduplication.
- \`nous knowledge context [--bot <botId>] --json\` / \`nous knowledge skill <name> [--bot <botId>] [--ref <path>] --json\`
- \`nous knowledge tree [--bot <botId>] --json\` / \`nous knowledge read [--bot <botId>] --path <relPath> --json\`
- \`nous knowledge write [--bot <botId>] --path <relPath> --content "<md>"|--file <absPath> [--confirm-global] --json\`
- \`nous knowledge delete [--bot <botId>] --path <relPath> [--confirm-global] --json\` / \`nous knowledge revert <commitOid> --json\`
- \`nous drafts list [--status proposed] --json\` / \`nous drafts approve|reject <draftId> --json\`
- \`nous observatory status --json\` / \`nous observatory compact [--days 30] --json\`
- \`nous cron list|add|update|run|tick|delete --json\` (\`add\`/\`update\` support \`--timezone <IANA>\`, e.g. \`Asia/Shanghai\`; \`run <id>\` triggers immediately)
`;
