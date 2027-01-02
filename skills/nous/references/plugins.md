# Nous Plugin System (`nous plugins` & `plugins` MCP ToolGroup)

Nous supports isolated, manifest-driven local plugins stored under each profile's `plugins/` directory (`~/.nous-profiles/<profile>/plugins/<id>/nous-plugin.json`).

For a complete authoring guide (manifest v1 schema, zero-network Craft 3.0 HTML rules, `window.nous` SDK, and 1-turn Vibe Coding loop), load the bundled `plugin-builder` skill (`nous skills get plugin-builder --json`).

## Security, Approval & Live Hot-Reload Model
- **Physical Isolation**: Each profile has its own `paths.pluginsDir` (`<rootDir>/plugins`), enforced by `assertProfilesPhysicallyIsolated`.
- **Permissions Fingerprint Gate (Anti-TOCTOU)**: Hub computes a deterministic SHA-256 `permissionsHash` over `permissions` + executable `dataSources`/`actions`.
  - Newly discovered plugins start in `pending_approval` and cannot execute data sources until approved by an owner/admin.
  - Expanding `permissions` or changing executable commands/scripts/domains changes `permissionsHash` and automatically downgrades the plugin back to `pending_approval`.
  - Editing pure UI HTML, CSS, or JS asset files under the plugin directory does **not** change `permissionsHash` and hot-reloads with zero re-approval.
- **Multi-File Local Asset Inline Assembler**:
  - Surface entry HTML files may reference local relative `<link rel="stylesheet" href="./styles.css">` and `<script src="./app.js"></script>` assets.
  - Both `validatePluginDirectory` and `GET /api/v1/plugins/:id/surfaces/:surfaceId/bundle` inline local relative CSS/JS into `<style data-plugin-asset="...">` / `<script data-plugin-asset="...">`, strictly rejecting `..` traversal, absolute paths, symlinks escaping the plugin root, and external `http:`/`https:`/`//` URLs, while enforcing the `2 MiB` (`PLUGIN_MAX_SURFACE_HTML_BYTES`) byte ceiling across the assembled output before sanitization.
- **Debounced Cross-Platform `fs.watch` Hot-Reload**:
  - Hub watches `pluginsDir`, discovered plugin directories, and surface HTML + referenced local CSS/JS asset directories (debounced ~300ms, synchronously closed in `dispose()` for Windows `EBUSY` safety).
  - Pure UI/asset file edits (`ui/index.html`, `./styles.css`, `./app.js`) broadcast `plugins_updated` (`action: "updated"`) over `/ws/ui` WITHOUT resetting `approvedPermissionsHash`, so open `PluginCanvasHost` iframes hot-reload seamlessly in `<500ms`.
  - Edits to `nous-plugin.json` or added/removed plugin directories trigger `reload({ broadcast: true })` (automatically downgrading to `pending_approval` if and only if `permissionsHash` changed).
- **Secret & SSRF Hardening**:
  - `http_json` enforces `permissions.httpDomains`, Hub `networkBoundary` + DNS SSRF checks, and sensitive token-file denylists.
  - `command` and `collector` enforce `permissions.execCommands` and `permissions.execNodes` (`shell: false`, bounded stdout, timeout).
  - All persisted snapshots and errors pass through `redactSecrets`.

## Frontend Extension Slots
- `workstreams.tab`: Custom canvas views alongside the native Workstreams board (`#/workstreams/canvas/:pluginId/:surfaceId`), supporting `allowSetAsSlotDefault`.
- `workstream.subtab`: Enabled plugin surfaces rendered as native sub-tabs inside each Workstream workspace, passing `workstreamId` into `window.nous.getContext()` with compact sub-tab chrome.
- `sidebar.nav`: Dedicated compact sidebar navigation section showing surface icon/title + `summaryBadges` count pills (or pending approval badge for `pending_approval`), routing to `#/plugins/:pluginId/:surfaceId`.
- `home.widget`: Collapsible widget cards rendered inside the Needs You / Inbox home view.
- `inspector.pane`: Tabs rendered inside the RightInspector panel, receiving the active `workstreamId` in `window.nous.getContext()`.

