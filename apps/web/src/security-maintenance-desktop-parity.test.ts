import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import {
  FindInPageBar,
  shouldOpenGlobalFindInPage,
} from "./components/FindInPageBar.js";
import { HubDrainRibbon } from "./components/HubDrainRibbon.js";
import { HubMaintenancePanel } from "./components/HubMaintenancePanel.js";
import {
  SecurityGovernancePanel,
  filterApprovalGrantsList,
} from "./components/SecurityGovernancePanel.js";
import {
  ActiveApprovalGrantsCard,
  formatGrantTtlLabel,
} from "./components/inspector/ActiveApprovalGrantsCard.js";
import { classifyCockpitShortcut } from "./hooks/useCockpitShortcuts.js";
import { dispatchPrimaryNativeNotification } from "./hooks/useHubWebSocket.js";
import {
  HubApiError,
  extractActiveSessionsConflict,
  type ApprovalGrantRecord,
  type BotSummary,
  type LifecycleDrainStatusResponse,
  type PolicySimulationResult,
} from "./lib/api.js";
import {
  UI_ZOOM_DEFAULT,
  UI_ZOOM_MAX,
  UI_ZOOM_MIN,
  UI_ZOOM_STORAGE_KEY,
  WEB_PREFS_BRIDGE_KEYS,
  clampUiZoomFactor,
  collectDesktopDiagnostics,
  ensureDesktopNotificationPermission,
  loadUiZoomFactor,
  saveUiZoomFactor,
  sendNativeNotification,
  setDesktopWebviewZoom,
  stepUiZoomFactor,
  takePendingDesktopDeepLink,
} from "./lib/tauri-bridge.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));
const originalWindow = globalThis.window;
const originalNotification = globalThis.Notification;

afterEach(() => {
  vi.restoreAllMocks();
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, "window", {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  }
  if (originalNotification === undefined) {
    delete (globalThis as { Notification?: unknown }).Notification;
  } else {
    Object.defineProperty(globalThis, "Notification", {
      value: originalNotification,
      configurable: true,
      writable: true,
    });
  }
});

function makeGrant(overrides: Partial<ApprovalGrantRecord> = {}): ApprovalGrantRecord {
  return {
    id: "grant_1",
    scopeKind: "lane",
    scopeId: "lane_alpha",
    botId: "bot_1",
    matchedRule: "rm_recursive_force",
    targetScope: "*",
    grantedBy: "owner",
    createdAt: 1_750_000_000_000,
    expiresAt: null,
    ...overrides,
  };
}

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_1",
    slug: "dev-bot",
    name: "DevBot",
    defaultNodeId: "node_1",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    defaultEffort: "high",
    permissionPolicy: "L1",
    acpPermissionPolicy: "auto_l1",
    homeDir: "/tmp/dev-bot",
    ...overrides,
  };
}

