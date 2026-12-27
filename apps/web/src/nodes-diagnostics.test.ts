import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import {
  NodeDoctorReportBody,
  resolveDoctorCheckMeta,
  resolveDoctorStatusBadge,
  resolveSyncActionBadge,
  summarizeDoctorChecks,
} from "./components/NodeDoctorModal.js";
import {
  runNodeDoctor,
  syncNodeDoctor,
  type NodeDoctorReport,
  type NodeDoctorSyncResult,
  type NodeSummary,
  type SessionSummary,
} from "./lib/api.js";
import {
  NodesView,
  formatNodeMemoryMetric,
  selectActiveNodeSessions,
} from "./views/NodesView.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node-48g",
    name: "Mac Studio 48G",
    platform: "darwin",
    arch: "arm64",
    status: "online",
    lastHeartbeat: 1_750_000_000_000,
    cpuLoadPct: 38,
    memoryUsedMb: 24576,
    memoryTotalMb: 49152,
    allowedRoots: ["/workspace/main", "/workspace/protected-ref"],
    readOnlyRoots: ["/workspace/protected-ref"],
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: true,
      agentBrowser: true,
      chromiumAvailable: true,
      osSandbox: "seatbelt",
      cow: "apfs",
    },
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess-active-1",
    botId: "bot-1",
    nodeId: "node-48g",
    provider: "codex-acp",
    model: "gpt-5.4",
    effort: "high",
    status: "running",
    derivedState: "running",
    generation: 1,
    title: "Refactor diagnostics cockpit",
    turnCount: 2,
    totalInputTokens: 5000,
    totalCachedTokens: 2000,
    totalOutputTokens: 1200,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_100_000,
    ...overrides,
  };
}

