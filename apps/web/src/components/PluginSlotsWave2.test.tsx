// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CockpitSidebar } from "./layout/CockpitSidebar.js";
import { WorkstreamView } from "../views/WorkstreamView.js";
import { ConfirmProvider } from "./ConfirmDialog.js";
import { NousTooltipProvider } from "./ui/Tooltip.js";
import type { PluginSummaryItem, WorkstreamSummary } from "../lib/api.js";
import {
  getSidebarNavSurfaces,
  getWorkstreamSubtabSurfaces,
} from "../lib/plugin-store.js";
import { hashToRoute, routeToHash } from "../lib/app-routing.js";

function makePlugin(overrides: Partial<PluginSummaryItem> = {}): PluginSummaryItem {
  return {
    id: "metrics-deck",
    name: "Metrics Deck",
    version: "1.0.0",
    description: "Generic telemetry plugin",
    icon: null,
    status: "enabled",
    error: null,
    enabled: true,
    approved: true,
    permissionsHash: "abc123def456abc123def456abc123de",
    approvedPermissionsHash: "abc123def456abc123def456abc123de",
    permissions: {
      hostActions: ["nav.openSession", "ui.toast"],
      execNodes: [],
      execCommands: [],
      httpDomains: [],
      externalLinkDomains: [],
    },
    surfaces: [],
    dataSources: [],
    actions: [],
    config: {},
    slotDefaults: {},
    summaryBadges: [{ label: "Alerts", count: 5, tone: "warn" }],
    configSchema: null,
    installedAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

function makeWorkstreamSummary(overrides: Partial<WorkstreamSummary> = {}): WorkstreamSummary {
  const now = Date.now();
  return {
    id: "ws_wave2_test",
    title: "Plugin Wave 2 Workstream",
    status: "active",
    phase: "in_progress",
    coordinatorBotId: null,
    tags: ["plugins"],
    briefMd: "# Brief\nInitial scope",
    closureSummary: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    activeSessionCount: 0,
    totalSessionCount: 0,
    activeWorktreeCount: 0,
    docCount: 0,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Plugin System Wave 2 Frontend Extension Slots (workstream.subtab + sidebar.nav)", () => {
  it("orders workstream.subtab (enabled only) and sidebar.nav (enabled + pending_approval) by defaultOrder", () => {
    const plugins: PluginSummaryItem[] = [
      makePlugin({
        id: "zeta-plugin",
        name: "Zeta",
        surfaces: [
          { id: "sub-z", title: "Zeta Tab", slot: "workstream.subtab", entry: "ui/z.html", defaultOrder: 20 },
          { id: "nav-z", title: "Zeta Nav", slot: "sidebar.nav", entry: "ui/nz.html", defaultOrder: 30 },
        ],
      }),
      makePlugin({
        id: "alpha-plugin",
        name: "Alpha",
        surfaces: [
          { id: "sub-a", title: "Alpha Tab", slot: "workstream.subtab", entry: "ui/a.html", defaultOrder: 5 },
          { id: "nav-a", title: "Alpha Nav", slot: "sidebar.nav", entry: "ui/na.html", defaultOrder: 2 },
        ],
      }),
      makePlugin({
        id: "pending-plugin",
        name: "Pending",
        status: "pending_approval",
        enabled: false,
        approved: false,
        surfaces: [
          { id: "sub-p", title: "Pending Subtab", slot: "workstream.subtab", entry: "ui/p.html", defaultOrder: 1 },
          { id: "nav-p", title: "Pending Nav", slot: "sidebar.nav", entry: "ui/np.html", defaultOrder: 10 },
        ],
      }),
      makePlugin({
        id: "disabled-plugin",
        name: "Disabled",
        status: "disabled",
        enabled: false,
        approved: true,
        surfaces: [
          { id: "sub-d", title: "Disabled Subtab", slot: "workstream.subtab", entry: "ui/d.html", defaultOrder: 0 },
          { id: "nav-d", title: "Disabled Nav", slot: "sidebar.nav", entry: "ui/nd.html", defaultOrder: 0 },
        ],
      }),
    ];

    const subtabs = getWorkstreamSubtabSurfaces(plugins);
    expect(subtabs.map((e) => `${e.plugin.id}:${e.surface.id}`)).toEqual([
      "alpha-plugin:sub-a",
      "zeta-plugin:sub-z",
    ]);

    const navs = getSidebarNavSurfaces(plugins);
    expect(navs.map((e) => `${e.plugin.id}:${e.surface.id}`)).toEqual([
      "alpha-plugin:nav-a",
      "pending-plugin:nav-p",
      "zeta-plugin:nav-z",
    ]);
    expect(navs[1]?.isPendingApproval).toBe(true);
  });

  it("renders enabled workstream.subtab surfaces in WorkstreamView and propagates workstreamId into PluginCanvasHost iframe", async () => {
    const ws = makeWorkstreamSummary();
    const plugins: PluginSummaryItem[] = [
      makePlugin({
        id: "sprint-board",
        name: "Sprint Board",
        surfaces: [
          {
            id: "timeline",
            title: "Sprint Timeline",
            slot: "workstream.subtab",
            entry: "ui/timeline.html",
            defaultOrder: 5,
          },
        ],
      }),
      makePlugin({
        id: "unapproved-sub",
        name: "Unapproved Sub",
        status: "pending_approval",
        enabled: false,
        approved: false,
        surfaces: [
          {
            id: "hidden",
            title: "Hidden Tab",
            slot: "workstream.subtab",
            entry: "ui/hidden.html",
            defaultOrder: 1,
          },
        ],
      }),
    ];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes(`/api/v1/workstreams/${ws.id}`)) {
        return new Response(
          JSON.stringify({
            workstream: ws,
            docs: [],
            sessions: [],
            worktrees: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/v1/plugins/sprint-board/surfaces/timeline/bundle")) {
        return new Response(
          JSON.stringify({
            pluginId: "sprint-board",
            surfaceId: "timeline",
            slot: "workstream.subtab",
            title: "Sprint Timeline",
            entry: "ui/timeline.html",
            version: "1.0.0",
            permissionsHash: plugins[0]!.permissionsHash,
            externalLinkDomains: [],
            html: "<div id='sprint-root'>Timeline Body</div>",
            sha256: "timeline-sha-1",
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

    render(
      <NousTooltipProvider>
        <ConfirmProvider>
          <WorkstreamView
            hubUrl="http://127.0.0.1:8787"
            workstreamId={ws.id}
            workstreamSummary={ws}
            bots={[]}
            nodes={[]}
            projects={[]}
            theme="light"
            pluginsOverride={plugins}
            onOpenSession={vi.fn()}
            onOpenBot={vi.fn()}
            onOpenProject={vi.fn()}
            onDeleted={vi.fn()}
            onRefresh={vi.fn()}
          />
        </ConfirmProvider>
      </NousTooltipProvider>,
    );

    const subtabTrigger = await screen.findByTestId("workstream-plugin-subtab-sprint-board-timeline");
    expect(subtabTrigger.textContent).toContain("Sprint Timeline");
    expect(screen.queryByTestId("workstream-plugin-subtab-unapproved-sub-hidden")).toBeNull();

    fireEvent.mouseDown(subtabTrigger);
    fireEvent.click(subtabTrigger);

    const stage = await screen.findByTestId("workstream-plugin-subtab-stage");
    expect(stage).toBeTruthy();

    const host = screen.getByTestId("plugin-canvas-host");
    expect(host.getAttribute("data-slot")).toBe("workstream.subtab");
    expect(host.getAttribute("data-compact-chrome")).toBe("true");
    // Must NOT duplicate the top-level Workstreams slot switcher inside a Workstream sub-tab
    expect(screen.queryByTestId("workstreams-slot-switcher")).toBeNull();

    const iframe = (await screen.findByTestId("plugin-canvas-iframe")) as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    const srcDoc = iframe.getAttribute("srcdoc") ?? "";
    expect(srcDoc).toContain("Timeline Body");
    expect(srcDoc).toContain(`"workstreamId":"${ws.id}"`);
    expect(srcDoc).toContain(`"slot":"workstream.subtab"`);
  });

  it("renders sidebar.nav plugin surfaces with badges/pending indicator and routes to #/plugins/:pluginId/:surfaceId", () => {
    const onNavigate = vi.fn();
    const plugins: PluginSummaryItem[] = [
      makePlugin({
        id: "ops-radar",
        name: "Ops Radar",
        summaryBadges: [{ label: "Incidents", count: 7, tone: "danger" }],
        surfaces: [
          {
            id: "overview",
            title: "Ops Overview",
            slot: "sidebar.nav",
            entry: "ui/overview.html",
            defaultOrder: 1,
          },
        ],
      }),
      makePlugin({
        id: "draft-tool",
        name: "Draft Tool",
        status: "pending_approval",
        enabled: false,
        approved: false,
        summaryBadges: [],
        surfaces: [
          {
            id: "panel",
            title: "Draft Panel",
            slot: "sidebar.nav",
            entry: "ui/panel.html",
            defaultOrder: 2,
          },
        ],
      }),
    ];

    render(
      <NousTooltipProvider>
        <CockpitSidebar
          hubUrl="http://127.0.0.1:8787"
          activeProfile="home"
          switchingHub={false}
          hubSwitcherOpen={false}
          onHubSwitcherOpenChange={vi.fn()}
          localProfiles={[]}
          savedHubs={[]}
          isMacOverlay={false}
          isMobileViewport={false}
          resolvedTheme="light"
          route={{ kind: "inbox" }}
          lastBotSubTab="chats"
          activeSession={null}
          effectiveHighlightedSection={null}
          activeWorkstreams={[]}
          archivedWorkstreams={[]}
          nonArchivedSessions={[]}
          foldedNonArchivedChains={[]}
          tempSessionChains={[]}
          bots={[]}
          projects={[]}
          nodes={[]}
          nodeById={new Map()}
          botById={new Map()}
          inboxBadgeCount={0}
          pendingTakeoverCount={0}
          pendingApprovalsByWorkstreamId={new Map()}
          pendingApprovalSessionIds={new Set()}
          totalWorkstreamPendingApprovals={0}
          wsConnected={true}
          onlineNodes={1}
          renamingSessionId={null}
          renameDraft=""
          onChangeRenameDraft={vi.fn()}
          onStartRename={vi.fn()}
          onCancelRename={vi.fn()}
          onCommitRename={vi.fn()}
          onTogglePinSession={vi.fn()}
          onArchiveSession={vi.fn()}
          onDeleteSession={vi.fn()}
          onNavigate={onNavigate}
          onToggleTheme={vi.fn()}
          onHideSidebar={vi.fn()}
          onCloseMobileDrawer={vi.fn()}
          onOpenCmdk={vi.fn()}
          onOpenCreateWorkstream={vi.fn()}
          onOpenCreateBot={vi.fn()}
          onOpenCreateProject={vi.fn()}
          onCreateSessionForBot={vi.fn()}
          onConnectLocalProfile={vi.fn()}
          onConnectSavedHub={vi.fn()}
          onDisconnect={vi.fn()}
          pluginsOverride={plugins}
        />
      </NousTooltipProvider>,
    );

    expect(screen.getByTestId("sidebar-nav-plugins-section")).toBeTruthy();

    const enabledBtn = screen.getByTestId("sidebar-nav-plugin-ops-radar-overview");
    expect(enabledBtn.textContent).toContain("Ops Overview");
    expect(screen.getByTestId("sidebar-nav-plugin-badge-ops-radar-0").textContent).toBe("7");

    const pendingBtn = screen.getByTestId("sidebar-nav-plugin-draft-tool-panel");
    expect(pendingBtn.textContent).toContain("Draft Panel");
    expect(screen.getByTestId("sidebar-nav-plugin-pending-draft-tool-panel")).toBeTruthy();

    fireEvent.click(enabledBtn);
    expect(onNavigate).toHaveBeenCalledWith({
      kind: "plugin",
      pluginId: "ops-radar",
      surfaceId: "overview",
      slot: "sidebar.nav",
    });

    // Confirm canonical hash round-trip for sidebar.nav plugin routes
    const hash = routeToHash({
      kind: "plugin",
      pluginId: "ops-radar",
      surfaceId: "overview",
      slot: "sidebar.nav",
    });
    expect(hash).toBe("#/plugins/ops-radar/overview");
    expect(hashToRoute(hash)).toEqual({
      kind: "plugin",
      pluginId: "ops-radar",
      surfaceId: "overview",
    });
  });
});
