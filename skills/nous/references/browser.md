# Nous Remote Browser (`nous_browser_*` MCP + `nous browser` CLI / `agent-browser`)

Use Nous browser automation for web navigation, UI verification, form entry, screenshots, network/console debugging, and SSO workflows across connected Linux, macOS, and Windows nodes (`agent-browser@0.45.1` auto-discovered from bundled dependencies and `~/.nous/tools/node_modules/.bin`).

## Native MCP Tools for Bots (`nous_browser_*`)

Agents running inside Nous sessions receive 5 native Hub-controlled MCP tools via `ControlledToolGateway` (no shell wrappers needed):

| MCP Tool | Purpose | Security & Lifecycle |
| :--- | :--- | :--- |
| `nous_browser_open` | Open a URL in a session-bound tab lease (`nodeId?`, `profileId`, `url`, `allowedDomains?`, `ephemeral?`) and return initial `snapshot -i` | Base **`L1`** (Owner only; **`L0` blocked**). Auto-reuses matching session lease; max 5 active leases per session. |
| `nous_browser_act` | Execute any of the 23 structured actions on `leaseId` (defaults to session's most recent lease) | Base **`L1`**. Enforces `lease.sessionId === ctx.sessionId`. **`action: "upload"` escalates to `L2` Owner approval** with fail-closed `allowedRoots` + `realpath` + sensitive-file blocking (`.env*`, `Cookies`, `Login Data`, `Local State`, `*.sqlite`, `*.db`, `*.kdbx`, `id_rsa*`, `*.pem`, `~/.nous*`, `.git/`; max 10 files, `<= 50 MiB` each). |
| `nous_browser_inspect` | Read-only inspection (`kind`: `snapshot` \| `screenshot` \| `errors` \| `console` \| `network` \| `url`) | Base **`L1`**. `screenshot` persists JPEG (`q=75`, `<= 4 MiB`, 24h TTL) in Hub `ArtifactStore` and returns compact **`ArtifactRef`** (never raw base64). `network` returns safe summaries only (zero headers/cookies/body, URLs redacted). |
| `nous_browser_sso_probe` | Check SSO cookie health (`healthy` \| `expired` \| `error`) for a profile | Base **`L1`**. Redacts sensitive URL query parameters before returning. |
| `nous_browser_close` | Release a specific `leaseId` or `closeAll: true` for the caller session | Base **`L1`**. Ownership-checked; keeps shared Chrome daemon alive for sibling tabs. |

- **Automatic Session Lease Lifecycle**: Leases are bound to `sessionId`, bidirectionally reconciled on `node.register` (`activeBrowserLeases`) across Hub restarts/reconnects, immediately reclaimed on session cancel / archive / delete / rollover, and swept automatically when idle (`> 30m` on Hub, `> 35m` fallback on Node).
- **Dual-Instance & Domain Containment**: `--session` names are hashed by `profilesDir` so `work`/`home` instances never collide on Chrome sockets or cookies. Persistent `--profile` mode enforces `http:`/`https:` scheme checks plus pre/post-navigation URL and popup containment (without passing incompatible `--allowed-domains` to `--profile`). Pass `ephemeral: true` / `--ephemeral` for stateless sessions that require strict native `--allowed-domains` containment.

## CLI Workflow (`nous browser`)
```bash
# 0. Inspect profiles and live tabs without cold-launching an idle Chrome daemon (--node auto-selects when 1 online node exists)
nous browser profiles [--node <nodeId>] [--include-size] --json
nous browser tabs --profile work-sso [--node <nodeId>] --json

# 1. Acquire a persistent profile tab lease (shares 1 Chrome safely; no SingletonLock crash)
nous browser lease --node <nodeId> --profile work-sso --session <sessionId> --url https://example.com --json

# 1b. Or acquire a stateless ephemeral lease with strict native --allowed-domains containment
nous browser lease --node <nodeId> --profile scratch --session <sessionId> \
  --url https://docs.example.com --allowed-domains docs.example.com --ephemeral --json

# 2. Compact accessibility snapshots (--delta minimizes tokens; --selector scopes to a subtree)
nous browser action --node <nodeId> --lease <leaseId> --action snapshot --json
nous browser action --node <nodeId> --lease <leaseId> --action snapshot --delta --selector "#main" --json

# 3. Interact, inject Chinese / OTP text via native CDP Input.insertText, wait, upload, or capture ArtifactRef screenshots
nous browser action --node <nodeId> --lease <leaseId> --action click --target @e3 --json
nous browser action --node <nodeId> --lease <leaseId> --action insert_text --value "中文测试验证码" --json
nous browser action --node <nodeId> --lease <leaseId> --action select --target "#country" --by label --value "Japan" --json
nous browser action --node <nodeId> --lease <leaseId> --action scroll --direction down --amount 600 --json
nous browser action --node <nodeId> --lease <leaseId> --action wait --wait-mode selector --target "#result" --wait-state visible --timeout-ms 10000 --json
nous browser action --node <nodeId> --lease <leaseId> --action upload --target "input[type=file]" --files /abs/path/a.pdf,/abs/path/b.png --json
nous browser action --node <nodeId> --lease <leaseId> --action screenshot --full-page --annotate --json
nous browser action --node <nodeId> --lease <leaseId> --action network --filter "/api/" --limit 20 --json
nous browser action --node <nodeId> --lease <leaseId> --action get_text --target "#result" --json
nous browser action --node <nodeId> --lease <leaseId> --action errors --json

# 4. Probe SSO cookie health (healthy | expired | error)
nous browser sso-probe --node <nodeId> --profile work-sso --url https://app.example.com --login-pattern "/login" --json

# 5. Always release the tab lease when done (keeps shared Chrome host alive for sibling tabs)
nous browser release --node <nodeId> --lease <leaseId> --json
```

## Full 23 Structured Browser Actions

| Category | Action | Key Parameters / CLI Flags |
| :--- | :--- | :--- |
| **Navigation (5)** | `open` | `--target <url>` (`http:`/`https:` only) |
| | `back`, `forward`, `reload` | `--no-observe` (optional) |
| | `get_url` | Returns current redacted URL |
| **Observation (6)** | `snapshot` | `--delta`, `--selector <css>` |
| | `get_text` | `--target <@ref\|css>` |
| | `screenshot` | `--full-page`, `--annotate` -> returns Hub **`ArtifactRef`** (24h TTL JPEG, no raw base64) |
| | `errors`, `console` | `--clear` |
| | `network` | `--filter <pattern>`, `--limit <1..50>`, `--clear` (safe redacted summaries only) |
| **Interaction (10)** | `click`, `dblclick`, `hover` | `--target <@ref\|css>` |
| | `fill` | `--target <@ref\|css>`, `--value <text>` |
| | `insert_text` | `--value <text>` (native CDP `Input.insertText`; supports Chinese IME & OTP) |
| | `press` | `--target <key>` or `--value <key>` (e.g. `Enter`, `Escape`, `Control+a`) |
| | `select` | `--target <@ref\|css>`, `--value <val>`, `--by value\|label` |
| | `scroll` | `--direction up\|down\|left\|right --amount <1..20000> [--selector <css>]` (or `--target <@ref\|css>` for `scrollintoview`) |
| | `upload` | `--target <@ref\|css>`, `--files <p1,p2>` (or repeatable `--files`; max 10, fail-closed `allowedRoots`, `L2` in MCP) |
| | `wait` | `--wait-mode selector\|text\|url\|load`, `--target`/`--value`, `--wait-state visible\|hidden\|attached\|detached`, `--load-state domcontentloaded\|load\|networkidle`, `--timeout-ms <1..30000>` (`wait --fn` is forbidden) |
| **Context (2)** | `frame` | `--target <main\|iframeSelector>` |
| | `dialog` | `--dialog-action status\|accept\|dismiss`, optional `--value <promptText>` |

## Human Takeover, Deep Profiling & Windows Node Onboarding
- If `sso-probe` returns `expired`, ask the user to log in via the Nous Web/Tauri **Browser Takeover** view (strict end-to-end `ack` pacing + Chinese IME / OTP bar).
- Only for deep CPU/memory profiling or Lighthouse audits, attach `chrome-devtools-mcp` on demand to the same local Chrome CDP port and detach right after collecting measurements (never store raw cookies or auth headers in artifacts).
- **Windows Node Onboarding (`InteractiveToken`)**: Run `.\deploy\windows\bootstrap-nous-node.ps1 -Profile <work|home> -Role node` (included in `nous-runtime` release tarballs). It verifies a persistent Node.js `>= 22.12.0` binary (rejecting ephemeral `fnm_multishells`/`Temp` shims), checks Chrome/Edge + bundled `agent-browser` via `nous doctor --json`, and registers Task Scheduler strictly with `LogonType Interactive` (`InteractiveToken`) and `RunLevel Limited` — **never** a Session 0 Windows Service.
