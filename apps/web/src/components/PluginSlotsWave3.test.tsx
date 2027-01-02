// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PluginCanvasHost } from "./PluginCanvasHost.js";
import { RightInspector } from "./RightInspector.js";
import { NeedsYouView } from "../views/NeedsYouView.js";
import { NousTooltipProvider } from "./ui/Tooltip.js";
import {
  dispatchPluginApprovalResolvedWsEvent,
  getHomeWidgetSurfaces,
  getInspectorPaneSurfaces,
} from "../lib/plugin-store.js";
import { PLUGIN_RPC_PROTOCOL, type PluginRpcResponseMessage } from "../lib/plugin-bridge.js";
import type {
  BotSummary,
  InboxPayload,
  NodeSummary,
  PluginSummaryItem,
  SessionSummary,
} from "../lib/api.js";

function makePlugin(overrides: Partial<PluginSummaryItem> = {}): PluginSummaryItem {
  return {
    id: "ops-suite",
    name: "Ops Suite",
    version: "1.2.0",
    description: "Generic Wave 3 test plugin",
    icon: null,
    status: "enabled",
    error: null,
    enabled: true,
    approved: true,
    permissionsHash: "11223344556677881122334455667788",
    approvedPermissionsHash: "11223344556677881122334455667788",
    permissions: {
      hostActions: ["plugin.invoke", "ui.toast", "nav.openWorkstream"],
      execNodes: [],
      execCommands: [],
      httpDomains: [],
      externalLinkDomains: [],
    },
    surfaces: [
      {
        id: "main",
        title: "Ops Canvas",
        slot: "workstreams.tab",
        entry: "ui/main.html",
        defaultOrder: 10,
      },
    ],
    dataSources: [],
    actions: [
      {
        id: "ping_check",
        label: "Ping Health",
        level: "L1",
        kind: "command",
        command: "echo",
        args: ["ok"],
        target: { scope: "hub" },
      },
      {
        id: "deploy_release",
        label: "Deploy Release",
        level: "L2",
        kind: "command",
        command: "deploy",
        args: ["prod"],
        target: { scope: "hub" },
        confirmPrompt: "Confirm deploying release v2.0 to production?",
      },
    ],
    config: {},
    slotDefaults: {},
    summaryBadges: [{ label: "Ready", count: 2, tone: "ok" }],
    configSchema: null,
    installedAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_1",
    slug: "dev-bot",
    name: "DevBot",
    defaultNodeId: "node_1",
    defaultProvider: "codex",
    defaultModel: "gpt-5",
    defaultEffort: "high",
    permissionPolicy: "L1",
    homeDir: "/workspace/dev",
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_1",
    name: "workstation-1",
    platform: "linux",
    arch: "x64",
    status: "online",
    lastHeartbeat: 1_750_000_000_000,
    capabilities: {
      acpProviders: ["codex"],
      herdrCore: true,
      agentBrowser: true,
      osSandbox: "none",
      cow: "none",
    },
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_wave3_1",
    botId: "bot_1",
    nodeId: "node_1",
    workstreamId: "ws_propagated_99",
    title: "Wave 3 Inspector Session",
    provider: "codex",
    model: "gpt-5",
    effort: "high",
    generation: 1,
    status: "idle",
    turnCount: 2,
    totalInputTokens: 1000,
    totalCachedTokens: 0,
    totalOutputTokens: 200,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_060_000,
    ...overrides,
  };
}

function extractChannelTokenFromSrcDoc(srcDoc: string): string {
  const m = /var CHANNEL_TOKEN = "([a-f0-9]+)";/.exec(srcDoc);
  if (!m?.[1]) {
    throw new Error("Could not extract CHANNEL_TOKEN from iframe srcdoc");
  }
  return m[1];
}

