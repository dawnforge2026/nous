# Nous Plugin System (`nous plugins`)

Nous supports isolated, manifest-driven local plugins stored under each profile's `plugins/` directory (`~/.nous-profiles/<profile>/plugins/<id>/nous-plugin.json`).

## Security & Approval Model
- **Physical Isolation**: Each profile has its own `paths.pluginsDir` (`<rootDir>/plugins`), enforced by `assertProfilesPhysicallyIsolated`.
- **Permissions Fingerprint Gate (Anti-TOCTOU)**: Hub computes a deterministic SHA-256 `permissionsHash` over `permissions` + executable `dataSources`/`actions`.
  - Newly discovered plugins start in `pending_approval` and cannot execute data sources until approved by an owner/admin.
  - Expanding `permissions` or changing executable commands/scripts/domains changes `permissionsHash` and automatically downgrades the plugin back to `pending_approval`.
  - Editing pure UI HTML/CSS files under the plugin directory does **not** change `permissionsHash` and hot-reloads with zero re-approval.
- **Secret & SSRF Hardening**:
  - `http_json` enforces `permissions.httpDomains`, Hub `networkBoundary` + DNS SSRF checks, and sensitive token-file denylists.
  - `command` and `collector` enforce `permissions.execCommands` and `permissions.execNodes` (`shell: false`, bounded stdout, timeout).
  - All persisted snapshots and errors pass through `redactSecrets`.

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
```

## REST API Reference
- `GET /api/v1/plugins` — List discovered plugins with status, approval state, surfaces, config, and summary badges.
- `POST /api/v1/plugins/reload` — Rescan `pluginsDir` and broadcast `plugins_updated` (admin).
- `POST /api/v1/plugins/:id/approve` — Approve current `permissionsHash` and optionally enable (admin).
- `PATCH /api/v1/plugins/:id/state` — Toggle `enabled`, update non-secret `config`, or set `slotDefaults`.
- `GET /api/v1/plugins/:id/sources/:sourceId[?refresh=1&scopeKey=...]` — SWR snapshot read with single-flight background refresh and graceful `staleReason: "node_offline"` degradation.
- `POST /api/v1/plugins/:id/sources/:sourceId/test` — Test-run data source (requires approval or admin control-plane auth).
- `GET /api/v1/plugins/:id/surfaces/:surfaceId/bundle` — Fetch sanitized surface HTML bundle (`<meta http-equiv="content-security-policy">` and `<base>` stripped).
- `GET|PUT|DELETE /api/v1/plugins/:id/kv/:key` — Plugin-private SQLite key-value store.
