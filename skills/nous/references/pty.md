# Nous Persistent & Interactive PTY (`nous pty` / built-in PTY & `herdr-core`)

Use `nous pty` (instead of `nous exec`) whenever a process must stay alive across turns or needs an interactive shell (dev servers, test watchers, docker compose, interactive REPLs). Nodes automatically support built-in cross-platform interactive PTYs even when `herdr-core` (`hc`) is not installed.

## Commands
```bash
# List active persistent terminals, backend, and default OS shell/cwd on a node
nous pty list --node <nodeId> --json

# Launch a named persistent terminal (--cwd and --cmd default to node workspaceRoot/homeDir & OS shell)
nous pty run --node <nodeId> --name dev-server [--cwd <absPath>] [--cmd pnpm --args dev] [--mode auto|interactive|herdr] --json

# Read recent scrollback lines
nous pty read --node <nodeId> --name dev-server --lines 120 --json

# Send input to the running terminal
nous pty write --node <nodeId> --name dev-server --text "rs" --json

# Terminate a background terminal cleanly
nous pty kill --node <nodeId> --name dev-server --json

# Inspect and respond to herdr-core terminal attention items (waiting input / approval / errored)
nous pty attention [--node <nodeId>] [--status open|replied|dismissed|resolved|all] [--limit 100] --json
nous pty attention-reply <id> --text "y" [--no-newline] --json
nous pty attention-dismiss <id> --json
```

## Notes
- Linux/macOS allocate a real OS pseudo-terminal (`pty.fork` + live resize) or bridge `herdr-core`; Windows uses native `pwsh`/`powershell` or ConPTY.
- Always check `nous pty list --node <nodeId> --json` before starting a duplicate server on the same port.
