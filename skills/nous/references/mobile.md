# Nous Mobile CUA (`nous_mobile_*` MCP + `nous mobile` CLI + Live Stream)

Use Nous Mobile CUA for opt-in high-efficiency Android, iOS, and HarmonyOS / OpenHarmony device automation across emulators, simulators, and real devices using zero-spawn ADB wire protocol (`127.0.0.1:5037`), loopback-only WDA/Android HTTP hot drivers, automatic iOS Simulator `idb` (`ios_idb`) + `simctl` fallback, HarmonyOS `hdc` + on-device `uitest`/`snapshot_display`/`aa` (`harmony_hdc`), unified `@mN` password-redacted accessibility trees, sandboxed Code-Mode `nous_mobile_script`, **0-LLM Compiled Mobile Flows (`nous_mobile_flow`)**, and strict real-`ack` live screen streaming (`/ws/mobile/:nodeId/:deviceId`).

> **Opt-in by default**: `profile.json` sets `node.mobileCua.enabled: false` (`MOBILE_CUA_DISABLED`) and `allowRealDevices: false` (`REAL_DEVICE_NOT_ALLOWED`) by default.

## Native MCP Tools for Bots (`nous_mobile_*`)

Agents running inside Nous sessions receive 7 lean Hub-controlled MCP tools under `group: "mobile"`:

| MCP Tool | Key Parameters | Backing RPC | Security & Lifecycle |
| :--- | :--- | :--- | :--- |
| `nous_mobile_capabilities` | `{ nodeId?, refresh? }` | `mobile.capabilities` | Base **`L1`** (**`L0` hard-blocked**). Reports `adbWireAvailable`, `simctlAvailable`, `devicectlAvailable`, `idbAvailable`, `harmonyAvailable`, `hdcAvailable`, or `MOBILE_CUA_DISABLED`. |
| `nous_mobile_devices` | `{ nodeId?, platform?, includeOffline? }` | `mobile.devices` | Base **`L1`** (**`L0` hard-blocked**). Lists Android/iOS/HarmonyOS emulators, simulators, and real devices with state, `screenSize`, `foregroundApp`, and active driver (`adb_wire`, `ios_wda_http`, `ios_simctl`, `ios_idb`, `harmony_hdc`, etc.). |
| `nous_mobile_snapshot` | `{ nodeId?, deviceId, maxDepth?, interactiveOnly?, delta?, baseSnapshotId?, filter? }` | `mobile.snapshot` | Base **`L1`** + async `mobile.preflight` (`read`). Normalizes Android UIAutomator XML, iOS WDA/idb trees, and HarmonyOS `uitest dumpLayout` JSON into `@mN` refs, unconditionally redacts password fields to `[REDACTED_PASSWORD]`, supports incremental `treeDiff` and post-redaction `filter`. |
| `nous_mobile_screenshot` | `{ nodeId?, deviceId, format?, quality?, maxWidth?, inlineImage? }` | `mobile.screenshot` | Base **`L1`** + async `mobile.preflight` (`screenshot`). Persists PNG/JPEG (`<= 4 MiB`) in Hub `ArtifactStore` with **15m TTL (`900_000` ms)**, returns compact **`ArtifactRef`** in the text block (zero raw `base64` in JSON/SQLite), and emits a native MCP `image` content block by default when `<= 512 KiB` (`inlineImage: true`). |
| `nous_mobile_act` | `{ nodeId?, deviceId, action, target?, snapshotId?, point?, endPoint?, direction?, durationMs?, text?, key?, appId?, url?, finalObserve?, inlineImage? }` | `mobile.action` | Base **`L1`** + async `mobile.preflight` (`write`). Supports all 11 actions (`tap`, `double_tap`, `long_press`, `swipe`, `type_text`, `press_key`, `back`, `home`, `launch_app`, `stop_app`, `open_url`) across Android ADB wire/hot HTTP, iOS WDA HTTP, automatic iOS Simulator `idb` (`ios_idb`) + `simctl` fallback, and HarmonyOS `hdc` (`harmony_hdc` via `uitest uiInput` & `aa`). Blocks password fields (`PASSWORD_FIELD_BLOCKED`), scrubs raw `text`, and emits an inline MCP `image` block when `finalObserve: "screenshot"` & `<= 512 KiB`. |
| `nous_mobile_script` | `{ nodeId?, deviceId, script, maxOps?, timeoutMs?, finalObserve?, snapshotMaxDepth?, snapshotInteractiveOnly?, screenshotFormat?, screenshotMaxWidth?, inlineImage? }` | `mobile.script` | Base **`L1`** + async `mobile.preflight` (`write`). Runs up to 80 sequential single-device steps inside an isolated `Worker` + `vm.Context` (`codeGeneration: { strings: false, wasm: false }`, `env: {}`) with frozen `dev.*` helpers (`snapshot`, `find`, `exists`, `waitFor`, `tap`, `doubleTap`, `longPress`, `tapMatch`, `swipe`, `typeText`, `pressKey`, `back`, `home`, `foregroundApp`, `sleep`, `log`) in **1 LLM turn + 1 RPC**, materializing `finalScreenshot` as a 15m TTL `ArtifactRef` + optional inline MCP `image` block (`<= 512 KiB`). |
| `nous_mobile_flow` | `{ action: "list"\|"get"\|"save"\|"delete"\|"compile"\|"run"\|"heal", nodeId?, deviceId?, slug?, flow?, save?, inputs?, stepId?, stepIndex?, locators?, expectedVersion?, replayRemaining?, finalObserve?, inlineImage? }` | `mobile.flow_compile`, `mobile.flow_run` | Base **`L1`** (**`L0` hard-blocked with zero preflight RPC**) + async `mobile.preflight` (`read` for `compile`, `write` for `run` and `heal` with `replayRemaining: true`). Stores secret-free, `@mN`-free JSON flows in private Knowledge Git (`mobile-flows/<slug>.json`, enforced by `assertNoSecrets` + optimistic `expectedVersion`). Replays with **0 LLM turns**, **0 Worker spawns**, and **1 Hub↔Node RPC**. Redacts `inputs` values from summaries/logs and materializes `finalScreenshot` as a 15m TTL `ArtifactRef` + optional inline MCP `image` block (`<= 512 KiB`). |

