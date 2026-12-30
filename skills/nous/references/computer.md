# Nous Native Desktop CUA (`nous_computer_*` MCP + `nous computer` CLI)

Use Nous Native Desktop CUA for opt-in accessibility tree inspection, redacted window screenshots, and structured native GUI actions on connected macOS (`macos-ax` via `NousCuaHelper.app`), Windows (`windows-uia` via `nous-cua-win.exe`), and Linux (`linux-atspi` via `nous-cua-linux`) nodes.

> **Opt-in by default**: `profile.json` sets `node.desktopCua.enabled: false` by default (`DESKTOP_CUA_DISABLED`). Only enable it on nodes where native GUI control is explicitly desired.

## Native MCP Tools for Bots (`nous_computer_*`)

Agents running inside Nous sessions receive 14 native Hub-controlled MCP tools via `ControlledToolGateway`:

| MCP Tool | Key Parameters | Backing RPC | Security & Lifecycle |
| :--- | :--- | :--- | :--- |
| `nous_computer_capabilities` | `{ nodeId? }` | `computer.capabilities` | Base **`L1`** (Owner only; **`L0` hard-blocked**). Reports provider, permissions, session state, or `DESKTOP_CUA_DISABLED` / `HELPER_UNAVAILABLE`. |
| `nous_computer_apps` | `{ nodeId? }` | `computer.apps` | Base **`L1`** (**`L0` hard-blocked**). Lists running desktop apps with OS-verified identities (`appId`, `pid`, `bundleId`, `executablePath`, `packageFamilyName`, `sensitiveCategory`). |
| `nous_computer_windows` | `{ nodeId?, appId?, includeMinimized? }` | `computer.windows` | Base **`L1`** (**`L0` hard-blocked**). Lists windows with bounds, `dpiScale`, `minimized`, `focused`, and `elevated` flags. |
| `nous_computer_snapshot` | `{ nodeId?, windowId, maxDepth?, interactiveOnly?, delta?, baseSnapshotId?, filter?: { role?, nameContains?, maxNodes? } }` | `computer.snapshot` | Base **`L1`** + async `computer.preflight` (`read`): **`L1`** on explicit `allowlistApps`, **`L2`** (per-app scoped) on unlisted apps in `allowlist_with_l2` mode, hard-denied on `APP_DENYLISTED`. Scrubs password nodes to `[REDACTED_PASSWORD]` BEFORE applying optional `filter`, preserving `redactedPasswordCount` and `snapshotId`, and supports incremental `treeDiff`. |
| `nous_computer_screenshot` | `{ nodeId?, windowId, annotated?, format?, quality?, maxWidth?, crop?: { x, y, width, height, space: "window_norm"\|"image_px", screenshotId? }, inlineImage? }` | `computer.screenshot` | Base **`L1`** + async `computer.preflight` (`screenshot`). Masks password fields & overlapping denylisted windows on the bitmap strictly BEFORE `@uN` annotation, optional `crop` region zoom, and encoding. Returns `cropBoundsLogical` when cropped so subsequent `image_px` clicks map accurately to global logical coords. Persists JPEG/PNG (`<= 4 MiB`) in Hub `ArtifactStore` with **15m TTL (`900_000` ms)**, returns compact **`ArtifactRef`** (zero raw `base64`), and progressively compacts JPEG to **`<= 512 KiB`** by default (`inlineImage !== false`) so sandboxed agents always receive native MCP `image` blocks. |
| `nous_computer_click` | `{ nodeId?, windowId, target?, snapshotId?, point?, button?: "left"\|"double"\|"right", focusPolicy? }` | `computer.action` (`click` / `double_click` / `right_click`) | Base **`L1`** + async `computer.preflight` (`write`). Targets `@uN` ref (with freshness validation) or `{ x, y, space: "image_px"\|"window_norm", screenshotId? }`. |
| `nous_computer_type_text` | `{ nodeId?, windowId, target?, snapshotId?, text, mode?: "type_text"\|"set_value", focusPolicy? }` | `computer.action` (`type_text` / `set_value`) | Base **`L1`** + async `computer.preflight` (`write`). Blocks password fields (`PASSWORD_FIELD_BLOCKED`). Raw `text` is **never** written to approval summaries or SQLite `session_events` (redacted as `"[redacted text, N chars]"`). |
| `nous_computer_press_key` | `{ nodeId?, windowId, keys, focusPolicy? }` | `computer.action` (`press_key`) | Base **`L1`** + async `computer.preflight` (`write`). Dispatches 1..8 key chord names (e.g. `["Meta", "k"]`, `["Enter"]`). |
| `nous_computer_scroll` | `{ nodeId?, windowId, target?, snapshotId?, point?, direction, amount?, focusPolicy? }` | `computer.action` (`scroll`) | Base **`L1`** + async `computer.preflight` (`write`). Scrolls `up\|down\|left\|right` (`amount`: `1..20000`). |
| `nous_computer_focus` | `{ nodeId?, windowId }` | `computer.action` (`focus`) | Base **`L1`** + async `computer.preflight` (`write`). Brings the target window to focus. |
| `nous_computer_move_resize` | `{ nodeId?, windowId, bounds }` | `computer.action` (`move_resize`) | Base **`L1`** + async `computer.preflight` (`write`). Updates window `{ x, y, width, height }`. |
| `nous_computer_launch_app` | `{ nodeId?, appId }` | `computer.action` (`launch_app`) | Base **`L1`** + async `computer.preflight` (`write`, `appId` policy check): launches a desktop app by app name / Bundle ID / `.desktop` ID / executable path. **`L1`** on explicit `allowlistApps` with `allowWrite: true`, **`L2`** (per-app scoped) on other/unlisted apps in `allowlist_with_l2` mode, hard-denied on `APP_DENYLISTED` or unlisted in `allowlist_only`. |
| `nous_computer_script` | `{ nodeId?, windowId, script, maxOps?, timeoutMs?, focusPolicy?, finalObserve?: "delta_snapshot"\|"snapshot"\|"screenshot"\|"none", screenshotFormat?, screenshotQuality?, screenshotMaxWidth?, snapshotMaxDepth?, snapshotInteractiveOnly?, inlineImage? }` | `computer.script` | Base **`L1`** + async `computer.preflight` (`write`). **Batch-first entrypoint** for 2+ sequential single-window UI steps in 1 RPC. Runs inside an isolated `Worker` + `vm.Context` (`codeGeneration: { strings: false, wasm: false }`, `env: {}`) with `Proxy`-wrapped `win.*` helpers supporting positional & object args (`snapshot`, `find`, `exists`, `waitFor`, `click`, `doubleClick`, `rightClick`, `clickMatch`, `typeText`, `setValue`, `pressKey`, `scroll`, `focus`, `moveResize`, `screenshot` [max 3 keyframes/script, `<= 512 KiB` inline], `assert`, `sleep`) and actionable typo hints. Arms physical human-input preemption (`HUMAN_INPUT_PREEMPTED`), holds one outer per-window lock, pins OS process identity, returns structured partial-failure results (`ok: false`, `logs`, `opsExecuted`, `recoverySnapshot`) on non-security throws, redacts raw script & typed inputs everywhere, and materializes keyframes + `finalScreenshot` as 15m TTL `ArtifactRef`s + inline MCP `image` blocks. |
| `nous_computer_flow` | `{ action: "list"\|"get"\|"save"\|"delete"\|"compile"\|"run"\|"heal", nodeId?, windowId?, slug?, flow?, save?, inputs?, startStepIndex?, timeoutMs?, focusPolicy?, finalObserve?, stepId?, stepIndex?, locators?, expectedVersion?, replayRemaining?, inlineImage? }` | `computer.flow_compile`, `computer.flow_run` | Base **`L1`** (**`L0` hard-blocked with zero preflight RPC**). Stores secret-free compiled flows in private Knowledge Git (`desktop-flows/<slug>.json`, validated with `DesktopCuaFlowSchema` rejecting `@uN` refs + `assertNoSecrets`). `compile` requires `read` preflight; `run` and `heal(..., replayRemaining: true)` require `write` preflight and execute directly over the persistent OS helper (**0 LLM turns, 0 Worker spawns, 1 RPC**), enforcing strict OS `appId` pinning, input scrubbing, deterministic assertions, single-point `needs_heal` recovery (never downgrading hard security errors), and 15m TTL `ArtifactRef` screenshots + optional inline MCP `image` block (`<= 512 KiB`). |

