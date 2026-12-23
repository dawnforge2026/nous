# Nous Time Machine & Worktrees (`nous worktree`, `nous timemachine`)

Nous captures a Hidden Git Ref (`refs/agentos/checkpoints/<sessionId>/turn/<n>`) after each turn using an isolated temporary `GIT_INDEX_FILE` — zero pollution to the user's staging area. Automatic per-turn checkpoints run **only** on sessions explicitly bound to a managed worktree (`worktreeId`), never blindly on arbitrary `.git` directories.

## Projects & One-Click Worktree Sessions
```bash
# Register a Git repository hosted on a connected node (or discover repos first via `nous nodes repos`)
nous nodes repos --node <nodeId> --json
nous projects add --name my-repo --node <nodeId> --repo <absRepoPath> --branch main --bot <botId> --json
nous projects list --json

# Create an isolated worktree or attach an existing worktree to a bound session
nous projects session <projectId> --mode new_worktree --branch feat/fix --title "Fix regression" --json
nous projects session <projectId> --mode existing_worktree --worktree <absWorktreePath> --json
```

## Managed Worktree Commands
```bash
# Create, list, inspect live status/diff, and remove Git worktrees on a target node
nous worktree create --node <nodeId> --repo <absRepoPath> --worktree <absWorktreePath> --branch <branch> [--base <ref>] --json
nous worktree list --node <nodeId> --repo <absRepoPath> --json
nous worktree status --node <nodeId> --worktree <absWorktreePath> --json
nous worktree diff --node <nodeId> --worktree <absWorktreePath> --mode working_tree --json
nous worktree remove --node <nodeId> --repo <absRepoPath> --worktree <absWorktreePath> [--force] --json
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
nous timemachine rollback --session <sessionId> --turn 0 --json
```

## Safety Rules
- Always inspect `nous timemachine diff` or `nous worktree diff` before rolling back.
- Rollback increments `generation`, marks superseded post-rollback events, and prunes later checkpoint refs.
