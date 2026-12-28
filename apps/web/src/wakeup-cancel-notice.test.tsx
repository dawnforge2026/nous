import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { BotSummary, DurableEventRecord, SessionSummary } from "./lib/api.js";
import { classifyDurableWsEvent } from "./lib/app-routing.js";
import { buildConversationTimeline, isNoticeOnlyTurn } from "./lib/chat-stream.js";
import { buildOutlineTurnEntries } from "./components/conversation/ConversationOutlinePopover.js";
import { extractTurnSearchableText } from "./components/conversation/ConversationStreamList.js";
import { ConversationTurnBlock } from "./components/conversation/TurnBlock.js";

const BASE_SESSION: SessionSummary = {
  id: "sess_target_1",
  botId: "bot_1",
  nodeId: "node_1",
  title: "CI Monitor A",
  provider: "mock-acp",
  model: "mock-m1",
  effort: "medium",
  generation: 1,
  status: "idle",
  derivedState: "idle",
  turnCount: 1,
  totalInputTokens: 100,
  totalCachedTokens: 0,
  totalOutputTokens: 50,
  createdAt: 1_766_900_000_000,
  updatedAt: 1_766_900_060_000,
};

const BASE_BOT: BotSummary = {
  id: "bot_1",
  name: "ReleaseBot",
  defaultNodeId: "node_1",
  defaultProvider: "mock-acp",
  defaultModel: "mock-m1",
  defaultEffort: "medium",
  permissionPolicy: "L1",
  homeDir: "/tmp/bot",
  enabledSkills: [],
};

function renderTurn(turn: ReturnType<typeof buildConversationTimeline>[number], events: DurableEventRecord[]) {
  return renderToStaticMarkup(
    <ConversationTurnBlock
      turn={turn}
      turnEvents={events}
      segmentSessionId={BASE_SESSION.id}
      readOnly={false}
      isCurrentSegment={true}
      hubUrl="http://127.0.0.1:4100"
      theme="light"
      session={BASE_SESSION}
      bot={BASE_BOT}
      bots={[BASE_BOT]}
      botById={new Map([[BASE_BOT.id, BASE_BOT]])}
      nodeById={new Map()}
      childSessionById={new Map()}
      activeStreamSessionId={BASE_SESSION.id}
      flashedTurn={null}
      liveAttachesToLastTurn={false}
      lastTurnIndex={turn.turnIndex}
      latestFinalTurnIndex={1}
      isRunning={false}
      sending={false}
      rollingBackTurn={null}
      runningElapsedMs={0}
      liveText=""
      liveThinking=""
      copiedKey={null}
      cancellingTakeoverId={null}
      busyDecisionId={null}
      liveTakeoverStatusById={new Map()}
      liveDecisionById={new Map()}
      resolveBotIdForChildReport={() => undefined}
      onOpenInspector={vi.fn()}
      onOpenSession={vi.fn()}
      onOpenFile={vi.fn()}
      onCopyText={vi.fn(async () => {})}
      onQuickReply={vi.fn(async () => {})}
      onResolveApproval={vi.fn(async () => {})}
      onCancelTakeover={vi.fn(async () => {})}
      onAnswerDecision={vi.fn(async () => {})}
      onDismissDecision={vi.fn(async () => {})}
      onInlineRollback={vi.fn(async () => {})}
      onRollbackAndResend={vi.fn(async () => {})}
    />,
  );
}

describe("Web timeline cross-session wakeup_cancelled notice rendering", () => {
  it("classifies wakeup_cancelled durable WS frames to refresh sessions and increment eventTick", () => {
    const res = classifyDurableWsEvent({ kind: "wakeup_cancelled", sessionId: "sess_target_1" });
    expect(res.scopes).toContain("sessions");
    expect(res.incrementEventTick).toBe(true);
  });

  it("renders cross-session wakeup_cancelled notice alongside an existing turn without empty-turn diagnostics or broken controls", () => {
    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "evt_u1",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Schedule CI check in 5 minutes", permissionLevel: "L1" },
        createdAt: 1_766_900_010_000,
      },
      {
        seq: 2,
        eventId: "evt_a1",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "Scheduled one-shot wakeup for CI check." },
        createdAt: 1_766_900_020_000,
      },
      {
        seq: 3,
        eventId: "evt_wkp_cancel_1",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "wakeup_cancelled",
        payload: {
          wakeupId: "wkp_ci_check01",
          wakeupName: "Check CI pipeline",
          cancelledAt: 1_766_900_050_000,
          cancelledBySessionId: "sess_sibling_2",
          cancelledBySessionTitle: "Release Coordinator B",
          reason: "Merged duplicate CI check into sibling session",
        },
        createdAt: 1_766_900_050_000,
      },
    ];

    const turns = buildConversationTimeline(events, []);
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(isNoticeOnlyTurn(turn)).toBe(false);
    expect(turn.wakeupNotices).toHaveLength(1);
    expect(extractTurnSearchableText(turn)).toContain("Merged duplicate CI check into sibling session");

    const html = renderTurn(turn, events);
    expect(html).toContain('data-testid="wakeup-cancelled-notice"');
    expect(html).toContain('data-wakeup-id="wkp_ci_check01"');
    expect(html).toContain("定时唤醒已取消");
    expect(html).toContain("Check CI pipeline");
    expect(html).toContain("wkp_ci_check01");
    expect(html).toContain('data-testid="wakeup-cancelled-source-session"');
    expect(html).toContain("Release Coordinator B");
    expect(html).toContain('data-testid="wakeup-cancelled-reason"');
    expect(html).toContain("Merged duplicate CI check into sibling session");
    // Must not produce an empty-turn warning and must keep Turn 1's reply intact
    expect(html).not.toContain('data-testid="empty-turn-diagnostic-card"');
    expect(html).toContain("Scheduled one-shot wakeup for CI check.");
    expect(html).toContain("第 1 轮");
  });

  it("renders a standalone turnIndex=0 wakeup_cancelled notice cleanly without empty-turn warnings or polluting turn outline", () => {
    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "evt_wkp_ext_0",
        sessionId: BASE_SESSION.id,
        turnIndex: 0,
        generation: 1,
        kind: "wakeup_cancelled",
        payload: {
          wakeupId: "wkp_ext_99",
          wakeupName: "Nightly smoke check",
          cancelledAt: 1_766_900_090_000,
          cancelledBySessionId: null,
          reason: "Cancelled by operator",
        },
        createdAt: 1_766_900_090_000,
      },
    ];

    const turns = buildConversationTimeline(events, []);
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(isNoticeOnlyTurn(turn)).toBe(true);
    // Outline must ignore notice-only entries so turn numbering stays intact
    expect(buildOutlineTurnEntries(turns, new Set())).toEqual([]);

    const html = renderTurn(turn, events);
    expect(html).toContain('data-testid="wakeup-cancelled-notice"');
    expect(html).toContain("Nightly smoke check");
    expect(html).toContain("由外部操作取消");
    expect(html).toContain("Cancelled by operator");
    // Zero phantom user bubble, assistant shell, or empty-turn diagnostic
    expect(html).not.toContain('data-testid="empty-turn-diagnostic-card"');
    expect(html).not.toContain('data-testid="user-message-bubble"');
    expect(html).not.toContain("第 0 轮");
  });
});