## 0-LLM Compiled Flows, Stable Locators & Single-Point Self-Healing

- **Ranked Stable Locators (Zero Ephemeral `@mN` Refs)**: `MobileCuaFlowLocatorSchema` strictly rejects `@mN` refs and supports 7 ranked strategies: `resource_id` -> `accessibility_id` -> `role_text` -> `role_text_contains` -> `role_desc` -> `path_roles` -> `screen_norm_point`.
- **Allowlisted Step Ops**: `tap`, `double_tap`, `long_press`, `swipe`, `type_text`, `press_key`, `back`, `home`, `wait_for`, `read_value`, `sleep` (strictly excluding `launch_app`, `stop_app`, `open_url`, and `script`).
- **Deterministic Assertions**: `foreground_app_equals`, `element_visible`, `element_hidden`, `element_text_contains`, `output_non_empty`.
- **Single-Point UI-Drift Self-Healing**: When a non-security locator/assertion drifts, `run` returns `status: "needs_heal"` with `healContext` (failed step, `triedLocators`, and ONE compact redacted `recoverySnapshot`). Call `nous_mobile_flow({ action: "heal", slug, stepId, locators, expectedVersion, replayRemaining: true, deviceId, inputs })` to patch ONLY the drifted step (`version++`, `healCount++`) and resume immediately from the healed step. Hard security/lifecycle errors (`APP_DENYLISTED`, `APP_NOT_ALLOWLISTED`, `PASSWORD_FIELD_BLOCKED`, `REAL_DEVICE_NOT_ALLOWED`, `DEVICE_OFFLINE`, etc.) always fail closed and NEVER downgrade to `needs_heal`.

## Strict Real-`ack` Live Mobile Screen Streaming (`/ws/mobile/:nodeId/:deviceId`)

- Connect via WebSocket to `/ws/mobile/:nodeId/:deviceId?maxFps=5&quality=70&maxWidth=720&format=jpeg` with Hub viewer auth (Bearer token / cookie / query token) and allowed CORS Origin.
- Enforces `assertMobileCuaTransportAllowed(nodeId)` fail-closed and isolates each viewer with its own independent `streamId` (up to 8 viewers/device).
- Emits `{ type: "hello", streamId, ... }` followed by frame `seq = 1`, then **STRICTLY WAITS for genuine client `{ type: "ack", seq }` frames before capturing `seq + 1`** (NEVER fabricates synthetic `ack` frames; backpressured viewers exceeding 2 MiB are closed with `1008` `"backpressure_timeout"`).
- Checks foreground hard-denylist before every frame and immediately closes with `reason: "app_denylisted"` if a password manager or 2FA authenticator enters the foreground.

## Security, Policy & Isolation Invariants

