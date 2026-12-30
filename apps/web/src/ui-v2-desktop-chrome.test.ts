import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clampTitlebarContextMenuPosition,
  computeToastTopOffset,
  CUSTOM_TITLEBAR_HEIGHT_PX,
  runTitlebarContextMenuAction,
  WindowControls,
} from "./components/layout/WindowControls.js";
import { CockpitSidebar, CollapsedSidebarRail } from "./components/layout/CockpitSidebar.js";
import { resolveDesktopNavigateRouteAction } from "./hooks/useAppShellEvents.js";
import {
  syncPrimaryWindowBadgeCount,
  syncPrimaryWindowTrayStatus,
} from "./hooks/useCockpitSessions.js";
import { dispatchPrimaryNativeNotification } from "./hooks/useHubWebSocket.js";
import {
  isInteractiveTitlebarTarget,
  syncDesktopChromeAttributes,
} from "./lib/platform.js";
import {
  closeDesktopWindow,
  DESKTOP_NAVIGATE_ROUTE_EVENT,
  extractValidDesktopNavigateRoute,
  getWindowAlwaysOnTop,
  isDesktopWindowMaximized,
  isValidPopoutHashRoute,
  minimizeDesktopWindow,
  openRouteWindow,
  setTrayStatus,
  setWindowAlwaysOnTop,
  shouldSuppressPrimaryDesktopEffects,
  startDesktopWindowDragging,
  subscribeDesktopNavigateRoute,
  toggleMaximizeDesktopWindow,
  toggleWindowAlwaysOnTop,
  WINDOW_ALWAYS_ON_TOP_CHANGED_EVENT,
} from "./lib/tauri-bridge.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function mockTauriWindow(
  invokeImpl: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>,
) {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const listeners = new Map<string, Set<(evt: Event) => void>>();
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {
      invoke: invokeImpl,
    },
    addEventListener: (type: string, fn: (evt: Event) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (evt: Event) => void) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (evt: Event) => {
      for (const fn of listeners.get(evt.type) ?? []) {
        fn(evt);
      }
      return true;
    },
  };
  return () => {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  };
}

