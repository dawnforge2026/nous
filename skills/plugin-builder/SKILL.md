---
name: plugin-builder
description: Author, validate, test, and live hot-reload zero-network local Nous plugins (nous-plugin.json v1, Craft 3.0 single-HTML surfaces, window.nous SDK, and MCP authoring tools).
---

# Nous Plugin Builder

Use this skill when building or iterating on a local Nous plugin inside a user's isolated profile (`~/.nous-profiles/<profile>/plugins/<plugin-id>/`).

## 1. Directory Layout

Every plugin lives in its own slug directory under the active Hub's `pluginsDir` (discover the exact path via `nous_plugin_list`):

```text
<pluginsDir>/<plugin-id>/
  nous-plugin.json      # Required manifest (schemaVersion: 1; id MUST match directory name)
  ui/
    index.html          # Zero-network HTML surface (inline or referencing local relative CSS/JS)
    styles.css          # Optional local relative stylesheet inlined automatically by Hub
    app.js              # Optional local relative script inlined automatically by Hub
    detail.html         # Optional additional surface (e.g. workstream.subtab, home.widget, inspector.pane)
  collectors/           # Optional local/remote collector/action scripts (node or python3)
    fetch.mjs
    deploy.mjs
```

Rules:
- `<plugin-id>` must match `^[a-z0-9][a-z0-9_-]{0,63}$` and equal `manifest.id`.
- All `entry` and `script` paths must be POSIX relative paths (`ui/index.html`, no `..`, no backslashes, no symlinks escaping `<plugin-id>`).
- Never store API keys, cookies, or secrets inside `nous-plugin.json`, HTML files, or plugin KV storage.

## 2. Manifest Contract (`nous-plugin.json` v1)

```json
{
  "schemaVersion": 1,
  "id": "my-dashboard",
  "name": "My Dashboard",
  "version": "1.0.0",
  "description": "Custom local dashboard surface",
  "icon": "puzzle",
  "surfaces": [
    {
      "id": "board",
      "title": "Custom Board",
      "slot": "workstreams.tab",
      "entry": "ui/index.html",
      "defaultOrder": 10,
      "allowSetAsSlotDefault": true,
      "mobileMode": "webview"
    },
    {
      "id": "ws-panel",
      "title": "Metrics",
      "slot": "workstream.subtab",
      "entry": "ui/detail.html",
      "defaultOrder": 10
    },
    {
      "id": "nav-home",
      "title": "Radar",
      "slot": "sidebar.nav",
      "entry": "ui/index.html",
      "defaultOrder": 10
    }
  ],
  "dataSources": [
    {
      "id": "workstreams",
      "kind": "nous_query",
      "query": "workstreams.active_with_sessions",
      "refreshIntervalSec": 60,
      "staleTtlSec": 60
    },
    {
      "id": "remote_api",
      "kind": "http_json",
      "target": { "scope": "hub" },
      "url": "https://api.example.com/v1/items",
      "method": "GET",
      "auth": { "type": "bearer_env", "envKey": "MY_API_TOKEN" },
      "timeoutMs": 15000,
      "maxPayloadBytes": 2097152,
      "refreshIntervalSec": 120
    },
    {
      "id": "local_cmd",
      "kind": "command",
      "target": { "scope": "hub" },
      "command": "git",
      "args": ["status", "--short"],
      "timeoutMs": 10000
    },
    {
      "id": "custom_collector",
      "kind": "collector",
      "target": { "scope": "hub" },
      "runtime": "node",
      "script": "collectors/fetch.mjs",
      "args": []
    }
  ],
  "actions": [
    {
      "id": "sync-status",
      "label": "Sync Status",
      "level": "L1",
      "kind": "collector",
      "runtime": "node",
      "script": "collectors/fetch.mjs",
      "args": ["--env", "{{env}}"]
    },
    {
      "id": "deploy-release",
      "label": "Deploy Release",
      "level": "L2",
      "confirmPrompt": "Deploy release to target environment?",
      "kind": "collector",
      "runtime": "node",
      "script": "collectors/deploy.mjs",
      "args": ["{{env}}"]
    }
  ],
  "permissions": {
    "hostActions": [
      "nav.openWorkstream",
      "nav.openSession",
      "nav.openExternalUrl",
      "ui.toast",
      "ui.copyText",
      "data.refresh",
      "plugin.invoke",
      "workstream.create",
      "session.createAndSend",
      "stateBoard.upsert"
    ],
    "execNodes": [],
    "execCommands": ["git", "node"],
    "httpDomains": ["api.example.com"],
    "externalLinkDomains": ["github.com"]
  },
  "configSchema": {
    "type": "object",
    "properties": {
      "defaultFilter": { "type": "string", "default": "all" }
    }
  }
}
```

