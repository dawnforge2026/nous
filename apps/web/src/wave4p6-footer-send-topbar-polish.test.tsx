import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type {
  BotSummary,
  NodeSummary,
  ProjectSummary,
  SessionSummary,
  WorkstreamSummary,
} from "./lib/api.js";
import type { ConversationTurn } from "./lib/chat-stream.js";
import { computeContextWaterLevel } from "./lib/rollover-chains.js";
import {
  COMPOSER_TEXTAREA_MIN_HEIGHT_PX,
  ConversationComposer,
} from "./components/conversation/ConversationComposer.js";
import { ConversationHeader } from "./components/conversation/ConversationHeader.js";
import { ConversationOutlinePopover } from "./components/conversation/ConversationOutlinePopover.js";
import { ConversationStreamList } from "./components/conversation/ConversationStreamList.js";
import { ConversationTurnBlock } from "./components/conversation/TurnBlock.js";
import { ContextWaterLevelPopover } from "./components/ui/ContextWaterLevelPopover.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));
const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanupCallbacks.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // ignore teardown errors
    }
  }
}, 30_000);

function readSrc(relPath: string): string {
  return readFileSync(join(SRC_ROOT, relPath), "utf8");
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_w4p6_1",
    botId: "bot_1",
    nodeId: "node_1",
    title: "Wave 4.6 Final Polish",
    provider: "codex-acp",
    model: "gpt-5.4",
    effort: "medium",
    generation: 1,
    status: "idle",
    turnCount: 3,
    totalInputTokens: 657_300,
    totalCachedTokens: 650_000,
    totalOutputTokens: 521,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_050_000,
    ...overrides,
  };
}

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_1",
    slug: "dev-bot",
    name: "Dev Bot",
    defaultNodeId: "node_1",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5.4",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/workspace/nous",
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_1",
    name: "workstation-01",
    platform: "linux",
    arch: "x64",
    status: "online",
    lastHeartbeat: 1_750_000_050_000,
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    ...overrides,
  };
}

function makeProject(): ProjectSummary {
  return {
    id: "proj_1",
    name: "nous",
    nodeId: "node_1",
    repoPath: "/workspace/nous",
    defaultBranch: "main",
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_050_000,
  };
}

function makeWorkstream(): WorkstreamSummary {
  return {
    id: "ws_1",
    title: "Wave 4.6 Polish",
    status: "active",
    briefMd: "Final visual and motion polish",
    tags: [],
    activeSessionCount: 1,
    totalSessionCount: 1,
    activeWorktreeCount: 1,
    docCount: 0,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_050_000,
  };
}

function makeTurn(overrides: Partial<ConversationTurn> = {}): ConversationTurn {
  return {
    turnIndex: 1,
    userEvent: {
      eventId: "ev_u1",
      text: "你好，帮我查下",
      permissionLevel: "L1",
      artifacts: [],
      createdAt: 1_750_000_000_000,
    },
    thinkingText: "",
    tools: [],
    failovers: [],
    acpExtensions: [],
    approvals: [],
    takeovers: [],
    decisions: [],
    delegations: [],
    steers: [],
    childReports: [],
    assistantFinal: {
      eventId: "ev_a1",
      seq: 2,
      finalText: "已经帮你核查完毕，关键指标一切正常。",
      createdAt: 1_750_000_005_000,
    },
    usage: {
      inputTokens: 657_300,
      cachedTokens: 650_000,
      outputTokens: 521,
      generationMs: 500,
      ttftMs: 120,
    },
    cancelled: false,
    ...overrides,
  };
}

