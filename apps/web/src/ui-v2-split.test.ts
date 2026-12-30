import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  // `@xterm/addon-fit` UMD bundle references `self` at module evaluation time in Node Vitest.
  if (typeof globalThis.self === "undefined") {
    (globalThis as unknown as Record<string, unknown>).self = globalThis;
  }
});

import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { RightInspector } from "./components/RightInspector.js";
import { ChildReportCard } from "./components/conversation/ChildReportCard.js";
import { SplitSessionPane } from "./components/layout/SplitSessionPane.js";
import {
  DEFAULT_SPLIT_PANEL_RATIO,
  SPLIT_PANEL_RATIO_STORAGE_KEY,
  clampSplitPanelRatio,
  readSavedSplitPanelRatio,
  reduceSplitSessionState,
  saveSplitPanelRatio,
  triggerPopoutRouteWindow,
  type SplitSessionState,
} from "./hooks/useCockpitNavigation.js";
import type { BotSummary, NodeSummary, SessionSummary } from "./lib/api.js";
import { NodesView, resolveMacOsCuaPermissionBadge } from "./views/NodesView.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_alpha",
    slug: "alpha-bot",
    name: "AlphaBot",
    defaultNodeId: "node_1",
    defaultProvider: "codex",
    defaultModel: "gpt-5",
    defaultEffort: "high",
    permissionPolicy: "L1",
    homeDir: "/workspace",
    updatedAt: 1_750_000_000_000,
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_1",
    name: "mac-studio",
    platform: "darwin",
    arch: "arm64",
    status: "online",
    lastHeartbeat: 1_750_000_000_000,
    cpuLoadPct: 24,
    memoryUsedMb: 4096,
    capabilities: {
      acpProviders: ["codex"],
      osSandbox: "seatbelt",
      cow: "clonefile",
      herdrCore: true,
      agentBrowser: true,
      chromiumAvailable: true,
    },
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_primary_1",
    botId: "bot_alpha",
    nodeId: "node_1",
    provider: "codex",
    model: "gpt-5",
    effort: "high",
    status: "idle",
    generation: 1,
    title: "Primary Session",
    turnCount: 2,
    totalInputTokens: 4_000,
    totalCachedTokens: 1_500,
    totalOutputTokens: 1_200,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_100_000,
    ...overrides,
  };
}

const originalWindow = globalThis.window;
const originalLocalStorage = globalThis.localStorage;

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
  if (originalLocalStorage === undefined) {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  } else {
    Object.defineProperty(globalThis, "localStorage", {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    });
  }
});