## Agent Ergonomics: Batch-First `nous_computer_script` & Lightweight Delegation

- **Batch-First Scripting**: Whenever a desktop task takes 2+ sequential UI steps on the same window (e.g., click search -> type -> press Enter -> wait -> verify -> capture keyframe), prefer a single `nous_computer_script` call over chained atomic `click`/`type_text`/`press_key`/`scroll` calls. Positional shorthands (`await win.click("@u3")`, `await win.typeText("@u2", "query")`, `await win.pressKey("Enter")`, `await win.scroll("down", 400)`) work alongside options objects, and `win.screenshot({ crop?, label? })` captures up to 3 inline keyframes (`<= 512 KiB`) per script.
- **Physical Human-Input Preemption (`HUMAN_INPUT_PREEMPTED`)**: Active scripts and compiled flows arm native human-input monitoring (`CGEventTap`/HID on macOS, `GetLastInputInfo`/`GetCursorPos`/`VK_ESCAPE` on Windows, X11 pointer/keymap on Linux) while tagging Nous-injected synthetic events. If the human physically moves the mouse beyond the deadband (`12pt`) or presses `Escape`, automation immediately aborts with `HUMAN_INPUT_PREEMPTED` without fighting the user's cursor.
- **Lightweight Sub-Bot Delegation for Routine GUI Checks**: When delegating repetitive UI verification or multi-window inspection to a helper Bot, pass `nous_bot_delegate({ targetBot, prompt, contextMode: "minimal", effort: "low" })` so the child session avoids carrying parent transcript bloat and completes fast desktop CUA loops with minimal token overhead.