describe("L2 Security Center, Hub Maintenance & Drain Deck, Desktop Bridge Parity, and Find-in-Page", () => {
  it("renders ActiveApprovalGrantsCard with standing grants & TTL labels", () => {
    const html = renderToStaticMarkup(
      createElement(ActiveApprovalGrantsCard, {
        active: true,
        hubUrl: "http://127.0.0.1:8787",
        sessionId: "sess_1",
        initialGrants: [
          makeGrant({ id: "grant_lane_1", scopeKind: "lane", matchedRule: "rm_recursive_force" }),
          makeGrant({
            id: "grant_tree_2",
            scopeKind: "tree",
            matchedRule: "git_push_feature",
            targetScope: "feat/demo",
          }),
        ],
      }),
    );

    expect(html).toContain('data-testid="active-approval-grants-card"');
    expect(html).toContain("rm_recursive_force");
    expect(html).toContain("git_push_feature");
    expect(html).toContain("feat/demo");
    expect(html).toContain('data-testid="revoke-session-grant-btn-grant_lane_1"');

    const now = 1_750_000_000_000;
    expect(formatGrantTtlLabel(null, now)).toContain("持久化");
    expect(formatGrantTtlLabel(now + 20 * 60_000, now)).toBe("剩余 20 分钟");
    expect(formatGrantTtlLabel(now - 1000, now)).toBe("已过期");
  });

  it("filters global grants accurately and renders SecurityGovernancePanel with Policy Simulator verdicts", () => {
    const grants: ApprovalGrantRecord[] = [
      makeGrant({ id: "g1", scopeKind: "lane", botId: "bot_1", matchedRule: "rm_recursive_force" }),
      makeGrant({
        id: "g2",
        scopeKind: "tree",
        botId: "bot_2",
        matchedRule: "git_push_feature",
        targetScope: "feat/x",
      }),
      makeGrant({
        id: "g3",
        scopeKind: "bot",
        scopeId: "bot_1",
        botId: "bot_1",
        matchedRule: "hub_tool:nous_worktree_remove",
      }),
    ];

    expect(filterApprovalGrantsList(grants, { scopeKind: "all", botId: "", query: "" })).toHaveLength(3);
    expect(filterApprovalGrantsList(grants, { scopeKind: "tree", botId: "", query: "" }).map((g) => g.id)).toEqual(["g2"]);
    expect(filterApprovalGrantsList(grants, { scopeKind: "all", botId: "bot_1", query: "" }).map((g) => g.id)).toEqual(["g1", "g3"]);
    expect(filterApprovalGrantsList(grants, { scopeKind: "all", botId: "", query: "feat/x" }).map((g) => g.id)).toEqual(["g2"]);

    const simResult: PolicySimulationResult = {
      ok: true,
      botId: "bot_1",
      botName: "DevBot",
      toolName: "run_command",
      verdict: "ask_l2",
      effectiveLevel: "L2",
      winningLayer: "approval_rules",
      reason: "Pushing to protected branch main requires Hard L2 approval",
      matchedRules: [
        {
          layer: "approval_rules",
          ruleId: "git_push_dangerous",
          action: "ask_l2",
          detail: "Protected branch push",
          riskTier: "hard_l2",
        },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(SecurityGovernancePanel, {
          hubUrl: "http://127.0.0.1:8787",
          bots: [makeBot()],
          initialGrants: grants,
          initialSimulation: simResult,
        }),
      ),
    );
    expect(html).toContain('data-testid="security-governance-panel"');
    expect(html).toContain('data-testid="policy-sim-result"');
    expect(html).toContain("触发 L2 审批");
    expect(html).toContain("git_push_dangerous");
    expect(html).toContain('data-testid="bulk-revoke-grants-btn"');
  });

  it("handles 409 ACTIVE_SESSIONS_RUNNING conflict in HubMaintenancePanel and renders HubDrainRibbon when draining", () => {
    const err409 = new HubApiError(409, "Active sessions running", "ACTIVE_SESSIONS_RUNNING", {
      error: "ACTIVE_SESSIONS_RUNNING",
      activeSessions: [
        { id: "sess_busy_1", botId: "bot_1", title: "Release Build", status: "running" },
      ],
    });
    const parsed = extractActiveSessionsConflict(err409);
    expect(parsed).not.toBeNull();
    expect(parsed?.activeSessions).toHaveLength(1);
    expect(parsed?.activeSessions[0]?.id).toBe("sess_busy_1");

    const drainStatus: LifecycleDrainStatusResponse = {
      ok: true,
      draining: true,
      drained: false,
      reason: "maintenance-window",
      startedAt: 1_750_000_000_000,
      autoUndrainAt: 1_750_000_600_000,
      activeJobs: [
        {
          jobId: "job_1",
          runId: "run_1",
          sessionId: "sess_busy_1",
          botId: "bot_1",
          nodeId: "node_1",
          state: "running",
          sessionTitle: "Release Build",
        },
      ],
      queuedTurns: 2,
    };

    const ribbonHtml = renderToStaticMarkup(
      createElement(HubDrainRibbon, {
        hubUrl: "http://127.0.0.1:8787",
        initialStatus: drainStatus,
      }),
    );
    expect(ribbonHtml).toContain('data-testid="hub-drain-ribbon"');
    expect(ribbonHtml).toContain("Hub 正在排空维护");
    expect(ribbonHtml).toContain("剩余 1 个运行中会话");
    expect(ribbonHtml).toContain("取消排空");

    const idleRibbonHtml = renderToStaticMarkup(
      createElement(HubDrainRibbon, {
        hubUrl: "http://127.0.0.1:8787",
        initialStatus: { ...drainStatus, draining: false, activeJobs: [] },
      }),
    );
    expect(idleRibbonHtml).toBe("");

    const panelHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(HubMaintenancePanel, {
          hubUrl: "http://127.0.0.1:8787",
          initialDrainStatus: drainStatus,
          initialConflict: {
            action: "restart",
            message: parsed!.message,
            activeSessions: parsed!.activeSessions,
          },
        }),
      ),
    );
    expect(panelHtml).toContain('data-testid="hub-maintenance-conflict-banner"');
    expect(panelHtml).toContain("Release Build");
    expect(panelHtml).toContain('data-testid="conflict-enter-drain-btn"');
    expect(panelHtml).toContain('data-testid="conflict-force-btn"');
  });

  it("opens FindInPageBar on Cmd/Ctrl+F across views without hijacking Cmd/Ctrl+Shift+F or Conversation/Files find", () => {
    // Opens on Settings / Nodes / Workstreams (no conversation find owner)
    expect(
      shouldOpenGlobalFindInPage(
        { key: "f", metaKey: true, shiftKey: false },
        { hasConversationFindOwner: false, activeElement: null },
      ),
    ).toBe(true);

    // NEVER hijacks Cmd/Ctrl+Shift+F (Global Hub Search)
    expect(
      shouldOpenGlobalFindInPage(
        { key: "f", metaKey: true, shiftKey: true },
        { hasConversationFindOwner: false, activeElement: null },
      ),
    ).toBe(false);

    // Yields to ConversationStreamList when conversation owns find (unless Diff pane focused)
    expect(
      shouldOpenGlobalFindInPage(
        { key: "f", ctrlKey: true },
        { hasConversationFindOwner: true, isDiffPaneFocused: false, activeElement: null },
      ),
    ).toBe(false);
    expect(
      shouldOpenGlobalFindInPage(
        { key: "f", ctrlKey: true },
        { hasConversationFindOwner: true, isDiffPaneFocused: true, activeElement: null },
      ),
    ).toBe(true);

    // Yields when InspectorFilesPane is focused
    const fakeFilesChild = {
      closest: (sel: string) => (sel.includes("inspector-files-pane") ? {} : null),
      getAttribute: () => null,
    } as unknown as Element;
    expect(
      shouldOpenGlobalFindInPage(
        { key: "f", metaKey: true },
        { hasConversationFindOwner: false, activeElement: fakeFilesChild },
      ),
    ).toBe(false);

    // Yields during IME composition & when already defaultPrevented
    expect(
      shouldOpenGlobalFindInPage(
        { key: "f", metaKey: true, isComposing: true },
        { hasConversationFindOwner: false },
      ),
    ).toBe(false);
    expect(
      shouldOpenGlobalFindInPage(
        { key: "f", metaKey: true, defaultPrevented: true },
        { hasConversationFindOwner: false },
      ),
    ).toBe(false);

    // Renders floating bar with counter & navigation controls
    const barHtml = renderToStaticMarkup(
      createElement(FindInPageBar, { initialOpen: true, initialQuery: "nous" }),
    );
    expect(barHtml).toContain('data-testid="find-in-page-bar"');
    expect(barHtml).toContain('data-testid="find-in-page-input"');
    expect(barHtml).toContain('data-testid="find-in-page-counter"');
  });

  it("clamps/persists UI Zoom (0.75..=1.75), includes density/zoom in WEB_PREFS_BRIDGE_KEYS, and maps zoom shortcuts", async () => {
    expect(WEB_PREFS_BRIDGE_KEYS).toContain("nous.ui.density");
    expect(WEB_PREFS_BRIDGE_KEYS).toContain("nous.ui.zoomFactor");

    expect(clampUiZoomFactor(0.1)).toBe(UI_ZOOM_MIN);
    expect(clampUiZoomFactor(2.5)).toBe(UI_ZOOM_MAX);
    expect(clampUiZoomFactor(Number.NaN)).toBe(UI_ZOOM_DEFAULT);
    expect(stepUiZoomFactor(1.0, 0.1)).toBe(1.1);
    expect(stepUiZoomFactor(0.75, -0.1)).toBe(0.75);
    expect(stepUiZoomFactor(1.75, 0.1)).toBe(1.75);

    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    expect(saveUiZoomFactor(1.25, fakeStorage)).toBe(1.25);
    expect(store.get(UI_ZOOM_STORAGE_KEY)).toBe("1.25");
    expect(loadUiZoomFactor(fakeStorage)).toBe(1.25);

    // Mock Tauri window to test setDesktopWebviewZoom, collectDesktopDiagnostics, takePendingDesktopDeepLink, ensureDesktopNotificationPermission
    const invokeCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const dispatchedEvents: string[] = [];
    Object.defineProperty(globalThis, "window", {
      value: {
        localStorage: fakeStorage,
        dispatchEvent: (evt: Event) => {
          dispatchedEvents.push(evt.type);
          return true;
        },
        __TAURI_INTERNALS__: {
          invoke: async (cmd: string, args?: Record<string, unknown>) => {
            invokeCalls.push({ cmd, args });
            if (cmd === "take_pending_deep_link") return "#/session/sess_cold_1";
            if (cmd === "ensure_notification_permission") return "granted";
            if (cmd === "collect_desktop_diagnostics") {
              return {
                os: "linux",
                arch: "x86_64",
                appVersion: "0.9.0",
                activeProfile: "default",
                webBundle: { source: "builtin", builtinVersion: "0.9.0", followHub: false },
                updaterHost: "https://github.com",
                monitors: [],
                localProfileNames: ["default"],
                cuaHelperPresent: false,
              };
            }
            return true;
          },
        },
      },
      configurable: true,
      writable: true,
    });

    const applied = await setDesktopWebviewZoom(2.0);
    expect(applied).toBe(1.75);
    expect(invokeCalls.some((c) => c.cmd === "set_webview_zoom" && c.args?.factor === 1.75)).toBe(true);
    expect(dispatchedEvents).toContain("nous:zoom-changed");

    expect(await takePendingDesktopDeepLink()).toBe("#/session/sess_cold_1");
    expect(await ensureDesktopNotificationPermission()).toBe("granted");
    const diag = await collectDesktopDiagnostics();
    expect(diag?.os).toBe("linux");

    // Keyboard shortcut classifier maps Cmd/Ctrl + = / - / 0
    const baseCtx = {
      inspectorOpen: false,
      hasModalOpen: false,
      isEditable: false,
      isTauri: true,
      isMac: true,
    };
    expect(classifyCockpitShortcut({ key: "=", metaKey: true }, baseCtx)).toBe("zoom_in");
    expect(classifyCockpitShortcut({ key: "-", metaKey: true }, baseCtx)).toBe("zoom_out");
    expect(classifyCockpitShortcut({ key: "0", metaKey: true }, baseCtx)).toBe("zoom_reset");
  });

  it("forwards hashRoute through dispatchPrimaryNativeNotification (Tauri & Web Notification.onclick) and cleans up WebPreview allowlist on unmount", async () => {
    // 1. Tauri desktop mode: forwards hashRoute, suppresses secondary window
    const tauriCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    Object.defineProperty(globalThis, "window", {
      value: {
        __TAURI_INTERNALS__: {
          invoke: async (cmd: string, args?: Record<string, unknown>) => {
            tauriCalls.push({ cmd, args });
            return true;
          },
        },
      },
      configurable: true,
      writable: true,
    });

    expect(dispatchPrimaryNativeNotification(true, "Title", "Body", "#/session/s1")).toBe(false);
    expect(tauriCalls).toHaveLength(0);

    expect(dispatchPrimaryNativeNotification(false, "Title", "Body", "#/session/s1")).toBe(true);
    await Promise.resolve();
    expect(tauriCalls).toEqual([
      {
        cmd: "send_native_notification",
        args: { title: "Title", body: "Body", hashRoute: "#/session/s1" },
      },
    ]);

    // 2. Standard Web Browser fallback: Notification.onclick focuses window & navigates to hashRoute
    let focused = false;
    const winLocation = { hash: "#/inbox" };
    const navEvents: string[] = [];
    let createdNotif: { onclick: (() => void) | null } | null = null;
    class FakeNotification {
      static permission = "granted";
      onclick: (() => void) | null = null;
      constructor(_title: string, _opts?: NotificationOptions) {
        createdNotif = this;
      }
    }
    Object.defineProperty(globalThis, "Notification", {
      value: FakeNotification,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: {
        location: winLocation,
        focus: () => {
          focused = true;
        },
        dispatchEvent: (evt: Event) => {
          const detail = (evt as CustomEvent<{ hashRoute?: string }>).detail;
          if (detail?.hashRoute) navEvents.push(detail.hashRoute);
          return true;
        },
      },
      configurable: true,
      writable: true,
    });

    const okWeb = await sendNativeNotification("Nous · 待你审批", "Check command", "#/session/sess_99");
    expect(okWeb).toBe(true);
    expect(createdNotif).not.toBeNull();
    createdNotif!.onclick?.();
    expect(focused).toBe(true);
    expect(winLocation.hash).toBe("#/session/sess_99");
    expect(navEvents).toEqual(["#/session/sess_99"]);

    // 3. Verify InspectorWebPreviewPane invokes clearWebPreviewAllowlist() on unmount & tab switch away
    const webPreviewSrc = readFileSync(
      join(SRC_ROOT, "components/inspector/InspectorWebPreviewPane.tsx"),
      "utf-8",
    );
    expect(webPreviewSrc).toContain("clearWebPreviewAllowlist");
    expect(webPreviewSrc).toMatch(/return \(\) => \{\s*void clearWebPreviewAllowlist\(\);\s*\};/);
  });
});
