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

> **NEVER** register `node-agent` as a Session 0 Windows Service. Session 0 breaks Chrome GPU/profiles, Windows DPAPI/Credential Manager, native Desktop CUA (`windows-uia`), and optional `srt` windows-alpha.

```powershell
# Zero-friction onboarding bootstrap (verifies persistent Node >= 22.12.0, runs doctor,
# registers Interactive/Limited Task Scheduler task, and starts it immediately)
pwsh -File deploy/windows/bootstrap-nous-node.ps1 -Profile work -Role node

# Or register Interactive Logon tasks directly (LogonType=Interactive, RunLevel=Limited)
pwsh -File deploy/windows/register-nous-task.ps1 -Profile work -Role all-in-one
pwsh -File deploy/windows/register-nous-task.ps1 -Profile home -Role all-in-one
```

## Detached Self-Lifecycle Upgrades & Restarts (All 3 OSes)

Once running, Hubs and Nodes support cross-platform detached restarts and anti-brick self-upgrades (online SQLite `.backup()`, strict `SHA256SUMS.txt` verification, 30s health watchdog with automatic rollback, and durable `pending_lifecycle_reports` post-restart session resume):

```bash
# Safe detached upgrade from an official GitHub Release (or --from-local <dir-or-ref>)
nous lifecycle upgrade --from-release v0.9.0 --profile work --detached --health-timeout-sec 30 --json

# Detached restart across Linux (systemd-run --user), macOS, or Windows
nous lifecycle restart --profile work --target all --detached --health-timeout-sec 30 --json

# Inspect progress, backup path, or rollback diagnostics (uses local fallback mid-restart)
nous lifecycle status --profile work --local --json
```