## Security, Policy & Isolation Invariants

- **Default Disabled (`enabled: false`)**: `profile.json` `node.desktopCua.enabled` defaults to `false`; all desktop CUA operations fail closed with `DESKTOP_CUA_DISABLED` until explicitly enabled.
- **`L0` Hard-Blocked**: All 14 `nous_computer_*` MCP tools have base level `L1`, so `L0` (non-owner / read-only) sessions are unconditionally blocked by `ControlledToolGateway`.
- **Short-TTL `allow_l1`-Only Preflight Cache**: Hub caches ONLY `allowed: true && policyDecision === "allow_l1" && sensitiveCategory === "none"` window-scoped preflight results for `5_000` ms (bounded max 512 entries, keyed by `nodeId + connectionGen + windowId + operation`). `require_l2`, `deny`, sensitive categories, and `launch_app` are **NEVER** cached; entries immediately invalidate on `WINDOW_NOT_FOUND`, `APP_DENYLISTED`, `APP_NOT_ALLOWLISTED`, `DESKTOP_CUA_DISABLED`, or node disconnect/reconnect, while Node-side `DesktopCuaBridge` always re-evaluates local policy on every call.
- **OS-Verified App Identity Only**: Policy matching inspects only OS-verified `bundleId` + canonical `executablePath` + `signingTeamId`/`codeSignValid` (macOS) or canonical `executablePath` + `packageFamilyName` (Windows) — **never** mutable window titles.
- **`L1` Explicit `allowlistApps` vs Per-App `L2` Scoping**:
  - Apps in `node.desktopCua.allowlistApps` allow `read`/`screenshot` at `L1` (and `write` at `L1` only when `allowWrite: true`; otherwise writes require `L2`).
  - In `allowlist_with_l2` mode (`allowUnlistedApps: true`), unlisted apps trigger `L2` approval strictly scoped by `approvalScopeKey = verifiedAppId` (approving `allow_session` for one app never unlocks another app).
  - Unlisted apps and sensitive app categories (`terminal`, `browser`, `im_mail`, `system_settings`) enforce `denyAllowSession: true`, requiring per-action `allow_once` approval.
