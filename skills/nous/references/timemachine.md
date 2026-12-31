# Nous Time Machine & Worktrees (`nous worktree`, `nous timemachine`)

Nous captures a Hidden Git Ref (`refs/agentos/checkpoints/<sessionId>/turn/<n>`) after each turn using an isolated temporary `GIT_INDEX_FILE` — zero pollution to the user's staging area. Automatic per-turn checkpoints run **only** on sessions explicitly bound to a managed worktree (`worktreeId`), never blindly on arbitrary `.git` directories.

## Projects & One-Click Worktree Sessions
```bash
# Register a Git repository hosted on a connected node (or discover repos first via `nous nodes repos`)
nous nodes repos --node <nodeId> --json
nous projects add --name my-repo --node <nodeId> --repo <absRepoPath> --branch main --bot <botId> [--worktree-pool-root <absPoolRoot>] --json
nous projects create --name my-repo --node <nodeId> --repo <absRepoPath> --worktree-pool-root <absPoolRoot> --json
nous projects list --json
nous projects update <projectId> [--name <name>] [--branch <branch>] [--bot <botId>] [--worktree-pool-root <absPoolRoot|clear>] --json
nous projects delete <projectId> --json

# Create an isolated worktree or attach an existing worktree to a bound session
nous projects session <projectId> --mode new_worktree --branch feat/fix --title "Fix regression" --json
nous projects session <projectId> --mode existing_worktree --worktree <absWorktreePath> --json
```

## Managed Worktree Commands
```bash
# Create, list, inspect live status/diff, and remove Git worktrees on a target node
nous worktree create --node <nodeId> --repo <absRepoPath> --worktree <absWorktreePath> --branch <branch> [--base <ref>] --json
nous worktree clone-cow --node <nodeId> --source <absWorktreePath> --branch <newBranch> [--target <absTargetPath>] --json
nous worktree list --node <nodeId> --repo <absRepoPath> --json
nous worktree status --node <nodeId> --worktree <absWorktreePath> --json
nous worktree diff --node <nodeId> --worktree <absWorktreePath> --mode working_tree --json
nous worktree commits --node <nodeId> --worktree <absWorktreePath> [--base <ref>] [--limit 30] --json
nous worktree commit-diff --node <nodeId> --worktree <absWorktreePath> --sha <commitSha> --json
nous worktree stage --node <nodeId> --worktree <absWorktreePath> --paths <file1,file2> [--unstage] --json
nous worktree commit [--node <nodeId>] --worktree <absWorktreePath> -m "<message>" [--stage-all] --json
nous worktree discard [--node <nodeId>] --worktree <absWorktreePath> --paths <file1,file2> [--include-untracked] --json
nous worktree checkout [--node <nodeId>] --worktree <absWorktreePath> --branch <branch> [--create] [--base <ref>] --json
nous worktree push [--node <nodeId>] --worktree <absWorktreePath> [--remote origin] [--branch <branch>] [--set-upstream] --json
nous worktree pr-status [--node <nodeId>] --worktree <absWorktreePath> --json
nous worktree remove --node <nodeId> --repo <absRepoPath> --worktree <absWorktreePath> [--force] --json
nous worktree gc --repo <absRepoPath> [--dry-run] [--force] [--prune-checkpoints] --json
```

## Pre-Warmed Worktree Pool Commands
```bash
# Pre-warm 1..8 detached worktree slots with CoW/hardlinked root & workspace node_modules + .worktreeinclude preservation (pass --hydrate-deps to run pnpm install --frozen-lockfile --prefer-offline in slots lacking node_modules)
nous worktree pool warmup [--node <nodeId>] --repo <absRepoPath> --pool <absPoolRoot> --slots 3 [--base main] [--hydrate-deps] --json

# Inspect live pool slot states, HEAD OIDs, branches, and dependency preservation metadata
nous worktree pool status [--node <nodeId>] --repo <absRepoPath> --pool <absPoolRoot> --json

# Acquire an idle slot onto a new branch in < 1s (preserves node_modules when lockfile hash matches)
nous worktree pool acquire [--node <nodeId>] --repo <absRepoPath> --pool <absPoolRoot> --branch feat/task --base main [--owner bot-1] [--workstream <workstreamId>] [--auto-expand-max 4] --json

# Clean untracked files (preserving node_modules), detach back to baseRef, and return slot to idle
nous worktree pool release [--node <nodeId>] --repo <absRepoPath> --pool <absPoolRoot> --slot slot-1 [--base main] [--delete-branch] --json

# Project-level automatic pooling:
# When a Project sets `--worktree-pool-root <absPoolRoot>` (respecting optional node allowedRoots if configured; unrestricted by default when allowedRoots is []),
# `new_worktree` sessions automatically acquire an idle slot in < 1s with preserved `node_modules`
# (falling back transparently to `worktree.create` if the pool is full or unavailable), and
# Workstream archive releases pooled slots back to `idle` via `worktree.pool.release` instead of destructive removal.
```

