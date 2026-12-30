import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConfirmProvider } from "./ConfirmDialog.js";
import {
  formatInstallSourceBadge,
  NodeCliVersionsSection,
  resolveCliEntryStatusMeta,
  resolveNodeCliReportFallbackMessage,
} from "./NodeCliVersionsSection.js";
import { CustomQuotaProvidersSection } from "./CustomQuotaProvidersSection.js";
import {
  applyCliUpdateSuccessToFleet,
  collectOutdatedCliItems,
  extractQuotaNodes,
  formatQuotaBucketLabel,
  formatQuotaExtraUsage,
  formatQuotaMonetaryRange,
  formatQuotaSourcePill,
  formatResetCountdown,
  groupQuotaBuckets,
  isHubScopedQuotaReading,
  normalizeQuotaWindowLabel,
  ProviderQuotaPopover,
  ProviderQuotaPopoverPanel,
  resolveQuotaBarLevel,
  resolveSelectedQuotaNodeId,
  summarizeQuotaTriggerStatus,
} from "./ProviderQuotaPopover.js";
import type {
  CliVersionEntry,
  FleetCliVersionsResponse,
  NodeCliVersionsReport,
  ProviderQuotaResponse,
} from "../lib/api.js";

describe("NodeCliVersionsSection helpers", () => {
  it("formats install source badges and entry status cleanly", () => {
    expect(formatInstallSourceBadge("native")).toBe("native");
    expect(formatInstallSourceBadge("homebrew_cask")).toBe("homebrew");
    expect(formatInstallSourceBadge("homebrew_formula")).toBe("homebrew");
    expect(formatInstallSourceBadge("npm_global")).toBe("npm");
    expect(formatInstallSourceBadge("winget")).toBe("winget");
    expect(formatInstallSourceBadge("acp_package")).toBe("acp");

    const baseEntry: CliVersionEntry = {
      id: "agy",
      displayName: "Antigravity CLI",
      category: "agent_cli",
      installed: true,
      installedVersion: "1.5.20",
      latestVersion: "1.5.25",
      status: "outdated",
      installSource: "native",
      writable: true,
      updatePlan: { runnable: true, command: "agy update" },
      checkedAt: 1700000000000,
    };
    expect(resolveCliEntryStatusMeta(baseEntry)).toEqual({
      label: "可更新",
      badgeClass: "ui-badge-warn",
    });
    expect(resolveCliEntryStatusMeta({ ...baseEntry, status: "up_to_date" })).toEqual({
      label: "最新",
      badgeClass: "ui-badge-ok",
    });
    expect(resolveCliEntryStatusMeta({ ...baseEntry, status: "not_installed" })).toEqual({
      label: "未安装",
      badgeClass: "",
    });
  });

  it("provides graceful fallback messages for unsupported_by_node and offline nodes", () => {
    const unsupported: NodeCliVersionsReport = {
      nodeId: "node-old",
      platform: "linux",
      arch: "x64",
      status: "unsupported_by_node",
      checkedAt: 1700000000000,
      cached: false,
      entries: [],
      outdatedCount: 0,
    };
    expect(resolveNodeCliReportFallbackMessage(unsupported, true)).toContain("Node Agent");
    expect(resolveNodeCliReportFallbackMessage(undefined, false)).toContain("离线");
    expect(
      resolveNodeCliReportFallbackMessage({ ...unsupported, status: "ok" }, true),
    ).toBeNull();
  });
});