### Supported Extension Slots (`surfaces[].slot`)
- `workstreams.tab`: Appears in the Workstreams switcher bar and sidebar; supports `allowSetAsSlotDefault: true`.
- `workstream.subtab`: Appears as a native sub-tab inside each Workstream workspace; receives `workstreamId` automatically in `window.nous.getContext()`.
- `sidebar.nav`: Appears in a dedicated compact sidebar section with `summaryBadges` count pills (routes to `#/plugins/:pluginId/:surfaceId`).
- `home.widget`: Renders as collapsible widget cards inside the Needs You / Inbox home view.
- `inspector.pane`: Renders as tabs inside the RightInspector panel and receives the active `workstreamId` automatically in `window.nous.getContext()`.

### Declarative Actions (`actions[]`: L1 Direct vs L2 Owner Approval)
- Declare executable actions of kind `command`, `http_json`, or `collector` (`node` | `python3`) with optional `{{argName}}` template interpolation across arguments/URL/body (collectors also receive `NOUS_PLUGIN_ACTION_ID` and `NOUS_PLUGIN_ACTION_ARGS_JSON` in `env`).
- **`level: "L1"`**: Executes immediately once the plugin is approved and enabled (`POST /api/v1/plugins/:id/actions/:actionId` -> HTTP 200 `{ ok, status: "ok"|"error", pluginId, actionId, level: "L1", payload, durationMs, error? }`).
- **`level: "L2"`**: Protected by single-use Hard L2 Owner approval (never cached via `allow_session`):
  1. Invoking without an approved `approvalId` returns HTTP 202 `{ ok: false, status: "pending_approval", approvalId, confirmPrompt }` and creates a Needs You approval card (showing `confirmPrompt` and command/target preview).
  2. Once the owner approves (`allow_once`) in Needs You or via `POST /api/v1/approvals/:approvalId/resolve`, re-invoking with matching `args` and `{ approvalId }` executes once and returns HTTP 200.
  3. Replaying a consumed `approvalId` fails with HTTP 409 `PLUGIN_APPROVAL_ALREADY_USED`; modifying `args` after approval fails with HTTP 403 `PLUGIN_APPROVAL_MISMATCH`.
- Surface invocation via `window.nous.action("plugin.invoke", { actionId, args?, approvalId? })` requires `"plugin.invoke"` or `"plugin.action:<actionId>"` in `permissions.hostActions`. CLI invocation uses `nous plugins run-action <id> <actionId> [--arg k=v] [--args-json '<json>'] [--approval-id <id>] --json`.

### Built-in `nous_query` Kinds
- `workstreams.active_with_sessions`
- `workstreams.all`
- `sessions.active`
- `state_boards.active`
- `inbox.summary`
- `nodes.summary`
- `bots.summary`

### Security & Anti-TOCTOU Approval Gate
- Hub hashes `permissions`, `dataSources`, and `actions` into a deterministic SHA-256 `permissionsHash`.
- New plugins start in `pending_approval` and cannot execute data sources until approved by an owner.
- Expanding permissions or changing commands/URLs/scripts changes `permissionsHash` and automatically downgrades the plugin to `pending_approval`.
- Editing pure UI HTML, CSS, or JS asset files under the plugin directory NEVER changes `permissionsHash` and hot-reloads live with zero re-approval.
- `http_json` auth supports `none`, `bearer_env`, `header_env`, `bearer_file`, `header_file` (Hub-internal secret keys like `NOUS_API_TOKEN`, `FEISHU_*`, `TELEGRAM_*` are strictly blocked). All snapshot payloads and errors are secret-redacted.
- Returning `summaryBadges: [{ label, count?, tone?: "neutral"|"accent"|"ok"|"warn"|"danger" }]` inside any dataSource JSON payload automatically populates sidebar/tab count pills.

## 3. Zero-Network HTML & Multi-File Local Asset Assembly Rules