- **Immutable Hard-Denylist (`APP_DENYLISTED`)**: Node-side hard-denylist unconditionally rejects `snapshot`, `screenshot`, and `action` before L2 approval is ever prompted (cannot be overridden by `allowlistApps` or spoofed window titles): macOS Keychain Access (`com.apple.keychainaccess`), Apple Passwords (`com.apple.passwords`), SecurityAgent (`com.apple.securityagent`), CoreAuthUI (`com.apple.coreauthui`), 1Password, Bitwarden, KeePass/KeePassXC, Dashlane, and Windows `CredentialUIBroker.exe`, `consent.exe`, `LogonUI.exe`.
- **Password Field Redaction & Bitmap Masking**: Accessibility snapshots scrub `isPassword` / `AXSecureTextField` / `IsPassword` fields to `[REDACTED_PASSWORD]`, typing into password fields fails with `PASSWORD_FIELD_BLOCKED`, and screenshots paint opaque `[REDACTED]` masks over password regions and overlapping denylisted windows prior to `@uN` annotation and JPEG/PNG encoding.
- **15-Minute TTL `ArtifactRef` Screenshots**: Hub stores screenshot binaries in `ArtifactStore` with 15-minute TTL (`900_000` ms default) and returns compact `ArtifactRef` metadata (`artifact`, `artifactId`, `downloadUrl`, `expiresAt`, `imageSizePx`, `windowBoundsLogical`, `dpiScale`, `redactedRegionsCount`) — never raw `base64`.
- **Non-Loopback Cleartext `ws://` TLS Guard (`INSECURE_TRANSPORT_BLOCKED`)**: Hub rejects `computer.*` RPC/REST dispatch over non-loopback cleartext `ws://` unless the node connects over loopback or TLS (`wss://` / `x-forwarded-proto=https`).
- **Dual-Instance `work`/`home` Isolation**: When `>= 2` co-resident profiles enable `node.desktopCua`, `nous profile validate` (`assertProfilesPhysicallyIsolated`) requires every enabled profile to set `mode: "allowlist_only"`, `allowUnlistedApps: false`, and non-empty, wildcard-free, strictly mutually disjoint `allowlistApps`.

## CLI Workflow (`nous computer`)

```bash
# 1. Probe desktop CUA capabilities, permissions, and session state (--node auto-selects when 1 online node exists)
nous computer capabilities [--node <nodeId>] --json

# 2. Discover running apps and windows (--no-minimized excludes minimized windows)
nous computer apps [--node <nodeId>] --json
nous computer windows [--node <nodeId>] [--app <appId>] [--no-minimized] --json

# 3. Capture compact accessibility tree snapshot (--all-nodes sets interactiveOnly=false; --delta returns treeDiff; optional filter flags)
nous computer snapshot --window <windowId> [--node <nodeId>] [--max-depth 6] [--all-nodes] [--delta] [--base-snapshot <id>] [--role button] [--name-contains "Save"] [--max-nodes 50] --json

# 4. Capture password-masked screenshot stored as 15m TTL ArtifactRef (no raw base64)
nous computer screenshot --window <windowId> [--node <nodeId>] [--annotated] [--format jpeg|png] [--quality 82] [--max-width 1280] --json

# 5. Execute structured desktop actions by @uN ref, DPI-safe point coordinates, keys, scroll, bounds, or app launch
nous computer action --action click --window <windowId> --target @u12 --snapshot <snapshotId> [--focus-policy background_only|allow_focus] --json
nous computer action --action click --window <windowId> --point-x 320 --point-y 180 --point-space image_px --screenshot <screenshotId> --json
nous computer action --action double_click --window <windowId> --point-x 0.5 --point-y 0.25 --point-space window_norm --json
nous computer action --action right_click --window <windowId> --target @u8 --snapshot <snapshotId> --json
nous computer action --action set_value --window <windowId> --target @u4 --snapshot <snapshotId> --text "hello" --json
nous computer action --action type_text --window <windowId> --target @u4 --snapshot <snapshotId> --text "中文输入" --focus-policy allow_focus --json
nous computer action --action press_key --window <windowId> --keys Meta,k --json
nous computer action --action scroll --window <windowId> --target @u2 --direction down --amount 400 --json
nous computer action --action focus --window <windowId> --json
nous computer action --action move_resize --window <windowId> --bounds 100,80,1280,800 --json
nous computer action --action launch_app --app com.apple.iphonesimulator [--node <nodeId>] --json

# 6. Execute a multi-step single-window Code-Mode script (1 RPC, compact stateSummary + finalObserve)
nous computer script --window <windowId> --script 'await win.clickMatch({ role: "button", nameContains: "Search" }); await win.typeText({ text: "hello" }); await win.pressKey({ keys: ["Enter"] }); return await win.waitFor({ nameContains: "Results", timeoutMs: 2000 });' --final-observe delta_snapshot --json
nous computer script --window <windowId> --script-file ./flow.js --max-ops 40 --timeout-ms 25000 --final-observe screenshot --json

# 7. Compile, store, replay (0 LLM turns, 0 Worker spawns), and single-point self-heal Desktop Flows
nous computer flow compile --window <windowId> --slug quick-search --title "Quick Search" --save --json
nous computer flow list --json
nous computer flow get quick-search --json
nous computer flow run quick-search --window <windowId> --input query=hello --final-observe delta_snapshot --json
nous computer flow heal quick-search --step-id step_3_click --locators-json '[{"strategy":"role_name","role":"button","name":"Run Search"}]' --expected-version 1 --replay-remaining --window <windowId> --input query=hello --json
nous computer flow save quick-search --file ./quick-search.json --json
nous computer flow delete quick-search --json
```