describe("UI v2 Desktop Native Chrome (Windows Custom Titlebar, macOS Vibrancy, Multi-Window)", () => {
  let restoreWindow: (() => void) | null = null;

  afterEach(() => {
    restoreWindow?.();
    restoreWindow = null;
  });

  it("renders WindowControls with drag region and Fluent Minimize/Maximize/Restore/Close buttons", () => {
    const htmlNormal = renderToStaticMarkup(createElement(WindowControls, { title: "Nous" }));
    expect(htmlNormal).toContain('data-testid="desktop-window-controls"');
    expect(htmlNormal).toContain('data-testid="desktop-titlebar-drag"');
    expect(htmlNormal).toContain("data-tauri-drag-region");
    expect(htmlNormal).toContain('data-testid="win-btn-minimize"');
    expect(htmlNormal).toContain('data-testid="win-btn-maximize"');
    expect(htmlNormal).toContain('data-testid="win-btn-close"');
    expect(htmlNormal).toContain('aria-label="最小化窗口"');
    expect(htmlNormal).toContain('aria-label="最大化窗口"');
    expect(htmlNormal).toContain('aria-label="关闭窗口"');
    expect(htmlNormal).toContain('aria-pressed="false"');
    expect(htmlNormal).toContain("nous-win-ctrl-close");

    const htmlMaximized = renderToStaticMarkup(
      createElement(WindowControls, { title: "Nous", initialMaximized: true }),
    );
    expect(htmlMaximized).toContain('aria-label="还原窗口"');
    expect(htmlMaximized).toContain('aria-pressed="true"');
  });

  it("blocks window drag on interactive titlebar targets (buttons, inputs, headings, data-no-drag)", () => {
    expect(isInteractiveTitlebarTarget(null)).toBe(false);
    expect(
      isInteractiveTitlebarTarget({ tagName: "DIV", getAttribute: () => null } as unknown as EventTarget),
    ).toBe(false);
    expect(
      isInteractiveTitlebarTarget({ tagName: "BUTTON", getAttribute: () => null } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isInteractiveTitlebarTarget({ tagName: "INPUT", getAttribute: () => null } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isInteractiveTitlebarTarget({ tagName: "H1", getAttribute: () => null } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isInteractiveTitlebarTarget({
        tagName: "SPAN",
        getAttribute: (name: string) => (name === "data-no-drag" ? "true" : null),
      } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isInteractiveTitlebarTarget({
        tagName: "SVG",
        closest: (selector: string) => (selector.includes("button") ? {} : null),
      } as unknown as EventTarget),
    ).toBe(true);
  });

  it("invokes all desktop window control IPC commands and degrades cleanly outside Tauri", async () => {
    // Graceful no-ops outside Tauri desktop
    expect(await minimizeDesktopWindow()).toBe(false);
    expect(await toggleMaximizeDesktopWindow()).toBeNull();
    expect(await closeDesktopWindow()).toBe(false);
    expect(await isDesktopWindowMaximized()).toBe(false);
    expect(await startDesktopWindowDragging()).toBe(false);
    expect(await openRouteWindow("#/session/sess_1")).toBeNull();

    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "window_minimize":
        case "window_close":
        case "window_start_dragging":
          return undefined;
        case "window_toggle_maximize":
          return true;
        case "window_is_maximized":
          return true;
        case "open_route_window":
          return `nous-popout-${String(args?.hashRoute ?? "").length}abcdef`.slice(0, 20);
        default:
          throw new Error(`unexpected cmd: ${cmd}`);
      }
    });
    restoreWindow = mockTauriWindow(invoke);

    expect(await minimizeDesktopWindow()).toBe(true);
    expect(await toggleMaximizeDesktopWindow()).toBe(true);
    expect(await closeDesktopWindow()).toBe(true);
    expect(await isDesktopWindowMaximized()).toBe(true);
    expect(await startDesktopWindowDragging()).toBe(true);

    const label = await openRouteWindow("#/session/sess_123", "Session Pop-out");
    expect(label).toMatch(/^nous-popout-/);
    expect(invoke).toHaveBeenCalledWith("window_minimize");
    expect(invoke).toHaveBeenCalledWith("window_toggle_maximize");
    expect(invoke).toHaveBeenCalledWith("window_close");
    expect(invoke).toHaveBeenCalledWith("window_is_maximized");
    expect(invoke).toHaveBeenCalledWith("window_start_dragging");
    expect(invoke).toHaveBeenCalledWith("open_route_window", {
      hashRoute: "#/session/sess_123",
      title: "Session Pop-out",
    });

    // Rejects dangerous or non-hash routes before invoking Rust IPC
    const callsBefore = invoke.mock.calls.length;
    for (const badRoute of [
      "",
      "https://evil.com",
      "javascript:alert(1)",
      "#/javascript:alert(1)",
      "#//evil.com",
      "#/session/bad\nroute",
      "#/session/bad route",
    ]) {
      expect(isValidPopoutHashRoute(badRoute)).toBe(false);
      expect(await openRouteWindow(badRoute)).toBeNull();
    }
    expect(invoke.mock.calls.length).toBe(callsBefore);
  });

  it("toggles data-mac-vibrancy and data-custom-titlebar attributes cleanly on document root", () => {
    const attrs = new Map<string, string>();
    const fakeRoot = {
      setAttribute: (k: string, v: string) => {
        attrs.set(k, v);
      },
      removeAttribute: (k: string) => {
        attrs.delete(k);
      },
    };

    // macOS vibrancy active, no custom Windows titlebar
    syncDesktopChromeAttributes({ customTitlebar: false, macVibrancy: true }, fakeRoot);
    expect(attrs.get("data-mac-vibrancy")).toBe("true");
    expect(attrs.has("data-custom-titlebar")).toBe(false);

    // Windows custom titlebar active, no macOS vibrancy
    syncDesktopChromeAttributes({ customTitlebar: true, macVibrancy: false }, fakeRoot);
    expect(attrs.get("data-custom-titlebar")).toBe("true");
    expect(attrs.has("data-mac-vibrancy")).toBe(false);

    // Web / Linux: both cleared
    syncDesktopChromeAttributes({ customTitlebar: false, macVibrancy: false }, fakeRoot);
    expect(attrs.has("data-custom-titlebar")).toBe(false);
    expect(attrs.has("data-mac-vibrancy")).toBe(false);
  });

  it("defines Windows Topbar Fusion Fluent styling (zero 34px top offset hacks) and translucent macOS sidebar vibrancy CSS", () => {
    const css = readFileSync(join(__dirname, "styles", "desktop-chrome-v2.css"), "utf-8");
    expect(css).toContain(".nous-win-titlebar.nous-win-topbar-fused");
    expect(css).toContain("--win-controls-width: 176px;");
    expect(css).not.toContain("--custom-titlebar-height: 34px;");
    expect(css).not.toContain("top: 34px !important");
    expect(css).not.toContain("top: var(--custom-titlebar-height) !important");
    expect(css).toContain(".nous-win-ctrl-close:hover");
    expect(css).toContain("#e81123");
    expect(css).toContain('html[data-mac-vibrancy="true"]');
    expect(css).toContain("color-mix(in srgb, var(--bg-sidebar) 78%, transparent)");
    expect(css).toContain(".nous-vibrancy-canvas-host");
    expect(css).toContain("background: var(--bg-canvas);");
  });

  it("keeps Toaster cleanly below the unified 48px workbench topbar with Windows Topbar Fusion (0px extra bar)", () => {
    expect(CUSTOM_TITLEBAR_HEIGHT_PX).toBe(0);
    expect(computeToastTopOffset(false)).toBe(56);
    expect(computeToastTopOffset(true)).toBe(56);
  });

  it("routes valid nous:navigate-route deep-links (#/session/:id, #/workstream/:id, #/inbox) and ignores invalid/XSS strings", () => {
    const invoke = vi.fn(async () => undefined);
    restoreWindow = mockTauriWindow(invoke);

    const received: string[] = [];
    const unsubscribe = subscribeDesktopNavigateRoute((hashRoute) => {
      received.push(hashRoute);
    });

    const dispatch = (detail: unknown) => {
      window.dispatchEvent(new CustomEvent(DESKTOP_NAVIGATE_ROUTE_EVENT, { detail }));
    };

    // Valid routes (both object detail and string shorthand)
    dispatch({ hashRoute: "#/session/sess_abc-123" });
    dispatch({ hashRoute: "#/workstream/ws_alpha-1" });
    dispatch({ hashRoute: "#/workstreams/ws_beta-2?kind=brief" });
    dispatch({ hashRoute: "#/inbox" });
    dispatch("#/session/sess_plain?kind=approval");

    // Invalid, malformed, or XSS payloads are silently ignored
    for (const bad of [
      null,
      undefined,
      {},
      { hashRoute: "" },
      { hashRoute: "javascript:alert(1)" },
      { hashRoute: "#/javascript:alert(1)" },
      { hashRoute: "#//evil.com/phish" },
      { hashRoute: "#/session/<script>alert(1)</script>" },
      { hashRoute: "#/session/bad'quote" },
      { hashRoute: "#/session/bad\"quote" },
      { hashRoute: "#/session/bad\\slash" },
      { hashRoute: "#/session/bad\nline" },
      { hashRoute: "https://example.com/#/inbox" },
    ]) {
      dispatch(bad);
    }

    expect(received).toEqual([
      "#/session/sess_abc-123",
      "#/workstream/ws_alpha-1",
      "#/workstreams/ws_beta-2?kind=brief",
      "#/inbox",
      "#/session/sess_plain?kind=approval",
    ]);

    unsubscribe();
    dispatch({ hashRoute: "#/inbox" });
    expect(received).toHaveLength(5);

    // Pure action resolver validates route kinds and rejects traversal/XSS IDs
    expect(resolveDesktopNavigateRouteAction("#/session/sess_abc-123")).toEqual({
      type: "navigate",
      route: { kind: "session", sessionId: "sess_abc-123" },
    });
    expect(resolveDesktopNavigateRouteAction("#/workstream/ws_1")).toEqual({
      type: "navigate",
      route: { kind: "workstream", workstreamId: "ws_1" },
    });
    expect(resolveDesktopNavigateRouteAction("#/workstreams/ws_2?kind=brief")).toEqual({
      type: "navigate",
      route: { kind: "workstream", workstreamId: "ws_2" },
    });
    expect(resolveDesktopNavigateRouteAction("#/inbox")).toEqual({ type: "open_inbox" });
    expect(resolveDesktopNavigateRouteAction("#/needs-you")).toEqual({ type: "open_inbox" });

    for (const rejected of [
      "#/session/..",
      "#/session/..%2Fetc",
      "#/session/a..b",
      "#/session/.hidden",
      "#/session/%3Cscript%3E",
      "#/workstream/bad%20id",
      "#/unknown/path",
      "javascript:alert(1)",
    ]) {
      expect(resolveDesktopNavigateRouteAction(rejected)).toBeNull();
    }
    expect(extractValidDesktopNavigateRoute({ hashRoute: "  #/inbox  " })).toBe("#/inbox");
  });

  it("suppresses native notifications, tray status, and badge count on secondary windows while primary forwards pendingCount", async () => {
    const invoke = vi.fn(async () => true);
    restoreWindow = mockTauriWindow(invoke);

    // Secondary window (`isSecondaryWindow: true`) AND unresolved Tauri boot (`desktopInfo === null`)
    // suppress all global desktop writes so pop-out windows never leak mount-time tray/badge IPCs
    expect(shouldSuppressPrimaryDesktopEffects(null, true)).toBe(true);
    expect(shouldSuppressPrimaryDesktopEffects({ isSecondaryWindow: true }, true)).toBe(true);
    expect(shouldSuppressPrimaryDesktopEffects({ isSecondaryWindow: false }, true)).toBe(false);
    expect(shouldSuppressPrimaryDesktopEffects({}, true)).toBe(false);
    expect(shouldSuppressPrimaryDesktopEffects(null, false)).toBe(false);

    expect(dispatchPrimaryNativeNotification(true, "Nous · 待你审批", "L2")).toBe(false);
    expect(
      syncPrimaryWindowBadgeCount({
        isSecondaryWindow: true,
        connState: "connected",
        inboxBadgeCount: 4,
      }),
    ).toBe(false);
    expect(
      syncPrimaryWindowTrayStatus({
        isSecondaryWindow: true,
        wsConnected: true,
        onlineNodes: 2,
        totalNodes: 2,
        activeProfile: "work",
        connState: "connected",
        inboxBadgeCount: 4,
      }),
    ).toBe(false);
    await Promise.resolve();
    expect(invoke).not.toHaveBeenCalled();

    // Primary window (`isSecondaryWindow: false`) forwards notification, badge count, and tray pendingCount
    expect(dispatchPrimaryNativeNotification(false, "Nous · 待你审批", "L2 op")).toBe(true);
    expect(
      syncPrimaryWindowBadgeCount({
        isSecondaryWindow: false,
        connState: "connected",
        inboxBadgeCount: 5,
      }),
    ).toBe(true);
    expect(
      syncPrimaryWindowTrayStatus({
        isSecondaryWindow: false,
        wsConnected: true,
        onlineNodes: 1,
        totalNodes: 2,
        activeProfile: "work",
        connState: "connected",
        inboxBadgeCount: 5,
      }),
    ).toBe(true);
    await Promise.resolve();

    expect(invoke).toHaveBeenCalledWith("send_native_notification", {
      title: "Nous · 待你审批",
      body: "L2 op",
    });
    expect(invoke).toHaveBeenCalledWith("set_badge_count", { count: 5 });
    expect(invoke).toHaveBeenCalledWith("set_tray_status", {
      status: "online",
      tooltip: "Nous (work) · Hub 在线 · 1/2 节点在线",
      pendingCount: 5,
    });

    // Direct setTrayStatus wrapper forwards normalized pendingCount
    await setTrayStatus("degraded", "Nous (work)", 0);
    expect(invoke).toHaveBeenCalledWith("set_tray_status", {
      status: "degraded",
      tooltip: "Nous (work)",
      pendingCount: 0,
    });
  });

  it("never re-invokes getDesktopRuntimeInfo() when toggling CockpitSidebar / CollapsedSidebarRail", async () => {
    const invoke = vi.fn(async (cmd: string) => {
      throw new Error(`unexpected IPC during sidebar toggle: ${cmd}`);
    });
    restoreWindow = mockTauriWindow(invoke);

    const sidebarSrc = readFileSync(
      join(__dirname, "components", "layout", "CockpitSidebar.tsx"),
      "utf-8",
    );
    expect(sidebarSrc).not.toContain("useMacFullscreenSync");
    expect(sidebarSrc).not.toContain("getDesktopRuntimeInfo");
    expect(sidebarSrc).not.toContain("getWindowFullscreenState");

    const expandedHtml = renderToStaticMarkup(
      createElement(CockpitSidebar, {
        hubUrl: "http://127.0.0.1:8787",
        activeProfile: "work",
        switchingHub: false,
        hubSwitcherOpen: false,
        onHubSwitcherOpenChange: () => undefined,
        localProfiles: [],
        savedHubs: [],
        isMacOverlay: true,
        isMobileViewport: false,
        resolvedTheme: "light",
        route: { kind: "inbox" },
        lastBotSubTab: "chats",
        activeSession: null,
        effectiveHighlightedSection: null,
        activeWorkstreams: [],
        archivedWorkstreams: [],
        nonArchivedSessions: [],
        foldedNonArchivedChains: [],
        tempSessionChains: [],
        bots: [],
        projects: [],
        nodes: [],
        nodeById: new Map(),
        botById: new Map(),
        inboxBadgeCount: 0,
        pendingTakeoverCount: 0,
        pendingApprovalsByWorkstreamId: new Map<string, number>(),
        pendingApprovalSessionIds: new Set<string>(),
        totalWorkstreamPendingApprovals: 0,
        wsConnected: true,
        onlineNodes: 1,
        renamingSessionId: null,
        renameDraft: "",
        onChangeRenameDraft: () => undefined,
        onStartRename: () => undefined,
        onCancelRename: () => undefined,
        onCommitRename: async () => undefined,
        onTogglePinSession: async () => undefined,
        onArchiveSession: async () => undefined,
        onDeleteSession: async () => undefined,
        onNavigate: () => undefined,
        onToggleTheme: () => undefined,
        onHideSidebar: () => undefined,
        onCloseMobileDrawer: () => undefined,
        onOpenCmdk: () => undefined,
        onOpenCreateWorkstream: () => undefined,
        onOpenCreateBot: () => undefined,
        onOpenCreateProject: () => undefined,
        onCreateSessionForBot: async () => undefined,
        onConnectLocalProfile: async () => undefined,
        onConnectSavedHub: async () => undefined,
        onDisconnect: async () => undefined,
      }),
    );
    const collapsedHtml = renderToStaticMarkup(
      createElement(CollapsedSidebarRail, {
        isMacOverlay: true,
        route: { kind: "inbox" },
        inboxBadgeCount: 0,
        totalWorkstreamPendingApprovals: 0,
        pendingTakeoverCount: 0,
        wsConnected: true,
        onlineNodes: 1,
        totalNodes: 1,
        inspectorOpen: false,
        onExpandSidebar: () => undefined,
        onOpenCmdk: () => undefined,
        onNavigate: () => undefined,
        onToggleInspector: () => undefined,
      }),
    );

    expect(expandedHtml).toContain('data-testid="sidebar-topbar"');
    expect(collapsedHtml).toContain('data-testid="collapsed-sidebar-rail"');
    await Promise.resolve();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("renders Windows titlebar context menu & Always-on-Top controls and invokes corresponding desktop commands", async () => {
    // Graceful no-ops outside Tauri
    expect(await getWindowAlwaysOnTop()).toBe(false);
    expect(await setWindowAlwaysOnTop(true)).toBeNull();
    expect(await toggleWindowAlwaysOnTop()).toBeNull();

    // Context menu SSR rendering for both normal and pinned+maximized states
    const htmlWithMenu = renderToStaticMarkup(
      createElement(WindowControls, {
        title: "Nous",
        initialMaximized: false,
        initialAlwaysOnTop: false,
        initialContextMenuPosition: { x: 120, y: 20 },
      }),
    );
    expect(htmlWithMenu).toContain('data-testid="win-btn-always-on-top"');
    expect(htmlWithMenu).toContain('data-testid="win-titlebar-context-menu"');
    expect(htmlWithMenu).toContain('data-testid="win-ctx-always-on-top"');
    expect(htmlWithMenu).toContain('data-testid="win-ctx-maximize"');
    expect(htmlWithMenu).toContain('data-testid="win-ctx-minimize"');
    expect(htmlWithMenu).toContain('data-testid="win-ctx-close"');
    expect(htmlWithMenu).toContain("置顶窗口");
    expect(htmlWithMenu).toContain("最大化");
    expect(htmlWithMenu).toContain("最小化");
    expect(htmlWithMenu).toContain("关闭");

    const htmlPinnedMaximized = renderToStaticMarkup(
      createElement(WindowControls, {
        title: "Nous",
        initialMaximized: true,
        initialAlwaysOnTop: true,
        initialContextMenuPosition: { x: 64, y: 16 },
      }),
    );
    expect(htmlPinnedMaximized).toContain('data-pinned="true"');
    expect(htmlPinnedMaximized).toContain("取消置顶窗口");
    expect(htmlPinnedMaximized).toContain("还原");

    // Position clamping keeps menu inside viewport edges
    expect(clampTitlebarContextMenuPosition(1250, 780, 1280, 800)).toEqual({ x: 1068, y: 624 });
    expect(clampTitlebarContextMenuPosition(-10, -5, 1280, 800)).toEqual({ x: 8, y: 8 });

    // Invokes corresponding desktop commands for all context-menu actions & always-on-top wrappers
    let pinnedState = false;
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "get_window_always_on_top":
          return pinnedState;
        case "set_window_always_on_top":
          pinnedState = Boolean(args?.alwaysOnTop);
          return pinnedState;
        case "window_toggle_maximize":
          return true;
        case "window_minimize":
        case "window_close":
          return undefined;
        default:
          throw new Error(`unexpected cmd: ${cmd}`);
      }
    });
    restoreWindow = mockTauriWindow(invoke);

    const aotEvents: boolean[] = [];
    window.addEventListener(WINDOW_ALWAYS_ON_TOP_CHANGED_EVENT, (evt: Event) => {
      const detail = (evt as CustomEvent<{ alwaysOnTop?: boolean }>).detail;
      if (typeof detail?.alwaysOnTop === "boolean") aotEvents.push(detail.alwaysOnTop);
    });

    expect(await runTitlebarContextMenuAction("toggle-always-on-top", false)).toEqual({
      alwaysOnTop: true,
    });
    expect(await runTitlebarContextMenuAction("toggle-maximize", true)).toEqual({
      maximized: true,
    });
    expect(await runTitlebarContextMenuAction("minimize", true)).toEqual({});
    expect(await runTitlebarContextMenuAction("close", true)).toEqual({});
    expect(await toggleWindowAlwaysOnTop()).toBe(false);

    expect(invoke).toHaveBeenCalledWith("set_window_always_on_top", { alwaysOnTop: true });
    expect(invoke).toHaveBeenCalledWith("window_toggle_maximize");
    expect(invoke).toHaveBeenCalledWith("window_minimize");
    expect(invoke).toHaveBeenCalledWith("window_close");
    expect(invoke).toHaveBeenCalledWith("get_window_always_on_top");
    expect(invoke).toHaveBeenCalledWith("set_window_always_on_top", { alwaysOnTop: false });
    expect(aotEvents).toEqual([true, false]);

    // CommandPalette wires desktop "切换窗口置顶" action
    const cmdkSrc = readFileSync(join(__dirname, "components", "CommandPalette.tsx"), "utf-8");
    expect(cmdkSrc).toContain('data-testid="cmdk-toggle-always-on-top"');
    expect(cmdkSrc).toContain("切换窗口置顶");
    expect(cmdkSrc).toContain("toggleWindowAlwaysOnTop");
  });
});
