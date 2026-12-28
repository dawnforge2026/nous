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
import {
  formatQuotaSourcePill,
  formatResetCountdown,
  ProviderQuotaPopover,
  resolveQuotaBarLevel,
  summarizeQuotaTriggerStatus,
} from "./ProviderQuotaPopover.js";
import type { CliVersionEntry, NodeCliVersionsReport, ProviderQuotaResponse } from "../lib/api.js";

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
});
