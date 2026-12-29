import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BotSummary,
  InboxPayload,
  NodeSummary,
  PendingApprovalRecord,
} from "./lib/api.js";
import { hashToRoute, routeToHash } from "./lib/app-routing.js";
import {
  focusDesktopMainWithRoute,
  getDesktopGlobalShortcut,
  hideDesktopSpotlightHud,
  sendNativeNotification,
  setDesktopGlobalShortcut,
  toggleDesktopSpotlightHud,
} from "./lib/tauri-bridge.js";
import { dispatchPrimaryNativeNotification } from "./hooks/useHubWebSocket.js";
import {
  buildSpotlightNeedsYouItems,
  dispatchSpotlightPrompt,
  isHardL2Approval,
  parseSpotlightInput,
  resolveDefaultSpotlightBot,
  resolveSpotlightApprovalAction,
  SpotlightHudView,
  triggerSpotlightEscape,
} from "./views/SpotlightHudView.js";
import {
  formatGlobalShortcutLabel,
  formatKeyboardEventToShortcutSpec,
} from "./views/SettingsView.js";

const BOTS: BotSummary[] = [
  {
    id: "bot_offline",
    name: "OfflineBot",
    slug: "offline",
    defaultNodeId: "node_off",
    defaultProvider: "mock-acp",
    defaultModel: "mock-m1",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/tmp/offline",
    enabledSkills: [],
  },
  {
    id: "bot_coder",
    name: "CoderBot",
    slug: "coder",
    defaultNodeId: "node_on",
    defaultProvider: "mock-acp",
    defaultModel: "mock-m1",
    defaultEffort: "medium",
    permissionPolicy: "L2",
    homeDir: "/tmp/coder",
    enabledSkills: [],
  },
];

