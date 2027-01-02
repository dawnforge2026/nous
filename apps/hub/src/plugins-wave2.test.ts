import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

interface UiBroadcastEvent {
  kind?: string;
  payload?: Record<string, unknown>;
}

describe("Plugin System Wave 2: plugins MCP toolGroup & debounced fs.watch hot-reload", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleaning remaining resources
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(
      tmpdir(),
      `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() =>
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    );
    return dir;
  }

  function writePluginFixture(
    pluginsDir: string,
    id: string,
    opts?: {
      html?: string;
      manifestPatch?: Record<string, unknown>;
      permissionsPatch?: Record<string, unknown>;
      dataSources?: unknown[];
    },
  ): string {
    const pluginDir = join(pluginsDir, id);
    const uiDir = join(pluginDir, "ui");
    mkdirSync(uiDir, { recursive: true });
    writeFileSync(
      join(uiDir, "index.html"),
      opts?.html ?? `<!doctype html><html><body><h1>${id} v1</h1></body></html>`,
      "utf-8",
    );
    const manifest = {
      schemaVersion: 1,
      id,
      name: `Plugin ${id}`,
      version: "1.0.0",
      description: `Test plugin ${id}`,
      surfaces: [
        {
          id: "main",
          title: `${id} Board`,
          slot: "workstreams.tab",
          entry: "ui/index.html",
          defaultOrder: 10,
        },
      ],
      dataSources: opts?.dataSources ?? [
        {
          id: "ws-list",
          kind: "nous_query",
          query: "workstreams.all",
        },
      ],
      permissions: {
        hostActions: ["nav.openWorkstream"],
        execNodes: [],
        execCommands: [],
        httpDomains: [],
        externalLinkDomains: [],
        ...(opts?.permissionsPatch ?? {}),
      },
      ...(opts?.manifestPatch ?? {}),
    };
    writeFileSync(join(pluginDir, "nous-plugin.json"), JSON.stringify(manifest, null, 2), "utf-8");
    return pluginDir;
  }

  async function mcpRequest(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const sessionToken = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        method,
        params,
      }),
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
  }

  async function callMcpTool(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ isError: boolean; text: string; parsed: Record<string, unknown> | null }> {
    const res = await mcpRequest(baseUrl, hub, sessionId, "tools/call", {
      name,
      arguments: args,
    });
    const result = (res.json.result ?? {}) as {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
    };
    const text = result.content?.[0]?.text ?? "";
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
    return { isError: Boolean(result.isError), text, parsed };
  }

  async function connectUiWs(
    baseUrl: string,
    token: string,
  ): Promise<{
    ws: WebSocket;
    events: UiBroadcastEvent[];
    waitForEvent: (
      predicate: (evt: UiBroadcastEvent) => boolean,
      timeoutMs?: number,
    ) => Promise<UiBroadcastEvent>;
  }> {
    const wsUrl = `${baseUrl.replace(/^http/, "ws")}/ws/ui?token=${encodeURIComponent(token)}`;
    const events: UiBroadcastEvent[] = [];
    const waiters: Array<{
      predicate: (evt: UiBroadcastEvent) => boolean;
      resolve: (evt: UiBroadcastEvent) => void;
    }> = [];

    const ws = new WebSocket(wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    // Attach message handler BEFORE awaiting open (avoid Node ws immediate-frame race)
    ws.on("message", (raw) => {
      try {
        const frame = JSON.parse(raw.toString("utf-8")) as {
          type?: string;
          event?: UiBroadcastEvent;
        };
        const evt = frame.event ?? (frame as unknown as UiBroadcastEvent);
        events.push(evt);
        for (let i = waiters.length - 1; i >= 0; i--) {
          const w = waiters[i]!;
          if (w.predicate(evt)) {
            waiters.splice(i, 1);
            w.resolve(evt);
          }
        }
      } catch {
        // ignore non-JSON frames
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

    return {
      ws,
      events,
      waitForEvent: (predicate, timeoutMs = 4_000) => {
        const existing = events.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise<UiBroadcastEvent>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(
              new Error(
                `Timed out waiting for UI WS event after ${timeoutMs}ms (received ${events.length} events: ${JSON.stringify(events)})`,
              ),
            );
          }, timeoutMs);
          waiters.push({
            predicate,
            resolve: (evt) => {
              clearTimeout(timer);
              resolve(evt);
            },
          });
        });
      },
    };
  }

  it("registers the `plugins` MCP toolGroup with strict L0/L1/approval/secret/path boundaries", async () => {
    const dir = makeTempDir("nous-plugins-mcp");
    const pluginsDir = join(dir, "plugins");
    const externalDir = makeTempDir("nous-plugins-outside");
    mkdirSync(pluginsDir, { recursive: true });
    writePluginFixture(externalDir, "outside-plugin");

    const secretToken = ["plugin", "fixture", "secret", "value", "1234567890"].join("_");
    const token = "plugins-mcp-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      pluginsDir,
      apiToken: token,
      networkBoundary: "lan",
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      pluginSchedulerTickMs: 0,
      pluginEnableWatcher: false,
      pluginCredentials: {
        DEMO_API_TOKEN: secretToken,
      },
      pluginDnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      pluginFetch: async (url, init) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
        return new Response(
          JSON.stringify({
            url: String(url),
            echoedHeader: auth,
            summaryBadges: [{ label: "Open", count: 3, tone: "accent" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());

    const ui = await connectUiWs(started.baseUrl, token);

    hub.orchestrator.upsertNode({
      id: "node-1",
      name: "node-1",
      platform: process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux",
      arch: "x64",
      publicKey: "test-pubkey-plugins-mcp",
      allowedRoots: [dir],
      capabilities: {
        acpProviders: ["claude-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "online",
    });

    const defaultBot = hub.orchestrator.createBot({
      name: "Default Author",
      slug: "default-author",
      defaultNodeId: "node-1",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet",
      homeDir: join(dir, "bots", "default"),
    });
    const gitOnlyBot = hub.orchestrator.createBot({
      name: "Git Only",
      slug: "git-only",
      defaultNodeId: "node-1",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet",
      homeDir: join(dir, "bots", "git"),
      toolGroups: ["git"],
    });
    const pluginsOnlyBot = hub.orchestrator.createBot({
      name: "Plugins Only",
      slug: "plugins-only",
      defaultNodeId: "node-1",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet",
      homeDir: join(dir, "bots", "plugins"),
      toolGroups: ["plugins"],
    });

    const defaultSess = hub.orchestrator.createSession({ botId: defaultBot.id });
    const gitSess = hub.orchestrator.createSession({ botId: gitOnlyBot.id });
    const pluginsSess = hub.orchestrator.createSession({ botId: pluginsOnlyBot.id });
    const guestLockedSess = hub.orchestrator.createSession({
      botId: defaultBot.id,
      ownerLockedReadonly: true,
    });
    const ownerReadOnlySess = hub.orchestrator.createSession({
      botId: defaultBot.id,
      permissionMode: "read_only",
    });

    // 1. Tool listing & toolGroups isolation
    const defaultToolsRes = await mcpRequest(started.baseUrl, hub, defaultSess.id, "tools/list");
    const defaultToolNames = (
      defaultToolsRes.json.result as { tools: Array<{ name: string; description: string }> }
    ).tools.map((t) => t.name);
    expect(defaultToolNames).toContain("nous_plugin_list");
    expect(defaultToolNames).toContain("nous_plugin_validate");
    expect(defaultToolNames).toContain("nous_plugin_test_source");
    expect(defaultToolNames).toContain("nous_plugin_reload");

    const gitToolsRes = await mcpRequest(started.baseUrl, hub, gitSess.id, "tools/list");
    const gitToolNames = (
      gitToolsRes.json.result as { tools: Array<{ name: string }> }
    ).tools.map((t) => t.name);
    expect(gitToolNames).not.toContain("nous_plugin_list");
    expect(gitToolNames).not.toContain("nous_plugin_reload");
    const blockedByGroup = await callMcpTool(
      started.baseUrl,
      hub,
      gitSess.id,
      "nous_plugin_list",
      {},
    );
    expect(blockedByGroup.isError).toBe(true);
    expect(blockedByGroup.text).toContain("TOOL_GROUP_DISABLED");

    const pluginsOnlyRes = await mcpRequest(started.baseUrl, hub, pluginsSess.id, "tools/list");
    const pluginsOnlyNames = (
      pluginsOnlyRes.json.result as { tools: Array<{ name: string }> }
    ).tools.map((t) => t.name);
    expect(pluginsOnlyNames).toContain("nous_plugin_list");
    expect(pluginsOnlyNames).toContain("nous_plugin_validate");
    expect(pluginsOnlyNames).toContain("nous_plugin_test_source");
    expect(pluginsOnlyNames).toContain("nous_plugin_reload");
    expect(pluginsOnlyNames).not.toContain("nous_browser_open");

    // Non-owner locked L0 guest session sees ONLY L0 plugin tools
    const guestToolsRes = await mcpRequest(started.baseUrl, hub, guestLockedSess.id, "tools/list");
    const guestToolNames = (
      guestToolsRes.json.result as { tools: Array<{ name: string; description: string }> }
    ).tools.map((t) => t.name);
    expect(guestToolNames).toContain("nous_plugin_list");
    expect(guestToolNames).toContain("nous_plugin_validate");
    expect(guestToolNames).not.toContain("nous_plugin_test_source");
    expect(guestToolNames).not.toContain("nous_plugin_reload");

    // Owner read_only session blocks L1 reload & test_source
    const roReload = await callMcpTool(
      started.baseUrl,
      hub,
      ownerReadOnlySess.id,
      "nous_plugin_reload",
      {},
    );
    expect(roReload.isError).toBe(true);
    expect(roReload.text).toContain("FORBIDDEN_BY_L0_POLICY");

    // 2. Write a plugin on disk and validate via `nous_plugin_validate` WITHOUT modifying Hub state
    const demoDir = writePluginFixture(pluginsDir, "demo-board", {
      permissionsPatch: {
        httpDomains: ["api.example.com"],
      },
      dataSources: [
        {
          id: "ws-list",
          kind: "nous_query",
          query: "workstreams.all",
        },
        {
          id: "remote-items",
          kind: "http_json",
          target: { scope: "hub" },
          url: "https://api.example.com/v1/items",
          auth: { type: "bearer_env", envKey: "DEMO_API_TOKEN" },
        },
        {
          id: "blocked-domain",
          kind: "http_json",
          target: { scope: "hub" },
          url: "https://unlisted.example.org/v1/items",
        },
      ],
    });

    const validateById = await callMcpTool(
      started.baseUrl,
      hub,
      defaultSess.id,
      "nous_plugin_validate",
      { pluginId: "demo-board" },
    );
    expect(validateById.isError).toBe(false);
    expect(validateById.parsed).toMatchObject({
      ok: true,
      valid: true,
      pluginId: "demo-board",
    });
    expect(typeof validateById.parsed?.permissionsHash).toBe("string");
    expect((validateById.parsed?.surfaces as unknown[]).length).toBe(1);
    expect((validateById.parsed?.dataSources as unknown[]).length).toBe(3);

    // Validate by absolute pluginDir inside pluginsDir also succeeds
    const validateByDir = await callMcpTool(
      started.baseUrl,
      hub,
      defaultSess.id,
      "nous_plugin_validate",
      { pluginDir: demoDir },
    );
    expect(validateByDir.isError).toBe(false);
    expect(validateByDir.parsed?.valid).toBe(true);

    // Validate rejects directories outside pluginsDir (path boundary)
    const validateOutside = await callMcpTool(
      started.baseUrl,
      hub,
      defaultSess.id,
      "nous_plugin_validate",
      { pluginDir: join(externalDir, "outside-plugin") },
    );
    expect(validateOutside.isError).toBe(false);
    expect(validateOutside.parsed).toMatchObject({
      ok: false,
      valid: false,
    });
    expect(String(validateOutside.parsed?.error ?? "")).toContain("pluginsDir");

    // Hub state MUST still be unmodified before reload
    const listBeforeReload = await callMcpTool(
      started.baseUrl,
      hub,
      defaultSess.id,
      "nous_plugin_list",
      {},
    );
    expect(listBeforeReload.isError).toBe(false);
    expect(listBeforeReload.parsed?.plugins).toEqual([]);
    expect(listBeforeReload.parsed?.pluginsDir).toBe(pluginsDir);

    // 3. `nous_plugin_reload` rescans pluginsDir and broadcasts `plugins_updated` over /ws/ui
    const reloadEventPromise = ui.waitForEvent(
      (evt) => evt.kind === "plugins_updated" && evt.payload?.action === "reloaded",
    );
    const reloadRes = await callMcpTool(
      started.baseUrl,
      hub,
      defaultSess.id,
      "nous_plugin_reload",
      {},
    );
    expect(reloadRes.isError).toBe(false);
    expect(reloadRes.parsed).toMatchObject({
      ok: true,
      counts: { total: 1, pending_approval: 1, enabled: 0, disabled: 0, invalid: 0 },
    });
    const reloadEvt = await reloadEventPromise;
    expect(reloadEvt.payload?.pluginIds).toEqual(["demo-board"]);

    // 4. `nous_plugin_test_source` enforces owner approval boundary (must fail while pending_approval!)
    const unapprovedTest = await callMcpTool(
      started.baseUrl,
      hub,
      defaultSess.id,
      "nous_plugin_test_source",
      { pluginId: "demo-board", sourceId: "ws-list" },
    );
    expect(unapprovedTest.isError).toBe(true);
    expect(unapprovedTest.text).toContain("PLUGIN_NOT_APPROVED");

    // 5. Owner approves plugin -> `nous_plugin_test_source` succeeds, redacts secrets, enforces httpDomains
    const approveRes = await fetch(`${started.baseUrl}/api/v1/plugins/demo-board/approve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ enable: true }),
    });
    expect(approveRes.status).toBe(200);

    const testNousQuery = await callMcpTool(
      started.baseUrl,
      hub,
      defaultSess.id,
      "nous_plugin_test_source",
      { pluginId: "demo-board", sourceId: "ws-list", scopeKey: "ws_123" },
    );
    expect(testNousQuery.isError).toBe(false);
    expect(testNousQuery.parsed).toMatchObject({
      ok: true,
      status: "ok",
      pluginId: "demo-board",
      sourceId: "ws-list",
      scopeKey: "ws_123",
      error: null,
    });
    expect(typeof testNousQuery.parsed?.durationMs).toBe("number");

    // HTTP source redacts secret token from payload
    const testHttp = await callMcpTool(
      started.baseUrl,
      hub,
      defaultSess.id,
      "nous_plugin_test_source",
      { pluginId: "demo-board", sourceId: "remote-items" },
    );
    expect(testHttp.isError, testHttp.text).toBe(false);
    expect(testHttp.parsed?.ok).toBe(true);
    expect(testHttp.text).not.toContain(secretToken);
    expect(testHttp.text).toContain("[REDACTED_SECRET]");
    expect(testHttp.parsed?.summary).toEqual([{ label: "Open", count: 3, tone: "accent" }]);

    // Disallowed HTTP domain is rejected
    const testBlockedDomain = await callMcpTool(
      started.baseUrl,
      hub,
      defaultSess.id,
      "nous_plugin_test_source",
      { pluginId: "demo-board", sourceId: "blocked-domain" },
    );
    expect(testBlockedDomain.isError).toBe(true);
    expect(testBlockedDomain.text).toContain("PLUGIN_PERMISSION_DENIED");

    // `nous_plugin_list` reflects enabled status + surfaces + dataSources
    const listAfter = await callMcpTool(
      started.baseUrl,
      hub,
      defaultSess.id,
      "nous_plugin_list",
      { status: "enabled" },
    );
    expect(listAfter.isError).toBe(false);
    const listed = listAfter.parsed?.plugins as Array<Record<string, unknown>>;
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe("demo-board");
    expect(listed[0]?.status).toBe("enabled");
  });

  it("debounces fs.watch UI hot-reload without revoking approval, downgrades on permission change, and closes watchers cleanly in dispose()", async () => {
    const dir = join(
      tmpdir(),
      `nous-plugins-watch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    mkdirSync(dir, { recursive: true });
    let dirCleanedInTest = false;
    cleanups.push(() => {
      if (!dirCleanedInTest) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });

    const pluginsDir = join(dir, "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    const pluginDir = writePluginFixture(pluginsDir, "live-board", {
      html: "<!doctype html><html><body><h1>Live v1</h1></body></html>",
    });

    const token = "plugins-watch-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      pluginsDir,
      apiToken: token,
      networkBoundary: "lan",
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      pluginSchedulerTickMs: 0,
      pluginEnableWatcher: true,
      pluginWatcherDebounceMs: 60,
    });
    const started = await hub.start();
    let hubStopped = false;
    cleanups.push(async () => {
      if (!hubStopped) await hub.stop();
    });

    expect(hub.plugins.getWatchedDirectoryCount()).toBeGreaterThanOrEqual(3); // root + pluginDir + ui/

    // Approve & enable plugin
    const approveRes = await fetch(`${started.baseUrl}/api/v1/plugins/live-board/approve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ enable: true }),
    });
    expect(approveRes.status).toBe(200);
    const approvedJson = (await approveRes.json()) as {
      plugin: { permissionsHash: string; status: string };
    };
    const originalHash = approvedJson.plugin.permissionsHash;
    expect(approvedJson.plugin.status).toBe("enabled");

    const ui = await connectUiWs(started.baseUrl, token);

    // 1. Burst edit ui/index.html -> debounced `plugins_updated` (action: "updated") WITHOUT revoking approval
    const uiHotReloadPromise = ui.waitForEvent(
      (evt) =>
        evt.kind === "plugins_updated" &&
        evt.payload?.action === "updated" &&
        evt.payload?.pluginId === "live-board",
      5_000,
    );
    const uiHtmlPath = join(pluginDir, "ui", "index.html");
    writeFileSync(uiHtmlPath, "<!doctype html><html><body><h1>Live v2a</h1></body></html>", "utf-8");
    writeFileSync(uiHtmlPath, "<!doctype html><html><body><h1>Live v2b</h1></body></html>", "utf-8");
    writeFileSync(uiHtmlPath, "<!doctype html><html><body><h1>Live v2 final</h1></body></html>", "utf-8");

    const uiHotReloadEvt = await uiHotReloadPromise;
    expect(uiHotReloadEvt.payload?.pluginId).toBe("live-board");

    const afterUiEdit = hub.plugins.getPlugin("live-board");
    expect(afterUiEdit?.status).toBe("enabled");
    expect(afterUiEdit?.approved).toBe(true);
    expect(afterUiEdit?.permissionsHash).toBe(originalHash);

    const bundleRes = await fetch(
      `${started.baseUrl}/api/v1/plugins/live-board/surfaces/main/bundle`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(bundleRes.status).toBe(200);
    const bundleJson = (await bundleRes.json()) as { html: string };
    expect(bundleJson.html).toContain("Live v2 final");

    // 2. Permission-expanding edit to nous-plugin.json -> `reload({ broadcast: true })` & automatic downgrade to pending_approval
    const reloadAfterPermChange = ui.waitForEvent(
      (evt) =>
        evt.kind === "plugins_updated" &&
        evt.payload?.action === "reloaded" &&
        Array.isArray(evt.payload?.pluginIds) &&
        (evt.payload.pluginIds as string[]).includes("live-board"),
      5_000,
    );
    writePluginFixture(pluginsDir, "live-board", {
      html: "<!doctype html><html><body><h1>Live v2 final</h1></body></html>",
      permissionsPatch: {
        httpDomains: ["new-api.example.com"],
      },
    });

    await reloadAfterPermChange;
    const afterPermEdit = hub.plugins.getPlugin("live-board");
    expect(afterPermEdit?.status).toBe("pending_approval");
    expect(afterPermEdit?.approved).toBe(false);
    expect(afterPermEdit?.enabled).toBe(false);
    expect(afterPermEdit?.permissionsHash).not.toBe(originalHash);

    // 3. Adding a new plugin directory dynamically is discovered via root watcher
    const newPluginReloadPromise = ui.waitForEvent(
      (evt) =>
        evt.kind === "plugins_updated" &&
        evt.payload?.action === "reloaded" &&
        Array.isArray(evt.payload?.pluginIds) &&
        (evt.payload.pluginIds as string[]).includes("added-later"),
      5_000,
    );
    writePluginFixture(pluginsDir, "added-later");
    await newPluginReloadPromise;
    expect(hub.plugins.getPlugin("added-later")?.status).toBe("pending_approval");

    // 4. Clean synchronous dispose(): closes every FSWatcher so temp dir teardown succeeds immediately (Windows EBUSY safety)
    ui.ws.terminate();
    await hub.stop();
    hubStopped = true;
    expect(hub.plugins.getWatchedDirectoryCount()).toBe(0);

    // Immediate non-retried directory deletion must succeed cleanly on all OSes (including Windows)
    rmSync(dir, { recursive: true, force: true });
    dirCleanedInTest = true;
  });

  it("supports disabling the filesystem watcher via pluginEnableWatcher: false", async () => {
    const dir = makeTempDir("nous-plugins-nowatch");
    const pluginsDir = join(dir, "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    writePluginFixture(pluginsDir, "static-board");

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      pluginsDir,
      apiToken: "static-token",
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      pluginSchedulerTickMs: 0,
      pluginEnableWatcher: false,
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    expect(hub.plugins.getWatchedDirectoryCount()).toBe(0);
  });
});
