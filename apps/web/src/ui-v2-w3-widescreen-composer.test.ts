import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatUploadArtifactError,
  inferClientUploadMimeType,
  isAbortError,
  uploadArtifact,
  type BotSummary,
  type SessionSummary,
} from "./lib/api.js";
import {
  clearSessionComposerDraft,
  COMPOSER_DRAFTS_MAX_ENTRIES,
  COMPOSER_DRAFTS_STORAGE_KEY,
  flushComposerDraftPersistence,
  getSessionComposerDraft,
  hasChainComposerDraft,
  hasSessionComposerDraft,
  resetComposerDraftStoreForTests,
  setSessionComposerDraft,
  updateSessionDraftAttachment,
} from "./lib/composer-drafts.js";
import {
  FULLSCREEN_CHANGED_EVENT,
  subscribeWindowFullscreenChanged,
  syncMacFullscreenAttribute,
} from "./lib/tauri-bridge.js";
import { foldRolloverChains } from "./lib/rollover-chains.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { MarkdownRenderer } from "./components/MarkdownRenderer.js";
import { ChildReportCard } from "./components/conversation/ChildReportCard.js";
import { ConversationComposer } from "./components/conversation/ConversationComposer.js";
import {
  formatAttachmentBytes,
  formatUploadProgressLabel,
  isImageAttachment,
  isVideoAttachment,
  parseExternalDelegationUpdate,
  type PendingAttachment,
} from "./components/conversation/helpers.js";
import { StructuredApprovalCard } from "./components/conversation/StructuredApprovalCard.js";
import {
  computePrependRestoredScrollTop,
  resolveScrollLockStateOnScroll,
  shouldAutoFollowScroll,
} from "./components/conversation/useConversationStream.js";
import { CockpitSidebar, CollapsedSidebarRail } from "./components/layout/CockpitSidebar.js";
import { SidebarSessionRow } from "./components/layout/SidebarSessionRow.js";
import { SettingsView } from "./views/SettingsView.js";
import { WorkstreamListView } from "./views/workstream/WorkstreamListView.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function resolveChromiumExecutable(defaultExecutable?: string): string | undefined {
  if (defaultExecutable && existsSync(defaultExecutable)) {
    return defaultExecutable;
  }
  const cacheDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), ".cache", "ms-playwright"),
    join(homedir(), "Library", "Caches", "ms-playwright"),
  ].filter((d): d is string => Boolean(d && existsSync(d)));

  for (const dir of cacheDirs) {
    try {
      const entries = readdirSync(dir)
        .filter((name) => name.startsWith("chromium_headless_shell-") || name.startsWith("chromium-"))
        .sort()
        .reverse();
      for (const entry of entries) {
        const candidates = [
          join(dir, entry, "chrome-headless-shell-linux64", "chrome-headless-shell"),
          join(dir, entry, "chrome-linux64", "chrome"),
          join(dir, entry, "chrome-linux", "chrome"),
          join(dir, entry, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
          join(dir, entry, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
          join(dir, entry, "chrome-win", "chrome.exe"),
        ];
        for (const c of candidates) {
          if (existsSync(c)) return c;
        }
      }
    } catch {
      // Ignore unreadable cache dirs
    }
  }

  const systemCandidates = [
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  for (const c of systemCandidates) {
    if (existsSync(c)) return c;
  }
  return undefined;
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  const now = Date.now();
  return {
    id: "sess_w3b_1",
    botId: "bot_1",
    nodeId: "node_1",
    projectId: "proj_1",
    title: "Widescreen & Composer 2.0 Test",
    status: "idle",
    provider: "codex",
    model: "gpt-5.4",
    effort: "high",
    turnCount: 3,
    generation: 1,
    totalInputTokens: 12000,
    totalCachedTokens: 8000,
    totalOutputTokens: 2500,
    createdAt: now - 60_000,
    updatedAt: now - 5_000,
    ...overrides,
  };
}

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  const now = Date.now();
  return {
    id: "bot_1",
    name: "Alpha Bot",
    slug: "alpha-bot",
    defaultNodeId: "node_1",
    defaultProvider: "codex",
    defaultModel: "gpt-5.4",
    defaultEffort: "high",
    homeDir: "/workspace/alpha-bot",
    permissionPolicy: "L1",
    updatedAt: now - 10_000,
    ...overrides,
  };
}

afterEach(() => {
  resetComposerDraftStoreForTests({ clearStorage: true });
});

describe("UI v2 Wave 3B — Widescreen Rail, Scroll Stability, macOS Chrome & Composer 2.0", () => {
  // =========================================================================
  // 1. Wide/Prose CSS Grid Rail & Elimination of content-visibility: auto
  // =========================================================================

  it("removes active content-visibility: auto and negative breakout hack from conversation-v2.css", () => {
    const rawCss = readFileSync(join(SRC_ROOT, "styles", "conversation-v2.css"), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    const activeCss = stripCssComments(rawCss);

    // Zero active paint containment or intrinsic-size eviction on turns
    expect(activeCss).not.toContain("content-visibility: auto");
    expect(activeCss).not.toContain("contain-intrinsic-size");

    // Zero negative breakout hack inside wide `@container conv-stage` rail rules
    const wideRuleIdx = activeCss.indexOf("@container conv-stage (min-width: 1180px)");
    expect(wideRuleIdx).toBeGreaterThan(-1);
    const wideRuleEnd = activeCss.indexOf(".nous-md-link-wrap", wideRuleIdx);
    const wideRuleSlice = activeCss.slice(
      wideRuleIdx,
      wideRuleEnd > wideRuleIdx ? wideRuleEnd : wideRuleIdx + 600,
    );
    expect(wideRuleSlice).not.toContain("margin-left: 50%");
    expect(wideRuleSlice).not.toContain("translateX(-50%)");

    // Clean unified prose rail (no jagged wide breakout) + strict WKWebView scroll anchoring disablement
    expect(rawCss).not.toContain("overflow-anchor: auto");
    expect(activeCss).not.toContain("overflow-anchor: auto");
    expect(activeCss).toMatch(/\.nous-stage-scroll\s*\{[^}]*overflow-anchor:\s*none;/);
    expect(activeCss).toMatch(/\.nous-stream-column\s*\{[^}]*overflow-anchor:\s*none;/);
    expect(activeCss).toMatch(/\.nous-turn-item\s*\{[^}]*overflow-anchor:\s*none;/);
    expect(activeCss).toContain("clamp(760px, 64cqi, 960px)");
    expect(activeCss).not.toContain("[wide-start]");
    expect(activeCss).not.toContain("[wide-end]");
    expect(activeCss).toContain(".nous-composer-inner");
  });

  // =========================================================================
  // 2. Bulletproof Scroll Stability Guards
  // =========================================================================

  it("blocks programmatic auto-scroll on idle sessions and when user locked reading", () => {
    // Idle completed session: NEVER auto-scroll even if userAtBottom is true
    expect(
      shouldAutoFollowScroll({
        isRunning: false,
        hasLiveText: false,
        hasLiveThinking: false,
        hasOptimisticMsg: false,
        userAtBottom: true,
        userLockedReading: false,
      }),
    ).toBe(false);

    // Idle session with stale live text prop: still blocked
    expect(
      shouldAutoFollowScroll({
        isRunning: false,
        hasLiveText: true,
        hasLiveThinking: false,
        hasOptimisticMsg: false,
        userAtBottom: true,
        userLockedReading: false,
      }),
    ).toBe(false);

    // Active streaming while user scrolled up / locked reading: NEVER jump
    expect(
      shouldAutoFollowScroll({
        isRunning: true,
        hasLiveText: true,
        hasLiveThinking: false,
        hasOptimisticMsg: false,
        userAtBottom: true,
        userLockedReading: true,
      }),
    ).toBe(false);

    expect(
      shouldAutoFollowScroll({
        isRunning: true,
        hasLiveText: true,
        hasLiveThinking: false,
        hasOptimisticMsg: false,
        userAtBottom: false,
        userLockedReading: false,
      }),
    ).toBe(false);

    // Active streaming at bottom without user scroll lock: follows smoothly
    expect(
      shouldAutoFollowScroll({
        isRunning: true,
        hasLiveText: true,
        hasLiveThinking: false,
        hasOptimisticMsg: false,
        userAtBottom: true,
        userLockedReading: false,
      }),
    ).toBe(true);

    // Prepend offset restoration: never snaps idle/reading user to bottom
    expect(
      computePrependRestoredScrollTop({
        prevScrollHeight: 2000,
        prevScrollTop: 420,
        nextScrollHeight: 3500,
        stickToBottom: true,
        isRunning: false,
        userLockedReading: false,
        userAtBottom: true,
      }),
    ).toBe(1920);

    expect(
      computePrependRestoredScrollTop({
        prevScrollHeight: 2000,
        prevScrollTop: 420,
        nextScrollHeight: 3500,
        stickToBottom: true,
        isRunning: true,
        userLockedReading: true,
        userAtBottom: false,
      }),
    ).toBe(1920);

    // Only active streaming user at bottom sticks to bottom on silentAuto prepend
    expect(
      computePrependRestoredScrollTop({
        prevScrollHeight: 2000,
        prevScrollTop: 1400,
        nextScrollHeight: 3500,
        stickToBottom: true,
        isRunning: true,
        userLockedReading: false,
        userAtBottom: true,
      }),
    ).toBe(3500);

    // Spontaneous non-user scroll spike to bottom MUST NOT unlock userLockedReading
    expect(
      resolveScrollLockStateOnScroll({
        distanceFromBottom: 0,
        prevUserLockedReading: true,
        nowMs: 10_000,
        lastUserScrollIntentAtMs: 0,
      }),
    ).toEqual({ userAtBottom: false, userLockedReading: true });

    // Stale user scroll gesture (> 1500ms ago) + spontaneous spike to bottom MUST NOT unlock
    expect(
      resolveScrollLockStateOnScroll({
        distanceFromBottom: 4,
        prevUserLockedReading: true,
        nowMs: 10_000,
        lastUserScrollIntentAtMs: 8_000,
      }),
    ).toEqual({ userAtBottom: false, userLockedReading: true });

    // Explicit user scroll down to bottom within 1500ms DOES unlock reading lock
    expect(
      resolveScrollLockStateOnScroll({
        distanceFromBottom: 12,
        prevUserLockedReading: true,
        nowMs: 10_000,
        lastUserScrollIntentAtMs: 9_600,
      }),
    ).toEqual({ userAtBottom: true, userLockedReading: false });

    // Scrolling away from bottom engages reading lock immediately
    expect(
      resolveScrollLockStateOnScroll({
        distanceFromBottom: 160,
        prevUserLockedReading: false,
        nowMs: 10_000,
        lastUserScrollIntentAtMs: 9_950,
      }),
    ).toEqual({ userAtBottom: false, userLockedReading: true });
  });

  // =========================================================================
  // 3. External Delegation Callback Structured Localized Rendering
  // =========================================================================

  it("parses and renders [EXTERNAL_DELEGATION_UPDATE] single and batch callbacks cleanly", () => {
    const singleRaw = [
      "[EXTERNAL_DELEGATION_UPDATE]",
      'External delegation "Refactor Auth Middleware" on "Build Hub" (bot=DevBot, remoteSession=sess_remote_99) finished with status "completed".',
      "- externalDelegationId: ext_123",
      "- status: completed",
      "- stepCount: 14",
      "- branch: feat/auth-middleware-cleanup",
      "- prUrl: https://github.com/example/repo/pull/42",
      "- summary: All 38 unit tests pass and middleware latency dropped by 18%.",
    ].join("\n");

    const parsedSingle = parseExternalDelegationUpdate(singleRaw);
    expect(parsedSingle).not.toBeNull();
    expect(parsedSingle!.mode).toBe("single");
    expect(parsedSingle!.entries).toHaveLength(1);
    expect(parsedSingle!.entries[0]).toMatchObject({
      externalDelegationId: "ext_123",
      status: "completed",
      targetHubLabel: "Build Hub",
      targetBotName: "DevBot",
      title: "Refactor Auth Middleware",
      stepCount: 14,
      branchName: "feat/auth-middleware-cleanup",
      prUrl: "https://github.com/example/repo/pull/42",
    });

    const singleHtml = renderToStaticMarkup(
      React.createElement(ChildReportCard, {
        report: {
          key: "ext_1",
          eventId: "evt_ext_1",
          botName: "子 Bot",
          status: "completed",
          finalBody: singleRaw,
          heartbeats: [],
        },
        theme: "light",
      }),
    );

    expect(singleHtml).toContain('data-testid="external-delegation-report-card"');
    expect(singleHtml).toContain("跨 Hub 委派回报 · DevBot");
    expect(singleHtml).toContain("Build Hub");
    expect(singleHtml).toContain("已完成");
    expect(singleHtml).toContain("feat/auth-middleware-cleanup");
    expect(singleHtml).toContain("查看 PR");
    expect(singleHtml).toContain("All 38 unit tests pass");
    // Raw English boilerplate header must NOT be dumped into the card
    expect(singleHtml).not.toContain("[EXTERNAL_DELEGATION_UPDATE]");
    expect(singleHtml).not.toContain("finished with status");

    const batchRaw = [
      "[EXTERNAL_DELEGATION_UPDATE]",
      'External delegation batch "release-wave-3" reached terminal state (2/2 completed, 0 failed, 0 cancelled):',
      "1. [completed] Hub-A / qa-bot-oss — Composer Audit (id=e1, remoteSession=s1, steps=4, branch=feat/a, pr=https://github.com/example/repo/pull/1)",
      "   Summary: UI verified.",
      "2. [completed] Hub-B / dev-bot-2 — Rust Check (id=e2, remoteSession=s2, steps=6, branch=feat/b)",
      "   Summary: Cargo test green.",
    ].join("\n");

    const parsedBatch = parseExternalDelegationUpdate(batchRaw);
    expect(parsedBatch?.mode).toBe("batch");
    expect(parsedBatch?.entries).toHaveLength(2);
    expect(parsedBatch?.completedCount).toBe(2);
    // Hyphenated bot names must never be truncated at the first `-`
    expect(parsedBatch?.entries[0]).toMatchObject({
      targetHubLabel: "Hub-A",
      targetBotName: "qa-bot-oss",
      title: "Composer Audit",
      stepCount: 4,
    });
    expect(parsedBatch?.entries[1]).toMatchObject({
      targetHubLabel: "Hub-B",
      targetBotName: "dev-bot-2",
      title: "Rust Check",
      stepCount: 6,
    });

    const batchHtml = renderToStaticMarkup(
      React.createElement(ChildReportCard, {
        report: {
          key: "ext_batch_1",
          eventId: "evt_ext_batch_1",
          botName: "子 Bot",
          status: "completed",
          finalBody: batchRaw,
          heartbeats: [],
        },
        theme: "light",
      }),
    );
    expect(batchHtml).toContain("qa-bot-oss");
    expect(batchHtml).toContain("· Composer Audit");
    expect(batchHtml).toContain("dev-bot-2");
    expect(batchHtml).toContain("· Rust Check");
    // Batch top header must NOT leak item #1's step badge; each row renders its own step count
    const batchHeaderEnd = batchHtml.indexOf("Hub-A");
    expect(batchHeaderEnd).toBeGreaterThan(0);
    expect(batchHtml.slice(0, batchHeaderEnd)).not.toContain("4 步");
    expect(batchHtml.slice(batchHeaderEnd)).toContain("4 步");
    expect(batchHtml.slice(batchHeaderEnd)).toContain("6 步");
  });

  // =========================================================================
  // 4. macOS Dynamic Fullscreen Bridge & CSS Rules
  // =========================================================================

  it("synchronizes data-mac-fullscreen attribute on native fullscreen events and cleans up", () => {
    const attrs = new Map<string, string>();
    const fakeEl = {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
    };

    syncMacFullscreenAttribute(true, fakeEl);
    expect(attrs.get("data-mac-fullscreen")).toBe("true");
    syncMacFullscreenAttribute(false, fakeEl);
    expect(attrs.has("data-mac-fullscreen")).toBe(false);

    // Event listener subscription test using minimal mock window
    const handlers = new Map<string, Set<(e: Event) => void>>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, fn: (e: Event) => void) => {
        if (!handlers.has(type)) handlers.set(type, new Set());
        handlers.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (e: Event) => void) => {
        handlers.get(type)?.delete(fn);
      },
    };
    try {
      const received: boolean[] = [];
      const unsub = subscribeWindowFullscreenChanged((fs) => received.push(fs));
      for (const fn of handlers.get(FULLSCREEN_CHANGED_EVENT) ?? []) {
        fn({ detail: { isFullscreen: true } } as unknown as Event);
        fn({ detail: false } as unknown as Event);
      }
      expect(received).toEqual([true, false]);
      unsub();
      expect(handlers.get(FULLSCREEN_CHANGED_EVENT)?.size ?? 0).toBe(0);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }

    const desktopCss = readFileSync(join(SRC_ROOT, "styles", "desktop-chrome-v2.css"), "utf8");
    expect(desktopCss).toContain('.nous-sidebar-topbar[data-mac-overlay="true"]');
    expect(desktopCss).toContain('html[data-mac-fullscreen="true"] .nous-sidebar-topbar[data-mac-overlay="true"]');
    expect(desktopCss).toContain("padding-left: 80px;");
    expect(desktopCss).toContain("padding-left: 12px;");
    expect(desktopCss).toContain('html[data-mac-fullscreen="true"] .nous-collapsed-rail[data-mac-overlay="true"]');

    // Verify root App.tsx owns the single useMacFullscreen subscription and CockpitSidebar
    // does NOT duplicate useMacFullscreenSync / getDesktopRuntimeInfo IPCs on expand/collapse
    const appSrc = readFileSync(join(SRC_ROOT, "App.tsx"), "utf8");
    const sidebarSrc = readFileSync(join(SRC_ROOT, "components", "layout", "CockpitSidebar.tsx"), "utf8");
    expect(appSrc).toContain("useMacFullscreen(isMacOverlay, conn.desktopInfo?.isFullscreen)");
    expect(sidebarSrc).not.toContain("useMacFullscreenSync");
    expect(sidebarSrc).not.toContain("getDesktopRuntimeInfo");

    // Verify CollapsedSidebarRail renders macOS overlay rail + spacer cleanly
    const railHtml = renderToStaticMarkup(
      React.createElement(CollapsedSidebarRail, {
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
    expect(railHtml).toContain('data-testid="collapsed-sidebar-rail"');
    expect(railHtml).toContain('data-mac-overlay="true"');
    expect(railHtml).toContain("nous-collapsed-rail-mac-spacer");
  });

  // =========================================================================
  // 5. Composer 2.0: Optimistic Thumbnails, Lightbox & Per-Session Drafts
  // =========================================================================

  it("persists per-session drafts across session switches & reloads, enforces 50-session LRU, and shows sidebar 草稿 badge", () => {
    const storageMap = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    const revokedUrls: string[] = [];
    const origRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = ((u: string) => {
      revokedUrls.push(u);
    }) as typeof URL.revokeObjectURL;

    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => storageMap.set(k, v),
        removeItem: (k: string) => storageMap.delete(k),
      },
    };

    try {
      const readyImg: PendingAttachment = {
        id: "att_img_1",
        kind: "artifact",
        label: "screenshot.png",
        mimeType: "image/png",
        byteSize: 42_000,
        previewUrl: "blob:https://nous.local/img-1",
        status: "ready",
        artifact: {
          artifactId: "art_1",
          mime: "image/png",
          byteSize: 42_000,
          sha256: "abc123",
          filename: "screenshot.png",
          downloadUrl: "/api/v1/artifacts/art_1",
        },
      };
      const uploadingImg: PendingAttachment = {
        id: "att_img_2",
        kind: "artifact",
        label: "pending.png",
        mimeType: "image/png",
        byteSize: 12_000,
        previewUrl: "blob:https://nous.local/img-2",
        status: "uploading",
      };

      setSessionComposerDraft("sess_A", {
        text: "Draft for session A",
        attachments: [readyImg, uploadingImg],
      });
      expect(hasSessionComposerDraft("sess_A")).toBe(true);
      expect(hasChainComposerDraft(["sess_A", "sess_A_gen2"])).toBe(true);
      expect(revokedUrls).toHaveLength(0);

      // Background upload finishes while user is viewing another session
      updateSessionDraftAttachment("sess_A", "att_img_2", (att) => ({
        ...att,
        status: "ready",
        artifact: {
          artifactId: "art_2",
          mime: "image/png",
          byteSize: 12_000,
          sha256: "def456",
          filename: "pending.png",
          downloadUrl: "/api/v1/artifacts/art_2",
        },
      }));

      flushComposerDraftPersistence();
      const rawStored = storageMap.get(COMPOSER_DRAFTS_STORAGE_KEY);
      expect(rawStored).toBeTruthy();
      expect(rawStored).not.toContain("blob:");
      expect(rawStored).toContain("Draft for session A");
      expect(rawStored).toContain("art_1");
      expect(rawStored).toContain("art_2");

      // Simulate full app reload: clear in-memory Map, keep localStorage
      resetComposerDraftStoreForTests({ clearStorage: false });
      const rehydrated = getSessionComposerDraft("sess_A", "http://127.0.0.1:8787");
      expect(rehydrated).not.toBeNull();
      expect(rehydrated!.text).toBe("Draft for session A");
      expect(rehydrated!.attachments).toHaveLength(2);
      expect(rehydrated!.attachments[0]!.previewUrl).toBe(
        "http://127.0.0.1:8787/api/v1/artifacts/art_1",
      );

      // SidebarSessionRow renders `草稿` badge for inactive session, hides for active session
      const sessA = makeSession({ id: "sess_A", title: "Session With Draft" });
      const chainA = foldRolloverChains([sessA])[0]!;
      const inactiveRowHtml = renderToStaticMarkup(
        React.createElement(SidebarSessionRow, {
          chain: chainA,
          section: "temp",
          active: false,
          isRenaming: false,
          renameDraft: "",
          onChangeRenameDraft: () => undefined,
          onStartRename: () => undefined,
          onCancelRename: () => undefined,
          onCommitRename: async () => undefined,
          onNavigate: () => undefined,
          onTogglePin: async () => undefined,
          onArchive: async () => undefined,
          onDelete: async () => undefined,
        }),
      );
      expect(inactiveRowHtml).toContain('data-testid="sidebar-draft-badge"');
      expect(inactiveRowHtml).toContain("草稿");

      const activeRowHtml = renderToStaticMarkup(
        React.createElement(SidebarSessionRow, {
          chain: chainA,
          section: "temp",
          active: true,
          isRenaming: false,
          renameDraft: "",
          onChangeRenameDraft: () => undefined,
          onStartRename: () => undefined,
          onCancelRename: () => undefined,
          onCommitRename: async () => undefined,
          onNavigate: () => undefined,
          onTogglePin: async () => undefined,
          onArchive: async () => undefined,
          onDelete: async () => undefined,
        }),
      );
      expect(activeRowHtml).not.toContain('data-testid="sidebar-draft-badge"');

      // Clearing draft on send revokes blob URLs & removes badge
      setSessionComposerDraft("sess_B", {
        text: "Will send",
        attachments: [
          {
            id: "att_b1",
            kind: "artifact",
            label: "b.png",
            previewUrl: "blob:https://nous.local/b-1",
            status: "ready",
          },
        ],
      });
      clearSessionComposerDraft("sess_B", { revokeUrls: true });
      expect(hasSessionComposerDraft("sess_B")).toBe(false);
      expect(revokedUrls).toContain("blob:https://nous.local/b-1");

      // LRU cap at 50 sessions evicts oldest and revokes its blob URL
      resetComposerDraftStoreForTests({ clearStorage: true });
      revokedUrls.length = 0;
      for (let i = 0; i < COMPOSER_DRAFTS_MAX_ENTRIES + 2; i++) {
        setSessionComposerDraft(`sess_lru_${i}`, {
          text: `Draft ${i}`,
          attachments: [
            {
              id: `a_${i}`,
              kind: "artifact",
              label: `img_${i}.png`,
              previewUrl: `blob:https://nous.local/lru-${i}`,
              status: "ready",
            },
          ],
        });
      }
      expect(hasSessionComposerDraft("sess_lru_0")).toBe(false);
      expect(hasSessionComposerDraft("sess_lru_1")).toBe(false);
      expect(hasSessionComposerDraft(`sess_lru_${COMPOSER_DRAFTS_MAX_ENTRIES + 1}`)).toBe(true);
      expect(revokedUrls).toContain("blob:https://nous.local/lru-0");
      expect(revokedUrls).toContain("blob:https://nous.local/lru-1");
    } finally {
      URL.revokeObjectURL = origRevoke;
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it("renders 64x64 optimistic uploading/ready/error image thumbnail cards and compact file chips in ConversationComposer", () => {
    const attachments: PendingAttachment[] = [
      {
        id: "img_uploading",
        kind: "artifact",
        label: "paste-1.png",
        mimeType: "image/png",
        byteSize: 20480,
        previewUrl: "data:image/png;base64,iVBORw0KGgo=",
        status: "uploading",
      },
      {
        id: "img_error",
        kind: "artifact",
        label: "paste-2.png",
        mimeType: "image/png",
        byteSize: 10240,
        previewUrl: "data:image/png;base64,iVBORw0KGgo=",
        status: "error",
        errorMessage: "Network timeout",
      },
      {
        id: "doc_ready",
        kind: "artifact",
        label: "spec.pdf",
        mimeType: "application/pdf",
        byteSize: 51200,
        status: "ready",
      },
    ];

    expect(isImageAttachment(attachments[0]!)).toBe(true);
    expect(isImageAttachment(attachments[2]!)).toBe(false);
    expect(formatAttachmentBytes(20480)).toBe("20.0 KB");

    const html = renderToStaticMarkup(
      React.createElement(ConversationComposer, {
        session: makeSession(),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "Check these screenshots",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: { current: null },
        fileInputRef: { current: null },
        attachments,
        onRemoveAttachment: () => undefined,
        onRetryAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: { primary: [{ id: "gpt-5.4", label: "gpt-5.4" }], others: [] },
        customModelInput: "gpt-5.4",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "⌘V",
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );

    expect(html).toContain('data-testid="composer-image-thumb"');
    expect(html).toContain('data-upload-status="uploading"');
    expect(html).toContain('data-testid="composer-thumb-uploading-ring"');
    expect(html).toContain('data-upload-status="error"');
    expect(html).toContain('data-testid="composer-attachment-retry-btn"');
    expect(html).toContain('data-testid="composer-file-chip"');
    expect(html).toContain("spec.pdf");
    expect(html).toContain("nous-composer-inner");

    // Verify Lightbox controls, zoom, prev/next & caption render when an image thumbnail is opened
    const lightboxHtml = renderToStaticMarkup(
      React.createElement(ConversationComposer, {
        session: makeSession(),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: { current: null },
        fileInputRef: { current: null },
        attachments,
        onRemoveAttachment: () => undefined,
        onRetryAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: { primary: [{ id: "gpt-5.4", label: "gpt-5.4" }], others: [] },
        customModelInput: "gpt-5.4",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "⌘V",
        initialLightboxAttachmentId: "img_uploading",
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );
    expect(lightboxHtml).toContain("paste-1.png");
  });

  it("supports video attachment upload progress, XHR abort, 413 error formatting, orphaned uploading draft stripping, and Composer video preview", async () => {
    // 1. Video vs Image classification (video with blob previewUrl must NOT be misclassified as image)
    const uploadingVideo: PendingAttachment = {
      id: "vid_1",
      kind: "artifact",
      label: "screen-recording.mov",
      mimeType: "video/quicktime",
      byteSize: Math.round(7.6 * 1024 * 1024),
      uploadedBytes: Math.round(3.2 * 1024 * 1024),
      uploadStage: "uploading",
      uploadProgressPct: 42,
      previewUrl: "blob:https://nous.local/vid-1",
      status: "uploading",
    };
    const readyVideo: PendingAttachment = {
      id: "vid_2",
      kind: "artifact",
      label: "demo.mp4",
      mimeType: "video/mp4",
      byteSize: 2 * 1024 * 1024,
      previewUrl: "blob:https://nous.local/vid-2",
      status: "ready",
      artifact: {
        artifactId: "art_vid_2",
        mime: "video/mp4",
        byteSize: 2 * 1024 * 1024,
        sha256: "f".repeat(64),
        filename: "demo.mp4",
        downloadUrl: "/api/v1/artifacts/art_vid_2?token=sig",
      },
    };
    const readingDrop: PendingAttachment = {
      id: "drop_1",
      kind: "artifact",
      label: "capture.mov",
      mimeType: "video/quicktime",
      status: "uploading",
      uploadStage: "reading",
      uploadProgressPct: 0,
      uploadedBytes: 0,
    };

    expect(isVideoAttachment(uploadingVideo)).toBe(true);
    expect(isImageAttachment(uploadingVideo)).toBe(false);
    expect(formatUploadProgressLabel(readingDrop)).toBe("读取中...");
    expect(formatUploadProgressLabel(uploadingVideo)).toBe("42% · 3.2/7.6 MB");
    expect(inferClientUploadMimeType(new Blob([]), "screen.MOV")).toBe("video/quicktime");
    expect(inferClientUploadMimeType(new Blob([]), "clip.mp4")).toBe("video/mp4");
    expect(inferClientUploadMimeType(new Blob([]), "clip.webm")).toBe("video/webm");
    expect(
      formatUploadArtifactError(413, JSON.stringify({ maxBytes: 50 * 1024 * 1024 })),
    ).toContain("50 MB");

    // 2. Composer renders video uploading progress chip & ready video preview trigger
    const composerVideoHtml = renderToStaticMarkup(
      React.createElement(ConversationComposer, {
        hubUrl: "http://127.0.0.1:8787",
        session: makeSession(),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "Check recording",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: { current: null },
        fileInputRef: { current: null },
        attachments: [uploadingVideo, readingDrop, readyVideo],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: { primary: [{ id: "gpt-5.4", label: "gpt-5.4" }], others: [] },
        customModelInput: "gpt-5.4",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "⌘V",
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );
    expect(composerVideoHtml).toContain('data-attachment-kind="video"');
    expect(composerVideoHtml).toContain('data-testid="composer-upload-progress"');
    expect(composerVideoHtml).toContain("42% · 3.2/7.6 MB");
    expect(composerVideoHtml).toContain("读取中...");
    expect(composerVideoHtml).toContain("nous-composer-upload-progress-track");
    expect(composerVideoHtml).toContain('data-testid="composer-video-preview-btn"');

    // 3. Restored drafts drop orphaned `uploading` items when no upload is active
    setSessionComposerDraft("sess_orphan", {
      text: "Hello",
      attachments: [uploadingVideo, readyVideo],
    });
    const sanitizedDraft = getSessionComposerDraft("sess_orphan", "http://127.0.0.1:8787", {
      activeUploadIds: new Set<string>(),
    });
    expect(sanitizedDraft?.attachments.map((a) => a.id)).toEqual(["vid_2"]);

    // 4. uploadArtifact uses XMLHttpRequest when onProgress is passed, reports progress, and supports AbortSignal
    const prevXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
    const progressEvents: number[] = [];
    let abortedCount = 0;

    class MockXhr {
      withCredentials = false;
      status = 201;
      responseText = "";
      upload: { onprogress?: (ev: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      headers: Record<string, string> = {};
      open() {}
      setRequestHeader(k: string, v: string) {
        this.headers[k.toLowerCase()] = v;
      }
      abort() {
        abortedCount += 1;
        this.onabort?.();
      }
      send(body: Blob) {
        this.upload.onprogress?.({ lengthComputable: true, loaded: Math.floor(body.size / 2), total: body.size });
        if (this.headers["x-session-id"] === "sess_abort") {
          return;
        }
        this.responseText = JSON.stringify({
          artifact: { id: "art_xhr_1", mimeType: "video/quicktime", byteSize: body.size, sha256: "a".repeat(64) },
          downloadUrl: "/api/v1/artifacts/art_xhr_1?token=tok",
        });
        this.onload?.();
      }
    }

    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = MockXhr;
    try {
      const blob = new Blob([new Uint8Array(100)], { type: "" });
      const ref = await uploadArtifact("http://127.0.0.1:8787", blob, {
        filename: "clip.mov",
        sessionId: "sess_ok",
        onProgress: (p) => progressEvents.push(p.percent),
      });
      expect(ref.artifactId).toBe("art_xhr_1");
      expect(progressEvents).toEqual([50, 100]);

      const ctrl = new AbortController();
      const abortPromise = uploadArtifact("http://127.0.0.1:8787", blob, {
        filename: "clip.mov",
        sessionId: "sess_abort",
        signal: ctrl.signal,
        onProgress: () => undefined,
      });
      ctrl.abort();
      await expect(abortPromise).rejects.toSatisfy((err: unknown) => isAbortError(err));
      expect(abortedCount).toBe(1);
    } finally {
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = prevXhr;
    }
  });

  // =========================================================================
  // 6. Real-Browser Playwright Geometry Verification at 1920x1080 & 2560x1440
  // =========================================================================

  it(
    "verifies zero table/code clipping, zero approval badge overflow, anchored SettingsView, macOS fullscreen padding, and zero scroll-jump at 1920x1080 and 2560x1440",
    async () => {
      const { chromium } = await import("playwright-core");
      const executablePath = resolveChromiumExecutable(chromium.executablePath());
      if (!executablePath) {
        return;
      }
      const browser = await chromium.launch({ headless: true, executablePath });

      const indexCss = readFileSync(join(SRC_ROOT, "styles", "index.css"), "utf8");
      const convCss = readFileSync(join(SRC_ROOT, "styles", "conversation-v2.css"), "utf8");
      const viewsCss = readFileSync(join(SRC_ROOT, "styles", "views-v2.css"), "utf8");
      const desktopCss = readFileSync(join(SRC_ROOT, "styles", "desktop-chrome-v2.css"), "utf8");

      const wideMarkdown = [
        "Introductory prose paragraph aligned cleanly to the centered reading rail.",
        "",
        "| Module | Platform | Status | Primary Owner | Throughput | Latency P95 | Notes | Verification |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
        "| Core Engine | Linux/macOS/Windows | Stable | Platform Team | 14,200 ops/s | 11.4 ms | SQLite WAL | Verified |",
        "| Browser Bridge | Cross-OS | Active | Runtime Team | 60 fps | 16.2 ms | Strict real-ack | Verified |",
        "",
        "```typescript",
        "export function verifyWideCodeBlockLayout(stageWidth: number, proseRailMaxWidth: number): number {",
        "  return Math.min(1160, Math.max(proseRailMaxWidth, stageWidth - 48));",
        "}",
        "```",
      ].join("\n");

      const mdHtml = renderToStaticMarkup(
        React.createElement(MarkdownRenderer, {
          content: wideMarkdown,
          eventId: "evt_wide_1",
          theme: "light",
        }),
      );

      const longRule =
        "powershell.exec.unrestricted.path_override::C:\\Users\\Developer\\Workspace\\nous\\scripts\\deploy-production-cluster-with-elevated-signing-policy.ps1";
      const longScope =
        "scope:session:worktree:/Users/developer/workspace/nous/worktrees/feat-ui-v2-w3-widescreen-scroll-macos-composer::branch:feat/ui-v2-w3-widescreen-scroll-macos-composer";

      const approvalHtml = renderToStaticMarkup(
        React.createElement(StructuredApprovalCard, {
          approval: {
            approvalId: "apr_wide_1",
            toolName: "run_command",
            level: "L2",
            summary: "Execute deployment verification script",
            commandPreview: "pnpm --filter @nous/web build && pnpm --filter @nous/web test",
            matchedRule: longRule,
            grantScopeHint: longScope,
            riskTier: "soft_l2",
            denyAllowSession: false,
            createdAt: Date.now(),
          },
          isCancelled: false,
          onResolve: () => undefined,
        }),
      );

      const settingsHtml = renderToStaticMarkup(
        React.createElement(
          ConfirmProvider,
          null,
          React.createElement(SettingsView, {
            hubUrl: "http://127.0.0.1:8787",
            activeProfile: "work",
            themePreference: "light",
            resolvedTheme: "light",
            isDesktop: true,
            localProfiles: [],
            savedHubs: [],
            onChangeThemePreference: () => undefined,
            onConnectLocalProfile: async () => undefined,
            onConnectSavedHub: async () => undefined,
            onSaveHubBookmark: () => undefined,
            onRemoveHubBookmark: () => undefined,
            onDisconnect: async () => undefined,
            onCheckUpdates: () => undefined,
            initialSection: "appearance",
          }),
        ),
      );

      const workstreamListHtml = renderToStaticMarkup(
        React.createElement(WorkstreamListView, {
          workstreams: [1, 2, 3].map((n) => ({
            id: `ws_${n}`,
            title: `Workstream #${n}`,
            status: "active" as const,
            phase: "in_progress" as const,
            briefMd: `Summary for workstream ${n}`,
            tags: ["ui", "v2"],
            totalSessionCount: 2,
            activeSessionCount: 1,
            docCount: 1,
            activeWorktreeCount: 1,
            createdAt: Date.now() - 10_000,
            updatedAt: Date.now(),
          })),
          bots: [makeBot()],
          onOpenWorkstream: () => undefined,
        }),
      );

      const sidebarHtml = renderToStaticMarkup(
        React.createElement(CockpitSidebar, {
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
          bots: [makeBot()],
          projects: [],
          nodes: [],
          nodeById: new Map(),
          botById: new Map([["bot_1", makeBot()]]),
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

      const composerHtml = renderToStaticMarkup(
        React.createElement(ConversationComposer, {
          session: makeSession(),
          isRunning: false,
          sending: false,
          isViewingOlderSegment: false,
          prompt: "Draft with image",
          setPromptState: () => undefined,
          setPromptProgrammatically: () => undefined,
          syncTextareaHeight: () => undefined,
          textareaRef: { current: null },
          fileInputRef: { current: null },
          attachments: [
            {
              id: "thumb_1",
              kind: "artifact",
              label: "shot.png",
              mimeType: "image/png",
              byteSize: 8192,
              previewUrl:
                "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='64' height='64'%3E%3Crect width='64' height='64' fill='%232563eb'/%3E%3C/svg%3E",
              status: "uploading",
            },
          ],
          onRemoveAttachment: () => undefined,
          onUploadFiles: async () => undefined,
          onPaste: () => undefined,
          matchedSlashCommands: [],
          showSlashHints: false,
          slashActiveIdx: 0,
          setSlashActiveIdx: () => undefined,
          executeSlashCommand: () => false,
          modelGroups: { primary: [{ id: "gpt-5.4", label: "gpt-5.4" }], others: [] },
          customModelInput: "gpt-5.4",
          setCustomModelInput: () => undefined,
          onSwitchModel: async () => undefined,
          permissionLevel: "L1",
          setPermissionLevel: () => undefined,
          botPermissionCeiling: 1,
          botPermissionBadgeShortLabel: "L1",
          pasteShortcutLabel: "⌘V",
          onCancel: async () => undefined,
          onSendOrSteer: async () => undefined,
        }),
      );

      const extraTurnsHtml = Array.from({ length: 6 }, (_, i) => {
        return `<div class="nous-turn-item" data-testid="turn-item-${i}">
          <div style="display:flex;flex-direction:column;gap:10px">
            <div data-testid="assistant-turn-shell" data-streaming="false" style="display:flex;flex-direction:column;gap:9px">
              <div style="height:240px">Turn ${i + 1} quiet completed content</div>
              <div class="nous-assistant-body">${i === 0 ? mdHtml : "<p>Completed answer body paragraph.</p>"}</div>
              ${i === 0 ? approvalHtml : ""}
            </div>
          </div>
        </div>`;
      }).join("");

      try {
        for (const vp of [
          { width: 1920, height: 1080 },
          { width: 2560, height: 1440 },
        ]) {
          const page = await browser.newPage({ viewport: vp });
          try {
            // 1) Conversation stage + sidebar + composer geometry & scroll stability
            await page.setContent(`
              <!doctype html>
              <html>
                <head>
                  <style>${indexCss}\n${convCss}\n${viewsCss}\n${desktopCss}</style>
                </head>
                <body>
                  <div style="display:flex;width:100vw;height:100vh;overflow:hidden;">
                    <div style="width:256px;height:100%;flex-shrink:0;">${sidebarHtml}</div>
                    <div style="flex:1;min-width:0;height:100%;display:flex;flex-direction:column;">
                      <div class="nous-stage-scroll" data-testid="stage-scroll" style="flex:1;min-height:0;">
                        <div class="nous-stream-column">${extraTurnsHtml}</div>
                      </div>
                      ${composerHtml}
                    </div>
                  </div>
                </body>
              </html>
            `);

            const convMetrics = await page.evaluate(() => {
              const stage = document.querySelector('[data-testid="stage-scroll"]') as HTMLElement;
              const streamCol = document.querySelector(".nous-stream-column") as HTMLElement;
              const turn0 = document.querySelector('[data-testid="turn-item-0"]') as HTMLElement;
              const proseP = turn0.querySelector(".nous-markdown > p") as HTMLElement;
              const tableWrap = turn0.querySelector(".md-table-wrap") as HTMLElement;
              const codeBlock = turn0.querySelector(".nous-codeblock") as HTMLElement;
              const ths = Array.from(tableWrap.querySelectorAll("th"));
              const firstTh = ths[0] as HTMLElement;
              const lastTh = ths[ths.length - 1] as HTMLElement;
              const approvalCard = turn0.querySelector('[data-testid="approval-card"]') as HTMLElement;
              const ruleBadge = turn0.querySelector('[data-testid="approval-matched-rule"]') as HTMLElement;
              const scopeBadge = turn0.querySelector('[data-testid="approval-scope-hint"]') as HTMLElement;
              const composerInner = document.querySelector(".nous-composer-inner") as HTMLElement;
              const thumbCard = document.querySelector('[data-testid="composer-image-thumb"]') as HTMLElement;
              const sidebarTopbar = document.querySelector('[data-testid="sidebar-topbar"]') as HTMLElement;

              const stageRect = stage.getBoundingClientRect();
              const turnRect = turn0.getBoundingClientRect();
              const proseRect = proseP.getBoundingClientRect();
              const tableRect = tableWrap.getBoundingClientRect();
              const codeRect = codeBlock.getBoundingClientRect();
              const firstThRect = firstTh.getBoundingClientRect();
              const lastThRect = lastTh.getBoundingClientRect();
              const cardRect = approvalCard.getBoundingClientRect();
              const ruleRect = ruleBadge.getBoundingClientRect();
              const scopeRect = scopeBadge.getBoundingClientRect();
              const composerRect = composerInner.getBoundingClientRect();
              const thumbRect = thumbCard.getBoundingClientRect();

              const sidebarPadNormal = getComputedStyle(sidebarTopbar).paddingLeft;

              return {
                stageOverflowAnchor: getComputedStyle(stage).overflowAnchor,
                streamOverflowAnchor: getComputedStyle(streamCol).overflowAnchor,
                turnOverflowAnchor: getComputedStyle(turn0).overflowAnchor,
                turnContentVisibility: getComputedStyle(turn0).contentVisibility,
                turnLeft: turnRect.left,
                turnRight: turnRect.right,
                stageLeft: stageRect.left,
                stageRight: stageRect.right,
                proseWidth: proseRect.width,
                composerWidth: composerRect.width,
                tableLeft: tableRect.left,
                tableRight: tableRect.right,
                tableWidth: tableRect.width,
                firstThLeft: firstThRect.left,
                lastThRight: lastThRect.right,
                codeLeft: codeRect.left,
                codeRight: codeRect.right,
                codeWidth: codeRect.width,
                cardScrollOverflow: approvalCard.scrollWidth - approvalCard.clientWidth,
                ruleRightDelta: ruleRect.right - cardRect.right,
                scopeRightDelta: scopeRect.right - cardRect.right,
                thumbWidth: thumbRect.width,
                thumbHeight: thumbRect.height,
                sidebarPadNormal,
              };
            });

            // Toggle macOS fullscreen attribute and wait for the 180ms padding transition to finish
            await page.evaluate(() => {
              document.documentElement.setAttribute("data-mac-fullscreen", "true");
            });
            await page.waitForFunction(() => {
              const el = document.querySelector('[data-testid="sidebar-topbar"]') as HTMLElement | null;
              return el ? getComputedStyle(el).paddingLeft === "12px" : false;
            }, { timeout: 2000 });
            const sidebarPadFullscreen = await page.evaluate(() => {
              const el = document.querySelector('[data-testid="sidebar-topbar"]') as HTMLElement;
              const pad = getComputedStyle(el).paddingLeft;
              document.documentElement.removeAttribute("data-mac-fullscreen");
              return pad;
            });

            // 0px clipping & flush unified rail alignment: table, codeblock, prose, and composer share ONE rail
            expect(convMetrics.stageOverflowAnchor).toBe("none");
            expect(convMetrics.streamOverflowAnchor).toBe("none");
            expect(convMetrics.turnOverflowAnchor).toBe("none");
            expect(convMetrics.turnContentVisibility).toBe("visible");
            expect(Math.abs(convMetrics.tableWidth - convMetrics.proseWidth)).toBeLessThanOrEqual(2);
            expect(convMetrics.tableLeft).toBeGreaterThanOrEqual(convMetrics.turnLeft - 1);
            expect(convMetrics.tableRight).toBeLessThanOrEqual(convMetrics.turnRight + 1);
            expect(convMetrics.tableLeft).toBeGreaterThanOrEqual(convMetrics.stageLeft);
            expect(convMetrics.tableRight).toBeLessThanOrEqual(convMetrics.stageRight);
            expect(convMetrics.firstThLeft).toBeGreaterThanOrEqual(convMetrics.tableLeft - 1);
            expect(convMetrics.lastThRight).toBeLessThanOrEqual(convMetrics.tableRight + 1);
            expect(convMetrics.codeLeft).toBeGreaterThanOrEqual(convMetrics.turnLeft - 1);
            expect(convMetrics.codeRight).toBeLessThanOrEqual(convMetrics.turnRight + 1);
            expect(Math.abs(convMetrics.composerWidth - convMetrics.proseWidth)).toBeLessThanOrEqual(2);

            // 0px horizontal overflow on long StructuredApprovalCard rule badges
            expect(convMetrics.cardScrollOverflow).toBeLessThanOrEqual(1);
            expect(convMetrics.ruleRightDelta).toBeLessThanOrEqual(1);
            expect(convMetrics.scopeRightDelta).toBeLessThanOrEqual(1);

            // 68x68 refined optimistic thumbnail card dimensions
            expect(Math.round(convMetrics.thumbWidth)).toBe(68);
            expect(Math.round(convMetrics.thumbHeight)).toBe(68);

            // macOS top-left clearance: 80px non-fullscreen -> 12px fullscreen
            expect(convMetrics.sidebarPadNormal).toBe("80px");
            expect(sidebarPadFullscreen).toBe("12px");

            // Zero spontaneous scroll jump on idle DOM mutation while user is scrolled up reading
            const scrollAfterIdleMutation = await page.evaluate(async () => {
              const stage = document.querySelector('[data-testid="stage-scroll"]') as HTMLElement;
              stage.scrollTop = 420;
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
              const before = stage.scrollTop;
              // Simulate background React attribute/text re-render on an offscreen turn
              const offscreenTurn = document.querySelector('[data-testid="turn-item-5"]') as HTMLElement;
              offscreenTurn.setAttribute("data-bg-tick", "1");
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
              return { before, after: stage.scrollTop };
            });
            expect(scrollAfterIdleMutation.before).toBe(420);
            expect(scrollAfterIdleMutation.after).toBe(420);

            // 2) SettingsView centered frame geometry (no 600px gap at 2560x1440)
            await page.setContent(`
              <!doctype html>
              <html>
                <head>
                  <style>${indexCss}\n${viewsCss}</style>
                </head>
                <body>
                  <div style="width:100vw;height:100vh;display:flex;flex-direction:column;">
                    ${settingsHtml}
                  </div>
                </body>
              </html>
            `);
            const settingsMetrics = await page.evaluate(() => {
              const frame = document.querySelector('[data-testid="settings-centered-frame"]') as HTMLElement;
              const nav = document.querySelector('[data-testid="settings-left-nav"]') as HTMLElement;
              const stack = document.querySelector(".v2-settings-stack") as HTMLElement;
              const frameRect = frame.getBoundingClientRect();
              const navRect = nav.getBoundingClientRect();
              const stackRect = stack.getBoundingClientRect();
              return {
                frameWidth: frameRect.width,
                navToStackGap: stackRect.left - navRect.right,
              };
            });
            expect(settingsMetrics.frameWidth).toBeLessThanOrEqual(1121);
            expect(settingsMetrics.navToStackGap).toBeGreaterThanOrEqual(20);
            expect(settingsMetrics.navToStackGap).toBeLessThanOrEqual(48);

            // 3) WorkstreamListView ultra-wide 3-column card grid & 1320px container
            await page.setContent(`
              <!doctype html>
              <html>
                <head>
                  <style>${indexCss}\n${viewsCss}</style>
                </head>
                <body>
                  <div style="width:100vw;height:100vh;display:flex;flex-direction:column;">
                    ${workstreamListHtml}
                  </div>
                </body>
              </html>
            `);
            const wsMetrics = await page.evaluate(() => {
              const container = document.querySelector('[data-testid="workstream-list-container"]') as HTMLElement;
              const grid = document.querySelector('[data-testid="workstream-card-grid"]') as HTMLElement;
              const cards = Array.from(grid.children) as HTMLElement[];
              return {
                containerWidth: container.getBoundingClientRect().width,
                cardTops: cards.map((c) => Math.round(c.getBoundingClientRect().top)),
              };
            });
            expect(wsMetrics.containerWidth).toBeLessThanOrEqual(1321);
            // All 3 cards sit in a single 3-column row on both 1920x1080 and 2560x1440
            expect(new Set(wsMetrics.cardTops).size).toBe(1);
          } finally {
            await page.close();
          }
        }
      } finally {
        await browser.close();
      }
    },
    30_000,
  );
});