function makeSharedTurnProps(session: SessionSummary, bot: BotSummary, node: NodeSummary) {
  return {
    hubUrl: "http://127.0.0.1:4317",
    theme: "light" as const,
    session,
    bot,
    bots: [bot],
    nodes: [node],
    botById: new Map<string, BotSummary>([[bot.id, bot]]),
    nodeById: new Map<string, NodeSummary>([[node.id, node]]),
    activeStreamSessionId: session.id,
    childSessionById: new Map<string, SessionSummary>(),
    turnIndexToCopy: undefined,
    editingTurn: null,
    setEditingTurn: () => undefined,
    onStartRollbackEdit: () => undefined,
    onRollbackOnlyTurn: () => undefined,
    onForkFromTurn: () => undefined,
    onSaveAsTemplate: () => undefined,
    onQuickCapture: () => undefined,
    onToggleBookmark: () => undefined,
    isBookmarked: false,
    rollbackPreviewState: undefined,
    isHighlighted: false,
    isOutlineFlashed: false,
    flashedTurn: null,
    liveAttachesToLastTurn: false,
    lastTurnIndex: 1,
    latestFinalTurnIndex: 1,
    isRunning: false,
    sending: false,
    rollingBackTurn: null,
    runningElapsedMs: 0,
    liveText: "",
    liveThinking: "",
    copiedKey: null,
    cancellingTakeoverId: null,
    busyDecisionId: null,
    liveTakeoverStatusById: new Map(),
    liveDecisionById: new Map(),
    resolveBotIdForChildReport: () => undefined,
    onOpenInspector: () => undefined,
    onOpenFile: () => undefined,
    onCopyText: async () => undefined,
    onQuickReply: async () => undefined,
    onResolveApproval: async () => undefined,
    onCancelTakeover: async () => undefined,
    onAnswerDecision: async () => undefined,
    onDismissDecision: async () => undefined,
    onInlineRollback: async () => undefined,
    onRollbackAndResend: async () => undefined,
  };
}

describe("Wave 4.6 — Item 1: Flush-Left Assistant Footer Telemetry (Zero Left Void)", () => {
  it("renders turn-usage-telemetry BEFORE assistant-turn-micro-actions in DOM order inside assistant-turn-footer", () => {
    const session = makeSession();
    const bot = makeBot();
    const node = makeNode();
    const turn = makeTurn();

    const html = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        ...makeSharedTurnProps(session, bot, node),
        turn,
        turnEvents: [],
        segmentSessionId: session.id,
        readOnly: false,
        isCurrentSegment: true,
      }),
    );

    const footerIdx = html.indexOf('data-testid="assistant-turn-footer"');
    const telemetryIdx = html.indexOf('data-testid="turn-usage-telemetry"');
    const microActionsIdx = html.indexOf('data-testid="assistant-turn-micro-actions"');

    expect(footerIdx).toBeGreaterThan(-1);
    expect(telemetryIdx).toBeGreaterThan(footerIdx);
    expect(microActionsIdx).toBeGreaterThan(telemetryIdx);
  });
});

