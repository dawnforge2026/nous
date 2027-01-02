import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { HubServer } from "./hub-server.js";
import {
  assemblePluginSurfaceHtml,
  PLUGIN_MAX_SURFACE_HTML_BYTES,
  validatePluginDirectory,
} from "./services/plugin-service.js";

const hubs: HubServer[] = [];
const tempDirs: string[] = [];
const openSockets: WebSocket[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writePluginFiles(
  pluginsRoot: string,
  pluginId: string,
  manifest: Record<string, unknown>,
  files: Record<string, string>,
): string {
  const dir = join(pluginsRoot, pluginId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "nous-plugin.json"), JSON.stringify(manifest, null, 2), "utf-8");
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, ...relPath.split("/"));
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf-8");
  }
  return dir;
}

async function createTestHub(
  pluginsDir: string,
  opts?: {
    fetchImpl?: typeof fetch;
    credentials?: Record<string, string>;
    enablePluginWatcher?: boolean;
    pluginWatcherDebounceMs?: number;
  },
): Promise<HubServer> {
  const hub = new HubServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: ":memory:",
    pluginsDir,
    networkBoundary: "lan",
    pluginSchedulerTickMs: 0,
    pluginEnableWatcher: opts?.enablePluginWatcher ?? false,
    pluginWatcherDebounceMs: opts?.pluginWatcherDebounceMs ?? 60,
    pluginFetch: opts?.fetchImpl,
    pluginDnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    pluginCredentials: opts?.credentials,
    anomalyScanIntervalMs: 0,
    artifactPruneIntervalMs: 0,
    browserLeaseSweepIntervalMs: 0,
    dbMaintenanceIntervalMs: 0,
  });
  hubs.push(hub);
  await hub.start();
  return hub;
}

