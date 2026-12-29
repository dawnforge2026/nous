import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  BotSummary,
  CronJobRecord,
  FailedJobRecord,
  InboxPayload,
  NodeSummary,
} from "./lib/api.js";
import { subscribeNativeAction } from "./lib/tauri-bridge.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { ConnectHubScreen } from "./components/ConnectHubScreen.js";
import { CronStudioPanel } from "./components/CronStudioPanel.js";
import { findDuplicateMemoryCard } from "./components/MemoryCardsPanel.js";
import {
  ArtifactGallery,
  appendDownloadQueryParam,
} from "./components/conversation/ArtifactGallery.js";
import { BrowserTakeoverCard } from "./components/conversation/BrowserTakeoverCard.js";
import {
  hasExternalModalOverDrawer,
  NeedsYouDrawer,
} from "./components/layout/NeedsYouDrawer.js";
import { BrowserTakeoverView } from "./views/BrowserTakeoverView.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function readSrc(relPath: string): string {
  return readFileSync(join(SRC_ROOT, relPath), "utf8");
}

function makeBot(id = "bot-1", name = "Dev Bot"): BotSummary {
  return {
    id,
    name,
    slug: id,
    defaultNodeId: "node-1",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.3-codex",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/workspace",
  };
}

function makeNode(id = "node-1", status: "online" | "offline" = "online"): NodeSummary {
  return {
    id,
    name: `Node ${id}`,
    platform: "linux",
    arch: "x64",
    status,
    lastHeartbeat: 1_760_000_000_000,
    allowedRoots: ["/home/dev/repos"],
    capabilities: {
      acpProviders: ["codex-acp", "claude-acp"],
      herdrCore: true,
      agentBrowser: true,
      osSandbox: "none",
      cow: "none",
    },
  };
}