describe("Wave 4.6 — Item 2: Zero-Jump User Bubble & Composer Baseline Stability", () => {
  it("renders user-turn-micro-actions OUTSIDE user-message-bubble inside nous-user-turn-group before user-turn-meta", () => {
    const session = makeSession();
    const bot = makeBot();
    const node = makeNode();
    const turn = makeTurn();

    const html = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        ...makeSharedTurnProps(session, bot, node),
        turn,
        turnEvents: [],
        segmentSessionId: session.id,
        readOnly: false,
        isCurrentSegment: true,
      }),
    );

    const groupIdx = html.indexOf('data-testid="user-turn-group"');
    const bubbleIdx = html.indexOf('data-testid="user-message-bubble"');
    const footerIdx = html.indexOf('data-testid="user-turn-footer"');
    const microIdx = html.indexOf('data-testid="user-turn-micro-actions"');
    const metaIdx = html.indexOf('data-testid="user-turn-meta"');

    expect(groupIdx).toBeGreaterThan(-1);
    expect(bubbleIdx).toBeGreaterThan(groupIdx);
    expect(footerIdx).toBeGreaterThan(bubbleIdx);
    expect(microIdx).toBeGreaterThan(footerIdx);
    expect(metaIdx).toBeGreaterThan(microIdx);

    // Confirm user-message-bubble closes BEFORE user-turn-footer & micro-actions begin
    const bubbleSlice = html.slice(bubbleIdx, footerIdx);
    expect(bubbleSlice).not.toContain('data-testid="user-turn-micro-actions"');
    expect(bubbleSlice).not.toContain("第 1 轮");

    // Hover CSS rules cover both parent .nous-user-turn-group and [data-testid="user-message-bubble"]
    const craftCss = readSrc("styles/stage-composer-craft3.css");
    expect(craftCss).toContain(".nous-user-turn-group:hover .nous-turn-micro-actions");
    expect(craftCss).toContain(".nous-user-turn-group:focus-within .nous-turn-micro-actions");
    expect(craftCss).toContain('[data-testid="user-message-bubble"]:hover .nous-turn-micro-actions');
  });

  it("matches optimistic user bubble geometry 1:1 with settled user bubble using nous-user-turn-group", () => {
    const session = makeSession();
    const bot = makeBot();
    const node = makeNode();

    const streamHtml = renderToStaticMarkup(
      createElement(ConversationStreamList, {
        scrollContainerRef: createRef<HTMLDivElement>(),
        onContainerScroll: () => undefined,
        showScrollBottomBtn: false,
        onScrollToBottom: () => undefined,
        theme: "light",
        session,
        bot,
        node,
        project: makeProject(),
        effectiveCwd: "/workspace/nous",
        pasteShortcutLabel: "Cmd+V",
        activeStreamSessionId: session.id,
        isViewingOlderSegment: false,
        unloadedPriorGenerationsCount: 0,
        loadingPriorGen: false,
        unloadedPriorAnchorLabel: "",
        onLoadPriorGeneration: async () => undefined,
        priorSegmentTimelines: [],
        priorChainGenerations: [],
        currentChainGen: null,
        resolveRolloverDividerMeta: () => ({
          fromSessionId: "a",
          toSessionId: "b",
          toGenerationIndex: 2,
          isJustNow: false,
          rolloverReason: null,
          continuityBrief: null,
        }),
        hasMoreEvents: false,
        loadingEvents: false,
        loadingEarlierEvents: false,
        onLoadEarlierEvents: async () => undefined,
        eventsLength: 0,
        loadedPriorSegmentsLength: 0,
        turns: [],
        eventsByTurn: new Map(),
        optimisticMsg: { text: "你好，帮我查下", createdAt: Date.now() },
        hasLiveStream: false,
        liveAttachesToLastTurn: false,
        liveText: "",
        liveThinking: "",
        runningElapsedMs: 0,
        onOpenFile: () => undefined,
        sharedTurnProps: makeSharedTurnProps(session, bot, node),
      }),
    );

    const optGroupIdx = streamHtml.indexOf('data-testid="optimistic-user-turn-group"');
    const optBubbleIdx = streamHtml.indexOf('data-testid="optimistic-user-message-bubble"');
    const optFooterIdx = streamHtml.indexOf('data-testid="optimistic-user-turn-footer"');
    expect(optGroupIdx).toBeGreaterThan(-1);
    expect(optBubbleIdx).toBeGreaterThan(optGroupIdx);
    expect(optFooterIdx).toBeGreaterThan(optBubbleIdx);

    const optBubbleTagSlice = streamHtml.slice(optGroupIdx, optFooterIdx);
    expect(optBubbleTagSlice).toContain('class="nous-user-message-bubble"');
    expect(optBubbleTagSlice).toContain('class="nous-user-message-text"');
    expect(optBubbleTagSlice).not.toContain("已发送…");

    const craftCss = readSrc("styles/stage-composer-craft3.css");
    expect(craftCss).toContain("padding: 10px 14px;");
    expect(craftCss).toContain("border-radius: 14px 14px 4px 14px;");
    expect(craftCss).toContain("max-width: 88%;");
    expect(craftCss).toContain("font-size: 14px;");
    expect(craftCss).toContain("line-height: 1.6;");

    const optFooterSlice = streamHtml.slice(optFooterIdx);
    expect(optFooterSlice).toContain("已发送…");
  });

  it("initializes composer textarea with explicit 24px height and concise running placeholder", () => {
    const queueHtml = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: makeSession({ status: "running" }),
        isRunning: true,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: createRef<HTMLTextAreaElement>(),
        fileInputRef: createRef<HTMLInputElement>(),
        attachments: [],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: { primary: [{ id: "gpt-5.4", label: "GPT-5.4" }], others: [] },
        customModelInput: "",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "Cmd+V",
        sendShortcut: "enter",
        isMac: true,
        busySendMode: "queue",
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );

    const textareaMatch = /<textarea\b[^>]*>/.exec(queueHtml)?.[0] ?? "";
    expect(textareaMatch).toContain(`height:${COMPOSER_TEXTAREA_MIN_HEIGHT_PX}px`);
    expect(textareaMatch).toContain(`min-height:${COMPOSER_TEXTAREA_MIN_HEIGHT_PX}px`);
    expect(textareaMatch).toContain(
      'placeholder="Enter 排队 · ⌘Enter 打断纠偏 · Esc 停止"',
    );
  });
});

