import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { BotSummary, NodeSummary, SessionBroadcastResponse } from "./lib/api.js";
import {
  BROADCAST_MAX_BOTS,
  BROADCAST_MIN_BOTS,
  canSubmitBroadcast,
  executeBroadcastSubmission,
  selectTopOnlineBotIds,
  shouldTriggerBroadcastSubmitKey,
  toggleBroadcastBotSelection,
} from "./components/MultiBotBroadcastModal.js";

const srcRoot = dirname(fileURLToPath(import.meta.url));

function makeNode(id: string, status: "online" | "offline"): NodeSummary {
  return {
    id,
    name: id,
    platform: "linux",
    arch: "x64",
    status,
    lastHeartbeat: Date.now(),
    capabilities: {
      acpProviders: ["claude-code-acp", "codex-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
  };
}

function makeBot(id: string, name: string, nodeId: string): BotSummary {
  return {
    id,
    name,
    defaultNodeId: nodeId,
    defaultProvider: "claude-code-acp",
    defaultModel: "claude-sonnet-4-6",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/tmp/bot",
  };
}

describe("@nous/web Multi-Bot Broadcast & Split-View Compare", () => {
  it("enforces 2..6 Bot selection bounds, quick top-2 online preset, and prompt non-empty validation", () => {
    expect(BROADCAST_MIN_BOTS).toBe(2);
    expect(BROADCAST_MAX_BOTS).toBe(6);

    const nodes = new Map<string, NodeSummary>([
      ["n-off", makeNode("n-off", "offline")],
      ["n-on", makeNode("n-on", "online")],
    ]);
    const bots = [
      makeBot("b1", "Offline Bot", "n-off"),
      makeBot("b2", "Online A", "n-on"),
      makeBot("b3", "Online B", "n-on"),
      makeBot("b4", "Online C", "n-on"),
      makeBot("b5", "Online D", "n-on"),
      makeBot("b6", "Online E", "n-on"),
      makeBot("b7", "Online F", "n-on"),
    ];

    // Quick preset picks the first 2 ONLINE bots, skipping offline bots
    expect(selectTopOnlineBotIds(bots, nodes, 2)).toEqual(["b2", "b3"]);

    // < 2 bots disabled
    expect(canSubmitBroadcast({ selectedBotIds: [], prompt: "Compare" })).toBe(false);
    expect(canSubmitBroadcast({ selectedBotIds: ["b2"], prompt: "Compare" })).toBe(false);
    // 2..6 bots enabled when prompt is non-empty
    expect(canSubmitBroadcast({ selectedBotIds: ["b2", "b3"], prompt: "Compare" })).toBe(true);
    expect(
      canSubmitBroadcast({
        selectedBotIds: ["b1", "b2", "b3", "b4", "b5", "b6"],
        prompt: "Compare",
      }),
    ).toBe(true);
    // Empty/whitespace prompt disabled
    expect(canSubmitBroadcast({ selectedBotIds: ["b2", "b3"], prompt: "   " })).toBe(false);
    // > 6 bots disabled & toggle refuses adding a 7th bot
    expect(
      canSubmitBroadcast({
        selectedBotIds: ["b1", "b2", "b3", "b4", "b5", "b6", "b7"],
        prompt: "Compare",
      }),
    ).toBe(false);
    expect(
      toggleBroadcastBotSelection(["b1", "b2", "b3", "b4", "b5", "b6"], "b7"),
    ).toEqual(["b1", "b2", "b3", "b4", "b5", "b6"]);
    // Toggling an already selected bot removes it
    expect(toggleBroadcastBotSelection(["b2", "b3"], "b2")).toEqual(["b3"]);
  });

  it("blocks CJK IME composing Enter and post-compositionend ghost Enter while allowing Mod+Enter", () => {
    // Active composition
    expect(
      shouldTriggerBroadcastSubmitKey({ key: "Enter", metaKey: true, isComposing: true }),
    ).toBe(false);
    // Legacy keyCode 229
    expect(
      shouldTriggerBroadcastSubmitKey({ key: "Enter", ctrlKey: true, keyCode: 229 }),
    ).toBe(false);
    // Safari / WKWebView ghost Enter 20ms after compositionend
    expect(
      shouldTriggerBroadcastSubmitKey(
        { key: "Enter", metaKey: true, isComposing: false },
        { composing: false, lastCompositionEndAt: 1000, now: 1020 },
      ),
    ).toBe(false);
    // Deliberate Mod+Enter outside IME guard triggers submit
    expect(
      shouldTriggerBroadcastSubmitKey(
        { key: "Enter", metaKey: true, isComposing: false },
        { composing: false, lastCompositionEndAt: 1000, now: 1250 },
      ),
    ).toBe(true);
    expect(
      shouldTriggerBroadcastSubmitKey({ key: "Enter", ctrlKey: true, isComposing: false }),
    ).toBe(true);
    // Plain Enter in multiline textarea inserts newline, does not submit
    expect(
      shouldTriggerBroadcastSubmitKey({ key: "Enter", isComposing: false }),
    ).toBe(false);
  });

  it("submits broadcast API, activates 1st session, opens 2nd session in Split View, and surfaces 3rd+ sessions in toast", async () => {
    const mockResp: SessionBroadcastResponse = {
      broadcastId: "bcast_test123",
      created: [
        {
          botId: "b2",
          botName: "Architect",
          sessionId: "sess_1",
          runId: "run_1",
          jobId: "job_1",
          status: "running",
        },
        {
          botId: "b3",
          botName: "Reviewer",
          sessionId: "sess_2",
          runId: "run_2",
          jobId: "job_2",
          status: "running",
        },
        {
          botId: "b4",
          botName: "Security",
          sessionId: "sess_3",
          runId: "run_3",
          jobId: "job_3",
          status: "running",
        },
      ],
      errors: [],
    };

    const broadcastFn = vi.fn(async () => mockResp);
    const refreshSessions = vi.fn(async () => undefined);
    const refreshWorkstreams = vi.fn(async () => undefined);
    const navigateToSession = vi.fn(async () => true);
    const openSplitSession = vi.fn();
    const notifySuccess = vi.fn();
    const notifyWarning = vi.fn();

    const result = await executeBroadcastSubmission({
      hubUrl: "http://127.0.0.1:8787",
      payload: {
        botIds: ["b2", "b3", "b4"],
        prompt: "Compare caching layers.",
        workstreamId: "ws_1",
      },
      autoSplit: true,
      idempotencyKey: "web_bcast_idem_1",
      broadcastFn,
      refreshSessions,
      refreshWorkstreams,
      navigateToSession,
      openSplitSession,
      notifySuccess,
      notifyWarning,
    });

    expect(result.broadcastId).toBe("bcast_test123");
    expect(broadcastFn).toHaveBeenCalledWith(
      "http://127.0.0.1:8787",
      { botIds: ["b2", "b3", "b4"], prompt: "Compare caching layers.", workstreamId: "ws_1" },
      { idempotencyKey: "web_bcast_idem_1" },
    );
    expect(refreshSessions).toHaveBeenCalledTimes(1);
    expect(refreshWorkstreams).toHaveBeenCalledTimes(1);
    expect(navigateToSession).toHaveBeenCalledWith("sess_1");
    expect(openSplitSession).toHaveBeenCalledWith("sess_2");
    expect(notifySuccess).toHaveBeenCalledTimes(1);
    expect(notifySuccess.mock.calls[0]?.[1]?.description).toContain("Security");
    expect(notifyWarning).not.toHaveBeenCalled();

    // Clicking the toast action opens the 3rd session in Split View
    notifySuccess.mock.calls[0]?.[1]?.action?.onClick();
    expect(openSplitSession).toHaveBeenCalledWith("sess_3");

    // When autoSplit is false, split view is NOT opened
    const openSplitDisabled = vi.fn();
    await executeBroadcastSubmission({
      hubUrl: "http://127.0.0.1:8787",
      payload: { botIds: ["b2", "b3"], prompt: "No split" },
      autoSplit: false,
      broadcastFn: async () => ({
        broadcastId: "bcast_nosplit",
        created: mockResp.created.slice(0, 2),
        errors: [{ botId: "b9", botName: "Offline", error: "Node offline" }],
      }),
      refreshSessions,
      navigateToSession,
      openSplitSession: openSplitDisabled,
      notifySuccess: vi.fn(),
      notifyWarning,
    });
    expect(openSplitDisabled).not.toHaveBeenCalled();
    expect(notifyWarning).toHaveBeenCalledTimes(1);
  });

  it("wires MultiBotBroadcastModal into CockpitSidebar, CommandPalette, and CockpitModals while preserving Wave 1C slim-shell bounds", () => {
    const sidebarSrc = readFileSync(join(srcRoot, "components", "layout", "CockpitSidebar.tsx"), "utf8");
    const cmdkSrc = readFileSync(join(srcRoot, "components", "CommandPalette.tsx"), "utf8");
    const modalsSrc = readFileSync(join(srcRoot, "components", "layout", "CockpitModals.tsx"), "utf8");
    const modalSrc = readFileSync(join(srcRoot, "components", "MultiBotBroadcastModal.tsx"), "utf8");

    expect(sidebarSrc).toContain('data-testid="open-broadcast-modal-btn"');
    expect(sidebarSrc).toContain("dispatchOpenBroadcastModal");
    expect(cmdkSrc).toContain("多 Bot 并发派发 / A-B 对比");
    expect(cmdkSrc).toContain("dispatchOpenBroadcastModal");
    expect(modalsSrc).toContain("MultiBotBroadcastModal");
    expect(modalsSrc).toContain("OPEN_BROADCAST_MODAL_EVENT");
    expect(modalSrc).toContain('data-testid="multi-bot-broadcast-modal"');
    expect(modalSrc).toContain("useImeCompositionGuard");

    // Wave 1C slim-shell guard
    const appLines = readFileSync(join(srcRoot, "App.tsx"), "utf8").split("\n").length;
    const stageLines = readFileSync(join(srcRoot, "components", "ConversationStage.tsx"), "utf8").split("\n").length;
    const inspectorLines = readFileSync(join(srcRoot, "components", "RightInspector.tsx"), "utf8").split("\n").length;
    expect(appLines).toBeLessThan(700);
    expect(stageLines).toBeLessThan(500);
    expect(inspectorLines).toBeLessThan(500);
  });
});