## Hub MCP Tools (`toolGroup: "plugins"`)
- `nous_plugin_list` (`[L0]`): List discovered plugins with status (`enabled` / `pending_approval` / `disabled` / `invalid`), surfaces, dataSources, `summaryBadges`, and `pluginsDir`.
- `nous_plugin_validate` (`[L0]`): Validate `{ pluginDir?, pluginId? }` under `pluginsDir` without mutating Hub state; returns `{ ok, valid, pluginId, permissionsHash, permissions, surfaces, dataSources, error? }`.
- `nous_plugin_test_source` (`[L1]`): Execute `{ pluginId, sourceId, scopeKey? }` once respecting owner approval, permission allowlists, and secret redaction; returns `{ ok, status, durationMs, summary, payload, error }`.
- `nous_plugin_reload` (`[L1]`): Rescan `pluginsDir` and broadcast `plugins_updated` over `/ws/ui`.

## CLI Commands (Always Pass `--json` for Agents)

```bash
# Discover & inspect plugins (status, approval state, surfaces, summaryBadges)
nous plugins list --json

# Offline validate a local plugin directory (manifest + relative paths + symlink checks)
nous plugins validate /path/to/my-plugin --json

# Rescan Hub pluginsDir and broadcast plugins_updated over /ws/ui
nous plugins reload --json

# Approve a plugin's permissions hash (optionally enabling it immediately)
nous plugins approve <pluginId> [--enable|--no-enable] [--hash <sha256>] --json

# Enable or disable an approved plugin
nous plugins enable <pluginId> --json
nous plugins disable <pluginId> --json

# Test-run a data source and inspect its redacted payload & duration
nous plugins test-source <pluginId> <sourceId> [--scope-key <key>] --json

# Read an SWR-cached snapshot (pass --refresh to bypass stale cache)
nous plugins snapshot <pluginId> <sourceId> [--refresh] [--scope-key <key>] --json

# Invoke a declared plugin action (L1 direct execution; L2 returns 202 pending_approval until approved)
nous plugins run-action <pluginId> <actionId> [--arg key=val]... [--args-json '<json>'] [--approval-id <approvalId>] --json
```

## REST API Reference
- `GET /api/v1/plugins` — List discovered plugins with status, approval state, surfaces, config, and summary badges.
- `POST /api/v1/plugins/reload` — Rescan `pluginsDir` and broadcast `plugins_updated` (admin).
- `POST /api/v1/plugins/:id/approve` — Approve current `permissionsHash` and optionally enable (admin).
- `PATCH /api/v1/plugins/:id/state` — Toggle `enabled`, update non-secret `config`, or set `slotDefaults`.
- `GET /api/v1/plugins/:id/sources/:sourceId[?refresh=1&scopeKey=...]` — SWR snapshot read with single-flight background refresh and graceful `staleReason: "node_offline"` degradation.
- `POST /api/v1/plugins/:id/sources/:sourceId/test` — Test-run data source (requires approval or admin control-plane auth).
- `POST /api/v1/plugins/:id/actions/:actionId` — Invoke a declared plugin action (`{ args?, approvalId? }`): `L1` executes immediately (HTTP 200); `L2` without an approved matching `approvalId` returns HTTP 202 `pending_approval` with `approvalId` & `confirmPrompt` (approve via Needs You or `POST /api/v1/approvals/:approvalId/resolve`, then re-invoke single-use; replaying returns HTTP 409 `PLUGIN_APPROVAL_ALREADY_USED`).
- `GET /api/v1/plugins/:id/surfaces/:surfaceId/bundle` — Fetch assembled & sanitized surface HTML bundle (local relative CSS/JS assets inlined under the `2 MiB` ceiling; `<meta http-equiv="content-security-policy">` and `<base>` stripped).
- `GET|PUT|DELETE /api/v1/plugins/:id/kv/:key` — Plugin-private SQLite key-value store.
