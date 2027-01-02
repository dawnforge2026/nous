import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { HubServer, sanitizePluginSurfaceHtml } from "./hub-server.js";

const hubs: HubServer[] = [];
const tempDirs: string[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  while (sockets.length > 0) {
    const ws = sockets.pop()!;
    try {
      ws.close();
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

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writePlugin(
  pluginsDir: string,
  id: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
): string {
  const dir = join(pluginsDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "nous-plugin.json"), JSON.stringify(manifest, null, 2), "utf-8");
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, ...relPath.split("/"));
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf-8");
  }
  return dir;
}

async function apiJson(
  hub: HubServer,
  path: string,
  init?: RequestInit & { token?: string },
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const token = init?.token ?? hub.apiToken;
  const res = await fetch(`${hub.baseUrl}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body, headers: res.headers };
}

async function connectUiWs(hub: HubServer): Promise<{
  ws: WebSocket;
  events: Array<{ kind: string; payload?: Record<string, unknown> }>;
}> {
  const wsUrl = hub.baseUrl.replace(/^http/, "ws") + `/ws/ui?token=${encodeURIComponent(hub.apiToken)}`;
  const ws = new WebSocket(wsUrl);
  sockets.push(ws);
  const events: Array<{ kind: string; payload?: Record<string, unknown> }> = [];
  // Attach message listener BEFORE awaiting open (WebSocket immediate-frame race guard)
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(String(raw)) as {
        scope?: string;
        event?: { kind: string; payload?: Record<string, unknown> };
      };
      if (msg.event?.kind) {
        events.push(msg.event);
      }
    } catch {
      // ignore
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (err) => reject(err));
  });
  return { ws, events };
}

describe("Hub Plugin System (Wave 0 Backend Engine)", () => {
  it("sanitizes attacker-controlled CSP meta tags and <base> tags from surface HTML", () => {
    const dirty = [
      "<!doctype html><html><head>",
      '<meta http-equiv="Content-Security-Policy" content="default-src *">',
      "<META HTTP-EQUIV='content-security-policy' content='script-src *'>",
      "<meta http-equiv=content-security-policy content=unsafe>",
      '<base href="https://evil.example.com/">',
      "<title>Safe</title></head><body><h1>Hello</h1></body></html>",
    ].join("\n");
    const clean = sanitizePluginSurfaceHtml(dirty);
    expect(clean.toLowerCase()).not.toContain("content-security-policy");
    expect(clean.toLowerCase()).not.toContain("<base");
    expect(clean).toContain("<h1>Hello</h1>");
  });

  it("discovers valid/invalid plugins, blocks symlink escapes, enforces anti-TOCTOU approval hash, and hot-reloads UI without revoking approval", async () => {
    const pluginsDir = createTempDir("nous-plugins-discovery-");
    const outsideDir = createTempDir("nous-plugins-outside-");
    writeFileSync(join(outsideDir, "secret.html"), "<h1>SECRET</h1>", "utf-8");

    // 1. Valid plugin
    const validDir = writePlugin(
      pluginsDir,
      "alpha-board",
      {
        schemaVersion: 1,
        id: "alpha-board",
        name: "Alpha Board",
        version: "1.0.0",
        surfaces: [
          {
            id: "main",
            title: "Main View",
            slot: "workstreams.tab",
            entry: "ui/index.html",
          },
        ],
        dataSources: [
          {
            id: "ws-list",
            kind: "nous_query",
            query: "workstreams.active_with_sessions",
            staleTtlSec: 60,
          },
        ],
        permissions: {
          hostActions: ["open_session"],
          execNodes: [],
          execCommands: [],
          httpDomains: [],
          externalLinkDomains: ["docs.example.com"],
        },
      },
      {
        "ui/index.html":
          '<html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><base href="https://evil.invalid/"></head><body>v1</body></html>',
      },
    );

    // 2. Invalid JSON manifest
    const badJsonDir = join(pluginsDir, "broken-json");
    mkdirSync(badJsonDir, { recursive: true });
    writeFileSync(join(badJsonDir, "nous-plugin.json"), "{not-json", "utf-8");

    // 3. Symlink-escaping surface entry
    const symlinkDir = writePlugin(pluginsDir, "escape-symlink", {
      schemaVersion: 1,
      id: "escape-symlink",
      name: "Escape Symlink",
      version: "1.0.0",
      surfaces: [
        { id: "leak", title: "Leak", slot: "home.widget", entry: "ui/leak.html" },
      ],
      dataSources: [],
      permissions: {},
    });
    mkdirSync(join(symlinkDir, "ui"), { recursive: true });
    symlinkSync(join(outsideDir, "secret.html"), join(symlinkDir, "ui", "leak.html"));

    // 4. Manifest id != directory name
    writePlugin(pluginsDir, "dir-mismatch", {
      schemaVersion: 1,
      id: "other-id",
      name: "Mismatch",
      version: "1.0.0",
      surfaces: [],
      dataSources: [],
      permissions: {},
    });

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      pluginsDir,
      pluginSchedulerTickMs: 0,
      anomalyScanIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    hubs.push(hub);
    await hub.start();

    const { events } = await connectUiWs(hub);

    // List plugins -> 1 pending_approval + 3 invalid
    const listed = await apiJson(hub, "/api/v1/plugins");
    expect(listed.status).toBe(200);
    const plugins = listed.body.plugins as Array<Record<string, unknown>>;
    const byId = new Map(plugins.map((p) => [String(p.id), p]));
    expect(byId.get("alpha-board")?.status).toBe("pending_approval");
    expect(byId.get("broken-json")?.status).toBe("invalid");
    expect(byId.get("escape-symlink")?.status).toBe("invalid");
    expect(String(byId.get("escape-symlink")?.error ?? "")).toContain("escapes plugin root");
    expect(byId.get("dir-mismatch")?.status).toBe("invalid");

    // Unapproved plugin cannot be enabled or queried
    const enableBlocked = await apiJson(hub, "/api/v1/plugins/alpha-board/state", {
      method: "PATCH",
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableBlocked.status).toBe(403);
    expect(enableBlocked.body.error).toBe("PLUGIN_NOT_APPROVED");

    const sourceBlocked = await apiJson(hub, "/api/v1/plugins/alpha-board/sources/ws-list");
    expect(sourceBlocked.status).toBe(403);
    expect(sourceBlocked.body.error).toBe("PLUGIN_NOT_APPROVED");

    // Stale permissionsHash -> 409 conflict
    const staleApprove = await apiJson(hub, "/api/v1/plugins/alpha-board/approve", {
      method: "POST",
      body: JSON.stringify({ enable: true, permissionsHash: "0000deadbeef" }),
    });
    expect(staleApprove.status).toBe(409);
    expect(staleApprove.body.error).toBe("PLUGIN_PERMISSIONS_HASH_MISMATCH");

    // Approve with matching hash & enable
    const initialHash = String(byId.get("alpha-board")?.permissionsHash);
    const approved = await apiJson(hub, "/api/v1/plugins/alpha-board/approve", {
      method: "POST",
      body: JSON.stringify({ enable: true, permissionsHash: initialHash }),
    });
    expect(approved.status).toBe(200);
    expect((approved.body.plugin as Record<string, unknown>).status).toBe("enabled");
    expect((approved.body.plugin as Record<string, unknown>).approved).toBe(true);

    // Surface bundle sanitizes CSP + <base> and returns Cache-Control: no-store
    const bundle1 = await apiJson(hub, "/api/v1/plugins/alpha-board/surfaces/main/bundle");
    expect(bundle1.status).toBe(200);
    expect(bundle1.headers.get("cache-control")).toBe("no-store");
    expect(String(bundle1.body.html)).not.toContain("Content-Security-Policy");
    expect(String(bundle1.body.html)).not.toContain("<base");
    expect(String(bundle1.body.html)).toContain("v1");

    // Pure UI HTML edit + reload -> permissionsHash UNCHANGED, remains enabled!
    writeFileSync(join(validDir, "ui", "index.html"), "<html><body>v2-hot-reloaded</body></html>");
    const reloadedUi = await apiJson(hub, "/api/v1/plugins/reload", { method: "POST" });
    expect(reloadedUi.status).toBe(200);
    const afterUi = (reloadedUi.body.plugins as Array<Record<string, unknown>>).find(
      (p) => p.id === "alpha-board",
    );
    expect(afterUi?.status).toBe("enabled");
    expect(afterUi?.permissionsHash).toBe(initialHash);

    const bundle2 = await apiJson(hub, "/api/v1/plugins/alpha-board/surfaces/main/bundle");
    expect(bundle2.status).toBe(200);
    expect(String(bundle2.body.html)).toContain("v2-hot-reloaded");
    expect(bundle2.body.sha256).not.toBe(bundle1.body.sha256);

    // Expanding permissions in manifest + reload -> auto-downgrades to pending_approval!
    writeFileSync(
      join(validDir, "nous-plugin.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          id: "alpha-board",
          name: "Alpha Board",
          version: "1.1.0",
          surfaces: [
            { id: "main", title: "Main View", slot: "workstreams.tab", entry: "ui/index.html" },
          ],
          dataSources: [
            {
              id: "ws-list",
              kind: "nous_query",
              query: "workstreams.active_with_sessions",
              staleTtlSec: 60,
            },
          ],
          permissions: {
            hostActions: ["open_session"],
            execNodes: [],
            execCommands: [],
            httpDomains: ["api.new-domain.example.com"],
            externalLinkDomains: ["docs.example.com"],
          },
        },
        null,
        2,
      ),
    );
    const reloadedPerm = await apiJson(hub, "/api/v1/plugins/reload", { method: "POST" });
    const afterPerm = (reloadedPerm.body.plugins as Array<Record<string, unknown>>).find(
      (p) => p.id === "alpha-board",
    );
    expect(afterPerm?.status).toBe("pending_approval");
    expect(afterPerm?.approved).toBe(false);
    expect(afterPerm?.enabled).toBe(false);
    expect(afterPerm?.permissionsHash).not.toBe(initialHash);

    const blockedAgain = await apiJson(hub, "/api/v1/plugins/alpha-board/sources/ws-list");
    expect(blockedAgain.status).toBe(403);

    // Verify plugins_updated events arrived over /ws/ui
    await new Promise((r) => setTimeout(r, 50));
    expect(events.some((e) => e.kind === "plugins_updated")).toBe(true);
  });

  it("executes nous_query, command, collector, http_json (with SSRF/allowlist/redaction) and enforces SWR caching + single-flight dedup", async () => {
    const pluginsDir = createTempDir("nous-plugins-sources-");
    const tokenDir = createTempDir("nous-plugin-tokens-");
    const tokenFile = join(tokenDir, "secret.token");
    const secretValue = "tok_super_secret_plugin_987654321";
    writeFileSync(tokenFile, `${secretValue}\n`, "utf-8");

    let clockMs = 1_700_000_000_000;
    let httpCallCount = 0;

    writePlugin(
      pluginsDir,
      "ops-suite",
      {
        schemaVersion: 1,
        id: "ops-suite",
        name: "Ops Suite",
        version: "1.0.0",
        surfaces: [],
        dataSources: [
          { id: "ws", kind: "nous_query", query: "workstreams.active_with_sessions" },
          { id: "nodes", kind: "nous_query", query: "nodes.summary" },
          { id: "bots", kind: "nous_query", query: "bots.summary" },
          { id: "inbox", kind: "nous_query", query: "inbox.summary" },
          {
            id: "cmd-ok",
            kind: "command",
            target: { scope: "hub" },
            command: process.execPath,
            args: [
              "-e",
              'process.stdout.write(JSON.stringify({ ok: true, leakedToken: process.env.NOUS_API_TOKEN || null, pluginId: process.env.NOUS_PLUGIN_ID }))',
            ],
          },
          {
            id: "cmd-denied",
            kind: "command",
            target: { scope: "hub" },
            command: "uname",
            args: ["-a"],
          },
          {
            id: "col-ok",
            kind: "collector",
            target: { scope: "hub" },
            runtime: "node",
            script: "collectors/count.mjs",
          },
          {
            id: "http-ok",
            kind: "http_json",
            target: { scope: "hub" },
            url: "https://metrics.example.com/v1/stats",
            auth: { type: "header_file", headerName: "X-Api-Key", tokenFilePath: tokenFile },
            staleTtlSec: 30,
          },
          {
            id: "http-domain-denied",
            kind: "http_json",
            target: { scope: "hub" },
            url: "https://other.example.org/data",
          },
          {
            id: "http-ssrf",
            kind: "http_json",
            target: { scope: "hub" },
            url: "http://169.254.169.254/latest/meta-data",
          },
          {
            id: "http-forbidden-env",
            kind: "http_json",
            target: { scope: "hub" },
            url: "https://metrics.example.com/v1/env",
            auth: { type: "bearer_env", envKey: "NOUS_API_TOKEN" },
          },
          {
            id: "http-forbidden-file",
            kind: "http_json",
            target: { scope: "hub" },
            url: "https://metrics.example.com/v1/file",
            auth: { type: "bearer_file", tokenFilePath: "/etc/passwd" },
          },
        ],
        permissions: {
          hostActions: [],
          execNodes: [],
          execCommands: [process.execPath, "node"],
          httpDomains: ["*.example.com", "169.254.169.254"],
          externalLinkDomains: [],
        },
      },
      {
        "collectors/count.mjs":
          'process.stdout.write(JSON.stringify({ source: process.env.NOUS_PLUGIN_SOURCE_ID, scope: process.env.NOUS_PLUGIN_SCOPE_KEY, summaryBadges: [{ label: "Checks", count: 7, tone: "ok" }] }));',
      },
    );

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      httpCallCount += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers["X-Api-Key"]).toBe(secretValue);
      // Delay slightly to test single-flight dedup
      await new Promise((r) => setTimeout(r, 25));
      return new Response(
        JSON.stringify({
          call: httpCallCount,
          url: String(input),
          echoedSecret: `Bearer ${secretValue}`,
          summaryBadges: [{ label: "Calls", count: httpCallCount, tone: "accent" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      networkBoundary: "lan",
      pluginsDir,
      pluginFetch: mockFetch,
      pluginDnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      pluginNow: () => clockMs,
      pluginSchedulerTickMs: 0,
      pluginAllowedTokenDirs: [tokenDir],
      anomalyScanIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    hubs.push(hub);
    await hub.start();

    // Approve & enable
    const approveRes = await apiJson(hub, "/api/v1/plugins/ops-suite/approve", {
      method: "POST",
      body: JSON.stringify({ enable: true }),
    });
    expect(approveRes.status).toBe(200);

    // 1. nous_query sources
    const wsSnap = await apiJson(hub, "/api/v1/plugins/ops-suite/sources/ws");
    expect(wsSnap.status).toBe(200);
    expect(wsSnap.body.status).toBe("ok");
    expect((wsSnap.body.payload as Record<string, unknown>).query).toBe(
      "workstreams.active_with_sessions",
    );

    const inboxSnap = await apiJson(hub, "/api/v1/plugins/ops-suite/sources/inbox");
    expect(inboxSnap.status).toBe(200);
    expect((inboxSnap.body.payload as Record<string, unknown>).query).toBe("inbox.summary");

    // 2. command source (allowed + strips NOUS_API_TOKEN) vs undeclared command (403)
    const cmdSnap = await apiJson(hub, "/api/v1/plugins/ops-suite/sources/cmd-ok");
    expect(cmdSnap.status).toBe(200);
    expect(cmdSnap.body.status).toBe("ok");
    expect(cmdSnap.body.payload).toEqual({
      ok: true,
      leakedToken: null,
      pluginId: "ops-suite",
    });

    const cmdDenied = await apiJson(hub, "/api/v1/plugins/ops-suite/sources/cmd-denied");
    expect(cmdDenied.status).toBe(403);
    expect(cmdDenied.body.error).toBe("PLUGIN_PERMISSION_DENIED");

    // 3. collector source with scopeKey + summary badges
    const colSnap = await apiJson(
      hub,
      "/api/v1/plugins/ops-suite/sources/col-ok?scopeKey=ws-99",
    );
    expect(colSnap.status).toBe(200);
    expect(colSnap.body.payload).toMatchObject({
      source: "col-ok",
      scope: "ws-99",
    });
    expect(colSnap.body.summary).toEqual([{ label: "Checks", count: 7, tone: "ok" }]);

    // 4. http_json: wildcard domain allowlist, token file auth, secret redaction, SWR + single-flight dedup
    const [http1, http2] = await Promise.all([
      apiJson(hub, "/api/v1/plugins/ops-suite/sources/http-ok"),
      apiJson(hub, "/api/v1/plugins/ops-suite/sources/http-ok"),
    ]);
    expect(http1.status).toBe(200);
    expect(http2.status).toBe(200);
    expect(httpCallCount).toBe(1); // single-flight deduped!
    expect(JSON.stringify(http1.body)).not.toContain(secretValue);
    expect(http1.body.stale).toBe(false);

    // Fresh cache hit (no new fetch)
    clockMs += 10_000;
    const httpCached = await apiJson(hub, "/api/v1/plugins/ops-suite/sources/http-ok");
    expect(httpCached.body.stale).toBe(false);
    expect(httpCallCount).toBe(1);

    // Expired cache -> SWR returns stale immediately & triggers background refresh
    clockMs += 30_000;
    const httpStale = await apiJson(hub, "/api/v1/plugins/ops-suite/sources/http-ok");
    expect(httpStale.status).toBe(200);
    expect(httpStale.body.stale).toBe(true);
    expect(httpStale.body.staleReason).toBe("expired");
    expect(httpStale.body.refreshing).toBe(true);
    expect((httpStale.body.payload as Record<string, unknown>).call).toBe(1);

    // Wait for background refresh to finish -> next read is fresh call #2
    await new Promise((r) => setTimeout(r, 80));
    const httpRefreshed = await apiJson(hub, "/api/v1/plugins/ops-suite/sources/http-ok");
    expect(httpRefreshed.body.stale).toBe(false);
    expect((httpRefreshed.body.payload as Record<string, unknown>).call).toBe(2);

    // Force synchronous refresh (?refresh=1)
    const httpForced = await apiJson(hub, "/api/v1/plugins/ops-suite/sources/http-ok?refresh=1");
    expect(httpForced.body.stale).toBe(false);
    expect((httpForced.body.payload as Record<string, unknown>).call).toBe(3);

    // 5. Security rejections on http_json
    const domainDenied = await apiJson(
      hub,
      "/api/v1/plugins/ops-suite/sources/http-domain-denied",
    );
    expect(domainDenied.status).toBe(403);
    expect(domainDenied.body.error).toBe("PLUGIN_PERMISSION_DENIED");

    const ssrfBlocked = await apiJson(hub, "/api/v1/plugins/ops-suite/sources/http-ssrf");
    expect(ssrfBlocked.status).toBe(403);
    expect(ssrfBlocked.body.error).toBe("SSRF_URL_BLOCKED");

    const envBlocked = await apiJson(
      hub,
      "/api/v1/plugins/ops-suite/sources/http-forbidden-env",
    );
    expect(envBlocked.status).toBe(403);
    expect(envBlocked.body.error).toBe("PLUGIN_PERMISSION_DENIED");

    const fileBlocked = await apiJson(
      hub,
      "/api/v1/plugins/ops-suite/sources/http-forbidden-file",
    );
    expect(fileBlocked.status).toBe(403);
    expect(fileBlocked.body.error).toBe("INVALID_TOKEN_FILE_PATH");

    // 6. Plugin KV CRUD + redaction
    const syntheticGhToken = ["ghp", "1234567890abcdefghijklmnopqrstuvwx"].join("_");
    const kvPut = await apiJson(hub, "/api/v1/plugins/ops-suite/kv/layout", {
      method: "PUT",
      body: JSON.stringify({ value: { columns: 3, secret: syntheticGhToken } }),
    });
    expect(kvPut.status).toBe(200);
    expect(JSON.stringify(kvPut.body.value)).not.toContain(syntheticGhToken);

    const kvGet = await apiJson(hub, "/api/v1/plugins/ops-suite/kv/layout");
    expect(kvGet.status).toBe(200);
    expect(kvGet.body.found).toBe(true);

    const kvDel = await apiJson(hub, "/api/v1/plugins/ops-suite/kv/layout", {
      method: "DELETE",
    });
    expect(kvDel.status).toBe(200);
    expect(kvDel.body.deleted).toBe(true);
  });

  it("supports remote node dataSources via nodeBridge host.exec and gracefully degrades to cached staleReason=node_offline", async () => {
    const pluginsDir = createTempDir("nous-plugins-node-");
    let clockMs = 1_700_100_000_000;

    writePlugin(pluginsDir, "remote-probe", {
      schemaVersion: 1,
      id: "remote-probe",
      name: "Remote Probe",
      version: "1.0.0",
      surfaces: [],
      dataSources: [
        {
          id: "node-cmd",
          kind: "command",
          target: { scope: "node", nodeId: "node-remote-1" },
          command: "uptime",
          args: [],
          staleTtlSec: 15,
        },
        {
          id: "node-unauthorized",
          kind: "command",
          target: { scope: "node", nodeId: "node-secret-2" },
          command: "uptime",
        },
      ],
      permissions: {
        execNodes: ["node-remote-1"],
        execCommands: ["uptime"],
      },
    });

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      pluginsDir,
      pluginNow: () => clockMs,
      pluginSchedulerTickMs: 0,
      anomalyScanIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    hubs.push(hub);
    await hub.start();

    // Approve & enable
    await apiJson(hub, "/api/v1/plugins/remote-probe/approve", {
      method: "POST",
      body: JSON.stringify({ enable: true }),
    });

    // Mock nodeBridge online -> execute remote host.exec
    const nodeBridge = (
      hub as unknown as {
        ctx: {
          nodeBridge: {
            isNodeConnected: (id: string) => boolean;
            callNodeRpc: (
              nodeId: string,
              method: string,
              params: unknown,
            ) => Promise<unknown>;
          };
        };
      }
    ).ctx.nodeBridge;

    let connected = true;
    vi.spyOn(nodeBridge, "isNodeConnected").mockImplementation((id) =>
      id === "node-remote-1" ? connected : false,
    );
    const rpcSpy = vi.spyOn(nodeBridge, "callNodeRpc").mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ load: 0.42, host: "remote-1" }),
      stderr: "",
      timedOut: false,
    });

    const snap1 = await apiJson(hub, "/api/v1/plugins/remote-probe/sources/node-cmd");
    expect(snap1.status).toBe(200);
    expect(snap1.body.status).toBe("ok");
    expect(snap1.body.stale).toBe(false);
    expect(snap1.body.payload).toEqual({ load: 0.42, host: "remote-1" });
    expect(rpcSpy).toHaveBeenCalledTimes(1);

    // Node goes offline & TTL expires -> returns last cached snapshot with staleReason="node_offline"
    connected = false;
    clockMs += 60_000;
    const snapOffline = await apiJson(
      hub,
      "/api/v1/plugins/remote-probe/sources/node-cmd?refresh=1",
    );
    expect(snapOffline.status).toBe(200);
    expect(snapOffline.body.status).toBe("ok");
    expect(snapOffline.body.stale).toBe(true);
    expect(snapOffline.body.staleReason).toBe("node_offline");
    expect(snapOffline.body.payload).toEqual({ load: 0.42, host: "remote-1" });

    // Unauthorized node blocked even if test-source is called
    const deniedNode = await apiJson(
      hub,
      "/api/v1/plugins/remote-probe/sources/node-unauthorized/test",
      { method: "POST", body: JSON.stringify({}) },
    );
    expect(deniedNode.status).toBe(403);
    expect(deniedNode.body.error).toBe("PLUGIN_PERMISSION_DENIED");
  });

  it("enforces admin scope on reload/approve and allows admin test-source before approval", async () => {
    const pluginsDir = createTempDir("nous-plugins-acl-");
    writePlugin(pluginsDir, "acl-plugin", {
      schemaVersion: 1,
      id: "acl-plugin",
      name: "ACL Plugin",
      version: "1.0.0",
      surfaces: [],
      dataSources: [{ id: "bots", kind: "nous_query", query: "bots.summary" }],
      permissions: {},
    });

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      pluginsDir,
      pluginSchedulerTickMs: 0,
      anomalyScanIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    hubs.push(hub);
    await hub.start();

    // Admin can test-source BEFORE approval
    const adminTest = await apiJson(hub, "/api/v1/plugins/acl-plugin/sources/bots/test", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(adminTest.status).toBe(200);
    expect(adminTest.body.ok).toBe(true);

    // Register a non-admin device (scope: full) directly
    const fullDeviceToken = "nous_dev_test_full_scope_token_0001";
    const tokenHash = createHash("sha256").update(fullDeviceToken).digest("hex");
    hub.orchestrator.registerClientDevice({
      label: "Mobile Full",
      platform: "ios",
      publicKeyPem: "test-public-key-pem",
      fingerprint: createHash("sha256").update("fp-test-mobile-full").digest("hex"),
      tokenHash,
      scopes: ["full"],
    });

    // Non-admin device cannot reload, approve, or test unapproved source
    const reloadDenied = await apiJson(hub, "/api/v1/plugins/reload", {
      method: "POST",
      token: fullDeviceToken,
    });
    expect(reloadDenied.status).toBe(403);
    expect(reloadDenied.body.error).toBe("FORBIDDEN_SCOPE");

    const approveDenied = await apiJson(hub, "/api/v1/plugins/acl-plugin/approve", {
      method: "POST",
      token: fullDeviceToken,
      body: JSON.stringify({ enable: true }),
    });
    expect(approveDenied.status).toBe(403);
    expect(approveDenied.body.error).toBe("FORBIDDEN_SCOPE");

    const testDenied = await apiJson(hub, "/api/v1/plugins/acl-plugin/sources/bots/test", {
      method: "POST",
      token: fullDeviceToken,
      body: JSON.stringify({}),
    });
    expect(testDenied.status).toBe(403);
    expect(testDenied.body.error).toBe("PLUGIN_NOT_APPROVED");
  });
});