describe("Wave 4.6 — Item 3: Craft 3.0 Quiet-Ghost Session Topbar Redesign", () => {
  it("renders 26x26 avatar, compact node subtitle with full OS tooltip, hover-reveal refresh, hairline status pill, quiet-ghost telemetry, divider, and .ui-btn-selected inspector toggle", () => {
    const sess = makeSession({ status: "running", activeDelegationsCount: 1 });
    const bot = makeBot();
    const node = makeNode({ name: "MacBook Pro (dev_mac)", platform: "darwin" });
    const waterLevel = computeContextWaterLevel(66_000, 200_000);

    const baseProps = {
      session: sess,
      bot,
      node,
      project: makeProject(),
      activeStreamSessionId: sess.id,
      topBarLeftInset: 14,
      isMacOverlay: false,
      editingTitle: false,
      setEditingTitle: () => undefined,
      titleDraft: sess.title ?? "",
      setTitleDraft: () => undefined,
      onSaveTitle: async () => undefined,
      onRefreshTitleFromGoal: async () => undefined,
      linkedWorkstream: makeWorkstream(),
      selectableWorkstreams: [makeWorkstream()],
      delegationChildCount: 1,
      workstreamModalOpen: false,
      setWorkstreamModalOpen: () => undefined,
      wsDraftId: "ws_1",
      setWsDraftId: () => undefined,
      wsDraftStageTag: "",
      setWsDraftStageTag: () => undefined,
      wsDraftContextMode: "standard" as const,
      setWsDraftContextMode: () => undefined,
      wsIncludeSubtree: true,
      setWsIncludeSubtree: () => undefined,
      savingWsLink: false,
      onOpenWorkstreamModal: () => undefined,
      onSaveWorkstreamLink: async () => undefined,
      onDetachWorkstream: async () => undefined,
      contextWaterLevel: waterLevel,
      rolloverChainInfo: {
        segments: [sess],
        currentIdx: 0,
        latestSegment: sess,
        isViewingOlderSegment: false,
        targetLatestSessionId: sess.id,
      },
      effectiveRolloverCount: 0,
      rolloverBadgeLabel: null,
      onOpenBot: () => undefined,
      onOpenInspector: () => undefined,
      outlineTurns: [makeTurn()],
      onJumpToTurn: () => undefined,
      onToggleTurnBookmark: () => undefined,
    };

    const openHtml = renderToStaticMarkup(
      createElement(ConversationHeader, { ...baseProps, inspectorOpen: true }),
    );
    const closedHtml = renderToStaticMarkup(
      createElement(ConversationHeader, { ...baseProps, inspectorOpen: false }),
    );

    // 1. 26x26 avatar badge with 7px border-radius
    const avatarTag = /<button[^>]*data-testid="header-bot-avatar"[^>]*>/.exec(openHtml)?.[0] ?? "";
    expect(avatarTag).toContain("width:26px");
    expect(avatarTag).toContain("height:26px");
    expect(avatarTag).toContain("border-radius:7px");

    // 2. Compact node subtitle omits trailing `· macOS` inline while preserving full label in title tooltip
    const nodeSpan =
      /<span[^>]*data-testid="header-node-label"[^>]*>[\s\S]*?<\/span><\/span>/.exec(openHtml)?.[0] ??
      "";
    expect(nodeSpan).toContain('title="MacBook Pro · macOS"');
    expect(nodeSpan).toContain(">MacBook Pro<");
    expect(nodeSpan).not.toContain(">MacBook Pro · macOS<");

    // 3. Sleek hairline status pill class
    expect(openHtml).toContain("nous-header-status-pill");

    // 4. Right zone quiet-ghost outline + water level + divider + .ui-btn-selected inspector toggle
    expect(openHtml).toContain('class="nous-outline-trigger nous-touch-target"');
    expect(openHtml).toContain('class="nous-water-ring-trigger nous-water-level-trigger"');
    expect(openHtml).toContain('data-testid="header-actions-divider"');

    const openToggleBtn =
      /<button[^>]*data-testid="header-inspector-toggle-btn"[^>]*>/.exec(openHtml)?.[0] ?? "";
    expect(openToggleBtn).toContain("ui-btn-selected");
    expect(openToggleBtn).not.toContain("ui-btn-ghost");

    const closedToggleBtn =
      /<button[^>]*data-testid="header-inspector-toggle-btn"[^>]*>/.exec(closedHtml)?.[0] ?? "";
    expect(closedToggleBtn).toContain("ui-btn-ghost");
    expect(closedToggleBtn).not.toContain("ui-btn-selected");

    // 5. CSS rules verify quiet-ghost borderless triggers & hover-only refresh button
    const indexCss = readSrc("styles/index.css");
    const convCss = readSrc("styles/conversation-v2.css");
    expect(indexCss).toMatch(
      /\.nous-chat-topbar-title-row\s+\.nous-chat-topbar-refresh-btn\s*\{[^}]*opacity:\s*0;/,
    );
    expect(indexCss).toMatch(
      /\.nous-water-ring-trigger,\s*\.nous-water-level-trigger\s*\{[^}]*background:\s*transparent;[^}]*\}/,
    );
    expect(convCss).toMatch(
      /\.nous-outline-trigger\s*\{[^}]*border:\s*1px\s+solid\s+transparent;[^}]*background:\s*transparent;/,
    );

    // 6. Standalone triggers check (warn/critical still tag data-level)
    const warnWater = renderToStaticMarkup(
      createElement(ContextWaterLevelPopover, {
        contextWaterLevel: { ...waterLevel, level: "warn", pct: 82 },
        labelText: "82%",
        unknownTooltip: "",
        totalInputTokens: 1000,
        totalCachedTokens: 0,
        totalOutputTokens: 200,
        segments: [sess],
        activeStreamSessionId: sess.id,
        effectiveRolloverCount: 0,
        rolloverBadgeLabel: null,
      }),
    );
    expect(warnWater).toContain('data-level="warn"');
    expect(warnWater).toContain("nous-water-level-trigger");

    const outlineHtml = renderToStaticMarkup(
      createElement(ConversationOutlinePopover, {
        turns: [makeTurn()],
        bookmarkedTurns: new Set<number>(),
        onJumpToTurn: () => undefined,
        onToggleBookmark: () => undefined,
        renderInlineForTest: true,
      }),
    );
    expect(outlineHtml).toContain("nous-outline-trigger");
  });
});

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

