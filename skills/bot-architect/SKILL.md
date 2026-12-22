---
name: bot-architect
description: Design and register specialized Nous bots with clean least-privilege policies, dedicated home directories, and ACP providers.
---

# Bot Architect

Use this skill when creating a new long-lived Bot persona or partitioning responsibilities across execution nodes.

## Procedure
1. Inspect online nodes and real capabilities via `nous nodes list --json` and `nous doctor --json`.
2. Choose the narrowest permission policy (`L0` read-only, `L1` workspace write, `L2` explicit approval for external side effects).
3. Keep `SOUL.md` concise (~1 KB) and route reusable procedures to L3 `SKILL.md` files instead of bloating prompts.
4. Register the bot via `nous bots create --name <name> --node <nodeId> --provider <provider> --model <model> --home <dir> --policy <L0|L1|L2> --json`.
5. Keep `work` and `home` instances 100% physically isolated via `nous profile validate --profiles work,home --json`.