describe("NodesView Diagnostics Cockpit & NodeDoctorModal", () => {
  it("computes real memory percentage for 48 GB machine (NOT hardcoded 16 GB 100%) and degrades cleanly for legacy nodes", () => {
    const metric48g = formatNodeMemoryMetric(24576, 49152);
    expect(metric48g.hasTotal).toBe(true);
    expect(metric48g.pct).toBe(50);
    expect(metric48g.level).toBe("normal");
    expect(metric48g.label).toBe("24.0 GB / 48.0 GB (50%)");

    const metricWarn = formatNodeMemoryMetric(40000, 49152);
    expect(metricWarn.pct).toBe(81);
    expect(metricWarn.level).toBe("warn");

    const metricDanger = formatNodeMemoryMetric(46000, 49152);
    expect(metricDanger.pct).toBe(94);
    expect(metricDanger.level).toBe("danger");

    // Older node omitting memoryTotalMb must NOT render a fake 100% 16 GB bar
    const legacyMetric = formatNodeMemoryMetric(24576, null);
    expect(legacyMetric.hasTotal).toBe(false);
    expect(legacyMetric.pct).toBeNull();
    expect(legacyMetric.label).toBe("24.0 GB");
  });

  it("renders accurate 48 GB bar, omits bar on legacy node, displays readOnlyRoots, active session chips, and Doctor button", () => {
    const modernNode = makeNode();
    const legacyNode = makeNode({
      id: "node-legacy",
      name: "Legacy Linux",
      platform: "linux",
      arch: "x64",
      memoryUsedMb: 24576,
      memoryTotalMb: null,
      readOnlyRoots: [],
    });
    const offlineNode = makeNode({
      id: "node-offline",
      name: "Offline Box",
      status: "offline",
      readOnlyRoots: [],
    });

    const sessions = [
      makeSession({ id: "sess-run-1", nodeId: "node-48g", status: "running", title: "Live build task" }),
      makeSession({ id: "sess-idle-2", nodeId: "node-48g", status: "idle", derivedState: "idle", title: "Idle chat" }),
      makeSession({ id: "sess-closed-3", nodeId: "node-48g", status: "closed", title: "Closed task" }),
    ];

    expect(selectActiveNodeSessions(sessions, "node-48g").map((s) => s.id)).toEqual(["sess-run-1"]);

    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(NodesView, {
          hubUrl: "http://127.0.0.1:18790",
          nodes: [modernNode, legacyNode, offlineNode],
          projects: [],
          sessions,
          onOpenSession: vi.fn(),
          onRefreshNodes: vi.fn(),
        }),
      ),
    );

    // 1. 48 GB node shows 50% bar and exact label
    expect(html).toContain('data-testid="node-memory-value-node-48g"');
    expect(html).toContain("24.0 GB / 48.0 GB (50%)");
    expect(html).toContain('data-testid="node-memory-bar-node-48g"');
    expect(html).toContain('data-memory-pct="50"');

    // 2. Legacy node shows clean 24.0 GB readout WITHOUT any bogus 16 GB progress bar
    expect(html).toContain('data-testid="node-memory-value-node-legacy"');
    expect(html).toContain(">24.0 GB<");
    expect(html).not.toContain('data-testid="node-memory-bar-node-legacy"');

    // 3. readOnlyRoots security pills render for node-48g only
    expect(html).toContain('data-testid="node-readonly-roots-node-48g"');
    expect(html).toContain("只读保护路径 (readOnlyRoots)");
    expect(html).toContain("/workspace/protected-ref");
    expect(html).not.toContain('data-testid="node-readonly-roots-node-legacy"');

    // 4. Per-node active running session chip renders for active sessions only
    expect(html).toContain('data-testid="node-active-sessions-node-48g"');
    expect(html).toContain('data-testid="node-session-chip-sess-run-1"');
    expect(html).toContain("Live build task");
    expect(html).not.toContain('data-testid="node-session-chip-sess-idle-2"');
    expect(html).not.toContain('data-testid="node-session-chip-sess-closed-3"');

    // 5. Doctor button appears on online cards and not on offline cards
    expect(html).toContain('data-testid="node-doctor-btn-node-48g"');
    expect(html).toContain('data-testid="node-doctor-btn-node-legacy"');
    expect(html).not.toContain('data-testid="node-doctor-btn-node-offline"');
    expect(html).toContain("节点体检 (Doctor)");
  });

  it("renders NodeDoctorReportBody with ok (Teal) / warn (Amber) / missing (Crimson) checks and sync results", () => {
    const report: NodeDoctorReport = {
      platform: "darwin",
      arch: "arm64",
      nodeVersion: "v22.14.0",
      osSandbox: "seatbelt",
      healthy: false,
      checks: [
        {
          name: "node",
          status: "ok",
          expectedVersion: ">=22.12.0",
          detectedVersion: "v22.14.0",
          path: "/usr/local/bin/node",
        },
        {
          name: "herdr-core",
          status: "warn",
          expectedVersion: "0.4.0",
          note: "Run sync to install pinned herdr-core",
        },
        {
          name: "git",
          status: "missing",
          note: "Install git before creating worktrees",
        },
      ],
    };

    const syncResult: NodeDoctorSyncResult = {
      scope: "all",
      platform: "darwin",
      arch: "arm64",
      targetKey: "macos-aarch64",
      dryRun: false,
      allSynced: true,
      actions: [
        {
          name: "herdr-core",
          kind: "standalone_binary",
          version: "0.4.0",
          status: "installed",
          installedPath: "/home/user/.local/bin/hc",
        },
        {
          name: "agent-browser",
          kind: "npm_package",
          version: "0.45.1",
          status: "up_to_date",
        },
      ],
    };

    expect(summarizeDoctorChecks(report.checks)).toEqual({ ok: 1, warn: 1, missing: 1 });
    expect(resolveDoctorStatusBadge("ok").badgeClass).toBe("ui-badge-ok");
    expect(resolveDoctorStatusBadge("warn").badgeClass).toBe("ui-badge-warn");
    expect(resolveDoctorStatusBadge("missing").badgeClass).toBe("ui-badge-danger");
    expect(resolveDoctorStatusBadge("error").badgeClass).toBe("ui-badge-danger");
    expect(resolveDoctorCheckMeta(report.checks[1]!).category).toBe("PTY");
    expect(resolveSyncActionBadge("installed").badgeClass).toBe("ui-badge-ok");

    const html = renderToStaticMarkup(
      createElement(NodeDoctorReportBody, {
        loading: false,
        error: null,
        report,
        syncResult,
      }),
    );

    expect(html).toContain('data-testid="node-doctor-check-node"');
    expect(html).toContain('data-check-status="ok"');
    expect(html).toContain("ui-badge-ok");
    expect(html).toContain('data-testid="node-doctor-check-herdr-core"');
    expect(html).toContain('data-check-status="warn"');
    expect(html).toContain("ui-badge-warn");
    expect(html).toContain('data-testid="node-doctor-check-git"');
    expect(html).toContain('data-check-status="missing"');
    expect(html).toContain("ui-badge-danger");
    expect(html).toContain('data-testid="node-doctor-sync-results"');
    expect(html).toContain('data-testid="node-doctor-sync-action-herdr-core"');
    expect(html).toContain("herdr-core@0.4.0");
  });

  it("calls POST /api/v1/nodes/:nodeId/doctor and POST /api/v1/nodes/:nodeId/doctor/sync via API helpers and enforces safe Radix confirmation", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({ url, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
      if (url.endsWith("/doctor")) {
        return new Response(
          JSON.stringify({
            ok: true,
            report: {
              platform: "linux",
              arch: "x64",
              nodeVersion: "v22.14.0",
              osSandbox: "bwrap",
              healthy: true,
              checks: [{ name: "node", status: "ok" }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          report: {
            platform: "linux",
            arch: "x64",
            targetKey: "linux-x86_64",
            dryRun: false,
            actions: [],
            allSynced: true,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const doc = await runNodeDoctor("http://127.0.0.1:18790", "node-48g");
      expect(doc.ok).toBe(true);
      expect(doc.report.healthy).toBe(true);

      const sync = await syncNodeDoctor("http://127.0.0.1:18790", "node-48g", {
        scope: "all",
        dryRun: false,
      });
      expect(sync.ok).toBe(true);
      expect(sync.report.allSynced).toBe(true);

      expect(calls[0]).toMatchObject({
        url: "http://127.0.0.1:18790/api/v1/nodes/node-48g/doctor",
        method: "POST",
      });
      expect(calls[1]).toMatchObject({
        url: "http://127.0.0.1:18790/api/v1/nodes/node-48g/doctor/sync",
        method: "POST",
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    // Verify modal uses Radix useConfirm() (never window.confirm) and CenterStage wires sessions & onOpenSession
    const modalSrc = readFileSync(join(SRC_ROOT, "components", "NodeDoctorModal.tsx"), "utf8");
    expect(modalSrc).toContain("useConfirm");
    expect(modalSrc).toContain('data-testid="node-doctor-modal"');
    expect(modalSrc).not.toMatch(/\bwindow\.(?:confirm|alert|prompt)\b/);

    const centerStageSrc = readFileSync(join(SRC_ROOT, "components", "layout", "CenterStage.tsx"), "utf8");
    expect(centerStageSrc).toContain("sessions={sessions}");
    expect(centerStageSrc).toContain("onOpenSession=");
  });
});