function findChromiumExecutable(): string | undefined {
  const candidates = [
    process.env.NOUS_CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return undefined;
}

describe("Wave 4.6 — Real Chromium Playwright Layout & Motion Stability Verification", () => {
  it("verifies flush-left assistant telemetry, compact short user bubble, 24px composer, and quiet-ghost topbar in Light & Dark modes", async (ctx) => {
    const webDistDir = resolve(SRC_ROOT, "..", "dist");
    const hubDistEntry = resolve(SRC_ROOT, "..", "..", "hub", "dist", "hub-server.js");
    const hubAuthEntry = resolve(SRC_ROOT, "..", "..", "hub", "dist", "auth.js");

    if (!existsSync(join(webDistDir, "index.html")) || !existsSync(hubDistEntry) || !existsSync(hubAuthEntry)) {
      console.warn("[wave4p6 playwright] Built web/hub dist missing; skipping browser geometry test");
      ctx.skip();
      return;
    }

    const { chromium } = await import("playwright-core");
    const executablePath = findChromiumExecutable();
    let browser;
    try {
      browser = await chromium.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      });
    } catch (err) {
      console.warn("[wave4p6 playwright] Chromium unavailable, skipping:", err);
    }
    if (!browser) {
      ctx.skip();
      return;
    }
    cleanupCallbacks.push(() => browser.close());

    const hubMod = (await import(pathToFileURL(hubDistEntry).href)) as {
      HubServer: new (opts: Record<string, unknown>) => {
        start(): Promise<{ baseUrl: string; wsNodeUrl: string }>;
        stop(): Promise<void>;
        coreDb: { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } };
        orchestrator: {
          createBot(input: Record<string, unknown>): { id: string };
          createSession(input: Record<string, unknown>): { id: string };
        };
      };
    };
    const authMod = (await import(pathToFileURL(hubAuthEntry).href)) as {
      generateEd25519KeyPair(): { publicKeyPem: string; privateKeyPem: string };
      signChallenge(nonce: string, nodeId: string, privateKeyPem: string): string;
    };

    const webServer = createServer((req, res) => {
      const reqPath = (req.url ?? "/").split("?")[0] || "/";
      const rel = reqPath === "/" ? "/index.html" : reqPath;
      const safeRel = normalize(rel).replace(/^(\.\.(\/|\\|$))+/, "");
      let filePath = resolve(webDistDir, `.${safeRel.startsWith("/") ? safeRel : `/${safeRel}`}`);
      if (
        (filePath !== webDistDir && !filePath.startsWith(`${webDistDir}${sep}`)) ||
        !existsSync(filePath) ||
        !statSync(filePath).isFile()
      ) {
        filePath = join(webDistDir, "index.html");
      }
      const bytes = readFileSync(filePath);
      const mime = MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, { "content-type": mime, "content-length": bytes.byteLength });
      res.end(bytes);
    });
    await new Promise<void>((r) => webServer.listen(0, "127.0.0.1", () => r()));
    cleanupCallbacks.push(
      () =>
        new Promise<void>((r) => {
          webServer.close(() => r());
          webServer.closeAllConnections?.();
        }),
    );
    const webPort = (webServer.address() as AddressInfo).port;
    const webUrl = `http://localhost:${webPort}`;

    const tmpWorkDir = mkdtempSync(join(tmpdir(), "nous-wave4p6-"));
    cleanupCallbacks.push(() => rmSync(tmpWorkDir, { recursive: true, force: true }));

    const hub = new hubMod.HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      artifactDir: join(tmpWorkDir, "artifacts"),
      knowledgeDir: join(tmpWorkDir, "knowledge"),
      apiToken: "wave4p6-token",
      profileName: "home",
      networkBoundary: "local_only",
      allowedOrigins: [webUrl],
      outboxPollMs: 40,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const hubInfo = await hub.start();
    cleanupCallbacks.push(() => hub.stop());

    const { publicKeyPem, privateKeyPem } = authMod.generateEd25519KeyPair();
    const nodeWs = new WebSocket(hubInfo.wsNodeUrl);
    cleanupCallbacks.push(() => {
      try {
        nodeWs.close();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error("Mock node registration timed out")), 8_000);
      nodeWs.addEventListener("message", (evt: MessageEvent) => {
        const msg = JSON.parse(String(evt.data)) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = authMod.signChallenge(msg.params.nonce, "node-w4p6", privateKeyPem);
          nodeWs.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "reg-w4p6",
              priority: "control",
              method: "node.register",
              params: {
                nodeId: "node-w4p6",
                name: "Workstation-Alpha",
                platform: "linux",
                arch: "x64",
                publicKey: publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["codex-acp"],
                  herdrCore: false,
                  agentBrowser: false,
                  osSandbox: "none",
                  cow: "none",
                },
                allowedRoots: [tmpWorkDir],
                readOnlyRoots: [],
                activeRuns: [],
              },
            }),
          );
          return;
        }
        if (msg.id === "reg-w4p6") {
          clearTimeout(timer);
          resolveReady();
          return;
        }
        if (msg.id) {
          nodeWs.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        }
      });
      nodeWs.addEventListener("error", (e) => {
        clearTimeout(timer);
        rejectReady(e);
      });
    });

    const bot = hub.orchestrator.createBot({
      name: "Polish Bot",
      defaultNodeId: "node-w4p6",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: tmpWorkDir,
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Wave 4.6 Quiet-Ghost Polish Session",
    });

    const now = Date.now();
    const insertEvent = hub.coreDb.db.prepare(
      `INSERT INTO session_events (event_id, session_id, seq, turn_index, generation, kind, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertEvent.run(
      "evt_u_1",
      session.id,
      1,
      1,
      1,
      "user_msg",
      JSON.stringify({ type: "user_msg", text: "你好，帮我查下", permissionLevel: "L1", artifacts: [] }),
      now - 10_000,
    );
    insertEvent.run(
      "evt_a_1",
      session.id,
      2,
      1,
      1,
      "assistant_final",
      JSON.stringify({
        type: "assistant_final",
        finalText: "已经核查完成，所有关键服务运行平稳，缓存命中率 99%。",
      }),
      now - 7_000,
    );
    insertEvent.run(
      "evt_usage_1",
      session.id,
      3,
      1,
      1,
      "usage",
      JSON.stringify({
        type: "usage",
        inputTokens: 657_300,
        cachedTokens: 650_000,
        outputTokens: 521,
        peakContextTokens: 89_000,
        generationMs: 500,
        ttftMs: 110,
      }),
      now - 6_500,
    );
    hub.coreDb.db
      .prepare(
        `UPDATE sessions
         SET turn_count = 1, total_input_tokens = 657300, total_cached_tokens = 650000, total_output_tokens = 521, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, session.id);

    for (const theme of ["light", "dark"] as const) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      cleanupCallbacks.push(() => context.close());
      const page = await context.newPage();

      await page.addInitScript(
        ({ hubBaseUrl, token, initialTheme }: { hubBaseUrl: string; token: string; initialTheme: string }) => {
          localStorage.setItem("nous_hub_base_url", hubBaseUrl);
          localStorage.setItem("nous_cockpit_theme", initialTheme);
          sessionStorage.setItem("nous_hub_api_token", token);
        },
        { hubBaseUrl: hubInfo.baseUrl, token: "wave4p6-token", initialTheme: theme },
      );

      await page.goto(`${webUrl}/#/session/${encodeURIComponent(session.id)}`, {
        waitUntil: "domcontentloaded",
      });
      await page.getByTestId("turn-usage-telemetry").waitFor({ state: "visible", timeout: 15_000 });
      await page.waitForTimeout(180);

      // 1. Assistant turn footer: telemetry sits flush-left (0px gap from footer left edge) & 0px shift on hover
      const beforeHover = await page.evaluate(() => {
        const footer = document.querySelector<HTMLElement>('[data-testid="assistant-turn-footer"]');
        const telemetry = document.querySelector<HTMLElement>('[data-testid="turn-usage-telemetry"]');
        const micro = document.querySelector<HTMLElement>('[data-testid="assistant-turn-micro-actions"]');
        return {
          footerLeft: footer?.getBoundingClientRect().left ?? -1,
          telemetryLeft: telemetry?.getBoundingClientRect().left ?? -1,
          telemetryTop: telemetry?.getBoundingClientRect().top ?? -1,
          microOpacity: micro ? parseFloat(getComputedStyle(micro).opacity) : -1,
        };
      });
      expect(Math.abs(beforeHover.telemetryLeft - beforeHover.footerLeft)).toBeLessThanOrEqual(2);
      expect(beforeHover.microOpacity).toBe(0);

      await page.getByTestId("assistant-turn-shell").hover();
      await page.waitForFunction(
        () => {
          const micro = document.querySelector<HTMLElement>('[data-testid="assistant-turn-micro-actions"]');
          return Boolean(micro && parseFloat(getComputedStyle(micro).opacity) >= 0.95);
        },
        undefined,
        { timeout: 5_000 },
      );
      const afterHover = await page.evaluate(() => {
        const telemetry = document.querySelector<HTMLElement>('[data-testid="turn-usage-telemetry"]');
        const micro = document.querySelector<HTMLElement>('[data-testid="assistant-turn-micro-actions"]');
        return {
          telemetryLeft: telemetry?.getBoundingClientRect().left ?? -1,
          telemetryTop: telemetry?.getBoundingClientRect().top ?? -1,
          microOpacity: micro ? parseFloat(getComputedStyle(micro).opacity) : -1,
        };
      });
      expect(Math.abs(afterHover.telemetryLeft - beforeHover.telemetryLeft)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(afterHover.telemetryTop - beforeHover.telemetryTop)).toBeLessThanOrEqual(0.5);
      expect(afterHover.microOpacity).toBeGreaterThanOrEqual(0.95);

      // 2. Short 7-char user bubble stays compact (< 260px) and micro-actions live outside bubble
      const userGeo = await page.evaluate(() => {
        const bubble = document.querySelector<HTMLElement>('[data-testid="user-message-bubble"]');
        const micro = document.querySelector<HTMLElement>('[data-testid="user-turn-micro-actions"]');
        const group = document.querySelector<HTMLElement>('[data-testid="user-turn-group"]');
        return {
          bubbleWidth: bubble?.getBoundingClientRect().width ?? 999,
          microInsideBubble: Boolean(bubble && micro && bubble.contains(micro)),
          microInsideGroup: Boolean(group && micro && group.contains(micro)),
        };
      });
      expect(userGeo.microInsideBubble).toBe(false);
      expect(userGeo.microInsideGroup).toBe(true);
      expect(userGeo.bubbleWidth).toBeLessThan(260);

      await page.getByTestId("user-turn-group").hover();
      await page.waitForFunction(
        () => {
          const micro = document.querySelector<HTMLElement>('[data-testid="user-turn-micro-actions"]');
          return Boolean(micro && parseFloat(getComputedStyle(micro).opacity) >= 0.95);
        },
        undefined,
        { timeout: 5_000 },
      );
      const userAfterHover = await page.evaluate(() => {
        const bubble = document.querySelector<HTMLElement>('[data-testid="user-message-bubble"]');
        const micro = document.querySelector<HTMLElement>('[data-testid="user-turn-micro-actions"]');
        return {
          bubbleWidth: bubble?.getBoundingClientRect().width ?? 999,
          microOpacity: micro ? parseFloat(getComputedStyle(micro).opacity) : -1,
        };
      });
      expect(Math.abs(userAfterHover.bubbleWidth - userGeo.bubbleWidth)).toBeLessThanOrEqual(0.5);
      expect(userAfterHover.microOpacity).toBeGreaterThanOrEqual(0.95);

      // 3. Composer textarea starts at explicit 24px height
      const textareaHeight = await page.evaluate(() => {
        const el = document.querySelector<HTMLTextAreaElement>("#turn-prompt-input");
        return el?.getBoundingClientRect().height ?? 0;
      });
      expect(Math.abs(textareaHeight - COMPOSER_TEXTAREA_MIN_HEIGHT_PX)).toBeLessThanOrEqual(1);

      // 4. Quiet-ghost topbar computed styles (move pointer away from header first)
      await page.mouse.move(10, 800);
      await page.waitForTimeout(180);
      const topbarStyles = await page.evaluate(() => {
        const avatar = document.querySelector<HTMLElement>('[data-testid="header-bot-avatar"]');
        const refresh = document.querySelector<HTMLElement>('[data-testid="refresh-title-from-goal-btn"]');
        const outline = document.querySelector<HTMLElement>('[data-testid="conversation-outline-btn"]');
        const water = document.querySelector<HTMLElement>('[data-testid="context-water-level"]');
        const divider = document.querySelector<HTMLElement>('[data-testid="header-actions-divider"]');
        const nodeLabel = document.querySelector<HTMLElement>('[data-testid="header-node-label"]');
        const outlineCs = outline ? getComputedStyle(outline) : null;
        const waterCs = water ? getComputedStyle(water) : null;
        return {
          avatarWidth: avatar?.getBoundingClientRect().width ?? 0,
          avatarHeight: avatar?.getBoundingClientRect().height ?? 0,
          refreshOpacity: refresh ? parseFloat(getComputedStyle(refresh).opacity) : -1,
          outlineBg: outlineCs?.backgroundColor ?? "",
          outlineBorderColor: outlineCs?.borderTopColor ?? "",
          outlineHeight: outline?.getBoundingClientRect().height ?? 0,
          outlineRadius: outlineCs?.borderRadius ?? "",
          waterBg: waterCs?.backgroundColor ?? "",
          waterBorderColor: waterCs?.borderTopColor ?? "",
          waterHeight: water?.getBoundingClientRect().height ?? 0,
          waterRadius: waterCs?.borderRadius ?? "",
          hasDivider: Boolean(divider && divider.getBoundingClientRect().height >= 12),
          nodeInlineText: nodeLabel?.textContent?.trim() ?? "",
          nodeTooltip: nodeLabel?.getAttribute("title") ?? "",
        };
      });

      expect(topbarStyles.avatarWidth).toBe(26);
      expect(topbarStyles.avatarHeight).toBe(26);
      expect(topbarStyles.refreshOpacity).toBe(0);
      expect(topbarStyles.outlineBg).toBe("rgba(0, 0, 0, 0)");
      expect(topbarStyles.outlineBorderColor).toBe("rgba(0, 0, 0, 0)");
      expect(topbarStyles.outlineHeight).toBe(28);
      expect(topbarStyles.outlineRadius).toBe("7px");
      expect(topbarStyles.waterBg).toBe("rgba(0, 0, 0, 0)");
      expect(topbarStyles.waterBorderColor).toBe("rgba(0, 0, 0, 0)");
      expect(topbarStyles.waterHeight).toBe(28);
      expect(topbarStyles.waterRadius).toBe("7px");
      expect(topbarStyles.hasDivider).toBe(true);
      expect(topbarStyles.nodeInlineText).toBe("Workstation-Alpha");
      expect(topbarStyles.nodeTooltip).toBe("Workstation-Alpha · Linux");

      // Open inspector and confirm .ui-btn-selected is applied cleanly
      await page.getByTestId("header-inspector-toggle-btn").click();
      await page.waitForTimeout(160);
      const toggleHasSelected = await page
        .getByTestId("header-inspector-toggle-btn")
        .evaluate((el) => el.classList.contains("ui-btn-selected"));
      expect(toggleHasSelected).toBe(true);

      await context.close();
    }
  }, 60_000);
});