function attachMockIframeWindow(iframe: HTMLIFrameElement): {
  fakeWin: MessageEventSource;
  responses: PluginRpcResponseMessage[];
} {
  const responses: PluginRpcResponseMessage[] = [];
  const fakeWin = {
    postMessage: vi.fn((msg: unknown) => {
      const m = msg as PluginRpcResponseMessage;
      if (m && m.protocol === PLUGIN_RPC_PROTOCOL && m.kind === "rpc_response") {
        responses.push(m);
      }
    }),
  } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", {
    configurable: true,
    get: () => fakeWin,
  });
  return { fakeWin, responses };
}

async function flushReactPassiveEffects(): Promise<void> {
  // Ensure React passive useEffect hooks (e.g. window.addEventListener("message")) have committed
  // after MutationObserver-based findByTestId resolves under heavy parallel test load.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Plugin System Wave 3: plugin.invoke (L1 + L2 approval) & home.widget + inspector.pane slots", () => {
  it("executes L1 plugin.invoke via PostMessage RPC and returns result directly without approval banner", async () => {
    const plugin = makePlugin();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/surfaces/main/bundle")) {
        return new Response(
          JSON.stringify({
            pluginId: plugin.id,
            surfaceId: "main",
            slot: "workstreams.tab",
            title: "Ops Canvas",
            entry: "ui/main.html",
            version: plugin.version,
            permissionsHash: plugin.permissionsHash,
            externalLinkDomains: [],
            html: "<div id='ops-root'>Ready</div>",
            sha256: "sha-l1-1",
            fetchedAt: Date.now(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/actions/ping_check")) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: "ok",
            pluginId: plugin.id,
            actionId: "ping_check",
            level: "L1",
            payload: { pong: true },
            durationMs: 14,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    render(
      <NousTooltipProvider>
        <PluginCanvasHost
          hubUrl="http://127.0.0.1:8787"
          pluginId={plugin.id}
          surfaceId="main"
          slot="workstreams.tab"
          pluginsOverride={[plugin]}
        />
      </NousTooltipProvider>,
    );

    const iframe = (await screen.findByTestId("plugin-canvas-iframe")) as HTMLIFrameElement;
    await flushReactPassiveEffects();
    const token = extractChannelTokenFromSrcDoc(iframe.getAttribute("srcdoc") ?? "");
    const { fakeWin, responses } = attachMockIframeWindow(iframe);

    window.dispatchEvent(
      new MessageEvent("message", {
        source: fakeWin,
        data: {
          protocol: PLUGIN_RPC_PROTOCOL,
          kind: "rpc_request",
          channelToken: token,
          reqId: "req_l1_1",
          method: "action",
          params: {
            name: "plugin.invoke",
            payload: { actionId: "ping_check", args: { target: "hub" } },
          },
        },
      }),
    );

    await waitFor(() => {
      expect(responses).toHaveLength(1);
    });
    expect(responses[0]).toMatchObject({
      reqId: "req_l1_1",
      ok: true,
      result: {
        ok: true,
        status: "ok",
        pluginId: "ops-suite",
        actionId: "ping_check",
        level: "L1",
        payload: { pong: true },
      },
    });
    expect(screen.queryByTestId("plugin-l2-approval-banner")).toBeNull();
  });

  it("handles L2 pending_approval in-host Approve & Run, Deny, and external WS approval_res cleanly without double-execution", async () => {
    const plugin = makePlugin();
    const onNavigateNeedsYou = vi.fn();
    let deployExecCount = 0;
    const resolveCalls: Array<{ approvalId: string; body: Record<string, unknown> }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/surfaces/main/bundle")) {
        return new Response(
          JSON.stringify({
            pluginId: plugin.id,
            surfaceId: "main",
            slot: "workstreams.tab",
            title: "Ops Canvas",
            entry: "ui/main.html",
            version: plugin.version,
            permissionsHash: plugin.permissionsHash,
            externalLinkDomains: [],
            html: "<div id='ops-root'>L2 Ready</div>",
            sha256: "sha-l2-1",
            fetchedAt: Date.now(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/actions/deploy_release")) {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (!body.approvalId) {
          const idNum = deployExecCount + resolveCalls.length + 1;
          return new Response(
            JSON.stringify({
              ok: false,
              status: "pending_approval",
              pluginId: plugin.id,
              actionId: "deploy_release",
              level: "L2",
              approvalId: `appr_l2_${idNum}`,
              confirmPrompt: "Confirm deploying release v2.0 to production?",
            }),
            { status: 202, headers: { "Content-Type": "application/json" } },
          );
        }
        deployExecCount += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            status: "ok",
            pluginId: plugin.id,
            actionId: "deploy_release",
            level: "L2",
            approvalId: body.approvalId,
            payload: { deployed: true, execCount: deployExecCount },
            durationMs: 25,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const resolveMatch = /\/api\/v1\/approvals\/([^/]+)\/resolve/.exec(url);
      if (resolveMatch?.[1]) {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        resolveCalls.push({ approvalId: resolveMatch[1], body });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    render(
      <NousTooltipProvider>
        <PluginCanvasHost
          hubUrl="http://127.0.0.1:8787"
          pluginId={plugin.id}
          surfaceId="main"
          slot="workstreams.tab"
          hideHeader
          pluginsOverride={[plugin]}
          onNavigateNeedsYou={onNavigateNeedsYou}
        />
      </NousTooltipProvider>,
    );

    const iframe = (await screen.findByTestId("plugin-canvas-iframe")) as HTMLIFrameElement;
    await flushReactPassiveEffects();
    const token = extractChannelTokenFromSrcDoc(iframe.getAttribute("srcdoc") ?? "");
    const { fakeWin, responses } = attachMockIframeWindow(iframe);

    // 1) Approve & Run in-host (even with hideHeader=true, banner MUST appear!)
    window.dispatchEvent(
      new MessageEvent("message", {
        source: fakeWin,
        data: {
          protocol: PLUGIN_RPC_PROTOCOL,
          kind: "rpc_request",
          channelToken: token,
          reqId: "req_l2_approve",
          method: "action",
          params: {
            name: "plugin.invoke",
            payload: { actionId: "deploy_release", args: { tag: "v2.0" } },
          },
        },
      }),
    );

    const banner1 = await screen.findByTestId("plugin-l2-approval-banner");
    expect(banner1.textContent).toContain("Deploy Release");
    expect(banner1.textContent).toContain("Confirm deploying release v2.0 to production?");

    // Needs You jump button works
    fireEvent.click(screen.getByTestId("plugin-l2-open-needs-you-btn"));
    expect(onNavigateNeedsYou).toHaveBeenCalledTimes(1);

    // Click Approve & Run and also simulate concurrent WS echo — must execute ONCE
    fireEvent.click(screen.getByTestId("plugin-l2-approve-btn"));
    dispatchPluginApprovalResolvedWsEvent({
      approvalId: "appr_l2_1",
      sessionId: "plugin:ops-suite",
      pluginId: "ops-suite",
      actionId: "deploy_release",
      decision: "allow_once",
      source: "plugin",
    });

    await waitFor(() => {
      expect(responses.find((r) => r.reqId === "req_l2_approve")).toBeTruthy();
    });
    expect(deployExecCount).toBe(1);
    expect(resolveCalls[0]).toEqual({
      approvalId: "appr_l2_1",
      body: { decision: "allow_once", resolvedBy: "owner-plugin-host" },
    });
    expect(responses.find((r) => r.reqId === "req_l2_approve")).toMatchObject({
      ok: true,
      result: { ok: true, status: "ok", payload: { deployed: true, execCount: 1 } },
    });
    await waitFor(() => {
      expect(screen.queryByTestId("plugin-l2-approval-banner")).toBeNull();
    });

    // 2) Deny in-host resolves cleanly with rejected error and does NOT re-invoke action
    window.dispatchEvent(
      new MessageEvent("message", {
        source: fakeWin,
        data: {
          protocol: PLUGIN_RPC_PROTOCOL,
          kind: "rpc_request",
          channelToken: token,
          reqId: "req_l2_deny",
          method: "action",
          params: {
            name: "plugin.invoke",
            payload: { actionId: "deploy_release" },
          },
        },
      }),
    );

    await screen.findByTestId("plugin-l2-approval-banner");
    fireEvent.click(screen.getByTestId("plugin-l2-deny-btn"));

    await waitFor(() => {
      expect(responses.find((r) => r.reqId === "req_l2_deny")).toBeTruthy();
    });
    expect(deployExecCount).toBe(1);
    expect(responses.find((r) => r.reqId === "req_l2_deny")).toMatchObject({
      ok: true,
      result: {
        ok: false,
        status: "error",
        level: "L2",
        error: "Action rejected by owner",
      },
    });

    // 3) External WS approval_res from Needs You completes waiting RPC automatically
    window.dispatchEvent(
      new MessageEvent("message", {
        source: fakeWin,
        data: {
          protocol: PLUGIN_RPC_PROTOCOL,
          kind: "rpc_request",
          channelToken: token,
          reqId: "req_l2_external_ws",
          method: "action",
          params: {
            name: "plugin.invoke",
            payload: { actionId: "deploy_release", args: { tag: "v2.1" } },
          },
        },
      }),
    );

    const banner3 = await screen.findByTestId("plugin-l2-approval-banner");
    const externalApprovalId = banner3.getAttribute("data-approval-id")!;
    expect(externalApprovalId).toBeTruthy();

    dispatchPluginApprovalResolvedWsEvent({
      approvalId: externalApprovalId,
      sessionId: "plugin:ops-suite",
      pluginId: "ops-suite",
      actionId: "deploy_release",
      decision: "allow_once",
      resolvedBy: "owner-cockpit",
      source: "plugin",
    });

    await waitFor(() => {
      expect(responses.find((r) => r.reqId === "req_l2_external_ws")).toBeTruthy();
    });
    expect(deployExecCount).toBe(2);
    expect(responses.find((r) => r.reqId === "req_l2_external_ws")).toMatchObject({
      ok: true,
      result: { ok: true, status: "ok", payload: { deployed: true, execCount: 2 } },
    });
  });

  it("renders enabled home.widget surfaces ordered by defaultOrder in NeedsYouView with collapse toggle, open-full callback, and plugin approval badge", async () => {
    const plugins: PluginSummaryItem[] = [
      makePlugin({
        id: "zeta-widget",
        name: "Zeta Widget",
        surfaces: [
          { id: "summary", title: "Zeta Summary", slot: "home.widget", entry: "ui/z.html", defaultOrder: 20 },
        ],
      }),
      makePlugin({
        id: "alpha-widget",
        name: "Alpha Widget",
        surfaces: [
          { id: "pulse", title: "Alpha Pulse", slot: "home.widget", entry: "ui/a.html", defaultOrder: 5 },
        ],
      }),
      makePlugin({
        id: "pending-widget",
        name: "Pending Widget",
        status: "pending_approval",
        enabled: false,
        approved: false,
        surfaces: [
          { id: "hidden", title: "Hidden Widget", slot: "home.widget", entry: "ui/p.html", defaultOrder: 1 },
        ],
      }),
    ];

    expect(getHomeWidgetSurfaces(plugins).map((e) => `${e.plugin.id}:${e.surface.id}`)).toEqual([
      "alpha-widget:pulse",
      "zeta-widget:summary",
    ]);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/surfaces/pulse/bundle")) {
        return new Response(
          JSON.stringify({
            pluginId: "alpha-widget",
            surfaceId: "pulse",
            slot: "home.widget",
            title: "Alpha Pulse",
            entry: "ui/a.html",
            version: "1.2.0",
            permissionsHash: plugins[1]!.permissionsHash,
            externalLinkDomains: [],
            html: "<div id='alpha-w'>Alpha Body</div>",
            sha256: "sha-alpha-w",
            fetchedAt: Date.now(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/surfaces/summary/bundle")) {
        return new Response(
          JSON.stringify({
            pluginId: "zeta-widget",
            surfaceId: "summary",
            slot: "home.widget",
            title: "Zeta Summary",
            entry: "ui/z.html",
            version: "1.2.0",
            permissionsHash: plugins[0]!.permissionsHash,
            externalLinkDomains: [],
            html: "<div id='zeta-w'>Zeta Body</div>",
            sha256: "sha-zeta-w",
            fetchedAt: Date.now(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const onOpenPluginSurface = vi.fn();
    const inbox: InboxPayload = {
      generatedAt: 1_750_000_200_000,
      pendingApprovals: [
        {
          approvalId: "appr_plugin_1",
          sessionId: "plugin:ops-suite",
          botId: "plugin",
          nodeId: "hub",
          sessionTitle: "Ops Suite",
          toolName: "plugin:ops-suite/deploy_release",
          summary: "Deploy release v2.0",
          riskTier: "hard_l2",
          denyAllowSession: true,
          level: "L2",
          source: "plugin",
          createdAt: 1_750_000_100_000,
        },
      ],
      pendingDecisions: [],
      pendingTakeovers: [],
      pendingDrafts: [],
      pendingTerminalAttention: [],
      offlineNodes: [],
      failedJobs: [],
      totalCount: 1,
    };

    render(
      <NousTooltipProvider>
        <NeedsYouView
          hubUrl="http://127.0.0.1:8787"
          inbox={inbox}
          bots={[makeBot()]}
          nodes={[makeNode()]}
          sessions={[]}
          pluginsOverride={plugins}
          onOpenSession={vi.fn()}
          onOpenNodes={vi.fn()}
          onOpenPluginSurface={onOpenPluginSurface}
          onRefresh={vi.fn()}
        />
      </NousTooltipProvider>,
    );

    // Plugin approval card shows Plugin badge and omits broken "进入会话" button
    expect(screen.getByTestId("needs-you-plugin-badge").textContent).toBe("Plugin");
    expect(screen.queryByText("进入会话")).toBeNull();

    // Enabled home.widget cards rendered in defaultOrder; pending_approval omitted
    const section = screen.getByTestId("home-widgets-section");
    const cards = Array.from(section.querySelectorAll<HTMLElement>("[data-testid^='home-widget-card-']"));
    expect(cards.map((el) => el.getAttribute("data-testid"))).toEqual([
      "home-widget-card-alpha-widget-pulse",
      "home-widget-card-zeta-widget-summary",
    ]);
    expect(screen.queryByTestId("home-widget-card-pending-widget-hidden")).toBeNull();

    // Collapse / expand toggle updates data-collapsed and aria-expanded
    const alphaCard = screen.getByTestId("home-widget-card-alpha-widget-pulse");
    const toggleBtn = screen.getByTestId("home-widget-toggle-alpha-widget-pulse");
    expect(alphaCard.getAttribute("data-collapsed")).toBe("false");
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(toggleBtn);
    expect(alphaCard.getAttribute("data-collapsed")).toBe("true");
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggleBtn);
    expect(alphaCard.getAttribute("data-collapsed")).toBe("false");

    // Open Full Canvas button invokes callback
    fireEvent.click(screen.getByTestId("home-widget-open-full-alpha-widget-pulse"));
    expect(onOpenPluginSurface).toHaveBeenCalledWith("alpha-widget", "pulse", "home.widget");

    // Sandboxed iframe mounted with data-slot="home.widget" and strict allow-scripts
    const hosts = screen.getAllByTestId("plugin-canvas-host");
    expect(hosts[0]?.getAttribute("data-slot")).toBe("home.widget");
    const iframes = (await screen.findAllByTestId("plugin-canvas-iframe")) as HTMLIFrameElement[];
    expect(iframes.length).toBe(2);
    expect(iframes[0]?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframes[0]?.getAttribute("sandbox")).not.toContain("allow-same-origin");
  });

  it("renders enabled inspector.pane tabs ordered by defaultOrder in RightInspector and propagates session.workstreamId", async () => {
    const plugins: PluginSummaryItem[] = [
      makePlugin({
        id: "zeta-inspector",
        name: "Zeta Inspector",
        surfaces: [
          { id: "trace", title: "Zeta Trace", slot: "inspector.pane", entry: "ui/zt.html", defaultOrder: 30 },
        ],
      }),
      makePlugin({
        id: "alpha-inspector",
        name: "Alpha Inspector",
        surfaces: [
          { id: "context", title: "Alpha Context", slot: "inspector.pane", entry: "ui/ac.html", defaultOrder: 5 },
        ],
      }),
      makePlugin({
        id: "disabled-inspector",
        name: "Disabled Inspector",
        status: "disabled",
        enabled: false,
        surfaces: [
          { id: "off", title: "Off Pane", slot: "inspector.pane", entry: "ui/off.html", defaultOrder: 1 },
        ],
      }),
    ];

    expect(getInspectorPaneSurfaces(plugins).map((e) => `${e.plugin.id}:${e.surface.id}`)).toEqual([
      "alpha-inspector:context",
      "zeta-inspector:trace",
    ]);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/surfaces/context/bundle")) {
        return new Response(
          JSON.stringify({
            pluginId: "alpha-inspector",
            surfaceId: "context",
            slot: "inspector.pane",
            title: "Alpha Context",
            entry: "ui/ac.html",
            version: "1.2.0",
            permissionsHash: plugins[1]!.permissionsHash,
            externalLinkDomains: [],
            html: "<div id='inspector-plug'>Inspector Context Body</div>",
            sha256: "sha-insp-1",
            fetchedAt: Date.now(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ deliverables: [], sidechats: [], ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const onChangeTab = vi.fn();
    const session = makeSession({ workstreamId: "ws_propagated_99" });

    render(
      <NousTooltipProvider>
        <RightInspector
          hubUrl="http://127.0.0.1:8787"
          theme="light"
          tab="info"
          onChangeTab={onChangeTab}
          maximized={false}
          onToggleMaximize={vi.fn()}
          onClose={vi.fn()}
          session={session}
          bot={makeBot()}
          node={makeNode()}
          nodes={[makeNode()]}
          bots={[makeBot()]}
          childSessions={[]}
          activeChildSessionId={null}
          onSelectChildSession={vi.fn()}
          onPromoteChildToMain={vi.fn()}
          onEditBotKnowledge={vi.fn()}
          onRefresh={vi.fn()}
          pluginsOverride={plugins}
        />
      </NousTooltipProvider>,
    );

    const tablist = screen.getByTestId("inspector-tablist");
    const pluginTabButtons = Array.from(
      tablist.querySelectorAll<HTMLElement>("[data-testid^='inspector-tab-plugin-']"),
    );
    expect(pluginTabButtons.map((b) => b.getAttribute("data-testid"))).toEqual([
      "inspector-tab-plugin-alpha-inspector-context",
      "inspector-tab-plugin-zeta-inspector-trace",
    ]);
    expect(screen.queryByTestId("inspector-tab-plugin-disabled-inspector-off")).toBeNull();

    // Switch to Alpha Context plugin tab
    fireEvent.click(screen.getByTestId("inspector-tab-plugin-alpha-inspector-context"));
    expect(onChangeTab).toHaveBeenCalledWith("plugin:alpha-inspector:context");

    const stage = await screen.findByTestId("inspector-plugin-pane-stage");
    expect(stage).toBeTruthy();

    const host = screen.getByTestId("plugin-canvas-host");
    expect(host.getAttribute("data-slot")).toBe("inspector.pane");
    expect(host.getAttribute("data-compact-chrome")).toBe("true");

    const iframe = (await screen.findByTestId("plugin-canvas-iframe")) as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    const srcDoc = iframe.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("Inspector Context Body");
    expect(srcDoc).toContain(`"workstreamId":"ws_propagated_99"`);
    expect(srcDoc).toContain(`"slot":"inspector.pane"`);
  });
});
