import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { RightInspector } from "./components/RightInspector.js";
import { shouldHandleConversationFindShortcut } from "./components/conversation/ConversationStreamList.js";
import { shouldHandleNativeDropForPane } from "./components/conversation/useConversationActions.js";
import {
  FILE_PREVIEW_LINE_HEIGHT_PX,
  FILE_PREVIEW_MAX_HIGHLIGHT_LINES,
  computeVirtualizedLineWindow,
  findMatchingSourceLines,
  formatFileQuoteReference,
  highlightSourceLines,
  parseHighlightedHtmlToLineTokens,
  resolveFileHighlightLanguage,
  resolveNextLineSelection,
} from "./components/inspector/file-preview-helpers.js";
import {
  NeedsYouDrawer,
  handleNeedsYouDrawerKeyDown,
  stepNeedsYouTriageIndex,
} from "./components/layout/NeedsYouDrawer.js";
import { SplitSessionPane } from "./components/layout/SplitSessionPane.js";
import { buildShortcutGroups } from "./components/ui/ShortcutCheatSheetModal.js";
import {
  SPLIT_SESSION_ID_STORAGE_KEY,
  readSavedSplitSessionId,
  saveSplitSessionId,
} from "./hooks/useCockpitNavigation.js";
import type {
  BotSummary,
  ClientDeviceRecord,
  InboxPayload,
  NodeSummary,
  SessionSummary,
} from "./lib/api.js";
import {
  EMPTY_SESSION_LIVE_SNAPSHOT,
  createLiveStreamStore,
} from "./lib/live-stream-store.js";
import { resolveEffectiveNeedsYouFilter } from "./views/NeedsYouView.js";
import {
  DEFAULT_OBSERVATORY_PRICING_RATES,
  buildObservatoryUsageCsv,
  escapeCsvField,
  estimateObservatoryUsdSpend,
  formatEstimatedUsd,
  resolveObservatoryCostDisplay,
  shouldSkipInitialObservatoryFetch,
} from "./views/ObservatoryView.js";
import {
  detectNewlyPairedDevice,
  shouldFetchSettingsSectionData,
} from "./views/SettingsView.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));
const originalSessionStorage = globalThis.sessionStorage;

afterEach(() => {
  vi.restoreAllMocks();
  if (originalSessionStorage === undefined) {
    delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  } else {
    Object.defineProperty(globalThis, "sessionStorage", {
      value: originalSessionStorage,
      configurable: true,
      writable: true,
    });
  }
});

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_primary",
    botId: "bot_1",
    nodeId: "node_1",
    provider: "codex",
    model: "gpt-5",
    effort: "high",
    status: "idle",
    generation: 1,
    title: "Primary Session",
    turnCount: 2,
    totalInputTokens: 2000,
    totalCachedTokens: 800,
    totalOutputTokens: 600,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_100_000,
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
    homeDir: "/workspace",
    updatedAt: 1_750_000_000_000,
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_1",
    name: "linux-box",
    platform: "linux",
    arch: "x64",
    status: "online",
    lastHeartbeat: 1_750_000_000_000,
    cpuLoadPct: 12,
    memoryUsedMb: 2048,
    capabilities: {
      acpProviders: ["codex"],
      osSandbox: "none",
      cow: "none",
      herdrCore: true,
      agentBrowser: false,
      chromiumAvailable: false,
    },
    ...overrides,
  };
}

