---
name: nous-pty
description: Manage persistent background dev servers, test watchers, and interactive shells across remote nodes via `nous pty` (herdr-core).
---

# Nous Persistent PTY (`nous pty` / `herdr-core`)

Use `nous pty` (instead of `nous exec`) whenever a process must stay alive across turns or Hub restarts (e.g. dev servers, database containers, file watchers, interactive REPLs).

## Commands
```bash
# List active persistent terminals on a node
nous pty list --node <nodeId> --json

# Start a named persistent background terminal
nous pty run --node <nodeId> --name dev-server --cwd <absPath> --cmd pnpm --args dev --json

# Read recent terminal scrollback lines
nous pty read --node <nodeId> --name dev-server --lines 120 --json

# Send input / command to the running terminal
nous pty write --node <nodeId> --name dev-server --text "rs" --json

# Terminate a background terminal cleanly
nous pty kill --node <nodeId> --name dev-server --json
```

## Notes
- On Linux/macOS `herdr-core` uses Unix PTY; on Windows it uses native ConPTY.
- Always check `nous pty list --node <nodeId> --json` before starting a duplicate server on the same port.
