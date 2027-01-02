// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationHeader } from "./components/conversation/ConversationHeader.js";
import { classifyDurableWsEvent } from "./lib/app-routing.js";
import type { BotSummary, NodeSummary, SessionSummary } from "./lib/api.js";

const mockBot: BotSummary = {
  id: "bot_worker",
  name: "Worker Bot",
  slug: "worker-bot",
  defaultNodeId: "node-1",
  defaultProvider: "codex-acp",
  defaultModel: "gpt-5-codex",
  defaultEffort: "medium",
  permissionPolicy: "L1",
  maxDelegationDepth: 3,
  tokenBudgetPerRoot: 10_000_000,
  homeDir: "/tmp",
  enabledSkills: [],
  skillPacks: [],
  mcpServers: [],
  updatedAt: 1000,
};

const mockNode: NodeSummary = {
  id: "node-1",
  name: "Local Node",
  platform: "linux",
  arch: "x64",
  status: "online",
  lastHeartbeat: 1000,
  capabilities: {
    acpProviders: ["codex-acp"],
    herdrCore: false,
    agentBrowser: false,
    osSandbox: "none",
    cow: "none",
  },
  allowedRoots: [],
};

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_child_1",
    botId: mockBot.id,
    nodeId: mockNode.id,
    parentSessionId: "sess_parent_1",
    rootSessionId: "sess_parent_1",
    edgeKind: "delegation",
    delegationDepth: 1,
    title: "Delegated Task",
    provider: "codex-acp",
    model: "gpt-5-codex",
    effort: "medium",
    generation: 1,
    status: "idle",
    turnCount: 1,
    totalInputTokens: 100,
    totalCachedTokens: 0,
    totalOutputTokens: 50,
    createdAt: 1000,
    updatedAt: 2000,
    parentWakeupMode: "delegated_only",
    ...overrides,
  };
}

function renderHeader(session: SessionSummary, onUpdateParentWakeupMode = vi.fn()) {
  return render(
    <ConversationHeader
      hubUrl="http://127.0.0.1:8787"
      session={session}
      bot={mockBot}
      node={mockNode}
      project={null}
      activeStreamSessionId={session.id}
      topBarLeftInset={0}
      isMacOverlay={false}
      inspectorOpen={false}
      editingTitle={false}
      setEditingTitle={vi.fn()}
      titleDraft=""
      setTitleDraft={vi.fn()}
      onSaveTitle={vi.fn(async () => {})}
      linkedWorkstream={null}
      selectableWorkstreams={[]}
      delegationChildCount={0}
      workstreamModalOpen={false}
      setWorkstreamModalOpen={vi.fn()}
      wsDraftId=""
      setWsDraftId={vi.fn()}
      wsDraftStageTag=""
      setWsDraftStageTag={vi.fn()}
      wsDraftContextMode="standard"
      setWsDraftContextMode={vi.fn()}
      wsIncludeSubtree={false}
      setWsIncludeSubtree={vi.fn()}
      savingWsLink={false}
      onOpenWorkstreamModal={vi.fn()}
      onSaveWorkstreamLink={vi.fn(async () => {})}
      onDetachWorkstream={vi.fn(async () => {})}
      contextWaterLevel={{ pct: 10, level: "normal", peak: 1000, window: 200_000, unknown: false }}
      rolloverChainInfo={{
        segments: [session],
        currentIdx: 0,
        latestSegment: session,
        isViewingOlderSegment: false,
        targetLatestSessionId: null,
      }}
      effectiveRolloverCount={0}
      rolloverBadgeLabel={null}
      onOpenInspector={vi.fn()}
      onUpdateParentWakeupMode={onUpdateParentWakeupMode}
    />,
  );
}

describe("Delegated child parentWakeupMode Web UI pill & WS routing", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders subtle parent-wakeup-mode-pill on delegated child sessions with accurate mode labels", () => {
    const { rerender } = renderHeader(makeSession({ parentWakeupMode: "delegated_only" }));
    const pill = screen.getByTestId("parent-wakeup-mode-pill");
    expect(pill.getAttribute("data-parent-wakeup-mode")).toBe("delegated_only");
    expect(pill.textContent).toContain("仅委托轮次同步父会话");

    rerender(
      <ConversationHeader
        hubUrl="http://127.0.0.1:8787"
        session={makeSession({ parentWakeupMode: "muted" })}
        bot={mockBot}
        node={mockNode}
        project={null}
        activeStreamSessionId="sess_child_1"
        topBarLeftInset={0}
        isMacOverlay={false}
        inspectorOpen={false}
        editingTitle={false}
        setEditingTitle={vi.fn()}
        titleDraft=""
        setTitleDraft={vi.fn()}
        onSaveTitle={vi.fn(async () => {})}
        linkedWorkstream={null}
        selectableWorkstreams={[]}
        delegationChildCount={0}
        workstreamModalOpen={false}
        setWorkstreamModalOpen={vi.fn()}
        wsDraftId=""
        setWsDraftId={vi.fn()}
        wsDraftStageTag=""
        setWsDraftStageTag={vi.fn()}
        wsDraftContextMode="standard"
        setWsDraftContextMode={vi.fn()}
        wsIncludeSubtree={false}
        setWsIncludeSubtree={vi.fn()}
        savingWsLink={false}
        onOpenWorkstreamModal={vi.fn()}
        onSaveWorkstreamLink={vi.fn(async () => {})}
        onDetachWorkstream={vi.fn(async () => {})}
        contextWaterLevel={{ pct: 10, level: "normal", peak: 1000, window: 200_000, unknown: false }}
        rolloverChainInfo={{
          segments: [makeSession({ parentWakeupMode: "muted" })],
          currentIdx: 0,
          latestSegment: makeSession({ parentWakeupMode: "muted" }),
          isViewingOlderSegment: false,
          targetLatestSessionId: null,
        }}
        effectiveRolloverCount={0}
        rolloverBadgeLabel={null}
        onOpenInspector={vi.fn()}
      />,
    );
    expect(screen.getByTestId("parent-wakeup-mode-pill").getAttribute("data-parent-wakeup-mode")).toBe("muted");
    expect(screen.getByTestId("parent-wakeup-mode-pill").textContent).toContain("已断开父会话回传");
  });

  it("does NOT render parent-wakeup-mode-pill on root or fork sessions", () => {
    renderHeader(makeSession({ parentSessionId: null, edgeKind: "root", delegationDepth: 0 }));
    expect(screen.queryByTestId("parent-wakeup-mode-pill")).toBeNull();
  });

  it("routes session_updated durable WS events to sessions scope without reloading events", () => {
    expect(classifyDurableWsEvent({ kind: "session_updated", sessionId: "sess_child_1" })).toEqual({
      scopes: ["sessions"],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });
  });
});