### Compiled Desktop Flows: Stable AX/UIA Locators & Single-Point Self-Healing

- **Ranked Multi-Candidate Locators (Zero `@uN` Refs)**: Every compiled step uses ranked stable locators (`role_name` -> `role_name_contains` -> `role_description` -> `name_exact` -> `path_roles` -> `window_norm_point`). Ephemeral `@uN` refs are strictly rejected by `DesktopCuaFlowLocatorSchema` and `KnowledgeRepo`.
- **Single-Point Self-Healing (`needs_heal` -> `heal`)**: On minor UI label/layout drift, `computer.flow_run` stops at the drifted step, captures one compact redacted `recoverySnapshot`, and returns `status: "needs_heal"` with `healContext`. Patching ONLY the broken step via `nous_computer_flow(action="heal", ..., replayRemaining=true)` increments `version++` & `metadata.healCount++` in private Knowledge Git (`desktop-flows/<slug>.json`) and resumes from the healed step. Hard security/lifecycle errors (`APP_DENYLISTED`, `APP_NOT_ALLOWLISTED`, `PASSWORD_FIELD_BLOCKED`, `DESKTOP_SESSION_LOCKED`, `WINDOW_NOT_FOUND`, `ELEVATION_REQUIRED`, `CAPTURE_PROTECTED`, pinned process drift) **never** downgrade to `needs_heal` and always fail closed.

### Supported Actions (`DesktopCuaActionNameSchema`)

| Action | Required / Key Flags | Notes |
| :--- | :--- | :--- |
| `click`, `double_click`, `right_click` | `--window`, (`--target` + `--snapshot` OR `--point-x`/`--point-y`/`--point-space` [+ `--screenshot`]) | `@uN` refs verify `(pid, processStartTimeMs, windowId, role, boundsDrift <= 50%)` and return `STALE_ELEMENT_REF` when stale. |
| `set_value`, `type_text` | `--window`, `--text`, optional `--target`/`--snapshot`, `--focus-policy` | Rejects password fields (`PASSWORD_FIELD_BLOCKED`). Default focus policy is `background_only`; use `--focus-policy allow_focus` for foreground IME/clipboard input when required. |
| `press_key` | `--window`, `--keys <k1,k2>` (1..8 keys), optional `--focus-policy` | Sends key combinations to the target window. |
| `scroll` | `--window`, `--direction up\|down\|left\|right`, optional `--amount <1..20000>`, `--target`/`--point-*` | Supports targeted or coordinate-based scrolling. |
| `focus` | `--window` | Activates and focuses the target window. |
| `move_resize` | `--window`, `--bounds <x,y,w,h>` | Moves/resizes window to logical rect (`width >= 0`, `height >= 0`). |
| `launch_app` | `--app <appId>` (no `--window` required) | Launches an allowed desktop application by verified `appId`. |

## macOS & Windows Operational Notes