afterEach(async () => {
  while (openSockets.length > 0) {
    try {
      openSockets.pop()!.terminate();
    } catch {
      // ignore
    }
  }
  while (hubs.length > 0) {
    await hubs.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Plugin System Wave 3: L1/L2 Actions & Approval Governance", () => {
  it("enforces enabled+approved gate, executes L1 collector/http actions with secret redaction, and blocks unauthorized domains/commands", async () => {
    const pluginsDir = makeTempDir("nous-plugins-w3-l1-");
    const secretVal = ["sk", "ant", "fixture", "plugin", "action", "99999999"].join("-");

    writePluginFiles(
      pluginsDir,
      "ops-actions",
      {
        schemaVersion: 1,
        id: "ops-actions",
        name: "Ops Actions",
        version: "1.0.0",
        surfaces: [{ id: "main", title: "Ops", slot: "home.widget", entry: "ui/index.html" }],
        dataSources: [],
        actions: [
          {
            id: "ping-collector",
            label: "Ping Collector",
            level: "L1",
            kind: "collector",
            runtime: "node",
            script: "scripts/ping.mjs",
            args: ["{{envName}}"],
          },
          {
            id: "http-notify",
            label: "HTTP Notify",
            level: "L1",
            kind: "http_json",
            url: "https://api.example.com/v1/notify?env={{envName}}",
            method: "POST",
            body: '{"env":"{{envName}}"}',
            auth: { type: "bearer_env", envKey: "OPS_ACTION_TOKEN" },
          },
          {
            id: "blocked-domain",
            label: "Blocked Domain",
            level: "L1",
            kind: "http_json",
            url: "https://evil.unlisted.test/steal",
            method: "GET",
          },
          {
            id: "blocked-cmd",
            label: "Blocked Cmd",
            level: "L1",
            kind: "command",
            command: "rm",
            args: ["-rf", "/"],
          },
        ],
        permissions: {
          hostActions: ["plugin.invoke"],
          execNodes: [],
          execCommands: ["node"],
          httpDomains: ["api.example.com"],
          externalLinkDomains: [],
        },
      },
      {
        "ui/index.html": "<div>Ops</div>",
        "scripts/ping.mjs": `
const envName = process.argv[2] || "default";
const envArgs = JSON.parse(process.env.NOUS_PLUGIN_ACTION_ARGS_JSON || "{}");
console.log(JSON.stringify({
  ok: true,
  envName,
  actionId: process.env.NOUS_PLUGIN_ACTION_ID,
  argsFromEnv: envArgs,
  leakedHubToken: process.env.NOUS_API_TOKEN || null,
  rawSecretEcho: ${JSON.stringify(secretVal)}
}));
`,
      },
    );

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization;
      return new Response(
        JSON.stringify({
          url,
          body: init?.body ?? null,
          echoAuth: authHeader ?? null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const hub = await createTestHub(pluginsDir, {
      fetchImpl: mockFetch,
      credentials: { OPS_ACTION_TOKEN: secretVal },
    });
    const headers = {
      Authorization: `Bearer ${hub.apiToken}`,
      "Content-Type": "application/json",
    };

    // Unapproved plugin -> 403
    const unapprovedRes = await fetch(
      `${hub.baseUrl}/api/v1/plugins/ops-actions/actions/ping-collector`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect(unapprovedRes.status).toBe(403);

    // Approved but disabled -> 403
    await fetch(`${hub.baseUrl}/api/v1/plugins/ops-actions/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enable: false }),
    });
    const disabledRes = await fetch(
      `${hub.baseUrl}/api/v1/plugins/ops-actions/actions/ping-collector`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect(disabledRes.status).toBe(403);

    // Enable plugin
    await fetch(`${hub.baseUrl}/api/v1/plugins/ops-actions/state`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ enabled: true }),
    });

    // L1 collector executes directly with args interpolation, strips Hub secrets, and redacts secrets
    const l1ColRes = await fetch(
      `${hub.baseUrl}/api/v1/plugins/ops-actions/actions/ping-collector`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ args: { envName: "staging" } }),
      },
    );
    expect(l1ColRes.status).toBe(200);
    const l1ColBody = (await l1ColRes.json()) as {
      ok: boolean;
      status: string;
      actionId: string;
      level: string;
      durationMs: number;
      payload: Record<string, unknown>;
    };
    expect(l1ColBody.ok).toBe(true);
    expect(l1ColBody.status).toBe("ok");
    expect(l1ColBody.actionId).toBe("ping-collector");
    expect(l1ColBody.level).toBe("L1");
    expect(l1ColBody.durationMs).toBeGreaterThanOrEqual(0);
    expect(l1ColBody.payload.envName).toBe("staging");
    expect(l1ColBody.payload.actionId).toBe("ping-collector");
    expect(l1ColBody.payload.leakedHubToken).toBeNull();
    expect(JSON.stringify(l1ColBody.payload)).not.toContain(secretVal);

    // L1 http_json executes with Bearer auth and redacts literal secret from payload
    const l1HttpRes = await fetch(
      `${hub.baseUrl}/api/v1/plugins/ops-actions/actions/http-notify`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ args: { envName: "canary" } }),
      },
    );
    expect(l1HttpRes.status).toBe(200);
    const l1HttpBody = (await l1HttpRes.json()) as {
      ok: boolean;
      payload: { url: string; body: string; echoAuth: string };
    };
    expect(l1HttpBody.ok).toBe(true);
    expect(l1HttpBody.payload.url).toBe("https://api.example.com/v1/notify?env=canary");
    expect(l1HttpBody.payload.body).toBe('{"env":"canary"}');
    expect(l1HttpBody.payload.echoAuth).not.toContain(secretVal);

    // Unlisted HTTP domain -> 403
    const blockedDomainRes = await fetch(
      `${hub.baseUrl}/api/v1/plugins/ops-actions/actions/blocked-domain`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect(blockedDomainRes.status).toBe(403);

    // Unlisted command -> 403
    const blockedCmdRes = await fetch(
      `${hub.baseUrl}/api/v1/plugins/ops-actions/actions/blocked-cmd`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect(blockedCmdRes.status).toBe(403);

    // Unknown action -> 404
    const missingActionRes = await fetch(
      `${hub.baseUrl}/api/v1/plugins/ops-actions/actions/does-not-exist`,
      { method: "POST", headers, body: JSON.stringify({}) },
    );
    expect(missingActionRes.status).toBe(404);
  });

  it("gates L2 actions behind single-use owner approval in Needs You, blocks tampering & replay, and honors rejection", async () => {
    const pluginsDir = makeTempDir("nous-plugins-w3-l2-");
    const markerFile = join(pluginsDir, "l2-side-effect.txt");

    writePluginFiles(
      pluginsDir,
      "release-bot",
      {
        schemaVersion: 1,
        id: "release-bot",
        name: "Release Bot",
        version: "1.0.0",
        surfaces: [{ id: "main", title: "Release", slot: "home.widget", entry: "ui/index.html" }],
        dataSources: [],
        actions: [
          {
            id: "deploy-release",
            label: "Deploy Release",
            level: "L2",
            confirmPrompt: "Deploy release artifact to target environment?",
            kind: "collector",
            runtime: "node",
            script: "scripts/deploy.mjs",
            args: ["{{env}}"],
          },
        ],
        permissions: {
          hostActions: ["plugin.invoke"],
          execNodes: [],
          execCommands: ["node"],
          httpDomains: [],
          externalLinkDomains: [],
        },
      },
      {
        "ui/index.html": "<div>Release</div>",
        "scripts/deploy.mjs": `
import { appendFileSync } from "node:fs";
const env = process.argv[2] || "none";
appendFileSync(${JSON.stringify(markerFile)}, env + "\\n", "utf-8");
console.log(JSON.stringify({ deployed: true, env }));
`,
      },
    );

    const hub = await createTestHub(pluginsDir);
    const headers = {
      Authorization: `Bearer ${hub.apiToken}`,
      "Content-Type": "application/json",
    };

    await fetch(`${hub.baseUrl}/api/v1/plugins/release-bot/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enable: true }),
    });

    // 1. Invoking L2 action without approvalId -> 202 pending_approval, side-effect NOT executed
    const pendingRes = await fetch(
      `${hub.baseUrl}/api/v1/plugins/release-bot/actions/deploy-release`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ args: { env: "prod" } }),
      },
    );
    expect(pendingRes.status).toBe(202);
    const pendingBody = (await pendingRes.json()) as {
      ok: boolean;
      status: string;
      approvalId: string;
      confirmPrompt: string;
      level: string;
    };
    expect(pendingBody.ok).toBe(false);
    expect(pendingBody.status).toBe("pending_approval");
    expect(pendingBody.level).toBe("L2");
    expect(pendingBody.approvalId).toMatch(/^plg_appr_/);
    expect(pendingBody.confirmPrompt).toContain("Deploy release artifact");
    expect(existsSync(markerFile)).toBe(false);

    // 2. Approval shows up in /api/v1/inbox and /api/v1/approvals as Hard L2 (denyAllowSession: true)
    const inboxRes = await fetch(`${hub.baseUrl}/api/v1/inbox`, { headers });
    const inboxJson = (await inboxRes.json()) as {
      pendingApprovals: Array<{
        approvalId: string;
        toolName: string;
        summary: string;
        commandPreview?: string;
        denyAllowSession?: boolean;
        source?: string;
      }>;
    };
    const foundInInbox = inboxJson.pendingApprovals.find(
      (a) => a.approvalId === pendingBody.approvalId,
    );
    expect(foundInInbox).toBeTruthy();
    expect(foundInInbox?.toolName).toBe("plugin:release-bot/deploy-release");
    expect(foundInInbox?.denyAllowSession).toBe(true);
    expect(foundInInbox?.source).toBe("plugin");
    expect(foundInInbox?.commandPreview).toContain("scripts/deploy.mjs prod");

    // 3. Re-invoking with pending approvalId still returns 202 and does NOT execute
    const stillPendingRes = await fetch(
      `${hub.baseUrl}/api/v1/plugins/release-bot/actions/deploy-release`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ args: { env: "prod" }, approvalId: pendingBody.approvalId }),
      },
    );
    expect(stillPendingRes.status).toBe(202);
    expect(existsSync(markerFile)).toBe(false);

    // 4. Owner approves via standard /api/v1/approvals/:approvalId/resolve
    const resolveRes = await fetch(
      `${hub.baseUrl}/api/v1/approvals/${encodeURIComponent(pendingBody.approvalId)}/resolve`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ decision: "allow_once", resolvedBy: "owner-test" }),
      },
    );
    expect(resolveRes.status).toBe(200);

    // 5. Tampering with args using the approved approvalId -> 403 PLUGIN_APPROVAL_MISMATCH
    const tamperedRes = await fetch(
      `${hub.baseUrl}/api/v1/plugins/release-bot/actions/deploy-release`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ args: { env: "evil-prod" }, approvalId: pendingBody.approvalId }),
      },
    );
    expect(tamperedRes.status).toBe(403);
    expect(existsSync(markerFile)).toBe(false);

    // 6. Executing with matching args + approved approvalId -> 200 & executes ONCE
    const execRes = await fetch(
      `${hub.baseUrl}/api/v1/plugins/release-bot/actions/deploy-release`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ args: { env: "prod" }, approvalId: pendingBody.approvalId }),
      },
    );
    expect(execRes.status).toBe(200);
    const execBody = (await execRes.json()) as {
      ok: boolean;
      status: string;
      level: string;
      payload: { deployed: boolean; env: string };
      approvalId: string;
    };
    expect(execBody.ok).toBe(true);
    expect(execBody.status).toBe("ok");
    expect(execBody.level).toBe("L2");
    expect(execBody.approvalId).toBe(pendingBody.approvalId);
    expect(execBody.payload).toEqual({ deployed: true, env: "prod" });
    expect(existsSync(markerFile)).toBe(true);

    // 7. Replaying the SAME approvalId -> 409 PLUGIN_APPROVAL_ALREADY_USED
    const replayRes = await fetch(
      `${hub.baseUrl}/api/v1/plugins/release-bot/actions/deploy-release`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ args: { env: "prod" }, approvalId: pendingBody.approvalId }),
      },
    );
    expect(replayRes.status).toBe(409);
    const replayJson = (await replayRes.json()) as { error: string };
    expect(replayJson.error).toBe("PLUGIN_APPROVAL_ALREADY_USED");

    // 8. Rejecting an L2 approval blocks execution with 403 PLUGIN_APPROVAL_REJECTED
    const pending2Res = await fetch(
      `${hub.baseUrl}/api/v1/plugins/release-bot/actions/deploy-release`,
      { method: "POST", headers, body: JSON.stringify({ args: { env: "qa" } }) },
    );
    const pending2Body = (await pending2Res.json()) as { approvalId: string };
    await fetch(
      `${hub.baseUrl}/api/v1/approvals/${encodeURIComponent(pending2Body.approvalId)}/resolve`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ decision: "reject", resolvedBy: "owner-test" }),
      },
    );
    const rejectedExecRes = await fetch(
      `${hub.baseUrl}/api/v1/plugins/release-bot/actions/deploy-release`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ args: { env: "qa" }, approvalId: pending2Body.approvalId }),
      },
    );
    expect(rejectedExecRes.status).toBe(403);
    const rejectedJson = (await rejectedExecRes.json()) as { error: string };
    expect(rejectedJson.error).toBe("PLUGIN_APPROVAL_REJECTED");
  });
});