const NODES: NodeSummary[] = [
  {
    id: "node_off",
    name: "Offline Node",
    status: "offline",
    platform: "linux",
    arch: "x64",
    lastHeartbeat: 1_766_900_000_000,
    capabilities: {
      acpProviders: ["mock-acp"],
      herdrCore: true,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
  },
  {
    id: "node_on",
    name: "Online Node",
    status: "online",
    platform: "darwin",
    arch: "arm64",
    lastHeartbeat: 1_766_900_050_000,
    capabilities: {
      acpProviders: ["mock-acp"],
      herdrCore: true,
      agentBrowser: true,
      osSandbox: "seatbelt",
      cow: "apfs",
    },
  },
];

const SOFT_APPROVAL: PendingApprovalRecord = {
  approvalId: "appr_soft_1",
  sessionId: "sess_soft_1",
  botId: "bot_coder",
  nodeId: "node_on",
  sessionTitle: "Fix unit test",
  toolName: "shell_exec",
  summary: "Run targeted vitest suite",
  riskTier: "soft_l2",
  denyAllowSession: false,
  level: "L2",
  createdAt: 1_766_900_050_000,
};

const HARD_APPROVAL: PendingApprovalRecord = {
  approvalId: "appr_hard_1",
  sessionId: "sess_hard_1",
  botId: "bot_coder",
  nodeId: "node_on",
  sessionTitle: "Production deploy",
  toolName: "shell_exec",
  summary: "rm -rf /var/data && git push --force",
  matchedRule: "destructive_shell",
  riskTier: "hard_l2",
  denyAllowSession: true,
  level: "L2",
  createdAt: 1_766_900_060_000,
};

const SAMPLE_INBOX: InboxPayload = {
  generatedAt: 1_766_900_070_000,
  pendingApprovals: [SOFT_APPROVAL, HARD_APPROVAL],
  pendingDecisions: [
    {
      id: "dec_1",
      sessionId: "sess_dec_1",
      botId: "bot_coder",
      title: "Choose rollout strategy",
      question: "Canary 10% or full deploy?",
      options: [],
      multiSelect: false,
      allowCustomText: true,
      status: "pending",
      requestedGeneration: 1,
      createdAt: 1_766_900_065_000,
    },
  ],
  pendingTakeovers: [],
  pendingDrafts: [],
  offlineNodes: [],
  failedJobs: [],
  totalCount: 3,
};

function mockWindowAndFetch(opts?: {
  invoke?: ReturnType<typeof vi.fn>;
  fetchImpl?: ReturnType<typeof vi.fn>;
  notificationCtor?: unknown;
}) {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevFetch = globalThis.fetch;
  const prevNotification = (globalThis as Record<string, unknown>).Notification;
  const storage = new Map<string, string>();
  const mockWin = {
    location: { hash: "#/spotlight", origin: "http://127.0.0.1:4173", pathname: "/" },
    focus: vi.fn(),
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    ...(opts?.invoke ? { __TAURI_INTERNALS__: { invoke: opts.invoke } } : {}),
  };
  (globalThis as Record<string, unknown>).window = mockWin;
  if (opts?.fetchImpl) {
    globalThis.fetch = opts.fetchImpl as unknown as typeof fetch;
  }
  if (opts && "notificationCtor" in opts) {
    (globalThis as Record<string, unknown>).Notification = opts.notificationCtor;
  }

  return {
    mockWin,
    restore: () => {
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
      globalThis.fetch = prevFetch;
      if (prevNotification === undefined) {
        delete (globalThis as Record<string, unknown>).Notification;
      } else {
        (globalThis as Record<string, unknown>).Notification = prevNotification;
      }
    },
  };
}

describe("Spotlight Quick-Dispatch HUD & Click-to-Jump OS Notifications", () => {
  let restoreEnv: (() => void) | null = null;

  afterEach(() => {
    restoreEnv?.();
    restoreEnv = null;
    vi.restoreAllMocks();
  });

  it("maps #/spotlight cleanly in app-routing hash parser and serializer", () => {
    expect(hashToRoute("#/spotlight")).toEqual({ kind: "spotlight" });
    expect(routeToHash({ kind: "spotlight" })).toBe("#/spotlight");
  });

  it("parses @bot mentions, /template queries, and selects online default bot", () => {
    expect(resolveDefaultSpotlightBot(BOTS, NODES, null)?.id).toBe("bot_coder");
    expect(resolveDefaultSpotlightBot(BOTS, NODES, "bot_offline")?.id).toBe("bot_offline");

    const mentionTyping = parseSpotlightInput("@cod", BOTS);
    expect(mentionTyping.activeBotQuery).toBe("cod");
    expect(mentionTyping.cleanPrompt).toBe("");

    const mentionCompleted = parseSpotlightInput("@coder Fix flaky tests in auth", BOTS);
    expect(mentionCompleted.matchedBot?.id).toBe("bot_coder");
    expect(mentionCompleted.cleanPrompt).toBe("Fix flaky tests in auth");
    expect(mentionCompleted.activeBotQuery).toBeNull();

    const slashAfterMention = parseSpotlightInput("@coder /review", BOTS);
    expect(slashAfterMention.matchedBot?.id).toBe("bot_coder");
    expect(slashAfterMention.activeTemplateQuery).toBe("review");

    const plainSlash = parseSpotlightInput("/debug", BOTS);
    expect(plainSlash.matchedBot).toBeNull();
    expect(plainSlash.activeTemplateQuery).toBe("debug");
  });

  it("dispatches new session + turn and hides on Enter or jumps to main on Cmd/Ctrl+Enter", async () => {
    const invoke = vi.fn(async () => true);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/api/v1/sessions") && init?.method === "POST") {
        return new Response(JSON.stringify({ session: { id: "sess_new_42" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (String(url).endsWith("/api/v1/sessions/sess_new_42/turns") && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, sessionId: "sess_new_42" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });

    const env = mockWindowAndFetch({ invoke, fetchImpl: fetchMock });
    restoreEnv = env.restore;

    // Enter: dispatch + hide Spotlight HUD
    const resHide = await dispatchSpotlightPrompt({
      hubUrl: "http://127.0.0.1:4173",
      bot: BOTS[1]!,
      prompt: "Summarize latest CI run",
      openInMain: false,
    });
    expect(resHide.sessionId).toBe("sess_new_42");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledWith("hide_spotlight_hud");

    // Cmd/Ctrl+Enter: dispatch + jump main window directly to #/session/sess_new_42
    invoke.mockClear();
    await dispatchSpotlightPrompt({
      hubUrl: "http://127.0.0.1:4173",
      bot: BOTS[1]!,
      prompt: "Open session in main",
      openInMain: true,
    });
    expect(invoke).toHaveBeenCalledWith("focus_main_with_route", {
      hashRoute: "#/session/sess_new_42",
    });
  });

  it("enforces Hard L2 safety: never exposes 1-click approve for Hard L2, allows Soft L2 Allow/Deny via /api/v1/approvals/:id/resolve", async () => {
    expect(isHardL2Approval(SOFT_APPROVAL)).toBe(false);
    expect(isHardL2Approval(HARD_APPROVAL)).toBe(true);

    const items = buildSpotlightNeedsYouItems(SAMPLE_INBOX, BOTS, 3);
    expect(items).toHaveLength(3);
    expect(items[0]?.kind === "approval" && items[0].isHardL2).toBe(false);
    expect(items[1]?.kind === "approval" && items[1].isHardL2).toBe(true);
    expect(items[2]?.kind).toBe("decision");

    const html = renderToStaticMarkup(
      <SpotlightHudView
        hubUrl="http://127.0.0.1:4173"
        theme="dark"
        bots={BOTS}
        nodes={NODES}
        inbox={SAMPLE_INBOX}
        initialTemplates={[]}
      />,
    );

    // Soft L2 has 1-click Allow, Deny, and Open in Main
    expect(html).toContain('data-testid="spotlight-approve-appr_soft_1"');
    expect(html).toContain('data-testid="spotlight-deny-appr_soft_1"');
    expect(html).toContain('data-testid="spotlight-open-main-appr_soft_1"');

    // Hard L2 MUST NEVER expose 1-click approve/deny — ONLY "打开主窗口审查"
    expect(html).not.toContain('data-testid="spotlight-approve-appr_hard_1"');
    expect(html).not.toContain('data-testid="spotlight-deny-appr_hard_1"');
    expect(html).toContain('data-testid="spotlight-open-main-appr_hard_1"');
    expect(html).toContain("打开主窗口审查");

    // Verify Soft L2 Allow & Deny hit /api/v1/approvals/:id/resolve, while Hard L2 redirects to main
    const invoke = vi.fn(async () => true);
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const env = mockWindowAndFetch({ invoke, fetchImpl: fetchMock });
    restoreEnv = env.restore;

    const softAllow = await resolveSpotlightApprovalAction({
      hubUrl: "http://127.0.0.1:4173",
      approval: SOFT_APPROVAL,
      decision: "allow_once",
    });
    expect(softAllow).toBe("resolved");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:4173/api/v1/approvals/appr_soft_1/resolve",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          sessionId: "sess_soft_1",
          decision: "allow_once",
          resolvedBy: "owner-cockpit",
        }),
      }),
    );

    const softDeny = await resolveSpotlightApprovalAction({
      hubUrl: "http://127.0.0.1:4173",
      approval: SOFT_APPROVAL,
      decision: "reject",
    });
    expect(softDeny).toBe("resolved");
    expect(fetchMock).toHaveBeenLastCalledWith(
      "http://127.0.0.1:4173/api/v1/approvals/appr_soft_1/resolve",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          sessionId: "sess_soft_1",
          decision: "reject",
          resolvedBy: "owner-cockpit",
        }),
      }),
    );

    // Defense-in-depth: Hard L2 inline allow_once refuses to hit /resolve and redirects to main
    fetchMock.mockClear();
    const hardAttempt = await resolveSpotlightApprovalAction({
      hubUrl: "http://127.0.0.1:4173",
      approval: HARD_APPROVAL,
      decision: "allow_once",
    });
    expect(hardAttempt).toBe("redirected_hard_l2");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("focus_main_with_route", {
      hashRoute: "#/session/sess_hard_1",
    });
  });

  it("hides Spotlight HUD on Escape when no menu is open", async () => {
    const invoke = vi.fn(async () => false);
    const env = mockWindowAndFetch({ invoke });
    restoreEnv = env.restore;

    const onCloseMenu = vi.fn();
    const menuRes = await triggerSpotlightEscape({ menuOpen: true, onCloseMenu });
    expect(menuRes).toBe("closed_menu");
    expect(onCloseMenu).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();

    const onDismiss = vi.fn();
    const hideRes = await triggerSpotlightEscape({ menuOpen: false, onDismiss });
    expect(hideRes).toBe("hidden");
    expect(invoke).toHaveBeenCalledWith("hide_spotlight_hud");
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("wires hashRoute through dispatchPrimaryNativeNotification on Tauri and Browser Notification.onclick", async () => {
    // 1. Tauri Desktop mode forwards validated hashRoute and strips unsafe XSS routes
    const invoke = vi.fn(async () => true);
    let env = mockWindowAndFetch({ invoke });
    restoreEnv = env.restore;

    expect(
      dispatchPrimaryNativeNotification(false, "Nous · 待你审批 (L2)", "Run deploy", "#/session/sess_99"),
    ).toBe(true);
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledWith("send_native_notification", {
      title: "Nous · 待你审批 (L2)",
      body: "Run deploy",
      hashRoute: "#/session/sess_99",
    });

    invoke.mockClear();
    await sendNativeNotification("Unsafe route test", "Body", "javascript:alert(1)");
    expect(invoke).toHaveBeenCalledWith("send_native_notification", {
      title: "Unsafe route test",
      body: "Body",
    });

    // Global shortcut & Spotlight bridge wrappers
    await getDesktopGlobalShortcut();
    expect(invoke).toHaveBeenCalledWith("get_global_shortcut");
    await setDesktopGlobalShortcut("CmdOrCtrl+Shift+Space");
    expect(invoke).toHaveBeenCalledWith("set_global_shortcut", {
      shortcut: "CmdOrCtrl+Shift+Space",
    });
    await toggleDesktopSpotlightHud();
    expect(invoke).toHaveBeenCalledWith("toggle_spotlight_hud");
    await hideDesktopSpotlightHud();
    expect(invoke).toHaveBeenCalledWith("hide_spotlight_hud");
    expect(await focusDesktopMainWithRoute("javascript:alert(1)")).toBe(false);

    env.restore();
    restoreEnv = null;

    // 2. Standard Web Browser mode wires Notification.onclick -> window.focus() + location.hash
    const createdNotifications: Array<{
      title: string;
      options?: NotificationOptions;
      onclick?: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    class FakeNotification {
      static permission = "granted";
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(public title: string, public options?: NotificationOptions) {
        createdNotifications.push(this);
      }
    }

    env = mockWindowAndFetch({ notificationCtor: FakeNotification });
    restoreEnv = env.restore;

    expect(
      dispatchPrimaryNativeNotification(false, "Nous · 任务完成", "CI Green", "#/session/sess_web_7"),
    ).toBe(true);
    expect(createdNotifications).toHaveLength(1);
    expect(typeof createdNotifications[0]!.onclick).toBe("function");

    createdNotifications[0]!.onclick!();
    expect(env.mockWin.focus).toHaveBeenCalledOnce();
    expect(env.mockWin.location.hash).toBe("#/session/sess_web_7");
    expect(createdNotifications[0]!.close).toHaveBeenCalledOnce();

    // Secondary window still suppresses notifications completely
    expect(
      dispatchPrimaryNativeNotification(true, "Suppressed", "Body", "#/inbox"),
    ).toBe(false);
    expect(createdNotifications).toHaveLength(1);
  });

  it("formats recorded keyboard shortcuts cleanly for Settings UI", () => {
    expect(
      formatKeyboardEventToShortcutSpec({
        key: " ",
        code: "Space",
        metaKey: true,
        shiftKey: true,
      }),
    ).toBe("CmdOrCtrl+Shift+Space");
    expect(
      formatKeyboardEventToShortcutSpec({
        key: "k",
        code: "KeyK",
        altKey: true,
      }),
    ).toBe("Alt+K");
    // Bare keys without modifiers are rejected
    expect(formatKeyboardEventToShortcutSpec({ key: " ", code: "Space" })).toBeNull();
    expect(formatKeyboardEventToShortcutSpec({ key: "Shift", shiftKey: true })).toBeNull();

    expect(formatGlobalShortcutLabel("CmdOrCtrl+Shift+Space", true)).toBe("⌘⇧Space");
    expect(formatGlobalShortcutLabel("CmdOrCtrl+Shift+Space", false)).toBe("Ctrl+Shift+Space");
    expect(formatGlobalShortcutLabel(null, true)).toBe("已禁用");
  });
});
