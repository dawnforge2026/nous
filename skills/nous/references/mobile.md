# Nous Mobile CUA (`nous_mobile_*` MCP + `nous mobile` CLI)

Use Nous Mobile CUA for opt-in high-efficiency Android and iOS device automation across emulators, simulators, and real devices using zero-spawn ADB wire protocol (`127.0.0.1:5037`), loopback-only WDA/Android HTTP hot drivers, unified `@mN` password-redacted accessibility trees, and sandboxed Code-Mode `nous_mobile_script`.

> **Opt-in by default**: `profile.json` sets `node.mobileCua.enabled: false` (`MOBILE_CUA_DISABLED`) and `allowRealDevices: false` (`REAL_DEVICE_NOT_ALLOWED`) by default.

## Native MCP Tools for Bots (`nous_mobile_*`)

Agents running inside Nous sessions receive 6 lean Hub-controlled MCP tools under `group: "mobile"`:

| MCP Tool | Key Parameters | Backing RPC | Security & Lifecycle |
| :--- | :--- | :--- | :--- |
| `nous_mobile_capabilities` | `{ nodeId?, refresh? }` | `mobile.capabilities` | Base **`L1`** (**`L0` hard-blocked**). Reports `adbWireAvailable`, `simctlAvailable`, `devicectlAvailable`, `idbAvailable`, or `MOBILE_CUA_DISABLED`. |
| `nous_mobile_devices` | `{ nodeId?, platform?, includeOffline? }` | `mobile.devices` | Base **`L1`** (**`L0` hard-blocked**). Lists Android/iOS emulators, simulators, and real devices with state, `screenSize`, `foregroundApp`, and active driver. |
| `nous_mobile_snapshot` | `{ nodeId?, deviceId, maxDepth?, interactiveOnly?, delta?, baseSnapshotId?, filter? }` | `mobile.snapshot` | Base **`L1`** + async `mobile.preflight` (`read`). Normalizes Android UIAutomator XML and iOS WDA/idb trees into `@mN` refs, unconditionally redacts password fields to `[REDACTED_PASSWORD]`, supports incremental `treeDiff` and post-redaction `filter`. |
| `nous_mobile_screenshot` | `{ nodeId?, deviceId, format?, quality?, maxWidth? }` | `mobile.screenshot` | Base **`L1`** + async `mobile.preflight` (`screenshot`). Persists PNG/JPEG (`<= 4 MiB`) in Hub `ArtifactStore` with **15m TTL (`900_000` ms)** and returns compact **`ArtifactRef`** (zero raw `base64`). |
| `nous_mobile_act` | `{ nodeId?, deviceId, action, target?, snapshotId?, point?, endPoint?, direction?, durationMs?, text?, key?, appId?, url?, finalObserve? }` | `mobile.action` | Base **`L1`** + async `mobile.preflight` (`write`). Supports all 11 actions (`tap`, `double_tap`, `long_press`, `swipe`, `type_text`, `press_key`, `back`, `home`, `launch_app`, `stop_app`, `open_url`). Blocks password fields (`PASSWORD_FIELD_BLOCKED`) and scrubs raw `text` from approval summaries and SQLite logs. |
| `nous_mobile_script` | `{ nodeId?, deviceId, script, maxOps?, timeoutMs?, finalObserve?, snapshotMaxDepth?, snapshotInteractiveOnly?, screenshotFormat?, screenshotMaxWidth? }` | `mobile.script` | Base **`L1`** + async `mobile.preflight` (`write`). Runs up to 80 sequential single-device steps inside an isolated `Worker` + `vm.Context` (`codeGeneration: { strings: false, wasm: false }`, `env: {}`) with frozen `dev.*` helpers (`snapshot`, `find`, `exists`, `waitFor`, `tap`, `doubleTap`, `longPress`, `tapMatch`, `swipe`, `typeText`, `pressKey`, `back`, `home`, `foregroundApp`, `sleep`, `log`) in **1 LLM turn + 1 RPC**, materializing `finalScreenshot` as a 15m TTL `ArtifactRef`. |

## Security, Policy & Isolation Invariants

- **Opt-In & Fail-Closed Real Devices**: `node.mobileCua.enabled` defaults to `false` (`MOBILE_CUA_DISABLED`) and `allowRealDevices` defaults to `false` (`REAL_DEVICE_NOT_ALLOWED`).
- **`L0` Hard-Blocked**: All 6 `nous_mobile_*` MCP tools have base level `L1`, so `L0` sessions are blocked with zero node preflight RPCs.
- **Short-TTL `allow_l1`-Only Preflight Cache**: Hub caches ONLY `allowed: true && policyDecision === "allow_l1" && sensitiveCategory === "none" && !denyAllowSession` device decisions for `5_000` ms (max 512 entries, keyed by `nodeId + connectionGen + deviceId + operation`). `require_l2`, `deny`, sensitive categories, and app-scoped overrides are never cached; entries invalidate immediately on disconnect/reconnect or device/app/policy errors.
- **Immutable Hard-Denylist (`APP_DENYLISTED`)**: Password managers (1Password, Bitwarden, KeePass, Dashlane, LastPass, Apple Passwords, Android Keychain) and 2FA authenticators (Google Authenticator, Authy, Microsoft Authenticator, Duo Mobile, Aegis, Yubico, Okta Verify) are unconditionally blocked before L2 approval.
- **Loopback-Only Hot Drivers (`INSECURE_DRIVER_URL_BLOCKED`)**: `adbHost` and `hotDriverUrls[deviceId]` strictly allow loopback (`127.0.0.1`, `[::1]`, `localhost`) with zero embedded credentials.
- **Non-Loopback Cleartext `ws://` TLS Guard (`INSECURE_TRANSPORT_BLOCKED`)**: Hub blocks `mobile.*` RPCs over non-loopback cleartext `ws://` unless `hub.allowInsecureMobileCuaTransport: true`.
- **Dual-Instance `work`/`home` Isolation**: When `>= 2` co-resident profiles enable `node.mobileCua`, `assertProfilesPhysicallyIsolated` enforces `mode: "allowlist_only"`, `allowUnlistedDevices: false`, and non-empty, wildcard-free, strictly disjoint `allowlistDevices`.

## CLI Workflow (`nous mobile`)

```bash
# 1. Probe capabilities and list connected Android/iOS devices
nous mobile capabilities [--node <nodeId>] [--refresh] --json
nous mobile devices [--node <nodeId>] [--platform android|ios] [--include-offline] --json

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
```
