# Nous Persistent PTY (`nous pty` / `herdr-core`)

Use `nous pty` (instead of `nous exec`) whenever a process must stay alive across turns or Hub restarts (dev servers, test watchers, docker compose, interactive REPLs).

## Commands
```bash
# List active persistent terminals on a node
nous pty list --node <nodeId> --json

# Launch a named persistent background terminal
nous pty run --node <nodeId> --name dev-server --cwd <absPath> --cmd pnpm --args dev --json

# Read recent scrollback lines
nous pty read --node <nodeId> --name dev-server --lines 120 --json

# Send input to the running terminal
nous pty write --node <nodeId> --name dev-server --text "rs" --json

# Terminate a background terminal cleanly
nous pty kill --node <nodeId> --name dev-server --json
```

## Notes
- Linux/macOS run on Unix PTY; Windows runs on native ConPTY.
- Always check `nous pty list --node <nodeId> --json` before starting a duplicate server on the same port.