describe("ProviderQuotaPopover helpers", () => {
  it("formats source pills including Passive Session, Official CLI, Official RPC, and Manual OAuth", () => {
    expect(formatQuotaSourcePill("official_cli")).toEqual({
      label: "Official CLI",
      badgeClass: "ui-badge-ok",
    });
    expect(formatQuotaSourcePill("official_rpc")).toEqual({
      label: "Official RPC",
      badgeClass: "ui-badge-ok",
    });
    expect(formatQuotaSourcePill("passive_session")).toEqual({
      label: "Passive Session",
      badgeClass: "",
    });
    expect(formatQuotaSourcePill("manual_oauth")).toEqual({
      label: "Manual OAuth",
      badgeClass: "ui-badge-warn",
    });
  });

  it("formats reset countdowns and progress bar severity levels", () => {
    const now = 1_700_000_000_000;
    expect(formatResetCountdown(now + 45 * 60_000, null, now)).toBe("45m 后重置");
    expect(formatResetCountdown(now + (2 * 3600 + 15 * 60) * 1000, null, now)).toBe("2h 15m 后重置");
    expect(formatResetCountdown(now + (26 * 3600) * 1000, null, now)).toBe("1d 2h 后重置");
    expect(formatResetCountdown(now - 1000, null, now)).toBe("即将重置");
    expect(formatResetCountdown(null, null, now)).toBeNull();

    expect(resolveQuotaBarLevel(80)).toBe("normal");
    expect(resolveQuotaBarLevel(20)).toBe("warn");
    expect(resolveQuotaBarLevel(5)).toBe("danger");
  });

  it("summarizes trigger indicator across exhausted quota, outdated CLIs, and normal state", () => {
    const baseQuota: ProviderQuotaResponse = {
      generatedAt: 1_700_000_000_000,
      policy: {
        claudeOAuthManualCheckEnabled: false,
        backgroundRefreshMinIntervalMs: 15 * 60_000,
        freshnessTtlMs: 5 * 60_000,
      },
      readings: [
        {
          nodeId: "node-1",
          provider: "claude",
          displayName: "Claude",
          status: "passive_waiting",
          source: "passive_session",
          windows: [],
          buckets: [],
          fetchedAt: 1_700_000_000_000,
          stale: false,
        },
      ],
      nodeStatuses: [{ nodeId: "node-1", status: "ok" }],
    };

    expect(summarizeQuotaTriggerStatus(baseQuota, 0).level).toBe("normal");
    expect(summarizeQuotaTriggerStatus(baseQuota, 2)).toMatchObject({
      level: "warn",
      badgeText: "2",
    });
    expect(
      summarizeQuotaTriggerStatus(
        {
          ...baseQuota,
          readings: [
            {
              ...baseQuota.readings[0]!,
              status: "rate_limited",
            },
          ],
        },
        0,
      ),
    ).toMatchObject({ level: "danger", badgeText: "限流" });
  });

  it("renders NodeCliVersionsSection and ProviderQuotaPopover cleanly via React SSR", () => {
    const cliHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(NodeCliVersionsSection, {
          hubUrl: "http://127.0.0.1:8787",
          nodeId: "node-1",
          nodeDisplayName: "Mac Studio",
          online: true,
          report: {
            nodeId: "node-1",
            platform: "darwin",
            arch: "arm64",
            status: "ok",
            checkedAt: 1_700_000_000_000,
            cached: false,
            outdatedCount: 1,
            entries: [
              {
                id: "agy",
                displayName: "Antigravity CLI",
                category: "agent_cli",
                installed: true,
                installedVersion: "1.5.20",
                latestVersion: "1.5.25",
                status: "outdated",
                installSource: "native",
                writable: true,
                updatePlan: { runnable: true, command: "agy update" },
                checkedAt: 1_700_000_000_000,
              },
            ],
          },
        }),
      ),
    );
    expect(cliHtml).toContain("node-cli-versions-section-node-1");
    expect(cliHtml).toContain("1 项可更新");

    const unsupportedHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(NodeCliVersionsSection, {
          hubUrl: "http://127.0.0.1:8787",
          nodeId: "node-old",
          nodeDisplayName: "Legacy Node",
          online: true,
          report: {
            nodeId: "node-old",
            platform: "linux",
            arch: "x64",
            status: "unsupported_by_node",
            checkedAt: 1_700_000_000_000,
            cached: false,
            outdatedCount: 0,
            entries: [],
          },
        }),
      ),
    );
    expect(unsupportedHtml).toContain("node-cli-unsupported-badge-node-old");

    const popoverHtml = renderToStaticMarkup(
      createElement(ProviderQuotaPopover, {
        hubUrl: "http://127.0.0.1:8787",
      }),
    );
    expect(popoverHtml).toContain("quota-popover-trigger");
  });

  it("normalizes window/bucket labels, groups Antigravity buckets, and selects single node cleanly", () => {
    expect(normalizeQuotaWindowLabel("Five Hour Limit Remaining")).toBe("5 小时");
    expect(normalizeQuotaWindowLabel("5h Session")).toBe("5 小时");
    expect(normalizeQuotaWindowLabel("5h")).toBe("5 小时");
    expect(normalizeQuotaWindowLabel("Weekly Limit Remaining")).toBe("7 天");
    expect(normalizeQuotaWindowLabel("7d Weekly")).toBe("7 天");
    expect(normalizeQuotaWindowLabel("Monthly")).toBe("30 天");
    expect(normalizeQuotaWindowLabel("30d")).toBe("30 天");
    expect(normalizeQuotaWindowLabel("2d Window")).toBe("2d Window");

    expect(formatQuotaBucketLabel({ name: "Five Hour Limit Remaining", window: "5h" })).toBe("5 小时");
    expect(formatQuotaBucketLabel({ name: "Weekly Limit Remaining" })).toBe("7 天");
    expect(formatQuotaBucketLabel({ name: "Claude Sonnet", window: "5h" })).toBe("Claude Sonnet · 5 小时");

    const grouped = groupQuotaBuckets([
      { id: "g1", name: "Five Hour Limit Remaining", groupName: "Gemini Models", remainingPercent: 94.4, exhausted: false },
      { id: "g2", name: "Weekly Limit Remaining", groupName: "Gemini Models", remainingPercent: 80, exhausted: false },
      { id: "c1", name: "Five Hour Limit Remaining", groupName: "Claude and GPT models", remainingPercent: 60, exhausted: false },
    ]);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]?.groupName).toBe("Gemini Models");
    expect(grouped[0]?.buckets).toHaveLength(2);
    expect(grouped[1]?.groupName).toBe("Claude and GPT models");
    expect(grouped[1]?.buckets).toHaveLength(1);

    const multiNodeQuota: ProviderQuotaResponse = {
      generatedAt: 1_700_000_000_000,
      policy: {
        claudeOAuthManualCheckEnabled: false,
        backgroundRefreshMinIntervalMs: 15 * 60_000,
        freshnessTtlMs: 5 * 60_000,
      },
      nodeStatuses: [
        { nodeId: "node-off", nodeName: "Offline Box", status: "offline" },
        { nodeId: "node-mac", nodeName: "Mac Studio", status: "ok" },
        { nodeId: "node-linux", nodeName: "Linux Dev", status: "ok" },
      ],
      readings: [
        {
          nodeId: "node-mac",
          nodeName: "Mac Studio",
          provider: "antigravity",
          displayName: "Antigravity",
          status: "ok",
          source: "official_cli",
          planType: "Pro",
          // Both windows AND buckets present: UI MUST deduplicate and render grouped buckets ONLY
          windows: [
            { id: "agy_group_0", label: "Gemini Models", remainingPercent: 94.4, exhausted: false },
            { id: "agy_group_1", label: "Claude and GPT models", remainingPercent: 60, exhausted: false },
          ],
          buckets: [
            {
              id: "b-gem-5h",
              name: "Five Hour Limit Remaining",
              groupName: "Gemini Models",
              remainingPercent: 94.4,
              resetsAtMs: Date.now() + 2 * 3600 * 1000,
              exhausted: false,
            },
            {
              id: "b-gem-7d",
              name: "Weekly Limit Remaining",
              groupName: "Gemini Models",
              remainingPercent: 88,
              resetsAtMs: Date.now() + 5 * 86400 * 1000,
              exhausted: false,
            },
            {
              id: "b-cg-5h",
              name: "Five Hour Limit Remaining",
              groupName: "Claude and GPT models",
              remainingPercent: 60,
              resetsAtMs: Date.now() + 3 * 3600 * 1000,
              exhausted: false,
            },
          ],
          fetchedAt: 1_700_000_000_000,
          stale: false,
        },
        {
          nodeId: "node-linux",
          nodeName: "Linux Dev",
          provider: "codex",
          displayName: "Codex",
          status: "ok",
          source: "official_rpc",
          windows: [{ id: "monthly_30d", label: "Monthly", remainingPercent: 75, exhausted: false }],
          buckets: [],
          fetchedAt: 1_700_000_000_000,
          stale: false,
        },
      ],
    };

    const nodes = extractQuotaNodes(multiNodeQuota);
    expect(nodes.map((n) => n.nodeId)).toEqual(["node-off", "node-mac", "node-linux"]);
    // Defaults to first online node with readings ("node-mac")
    expect(resolveSelectedQuotaNodeId(nodes, null)).toBe("node-mac");
    // Respects stored preference when valid
    expect(resolveSelectedQuotaNodeId(nodes, "node-linux")).toBe("node-linux");

    // Render Popover Panel on Quota tab for node-mac
    const quotaTabHtml = renderToStaticMarkup(
      createElement(ProviderQuotaPopoverPanel, {
        activeTab: "quota",
        onChangeTab: () => undefined,
        quota: multiNodeQuota,
        fleetCli: null,
        selectedNodeId: "node-mac",
        onSelectNode: () => undefined,
        loading: false,
        refreshing: false,
        loadError: null,
        checkingClaudeNodeId: null,
        updatingKeys: new Set<string>(),
        updatingAll: false,
        busyPrompts: {},
        updateErrors: {},
        copiedKey: null,
        upToDateExpanded: false,
        onToggleUpToDate: () => undefined,
        onRefresh: () => undefined,
        onManualClaudeCheck: () => undefined,
        onUpdateCli: () => undefined,
        onDismissBusyPrompt: () => undefined,
        onUpdateAllClis: () => undefined,
        onCopyCommand: () => undefined,
      }),
    );

    // Only selected node (node-mac) card is rendered; node-linux card is NOT stacked underneath
    expect(quotaTabHtml).toContain("quota-node-switcher");
    expect(quotaTabHtml).toContain("quota-reading-node-mac-antigravity");
    expect(quotaTabHtml).not.toContain("quota-reading-node-linux-codex");

    // Antigravity renders grouped buckets ONLY (exactly 3 metric rows for 3 buckets, NOT 5 with duplicate windows!)
    expect(quotaTabHtml).toContain("Gemini Models");
    expect(quotaTabHtml).toContain("Claude and GPT models");
    const metricRowMatches = quotaTabHtml.match(/data-testid="quota-metric-row"/g) ?? [];
    expect(metricRowMatches).toHaveLength(3);
    expect(quotaTabHtml).toContain("5 小时");
    expect(quotaTabHtml).toContain("7 天");
    expect(quotaTabHtml).not.toContain("Five Hour Limit Remaining");
    expect(quotaTabHtml).not.toContain("Weekly Limit Remaining");
    expect(quotaTabHtml).toContain("white-space:nowrap");
  });

  it("renders in-place CLI update tab with one-click updates, Update All button, and 409 PROVIDER_BUSY prompt", () => {
    const fleet: FleetCliVersionsResponse = {
      generatedAt: 1_700_000_000_000,
      totalOutdated: 2,
      nodes: [
        {
          nodeId: "node-mac",
          nodeName: "Mac Studio",
          platform: "darwin",
          arch: "arm64",
          status: "ok",
          checkedAt: 1_700_000_000_000,
          cached: false,
          outdatedCount: 2,
          entries: [
            {
              id: "claude",
              displayName: "Claude Code",
              category: "agent_cli",
              installed: true,
              installedVersion: "2.1.0",
              latestVersion: "2.2.0",
              status: "outdated",
              installSource: "homebrew_cask",
              writable: true,
              updatePlan: {
                runnable: true,
                command: "brew upgrade --cask claude-code",
                execCommand: "/opt/homebrew/bin/brew",
                execArgs: ["upgrade", "--cask", "claude-code"],
              },
              checkedAt: 1_700_000_000_000,
            },
            {
              id: "codex",
              displayName: "Codex CLI",
              category: "agent_cli",
              installed: true,
              installedVersion: "0.125.0",
              latestVersion: "0.126.1",
              status: "outdated",
              installSource: "npm_global",
              writable: true,
              updatePlan: {
                runnable: true,
                command: "npm install -g @openai/codex@latest",
                execCommand: "/usr/local/bin/npm",
                execArgs: ["install", "-g", "@openai/codex@latest"],
              },
              checkedAt: 1_700_000_000_000,
            },
          ],
        },
      ],
    };

    expect(collectOutdatedCliItems(fleet)).toHaveLength(2);

    const cliTabHtml = renderToStaticMarkup(
      createElement(ProviderQuotaPopoverPanel, {
        activeTab: "cli",
        onChangeTab: () => undefined,
        quota: null,
        fleetCli: fleet,
        selectedNodeId: null,
        onSelectNode: () => undefined,
        loading: false,
        refreshing: false,
        loadError: null,
        checkingClaudeNodeId: null,
        updatingKeys: new Set<string>(),
        updatingAll: false,
        busyPrompts: { "node-mac::claude": "PROVIDER_BUSY" },
        updateErrors: {},
        copiedKey: null,
        upToDateExpanded: false,
        onToggleUpToDate: () => undefined,
        onRefresh: () => undefined,
        onManualClaudeCheck: () => undefined,
        onUpdateCli: () => undefined,
        onDismissBusyPrompt: () => undefined,
        onUpdateAllClis: () => undefined,
        onCopyCommand: () => undefined,
      }),
    );

    expect(cliTabHtml).toContain("quota-cli-tab-panel");
    expect(cliTabHtml).toContain("quota-cli-update-all-btn");
    expect(cliTabHtml).toContain("quota-cli-update-btn-node-mac-claude");
    expect(cliTabHtml).toContain("quota-cli-update-btn-node-mac-codex");
    expect(cliTabHtml).toContain("quota-cli-busy-prompt-node-mac-claude");
    expect(cliTabHtml).toContain("quota-cli-force-update-btn-node-mac-claude");
    expect(cliTabHtml).toContain("强制更新");

    const updatedFleet = applyCliUpdateSuccessToFleet(fleet, "node-mac", "claude", "2.2.0");
    expect(updatedFleet?.totalOutdated).toBe(1);
    expect(updatedFleet?.nodes[0]?.outdatedCount).toBe(1);
    expect(updatedFleet?.nodes[0]?.entries.find((e) => e.id === "claude")?.status).toBe("up_to_date");
    expect(updatedFleet?.nodes[0]?.entries.find((e) => e.id === "claude")?.installedVersion).toBe("2.2.0");

    // Optimistic helper MUST NOT mark an item up_to_date if newVersion is still older than latestVersion
    const stillOutdatedFleet = applyCliUpdateSuccessToFleet(fleet, "node-mac", "claude", "2.1.0");
    expect(stillOutdatedFleet?.totalOutdated).toBe(2);
    expect(stillOutdatedFleet?.nodes[0]?.outdatedCount).toBe(2);
    expect(stillOutdatedFleet?.nodes[0]?.entries.find((e) => e.id === "claude")?.status).toBe(
      "outdated",
    );
  });

  it("prevents flexbox vertical squashing on quota-outdated-cli-banner and quota-node-switcher when cards overflow", () => {
    const fleetOutdated: FleetCliVersionsResponse = {
      generatedAt: 1_700_000_000_000,
      totalOutdated: 3,
      nodes: [
        {
          nodeId: "node-alpha",
          nodeName: "Alpha Box",
          platform: "linux",
          arch: "x64",
          status: "ok",
          checkedAt: 1_700_000_000_000,
          cached: false,
          outdatedCount: 3,
          entries: [
            {
              id: "codex",
              displayName: "Codex CLI",
              category: "agent_cli",
              installed: true,
              installedVersion: "0.125.0",
              latestVersion: "0.128.0",
              status: "outdated",
              installSource: "npm_global",
              writable: true,
              updatePlan: { runnable: true, command: "npm install --prefix ~/.nous/tools --save @openai/codex@latest" },
              checkedAt: 1_700_000_000_000,
            },
          ],
        },
      ],
    };
    const quotaMulti: ProviderQuotaResponse = {
      generatedAt: 1_700_000_000_000,
      policy: {
        claudeOAuthManualCheckEnabled: false,
        backgroundRefreshMinIntervalMs: 15 * 60_000,
        freshnessTtlMs: 5 * 60_000,
      },
      nodeStatuses: [
        { nodeId: "node-alpha", nodeName: "Alpha Box", status: "ok" },
        { nodeId: "node-beta", nodeName: "Beta Box", status: "ok" },
      ],
      readings: ["antigravity", "codex", "claude", "custom-a"].map((prov) => ({
        nodeId: "node-alpha",
        nodeName: "Alpha Box",
        provider: prov,
        displayName: prov.toUpperCase(),
        status: "ok" as const,
        source: "official_cli" as const,
        windows: [{ id: "w5h", label: "5h", remainingPercent: 80, exhausted: false }],
        buckets: [],
        fetchedAt: 1_700_000_000_000,
        stale: false,
      })),
    };

    const html = renderToStaticMarkup(
      createElement(ProviderQuotaPopoverPanel, {
        activeTab: "quota",
        onChangeTab: () => undefined,
        quota: quotaMulti,
        fleetCli: fleetOutdated,
        selectedNodeId: "node-alpha",
        onSelectNode: () => undefined,
        loading: false,
        refreshing: false,
        loadError: null,
        checkingClaudeNodeId: null,
        updatingKeys: new Set<string>(),
        updatingAll: false,
        busyPrompts: {},
        updateErrors: {},
        copiedKey: null,
        upToDateExpanded: false,
        onToggleUpToDate: () => undefined,
        onRefresh: () => undefined,
        onManualClaudeCheck: () => undefined,
        onUpdateCli: () => undefined,
        onDismissBusyPrompt: () => undefined,
        onUpdateAllClis: () => undefined,
        onCopyCommand: () => undefined,
      }),
    );

    const bannerTag = /<button[^>]*data-testid="quota-outdated-cli-banner"[^>]*>/.exec(html)?.[0] ?? "";
    const switcherTag = /<div[^>]*data-testid="quota-node-switcher"[^>]*>/.exec(html)?.[0] ?? "";
    const listTag = /<div[^>]*data-testid="quota-readings-list"[^>]*>/.exec(html)?.[0] ?? "";
    expect(bannerTag).toContain("flex-shrink:0");
    expect(switcherTag).toContain("flex-shrink:0");
    expect(switcherTag).toContain("min-height:28px");
    expect(switcherTag).toContain("overflow-y:hidden");
    expect(listTag).toContain("flex-shrink:0");
  });

  it("formats custom source pills, monetary ranges, extraUsage, Hub shared section, and Settings CustomQuotaProvidersSection", () => {
    expect(formatQuotaSourcePill("custom_api")).toEqual({
      label: "Custom API",
      badgeClass: "ui-badge-ok",
    });
    expect(formatQuotaSourcePill("custom_command")).toEqual({
      label: "Custom CLI",
      badgeClass: "ui-badge-ok",
    });

    expect(formatQuotaMonetaryRange(483.78, 483.87, "USD")).toBe("$483.78 / $483.87 USD");
    expect(formatQuotaMonetaryRange(12.5, null, "USD")).toBe("$12.50 USD");
    expect(formatQuotaMonetaryRange(80, 100, "credits")).toBe("80 / 100 credits");
    expect(formatQuotaMonetaryRange(null, null, "USD")).toBeNull();

    expect(
      formatQuotaExtraUsage({
        available: true,
        balance: 50,
        limit: 100,
        currency: "USD",
      }),
    ).toBe("$50.00 / $100.00 USD");
    expect(formatQuotaExtraUsage({ available: true, unlimited: true })).toBe("无上限");

    expect(isHubScopedQuotaReading({ nodeId: "hub", scope: "hub" })).toBe(true);
    expect(isHubScopedQuotaReading({ nodeId: "node-1", scope: "node" })).toBe(false);

    const mixedQuota: ProviderQuotaResponse = {
      generatedAt: 1_700_000_000_000,
      policy: {
        claudeOAuthManualCheckEnabled: false,
        backgroundRefreshMinIntervalMs: 15 * 60_000,
        freshnessTtlMs: 5 * 60_000,
      },
      nodeStatuses: [{ nodeId: "node-mac", nodeName: "Mac Studio", status: "ok" }],
      readings: [
        {
          nodeId: "hub",
          nodeName: "Hub",
          scope: "hub",
          provider: "gateway-pool",
          displayName: "Gateway Credit Pool",
          status: "ok",
          source: "custom_api",
          planType: "Prepaid Pool",
          windows: [
            {
              id: "pool",
              label: "Monthly Pool",
              remainingAmount: 483.78,
              limitAmount: 483.87,
              remainingPercent: 99.9,
              usedPercent: 0.1,
              unit: "USD",
              resetsAtMs: Date.now() + 3 * 3600 * 1000,
              exhausted: false,
            },
          ],
          buckets: [],
          extraUsage: {
            available: true,
            balance: 25,
            limit: 100,
            currency: "USD",
          },
          fetchedAt: 1_700_000_000_000,
          stale: false,
        },
        {
          nodeId: "node-mac",
          nodeName: "Mac Studio",
          scope: "node",
          provider: "local-cli-pool",
          displayName: "Local Quota CLI",
          status: "ok",
          source: "custom_command",
          windows: [
            {
              id: "w0",
              label: "Daily Credits",
              remainingAmount: 42,
              limitAmount: 50,
              remainingPercent: 84,
              usedPercent: 16,
              unit: "USD",
              exhausted: false,
            },
          ],
          buckets: [],
          fetchedAt: 1_700_000_000_000,
          stale: false,
        },
      ],
    };

    // Hub-scoped reading does NOT pollute execution-node switcher tabs
    expect(extractQuotaNodes(mixedQuota).map((n) => n.nodeId)).toEqual(["node-mac"]);

    const panelHtml = renderToStaticMarkup(
      createElement(ProviderQuotaPopoverPanel, {
        activeTab: "quota",
        onChangeTab: () => undefined,
        quota: mixedQuota,
        fleetCli: null,
        selectedNodeId: "node-mac",
        onSelectNode: () => undefined,
        loading: false,
        refreshing: false,
        loadError: null,
        checkingClaudeNodeId: null,
        updatingKeys: new Set<string>(),
        updatingAll: false,
        busyPrompts: {},
        updateErrors: {},
        copiedKey: null,
        upToDateExpanded: false,
        onToggleUpToDate: () => undefined,
        onRefresh: () => undefined,
        onManualClaudeCheck: () => undefined,
        onUpdateCli: () => undefined,
        onDismissBusyPrompt: () => undefined,
        onUpdateAllClis: () => undefined,
        onCopyCommand: () => undefined,
      }),
    );

    expect(panelHtml).toContain("quota-hub-shared-section");
    expect(panelHtml).toContain("Hub 共享配额");
    expect(panelHtml).toContain("Custom API");
    expect(panelHtml).toContain("Custom CLI");
    expect(panelHtml).toContain("$483.78 / $483.87 USD");
    expect(panelHtml).toContain("quota-extra-usage-hub-gateway-pool");
    expect(panelHtml).toContain("$25.00 / $100.00 USD");
    expect(panelHtml).toContain("$42.00 / $50.00 USD");

    // Settings CustomQuotaProvidersSection renders masked secret path & redacted headers only
    const settingsHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(CustomQuotaProvidersSection, {
          hubUrl: "http://127.0.0.1:8787",
          nodes: [],
          initialProviders: [
            {
              id: "gateway-pool",
              displayName: "Gateway Credit Pool",
              enabled: true,
              scope: "hub",
              kind: "http_json",
              url: "https://router.example.com/api/v1/credits",
              method: "GET",
              headers: { Authorization: "[REDACTED]" },
              redactedHeaderNames: ["Authorization"],
              auth: {
                type: "bearer_file",
                hasTokenFile: true,
                tokenFilePathMasked: ".../router-key.txt",
              },
              timeoutMs: 15_000,
              responseFormat: "mapped",
              fieldMap: {
                limitAmount: "data.total_credits",
                usedAmount: "data.total_usage",
                defaultCurrency: "USD",
              },
            },
          ],
        }),
      ),
    );
    expect(settingsHtml).toContain("settings-custom-quota-providers-card");
    expect(settingsHtml).toContain("custom-quota-item-gateway-pool");
    expect(settingsHtml).toContain(".../router-key.txt");
    expect(settingsHtml).toContain("[REDACTED]");
  });

  it("renders non-blocking SWR refreshing indicator, shared-account badge, and decoupled CLI loading state", async () => {
    const swrQuota: ProviderQuotaResponse = {
      generatedAt: 1_700_000_000_000,
      refreshing: true,
      stale: true,
      policy: {
        claudeOAuthManualCheckEnabled: false,
        backgroundRefreshMinIntervalMs: 15 * 60_000,
        freshnessTtlMs: 5 * 60_000,
      },
      nodeStatuses: [
        { nodeId: "node-1", nodeName: "Mac Studio", status: "ok" },
        { nodeId: "node-2", nodeName: "Linux Box", status: "ok" },
        { nodeId: "node-3", nodeName: "Win Rig", status: "ok" },
      ],
      readings: [
        {
          nodeId: "node-1",
          nodeName: "Mac Studio",
          provider: "codex",
          displayName: "Codex",
          status: "ok",
          source: "official_rpc",
          planType: "plus",
          windows: [
            { id: "primary_5h", label: "5h Session", remainingPercent: 84, exhausted: false },
          ],
          buckets: [],
          fetchedAt: 1_699_999_000_000,
          stale: true,
          accountFingerprint: "a1b2c3d4e5f60718",
          sharedNodeIds: ["node-2", "node-3"],
        },
      ],
    };

    // 1. Quota tab renders immediately with subtle SWR spinner + shared account indicator even while cliLoading=true
    const quotaHtml = renderToStaticMarkup(
      createElement(ProviderQuotaPopoverPanel, {
        activeTab: "quota",
        onChangeTab: () => undefined,
        quota: swrQuota,
        fleetCli: null,
        selectedNodeId: "node-1",
        onSelectNode: () => undefined,
        loading: false,
        cliLoading: true,
        refreshing: false,
        backgroundRefreshing: true,
        loadError: null,
        checkingClaudeNodeId: null,
        updatingKeys: new Set<string>(),
        updatingAll: false,
        busyPrompts: {},
        updateErrors: {},
        copiedKey: null,
        upToDateExpanded: false,
        onToggleUpToDate: () => undefined,
        onRefresh: () => undefined,
        onManualClaudeCheck: () => undefined,
        onUpdateCli: () => undefined,
        onDismissBusyPrompt: () => undefined,
        onUpdateAllClis: () => undefined,
        onCopyCommand: () => undefined,
      }),
    );

    expect(quotaHtml).toContain("quota-swr-refreshing-indicator");
    expect(quotaHtml).toContain("quota-shared-account-node-1-codex");
    expect(quotaHtml).toContain("与 2 个节点共享账号");
    expect(quotaHtml).toContain("Linux Box、Win Rig");
    expect(quotaHtml).toContain("剩余 84%");

    // 2. CLI tab displays its own independent loading state when cliLoading=true and fleetCli=null
    const cliLoadingHtml = renderToStaticMarkup(
      createElement(ProviderQuotaPopoverPanel, {
        activeTab: "cli",
        onChangeTab: () => undefined,
        quota: swrQuota,
        fleetCli: null,
        selectedNodeId: "node-1",
        onSelectNode: () => undefined,
        loading: false,
        cliLoading: true,
        refreshing: false,
        backgroundRefreshing: false,
        loadError: null,
        checkingClaudeNodeId: null,
        updatingKeys: new Set<string>(),
        updatingAll: false,
        busyPrompts: {},
        updateErrors: {},
        copiedKey: null,
        upToDateExpanded: false,
        onToggleUpToDate: () => undefined,
        onRefresh: () => undefined,
        onManualClaudeCheck: () => undefined,
        onUpdateCli: () => undefined,
        onDismissBusyPrompt: () => undefined,
        onUpdateAllClis: () => undefined,
        onCopyCommand: () => undefined,
      }),
    );
    expect(cliLoadingHtml).toContain("正在巡检各节点 Agent CLI 版本");

    // 3. Source regression guard: ProviderQuotaPopover MUST NOT couple fetchProviderQuota + fetchFleetCliVersions in Promise.all
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const popoverSrc = readFileSync(
      resolve(import.meta.dirname, "ProviderQuotaPopover.tsx"),
      "utf-8",
    );
    expect(popoverSrc).not.toMatch(/Promise\.all\s*\(\s*\[\s*fetchProviderQuota/);
  });
});
