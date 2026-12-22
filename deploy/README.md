# Nous 3-OS Dual-Instance Production Deployment (`work` & `home`)

Nous enforces **100% physical isolation** between the **Work instance (`work`)** and the **Personal instance (`home`)**:
- Separate root directories (`~/.nous-profiles/work` vs `~/.nous-profiles/home`)
- Separate SQLite WAL databases, Artifact Stores, Knowledge Git repositories, Ed25519 keys, Chrome profiles, and `0600` credential files
- Separate Hub ports (`8787` for `work`, `8788` for `home`) and separate IM channel configurations (`feishu` vs `telegram`)
- Zero shared database, zero shared relay, zero cross-profile sync channel

## Quick Bootstrap (All 3 OSes)

```bash
# 1. Initialize both physically isolated profiles
nous profile init --profile work
nous profile init --profile home

# 2. Verify 100% physical isolation invariants (fails if ANY path/port overlaps)
nous profile validate --profiles work,home --json

# 3. Verify external binaries against binary-manifest.json (SHA-256 locked)
nous doctor --json
nous doctor --sync --dry-run --json
```

## Linux (`systemd --user`, non-root)

```bash
mkdir -p ~/.config/systemd/user
cp deploy/linux/nous-hub@.service deploy/linux/nous-node@.service ~/.config/systemd/user/
systemctl --user daemon-reload

# Start Work instance (port 8787)
systemctl --user enable --now nous-hub@work.service nous-node@work.service

# Start Home instance (port 8788)
systemctl --user enable --now nous-hub@home.service nous-node@home.service

# Health probe
bash deploy/linux/nous-healthcheck.sh http://127.0.0.1:8787
```

## macOS (`LaunchAgent`, Interactive Aqua Session)

> Always use `LaunchAgent` (`LimitLoadToSessionType = Aqua`), never a root `LaunchDaemon`, so macOS Keychain, Chrome persistent profiles, and Seatbelt `sandbox-exec` work reliably.

```bash
nous deploy render --profile work --os macos --role all-in-one \
  > ~/Library/LaunchAgents/dev.nous.work.all-in-one.plist
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/dev.nous.work.all-in-one.plist
```

## Windows (Task Scheduler Interactive Logon)

> **NEVER** register `node-agent` as a Session 0 Windows Service. Session 0 breaks Chrome GPU/profiles, Windows DPAPI/Credential Manager, and optional `srt` windows-alpha.

```powershell
# Register Interactive Logon tasks (LogonType=Interactive, RunLevel=Limited)
pwsh -File deploy/windows/register-nous-task.ps1 -Profile work -Role all-in-one
pwsh -File deploy/windows/register-nous-task.ps1 -Profile home -Role all-in-one
```