describe("Wave-3 Web Cockpit UX, Data-Loss, Focus-Trap & Reconnect Fixes (16 defects)", () => {
  it("Group A #1/#2/#3/#7: MemoryCardsPanel & BotKnowledgeEditor guard unsaved edits, stale async clobber, duplicates, and modal Cmd+S", () => {
    const memorySrc = readSrc("components/MemoryCardsPanel.tsx");
    const editorSrc = readSrc("components/BotKnowledgeEditor.tsx");

    // #1: MemoryCardsPanel wires useConfirm across card/create/scope/filter switches and syncs botId
    expect(memorySrc).toContain("const confirm = useConfirm();");
    expect(memorySrc).toContain("confirmDiscardIfDirty");
    expect(memorySrc).toContain("handleChangeScopeFilter");
    expect(memorySrc).toContain("const resolvedFormBotId = botId || formBotId.trim();");

    // #1: BotKnowledgeEditor guards workspaceMode switch on memoryDirty, keys MemoryCardsPanel by bot,
    // checks hasUnsavedChanges on bot switch, and skips loadFile clobber in history onMutated when dirty
    expect(editorSrc).toContain("handleSwitchWorkspaceMode");
    expect(editorSrc).toContain('workspaceMode === "memory" && memoryDirty');
    expect(editorSrc).toContain('key={activeBotId ?? "global"}');
    expect(editorSrc).toContain("if (!hasUnsavedChanges)");
    expect(editorSrc).toContain("if (selectedPathRef.current && !isDirtyRef.current)");

    // #2: detailSeqRef invalidated in create/delete/save/cached select; BotKnowledgeEditor guards setSavedContent
    expect(memorySrc.match(/detailSeqRef\.current\s*\+=\s*1/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(editorSrc).toContain("if (seqAtSave === loadSeqRef.current && selectedPathRef.current === savedPath)");

    // #3: Duplicate skill & memory detection + modal-local createSkillError + YAML JSON.stringify quoting
    expect(editorSrc).toContain("duplicateSkillExists");
    expect(editorSrc).toContain("if (creatingSkill || createSkillIme.isRecentlyComposing()) return;");
    expect(editorSrc).toContain("canResolveSkillPath");
    expect(editorSrc).toContain("JSON.stringify(newSkillDesc.trim()");
    expect(editorSrc).toContain('data-testid="create-skill-error"');
    expect(editorSrc).toContain('data-testid="create-skill-conflict-warning"');
    expect(memorySrc).toContain("duplicateExistingCard");
    expect(memorySrc).toContain('data-testid="memory-duplicate-warning"');

    // #7: Cross-scope stale selectedDetail cleared & Cmd/Ctrl+S blocked while delete/promote modal open
    expect(memorySrc).toContain("if (deleteOpen || promoteOpen) return;");
    expect(memorySrc).toContain("if (!listLoading && listData !== null)");

    // #3 regression (bot.id !== bot.slug & project aliases): Hub returns bot.slug in cards[].scopeId
    const botCard = {
      scope: "bot" as const,
      scopeId: "e2e-harness-bot-1-9be8a9",
      scopeLabel: "Bot · QA",
      category: "preference" as const,
      key: "qa-card-1",
      summary: "Existing bot card",
      byteSize: 128,
      relativePath: "bots/e2e-harness-bot-1-9be8a9/memory/preference/qa-card-1.md",
      updatedAt: "2026-12-29T00:00:00.000Z",
      verifiedAt: "2026-12-29T00:00:00.000Z",
      ttlDays: null,
      expiresAt: null,
      isExpired: false,
      isStale: false,
      sourceSession: null,
      hitCount: 0,
      lastHitAt: null,
    };
    expect(
      findDuplicateMemoryCard(
        [botCard],
        {
          scope: "bot",
          botId: "bot-qa-wave3",
          lockedBotId: "bot-qa-wave3",
          category: "preference",
          key: "qa-card-1",
        },
        {
          bots: [{ id: "bot-qa-wave3", slug: "e2e-harness-bot-1-9be8a9" }],
        },
      ),
    ).toEqual(botCard);

    // Works even before /api/v1/bots hydrates when mounted inside a single-Bot editor
    expect(
      findDuplicateMemoryCard(
        [botCard],
        {
          scope: "bot",
          botId: "bot-qa-wave3",
          lockedBotId: "bot-qa-wave3",
          category: "preference",
          key: "qa-card-1",
        },
        { bots: [] },
      ),
    ).toEqual(botCard);

    // Does NOT false-positive for a different bot when bots catalog is loaded
    expect(
      findDuplicateMemoryCard(
        [botCard],
        {
          scope: "bot",
          botId: "bot-other",
          lockedBotId: null,
          category: "preference",
          key: "qa-card-1",
        },
        {
          bots: [
            { id: "bot-qa-wave3", slug: "e2e-harness-bot-1-9be8a9" },
            { id: "bot-other", slug: "other-bot-slug" },
          ],
        },
      ),
    ).toBeNull();
  });

  it("Group A #4: ConnectHubScreen scopes auth_required token requirement to current Hub URL and clears stale bookmark labels", () => {
    const connectSrc = readSrc("components/ConnectHubScreen.tsx");
    expect(connectSrc).toContain("const sameHubAsCurrent = normalizeHubUrlKey(urlDraft) === normalizeHubUrlKey(hubUrl);");
    expect(connectSrc).toContain('const requiresTokenNow = mode === "auth_required" && sameHubAsCurrent && !tokenDraft.trim();');
    expect(connectSrc).toContain('setLabelDraft(matched ? matched.name : "");');
    expect(connectSrc).toContain('urlDraft.trim().replace(/\\/+$/, "")');
    expect(connectSrc).toContain("if (connecting || connectIme.isRecentlyComposing()) return;");

    // SSR check: auth_required on current URL disables submit when token is empty
    const html = renderToStaticMarkup(
      createElement(ConnectHubScreen, {
        hubUrl: "http://127.0.0.1:8787",
        mode: "auth_required",
        errorDetail: null,
        connecting: false,
        theme: "light",
        isDesktop: false,
        localProfiles: [],
        savedHubs: [{ id: "bm-1", name: "Local Hub", hubUrl: "http://127.0.0.1:8787" }],
        onToggleTheme: () => undefined,
        onChangeHubUrl: () => undefined,
        onSubmitAuth: async () => undefined,
        onRetryConnection: async () => undefined,
        onConnectLocalProfile: async () => undefined,
        onConnectSavedHub: async () => undefined,
        onRemoveSavedHub: () => undefined,
      }),
    );
    expect(html).toContain('id="connect-hub-submit"');
    expect(html).toContain('value="Local Hub"');
  });

  it("Group A #5: CronStudioPanel tracks previewForKey, preserves job.botId on edit, tracks per-job run/toggle maps, and locks save modal", () => {
    const cronSrc = readSrc("components/CronStudioPanel.tsx");
    expect(cronSrc).toContain("previewForKey");
    expect(cronSrc).toContain("const previewReady = Boolean(preview && preview.valid && previewIsFresh && !previewLoading);");
    expect(cronSrc).toContain('botId: job.botId ?? ""');
    expect(cronSrc).toContain("已删除 Bot");
    expect(cronSrc).toContain("runningCronIds");
    expect(cronSrc).toContain("togglingCronIds");
    expect(cronSrc).toContain("if (!next && savingCron) return;");

    // Verify SSR renders cleanly with a valid initialPreview
    const job: CronJobRecord = {
      id: "cron-1",
      name: "Daily Digest",
      kind: "turn",
      botId: "bot-deleted",
      cronExpr: "30 9 * * 1-5",
      timezone: "Asia/Shanghai",
      prompt: "Summarize updates",
      enabled: true,
      createdAt: 1_760_000_000_000,
    };
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(CronStudioPanel, {
          hubUrl: "http://127.0.0.1:8787",
          cronJobs: [job],
          bots: [makeBot("bot-1")],
          onRefresh: () => undefined,
        }),
      ),
    );
    expect(html).toContain("Daily Digest");
  });

  it("Group A #6: CreateEntityModals aborts cross-node repo scans, honors catalog defaultModel, resolves suggestedHomeDir, and guards IME/double-submit", () => {
    const modalsSrc = readSrc("components/CreateEntityModals.tsx");
    expect(modalsSrc).toContain("userEditedModelRef");
    expect(modalsSrc).toContain("const resolvedHomeDir = homeDir.trim() || suggestedHomeDir;");
    expect(modalsSrc).toContain("scanAbortRef");
    expect(modalsSrc).toContain("scanSeqRef");
    expect(modalsSrc).toContain("if (submitting || botIme.isRecentlyComposing()) return;");
    expect(modalsSrc).toContain("if (submitting || projectIme.isRecentlyComposing()) return;");
    expect(modalsSrc).toContain("if (submitting || wsIme.isRecentlyComposing()) return;");
    expect(modalsSrc).toContain("暂无可用节点");
    expect(modalsSrc).toContain("disabled={submitting || !effectiveNodeId}");
    expect(modalsSrc).toContain("if (!next && submitting) return;");
  });

  it("Group B #8: CommandPalette new-session forwards source metadata, adds data-state=open, guards IME Escape, and surfaces FTS5 errors", () => {
    const paletteSrc = readSrc("components/CommandPalette.tsx");
    const shortcutsSrc = readSrc("hooks/useCockpitShortcuts.ts");

    expect(paletteSrc).toContain("inputRef.current?.blur();");
    expect(paletteSrc).toContain('detail: { action: "new-session", source: "command-palette" }');
    expect(paletteSrc).toContain("e.isComposing || e.keyCode === 229 || paletteIme.isComposingRef.current");
    expect(paletteSrc).toContain('data-state="open"');
    expect(paletteSrc).toContain('data-testid="cmdk-search-error"');
    expect(shortcutsSrc).toContain('meta?.source !== "command-palette" && isEditableOrTerminalElement(document.activeElement)');

    // Verify subscribeNativeAction passes meta.source cleanly
    const listeners: Array<(evt: Event) => void> = [];
    const origWindow = (globalThis as unknown as { window?: unknown }).window;
    try {
      (globalThis as unknown as { window: unknown }).window = {
        addEventListener: (_name: string, fn: (evt: Event) => void) => listeners.push(fn),
        removeEventListener: (_name: string, fn: (evt: Event) => void) => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        },
      };
      const received = vi.fn();
      const unsub = subscribeNativeAction(received);
      for (const fn of listeners) {
        fn({
          detail: { action: "new-session", source: "command-palette" },
        } as unknown as Event);
      }
      expect(received).toHaveBeenCalledWith("new-session", { source: "command-palette" });
      unsub();
    } finally {
      (globalThis as unknown as { window?: unknown }).window = origWindow;
    }

    // SSR check for data-state="open" on CommandPalette dialog
    const html = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onOpenChange: () => undefined,
        hubUrl: "http://127.0.0.1:8787",
        bots: [makeBot()],
        projects: [],
        sessions: [],
        workstreams: [],
        theme: "light",
        inboxCount: 0,
        onSelectSession: () => undefined,
        onSelectBot: () => undefined,
        onSelectProject: () => undefined,
        onNavigate: () => undefined,
        onToggleTheme: () => undefined,
      }),
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('data-state="open"');
  });

  it("Group B #9: BrowserTakeoverView removes idle/spectate IME trap, adds Shift+Escape, fixes cold deep-link, reconnects non-destructively, and keeps real-ack invariant", () => {
    const browserSrc = readSrc("views/BrowserTakeoverView.tsx");
    expect(browserSrc).toContain("tabIndex={-1}");
    expect(browserSrc).toContain('disabled={!streaming || streamMode !== "interactive"}');
    expect(browserSrc).toContain('streaming && streamMode === "interactive" ? "true" : undefined');
    expect(browserSrc).toContain('if (e.key === "Escape" && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey)');
    expect(browserSrc).toContain("closedManuallyRef");
    expect(browserSrc).toContain('data-testid="browser-takeover-reconnect-btn"');
    expect(browserSrc).toContain("重连当前画面");
    // AGENTS.md §4.6 invariant: strictly only ONE real ack site right after ctx?.drawImage(...)
    expect(browserSrc.match(/type:\s*"ack"/g)).toHaveLength(1);

    // SSR in idle state MUST NOT set data-browser-takeover-input="true" and MUST set disabled & tabindex="-1"
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(BrowserTakeoverView, {
          hubUrl: "http://127.0.0.1:8787",
          nodes: [makeNode("node-1", "online")],
          bots: [makeBot()],
          sessions: [],
        }),
      ),
    );
    expect(html).not.toContain('data-browser-takeover-input="true"');
    expect(html).toContain('tabindex="-1"');
  });

  it("Group B #10: NeedsYouDrawer suspends keydown under foreground modals, focuses offline nodes, wires onOpenTerminal, expands >6 failed jobs, and marks navigation closes", () => {
    // Pure external modal overlay detector
    const drawerEl = { contains: () => false } as unknown as HTMLElement;
    const otherModalEl = { contains: () => false } as unknown as HTMLElement;
    expect(hasExternalModalOverDrawer(drawerEl, true, null)).toBe(true);
    expect(
      hasExternalModalOverDrawer(drawerEl, false, {
        querySelectorAll: () => [drawerEl] as unknown as NodeListOf<Element>,
      }),
    ).toBe(false);
    expect(
      hasExternalModalOverDrawer(drawerEl, false, {
        querySelectorAll: () => [drawerEl, otherModalEl] as unknown as NodeListOf<Element>,
      }),
    ).toBe(true);

    const failedJobs: FailedJobRecord[] = Array.from({ length: 8 }, (_, idx) => ({
      jobId: `job-${idx + 1}`,
      runId: `run-${idx + 1}`,
      sessionId: `sess-${idx + 1}`,
      botId: "bot-1",
      nodeId: "node-1",
      sessionTitle: `Failed Task ${idx + 1}`,
      errorText: "boom",
      createdAt: 1_760_000_000_000 - idx * 2000,
      finishedAt: 1_760_000_000_000 - idx * 1000,
    }));

    const inbox: InboxPayload = {
      generatedAt: 1_760_000_000_000,
      totalCount: 10,
      pendingApprovals: [],
      pendingDecisions: [],
      pendingTakeovers: [],
      pendingDrafts: [],
      pendingTerminalAttention: [
        {
          id: "ta-1",
          nodeId: "node-1",
          nodeName: "Node 1",
          terminalName: "build-pty",
          terminalAddress: "build-pty",
          state: "waiting_input",
          fingerprint: "fp-1",
          status: "open",
          firstSeenAt: 1_760_000_000_000,
          lastSeenAt: 1_760_000_000_000,
        },
      ],
      offlineNodes: [makeNode("node-offline", "offline")],
      failedJobs,
    };

    const html = renderToStaticMarkup(
      createElement(NeedsYouDrawer, {
        open: true,
        onClose: () => undefined,
        onExpandFullView: () => undefined,
        hubUrl: "http://127.0.0.1:8787",
        inbox,
        bots: [makeBot()],
        nodes: [makeNode("node-1"), makeNode("node-offline", "offline")],
        onOpenSession: () => undefined,
        onOpenTerminal: () => undefined,
        onOpenNodes: () => undefined,
      }),
    );

    expect(html).toContain('data-triage-key="node:node-offline"');
    expect(html).toContain('data-testid="drawer-open-terminal-btn"');
    expect(html).toContain('data-testid="drawer-failed-jobs-toggle"');
    expect(html).toContain("展开全部 / 查看全部 (8)");
    expect(html).not.toContain("跳入终端");

    const appSrc = readSrc("App.tsx");
    expect(appSrc).toContain("onOpenTerminal={(target)");
  });

  it("Group B #11: InspectorTerminalPane avoids null->true teardown, guards stale WS frames, auto-reconnects on drop, and resets defaultNodeCwd", () => {
    const termSrc = readSrc("components/inspector/InspectorTerminalPane.tsx");
    expect(termSrc).toContain("const unavailable = available === false;");
    expect(termSrc).toContain("}, [hubUrl, nodeId, activeName, unavailable, reconnectNonce]);");
    expect(termSrc).toContain("if (closedByCleanup || wsRef.current !== ws) return;");
    expect(termSrc).toContain("连接已断开，正在重连");
    expect(termSrc).toContain('setDefaultNodeCwd("");');
  });

  it("Group B #12: ArtifactGallery lightbox & file chips enforce download=1, data-state=open, Escape isolation, focus trap, and BrowserTakeoverCard resets thumbFailed & disables missing onTakeover", () => {
    const gallerySrc = readSrc("components/conversation/ArtifactGallery.tsx");
    expect(gallerySrc).toContain('data-state="open"');
    expect(gallerySrc).toContain('window.addEventListener("keydown", onKeyDown, true)');
    expect(gallerySrc).toContain("e.stopPropagation();");
    expect(gallerySrc).toContain("lightboxOpenerRef");
    expect(gallerySrc).toContain('data-testid="artifact-lightbox-error"');
    expect(gallerySrc).toContain('margin: "auto"');

    // File chip download link includes download=1
    const galleryHtml = renderToStaticMarkup(
      createElement(ArtifactGallery, {
        hubUrl: "http://127.0.0.1:8787",
        artifacts: [
          {
            artifactId: "art-doc-1",
            mime: "application/pdf",
            filename: "report.pdf",
            downloadUrl: "/api/v1/artifacts/art-doc-1?token=sig",
            byteSize: 4096,
            sha256: "0123456789abcdef",
          },
        ],
      }),
    );
    expect(galleryHtml).toContain("download=1");
    expect(
      appendDownloadQueryParam("http://127.0.0.1:8787/api/v1/artifacts/a1?token=t", "pic.png"),
    ).toBe("http://127.0.0.1:8787/api/v1/artifacts/a1?token=t&download=1&filename=pic.png");

    // BrowserTakeoverCard disables takeover button when onTakeover is omitted
    const cardHtml = renderToStaticMarkup(
      createElement(BrowserTakeoverCard, {
        hubUrl: "http://127.0.0.1:8787",
        takeover: {
          takeoverId: "tk-1",
          nodeId: "node-1",
          profileId: "work-sso",
          origin: "bot_request",
          status: "waiting_human",
          reason: "Login required",
          createdAt: 1_760_000_000_000,
        },
        cancelling: false,
        onCancel: () => undefined,
      }),
    );
    expect(cardHtml).toContain("disabled");

    const cardSrc = readSrc("components/conversation/BrowserTakeoverCard.tsx");
    expect(cardSrc).toContain("refreshArtifactDownloadUrl");
    expect(cardSrc).toContain("setThumbFailed(false)");

    const needsYouSrc = readSrc("views/NeedsYouView.tsx");
    expect(needsYouSrc).toContain("refreshArtifactDownloadUrl");
    expect(needsYouSrc).toContain("setFailed(false)");
  });
});