### macOS (`NousCuaHelper.app`)
- **Hidden App Bundle (`LSUIElement=true`)**: Packaged as a no-Dock background app (`dev.nous.cua-helper`, embedded in `Nous.app/Contents/Helpers/NousCuaHelper.app` or installed to `~/.nous/tools/NousCuaHelper.app`) so macOS TCC permissions (`Accessibility` and `Screen Recording`) bind to a stable responsible app identity instead of being revoked on `brew upgrade node`.
- **Optional Signing**: Uses Developer ID signing & notarization when `APPLE_CERTIFICATE` is configured in CI, and falls back cleanly to \$0 local ad-hoc signing (or a local self-signed cert) without requiring a paid Apple Developer account.
- **Per-Profile Socket Auth**: Communicates over `<profileRootDir>/run/desktop-cua.sock` (`0700` dir / `0600` socket) with `LOCAL_PEERCRED` same-UID verification and a startup bearer token.
- **Unlocked Aqua Session, Space-Safe Focus & `move_resize`**: Background and occluded windows (including Electron/VS Code via `AXManualAccessibility = true`) work smoothly while the Aqua session is unlocked, using three-tier focus escalation (`a11y_semantic` including `AXPress`/`AXOpen`/`AXIncrement`/`AXDecrement`/`AXSelected`/`AXScrollBar`/`AXScrollToVisible` -> `background_event` -> `foreground_input` only with `focusPolicy: "allow_focus"`). `focus` verifies live frontmost PID via SystemWide AX (`kAXFocusedApplicationAttribute`) with RunLoop-pumping polling, extends cross-Space budget (~1200ms), and raises/mains the window after activation completes. `move_resize` checks `AXFullScreen` (returning structured `WINDOW_FULLSCREEN`), checks `AXUIElementIsAttributeSettable`, uses `size -> position -> size` when shrinking or crossing displays, and accepts OS-clamped bounds within `±8pt`. When the screen is locked, WindowServer halts frame compositing and blocks `CGEventPost`, so helper calls deterministically return `DESKTOP_SESSION_LOCKED` (and `SECURE_INPUT_ACTIVE` / `NO_ACTIVE_DISPLAY` / `WINDOW_MINIMIZED` / `WINDOW_FULLSCREEN` / `HUMAN_INPUT_PREEMPTED` as applicable).

### Windows (`nous-cua-win.exe` & `InteractiveToken`)
- **Task Scheduler `InteractiveToken` Only**: `node-agent` and `nous-cua-win.exe` MUST run in the interactive user desktop session via Task Scheduler `InteractiveToken` — **never** as a non-interactive Session 0 Windows Service (Session 0 deterministically returns `WINDOWS_SESSION_0_UNSUPPORTED`).
- **DPI & Hybrid Capture**: Embeds a `PerMonitorV2` DPI-awareness manifest, aligns window geometry with `DWMWA_EXTENDED_FRAME_BOUNDS` (`image_px` / `window_norm` reverse mapping eliminates high-DPI click drift), runs COM MTA with `IUIAutomationCacheRequest` caching, and uses WGC (`CreateFreeThreaded`) + `PrintWindow` hybrid capture.
- **UIPI & Lock Guards**: Medium Integrity Level processes cannot drive elevated (Administrator / High IL) windows and deterministically return `ELEVATION_REQUIRED` instead of silently dropping input. Screen lock, disconnected RDP sessions, UAC Secure Desktop, protected windows, or minimized windows return `DESKTOP_SESSION_LOCKED`, `DESKTOP_SESSION_DISCONNECTED`, `SECURE_DESKTOP_ACTIVE`, `CAPTURE_PROTECTED`, or `WINDOW_MINIMIZED`.

### Linux (`nous-cua-linux`, X11 + AT-SPI2)
- **Pure-Rust Zero-C-Dev Helper**: Standalone binary (`~/.nous/tools/nous-cua-linux`, `~/.local/bin/nous-cua-linux`, or `native/nous-cua-linux/target/release/nous-cua-linux`) built with pure-Rust `x11rb` (X11 EWMH/XTest/GetImage) and `zbus` (AT-SPI2 D-Bus).
- **Systemd-Friendly Discovery**: Automatically discovers `DISPLAY` (`/tmp/.X11-unix/X*`), `XAUTHORITY` (`/run/user/$UID/gdm/Xauthority` or `~/.Xauthority`), session D-Bus, and AT-SPI2 bus (`org.a11y.Bus.GetAddress`), and reports screen lock (`DESKTOP_SESSION_LOCKED`) or headless sessions (`NO_ACTIVE_DISPLAY`).
- **UTF-8 / Chinese Input & Password Safety**: Uses AT-SPI2 `EditableText` / `Action` when available and falls back to XTest + pure-Rust X11 UTF-8 clipboard paste (`Ctrl+V`, or `Ctrl+Shift+V` on terminals) with automatic save/restore; scrubs `password-text` nodes to `[REDACTED_PASSWORD]` and blocks Linux password managers/keyrings (`1password`, `bitwarden`, `keepassxc`, `seahorse`, `gnome-keyring`, `kwalletmanager`, polkit agents).