describe("@nous/web Perf, Split View, File Preview, Needs You & Polish", () => {
  // =========================================================================
  // 1. [P0 Perf] 60fps External Live Stream Store & Render Isolation
  // =========================================================================
  it("isolates 60fps streaming deltas per session so AppShell, CockpitSidebar, RightInspector, and idle SplitSessionPane get 0 notifications", () => {
    const store = createLiveStreamStore();

    // Simulate render counters for active streaming session vs idle split session & shell components
    let activePaneRenders = 0;
    let idleSplitPaneRenders = 0;
    let inspectorCollabOtherSessionRenders = 0;
    let inspectorCollabMatchingSessionRenders = 0;

    const unsubActive = store.subscribeSession("sess_streaming", () => {
      activePaneRenders += 1;
    });
    const unsubIdleSplit = store.subscribeSession("sess_idle_split", () => {
      idleSplitPaneRenders += 1;
    });
    const unsubCollabOther = store.subscribeStepUsage((changedIds) => {
      if (changedIds.has("sess_unrelated")) {
        inspectorCollabOtherSessionRenders += 1;
      }
    });
    const unsubCollabMatch = store.subscribeStepUsage((changedIds) => {
      if (changedIds.has("sess_streaming")) {
        inspectorCollabMatchingSessionRenders += 1;
      }
    });

    // Blast 120 rapid 60fps text & thinking delta frames + stream rate ticks to sess_streaming
    for (let i = 0; i < 60; i++) {
      store.appendTextBatch({ sess_streaming: `tok_${i} ` });
      store.appendThinkingBatch({ sess_streaming: `plan_${i} ` });
      store.setStreamRates({
        sess_streaming: { active: true, tokensPerSec: 40 + (i % 10), ttftMs: 210 },
      });
    }

    // Active session received updates; idle split pane & unrelated listeners stayed at strictly 0!
    expect(activePaneRenders).toBeGreaterThan(0);
    expect(idleSplitPaneRenders).toBe(0);
    expect(inspectorCollabOtherSessionRenders).toBe(0);
    expect(inspectorCollabMatchingSessionRenders).toBe(0);

    // Snapshot for idle split pane remains referentially identical EMPTY_SESSION_LIVE_SNAPSHOT
    expect(store.getSessionSnapshot("sess_idle_split")).toBe(EMPTY_SESSION_LIVE_SNAPSHOT);
    expect(store.getSessionSnapshot("sess_streaming").liveText).toContain("tok_59 ");
    expect(store.getSessionSnapshot("sess_streaming").liveThinking).toContain("plan_59 ");

    // Step usage updates notify ONLY matching step-usage subscribers & the owning session
    store.setStepUsageBatch({
      sess_streaming: {
        sessionId: "sess_streaming",
        inputTokens: 12_000,
        cachedTokens: 6_000,
        uncachedInputTokens: 6_000,
        outputTokens: 800,
        currentContextTokens: 12_800,
        updatedAt: 1_750_000_001_000,
      },
    });
    expect(idleSplitPaneRenders).toBe(0);
    expect(inspectorCollabOtherSessionRenders).toBe(0);
    expect(inspectorCollabMatchingSessionRenders).toBe(1);

    // Terminal clear + prune keep idle pane untouched
    store.clearSessionLiveBuffers("sess_streaming");
    expect(store.getSessionSnapshot("sess_streaming").liveText).toBe("");
    expect(idleSplitPaneRenders).toBe(0);

    store.pruneForSessions([makeSession({ id: "sess_streaming", status: "idle" })]);
    expect(store.getSessionSnapshot("sess_streaming")).toBe(EMPTY_SESSION_LIVE_SNAPSHOT);
    expect(idleSplitPaneRenders).toBe(0);

    unsubActive();
    unsubIdleSplit();
    unsubCollabOther();
    unsubCollabMatch();

    // Structural guarantees: App.tsx never holds high-frequency live WS state, SplitSessionPane is memoized,
    // MarkdownRenderer disables detect:true during streaming, and InspectorWebPreviewPane gates MutationObserver.
    const appSrc = readFileSync(join(SRC_ROOT, "App.tsx"), "utf8");
    const wsHookSrc = readFileSync(join(SRC_ROOT, "hooks", "useHubWebSocket.ts"), "utf8");
    const splitSrc = readFileSync(join(SRC_ROOT, "components", "layout", "SplitSessionPane.tsx"), "utf8");
    const mdSrc = readFileSync(join(SRC_ROOT, "components", "MarkdownRenderer.tsx"), "utf8");
    const webPreviewSrc = readFileSync(
      join(SRC_ROOT, "components", "inspector", "InspectorWebPreviewPane.tsx"),
      "utf8",
    );

    expect(appSrc).not.toContain("ws.liveTextBySession");
    expect(appSrc).not.toContain("ws.liveThinkingBySession");
    expect(appSrc).not.toContain("ws.liveStreamRateBySession");
    expect(wsHookSrc).not.toContain("setLiveTextBySession");
    expect(wsHookSrc).toContain("liveStreamStore.appendTextBatch");
    expect(splitSrc).toContain("memo(SplitSessionPaneInner)");
    expect(typeof SplitSessionPane).toBe("object"); // React.memo wrapper
    expect(mdSrc).toMatch(/REHYPE_PLUGINS_STREAMING\s*=\s*\[[\s\S]*?detect:\s*false/);
    expect(webPreviewSrc).toContain("!useNativeWebview || !active || !nativeAttached");
  });

  // =========================================================================
  // 2. [P0/P1 UX] Split View Collisions, Inspector Sync & Shortcuts
  // =========================================================================
  it("scopes Cmd+F & native file drop to focused pane, syncs RightInspector pill, persists splitSessionId, and documents shortcuts", () => {
    // 1. Cmd+F strictly scoped to focused pane & yields to InspectorFilesPane
    const cmdF = { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: "f" };
    expect(shouldHandleConversationFindShortcut(cmdF, { isFocusedPane: true, activeElement: null })).toBe(true);
    expect(shouldHandleConversationFindShortcut(cmdF, { isFocusedPane: false, activeElement: null })).toBe(false);

    const fakeFilePaneEl = {
      closest: (sel: string) => (sel === '[data-testid="inspector-files-pane"]' ? ({} as Element) : null),
    } as unknown as Element;
    expect(
      shouldHandleConversationFindShortcut(cmdF, {
        isFocusedPane: true,
        activeElement: fakeFilePaneEl,
      }),
    ).toBe(false);

    // 2. Native Tauri file drop strictly scoped to focused pane
    expect(shouldHandleNativeDropForPane(true)).toBe(true);
    expect(shouldHandleNativeDropForPane(false)).toBe(false);

    // 3. sessionStorage persistence for splitSessionId
    const sessStore = new Map<string, string>();
    Object.defineProperty(globalThis, "sessionStorage", {
      value: {
        getItem: (k: string) => sessStore.get(k) ?? null,
        setItem: (k: string, v: string) => sessStore.set(k, v),
        removeItem: (k: string) => sessStore.delete(k),
      },
      configurable: true,
      writable: true,
    });
    expect(readSavedSplitSessionId()).toBeNull();
    saveSplitSessionId("sess_right_pane");
    expect(sessStore.get(SPLIT_SESSION_ID_STORAGE_KEY)).toBe("sess_right_pane");
    expect(readSavedSplitSessionId()).toBe("sess_right_pane");
    saveSplitSessionId(null);
    expect(readSavedSplitSessionId()).toBeNull();

    // 4. RightInspector renders compact pane/session pill when Split View is open
    const secondarySession = makeSession({ id: "sess_right_pane", title: "Secondary Review" });
    const bot = makeBot();
    const node = makeNode();
    const inspectorHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(RightInspector, {
          hubUrl: "http://127.0.0.1:8787",
          theme: "light",
          tab: "info",
          onChangeTab: () => undefined,
          maximized: false,
          onToggleMaximize: () => undefined,
          onClose: () => undefined,
          session: secondarySession,
          bot,
          node,
          nodes: [node],
          bots: [bot],
          splitPaneIndicator: {
            pane: "secondary",
            sessionId: "sess_right_pane",
            sessionTitle: "Secondary Review",
          },
          childSessions: [],
          activeChildSessionId: null,
          onSelectChildSession: () => undefined,
          onPromoteChildToMain: () => undefined,
          onEditBotKnowledge: () => undefined,
          onRefresh: () => undefined,
        }),
      ),
    );
    expect(inspectorHtml).toContain('data-testid="inspector-split-pane-pill"');
    expect(inspectorHtml).toContain('data-pane="secondary"');
    expect(inspectorHtml).toContain("右屏");
    expect(inspectorHtml).toContain("Secondary Review");

    // 5. ShortcutCheatSheetModal documents Cmd+F, Cmd+Click, and Shift+Esc
    const macGroups = buildShortcutGroups(true);
    const macAllKeys = macGroups.flatMap((g) => g.items.flatMap((i) => i.keys));
    expect(macAllKeys).toContain("⌘F");
    expect(macAllKeys).toContain("⌘+点击");
    expect(macAllKeys).toContain("Shift+Esc");

    const winGroups = buildShortcutGroups(false);
    const winAllKeys = winGroups.flatMap((g) => g.items.flatMap((i) => i.keys));
    expect(winAllKeys).toContain("Ctrl+F");
    expect(winAllKeys).toContain("Ctrl+点击");
    expect(winAllKeys).toContain("Shift+Esc");

    // 6. CommandPalette exposes Alt+Enter & split-view button affordance
    const cmdkSrc = readFileSync(join(SRC_ROOT, "components", "CommandPalette.tsx"), "utf8");
    expect(cmdkSrc).toContain("e.altKey");
    expect(cmdkSrc).toContain("cmdk-split-session-");
  });

  // =========================================================================
  // 3. [P1 UX] Universal File Preview Upgrade
  // =========================================================================
  it("maps extensions to explicit hljs languages, safely highlights/virtualizes 5,000+ lines, and supports Shift+Click range quotes & in-file search", () => {
    // 1. Explicit extension -> language map
    expect(resolveFileHighlightLanguage("apps/web/src/App.tsx")).toBe("typescript");
    expect(resolveFileHighlightLanguage("scripts/build.py")).toBe("python");
    expect(resolveFileHighlightLanguage("src-tauri/src/main.rs")).toBe("rust");
    expect(resolveFileHighlightLanguage("Dockerfile")).toBe("dockerfile");
    expect(resolveFileHighlightLanguage("Makefile")).toBe("makefile");
    expect(resolveFileHighlightLanguage("README.unknownext")).toBeNull();

    // 2. Multi-line highlighted token parsing (ZERO dangerouslySetInnerHTML!)
    const sampleLines = [
      "/* multi-line",
      "   comment <script>alert(1)</script> */",
      "export const answer = 42;",
    ];
    const hl = highlightSourceLines(sampleLines, "typescript");
    expect(hl).not.toBeNull();
    expect(hl!.length).toBe(3);
    expect(hl![0]!.some((t) => t.className?.includes("hljs-comment"))).toBe(true);
    expect(hl![1]!.some((t) => t.className?.includes("hljs-comment"))).toBe(true);
    expect(hl![1]!.map((t) => t.text).join("")).toContain("<script>alert(1)</script>");
    expect(hl![2]!.some((t) => t.className?.includes("hljs-keyword") && t.text === "export")).toBe(true);

    // Verify multi-line span splitter preserves className across every line
    const parsedMultiLine = parseHighlightedHtmlToLineTokens('<span class="hljs-comment">a\nb\nc</span>');
    expect(parsedMultiLine).toEqual([
      [{ text: "a", className: "hljs-comment" }],
      [{ text: "b", className: "hljs-comment" }],
      [{ text: "c", className: "hljs-comment" }],
    ]);

    // 3. Safe plain-text fallback above FILE_PREVIEW_MAX_HIGHLIGHT_LINES (5,000)
    const hugeLines = Array.from({ length: FILE_PREVIEW_MAX_HIGHLIGHT_LINES + 1 }, (_, i) => `const x${i} = ${i};`);
    expect(highlightSourceLines(hugeLines, "typescript")).toBeNull();

    // 4. Virtualization slice math for large files
    const topWindow = computeVirtualizedLineWindow({
      totalLines: 6_000,
      scrollTop: 0,
      viewportHeight: 400,
      lineHeight: FILE_PREVIEW_LINE_HEIGHT_PX,
      overscan: 20,
    });
    expect(topWindow.startIndex).toBe(0);
    expect(topWindow.endIndex).toBe(40); // 20 visible + 20 overscan
    expect(topWindow.topSpacerHeight).toBe(0);
    expect(topWindow.bottomSpacerHeight).toBe((6_000 - 40) * FILE_PREVIEW_LINE_HEIGHT_PX);

    const midWindow = computeVirtualizedLineWindow({
      totalLines: 6_000,
      scrollTop: 3_000 * FILE_PREVIEW_LINE_HEIGHT_PX,
      viewportHeight: 400,
      lineHeight: FILE_PREVIEW_LINE_HEIGHT_PX,
      overscan: 10,
    });
    expect(midWindow.startIndex).toBe(2_990);
    expect(midWindow.endIndex).toBe(3_030);
    expect(midWindow.topSpacerHeight).toBe(2_990 * FILE_PREVIEW_LINE_HEIGHT_PX);
    expect(midWindow.bottomSpacerHeight).toBe((6_000 - 3_030) * FILE_PREVIEW_LINE_HEIGHT_PX);

    // 5. Shift+Click line-range selection & quote formatting
    const firstClick = resolveNextLineSelection(null, null, 12, false);
    expect(firstClick).toEqual({ range: { startLine: 12, endLine: 12 }, nextAnchor: 12 });

    const shiftExtendDown = resolveNextLineSelection(firstClick.range, firstClick.nextAnchor, 25, true);
    expect(shiftExtendDown).toEqual({ range: { startLine: 12, endLine: 25 }, nextAnchor: 12 });

    const shiftExtendUp = resolveNextLineSelection(shiftExtendDown.range, shiftExtendDown.nextAnchor, 5, true);
    expect(shiftExtendUp).toEqual({ range: { startLine: 5, endLine: 12 }, nextAnchor: 12 });

    expect(
      formatFileQuoteReference("/repo/apps/web/src/App.tsx", { startLine: 12, endLine: 25 }, "/repo"),
    ).toBe("@apps/web/src/App.tsx#L12-L25");
    expect(
      formatFileQuoteReference("/repo/apps/web/src/App.tsx", { startLine: 12, endLine: 12 }, "/repo"),
    ).toBe("@apps/web/src/App.tsx#L12");

    // 6. In-file search matches (1-indexed, case-insensitive)
    expect(findMatchingSourceLines(["Alpha", "beta alpha", "gamma", "ALPHA"], "alpha")).toEqual([1, 2, 4]);
  });

  // =========================================================================
  // 4. [P1 UX/A11y] Needs You Auto-Reset & Drawer Focus-Trap / Keyboard Triage
  // =========================================================================
  it("auto-resets Needs You filter to 'all' when filtered category hits 0 and traps focus / handles J/K/O in NeedsYouDrawer", () => {
    // 1. Filter auto-reset prevents empty dead-end after resolving last item in category
    expect(
      resolveEffectiveNeedsYouFilter("approvals", {
        total: 2,
        decisions: 2,
        approvals: 0,
        takeovers: 0,
        drafts: 0,
        terminals: 0,
        nodes: 0,
        failed: 0,
      }),
    ).toBe("all");

    expect(
      resolveEffectiveNeedsYouFilter("approvals", {
        total: 2,
        decisions: 1,
        approvals: 1,
        takeovers: 0,
        drafts: 0,
        terminals: 0,
        nodes: 0,
        failed: 0,
      }),
    ).toBe("approvals");

    // SSR test: NeedsYouDrawer opened with initialFilter="approvals" when approvals=0 & decisions=1 immediately shows decisions
    const inboxWithDecisionOnly: InboxPayload = {
      generatedAt: 1_750_000_000_000,
      pendingDecisions: [
        {
          id: "dec_1",
          sessionId: "sess_dec",
          botId: "bot_1",
          title: "Choose deployment target",
          question: "Which cluster?",
          options: [{ id: "opt_a", label: "Staging" }],
          multiSelect: false,
          allowCustomText: false,
          status: "pending",
          requestedGeneration: 1,
          createdAt: 1_750_000_000_000,
        },
      ],
      pendingApprovals: [],
      pendingTakeovers: [],
      pendingDrafts: [],
      pendingTerminalAttention: [],
      offlineNodes: [],
      failedJobs: [],
      totalCount: 1,
    };

    const drawerHtml = renderToStaticMarkup(
      createElement(NeedsYouDrawer, {
        open: true,
        onClose: () => undefined,
        onExpandFullView: () => undefined,
        hubUrl: "http://127.0.0.1:8787",
        inbox: inboxWithDecisionOnly,
        bots: [makeBot()],
        nodes: [makeNode()],
        initialFilter: "approvals",
        onOpenSession: () => undefined,
      }),
    );
    expect(drawerHtml).toContain('data-testid="drawer-decisions-section"');
    expect(drawerHtml).not.toContain("当前筛选分类下暂无待处理事项");
    expect(drawerHtml).toContain('data-testid="drawer-keyboard-hint"');

    // 2. Focus trap (Tab / Shift+Tab) + Escape + J/K/O triage
    const firstFocus = vi.fn();
    const lastFocus = vi.fn();
    const firstBtn = { focus: firstFocus, getAttribute: () => null, hidden: false, style: {} } as unknown as HTMLElement;
    const lastBtn = { focus: lastFocus, getAttribute: () => null, hidden: false, style: {} } as unknown as HTMLElement;
    const fakeContainer = {
      querySelectorAll: () => [firstBtn, lastBtn],
      contains: (node: unknown) => node === firstBtn || node === lastBtn,
      focus: vi.fn(),
    } as unknown as HTMLElement;

    const tabPrevent = vi.fn();
    expect(
      handleNeedsYouDrawerKeyDown(
        { key: "Tab", shiftKey: false, preventDefault: tabPrevent },
        vi.fn(),
        { container: fakeContainer, activeElement: lastBtn },
      ),
    ).toBe(true);
    expect(tabPrevent).toHaveBeenCalledTimes(1);
    expect(firstFocus).toHaveBeenCalledTimes(1);

    const shiftTabPrevent = vi.fn();
    expect(
      handleNeedsYouDrawerKeyDown(
        { key: "Tab", shiftKey: true, preventDefault: shiftTabPrevent },
        vi.fn(),
        { container: fakeContainer, activeElement: firstBtn },
      ),
    ).toBe(true);
    expect(shiftTabPrevent).toHaveBeenCalledTimes(1);
    expect(lastFocus).toHaveBeenCalledTimes(1);

    // J / K stepping + O opening session (ignored when typing inside input)
    expect(stepNeedsYouTriageIndex(-1, 3, "j")).toBe(0);
    expect(stepNeedsYouTriageIndex(0, 3, "j")).toBe(1);
    expect(stepNeedsYouTriageIndex(2, 3, "j")).toBe(0);
    expect(stepNeedsYouTriageIndex(0, 3, "k")).toBe(2);

    const onStepCard = vi.fn();
    const onOpenFocusedSession = vi.fn().mockReturnValue(true);
    expect(
      handleNeedsYouDrawerKeyDown(
        { key: "j", preventDefault: vi.fn(), target: null },
        vi.fn(),
        { onStepCard, onOpenFocusedSession },
      ),
    ).toBe(true);
    expect(onStepCard).toHaveBeenCalledWith("j");

    expect(
      handleNeedsYouDrawerKeyDown(
        { key: "o", preventDefault: vi.fn(), target: null },
        vi.fn(),
        { onStepCard, onOpenFocusedSession },
      ),
    ).toBe(true);
    expect(onOpenFocusedSession).toHaveBeenCalledTimes(1);

    const fakeInputTarget = { tagName: "INPUT", closest: () => null } as unknown as Element;
    expect(
      handleNeedsYouDrawerKeyDown(
        { key: "j", preventDefault: vi.fn(), target: fakeInputTarget },
        vi.fn(),
        { onStepCard, onOpenFocusedSession },
      ),
    ).toBe(false);
  });

  // =========================================================================
  // 5. [P1/P2 Polish] Settings Lazy Section Fetch, Clipboard & QR Auto-Close
  // =========================================================================
  it("lazy-fetches SettingsView sections, uses copyTextToClipboard & status-danger, and auto-detects newly paired devices", () => {
    expect(shouldFetchSettingsSectionData("appearance")).toEqual({
      fetchClientDevices: false,
      fetchHooksAndRelay: false,
    });
    expect(shouldFetchSettingsSectionData("nodes")).toEqual({
      fetchClientDevices: false,
      fetchHooksAndRelay: false,
    });
    expect(shouldFetchSettingsSectionData("invariants")).toEqual({
      fetchClientDevices: false,
      fetchHooksAndRelay: false,
    });
    expect(shouldFetchSettingsSectionData("hub")).toEqual({
      fetchClientDevices: true,
      fetchHooksAndRelay: false,
    });
    expect(shouldFetchSettingsSectionData("advanced")).toEqual({
      fetchClientDevices: false,
      fetchHooksAndRelay: true,
    });

    const baseline = new Set(["dev_existing"]);
    const existingDevice: ClientDeviceRecord = {
      deviceId: "dev_existing",
      label: "Old Phone",
      platform: "ios",
      publicKeyPem: "PEM",
      fingerprint: "a".repeat(64),
      scopes: ["full"],
      status: "active",
      pairedAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_010_000,
      revokedAt: null,
    };
    const revokedNewDevice: ClientDeviceRecord = {
      ...existingDevice,
      deviceId: "dev_revoked",
      label: "Revoked",
      status: "revoked",
    };
    const freshDevice: ClientDeviceRecord = {
      ...existingDevice,
      deviceId: "dev_new_phone",
      label: "New iPhone",
      status: "active",
    };

    expect(detectNewlyPairedDevice(baseline, [existingDevice, revokedNewDevice])).toBeNull();
    expect(detectNewlyPairedDevice(baseline, [existingDevice, freshDevice])).toEqual(freshDevice);

    const settingsSrc = readFileSync(join(SRC_ROOT, "views", "SettingsView.tsx"), "utf8");
    expect(settingsSrc).not.toContain("var(--status-error)");
    expect(settingsSrc).toContain("var(--status-danger)");
    expect(settingsSrc).not.toContain("navigator.clipboard.writeText");
    expect(settingsSrc).toContain("copyTextToClipboard(");
    expect(settingsSrc).not.toContain('className="spin"');
    expect(settingsSrc).toContain("MOBILE_PAIRING_POLL_INTERVAL_MS");
  });

  // =========================================================================
  // 6. [P1/P2 Polish] Observatory Redundant-Fetch Guard, USD Estimator & CSV
  // =========================================================================
  it("avoids redundant 7d Observatory fetch on mount, estimates USD spend accurately, and escapes CSV safely", () => {
    expect(
      shouldSkipInitialObservatoryFetch({
        range: "7d",
        hasHydratedOverview: true,
        hasFetchedForCurrentHub: false,
      }),
    ).toBe(true);
    expect(
      shouldSkipInitialObservatoryFetch({
        range: "30d",
        hasHydratedOverview: true,
        hasFetchedForCurrentHub: false,
      }),
    ).toBe(false);
    expect(
      shouldSkipInitialObservatoryFetch({
        range: "7d",
        hasHydratedOverview: false,
        hasFetchedForCurrentHub: false,
      }),
    ).toBe(false);
    expect(
      shouldSkipInitialObservatoryFetch({
        range: "7d",
        hasHydratedOverview: true,
        hasFetchedForCurrentHub: true,
      }),
    ).toBe(false);
    expect(
      shouldSkipInitialObservatoryFetch({
        range: "7d",
        hasHydratedOverview: true,
        hasFetchedForCurrentHub: false,
        hydratedRange: "7d",
      }),
    ).toBe(true);
    expect(
      shouldSkipInitialObservatoryFetch({
        range: "7d",
        hasHydratedOverview: true,
        hasFetchedForCurrentHub: false,
        hydratedRange: "all",
      }),
    ).toBe(false);
    expect(
      shouldSkipInitialObservatoryFetch({
        range: "7d",
        hasHydratedOverview: true,
        hasFetchedForCurrentHub: false,
        hydratedRange: null,
      }),
    ).toBe(false);

    // Hybrid & exact cost display resolution + custom-rate override + CSV/UI parity
    const exactCost = resolveObservatoryCostDisplay({
      hubEstimatedCostUsd: 4.23,
      hubKnownCostUsd: 4.23,
      costCoverageRatio: 1,
      totalTokens: { uncachedInput: 600_000, cachedInput: 600_000, output: 150_000 },
      pricingRates: DEFAULT_OBSERVATORY_PRICING_RATES,
    });
    expect(exactCost.mode).toBe("exact");
    expect(exactCost.formatted).toBe("$4.2300");
    expect(exactCost.label).toBe("预估费用 (USD)");

    const hybridDefault = resolveObservatoryCostDisplay({
      hubEstimatedCostUsd: null,
      hubKnownCostUsd: 5.1474,
      costCoverageRatio: 0.006,
      unpricedTokens: { uncachedInput: 1_000_000, cachedInput: 2_000_000, output: 100_000 },
      unpricedModels: ["custom-proxy-llm"],
      totalTokens: { uncachedInput: 1_010_000, cachedInput: 2_010_000, output: 101_000 },
      pricingRates: DEFAULT_OBSERVATORY_PRICING_RATES,
    });
    expect(hybridDefault.mode).toBe("hybrid");
    expect(hybridDefault.label).toBe("混合估算费用");
    expect(hybridDefault.amountUsd).toBeCloseTo(5.1474 + 5.1, 4);
    expect(hybridDefault.formatted).toBe("~$10.25");

    // Updating pricing rates immediately updates hybrid total
    const customRates = {
      uncachedInputPerMillionUsd: 10,
      cachedInputPerMillionUsd: 1,
      outputPerMillionUsd: 30,
    };
    const hybridCustom = resolveObservatoryCostDisplay({
      hubEstimatedCostUsd: null,
      hubKnownCostUsd: 5.1474,
      costCoverageRatio: 0.006,
      unpricedTokens: { uncachedInput: 1_000_000, cachedInput: 2_000_000, output: 100_000 },
      totalTokens: { uncachedInput: 1_010_000, cachedInput: 2_010_000, output: 101_000 },
      pricingRates: customRates,
    });
    // 5.1474 + (10 + 2 + 3) = 20.1474
    expect(hybridCustom.amountUsd).toBeCloseTo(20.1474, 4);
    expect(hybridCustom.formatted).toBe("~$20.15");

    // Explicit override flag forces custom pricing even on 100% Hub-priced windows
    const overridden = resolveObservatoryCostDisplay({
      hubEstimatedCostUsd: 4.23,
      costCoverageRatio: 1,
      totalTokens: { uncachedInput: 1_000_000, cachedInput: 0, output: 0 },
      pricingRates: { ...customRates, overrideHubPricing: true },
    });
    expect(overridden.mode).toBe("fallback");
    expect(overridden.overrideActive).toBe(true);
    expect(overridden.amountUsd).toBeCloseTo(10, 4);

    // CSV matches resolveObservatoryCostDisplay for hybrid & exact rows
    const parityCsv = buildObservatoryUsageCsv({
      range: "7d",
      rates: customRates,
      dailyUsage: [
        {
          date: "2026-12-30",
          uncachedInput: 1_010_000,
          cachedInput: 2_010_000,
          output: 101_000,
          grossInput: 3_020_000,
          steps: 42,
          sessions: 3,
          estimatedCostUsd: null,
          knownCostUsd: 5.1474,
          costCoverageRatio: 0.006,
          unpricedTokens: { uncachedInput: 1_000_000, cachedInput: 2_000_000, output: 100_000 },
        },
      ],
      byBot: [
        {
          botId: "bot_exact",
          name: "ExactBot",
          slug: "exact-bot",
          sessionCount: 1,
          uncachedInput: 100_000,
          cachedInput: 0,
          output: 10_000,
          grossInput: 100_000,
          cacheHitRatio: 0,
          weightedCostUnits: 150_000,
          estimatedCostUsd: 0.45,
          knownCostUsd: 0.45,
          costCoverageRatio: 1,
        },
      ],
    });
    const parityLines = parityCsv.split("\r\n");
    expect(parityLines[1]).toContain(",20.1474");
    expect(parityLines[2]).toContain(",0.4500");

    // USD estimator with default rates ($3/1M uncached, $0.30/1M cached, $15/1M output)
    const usd = estimateObservatoryUsdSpend(
      { uncachedInput: 1_000_000, cachedInput: 2_000_000, output: 100_000 },
      DEFAULT_OBSERVATORY_PRICING_RATES,
    );
    expect(usd).toBeCloseTo(3.0 + 0.6 + 1.5, 6);
    expect(formatEstimatedUsd(usd)).toBe("~$5.10");
    expect(formatEstimatedUsd(0.0025)).toBe("~$0.0025");
    expect(formatEstimatedUsd(0)).toBe("~$0.00");

    // RFC 4180 CSV escaping & spreadsheet formula neutralization
    expect(escapeCsvField("plain")).toBe("plain");
    expect(escapeCsvField('Bot "Alpha", Team\n1')).toBe('"Bot ""Alpha"", Team\n1"');
    expect(escapeCsvField("=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0");
    expect(escapeCsvField("+123")).toBe("'+123");

    const csv = buildObservatoryUsageCsv({
      range: "7d",
      dailyUsage: [
        {
          date: "2026-12-27",
          uncachedInput: 500_000,
          cachedInput: 500_000,
          output: 100_000,
          grossInput: 1_000_000,
          steps: 18,
          sessions: 4,
        },
      ],
      byBot: [
        {
          botId: "bot_1",
          name: 'Dev, "Core" Bot',
          slug: "dev-core",
          sessionCount: 4,
          uncachedInput: 500_000,
          cachedInput: 500_000,
          output: 100_000,
          grossInput: 1_000_000,
          cacheHitRatio: 0.5,
          weightedCostUnits: 950_000,
        },
      ],
    });
    const csvLines = csv.split("\r\n");
    expect(csvLines).toHaveLength(3);
    expect(csvLines[0]).toContain("estimated_usd");
    expect(csvLines[1]).toContain("daily,7d,2026-12-27");
    expect(csvLines[2]).toContain('"Dev, ""Core"" Bot"');

    // Source invariants: lazy anomalies fetch & accessible focus-visible bars without inline outline:"none"
    const obsSrc = readFileSync(join(SRC_ROOT, "views", "ObservatoryView.tsx"), "utf8");
    const indexCss = readFileSync(join(SRC_ROOT, "styles", "index.css"), "utf8");
    expect(obsSrc).toContain('if (subTab !== "anomalies") return;');
    expect(obsSrc).not.toContain('outline: "none"');
    expect(indexCss).toContain(".nous-obs-daily-col:focus-visible");
  });
});