- **Opt-In & Fail-Closed Real Devices**: `node.mobileCua.enabled` defaults to `false` (`MOBILE_CUA_DISABLED`) and `allowRealDevices` defaults to `false` (`REAL_DEVICE_NOT_ALLOWED`).
- **`L0` Hard-Blocked**: All 7 `nous_mobile_*` MCP tools have base level `L1`, so `L0` sessions are blocked with zero node preflight RPCs.
- **Short-TTL `allow_l1`-Only Preflight Cache**: Hub caches ONLY `allowed: true && policyDecision === "allow_l1" && sensitiveCategory === "none" && !denyAllowSession` device decisions for `5_000` ms (max 512 entries, keyed by `nodeId + connectionGen + deviceId + operation`). `require_l2`, `deny`, sensitive categories, and app-scoped overrides are never cached; entries invalidate immediately on disconnect/reconnect or device/app/policy errors.
- **Immutable Hard-Denylist (`APP_DENYLISTED`)**: Password managers (1Password, Bitwarden, KeePass, Dashlane, LastPass, Apple Passwords, Android Keychain) and 2FA authenticators (Google Authenticator, Authy, Microsoft Authenticator, Duo Mobile, Aegis, Yubico, Okta Verify) are unconditionally blocked before L2 approval.
- **Loopback-Only Hot Drivers (`INSECURE_DRIVER_URL_BLOCKED`)**: `adbHost` and `hotDriverUrls[deviceId]` strictly allow loopback (`127.0.0.1`, `[::1]`, `localhost`) with zero embedded credentials.
- **Non-Loopback Cleartext `ws://` TLS Guard (`INSECURE_TRANSPORT_BLOCKED`)**: Hub blocks `mobile.*` RPCs and `/ws/mobile/:nodeId/:deviceId` over non-loopback cleartext `ws://` unless `hub.allowInsecureMobileCuaTransport: true`.
- **Dual-Instance `work`/`home` Isolation**: When `>= 2` co-resident profiles enable `node.mobileCua`, `assertProfilesPhysicallyIsolated` enforces `mode: "allowlist_only"`, `allowUnlistedDevices: false`, and non-empty, wildcard-free, strictly disjoint `allowlistDevices`.

## CLI Workflow (`nous mobile`)

```bash
# 1. Probe capabilities and list connected Android/iOS/HarmonyOS devices
nous mobile capabilities [--node <nodeId>] [--refresh] --json
nous mobile devices [--node <nodeId>] [--platform android|ios|harmony] [--include-offline] --json

# 2. Capture unified @mN accessibility snapshot (with optional delta treeDiff & filter)
nous mobile snapshot --device <deviceId> [--node <nodeId>] [--max-depth 12] [--all-nodes] [--delta] [--base-snapshot <id>] [--role button] [--text-contains "Submit"] [--resource-id "btn_ok"] [--accessibility-id "loginBtn"] [--max-nodes 50] --json

# 3. Capture screenshot stored as 15m TTL ArtifactRef (zero raw base64)
nous mobile screenshot --device <deviceId> [--node <nodeId>] [--format png|jpeg] [--max-width 1080] --json

# 4. Execute structured actions by @mN ref, normalized/pixel coordinates, swipe, text, key, app, or URL
nous mobile act --device <deviceId> --action tap --target @m1 --snapshot <snapshotId> --json
nous mobile act --device <deviceId> --action tap --point-x 0.5 --point-y 0.8 --point-space screen_norm --json
nous mobile act --device <deviceId> --action swipe --direction up --duration-ms 300 --json
nous mobile act --device <deviceId> --action type_text --target @m2 --snapshot <snapshotId> --text "hello" --json
nous mobile act --device <deviceId> --action press_key --key enter --json
nous mobile act --device <deviceId> --action launch_app --app com.example.app --json
nous mobile act --device <deviceId> --action open_url --url https://example.com --json

# 5. Execute a multi-step Code-Mode script (1 RPC, 0 CLI spawns over ADB wire / WDA HTTP)
nous mobile script --device <deviceId> --script 'await dev.tapMatch({ role: "button", textContains: "Search" }); await dev.typeText({ target: "@m2", text: "nous" }); await dev.pressKey("enter"); return await dev.waitFor({ textContains: "Results", timeoutMs: 2000 });' --final-observe delta_snapshot --json

# 6. Compile, manage, replay (0-LLM, 0-Worker, 1-RPC), and single-point self-heal Mobile CUA flows
nous mobile flow compile --device <deviceId> --slug search-item --title "Search Item" --save --json
nous mobile flow list --json
nous mobile flow get search-item --json
nous mobile flow save search-item --file ./search-item.json [--expected-version 1] --json
nous mobile flow run search-item --device <deviceId> --input query=nous --final-observe delta_snapshot --json
nous mobile flow heal search-item --step-id step_3_tap --locators-json '[{"strategy":"resource_id","resourceId":"com.example:id/btn_submit_v2"}]' --expected-version 1 --replay-remaining --device <deviceId> --input query=nous --json
nous mobile flow delete search-item --json
```