Plugin surfaces render inside an isolated iframe with:
- `sandbox="allow-scripts"` (NEVER `allow-same-origin`, `allow-popups`, or `allow-top-navigation`).
- Strict CSP: `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;`.
- Hub strips any `<meta http-equiv="content-security-policy">` or `<base>` tags.

Always follow these UI rules:
1. **Zero external network dependencies & optional local relative CSS/JS splitting**: Keep styles, scripts, and `<svg>` icons either inline in the entry HTML or split into local relative files referenced via `<link rel="stylesheet" href="./styles.css">` and `<script src="./app.js"></script>`. Hub's multi-file inline assembler automatically replaces local relative `<link>` / `<script src>` tags with `<style data-plugin-asset="...">` / `<script data-plugin-asset="...">` before sanitization:
   - Strictly rejects `..` path traversal, absolute paths, symlinks escaping the plugin root, and external `http:`/`https:`/`//` URLs.
   - Enforces the `2 MiB` (`PLUGIN_MAX_SURFACE_HTML_BYTES`) byte ceiling across the total assembled HTML + CSS + JS output BEFORE sanitization.
   - Debounced `fs.watch` watches referenced local CSS/JS asset files and hot-reloads mounted iframes live WITHOUT revoking `approvedPermissionsHash`.
   - Never reference CDNs, Google Fonts, external scripts, or `fetch()`/`XMLHttpRequest`/`WebSocket` inside the iframe. All data MUST come from `window.nous.getData(...)`.
2. **Craft 3.0 CSS variables & live theme/density sync**: Use host-injected CSS custom properties instead of hardcoded colors so Light/Dark and Comfortable/Compact modes match seamlessly:
   - Surfaces: `--bg-canvas`, `--bg-surface`, `--bg-elevated`, `--bg-subtle`, `--bg-hover`, `--bg-active`, `--bg-code`
   - Text: `--text-primary`, `--text-secondary`, `--text-muted`, `--text-faint`
   - Borders & radii: `--border-hairline`, `--border-strong`, `--radius-sm`, `--radius-md`, `--radius-lg`
   - Accents & status: `--accent-primary`, `--accent-primary-fg`, `--accent-soft`, `--status-ok`, `--status-ok-bg`, `--status-warn`, `--status-warn-bg`, `--status-danger`, `--status-danger-bg`
   - Typography & spacing: `--font-sans`, `--font-mono`, `--font-size-xs/sm/base/md/lg`, `--space-1`..`--space-6`, `--shadow-xs/sm/md`
   - The host sets `[data-theme="light"|"dark"]` and `[data-density="comfortable"|"compact"]` on `<html>` and updates CSS variables live when the user toggles theme/density.
3. **390px mobile responsiveness**: Use fluid CSS grids (`repeat(auto-fit, minmax(min(100%, 260px), 1fr))`), `min-width: 0`, `overflow-wrap: anywhere`, and `>= 36px` touch targets; avoid horizontal page overflow at `390px` viewport width.
4. **No `localStorage`/`document.cookie`**: Opaque sandbox origins cannot reliably access browser storage; persist UI preferences via `window.nous.storage.*`.

## 4. `window.nous` SDK Reference

`window.nous` is injected synchronously before your inline `<script>` executes.

