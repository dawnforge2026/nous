import { describe, expect, it, vi } from "vitest";
import {
  buildPluginSurfaceDocument,
  captureDocumentCraft3ThemeSnapshot,
  executePluginHostAction,
  generatePluginChannelToken,
  isHostActionAllowed,
  isPluginInvokeAllowed,
  isValidPluginRpcRequest,
  matchesExternalLinkDomain,
  PLUGIN_IFRAME_SANDBOX,
  PLUGIN_RPC_PROTOCOL,
  PLUGIN_ZERO_NETWORK_CSP,
  PluginHostError,
  sanitizePluginBundleHtml,
  validatePluginExternalUrl,
  type PluginSummaryItem,
} from "./plugin-bridge.js";
import {
  classifyDurableWsEvent,
  hashToRoute,
  routesEqual,
  routeToHash,
} from "./app-routing.js";
import {
  getWorkstreamsTabSurfaces,
  resolveDefaultWorkstreamsTabSurface,
  resolveWorkstreamsNavRoute,
} from "./plugin-store.js";

function makePlugin(overrides: Partial<PluginSummaryItem> = {}): PluginSummaryItem {
  return {
    id: "demo-board",
    name: "Demo Board",
    version: "1.0.0",
    description: "Custom workstreams canvas",
    icon: null,
    status: "enabled",
    error: null,
    enabled: true,
    approved: true,
    permissionsHash: "abc123def4567890abc123def4567890",
    approvedPermissionsHash: "abc123def4567890abc123def4567890",
    permissions: {
      hostActions: [
        "nav.openWorkstream",
        "nav.openSession",
        "nav.openExternalUrl",
        "ui.toast",
        "ui.copyText",
        "data.refresh",
        "workstream.create",
        "session.createAndSend",
        "stateBoard.upsert",
      ],
      execNodes: [],
      execCommands: [],
      httpDomains: [],
      externalLinkDomains: ["github.com", "*.example.org"],
    },
    surfaces: [
      {
        id: "board",
        title: "Custom Board",
        slot: "workstreams.tab",
        entry: "ui/index.html",
        defaultOrder: 10,
        allowSetAsSlotDefault: true,
      },
    ],
    dataSources: [
      {
        id: "ws_live",
        kind: "nous_query",
        query: "workstreams.active_with_sessions",
      },
    ],
    actions: [],
    config: { limit: 20 },
    slotDefaults: {},
    summaryBadges: [{ label: "Open", count: 3, tone: "accent" }],
    configSchema: null,
    installedAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

describe("plugin-bridge security & sanitization", () => {
  it("enforces strict sandbox and zero-network CSP constants", () => {
    expect(PLUGIN_IFRAME_SANDBOX).toBe("allow-scripts");
    expect(PLUGIN_IFRAME_SANDBOX).not.toContain("allow-same-origin");
    expect(PLUGIN_ZERO_NETWORK_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;",
    );
  });

  it("strips attacker-injected CSP meta and base tags from bundle HTML", () => {
    const hostile = `
      <!doctype html>
      <html>
        <head>
          <meta http-equiv="Content-Security-Policy" content="default-src *">
          <META HTTP-EQUIV='content-security-policy' CONTENT="connect-src https://evil.test">
          <base href="https://evil.test/">
          <style>.card { color: var(--text-primary); }</style>
        </head>
        <body><div id="app">ok</div></body>
      </html>
    `;
    const cleaned = sanitizePluginBundleHtml(hostile);
    expect(cleaned).not.toMatch(/content-security-policy/i);
    expect(cleaned).not.toMatch(/<base\b/i);
    expect(cleaned).toContain('<div id="app">ok</div>');
    expect(cleaned).toContain(".card { color: var(--text-primary); }");
  });

  it("builds zero-network document with Craft 3.0 tokens and synchronous window.nous bootstrap", () => {
    const token = generatePluginChannelToken();
    const token2 = generatePluginChannelToken();
    expect(token).toMatch(/^[a-f0-9]{48}$/);
    expect(token2).not.toBe(token);

    const themeSnapshot = captureDocumentCraft3ThemeSnapshot(null);
    const doc = buildPluginSurfaceDocument({
      rawHtml: `<meta http-equiv="content-security-policy" content="default-src *"><base href="https://evil.test"><div id="root"></div><script>window.nous.getContext()</script>`,
      channelToken: token,
      initialContext: {
        pluginId: "demo-board",
        surfaceId: "board",
        slot: "workstreams.tab",
        theme: themeSnapshot.theme,
        density: themeSnapshot.density,
        isMobile: false,
        workstreamId: null,
        config: { note: "</script><script>alert(1)</script>" },
        sources: [{ id: "ws_live", kind: "nous_query" }],
      },
      themeSnapshot,
    });

    // Only ONE CSP meta tag — ours, with zero-network policy
    const cspMatches = doc.match(/http-equiv="Content-Security-Policy"/gi) ?? [];
    expect(cspMatches).toHaveLength(1);
    expect(doc).toContain(`content="${PLUGIN_ZERO_NETWORK_CSP}"`);
    expect(doc).not.toMatch(/<base\b/i);
    expect(doc).toContain("--bg-canvas:");
    expect(doc).toContain("--status-danger:");
    expect(doc).toContain('Object.defineProperty(window, "nous"');
    expect(doc).toContain("310000");
    // Escaped script break-out inside config JSON
    expect(doc).not.toContain("</script><script>alert(1)");
    expect(doc).toContain("\\u003c/script\\u003e");
  });

  it("verifies BOTH evt.source and channelToken on incoming RPC messages", () => {
    const iframeWindow = { marker: "iframe" } as unknown as MessageEventSource;
    const foreignWindow = { marker: "foreign" } as unknown as MessageEventSource;
    const token = "a".repeat(48);

    const validEvt = {
      source: iframeWindow,
      data: {
        protocol: PLUGIN_RPC_PROTOCOL,
        kind: "rpc_request",
        channelToken: token,
        reqId: "req_1",
        method: "getData",
        params: { sourceId: "ws_live" },
      },
    };
    expect(isValidPluginRpcRequest(validEvt, iframeWindow, token)).toBe(true);

    // Foreign source with leaked token MUST be rejected
    expect(isValidPluginRpcRequest({ ...validEvt, source: foreignWindow }, iframeWindow, token)).toBe(
      false,
    );

    // Right source with wrong token MUST be rejected
    expect(
      isValidPluginRpcRequest(
        { ...validEvt, data: { ...validEvt.data, channelToken: "wrong" } },
        iframeWindow,
        token,
      ),
    ).toBe(false);

    // Wrong protocol / kind rejected
    expect(
      isValidPluginRpcRequest(
        { ...validEvt, data: { ...validEvt.data, kind: "rpc_response" } },
        iframeWindow,
        token,
      ),
    ).toBe(false);
    expect(isValidPluginRpcRequest({ source: iframeWindow, data: null }, iframeWindow, token)).toBe(
      false,
    );
  });
});

describe("plugin-bridge externalLinkDomains & hostActions enforcement", () => {
  it("matches exact and wildcard external link domains safely", () => {
    expect(matchesExternalLinkDomain("github.com", "github.com")).toBe(true);
    expect(matchesExternalLinkDomain("GITHUB.COM.", "github.com")).toBe(true);
    expect(matchesExternalLinkDomain("api.github.com", "github.com")).toBe(false);

    expect(matchesExternalLinkDomain("docs.example.org", "*.example.org")).toBe(true);
    expect(matchesExternalLinkDomain("a.b.example.org", "*.example.org")).toBe(true);
    expect(matchesExternalLinkDomain("example.org", "*.example.org")).toBe(false);
    expect(matchesExternalLinkDomain("evil-example.org", "*.example.org")).toBe(false);
    expect(matchesExternalLinkDomain("anything.com", "*")).toBe(false);
    expect(matchesExternalLinkDomain("anything.com", "*.")).toBe(false);
    expect(matchesExternalLinkDomain("foo.com", "*.com")).toBe(false);
  });

  it("validates external URL protocol and allowlist", () => {
    const allowed = ["github.com", "*.example.org"];
    expect(validatePluginExternalUrl("https://github.com/dawnforge2026/nous", allowed)).toEqual({
      ok: true,
      url: "https://github.com/dawnforge2026/nous",
    });
    expect(validatePluginExternalUrl("http://app.example.org/item/1", allowed)).toEqual({
      ok: true,
      url: "http://app.example.org/item/1",
    });

    const jsRes = validatePluginExternalUrl("javascript:alert(1)", allowed);
    expect(jsRes.ok).toBe(false);
    if (!jsRes.ok) expect(jsRes.code).toBe("PERMISSION_DENIED");

    const fileRes = validatePluginExternalUrl("file:///etc/passwd", allowed);
    expect(fileRes.ok).toBe(false);

    const unallowedDomain = validatePluginExternalUrl("https://evil.test/phish", allowed);
    expect(unallowedDomain.ok).toBe(false);
    if (!unallowedDomain.ok) expect(unallowedDomain.code).toBe("PERMISSION_DENIED");
  });

  it("rejects undeclared hostActions with PERMISSION_DENIED", async () => {
    const restrictedPlugin = makePlugin({
      permissions: {
        hostActions: ["ui.toast"],
        execNodes: [],
        execCommands: [],
        httpDomains: [],
        externalLinkDomains: ["github.com"],
      },
    });
    expect(isHostActionAllowed("ui.toast", restrictedPlugin.permissions!.hostActions)).toBe(true);
    expect(isHostActionAllowed("workstream.create", restrictedPlugin.permissions!.hostActions)).toBe(
      false,
    );

    await expect(
      executePluginHostAction(
        "workstream.create",
        { title: "Blocked" },
        { hubUrl: "http://127.0.0.1:8787", plugin: restrictedPlugin },
      ),
    ).rejects.toMatchObject({
      name: "PluginHostError",
      code: "PERMISSION_DENIED",
    });
  });

  it("executes L0 and L1 host actions including session.createAndSend ephemeralContext forwarding", async () => {
    const plugin = makePlugin();
    const openWs = vi.fn();
    const openSess = vi.fn();
    const openExt = vi.fn().mockResolvedValue(undefined);
    const toastFn = vi.fn();
    const copyFn = vi.fn().mockResolvedValue(true);
    const refreshFn = vi.fn().mockResolvedValue({ ok: true });
    const createWs = vi.fn().mockResolvedValue({ workstream: { id: "ws_1", title: "New WS" } });
    const createAndSend = vi.fn().mockResolvedValue({
      session: { id: "sess_99" },
      receipt: { runId: "run_1" },
    });
    const upsertBoard = vi.fn().mockResolvedValue({ board: { key: "sprint-status" } });
    const onRefreshWs = vi.fn();
    const onRefreshSess = vi.fn();

    const deps = {
      hubUrl: "http://127.0.0.1:8787",
      plugin,
      onOpenWorkstream: openWs,
      onOpenSession: openSess,
      onOpenExternalUrl: openExt,
      onToast: toastFn,
      onCopyText: copyFn,
      onRefreshData: refreshFn,
      onCreateWorkstream: createWs,
      onCreateSessionAndSend: createAndSend,
      onUpsertStateBoard: upsertBoard,
      onRefreshWorkstreams: onRefreshWs,
      onRefreshSessions: onRefreshSess,
    };

    await executePluginHostAction("nav.openWorkstream", { workstreamId: "ws_42" }, deps);
    expect(openWs).toHaveBeenCalledWith("ws_42");

    await executePluginHostAction("nav.openSession", { sessionId: "sess_42" }, deps);
    expect(openSess).toHaveBeenCalledWith("sess_42");

    await executePluginHostAction(
      "nav.openExternalUrl",
      { url: "https://docs.example.org/guide" },
      deps,
    );
    expect(openExt).toHaveBeenCalledWith("https://docs.example.org/guide");

    await expect(
      executePluginHostAction("nav.openExternalUrl", { url: "https://blocked.test/" }, deps),
    ).rejects.toBeInstanceOf(PluginHostError);

    await executePluginHostAction("ui.toast", { message: "Saved", tone: "success" }, deps);
    expect(toastFn).toHaveBeenCalledWith("Saved", "success");

    await executePluginHostAction("ui.copyText", { text: "PR-247" }, deps);
    expect(copyFn).toHaveBeenCalledWith("PR-247");

    await executePluginHostAction("data.refresh", { sourceId: "ws_live", scopeKey: "team-a" }, deps);
    expect(refreshFn).toHaveBeenCalledWith("ws_live", { scopeKey: "team-a" });

    await executePluginHostAction(
      "workstream.create",
      { title: "Wave 1 Rollout", brief: "Details here", phase: "planning", coordinatorBotId: "bot_1" },
      deps,
    );
    expect(createWs).toHaveBeenCalledWith("http://127.0.0.1:8787", {
      title: "Wave 1 Rollout",
      briefMd: "Details here",
      phase: "planning",
      coordinatorBotId: "bot_1",
    });
    expect(onRefreshWs).toHaveBeenCalledTimes(1);

    await executePluginHostAction(
      "session.createAndSend",
      {
        botId: "bot_dev",
        prompt: "Inspect failing pipeline",
        workstreamId: "ws_1",
        title: "CI Triage",
        ephemeralContext: "Build #442 failed in cargo test",
        displayPreview: "Triage Build #442",
      },
      deps,
    );
    expect(createAndSend).toHaveBeenCalledWith("http://127.0.0.1:8787", {
      botId: "bot_dev",
      prompt: "Inspect failing pipeline",
      workstreamId: "ws_1",
      title: "CI Triage",
      ephemeralContext: "Build #442 failed in cargo test",
      displayPreview: "Triage Build #442",
    });
    expect(onRefreshSess).toHaveBeenCalledTimes(1);

    await executePluginHostAction(
      "stateBoard.upsert",
      {
        scope: "project",
        scopeId: "proj_1",
        key: "release-board",
        summary: "Wave 1 status",
        content: "All checks green",
        ttlDays: 14,
      },
      deps,
    );
    expect(upsertBoard).toHaveBeenCalledWith("http://127.0.0.1:8787", {
      scope: "project",
      scopeId: "proj_1",
      key: "release-board",
      summary: "Wave 1 status",
      content: "All checks green",
      ttlDays: 14,
    });
  });

  it("enforces plugin.invoke allowlisting (plugin.invoke & plugin.action:<id>) and validates args/approvalId", async () => {
    expect(isPluginInvokeAllowed("deploy", ["plugin.invoke"])).toBe(true);
    expect(isPluginInvokeAllowed("deploy", ["plugin.action:deploy"])).toBe(true);
    expect(isPluginInvokeAllowed("destroy", ["plugin.action:deploy"])).toBe(false);
    expect(isPluginInvokeAllowed("", ["plugin.invoke"])).toBe(false);

    const specificOnlyPlugin = makePlugin({
      permissions: {
        hostActions: ["plugin.action:sync_issue"],
        execNodes: [],
        execCommands: [],
        httpDomains: [],
        externalLinkDomains: [],
      },
    });
    const invokeSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: "ok",
      pluginId: specificOnlyPlugin.id,
      actionId: "sync_issue",
      level: "L1",
      payload: { synced: 3 },
      durationMs: 12,
    });

    // Allowed via granular plugin.action:<actionId> even without wildcard plugin.invoke
    const res = await executePluginHostAction(
      "plugin.invoke",
      { actionId: "sync_issue", args: { ticket: "ISS-42" } },
      {
        hubUrl: "http://127.0.0.1:8787",
        plugin: specificOnlyPlugin,
        onInvokePluginAction: invokeSpy,
      },
    );
    expect(res).toMatchObject({ ok: true, status: "ok", actionId: "sync_issue" });
    expect(invokeSpy).toHaveBeenCalledWith({
      actionId: "sync_issue",
      args: { ticket: "ISS-42" },
    });

    // Unlisted actionId is denied
    await expect(
      executePluginHostAction(
        "plugin.invoke",
        { actionId: "delete_all" },
        {
          hubUrl: "http://127.0.0.1:8787",
          plugin: specificOnlyPlugin,
          onInvokePluginAction: invokeSpy,
        },
      ),
    ).rejects.toMatchObject({ name: "PluginHostError", code: "PERMISSION_DENIED" });

    // Wildcard plugin.invoke allows any declared actionId and validates args & approvalId
    const wildcardPlugin = makePlugin({
      permissions: {
        hostActions: ["plugin.invoke"],
        execNodes: [],
        execCommands: [],
        httpDomains: [],
        externalLinkDomains: [],
      },
    });
    await executePluginHostAction(
      "plugin.invoke",
      { actionId: "run_deploy", args: { env: "staging" }, approvalId: "appr_123" },
      {
        hubUrl: "http://127.0.0.1:8787",
        plugin: wildcardPlugin,
        onInvokePluginAction: invokeSpy,
      },
    );
    expect(invokeSpy).toHaveBeenLastCalledWith({
      actionId: "run_deploy",
      args: { env: "staging" },
      approvalId: "appr_123",
    });

    // Non-object args rejected
    await expect(
      executePluginHostAction(
        "plugin.invoke",
        { actionId: "run_deploy", args: ["bad"] },
        { hubUrl: "http://127.0.0.1:8787", plugin: wildcardPlugin, onInvokePluginAction: invokeSpy },
      ),
    ).rejects.toMatchObject({ name: "PluginHostError", code: "INVALID_PARAMS" });

    // Non-string arg value rejected
    await expect(
      executePluginHostAction(
        "plugin.invoke",
        { actionId: "run_deploy", args: { count: 42 } },
        { hubUrl: "http://127.0.0.1:8787", plugin: wildcardPlugin, onInvokePluginAction: invokeSpy },
      ),
    ).rejects.toMatchObject({ name: "PluginHostError", code: "INVALID_PARAMS" });

    // Empty approvalId rejected
    await expect(
      executePluginHostAction(
        "plugin.invoke",
        { actionId: "run_deploy", approvalId: "   " },
        { hubUrl: "http://127.0.0.1:8787", plugin: wildcardPlugin, onInvokePluginAction: invokeSpy },
      ),
    ).rejects.toMatchObject({ name: "PluginHostError", code: "INVALID_PARAMS" });
  });
});

