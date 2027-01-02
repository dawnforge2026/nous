# Nous Remote Browser (`nous_browser_*` MCP + `nous browser` CLI / `agent-browser`)

Use Nous browser automation for web navigation, UI verification, form entry, screenshots, network/console debugging, and SSO workflows across connected Linux, macOS, and Windows nodes (`agent-browser@0.45.1` auto-discovered from bundled dependencies and `~/.nous/tools/node_modules/.bin`).

## Native MCP Tools for Bots (`nous_browser_*`)

Agents running inside Nous sessions receive 7 native Hub-controlled MCP tools via `ControlledToolGateway` (no shell wrappers needed):

| MCP Tool | Purpose | Security & Lifecycle |
| :--- | :--- | :--- |
| `nous_browser_open` | Open a URL in a session-bound tab lease (`nodeId?`, `profileId`, `url`, `allowedDomains?`, `ephemeral?`, `launchMode?`, `inputMode?`, `autoEscalateHeaded?`, `cdpUrl?`) and return initial `snapshot -i` + `stateSummary` (including `stateSummary.challenge` detection) in 1 Node RPC (`includeInitialSnapshot: true`) | Owner write-capable sessions only (**`read_only` blocked**). Auto-reuses matching session lease; max 5 active leases per session. `launchMode: "attach"` forbids `ephemeral: true`, accepts loopback-only `cdpUrl`, and never closes user Chrome. |
| `nous_browser_act` | Execute any of the 26 structured actions on `leaseId` (defaults to session's most recent lease), including controlled `action: "download"` (up to 50 MiB, `timeoutMs` up to 180s, magic-byte MIME detection, chunked transfer to Hub `ArtifactStore`), sandboxed Code-Mode `action: "script"`, and read-only `action: "extract"`, returning compact `stateSummary` | Owner write-capable sessions only (**`read_only` blocked**). Enforces `lease.sessionId === ctx.sessionId`. **`action: "upload"`** runs directly under `full_access` (asks Owner confirmation under `ask`/`auto_edit`; never exposed inside `script`) while ALWAYS enforcing the non-bypassable hardened credential/path denylist (`.env*`, `Cookies`, `Login Data`, `Local State`, `*.sqlite`, `*.db`, `*.kdbx`, `id_rsa*`, `*.pem`, `~/.nous*`, `.git/`, `realpath` resolution, and optional `allowedRoots` when configured; max 10 files, `<= 50 MiB` each). **`action: "download"`** runs at L1 by default (asks confirmation under `ask` when writing to explicit `savePath`), isolates downloads to a per-lease temp dir (never `~/Downloads`), sanitizes filenames, enforces `savePath` denylist + `allowedRoots`, and materializes an `ArtifactRef` + signed `downloadUrl` (with inline MCP `image` block only if `image/* <= 512 KiB`). Fast-fails if lease is paused or profile is locked by human takeover (`PROFILE_IN_HUMAN_TAKEOVER`). |
| `nous_browser_inspect` | Read-only inspection (`kind`: `snapshot` \| `screenshot` \| `errors` \| `console` \| `network` \| `url`) | Owner write-capable sessions only (**`read_only` blocked**). `screenshot` captures directly over CDP `Page.captureScreenshot` (zero CLI spawn, zero tmpdir; supports `format`, `quality`, `maxWidth`, `crop: { x, y, width, height }`, and progressive `<= 512 KiB` compaction for inline MCP `image` blocks), persists in Hub `ArtifactStore` (24h TTL), and returns compact **`ArtifactRef`** (never raw base64 in JSON). `network` returns safe summaries only (zero headers/cookies/body, URLs redacted). |
| `nous_browser_sso_probe` | Check SSO cookie health (`healthy` \| `expired` \| `error`) for a profile | Owner write-capable sessions only (**`read_only` blocked**). Redacts sensitive URL query parameters before returning and persists health metadata in `browser_profiles_meta`. |
| `nous_browser_close` | Release a specific `leaseId` or `closeAll: true` for the caller session | Owner write-capable sessions only (**`read_only` blocked**). Ownership-checked; keeps shared Chrome daemon alive for sibling tabs. |
| `nous_browser_request_takeover` | Request non-blocking human takeover (`nodeId?`, `profileId`, `leaseId?`, `reason`, `hintUrl?`, `checkUrl?`, `loginUrlPattern?`, `handoffKind?`, `launchMode?`, `autoResumeOnClear?`) for SSO login, 2FA, or CAPTCHA | Owner write-capable sessions only (**`read_only` blocked**). **Never blocks synchronously** — pauses the lease, captures an optional redacted thumbnail (`ArtifactRef`), focuses the native Chrome window when `handoffKind: "native_window"`, returns an immediate `async_handoff` receipt, and auto-resumes the Bot once the user hands back (or when the challenge clears if `autoResumeOnClear: true`). |
| `nous_browser_flow` | Manage and execute compiled 0-LLM deterministic `BrowserFlow` specs (`operation`: `list` \| `get` \| `save` \| `compile` \| `run` \| `heal` \| `delete`) stored in the user's private Knowledge repo (`browser-flows/<slug>.json`) | Owner write-capable sessions only (**`read_only` blocked**). Rejects `@eN` refs, `eval`/`cdp`/`script`, and any hardcoded secrets (`assertNoSecrets`). Supports controlled `upload` (strictly enforcing `browser-upload-guard.ts`) and `download` (with `saveAs` capturing materialized `ArtifactRef` + `downloadUrl`) steps. Runs deterministically over the loopback CDP hot channel (0 LLM turns, 0 CLI spawns on hot ops), enforces strict domain intersection + Hard-Stop pause, and returns single-point `needs_heal` payloads on UI drift. |

- **Async Human Takeover Handoff (`nous_browser_request_takeover`)**:
  1. Bot calls `nous_browser_request_takeover` when it hits login/SSO/2FA/verification and receives an immediate `{ takeoverId, status: "waiting_human", mode: "async_handoff", instruction }` receipt — the Bot stops browser calls, briefly tells the user why takeover is needed, and ends its turn.
  2. Hub persists the `browser_takeovers` record (`requested_generation`), appends `browser_takeover_req`, pauses the lease (`browser.pause_lease`), transitions the session to `paused` when the turn finishes, and notifies Cockpit (`#/browser?node=<nodeId>&profile=<profileId>&lease=<leaseId>&takeover=<takeoverId>`), Needs You (`pendingTakeovers`), and bound IM channels (owner-only action cards, never embedding `apiToken`).
  3. When the user opens interactive mode, Hub acquires an exclusive `interactiveProfileLock` (auto-released on WS close, `spectate` switch, resolve, or 10m inactivity) so sibling Bots on the same profile fast-fail (`PROFILE_IN_HUMAN_TAKEOVER`) and never hijack input focus while passwords/OTP are typed.
  4. When the user completes login and clicks **Hand Back** (or calls `nous browser takeovers complete <takeoverId>`), Hub resolves the takeover via CAS + generation fencing (`superseded` if rolled back/closed), optionally runs an in-place SSO probe, unpauses (or re-acquires after a Node restart reusing persistent Chrome cookies), and automatically dispatches an idempotent continuation turn (`takeover_resume_<takeoverId>`) to resume the Bot.
- **Automatic Session Lease Lifecycle**: Leases are bound to `sessionId`, bidirectionally reconciled on `node.register` (`activeBrowserLeases`) across Hub restarts/reconnects, immediately reclaimed on session cancel / archive / delete / rollover, and swept automatically when idle (`> 30m` on Hub skipping open takeovers, `> 35m` fallback on Node).
- **Launch Modes (`headless` | `headed` | `attach`), Challenge Detection, Hot Escalation & Native-Window Takeover**:
  - `launchMode`: `headless` (default), `headed` (visible native Chrome window on desktop nodes), or `attach` (attaches to a user's already-running Chrome over loopback CDP).
  - `inputMode`: `instant` (default), `smooth`, or `human` (human-paced interaction timing).
  - `stateSummary.challenge`: automatically flags anti-bot/interstitial challenges (`cloudflare_turnstile`, `captcha`, `interstitial`, `waf_block`, `unknown`) with `recommendedLaunchMode` (`headed` | `attach`) and `recommendedHandoffKind` (`native_window` | `canvas_stream`).
  - **Hot Escalation**: pass `autoEscalateHeaded: true` / `--auto-escalate-headed` on acquire, or call `nous browser escalate` (`POST /api/v1/nodes/:nodeId/browser/profiles/:profileId/escalate`) to upgrade a headless profile to `headed` while preserving cookies/tabs and optionally focusing the native window (`--focus-window`); call `nous browser focus-window` (`POST /api/v1/nodes/:nodeId/browser/profiles/:profileId/focus-window`) to foreground an active headed/attached window and leased tab.
  - **Native-Window vs Canvas Takeover**: pass `handoffKind: "native_window"` (with optional `autoResumeOnClear: true`) on `nous_browser_request_takeover` or `nous browser takeovers request` when a desktop user should complete SSO/Turnstile/CAPTCHA directly in the real Chrome window; use `handoffKind: "canvas_stream"` for remote/headless Cockpit streaming.
  - **Attach Safety Invariants**: `attach` mode NEVER allows `ephemeral: true` / `--ephemeral`, enforces **loopback-only** `cdpUrl` (`http://` or `ws://` on `127.0.0.1`, `localhost`, or `::1` with zero embedded credentials), and **never closes or terminates the user's Chrome browser** on lease release or idle sweep (only detaches/closes Bot-owned tabs).
- **Dual-Instance & Domain Containment**: `--session` names are hashed by `profilesDir` so `work`/`home` instances never collide on Chrome sockets or cookies. Persistent `--profile` mode enforces `http:`/`https:` scheme checks plus pre/post-navigation URL and popup containment (without passing incompatible `--allowed-domains` to `--profile`). Pass `ephemeral: true` / `--ephemeral` for stateless sessions that require strict native `--allowed-domains` containment.

## CLI Workflow (`nous browser`)
```bash
# 0. Inspect profiles and live tabs without cold-launching an idle Chrome daemon (--node auto-selects when 1 online node exists)
nous browser profiles [--node <nodeId>] [--include-size] --json
nous browser tabs --profile work-sso [--node <nodeId>] --json
nous browser tabs list --profile work-sso [--node <nodeId>] --json
nous browser tabs focus --profile work-sso --target <tabId|label> [--node <nodeId>] --json
nous browser tabs close --profile work-sso --target <tabId|label> [--node <nodeId>] --json

# 0b. Navigate the active or leased tab directly (open requires http(s) --url; back|forward|reload omit --url)
nous browser navigate --profile work-sso --action open --url https://app.example.com [--lease <leaseId>] [--node <nodeId>] --json
nous browser navigate --profile work-sso --action reload [--lease <leaseId>] [--node <nodeId>] --json

# 0c. Manage async human takeovers (list, request canvas_stream or native_window handoff, complete with optional in-place SSO probe, or cancel)
nous browser takeovers list [--status open|all|waiting_human|in_progress|completed|cancelled|expired|superseded] \
  [--session <sessionId>] [--node <nodeId>] [--profile <profileId>] --json
nous browser takeovers request --session <sessionId> --profile work-sso --reason "Solve verification challenge" \
  [--node <nodeId>] [--lease <leaseId>] [--handoff-kind native_window] [--launch-mode headed] [--auto-resume-on-clear] --json
nous browser takeovers complete <takeoverId> [--probe] [--check-url https://app.example.com] \
  [--login-pattern "/login"] [--note "SSO login verified"] --json
nous browser takeovers cancel <takeoverId> [--reason "No longer needed"] --json

# 0d. Owner-only remote dependency sync when a node reports agentBrowser=false (refreshes capabilities live without restart)
nous nodes doctor-sync --node <nodeId> [--scope browser|all] [--dry-run] --json

# 1. Acquire a persistent profile tab lease (shares 1 Chrome safely; --include-initial-snapshot merges snapshot -i into 1 RPC)
nous browser lease --node <nodeId> --profile work-sso --session <sessionId> --url https://example.com --include-initial-snapshot --json

# 1b. Acquire with headed/human pacing + auto-escalation, or attach to a local loopback Chrome CDP endpoint (never ephemeral; never closes user Chrome)
nous browser lease --node <nodeId> --profile work-sso --session <sessionId> \
  --url https://example.com --launch-mode headed --input-mode human --auto-escalate-headed --json
nous browser lease --node <nodeId> --profile user-chrome --session <sessionId> \
  --launch-mode attach --cdp-url http://127.0.0.1:9222 --json

# 1c. Hot-escalate a headless profile to headed mode or bring a native browser window to the foreground
nous browser escalate --profile work-sso [--node <nodeId>] [--lease <leaseId>] [--input-mode human] [--focus-window] --json
nous browser focus-window --profile work-sso [--node <nodeId>] [--lease <leaseId>] --json

# 1d. Or acquire a stateless ephemeral lease with strict native --allowed-domains containment
nous browser lease --node <nodeId> --profile scratch --session <sessionId> \
  --url https://docs.example.com --allowed-domains docs.example.com --ephemeral --json

# 2. Compact accessibility snapshots (--delta minimizes tokens; --selector scopes to a subtree)
nous browser action --node <nodeId> --lease <leaseId> --action snapshot --json
nous browser action --node <nodeId> --lease <leaseId> --action snapshot --delta --selector "#main" --json

# 2b. Sandboxed Code-Mode multi-step workflow (combine conditional modal dismiss + fill + click + wait + extract + delta_snapshot in 1 turn!)
cat <<'EOF' | nous browser action --node <nodeId> --lease <leaseId> --action script --script-stdin --max-ops 40 --final-observe delta_snapshot --json
if (await page.exists("#cookie-accept", 1000)) {
  await page.click("#cookie-accept");
}
await page.fill("#search", "nous");
await page.click("#submit");
await page.waitFor({ selector: "table tbody tr", timeoutMs: 8000 });
const rows = await page.extract({ selector: "table tbody tr", fields: ["text", "href"], limit: 20 });
log("rows", rows.length);
return { count: rows.length, rows };
EOF

# 2c. Controlled read-only structured extraction (redacts password inputs & sensitive URLs/tokens)
nous browser action --node <nodeId> --lease <leaseId> --action extract \
  --extract-selector "table tbody tr" --extract-fields text,href --extract-limit 30 --json

# 3. Interact, inject Chinese / OTP text via native CDP Input.insertText, wait, upload, or capture ArtifactRef screenshots
nous browser action --node <nodeId> --lease <leaseId> --action click --target @e3 --json
nous browser action --node <nodeId> --lease <leaseId> --action insert_text --value "中文测试验证码" --json
nous browser action --node <nodeId> --lease <leaseId> --action select --target "#country" --by label --value "Japan" --json
nous browser action --node <nodeId> --lease <leaseId> --action scroll --direction down --amount 600 --json
nous browser action --node <nodeId> --lease <leaseId> --action wait --wait-mode selector --target "#result" --wait-state visible --timeout-ms 10000 --json
nous browser action --node <nodeId> --lease <leaseId> --action upload --target "input[type=file]" --files /abs/path/a.pdf,/abs/path/b.png --json
nous browser download --node <nodeId> --lease <leaseId> --target "#export-video-btn" --timeout-ms 120000 --json
nous browser action --node <nodeId> --lease <leaseId> --action download --save-path /abs/path/report.csv --max-bytes 52428800 --json
nous browser action --node <nodeId> --lease <leaseId> --action screenshot --full-page --annotate --json
nous browser action --node <nodeId> --lease <leaseId> --action network --filter "/api/" --limit 20 --json
nous browser action --node <nodeId> --lease <leaseId> --action get_text --target "#result" --json
nous browser action --node <nodeId> --lease <leaseId> --action errors --json

# 4. Probe SSO cookie health (healthy | expired | error)
nous browser sso-probe --node <nodeId> --profile work-sso --url https://app.example.com --login-pattern "/login" --json

# 4b. Compiled 0-LLM Browser Flows (stored in private Knowledge repo `browser-flows/<slug>.json`)
nous browser flow list --json
nous browser flow get <slug> --json
nous browser flow save --file ./my-flow.json --json
nous browser flow compile --slug my-flow --name "My Flow" --lease <leaseId> --save --json
nous browser flow run my-flow --profile work-sso --node <nodeId> --inputs-json '{"query":"alpha"}' --json
nous browser flow heal my-flow --step-index 4 --locators '[data-testid="submit-v2"]' --locators '#submit-v2' \
  --replay-remaining --lease <leaseId> --json
nous browser flow delete my-flow --json

# 5. Always release the tab lease when done (keeps shared Chrome host alive for sibling tabs)
nous browser release --node <nodeId> --lease <leaseId> --json
```

## Full 26 Structured Browser Actions

> **Efficiency Tip (Code-Mode + Loopback CDP Hot Channel)**: When a flow has predictable multi-step UI interactions (e.g., dismiss optional cookie/modal banner via `if (await page.exists(...))`, fill fields, click submit, `waitFor`, `assert`, `extract` structured rows, and capture visual keyframes via `page.screenshot()`), combine them into a single `action: "script"` round with `finalObserve: "delta_snapshot"` / `"screenshot"` / `"url"` / `"none"` instead of spending 8–15 separate LLM turns. Interactive actions (including default `observe: true`), CSS / `role=...` / `text=...` locators, cached `@eN` refs (backed by CDP AX `backendDOMNodeId` with automatic stale-node fallback), read-only `extract`/`url`/`text`/`exists`/`waitFor`, and direct `screenshot` (with `crop` + progressive `<= 512 KiB` JPEG compaction) all run directly over the pooled **loopback-only CDP WebSocket hot channel** (0 CLI spawns per op, shared-read concurrency across sibling tabs on the same profile), while `snapshot`, annotated screenshots, `upload`, and `frame` fall back transparently to `agent-browser` CLI. Check `stateSummary` (`currentUrl`, `refsInvalidated`, `newPopups`, `dialogOpen`, `paused`, `opsExecuted`, `hotChannelOps`, `cliFallbackOps`, `durationMs`) on every response before reusing `@eN` refs.

| Category | Action | Key Parameters / CLI Flags |
| :--- | :--- | :--- |
| **Navigation (5)** | `open` | `--target <url>` (`http:`/`https:` only) |
| | `back`, `forward`, `reload` | `--no-observe` (optional) |
| | `get_url` | Returns current redacted URL |
| **Observation (7)** | `snapshot` | `--delta`, `--selector <css>` |
| | `get_text` | `--target <@ref\|css>` |
| | `extract` | `--extract-selector <css>`, `--extract-fields text,href,value,ariaLabel,title,role`, `--extract-limit <1..100>`, `--extract-max-field-chars <16..2000>` (strictly read-only; redacts `input[type="password"]` as `[REDACTED]` and sanitizes URLs/tokens) |
| | `screenshot` | `--full-page`, `--annotate`, plus MCP/RPC options `format` (`jpeg`\|`png`), `quality` (`10..100`, default `75`), `maxWidth` (`160..4096`, default `1280`), `crop: { x, y, width, height }` -> direct CDP `Page.captureScreenshot` with progressive `<= 512 KiB` inline compaction (`1280/q75 -> 960/q65 -> 720/q55`), returns Hub **`ArtifactRef`** + native MCP `image` block (no raw base64 in JSON) |
| | `errors`, `console` | `--clear` |
| | `network` | `--filter <pattern>`, `--limit <1..50>`, `--clear` (safe redacted summaries only) |
| **Interaction (11)** | `click`, `dblclick`, `hover` | `--target <@ref\|css>` |
| | `fill` | `--target <@ref\|css>`, `--value <text>` |
| | `insert_text` | `--value <text>` (native CDP `Input.insertText`; supports Chinese IME & OTP) |
| | `press` | `--target <key>` or `--value <key>` (e.g. `Enter`, `Escape`, `Control+a`) |
| | `select` | `--target <@ref\|css>`, `--value <val>`, `--by value\|label` |
| | `scroll` | `--direction up\|down\|left\|right --amount <1..20000> [--selector <css>]` (or `--target <@ref\|css>` for `scrollintoview`) |
| | `upload` | `--target <@ref\|css>`, `--files <p1,p2>` (or repeatable `--files`; max 10, hardened credential/sensitive-file denylist + optional `allowedRoots`, direct under `full_access` / confirmation under `ask`\|`auto_edit`; never allowed inside `script`) |
| | `download` | Optional `--target <@ref\|css\|role=\|text=>` (click to trigger, or omit to wait for active/upcoming download), optional `--save-path <absPath>` (enforces `allowedRoots` + sensitive-path denylist), `--no-materialize-artifact`, `--max-bytes <1..52428800>`, `--timeout-ms <1..180000>` (default `60000`). Uses CDP `Browser.setDownloadBehavior` into a per-lease isolated temp dir (never `~/Downloads`), detects MIME via magic bytes + extension fallback, streams `> 2 MiB` files via chunked RPC (never blowing 16 MiB WS payload), and materializes `ArtifactRef` + signed `downloadUrl` (inline `Range` 206 playback for `video/mp4`/`video/webm`/`image/*`). |
| | `wait` | `--wait-mode selector\|text\|url\|load`, `--target`/`--value`, `--wait-state visible\|hidden\|attached\|detached`, `--load-state domcontentloaded\|load\|networkidle`, `--timeout-ms <1..180000>` (`wait --fn` is forbidden) |
| **Context (2)** | `frame` | `--target <main\|iframeSelector>` |
| | `dialog` | `--dialog-action status\|accept\|dismiss`, optional `--value <promptText>` |
| **Code-Mode (1)** | `script` | `--script <code\|@file>` or `--script-stdin`, `--max-ops <1..80>` (default `40`), `--timeout-ms <1..60000>` (default `25000`), `--final-observe delta_snapshot\|snapshot\|screenshot\|url\|none` (default `delta_snapshot`). Runs in an isolated `worker_threads` + `vm.Context` (`codeGeneration: { strings: false, wasm: false }`, empty `env: {}`, zero host APIs) exposing frozen `page.*` (`open`/`goto`, `back`, `forward`, `reload`, `url`/`getUrl`, `click`, `dblclick`, `hover`, `fill`, `insertText`, `press`, `select`, `scroll`, `waitFor`, `exists`, `assert`, `frame`, `dialog`, `snapshot`, `screenshot` [max 3 keyframes/script, `<= 512 KiB`], `text`/`getText`, `extract`, `sleep`) with helpful `Proxy` typo hints and bounded `log(...)`. Enforces per-op domain/scheme containment, zero-argv `fill`/`insertText`, immediate Hard-Stop on human takeover pause (terminates Worker and discards buffered logs), and structured partial-failure output preserving `logs`, `opsExecuted`, `keyframes`, and recovery observation on recoverable runtime errors. |

## Compiled 0-LLM Deterministic Browser Flows & Single-Point Self-Healing
- **Check Existing Flows First (`nous_browser_flow(operation="run")`)**: For recurring or regression web workflows (dashboards, report filters, table exports, UI smoke checks), check `nous_browser_flow(operation="list")` and run an existing flow directly via `nous_browser_flow(operation="run", slug=..., inputs=...)`. Compiled flows execute deterministically over the loopback CDP hot channel with **0 LLM turns and 0 CLI spawns** (supporting ranked multi-candidate locators: CSS, `css=...`, `role=<role>[name='...']`, `text=...`, plus `dismiss_if_present` / `optional` skipping and structured assertions).
- **Compile Proven Interactions (`operation="compile"`)**: After completing a recurring flow interactively or via Code-Mode `script`, call `nous_browser_flow(operation="compile", slug=..., name=..., leaseId=..., save=true)` to upgrade recorded actions into ranked stable locators (`[data-testid]`, `#id`, `[aria-label]`, `role=...`, short CSS, `text=...`), strip `@eN` refs, automatically parameterize sensitive/password inputs into `{{inputs.<key>}}`, and commit cleanly into the user's private Knowledge repo (`browser-flows/<slug>.json` — strictly secret-checked via `assertNoSecrets`).
- **1-Turn Single-Point Self-Healing (`needs_heal` -> `operation="heal"`)**: When minor UI drift breaks a step locator, `run` returns `{ status: "needs_heal", failedStepIndex, failedStep, triedLocators, error, snapshot }` (security blocks like `BROWSER_DOMAIN_BLOCKED` fail hard and never downgrade to `needs_heal`). Inspect the single fresh `snapshot` to pick updated stable locators (never `@eN`) and call `nous_browser_flow(operation="heal", slug=..., stepIndex=failedStepIndex, newLocators=[...], replayRemaining=true)` to bump `version` & `selfHealCount`, persist to KnowledgeRepo, and immediately resume the remaining steps in 1 turn.

## Fast Browser Subagent Pattern & Takeover Passthrough
- **Delegate Heavy Browser Exploration to a Lightweight Subagent**: For multi-step web exploration, scraping, or UI verification, the parent Bot should delegate via `nous_bot_delegate` (single workflow) or `nous_bot_delegate_batch` (parallel fan-out) with:
  - `contextMode: "minimal"` (keeps parent conversation context lean and fast),
  - a fast model with `effort: "low"` or `"medium"`,
  - `ephemeral: true` on `nous_browser_open` for parallel stateless pages (or sibling leases on a shared persistent profile, which now execute read-only CDP `extract`/`get_url`/`get_text`/`wait` concurrently via the shared-read profile gate).
- **Automatic Subagent Takeover Passthrough**: If a delegated browser subagent (which normally has no direct IM channel bindings) hits SSO login, 2FA, or CAPTCHA and calls `nous_browser_request_takeover`, Hub automatically walks up `parentSessionId` (cycle-guarded, max depth 8, falling back to `rootSessionId`) to deliver the interactive takeover card to the owner's nearest bound IM channel with clear subagent provenance (`<BotName> (subagent)` and `parentSessionId`/`rootSessionId`/`workstreamId` metadata, never embedding `apiToken` or secrets). When the owner completes login and clicks **Hand Back**, Hub resumes the child subagent idempotently; once the child finishes, standard delegation wakeup notifies the parent session automatically.

## Human Takeover, Deep Profiling & Windows Node Onboarding
- **Browser Takeover Center (`#/browser?node=&profile=&lease=&takeover=`)**: If `sso-probe` returns `expired` or a Bot calls `nous_browser_request_takeover`, users open the deep link from Cockpit, Needs You, or IM cards (strict per-viewer real-`ack` pacing, `spectate` vs `interactive` mode switching, CJK IME / `onPaste` / password masking, never leaking secrets to `argv` or logs), complete login/2FA, and hand back so Hub auto-resumes the Bot.
- **Online Node Dependency Sync**: If a node lacks `agent-browser`, Owners can run `nous nodes doctor-sync --node <nodeId> --scope browser --json` (or click the diagnostic card in Cockpit) to install manifest-pinned dependencies and refresh live capabilities without restarting `node-agent`.
- Only for deep CPU/memory profiling or Lighthouse audits, attach `chrome-devtools-mcp` on demand to the same local Chrome CDP port and detach right after collecting measurements (never store raw cookies or auth headers in artifacts).
- **Windows Node Onboarding (`InteractiveToken`)**: Run `.\deploy\windows\bootstrap-nous-node.ps1 -Profile <work|home> -Role node` (included in `nous-runtime` release tarballs). It verifies a persistent Node.js `>= 22.12.0` binary (rejecting ephemeral `fnm_multishells`/`Temp` shims), checks Chrome/Edge + bundled `agent-browser` via `nous doctor --json`, and registers Task Scheduler strictly with `LogonType Interactive` (`InteractiveToken`) and `RunLevel Limited` — **never** a Session 0 Windows Service.
