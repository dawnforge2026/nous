---
name: nous-timemachine
description: Inspect per-turn Hidden Git Ref checkpoints, view unified diffs between turns, and execute atomic workspace + conversation rollbacks via `nous timemachine`.
---

# Nous Time Machine (`nous timemachine`)

Nous captures a Hidden Git Ref (`refs/agentos/checkpoints/<sessionId>/turn/<n>`) after every turn using an isolated temporary `GIT_INDEX_FILE` (zero pollution to the user's Git staging area).

## Commands
```bash
# List captured checkpoints for a session
nous timemachine checkpoints --session <sessionId> --worktree <absRepoPath> --json

# View exact unified diff between two turn checkpoints
nous timemachine diff --session <sessionId> --worktree <absRepoPath> \
  --from refs/agentos/checkpoints/<sessionId>/turn/1 \
  --to refs/agentos/checkpoints/<sessionId>/turn/2 --json

# Atomically roll back both the Git worktree AND session generation ("Edit from here")
nous timemachine rollback --session <sessionId> --worktree <absRepoPath> \
  --turn 1 --ref refs/agentos/checkpoints/<sessionId>/turn/1 --json
```

## Safety Rules
- Always inspect `nous timemachine diff` before rolling back so you know which new or modified files will be reverted.
- Rollback increments the session `generation`, automatically fencing any late stale events from superseded runs.