describe("plugin routing, WS classification & workstreams.tab slot discovery", () => {
  it("round-trips workstreams canvas and generic plugin hash routes", () => {
    const wsCanvas = {
      kind: "plugin" as const,
      pluginId: "sprint-board",
      surfaceId: "main-grid",
      slot: "workstreams.tab",
    };
    const wsHash = routeToHash(wsCanvas);
    expect(wsHash).toBe("#/workstreams/canvas/sprint-board/main-grid");
    expect(hashToRoute(wsHash)).toEqual(wsCanvas);
    expect(routesEqual(wsCanvas, hashToRoute(wsHash)!)).toBe(true);

    const genericPlugin = {
      kind: "plugin" as const,
      pluginId: "metrics",
      surfaceId: "overview",
    };
    const genericHash = routeToHash(genericPlugin);
    expect(genericHash).toBe("#/plugins/metrics/overview");
    expect(hashToRoute(genericHash)).toEqual(genericPlugin);
    expect(routesEqual(wsCanvas, genericPlugin)).toBe(false);

    // Explicit native workstreams view stays native
    expect(hashToRoute("#/workstreams?view=native")).toEqual({ kind: "workstreams" });
  });

  it("classifies plugins_updated and plugin_snapshot_updated without polluting session ticks", () => {
    expect(classifyDurableWsEvent({ kind: "plugins_updated" })).toEqual({
      scopes: [],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });
    expect(classifyDurableWsEvent({ kind: "plugin_snapshot_updated" })).toEqual({
      scopes: [],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });
  });

  it("orders workstreams.tab surfaces by defaultOrder and resolves slotDefaults", () => {
    const pLate = makePlugin({
      id: "zeta",
      surfaces: [
        { id: "s2", title: "Late", slot: "workstreams.tab", entry: "s2.html", defaultOrder: 30 },
      ],
    });
    const pEarly = makePlugin({
      id: "alpha",
      slotDefaults: { "workstreams.tab": "s1" },
      surfaces: [
        { id: "s1", title: "Early Default", slot: "workstreams.tab", entry: "s1.html", defaultOrder: 5 },
      ],
    });
    const pInvalid = makePlugin({
      id: "broken",
      status: "invalid",
      enabled: false,
      surfaces: [
        { id: "bad", title: "Broken", slot: "workstreams.tab", entry: "bad.html", defaultOrder: 1 },
      ],
    });

    const discovered = getWorkstreamsTabSurfaces([pLate, pInvalid, pEarly]);
    expect(discovered.map((e) => `${e.plugin.id}:${e.surface.id}`)).toEqual([
      "alpha:s1",
      "zeta:s2",
    ]);

    const def = resolveDefaultWorkstreamsTabSurface([pLate, pEarly]);
    expect(def?.plugin.id).toBe("alpha");
    expect(def?.surface.id).toBe("s1");

    expect(resolveWorkstreamsNavRoute([pLate, pEarly])).toEqual({
      kind: "plugin",
      pluginId: "alpha",
      surfaceId: "s1",
      slot: "workstreams.tab",
    });
    expect(resolveWorkstreamsNavRoute([pLate, pEarly], { forceNative: true })).toEqual({
      kind: "workstreams",
    });
  });
});