## Time Machine Commands
```bash
# List captured per-turn checkpoints
nous timemachine checkpoints --session <sessionId> --worktree <absRepoPath> --json

# Inspect unified diff between two checkpoints or live working tree
nous timemachine diff --session <sessionId> --worktree <absRepoPath> \
  --from refs/agentos/checkpoints/<sessionId>/turn/1 \
  --to refs/agentos/checkpoints/<sessionId>/turn/2 --json
nous timemachine diff --session <sessionId> --mode working_tree --json

# Atomically roll back both worktree files AND session generation ("Edit from here"; --turn 0 restores HEAD)
nous timemachine rollback --session <sessionId> --worktree <absRepoPath> \
  --turn 1 --ref refs/agentos/checkpoints/<sessionId>/turn/1 --json

# Omit --ref to auto-resolve the turn's latest non-superseded checkpoint (or HEAD when --turn 0)
nous timemachine rollback --session <sessionId> --turn 1 --json
nous timemachine rollback --session <sessionId> --turn 0 --json

# Non-worktree sessions roll back conversation history cleanly with no --worktree or --ref required
nous timemachine rollback --session <nonWorktreeSessionId> --turn 1 --json

# Roll back conversation history ONLY on a worktree-bound session (leaves workspace files untouched)
nous timemachine rollback --session <sessionId> --turn 1 --chat-only --json
```

## Rollback Semantics & `restored.reason`
- `--turn <n>` must be a non-negative integer (`0 <= turn <= session.turnCount`). Closed, rolled-over, or currently `checkpointing` sessions are rejected before any disk or Git changes occur.
- When Git file restore is skipped, the response sets `restored.skipped: true` with one of three `restored.reason` values:
  - `no_worktree` — Session is not bound to a managed worktree (conversation-only rollback).
  - `chat_only` — Caller explicitly passed `--chat-only` / `chatOnly: true` (worktree files intentionally left untouched).
  - `no_checkpoint_for_turn` — Session has a worktree, `--ref` was omitted, and no non-superseded `refs/agentos/checkpoints/<sessionId>/turn/<n>` ref exists for that turn (gracefully falls back to chat-only rollback).
- If a worktree-bound rollback fails because the worktree path is missing/invalid or the node is offline, Hub returns `400` / `503` instead of silently downgrading — retry with `--chat-only` if you only want to roll back conversation history.

## Session Fork & Fork-to-Race
```bash
# Non-destructive session fork & Fork-to-Race (CoW worktree cloning per lane, zero mutation to source session/worktree)
nous session fork <sessionId> [--at-turn <n>] [--clone-worktree] [--branch <name>] [--provider <id>] [--model <id>] [--effort low|medium|high|xhigh|max] --json
nous session fork-race <sessionId> [--at-turn <n>] --target <bot>[:<provider>[:<model>[:<effort>]]] ... [--prompt "<text>"] [--isolation auto_isolated|cow_clone|new_worktree|shared_readonly] [--blind] --json
nous races diffs <raceId> [--base-ref <ref>] [--mode working_tree|staged|vs_base] --json
nous races winner <raceId> <laneId> --json
```

## Safety Rules
- Always inspect `nous timemachine diff` or `nous worktree diff` before rolling back workspace files.
- Rollback cancels active runs (`node.cancel`), retires pending/in-flight turn/approval/checkpoint outbox effects, recomputes `step_count`, increments `generation`, marks superseded post-rollback events, clears `nativeSessionRef` (preserving `continuityBrief` handoff on the next turn), and prunes later `refs/agentos/checkpoints/<sessionId>/turn/*` refs when Git restore runs.