describe("Plugin System Wave 3: Multi-File Local Asset Inline Assembler & fs.watch", () => {
  it("inlines relative local CSS/JS assets, escapes </script>, preserves inline scripts, and strips hostile CSP/base", async () => {
    const pluginsDir = makeTempDir("nous-plugins-w3-assets-");
    writePluginFiles(
      pluginsDir,
      "multi-file-ui",
      {
        schemaVersion: 1,
        id: "multi-file-ui",
        name: "Multi File UI",
        version: "1.0.0",
        surfaces: [{ id: "board", title: "Board", slot: "workstreams.tab", entry: "ui/index.html" }],
        dataSources: [],
        permissions: {},
      },
      {
        "ui/index.html": `<!doctype html>
<html>
  <head>
    <meta http-equiv="Content-Security-Policy" content="default-src *">
    <base href="https://evil.test/">
    <link rel="stylesheet" href="./styles.css">
  </head>
  <body>
    <div id="root">Multi File</div>
    <script>const literal = '<script src="https://ignored-inside-inline.test/a.js"></scr' + 'ipt>';</script>
    <script src="./assets/app.js"></script>
  </body>
</html>`,
        "ui/styles.css": `.card { color: var(--text-primary); } /* </style> test */`,
        "ui/assets/app.js": `const tag = "</script><script>alert(1)</script>"; window.__ready = tag;`,
      },
    );

    const hub = await createTestHub(pluginsDir);
    const headers = { Authorization: `Bearer ${hub.apiToken}` };
    const bundleRes = await fetch(
      `${hub.baseUrl}/api/v1/plugins/multi-file-ui/surfaces/board/bundle`,
      { headers },
    );
    expect(bundleRes.status).toBe(200);
    const bundle = (await bundleRes.json()) as { html: string; sha256: string };

    expect(bundle.html).toContain('<style data-plugin-asset="ui/styles.css">');
    expect(bundle.html).toContain(".card { color: var(--text-primary); }");
    expect(bundle.html).toContain("<\\/style>");
    expect(bundle.html).toContain('<script data-plugin-asset="ui/assets/app.js">');
    expect(bundle.html).toContain('<\\/script><script>alert(1)<\\/script>');
    expect(bundle.html).not.toContain('<link rel="stylesheet"');
    expect(bundle.html).not.toContain('<script src="./assets/app.js">');
    expect(bundle.html).not.toMatch(/content-security-policy/i);
    expect(bundle.html).not.toMatch(/<base\b/i);
    // Inline script string literal preserved untouched
    expect(bundle.html).toContain("ignored-inside-inline.test");
  });

  it("rejects path traversal, absolute paths, external URLs, symlinks escaping plugin root, and oversized assembled output", () => {
    const rootDir = makeTempDir("nous-plugins-w3-bad-assets-");
    const outsideFile = join(rootDir, "outside.css");
    writeFileSync(outsideFile, "body { color: red; }", "utf-8");

    const baseManifest = (id: string) => ({
      schemaVersion: 1,
      id,
      name: id,
      version: "1.0.0",
      surfaces: [{ id: "main", title: "Main", slot: "home.widget", entry: "ui/index.html" }],
      dataSources: [],
      permissions: {},
    });

    // 1. Path traversal `..`
    const travDir = writePluginFiles(rootDir, "bad-trav", baseManifest("bad-trav"), {
      "ui/index.html": `<link rel="stylesheet" href="../outside.css">`,
    });
    const travRes = validatePluginDirectory(travDir, { expectedId: "bad-trav" });
    expect(travRes.valid).toBe(false);
    if (!travRes.valid) expect(travRes.error).toContain("..");

    // 2. Absolute path
    const absDir = writePluginFiles(rootDir, "bad-abs", baseManifest("bad-abs"), {
      "ui/index.html": `<script src="/etc/passwd"></script>`,
    });
    const absRes = validatePluginDirectory(absDir, { expectedId: "bad-abs" });
    expect(absRes.valid).toBe(false);
    if (!absRes.valid) expect(absRes.error).toContain("absolute");

    // 3. External https: and protocol-relative // URLs
    const extDir = writePluginFiles(rootDir, "bad-ext", baseManifest("bad-ext"), {
      "ui/index.html": `<script src="https://cdn.example.com/lib.js"></script>`,
    });
    const extRes = validatePluginDirectory(extDir, { expectedId: "bad-ext" });
    expect(extRes.valid).toBe(false);
    if (!extRes.valid) expect(extRes.error).toContain("zero-network");

    const protoRelDir = writePluginFiles(rootDir, "bad-protorel", baseManifest("bad-protorel"), {
      "ui/index.html": `<link rel="stylesheet" href="//cdn.example.com/app.css">`,
    });
    const protoRelRes = validatePluginDirectory(protoRelDir, { expectedId: "bad-protorel" });
    expect(protoRelRes.valid).toBe(false);
    if (!protoRelRes.valid) expect(protoRelRes.error).toContain("zero-network");

    // 4. Symlink escaping plugin root
    const symDir = writePluginFiles(rootDir, "bad-sym", baseManifest("bad-sym"), {
      "ui/index.html": `<link rel="stylesheet" href="./escape.css">`,
    });
    symlinkSync(outsideFile, join(symDir, "ui", "escape.css"));
    const symRes = validatePluginDirectory(symDir, { expectedId: "bad-sym" });
    expect(symRes.valid).toBe(false);
    if (!symRes.valid) expect(symRes.error).toContain("escapes plugin root");

    // 5. Total assembled byte ceiling exceeded across HTML + CSS + JS
    const bigDir = writePluginFiles(rootDir, "bad-size", baseManifest("bad-size"), {
      "ui/index.html": `<link rel="stylesheet" href="./a.css"><script src="./b.js"></script>`,
      "ui/a.css": "a".repeat(2048),
      "ui/b.js": "b".repeat(2048),
    });
    const capped = assemblePluginSurfaceHtml(bigDir, "ui/index.html", "test surface", 3000);
    expect(capped.ok).toBe(false);
    if (!capped.ok) {
      expect(capped.code).toBe("PLUGIN_SURFACE_TOO_LARGE");
    }
    expect(PLUGIN_MAX_SURFACE_HTML_BYTES).toBe(2 * 1024 * 1024);
  });

  it("hot-reloads referenced local CSS/JS asset edits via fs.watch without revoking approvedPermissionsHash", async () => {
    const pluginsDir = makeTempDir("nous-plugins-w3-watch-");
    const pluginDir = writePluginFiles(
      pluginsDir,
      "watch-assets",
      {
        schemaVersion: 1,
        id: "watch-assets",
        name: "Watch Assets",
        version: "1.0.0",
        surfaces: [{ id: "main", title: "Main", slot: "home.widget", entry: "ui/index.html" }],
        dataSources: [],
        permissions: {},
      },
      {
        "ui/index.html": `<link rel="stylesheet" href="./styles/theme.css"><script src="./scripts/app.js"></script>`,
        "ui/styles/theme.css": `.badge { color: blue; }`,
        "ui/scripts/app.js": `console.log("v1");`,
      },
    );

    const hub = await createTestHub(pluginsDir, {
      enablePluginWatcher: true,
      pluginWatcherDebounceMs: 60,
    });
    const headers = {
      Authorization: `Bearer ${hub.apiToken}`,
      "Content-Type": "application/json",
    };

    const approveRes = await fetch(`${hub.baseUrl}/api/v1/plugins/watch-assets/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enable: true }),
    });
    expect(approveRes.status).toBe(200);
    const approvedPlugin = ((await approveRes.json()) as {
      plugin: { permissionsHash: string };
    }).plugin;

    const beforeBundle = (await (
      await fetch(`${hub.baseUrl}/api/v1/plugins/watch-assets/surfaces/main/bundle`, { headers })
    ).json()) as { html: string; sha256: string };
    expect(beforeBundle.html).toContain("color: blue");

    const uiEvents: Array<Record<string, unknown>> = [];
    const wsUrl = `${hub.baseUrl.replace(/^http/, "ws")}/ws/ui?token=${encodeURIComponent(hub.apiToken)}`;
    const ws = new WebSocket(wsUrl);
    openSockets.push(ws);
    // Attach message handler BEFORE awaiting open (avoid Node ws immediate-frame race)
    ws.on("message", (raw) => {
      try {
        const frame = JSON.parse(raw.toString("utf-8")) as {
          event?: { kind?: string; payload?: Record<string, unknown> };
        };
        if (frame.event?.kind === "plugins_updated" && frame.event.payload) {
          uiEvents.push(frame.event.payload);
        }
      } catch {
        // ignore
      }
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("UI WS open timeout")), 5_000);
      ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    // Edit nested local CSS file
    writeFileSync(
      join(pluginDir, "ui", "styles", "theme.css"),
      `.badge { color: green; }`,
      "utf-8",
    );

    // Wait up to 3s for debounced fs.watch broadcast
    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline &&
      !uiEvents.some((e) => e.action === "updated" && e.pluginId === "watch-assets")
    ) {
      await new Promise((r) => setTimeout(r, 40));
    }

    expect(
      uiEvents.some((e) => e.action === "updated" && e.pluginId === "watch-assets"),
    ).toBe(true);

    // Plugin MUST remain enabled & approved with identical permissionsHash
    const listAfter = (await (
      await fetch(`${hub.baseUrl}/api/v1/plugins`, { headers })
    ).json()) as {
      plugins: Array<{
        id: string;
        status: string;
        approved: boolean;
        approvedPermissionsHash: string | null;
      }>;
    };
    const pluginAfter = listAfter.plugins.find((p) => p.id === "watch-assets");
    expect(pluginAfter?.status).toBe("enabled");
    expect(pluginAfter?.approved).toBe(true);
    expect(pluginAfter?.approvedPermissionsHash).toBe(approvedPlugin.permissionsHash);

    // Bundle reflects updated inlined CSS and new sha256
    const afterBundle = (await (
      await fetch(`${hub.baseUrl}/api/v1/plugins/watch-assets/surfaces/main/bundle`, { headers })
    ).json()) as { html: string; sha256: string };
    expect(afterBundle.html).toContain("color: green");
    expect(afterBundle.sha256).not.toBe(beforeBundle.sha256);
  });
});
