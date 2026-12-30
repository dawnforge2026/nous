import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  // `@xterm/addon-fit` UMD bundle references `self` at module evaluation time in Node Vitest.
  if (typeof globalThis.self === "undefined") {
    (globalThis as unknown as Record<string, unknown>).self = globalThis;
  }
});

import {
  OPEN_INSPECTOR_TAB_EVENT,
  parseOpenInspectorTabDetail,
  resolveOpenInspectorTabAction,
  TOGGLE_NEEDS_YOU_DRAWER_EVENT,
} from "./hooks/useAppShellEvents.js";
import {
  resolveSendShortcutFromWindowEvent,
  SEND_SHORTCUT_CHANGED_EVENT,
} from "./components/conversation/ConversationComposer.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { ConversationHeader } from "./components/conversation/ConversationHeader.js";
import { SLASH_COMMANDS } from "./components/conversation/helpers.js";
import { RightInspector, type InspectorTab } from "./components/RightInspector.js";
import { SettingsView } from "./views/SettingsView.js";
import {
  hydrateUiDensityPreference,
  loadUiDensity,
  saveUiDensity,
  UI_DENSITY_STORAGE_KEY,
} from "./hooks/useThemeAndViewport.js";
import { triggerPopoutRouteWindow } from "./hooks/useCockpitNavigation.js";
import { loadComposerSendShortcut, saveComposerSendShortcut } from "./lib/ime.js";
import type { BotSummary, NodeSummary, SessionSummary } from "./lib/api.js";
import { computeContextWaterLevel } from "./lib/rollover-chains.js";
import { openRouteWindow } from "./lib/tauri-bridge.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function makeMockStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      store.delete(key);
    },
  };
}

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_int_1",
    slug: "integrator",
    name: "Integrator Bot",
    defaultNodeId: "node_int_1",
    defaultProvider: "claude-code",
    defaultModel: "claude-sonnet-4",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/workspace/bots/integrator",
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_int_1",
    name: "dev-box",
    platform: "linux",
    arch: "x64",
    status: "online",
    lastHeartbeat: 1_750_000_000_000,
    capabilities: {
      acpProviders: ["claude-code"],
      herdrCore: true,
      agentBrowser: true,
      osSandbox: "none",
      cow: "none",
    },
    ...overrides,
  };
}

function makeUnboundSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_unbound_1",
    botId: "bot_int_1",
    nodeId: "node_int_1",
    title: "Unbound Cross-Track Integration Session",
    provider: "claude-code",
    model: "claude-sonnet-4",
    effort: "medium",
    generation: 1,
    status: "idle",
    turnCount: 2,
    totalInputTokens: 12_000,
    totalCachedTokens: 6_000,
    totalOutputTokens: 1_400,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_050_000,
    ...overrides,
  };
}

