export const CLI_VERSION = "0.4.0";

export const CLI_SKILLS_MANUAL = `# Nous Agent OS CLI Skill Manual (v${CLI_VERSION})

This manual is version-bound to the installed \`nous\` binary. Always use \`--json\` when calling from an AI agent.

## Quick Commands

- \`nous doctor --json\` — Inspect local node capabilities (Node, Git, herdr-core, agent-browser, ACP adapters, OS sandbox, Chrome).
- \`nous doctor --sync [--dry-run] [--install-npm] --json\` — Align local node binaries to \`binary-manifest.json\` with strict SHA-256 verification.
- \`nous profile init --profile work|home --json\` — Scaffold a 100% physically isolated instance (separate DB, Artifact Store, Knowledge Git repo, Keys, Browser profiles, 0600 credentials).
- \`nous profile validate --profiles work,home --json\` — Assert zero shared paths, credentials, or ports between dual instances.
- \`nous deploy render --profile work|home --os linux|macos|windows --role hub|node|all-in-one\` — Render 3-OS production daemon definitions (Linux \`systemd --user\`, macOS \`LaunchAgent Aqua\`, Windows Task Scheduler \`InteractiveToken\`).
- \`nous skills get\` — Print this version-matched manual.
- \`nous schema\` — Print JSON metadata for all supported RPC methods.
- \`nous all-in-one --profile home --web-dist apps/web/dist\` — Start Hub + local Node Agent + Web PWA together in an isolated profile.
- \`nous hub start --profile work --web-dist apps/web/dist\` — Start the central Hub control plane for an isolated profile.
- \`nous node start --profile work\` — Start a local execution Node Agent bound to an isolated profile.
- \`nous nodes list --hub http://127.0.0.1:8787 --json\` — List registered nodes and online status.
- \`nous bots create --name dev --node node-local --provider codex-acp --model gpt-5-codex --home ~/.nous/bots/dev --json\`
- \`nous session create --bot <botId> --json\` — Create an isolated session.
- \`nous session send --session <sessionId> --cwd <absPath> --prompt "<text>" --json\` — Submit an idempotent turn.
- \`nous session events --session <sessionId> --json\` — Read durable session events.
- \`nous session switch-model --session <sessionId> --model <model> [--provider <provider>] [--effort low|medium|high|xhigh] --json\`
- \`nous session cancel --session <sessionId> --json\` — Cascade-cancel the session tree and fence stale events.
- \`nous approve --approval <approvalId> --session <sessionId> --decision allow_once|allow_session|reject --json\`
- \`nous exec --node <nodeId> --cwd <absPath> --cmd <binary> [--args "..."] [--no-sandbox] --json\` — Run non-interactive streaming host.exec.
- \`nous search "<query>" --json\` — Search historical sessions (FTS5 trigram bilingual Chinese + code).
- \`nous knowledge context --json\` — View compiled L1 (SOUL.md) + L2 (INVARIANTS.md) + L3 skill index.
- \`nous knowledge skill <name> --json\` — Load a full L3 SKILL.md on demand.
- \`nous drafts list [--status proposed] --json\` — List distilled knowledge proposals awaiting owner review.
- \`nous drafts approve <draftId> --json\` — Validate and commit an approved skill/invariant into the isolated Knowledge Git repo.
- \`nous drafts reject <draftId> --json\` — Reject a knowledge proposal.
- \`nous cron list|add|tick|delete --json\` — Manage Hub-side scheduled cron jobs (turns & cold compaction).
`;
