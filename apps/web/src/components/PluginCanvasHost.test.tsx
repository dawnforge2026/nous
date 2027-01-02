// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PluginCanvasHost } from "./PluginCanvasHost.js";
import { WorkstreamsSlotSwitcher } from "../views/workstream/WorkstreamsSlotSwitcher.js";
import { PluginsSettingsSection } from "../views/settings/PluginsSettingsSection.js";
import { NousTooltipProvider } from "./ui/Tooltip.js";
import type { PluginSummaryItem } from "../lib/api.js";
import { getWorkstreamsTabSurfaces } from "../lib/plugin-store.js";

function makePluginFixture(overrides: Partial<PluginSummaryItem> = {}): PluginSummaryItem {
  return {
    id: "kanban-pro",
    name: "Kanban Pro",
    version: "0.2.0",
    description: "Custom multi-lane board",
    icon: null,
    status: "enabled",
    error: null,
    enabled: true,
    approved: true,
    permissionsHash: "fedcba9876543210fedcba9876543210",
    approvedPermissionsHash: "fedcba9876543210fedcba9876543210",
    permissions: {
      hostActions: ["nav.openWorkstream", "ui.toast"],
      execNodes: ["node-1"],
      execCommands: ["git"],
      httpDomains: ["api.example.com"],
      externalLinkDomains: ["github.com"],
    },
    surfaces: [
      {
        id: "board",
        title: "Kanban Canvas",
        slot: "workstreams.tab",
        entry: "index.html",
        defaultOrder: 1,
        allowSetAsSlotDefault: true,
      },
    ],
    dataSources: [
      {
        id: "live_ws",
        kind: "nous_query",
        query: "workstreams.active_with_sessions",
      },
    ],
    actions: [],
    config: {},
    slotDefaults: {},
    summaryBadges: [{ label: "Active", count: 4, tone: "accent" }],
    configSchema: null,
    installedAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PluginCanvasHost & Workstreams slot UI", () => {
  it("renders permission audit card for pending_approval and submits permissionsHash on Approve & Enable", async () => {
    const pendingPlugin = makePluginFixture({
      status: "pending_approval",
      enabled: false,
      approved: false,
      approvedPermissionsHash: null,
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          plugin: { ...pendingPlugin, status: "enabled", enabled: true, approved: true },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    render(
      <NousTooltipProvider>
        <PluginCanvasHost
          hubUrl="http://127.0.0.1:8787"
          pluginId="kanban-pro"
          surfaceId="board"
          slot="workstreams.tab"
          pluginsOverride={[pendingPlugin]}
          onNavigateWorkstreamsNative={vi.fn()}
        />
      </NousTooltipProvider>,
    );

    expect(screen.getByTestId("plugin-approval-card")).toBeTruthy();
    expect(screen.getByTestId("plugin-permissions-hash").textContent).toContain("fedcba9876543210");
    expect(screen.getByText("nav.openWorkstream")).toBeTruthy();
    expect(screen.getByText("api.example.com")).toBeTruthy();

    fireEvent.click(screen.getByTestId("plugin-approve-enable-btn"));

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        "http://127.0.0.1:8787/api/v1/plugins/kanban-pro/approve",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            enable: true,
            permissionsHash: pendingPlugin.permissionsHash,
          }),
        }),
      );
    });
  });

  it("renders enabled plugin inside strict sandbox='allow-scripts' iframe without allow-same-origin", async () => {
    const enabledPlugin = makePluginFixture();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/surfaces/board/bundle")) {
        return new Response(
          JSON.stringify({
            pluginId: "kanban-pro",
            surfaceId: "board",
            slot: "workstreams.tab",
            title: "Kanban Canvas",
            entry: "index.html",
            version: "0.2.0",
            permissionsHash: enabledPlugin.permissionsHash,
            externalLinkDomains: ["github.com"],
            html: "<div id='board-root'>Hello Plugin</div>",
            sha256: "deadbeef1234",
            fetchedAt: Date.now(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, plugin: enabledPlugin }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    render(
      <NousTooltipProvider>
        <PluginCanvasHost
          hubUrl="http://127.0.0.1:8787"
          pluginId="kanban-pro"
          surfaceId="board"
          slot="workstreams.tab"
          pluginsOverride={[enabledPlugin]}
          onNavigateWorkstreamsNative={vi.fn()}
        />
      </NousTooltipProvider>,
    );

    const iframe = (await screen.findByTestId("plugin-canvas-iframe")) as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe.getAttribute("srcdoc")).toContain("default-src 'none'");
    expect(iframe.getAttribute("srcdoc")).toContain("Hello Plugin");
    expect(screen.getByTestId("plugin-sandbox-shield")).toBeTruthy();
    expect(screen.getByTestId("plugin-set-default-btn")).toBeTruthy();
  });

  it("renders disabled and invalid lifecycle states cleanly", () => {
    const disabledPlugin = makePluginFixture({ status: "disabled", enabled: false });
    const { rerender } = render(
      <NousTooltipProvider>
        <PluginCanvasHost
          hubUrl="http://127.0.0.1:8787"
          pluginId="kanban-pro"
          surfaceId="board"
          pluginsOverride={[disabledPlugin]}
        />
      </NousTooltipProvider>,
    );
    expect(screen.getByTestId("plugin-disabled-state")).toBeTruthy();
    expect(screen.getByTestId("plugin-enable-btn")).toBeTruthy();

    const invalidPlugin = makePluginFixture({
      status: "invalid",
      enabled: false,
      approved: false,
      error: "Invalid JSON at line 4",
    });
    rerender(
      <NousTooltipProvider>
        <PluginCanvasHost
          hubUrl="http://127.0.0.1:8787"
          pluginId="kanban-pro"
          surfaceId="board"
          pluginsOverride={[invalidPlugin]}
        />
      </NousTooltipProvider>,
    );
    expect(screen.getByTestId("plugin-invalid-state")).toBeTruthy();
    expect(screen.getByTestId("plugin-invalid-error").textContent).toContain("Invalid JSON at line 4");
  });

  it("switches between Native Workstreams Board and plugin surfaces in WorkstreamsSlotSwitcher", () => {
    const plugins = [makePluginFixture()];
    const surfaces = getWorkstreamsTabSurfaces(plugins);
    const onNative = vi.fn();
    const onRecipes = vi.fn();
    const onPlugin = vi.fn();

    render(
      <WorkstreamsSlotSwitcher
        activeView="native"
        surfaces={surfaces}
        onSelectNative={onNative}
        onSelectRecipes={onRecipes}
        onSelectPluginSurface={onPlugin}
      />,
    );

    fireEvent.click(screen.getByTestId("workstreams-slot-tab-kanban-pro-board"));
    expect(onPlugin).toHaveBeenCalledWith("kanban-pro", "board");

    fireEvent.click(screen.getByTestId("workstreams-slot-tab-recipes"));
    expect(onRecipes).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("workstreams-slot-tab-native"));
    expect(onNative).toHaveBeenCalledTimes(1);
  });

  it("renders PluginsSettingsSection with discovered plugins and open-surface actions", () => {
    const onOpenSurface = vi.fn();
    render(
      <PluginsSettingsSection
        hubUrl="http://127.0.0.1:8787"
        pluginsOverride={[
          makePluginFixture(),
          makePluginFixture({
            id: "broken-plug",
            name: "Broken Plug",
            status: "invalid",
            enabled: false,
            error: "Missing entry file",
            surfaces: [],
          }),
        ]}
        onOpenPluginSurface={onOpenSurface}
      />,
    );

    expect(screen.getByTestId("settings-plugin-card-kanban-pro")).toBeTruthy();
    expect(screen.getByTestId("settings-plugin-card-broken-plug")).toBeTruthy();
    expect(screen.getByText("Missing entry file")).toBeTruthy();

    fireEvent.click(screen.getByTestId("settings-plugin-open-kanban-pro-board"));
    expect(onOpenSurface).toHaveBeenCalledWith("kanban-pro", "board", "workstreams.tab");
  });
});