describe("UI v2 Wave 1 Cross-Track Integration", () => {
  it("parses nous:open-inspector-tab payloads and resolves open vs toggle-close cleanly", () => {
    expect(OPEN_INSPECTOR_TAB_EVENT).toBe("nous:open-inspector-tab");
    expect(TOGGLE_NEEDS_YOU_DRAWER_EVENT).toBe("nous:toggle-needs-you-drawer");

    // String shorthand (e.g. CommandPalette)
    expect(parseOpenInspectorTabDetail("files")).toEqual({
      tab: "files",
      toggle: false,
    });

    // Legacy "terminal" event safely ignored (retired UI surface)
    expect(parseOpenInspectorTabDetail("terminal")).toBeNull();
    expect(parseOpenInspectorTabDetail({ tab: "terminal", toggle: true })).toBeNull();

    // Structured object payload with toggle
    expect(parseOpenInspectorTabDetail({ tab: "diff", toggle: true })).toEqual({
      tab: "diff",
      toggle: true,
    });

    // Structured object payload with file/node context
    expect(
      parseOpenInspectorTabDetail({
        tab: "files",
        filePath: "apps/web/src/App.tsx",
        nodeId: "node_int_1",
      }),
    ).toEqual({
      tab: "files",
      toggle: false,
      ctx: { filePath: "apps/web/src/App.tsx", nodeId: "node_int_1" },
    });

    // Invalid payloads safely ignored
    expect(parseOpenInspectorTabDetail(null)).toBeNull();
    expect(parseOpenInspectorTabDetail("nonexistent-tab")).toBeNull();
    expect(parseOpenInspectorTabDetail({ tab: "invalid" })).toBeNull();

    // Open vs toggle-close resolution
    const toggleDiff = parseOpenInspectorTabDetail({ tab: "diff", toggle: true })!;
    expect(
      resolveOpenInspectorTabAction({
        inspectorOpen: false,
        currentTab: "diff",
        parsed: toggleDiff,
      }),
    ).toBe("open");
    expect(
      resolveOpenInspectorTabAction({
        inspectorOpen: true,
        currentTab: "info",
        parsed: toggleDiff,
      }),
    ).toBe("open");
    expect(
      resolveOpenInspectorTabAction({
        inspectorOpen: true,
        currentTab: "diff",
        parsed: toggleDiff,
      }),
    ).toBe("close");

    // Non-toggle explicit open stays open even when already on that tab
    const openDiff = parseOpenInspectorTabDetail({ tab: "diff", toggle: false })!;
    expect(
      resolveOpenInspectorTabAction({
        inspectorOpen: true,
        currentTab: "diff",
        parsed: openDiff,
      }),
    ).toBe("open");
  });

  it("wires nous:open-inspector-tab and nous:toggle-needs-you-drawer via useAppShellEvents in App.tsx with preventDefault & guards ConversationHeader", () => {
    const appSrc = readFileSync(join(SRC_ROOT, "App.tsx"), "utf8");
    const eventsHookSrc = readFileSync(join(SRC_ROOT, "hooks", "useAppShellEvents.ts"), "utf8");
    const headerSrc = readFileSync(
      join(SRC_ROOT, "components", "conversation", "ConversationHeader.tsx"),
      "utf8",
    );
    const shortcutsSrc = readFileSync(join(SRC_ROOT, "hooks", "useCockpitShortcuts.ts"), "utf8");

    expect(appSrc).toContain("useAppShellEvents(");
    expect(eventsHookSrc).toContain("window.addEventListener(OPEN_INSPECTOR_TAB_EVENT, onOpenInspectorTab)");
    expect(eventsHookSrc).toContain("window.addEventListener(TOGGLE_NEEDS_YOU_DRAWER_EVENT, onToggleNeedsYouDrawer)");
    expect(eventsHookSrc).toContain("evt.preventDefault()");
    expect(eventsHookSrc).toContain("setNeedsYouDrawerOpen((v) => !v)");
    expect(eventsHookSrc).toContain("openInspector(parsed.tab, parsed.ctx)");
    expect(eventsHookSrc).toContain("closeInspectorPanel()");

    // ConversationHeader must respect evt.defaultPrevented so AppShell + ConversationHeader never double-fire
    expect(headerSrc).toContain("if (evt.defaultPrevented) return;");

    // Shortcuts emit cancelable CustomEvents so AppShell preventDefault suppresses DOM fallback clicks
    expect(shortcutsSrc).toContain('new CustomEvent("nous:toggle-needs-you-drawer", { cancelable: true })');
  });

  it("hydrates persisted nous.ui.density on boot before visiting Settings and fixes CSS cascade order", () => {
    const mockRoot = { dataset: {} as DOMStringMap } as unknown as HTMLElement;
    const compactStore = makeMockStorage({ [UI_DENSITY_STORAGE_KEY]: "compact" });

    expect(loadUiDensity(compactStore)).toBe("compact");
    expect(hydrateUiDensityPreference({ storage: compactStore, root: mockRoot })).toBe("compact");
    expect(mockRoot.dataset.density).toBe("compact");

    // Switching back to comfortable persists and updates root immediately
    saveUiDensity("comfortable", { storage: compactStore, root: mockRoot, dispatch: false });
    expect(compactStore.getItem(UI_DENSITY_STORAGE_KEY)).toBe("comfortable");
    expect(mockRoot.dataset.density).toBe("comfortable");

    // Empty / invalid values default to comfortable
    expect(loadUiDensity(makeMockStorage())).toBe("comfortable");
    expect(loadUiDensity(makeMockStorage({ [UI_DENSITY_STORAGE_KEY]: "unexpected" }))).toBe(
      "comfortable",
    );

    // Boot path wiring: both main.tsx and useThemeAndViewport.ts hydrate density on boot
    const mainSrc = readFileSync(join(SRC_ROOT, "main.tsx"), "utf8");
    const themeHookSrc = readFileSync(join(SRC_ROOT, "hooks", "useThemeAndViewport.ts"), "utf8");
    expect(mainSrc).toContain("hydrateUiDensityPreference()");
    expect(themeHookSrc).toContain("hydrateUiDensityPreference()");

    // CSS cascade check: in views-v2.css, `:root` defaults MUST appear BEFORE `[data-density="compact"]` rule
    const viewsCss = readFileSync(join(SRC_ROOT, "styles", "views-v2.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const rootIdx = viewsCss.indexOf(":root {");
    const compactIdx = viewsCss.indexOf('[data-density="compact"]');
    expect(rootIdx).toBeGreaterThan(-1);
    expect(compactIdx).toBeGreaterThan(rootIdx);
  });

  it("enforces deterministic CSS import order (index.css before App/v2 stylesheets) with zero undefined tokens", () => {
    const mainSrc = readFileSync(join(SRC_ROOT, "main.tsx"), "utf8");
    const indexCssImportPos = mainSrc.indexOf('import "./styles/index.css"');
    const appImportPos = mainSrc.indexOf('import { App } from "./App.js"');
    expect(indexCssImportPos).toBeGreaterThan(-1);
    expect(appImportPos).toBeGreaterThan(indexCssImportPos);

    const indexCss = readFileSync(join(SRC_ROOT, "styles", "index.css"), "utf8");
    const convCss = readFileSync(join(SRC_ROOT, "styles", "conversation-v2.css"), "utf8");
    const viewsCss = readFileSync(join(SRC_ROOT, "styles", "views-v2.css"), "utf8");
    const splitCss = readFileSync(join(SRC_ROOT, "styles", "split-view-v2.css"), "utf8");
    const desktopChromeCss = readFileSync(join(SRC_ROOT, "styles", "desktop-chrome-v2.css"), "utf8");

    // RightInspector must import split-view-v2.css AFTER views-v2.css so 5-tab non-clipping fit overrides cleanly
    const inspectorSrc = readFileSync(join(SRC_ROOT, "components", "RightInspector.tsx"), "utf8");
    const viewsImportPos = inspectorSrc.indexOf('import "../styles/views-v2.css"');
    const splitImportPos = inspectorSrc.indexOf('import "../styles/split-view-v2.css"');
    expect(viewsImportPos).toBeGreaterThan(-1);
    expect(splitImportPos).toBeGreaterThan(viewsImportPos);

    const definedVars = new Set<string>();
    for (const src of [indexCss, convCss, viewsCss, splitCss, desktopChromeCss]) {
      for (const match of src.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
        definedVars.add(match[1]!);
      }
    }

    const undefinedVars: string[] = [];
    for (const [label, src] of [
      ["conversation-v2.css", convCss],
      ["views-v2.css", viewsCss],
      ["split-view-v2.css", splitCss],
      ["desktop-chrome-v2.css", desktopChromeCss],
    ] as const) {
      // Only flag var(--foo) WITHOUT fallback values that are not defined in any stylesheet
      for (const match of src.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*\)/g)) {
        const varName = match[1]!;
        if (!definedVars.has(varName)) {
          undefinedVars.push(`${label}:${varName}`);
        }
      }
    }
    expect(undefinedVars).toEqual([]);

    // Wave 2B-2 Windows Topbar Fusion: fused 48px topbars clear right-edge Fluent buttons with zero 34px top offsets
    expect(desktopChromeCss).toContain('html[data-custom-titlebar="true"] .nous-inspector-overlay .v2-inspector-header');
    expect(desktopChromeCss).toContain('html[data-custom-titlebar="true"] [data-testid="needs-you-drawer"] .nous-topbar');
    expect(desktopChromeCss).toContain("padding-right: calc(var(--win-controls-width) + 10px) !important;");
    expect(desktopChromeCss).not.toContain("--custom-titlebar-height");
  });

  it("unifies triggerPopoutRouteWindow and openRouteWindow on the guarded open_route_window Rust IPC contract", async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const invoke = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => "nous-popout-abcd1234");
    const webOpen = vi.fn(() => ({ closed: false }));
    try {
      Object.defineProperty(globalThis, "window", {
        value: {
          location: { origin: "http://127.0.0.1:4173", pathname: "/" },
          __TAURI_INTERNALS__: { invoke },
          open: webOpen,
        },
        configurable: true,
        writable: true,
      });

      const directLabel = await openRouteWindow("#/session/sess_sync_1", "Sync Title");
      expect(directLabel).toBe("nous-popout-abcd1234");

      const popoutRes = await triggerPopoutRouteWindow("/session/sess_sync_2", "Popout Title");
      expect(popoutRes).toEqual({ ok: true, mode: "tauri" });

      expect(invoke).toHaveBeenNthCalledWith(1, "open_route_window", {
        hashRoute: "#/session/sess_sync_1",
        title: "Sync Title",
      });
      expect(invoke).toHaveBeenNthCalledWith(2, "open_route_window", {
        hashRoute: "#/session/sess_sync_2",
        title: "Popout Title",
      });

      // Unsafe routes are rejected before reaching either Tauri IPC or browser window.open
      const callsBefore = invoke.mock.calls.length;
      expect(await triggerPopoutRouteWindow("javascript:alert(1)")).toEqual({
        ok: false,
        mode: "unavailable",
      });
      expect(await triggerPopoutRouteWindow("#//evil.example/session/1")).toEqual({
        ok: false,
        mode: "unavailable",
      });
      expect(invoke.mock.calls.length).toBe(callsBefore);
      expect(webOpen).not.toHaveBeenCalled();
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, "window", {
          value: prevWindow,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  it("syncs SettingsView send-shortcut toggle <-> ConversationComposer live via nous:send-shortcut-changed", () => {
    expect(SEND_SHORTCUT_CHANGED_EVENT).toBe("nous:send-shortcut-changed");

    const storage = makeMockStorage();
    saveComposerSendShortcut("mod_enter", storage);
    expect(loadComposerSendShortcut(storage)).toBe("mod_enter");

    // String payload emitted by SettingsView
    const evtEnter = new CustomEvent(SEND_SHORTCUT_CHANGED_EVENT, { detail: "enter" });
    expect(resolveSendShortcutFromWindowEvent(evtEnter)).toBe("enter");

    const evtModEnter = new CustomEvent(SEND_SHORTCUT_CHANGED_EVENT, { detail: "mod_enter" });
    expect(resolveSendShortcutFromWindowEvent(evtModEnter)).toBe("mod_enter");

    // Object payload form also supported
    const evtObj = new CustomEvent(SEND_SHORTCUT_CHANGED_EVENT, {
      detail: { shortcut: "mod_enter" },
    });
    expect(resolveSendShortcutFromWindowEvent(evtObj)).toBe("mod_enter");

    // Verify SettingsView dispatches and ConversationComposer listens to the exact same event name
    const settingsSrc = readFileSync(join(SRC_ROOT, "views", "SettingsView.tsx"), "utf8");
    const composerSrc = readFileSync(
      join(SRC_ROOT, "components", "conversation", "ConversationComposer.tsx"),
      "utf8",
    );
    expect(settingsSrc).toContain('new CustomEvent("nous:send-shortcut-changed"');
    expect(composerSrc).toContain("window.addEventListener(SEND_SHORTCUT_CHANGED_EVENT, handleShortcutSync)");
  });

  it("renders ConversationHeader inspector toggle cleanly alongside RightInspector 5 tabs + info fallback on unbound session", () => {
    const bot = makeBot();
    const node = makeNode();
    const unboundSession = makeUnboundSession();
    const waterLevel = computeContextWaterLevel(42_000, 200_000);

    // 1. ConversationHeader renders Inspector toggle button cleanly
    const headerHtml = renderToStaticMarkup(
      createElement(ConversationHeader, {
        session: unboundSession,
        bot,
        node,
        project: null,
        activeStreamSessionId: unboundSession.id,
        topBarLeftInset: 0,
        isMacOverlay: false,
        inspectorOpen: false,
        editingTitle: false,
        setEditingTitle: () => undefined,
        titleDraft: unboundSession.title ?? "",
        setTitleDraft: () => undefined,
        onSaveTitle: async () => undefined,
        linkedWorkstream: null,
        selectableWorkstreams: [],
        delegationChildCount: 0,
        workstreamModalOpen: false,
        setWorkstreamModalOpen: () => undefined,
        wsDraftId: "",
        setWsDraftId: () => undefined,
        wsDraftStageTag: "",
        setWsDraftStageTag: () => undefined,
        wsDraftContextMode: "standard",
        setWsDraftContextMode: () => undefined,
        wsIncludeSubtree: true,
        setWsIncludeSubtree: () => undefined,
        savingWsLink: false,
        onOpenWorkstreamModal: () => undefined,
        onSaveWorkstreamLink: async () => undefined,
        onDetachWorkstream: async () => undefined,
        contextWaterLevel: waterLevel,
        rolloverChainInfo: {
          segments: [unboundSession],
          currentIdx: 0,
          latestSegment: unboundSession,
          isViewingOlderSegment: false,
          targetLatestSessionId: unboundSession.id,
        },
        effectiveRolloverCount: 0,
        rolloverBadgeLabel: null,
        onOpenInspector: () => undefined,
      }),
    );
    expect(headerHtml).toContain('data-testid="header-inspector-toggle-btn"');
    expect(headerHtml).toContain('aria-label="查看速览"');

    // Verify ConversationHeader opens "info" (not "diff") by default when closed, avoiding unnecessary diff RPCs on unbound sessions
    const headerSrc = readFileSync(
      join(SRC_ROOT, "components", "conversation", "ConversationHeader.tsx"),
      "utf8",
    );
    expect(headerSrc).toContain('onOpenInspector("info")');

    // 2. RightInspector renders all 4 primary tabs + info fallback cleanly across every tab state (including legacy "terminal" fallback)
    const tabsToCheck: InspectorTab[] = ["info", "diff", "child", "files", "web", "terminal", "schedule"];
    for (const tab of tabsToCheck) {
      const inspectorHtml = renderToStaticMarkup(
        createElement(RightInspector, {
          hubUrl: "http://127.0.0.1:4317",
          theme: "light",
          tab,
          onChangeTab: () => undefined,
          maximized: false,
          onToggleMaximize: () => undefined,
          onClose: () => undefined,
          session: unboundSession,
          bot,
          node,
          project: null,
          nodes: [node],
          bots: [bot],
          workstreams: [],
          childSessions: [],
          activeChildSessionId: null,
          onSelectChildSession: () => undefined,
          onPromoteChildToMain: () => undefined,
          onEditBotKnowledge: () => undefined,
          onRefresh: () => undefined,
        }),
      );
      expect(inspectorHtml).toContain('data-testid="inspector-tablist"');
      expect(inspectorHtml).toContain('data-testid="inspector-tab-files"');
      expect(inspectorHtml).toContain('data-testid="inspector-tab-web"');
      expect(inspectorHtml).toContain('data-testid="inspector-tab-diff"');
      expect(inspectorHtml).toContain('data-testid="inspector-tab-sidechat"');
      expect(inspectorHtml).toContain('data-testid="inspector-tab-deliverables"');
      expect(inspectorHtml).toContain('data-testid="inspector-more-tabs-trigger"');
      expect(inspectorHtml).not.toContain('data-testid="inspector-tab-terminal"');
      expect(inspectorHtml).not.toContain('data-testid="inspector-preview-subbar"');

      if (tab === "info" || tab === "terminal" || tab === "child" || tab === "schedule") {
        expect(inspectorHtml).toContain('data-testid="inspector-more-tabs-trigger" data-active="true"');
      }
    }
  });

  it("wires Wave 3 cross-track seams: SettingsView LinkAndPreviewPrefsCard, root macOS fullscreen sync, per-session linkContext, and retired Terminal UI", () => {
    const remoteNode: NodeSummary = {
      id: "node_remote_linux",
      name: "Remote Linux Box",
      platform: "linux",
      arch: "x64",
      status: "online",
      lastHeartbeat: Date.now(),
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: true,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
    };

    // 1. SettingsView mounts LinkAndPreviewPrefsCard in Appearance & Interaction with connected nodes
    const settingsHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(SettingsView, {
          hubUrl: "http://127.0.0.1:4317",
          activeProfile: "default",
          themePreference: "light",
          resolvedTheme: "light",
          isDesktop: false,
          localProfiles: [],
          savedHubs: [],
          nodes: [remoteNode],
          onChangeThemePreference: () => undefined,
          onConnectLocalProfile: async () => undefined,
          onConnectSavedHub: async () => undefined,
          onSaveHubBookmark: () => undefined,
          onRemoveHubBookmark: () => undefined,
          onDisconnect: async () => undefined,
          onCheckUpdates: () => undefined,
        }),
      ),
    );
    expect(settingsHtml).toContain('data-testid="link-and-preview-prefs-card"');
    expect(settingsHtml).toContain('data-testid="link-policy-system-browser"');
    expect(settingsHtml).toContain('data-testid="link-policy-builtin-dev-preview"');
    expect(settingsHtml).toContain('data-testid="node-ssh-alias-row-node_remote_linux"');
    expect(settingsHtml).toContain("Remote Linux Box");

    // 2. Root-level macOS fullscreen hydration in App.tsx & CenterStage.tsx
    const appSrc = readFileSync(join(SRC_ROOT, "App.tsx"), "utf8");
    const centerStageSrc = readFileSync(join(SRC_ROOT, "components", "layout", "CenterStage.tsx"), "utf8");
    expect(appSrc).toContain("useMacFullscreen(isMacOverlay, conn.desktopInfo?.isFullscreen)");
    expect(appSrc).toContain("isMacFullscreen={isMacFullscreen}");
    expect(appSrc).toContain("isMacOverlay && !isMacFullscreen");
    expect(centerStageSrc).toContain("isMacOverlay && !isMacFullscreen ? 78 : undefined");

    // 3. Per-session cloud-agent linkContext wired through ConversationStage, TurnBlock, RightInspector, Collaboration & Info panes
    const convStageSrc = readFileSync(join(SRC_ROOT, "components", "ConversationStage.tsx"), "utf8");
    const rightInspectorSrc = readFileSync(join(SRC_ROOT, "components", "RightInspector.tsx"), "utf8");
    const collabPanelSrc = readFileSync(
      join(SRC_ROOT, "components", "inspector", "InspectorCollaborationPanel.tsx"),
      "utf8",
    );
    const filesPaneSrc = readFileSync(
      join(SRC_ROOT, "components", "inspector", "InspectorFilesPane.tsx"),
      "utf8",
    );
    expect(convStageSrc).toContain("sessionLinkContext");
    expect(convStageSrc).toContain("linkContext={sessionLinkContext}");
    expect(rightInspectorSrc).toContain("inspectorLinkContext");
    expect(rightInspectorSrc).toContain("onOpenWebPreview={handleOpenWebPreview}");
    expect(collabPanelSrc).toContain("linkContext={linkContext}");
    expect(filesPaneSrc).toContain("linkContext={{");

    // 4. Residual dead Terminal UI entry points are cleanly retired across App, CenterStage, Header, Slash Commands, Project & Workstream views
    expect(appSrc).not.toContain('openInspector("terminal"');
    expect(centerStageSrc).not.toContain('onOpenInspector("terminal"');
    expect(SLASH_COMMANDS.map((item) => item.cmd as string)).not.toContain("/terminal");
    const headerSrc = readFileSync(
      join(SRC_ROOT, "components", "conversation", "ConversationHeader.tsx"),
      "utf8",
    );
    expect(headerSrc).not.toContain("打开终端");
    const projectSrc = readFileSync(join(SRC_ROOT, "views", "ProjectView.tsx"), "utf8");
    expect(projectSrc).not.toContain('onOpenInspector("terminal"');
    const wsWtSrc = readFileSync(
      join(SRC_ROOT, "views", "workstream", "WorkstreamWorktreesTab.tsx"),
      "utf8",
    );
    expect(wsWtSrc).not.toContain('onOpenInspector("terminal"');
  });
});