describe("@nous/web UI v2 Wave 2: Dual-Pane Split View, Multi-Window & Visual Polish", () => {
  it("reduceSplitSessionState handles open, self-split guard, swap, promote, focus, and close cleanly", () => {
    const initial: SplitSessionState = {
      primarySessionId: "sess_A",
      splitSessionId: null,
      activePane: "primary",
    };

    // Self-split guard: opening primary session as split is a strict no-op
    const selfAttempt = reduceSplitSessionState(initial, { type: "open", sessionId: "sess_A" });
    expect(selfAttempt).toEqual(initial);

    // Open secondary session B
    const opened = reduceSplitSessionState(initial, { type: "open", sessionId: "sess_B" });
    expect(opened).toEqual({
      primarySessionId: "sess_A",
      splitSessionId: "sess_B",
      activePane: "secondary",
    });

    // Focus primary pane
    const focusedPrimary = reduceSplitSessionState(opened, { type: "focus", pane: "primary" });
    expect(focusedPrimary.activePane).toBe("primary");

    // Swap left & right sessions
    const swapped = reduceSplitSessionState(focusedPrimary, { type: "swap" });
    expect(swapped).toEqual({
      primarySessionId: "sess_B",
      splitSessionId: "sess_A",
      activePane: "secondary",
    });

    // Promote secondary (sess_A) to primary and collapse split view
    const promoted = reduceSplitSessionState(swapped, { type: "promote" });
    expect(promoted).toEqual({
      primarySessionId: "sess_A",
      splitSessionId: null,
      activePane: "primary",
    });

    // Open again then close
    const reopened = reduceSplitSessionState(promoted, { type: "open", sessionId: "sess_C" });
    const closed = reduceSplitSessionState(reopened, { type: "close" });
    expect(closed).toEqual({
      primarySessionId: "sess_A",
      splitSessionId: null,
      activePane: "primary",
    });

    // Navigating primary to match currently split session auto-closes split (self-split guard)
    const syncedSelf = reduceSplitSessionState(reopened, {
      type: "sync_primary",
      primarySessionId: "sess_C",
    });
    expect(syncedSelf).toEqual({
      primarySessionId: "sess_C",
      splitSessionId: null,
      activePane: "primary",
    });

    // Leaving session route clears split state
    const leftRoute = reduceSplitSessionState(reopened, {
      type: "sync_primary",
      primarySessionId: null,
    });
    expect(leftRoute).toEqual({
      primarySessionId: null,
      splitSessionId: null,
      activePane: "primary",
    });
  });

  it("persists and clamps split panel ratio safely in localStorage", () => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
      configurable: true,
      writable: true,
    });

    expect(readSavedSplitPanelRatio()).toBe(DEFAULT_SPLIT_PANEL_RATIO);
    expect(clampSplitPanelRatio(12)).toBe(30);
    expect(clampSplitPanelRatio(88)).toBe(70);
    expect(clampSplitPanelRatio(Number.NaN)).toBe(DEFAULT_SPLIT_PANEL_RATIO);

    saveSplitPanelRatio(62.4);
    expect(store.get(SPLIT_PANEL_RATIO_STORAGE_KEY)).toBe("62");
    expect(readSavedSplitPanelRatio()).toBe(62);
  });

  it("triggerPopoutRouteWindow invokes Tauri open_route_window when available and falls back to window.open on Web", async () => {
    const tauriInvoke = vi.fn().mockResolvedValue(undefined);
    const webOpen = vi.fn().mockReturnValue({ closed: false });

    Object.defineProperty(globalThis, "window", {
      value: {
        location: { origin: "http://127.0.0.1:4173", pathname: "/" },
        __TAURI_INTERNALS__: { invoke: tauriInvoke },
        open: webOpen,
      },
      configurable: true,
      writable: true,
    });

    const tauriRes = await triggerPopoutRouteWindow("#/session/sess_42", "Release Session");
    expect(tauriRes).toEqual({ ok: true, mode: "tauri" });
    expect(tauriInvoke).toHaveBeenCalledWith("open_route_window", {
      hashRoute: "#/session/sess_42",
      title: "Release Session",
    });
    expect(webOpen).not.toHaveBeenCalled();

    // Web mode (no __TAURI_INTERNALS__) falls back to window.open with normalized hash
    Object.defineProperty(globalThis, "window", {
      value: {
        location: { origin: "https://hub.example.org", pathname: "/cockpit/" },
        open: webOpen,
      },
      configurable: true,
      writable: true,
    });

    const webRes = await triggerPopoutRouteWindow("#/session/sess_99", "Secondary Chat");
    expect(webRes).toEqual({ ok: true, mode: "web" });
    expect(webOpen).toHaveBeenCalledWith(
      "https://hub.example.org/cockpit/#/session/sess_99",
      "_blank",
      "noopener,noreferrer,width=1280,height=840",
    );

    // If Tauri invoke rejects (e.g. older desktop shell), gracefully falls back to window.open
    const failingInvoke = vi.fn().mockRejectedValue(new Error("command not found"));
    webOpen.mockClear();
    Object.defineProperty(globalThis, "window", {
      value: {
        location: { origin: "http://127.0.0.1:4173", pathname: "/" },
        __TAURI_INTERNALS__: { invoke: failingInvoke },
        open: webOpen,
      },
      configurable: true,
      writable: true,
    });

    const fallbackRes = await triggerPopoutRouteWindow("/session/sess_fallback");
    expect(failingInvoke).toHaveBeenCalledWith("open_route_window", {
      hashRoute: "#/session/sess_fallback",
    });
    expect(fallbackRes).toEqual({ ok: true, mode: "web" });
    expect(webOpen).toHaveBeenCalledWith(
      "http://127.0.0.1:4173/#/session/sess_fallback",
      "_blank",
      "noopener,noreferrer,width=1280,height=840",
    );
  });

  it("NodesView macOS CUA badge helper resolves '权限已就绪' from live heartbeat permissions on non-macOS clients", () => {
    // Live heartbeat reports both granted (even if desktopCua.available is false or client is Linux/Windows)
    expect(
      resolveMacOsCuaPermissionBadge({
        available: false,
        provider: "macos-ax",
        backgroundInput: true,
        permissions: { accessibility: "granted", screenRecording: "granted" },
      }),
    ).toEqual({
      status: "ready",
      label: "权限已就绪",
      badgeClass: "ui-badge-ok",
    });

    // Either denied or not_determined => amber "需授权"
    expect(
      resolveMacOsCuaPermissionBadge({
        available: true,
        provider: "macos-ax",
        backgroundInput: true,
        permissions: { accessibility: "granted", screenRecording: "denied" },
      }),
    ).toEqual({
      status: "needs_grant",
      label: "需授权",
      badgeClass: "ui-badge-warn",
    });

    expect(
      resolveMacOsCuaPermissionBadge({
        available: true,
        provider: "macos-ax",
        backgroundInput: true,
        permissions: {
          accessibility: "not_determined" as unknown as "unknown",
          screenRecording: "granted",
        },
      }),
    ).toEqual({
      status: "needs_grant",
      label: "需授权",
      badgeClass: "ui-badge-warn",
    });

    // Missing or unknown permissions => amber "待检查"
    expect(resolveMacOsCuaPermissionBadge(undefined)).toEqual({
      status: "pending",
      label: "待检查",
      badgeClass: "ui-badge-warn",
    });

    // SSR markup of NodesView renders green "权限已就绪" badge for macOS node with granted heartbeat
    const macNode = makeNode({
      id: "node_mac_1",
      platform: "darwin",
      capabilities: {
        acpProviders: ["codex"],
        osSandbox: "seatbelt",
        cow: "clonefile",
        herdrCore: true,
        agentBrowser: true,
        chromiumAvailable: true,
        desktopCua: {
          available: true,
          provider: "macos-ax",
          backgroundInput: true,
          permissions: { accessibility: "granted", screenRecording: "granted" },
        },
      },
    });
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(NodesView, {
          hubUrl: "http://127.0.0.1:8787",
          nodes: [macNode],
          projects: [],
          onOpenTerminalForNode: () => undefined,
        }),
      ),
    );
    expect(html).toContain('data-testid="node-macos-cua-badge-node_mac_1"');
    expect(html).toContain('data-cua-status="ready"');
    expect(html).toContain("ui-badge-ok");
    expect(html).toContain("权限已就绪");
  });

  it("RightInspector 5-tab bar renders unclipped labels with 2-digit collaboration count and non-clipping CSS rules", () => {
    const bot = makeBot();
    const node = makeNode();
    const rootSession = makeSession({ id: "sess_root" });
    const childSessions = Array.from({ length: 13 }, (_, idx) =>
      makeSession({
        id: `sess_child_${idx + 1}`,
        parentSessionId: "sess_root",
        title: `Child Task ${idx + 1}`,
      }),
    );

    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(RightInspector, {
          hubUrl: "http://127.0.0.1:8787",
          theme: "light",
          tab: "child",
          onChangeTab: () => undefined,
          maximized: false,
          onToggleMaximize: () => undefined,
          onClose: () => undefined,
          session: rootSession,
          bot,
          node,
          nodes: [node],
          bots: [bot],
          childSessions,
          activeChildSessionId: null,
          onSelectChildSession: () => undefined,
          onPromoteChildToMain: () => undefined,
          onEditBotKnowledge: () => undefined,
          onRefresh: () => undefined,
        }),
      ),
    );

    expect(html).toContain("v2-inspector-tablist-fit");
    expect(html).toContain("v2-inspector-tab-fit");
    expect(html).toContain(">文件<");
    expect(html).toContain(">网页<");
    expect(html).toContain(">变更<");
    expect(html).toContain(">旁聊<");
    expect(html).toContain(">产物<");
    expect(html).toContain('data-testid="inspector-more-tabs-trigger" data-active="true"');
    expect(html).not.toContain(">终端<");

    const css = readFileSync(join(SRC_ROOT, "styles", "split-view-v2.css"), "utf8");
    expect(css).toMatch(/\.v2-inspector-tab\.v2-inspector-tab-fit\s*\{[^}]*flex:\s*0 0 auto/s);
    expect(css).toMatch(
      /\.v2-inspector-tab\.v2-inspector-tab-fit\s+\.v2-inspector-tab-label\s*\{[^}]*white-space:\s*nowrap;[^}]*flex-shrink:\s*0/s,
    );
    expect(css).toMatch(
      /\.v2-inspector-tab\.v2-inspector-tab-fit\s+\.v2-inspector-tab-badge\s*\{[^}]*padding:\s*0 4px;[^}]*font-size:\s*10px/s,
    );
  });

  it("ChildReportCard renders split-view button beside full-view button and comfortable GFM table rules", () => {
    const html = renderToStaticMarkup(
      createElement(ChildReportCard, {
        report: {
          key: "child-report-ev-1",
          eventId: "ev_1",
          botName: "ReviewBot",
          childSessionId: "sess_child_42",
          status: "completed",
          finalBody: "| Module | Status | Notes |\n| --- | --- | --- |\n| SplitView | PASS | Clean side-by-side layout |",
          heartbeats: [],
          createdAt: 1_750_000_050_000,
        },
        theme: "light",
        onOpenChildSession: () => undefined,
      }),
    );

    expect(html).toContain('data-testid="child-report-split-btn"');
    expect(html).toContain("分屏查看");
    expect(html).toContain("查看子会话全文");
    expect(html).toContain("nous-child-report-body");

    const css = readFileSync(join(SRC_ROOT, "styles", "split-view-v2.css"), "utf8");
    expect(css).toMatch(
      /\.nous-child-report-body\s+\.nous-markdown\s+th,\s*\.nous-child-report-body\s+\.nous-markdown\s+td\s*\{[^}]*min-width:\s*96px;[^}]*word-break:\s*normal;[^}]*overflow-wrap:\s*break-word/s,
    );
  });

  it("SplitSessionPane integrates swap, promote, and close actions inside ConversationHeader with zero 34px strip", () => {
    const bot = makeBot({ id: "bot_b", name: "BetaBot" });
    const node = makeNode();
    const splitSess = makeSession({
      id: "sess_secondary_2",
      botId: "bot_b",
      title: "Secondary Analysis",
    });

    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(SplitSessionPane, {
          hubUrl: "http://127.0.0.1:8787",
          resolvedTheme: "light",
          session: splitSess,
          focused: true,
          inspectorOpen: false,
          nodes: [node],
          bots: [bot],
          sessions: [splitSess],
          projects: [],
          workstreams: [],
          inbox: null,
          nodeById: new Map([[node.id, node]]),
          liveTextBySession: {},
          liveThinkingBySession: {},
          liveStepUsageBySession: {},
          liveRolloverEvent: null,
          eventTick: 0,
          lastEventSessionId: null,
          reconnectTick: 0,
          onFocusPane: () => undefined,
          onSwapPanes: () => undefined,
          onPromoteToPrimary: () => undefined,
          onCloseSplit: () => undefined,
          onChangeSplitSession: () => undefined,
          onOpenFile: () => undefined,
          onOpenBot: () => undefined,
          onOpenWorkstream: () => undefined,
          onPromoteToWorkstream: () => undefined,
          onOpenBrowserTakeover: () => undefined,
          onOpenInspector: () => undefined,
          onCreateNewSessionForBot: () => undefined,
          onRefresh: () => undefined,
          onConsumeLiveRollover: () => undefined,
        }),
      ),
    );

    expect(html).toContain('data-testid="split-session-pane"');
    expect(html).toContain('data-pane-focused="true"');
    expect(html).not.toContain('data-testid="split-pane-strip"');
    expect(html).toContain('data-testid="split-pane-header-badge"');
    expect(html).toContain('data-testid="split-pane-header-controls"');
    expect(html).toContain("BetaBot");
    expect(html).toContain("Secondary Analysis");
    expect(html).toContain('data-testid="split-pane-swap-btn"');
    expect(html).toContain('data-testid="split-pane-promote-btn"');
    expect(html).toContain('data-testid="split-pane-close-btn"');
  });
});
