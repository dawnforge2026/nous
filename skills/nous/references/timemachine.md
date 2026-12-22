# Nous Time Machine & Worktrees (`nous worktree`, `nous timemachine`)

Nous captures a Hidden Git Ref (`refs/agentos/checkpoints/<sessionId>/turn/<n>`) after each turn using an isolated temporary `GIT_INDEX_FILE` — zero pollution to the user's staging area. Automatic per-turn checkpoints run **only** on sessions explicitly bound to a managed worktree (`worktreeId`), never blindly on arbitrary `.git` directories.

## Managed Worktree Commands
```bash
# Create an isolated Git worktree on a target node
nous worktree create --node <nodeId> --repo <absRepoPath> --worktree <absWorktreePath> --branch <branch> [--base <ref>] --json

# List Git worktrees for a repository on a target node
nous worktree list --node <nodeId> --repo <absRepoPath> --json

# Remove a Git worktree on a target node
nous worktree remove --node <nodeId> --repo <absRepoPath> --worktree <absWorktreePath> [--force] --json
```

## Time Machine Commands
```bash
# List captured per-turn checkpoints
nous timemachine checkpoints --session <sessionId> --worktree <absRepoPath> --json

# Inspect unified diff between two checkpoints
nous timemachine diff --session <sessionId> --worktree <absRepoPath> \
  --from refs/agentos/checkpoints/<sessionId>/turn/1 \
  --to refs/agentos/checkpoints/<sessionId>/turn/2 --json

# Atomically roll back both worktree files AND session generation ("Edit from here")
nous timemachine rollback --session <sessionId> --worktree <absRepoPath> \
  --turn 1 --ref refs/agentos/checkpoints/<sessionId>/turn/1 --json
```

## Safety Rules
- Always inspect `nous timemachine diff` before rolling back.
- Rollback increments `generation`, automatically fencing any stale late events from superseded runs.