```js
// 1. Read current host context
const ctx = window.nous.getContext();
// {
//   pluginId, surfaceId, slot,
//   theme: "light" | "dark",
//   density: "comfortable" | "compact",
//   isMobile: boolean,
//   workstreamId: string | null,   // populated in `workstream.subtab` and `inspector.pane`
//   config: Record<string, unknown>,
//   sources: Array<{ id: string, kind: string }>
// }

// 2. Read SWR-cached data source snapshot (pass scopeKey for per-workstream scoping)
const snap = await window.nous.getData("workstreams", {
  refresh: false,
  scopeKey: ctx.workstreamId || ""
});
// { status: "ok" | "error", payload, summary, error, stale, staleReason, refreshing, fetchedAt, expiresAt }

// 3. Force-refresh one or all data sources
await window.nous.refresh("workstreams", { scopeKey: ctx.workstreamId || "" });
await window.nous.refresh(); // refreshes all declared dataSources

// 4. Subscribe to live host push events
const unsubData = window.nous.subscribe("data", (evt) => {
  // evt: { pluginId, sourceId, scopeKey, status, fetchedAt, summary }
  reloadSource(evt.sourceId);
});
const unsubTheme = window.nous.subscribe("theme", ({ theme, density }) => {
  // CSS variables & html[data-theme]/[data-density] are already updated automatically
});
const unsubCtx = window.nous.subscribe("context", (nextCtx) => {
  // Updated workstreamId, config, or isMobile
});

// 5. Invoke allowlisted Host Actions (must be declared in permissions.hostActions)
// L0 read/navigation/UI actions:
await window.nous.action("nav.openWorkstream", { workstreamId: "ws_123" });
await window.nous.action("nav.openSession", { sessionId: "sess_123" });
await window.nous.action("nav.openExternalUrl", { url: "https://github.com/org/repo" }); // checked against externalLinkDomains
await window.nous.action("ui.toast", { message: "Copied", tone: "success" }); // info|success|warn|error
await window.nous.action("ui.copyText", { text: "value" });
await window.nous.action("data.refresh", { sourceId: "workstreams" });

// Declared Plugin Actions (requires "plugin.invoke" or "plugin.action:<actionId>" in permissions.hostActions):
const actRes = await window.nous.action("plugin.invoke", {
  actionId: "sync-status",
  args: { env: "staging" },
  // approvalId: "plg_appr_..." // required when re-invoking an approved L2 action
});
// Returns PluginActionInvokeResponse ({ ok, status: "ok"|"error"|"pending_approval", level, payload, approvalId?, confirmPrompt? })

// L1 write/orchestration actions:
await window.nous.action("workstream.create", {
  title: "New Initiative",
  brief: "## Goal\n...",
  phase: "planning",
  coordinatorBotId: "bot_1"
});
await window.nous.action("session.createAndSend", {
  botId: "bot_1",
  workstreamId: ctx.workstreamId || undefined,
  title: "Triage Item #42",
  prompt: "Analyze item #42 and propose next steps.",
  ephemeralContext: "Structured hidden context injected once into the initial turn",
  displayPreview: "Triage Item #42"
});
await window.nous.action("stateBoard.upsert", {
  scope: "global", // global | project | pack | bot
  key: "plugin-summary",
  summary: "Latest plugin digest",
  content: "Markdown details...",
  ttlDays: 7
});

// 6. Plugin-private SQLite KV storage (secret-redacted)
const rec = await window.nous.storage.get("filter"); // { found, value, updatedAt }
await window.nous.storage.set("filter", { status: "active" });
await window.nous.storage.delete("filter");
```

## 5. 1-Turn Vibe Coding Workflow (MCP Authoring Loop)

Use the built-in `plugins` MCP toolGroup to author and verify a plugin in one clean loop:

1. **Discover `pluginsDir`**: Call `nous_plugin_list` to read the active `pluginsDir` and check existing plugin IDs.
2. **Write plugin files**: Create `<pluginsDir>/<plugin-id>/nous-plugin.json` and `<pluginsDir>/<plugin-id>/ui/index.html` (plus any `collectors/*` scripts) following the zero-network and Craft 3.0 rules above.
3. **Validate before loading**: Call `nous_plugin_validate({ pluginId: "<plugin-id>" })` (or `{ pluginDir }`). Fix any schema, relative path, or missing-file issues until `valid: true`. This does not mutate Hub state.
4. **Reload into Hub**: Call `nous_plugin_reload({})` (or rely on Hub's debounced `fs.watch` watcher) to register the plugin and broadcast `plugins_updated` over `/ws/ui`.
5. **Approve & test data sources**:
   - Newly created plugins start in `pending_approval`. Ask the owner to approve and enable it (via the in-app Approval Card, Settings → Plugins, or `nous plugins approve <plugin-id> --enable --json`).
   - Once approved, run `nous_plugin_test_source({ pluginId, sourceId, scopeKey? })` to verify the live redacted JSON payload, `summaryBadges`, and latency.
6. **Live UI hot-reload**: Edit `ui/*.html` or any referenced local relative CSS/JS assets directly — Hub's debounced `fs.watch` (~300ms) detects pure UI/asset changes, broadcasts `plugins_updated` (`action: "updated"`) without resetting `approvedPermissionsHash`, and mounted `PluginCanvasHost` iframes reload automatically in `<500ms`.
