import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { classifyDurableWsEvent } from "./lib/app-routing.js";
import type { DurableEventRecord, SessionQueueState, SessionSummary } from "./lib/api.js";
import { buildConversationTimeline } from "./lib/chat-stream.js";
import { ConversationComposer } from "./components/conversation/ConversationComposer.js";
import { QueuedTurnsTray } from "./components/conversation/QueuedTurnsTray.js";
import { ConversationTurnBlock } from "./components/conversation/TurnBlock.js";

const baseSession: SessionSummary = {
  id: "sess_q_1",
  botId: "bot_1",
  nodeId: "node_1",
  rootSessionId: "sess_q_1",
  provider: "codex-acp",
  model: "gpt-5.4",
  effort: "medium",
  generation: 1,
  status: "running",
  turnCount: 1,
  stepCount: 2,
  totalInputTokens: 100,
  totalCachedTokens: 0,
  totalOutputTokens: 50,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
};

describe("Session Follow-Up Prompt Queue Web UI", () => {
  it("routes session_queue_updated WS events without polling storms", () => {
    expect(
      classifyDurableWsEvent({
        kind: "session_queue_updated",
        sessionId: "sess_q_1",
      }),
    ).toEqual({
      scopes: [],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    });
  });

  it("renders QueuedTurnsTray items, edit/reorder/promote/delete controls, and paused resume banner", () => {
    const noop = vi.fn().mockResolvedValue(undefined);
    const queue: SessionQueueState = {
      sessionId: "sess_q_1",
      paused: true,
      pauseReason: "Compile error",
      items: [
        {
          id: "qturn_1",
          sessionId: "sess_q_1",
          position: 0,
          userPrompt: "Run lint check",
          artifacts: [],
          status: "queued",
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        },
        {
          id: "qturn_2",
          sessionId: "sess_q_1",
          position: 1,
          userPrompt: "Summarize diff",
          artifacts: [],
          status: "queued",
          createdAt: 1700000001000,
          updatedAt: 1700000001000,
        },
      ],
    };

    const html = renderToStaticMarkup(
      <QueuedTurnsTray
        queue={queue}
        isRunning={true}
        onEditItem={noop}
        onMoveItem={noop}
        onDeleteItem={noop}
        onClearQueue={noop}
        onResumeQueue={noop}
        onPromoteToSteer={noop}
      />,
    );

    expect(html).toContain('data-testid="queued-turns-tray"');
    expect(html).toContain("待发队列 · 2 条");
    expect(html).toContain("Compile error");
    expect(html).toContain('data-testid="queued-turn-resume-btn"');
    expect(html).toContain('data-testid="queued-turn-item-qturn_1"');
    expect(html).toContain('data-testid="queued-turn-item-qturn_2"');
    expect(html).toContain('data-testid="queued-turn-promote-qturn_1"');
    expect(html).toContain('data-testid="queued-turn-edit-qturn_1"');
    expect(html).toContain('data-testid="queued-turn-up-qturn_2"');
    expect(html).toContain('data-testid="queued-turn-delete-qturn_2"');

    // Empty + unpaused tray renders nothing
    const emptyHtml = renderToStaticMarkup(
      <QueuedTurnsTray
        queue={{ sessionId: "sess_q_1", paused: false, pauseReason: null, items: [] }}
        isRunning={false}
        onEditItem={noop}
        onMoveItem={noop}
        onDeleteItem={noop}
        onClearQueue={noop}
        onResumeQueue={noop}
        onPromoteToSteer={noop}
      />,
    );
    expect(emptyHtml).toBe("");
  });

  it("renders Composer compact split busy-mode action button (Queue vs Steer) without duplicate labels when isRunning", () => {
    const queueHtml = renderToStaticMarkup(
      <ConversationComposer
        session={baseSession}
        isRunning={true}
        sending={false}
        isViewingOlderSegment={false}
        prompt="Next follow-up"
        setPromptState={vi.fn()}
        setPromptProgrammatically={vi.fn()}
        syncTextareaHeight={vi.fn()}
        textareaRef={createRef<HTMLTextAreaElement>()}
        fileInputRef={createRef<HTMLInputElement>()}
        attachments={[]}
        onRemoveAttachment={vi.fn()}
        onUploadFiles={vi.fn().mockResolvedValue(undefined)}
        onPaste={vi.fn()}
        matchedSlashCommands={[]}
        showSlashHints={false}
        slashActiveIdx={0}
        setSlashActiveIdx={vi.fn()}
        executeSlashCommand={vi.fn().mockReturnValue(false)}
        modelGroups={{ primary: [], others: [] }}
        customModelInput="gpt-5.4"
        setCustomModelInput={vi.fn()}
        onSwitchModel={vi.fn().mockResolvedValue(undefined)}
        permissionLevel="L1"
        setPermissionLevel={vi.fn()}
        botPermissionCeiling={2}
        botPermissionBadgeShortLabel="L1"
        pasteShortcutLabel="Ctrl+V"
        busySendMode="queue"
        onChangeBusySendMode={vi.fn()}
        onCancel={vi.fn().mockResolvedValue(undefined)}
        onSendOrSteer={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(queueHtml).not.toContain('data-testid="composer-busy-mode-toggle"');
    expect(queueHtml).toContain('data-testid="composer-busy-send-split"');
    expect(queueHtml).toContain('data-testid="composer-busy-mode-trigger"');
    expect(queueHtml).toContain('aria-haspopup="menu"');
    expect(queueHtml).toContain('data-mode="queue"');
    expect(queueHtml).toContain('data-busy-mode="queue"');
    expect(queueHtml).toContain(">排队发送<");
    // No redundant segmented button repeating 排队发送 in the toolbar
    expect(queueHtml.match(/>排队发送</g)?.length).toBe(1);
    expect(queueHtml.match(/>插话纠偏</g)).toBeNull();
    // Voice button lives in right action group adjacent to Stop / Split Send
    expect(queueHtml.indexOf('data-testid="composer-permission-trigger"')).toBeLessThan(
      queueHtml.indexOf('data-testid="composer-voice-btn"'),
    );
    expect(queueHtml.indexOf('data-testid="composer-voice-btn"')).toBeLessThan(
      queueHtml.indexOf('data-testid="composer-stop-btn"'),
    );

    const steerHtml = renderToStaticMarkup(
      <ConversationComposer
        session={baseSession}
        isRunning={true}
        sending={false}
        isViewingOlderSegment={false}
        prompt="Steer now"
        setPromptState={vi.fn()}
        setPromptProgrammatically={vi.fn()}
        syncTextareaHeight={vi.fn()}
        textareaRef={createRef<HTMLTextAreaElement>()}
        fileInputRef={createRef<HTMLInputElement>()}
        attachments={[]}
        onRemoveAttachment={vi.fn()}
        onUploadFiles={vi.fn().mockResolvedValue(undefined)}
        onPaste={vi.fn()}
        matchedSlashCommands={[]}
        showSlashHints={false}
        slashActiveIdx={0}
        setSlashActiveIdx={vi.fn()}
        executeSlashCommand={vi.fn().mockReturnValue(false)}
        modelGroups={{ primary: [], others: [] }}
        customModelInput="gpt-5.4"
        setCustomModelInput={vi.fn()}
        onSwitchModel={vi.fn().mockResolvedValue(undefined)}
        permissionLevel="L1"
        setPermissionLevel={vi.fn()}
        botPermissionCeiling={2}
        botPermissionBadgeShortLabel="L1"
        pasteShortcutLabel="Ctrl+V"
        busySendMode="steer"
        onChangeBusySendMode={vi.fn()}
        onCancel={vi.fn().mockResolvedValue(undefined)}
        onSendOrSteer={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(steerHtml).toContain('data-testid="composer-busy-send-split"');
    expect(steerHtml).toContain('data-mode="steer"');
    expect(steerHtml).toContain('data-busy-mode="steer"');
    expect(steerHtml).toContain('data-supports-steer="false"');
    expect(steerHtml).toContain(">立即打断并纠偏<");
    expect(steerHtml.match(/>立即打断并纠偏</g)?.length).toBe(1);
    expect(steerHtml.match(/>排队发送</g)).toBeNull();

    // Native-steer provider (pi-acp / supportsSteer: true) keeps direct soft mid-turn "插话纠偏"
    const nativeSteerHtml = renderToStaticMarkup(
      <ConversationComposer
        session={{ ...baseSession, provider: "pi-acp" }}
        isRunning={true}
        sending={false}
        isViewingOlderSegment={false}
        prompt="Soft steer now"
        setPromptState={vi.fn()}
        setPromptProgrammatically={vi.fn()}
        syncTextareaHeight={vi.fn()}
        textareaRef={createRef<HTMLTextAreaElement>()}
        fileInputRef={createRef<HTMLInputElement>()}
        attachments={[]}
        onRemoveAttachment={vi.fn()}
        onUploadFiles={vi.fn().mockResolvedValue(undefined)}
        onPaste={vi.fn()}
        matchedSlashCommands={[]}
        showSlashHints={false}
        slashActiveIdx={0}
        setSlashActiveIdx={vi.fn()}
        executeSlashCommand={vi.fn().mockReturnValue(false)}
        modelGroups={{ primary: [], others: [] }}
        customModelInput="gpt-5.4"
        setCustomModelInput={vi.fn()}
        onSwitchModel={vi.fn().mockResolvedValue(undefined)}
        permissionLevel="L1"
        setPermissionLevel={vi.fn()}
        botPermissionCeiling={2}
        botPermissionBadgeShortLabel="L1"
        pasteShortcutLabel="Ctrl+V"
        nativeCapabilities={{
          provider: "pi-acp",
          availableCommands: [],
          availableModes: [],
          extraConfigOptions: [],
          supportsSteer: true,
          supportsCompact: true,
          updatedAt: 1700000000000,
        }}
        busySendMode="steer"
        onChangeBusySendMode={vi.fn()}
        onCancel={vi.fn().mockResolvedValue(undefined)}
        onSendOrSteer={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(nativeSteerHtml).toContain('data-supports-steer="true"');
    expect(nativeSteerHtml).toContain(">插话纠偏<");
    expect(nativeSteerHtml.match(/>插话纠偏</g)?.length).toBe(1);
  });

  it("renders honest TurnBlock steer badges (本轮结束后生效, one-click 立即打断执行, 已打断并送达) and propagates steer_consumed mode", () => {
    const noopAsync = vi.fn().mockResolvedValue(undefined);
    const events: DurableEventRecord[] = [
      {
        eventId: "ev_u1",
        sessionId: baseSession.id,
        seq: 1,
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Run full build" },
        createdAt: 1700000000000,
      },
      {
        eventId: "ev_s1",
        sessionId: baseSession.id,
        seq: 2,
        turnIndex: 1,
        generation: 1,
        kind: "user_steer",
        payload: {
          steerId: "str_queued_1",
          runId: "run_1",
          text: "Skip build and run unit tests",
          mode: "prompt_followup",
        },
        createdAt: 1700000001000,
      },
      {
        eventId: "ev_s2",
        sessionId: baseSession.id,
        seq: 3,
        turnIndex: 1,
        generation: 1,
        kind: "user_steer",
        payload: {
          steerId: "str_redir_1",
          runId: "run_1",
          text: "Fix lint only",
          mode: "prompt_followup",
        },
        createdAt: 1700000002000,
      },
      {
        eventId: "ev_sc2",
        sessionId: baseSession.id,
        seq: 4,
        turnIndex: 1,
        generation: 1,
        kind: "steer_consumed",
        payload: {
          steerId: "str_redir_1",
          runId: "run_1",
          mode: "cancel_redirect",
          consumedAt: 1700000003000,
        },
        createdAt: 1700000003000,
      },
    ];

    const turns = buildConversationTimeline(events);
    expect(turns).toHaveLength(1);
    const turn1 = turns[0]!;
    expect(turn1.steers[0]).toMatchObject({
      steerId: "str_queued_1",
      status: "queued",
      mode: "prompt_followup",
    });
    expect(turn1.steers[1]).toMatchObject({
      steerId: "str_redir_1",
      status: "consumed",
      mode: "cancel_redirect",
    });

    const runningHtml = renderToStaticMarkup(
      <ConversationTurnBlock
        turn={turn1}
        turnEvents={events}
        segmentSessionId={baseSession.id}
        readOnly={false}
        isCurrentSegment={true}
        hubUrl="http://127.0.0.1:8787"
        theme="light"
        session={baseSession}
        bot={null}
        bots={[]}
        botById={new Map()}
        nodeById={new Map()}
        childSessionById={new Map()}
        activeStreamSessionId={baseSession.id}
        flashedTurn={null}
        liveAttachesToLastTurn={true}
        lastTurnIndex={1}
        latestFinalTurnIndex={null}
        isRunning={true}
        sending={false}
        rollingBackTurn={null}
        runningElapsedMs={3000}
        liveText="Working..."
        liveThinking=""
        copiedKey={null}
        cancellingTakeoverId={null}
        busyDecisionId={null}
        liveTakeoverStatusById={new Map()}
        liveDecisionById={new Map()}
        resolveBotIdForChildReport={() => undefined}
        onOpenInspector={vi.fn()}
        onOpenFile={vi.fn()}
        onCopyText={noopAsync}
        onQuickReply={noopAsync}
        onResolveApproval={noopAsync}
        onCancelTakeover={noopAsync}
        onAnswerDecision={noopAsync}
        onDismissDecision={noopAsync}
        onInlineRollback={noopAsync}
        onRollbackAndResend={noopAsync}
        onInterruptQueuedSteer={noopAsync}
      />,
    );

    // Honest queued badge (never ambiguous "排队中") + one-click interrupt button while running
    expect(runningHtml).toContain("本轮结束后生效");
    expect(runningHtml).not.toContain(">排队中<");
    expect(runningHtml).toContain('data-testid="turn-steer-interrupt-btn"');
    expect(runningHtml).toContain('data-steer-id="str_queued_1"');
    expect(runningHtml).toContain("立即打断执行");
    // Consumed cancel_redirect steer shows clear delivered label
    expect(runningHtml).toContain('data-steer-mode="cancel_redirect"');
    expect(runningHtml).toContain("已打断并送达");

    // When not running, one-click interrupt button is hidden
    const idleHtml = renderToStaticMarkup(
      <ConversationTurnBlock
        turn={turn1}
        turnEvents={events}
        segmentSessionId={baseSession.id}
        readOnly={false}
        isCurrentSegment={true}
        hubUrl="http://127.0.0.1:8787"
        theme="light"
        session={{ ...baseSession, status: "idle" }}
        bot={null}
        bots={[]}
        botById={new Map()}
        nodeById={new Map()}
        childSessionById={new Map()}
        activeStreamSessionId={baseSession.id}
        flashedTurn={null}
        liveAttachesToLastTurn={false}
        lastTurnIndex={1}
        latestFinalTurnIndex={null}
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
        onOpenFile={vi.fn()}
        onCopyText={noopAsync}
        onQuickReply={noopAsync}
        onResolveApproval={noopAsync}
        onCancelTakeover={noopAsync}
        onAnswerDecision={noopAsync}
        onDismissDecision={noopAsync}
        onInlineRollback={noopAsync}
        onRollbackAndResend={noopAsync}
        onInterruptQueuedSteer={noopAsync}
      />,
    );
    expect(idleHtml).not.toContain('data-testid="turn-steer-interrupt-btn"');
  });
});
