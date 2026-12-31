import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { classifyDurableWsEvent } from "./lib/app-routing.js";
import type { DurableEventRecord, SessionQueueState, SessionSummary } from "./lib/api.js";
import { buildConversationTimeline } from "./lib/chat-stream.js";
import {
  formatBusyComposerHints,
  resolveBusyComposerEnterAction,
} from "./lib/ime.js";
import { ConversationComposer } from "./components/conversation/ConversationComposer.js";
import { QueuedTurnsTray } from "./components/conversation/QueuedTurnsTray.js";
import { ConversationTurnBlock } from "./components/conversation/TurnBlock.js";
import { AppearanceSettingsSection } from "./views/settings/AppearanceSettingsSection.js";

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

  it("renders QueuedTurnsTray compact chips with 立即发送/edit/remove, count badge when >2, and paused resume banner", () => {
    const noop = vi.fn().mockResolvedValue(undefined);
    const makeItem = (id: string, position: number, userPrompt: string) => ({
      id,
      sessionId: "sess_q_1",
      position,
      userPrompt,
      artifacts: [],
      status: "queued" as const,
      createdAt: 1700000000000 + position * 1000,
      updatedAt: 1700000000000 + position * 1000,
    });

    // 1-2 unpaused items render sleek compact chips with NO count header bar
    const twoItemHtml = renderToStaticMarkup(
      <QueuedTurnsTray
        queue={{
          sessionId: "sess_q_1",
          paused: false,
          pauseReason: null,
          items: [
            makeItem("qturn_1", 0, "Run lint check"),
            makeItem("qturn_2", 1, "Summarize diff"),
          ],
        }}
        isRunning={true}
        onPullToComposer={noop}
        onDeleteItem={noop}
        onClearQueue={noop}
        onResumeQueue={noop}
        onPromoteToSteer={noop}
      />,
    );
    expect(twoItemHtml).toContain('data-testid="queued-turns-tray"');
    expect(twoItemHtml).not.toContain('data-testid="queued-turns-count-badge"');
    expect(twoItemHtml).toContain('data-testid="queued-turn-item-qturn_1"');
    expect(twoItemHtml).toContain('data-testid="queued-turn-item-qturn_2"');
    expect(twoItemHtml).toContain('data-testid="queued-turn-promote-qturn_1"');
    expect(twoItemHtml).toContain("立即发送");
    expect(twoItemHtml).toContain('data-testid="queued-turn-edit-qturn_1"');
    expect(twoItemHtml).toContain('data-testid="queued-turn-delete-qturn_2"');

    // >2 items render the compact count badge header
    const threeItemHtml = renderToStaticMarkup(
      <QueuedTurnsTray
        queue={{
          sessionId: "sess_q_1",
          paused: false,
          pauseReason: null,
          items: [
            makeItem("qturn_1", 0, "First"),
            makeItem("qturn_2", 1, "Second"),
            makeItem("qturn_3", 2, "Third"),
          ],
        }}
        isRunning={true}
        onPullToComposer={noop}
        onDeleteItem={noop}
        onClearQueue={noop}
        onResumeQueue={noop}
        onPromoteToSteer={noop}
      />,
    );
    expect(threeItemHtml).toContain('data-testid="queued-turns-count-badge"');
    expect(threeItemHtml).toContain("待发 · 3");

    // Paused queue renders amber notice banner with resume CTA
    const pausedHtml = renderToStaticMarkup(
      <QueuedTurnsTray
        queue={{
          sessionId: "sess_q_1",
          paused: true,
          pauseReason: "Compile error",
          items: [makeItem("qturn_1", 0, "Run lint check")],
        }}
        isRunning={false}
        onEditItem={noop}
        onDeleteItem={noop}
        onClearQueue={noop}
        onResumeQueue={noop}
        onPromoteToSteer={noop}
      />,
    );
    expect(pausedHtml).toContain("Compile error");
    expect(pausedHtml).toContain('data-testid="queued-turn-resume-btn"');

    // Empty + unpaused tray renders nothing
    const emptyHtml = renderToStaticMarkup(
      <QueuedTurnsTray
        queue={{ sessionId: "sess_q_1", paused: false, pauseReason: null, items: [] }}
        isRunning={false}
        onEditItem={noop}
        onDeleteItem={noop}
        onClearQueue={noop}
        onResumeQueue={noop}
        onPromoteToSteer={noop}
      />,
    );
    expect(emptyHtml).toBe("");
  });

  it("renders single round primary button (Idle: send, Running+Empty: stop, Running+Text: icon-only send) with no split dropdown, and exposes busy default in Settings", () => {
    const commonProps = {
      session: baseSession,
      sending: false,
      isViewingOlderSegment: false,
      setPromptState: vi.fn(),
      setPromptProgrammatically: vi.fn(),
      syncTextareaHeight: vi.fn(),
      textareaRef: createRef<HTMLTextAreaElement>(),
      fileInputRef: createRef<HTMLInputElement>(),
      attachments: [],
      onRemoveAttachment: vi.fn(),
      onUploadFiles: vi.fn().mockResolvedValue(undefined),
      onPaste: vi.fn(),
      matchedSlashCommands: [],
      showSlashHints: false,
      slashActiveIdx: 0,
      setSlashActiveIdx: vi.fn(),
      executeSlashCommand: vi.fn().mockReturnValue(false),
      modelGroups: { primary: [], others: [] },
      customModelInput: "gpt-5.4",
      setCustomModelInput: vi.fn(),
      onSwitchModel: vi.fn().mockResolvedValue(undefined),
      permissionLevel: "L1" as const,
      setPermissionLevel: vi.fn(),
      botPermissionCeiling: 2,
      botPermissionBadgeShortLabel: "L1",
      pasteShortcutLabel: "Ctrl+V",
      sendShortcut: "enter" as const,
      isMac: true,
      busySendMode: "queue" as const,
      onCancel: vi.fn().mockResolvedValue(undefined),
      onSendOrSteer: vi.fn().mockResolvedValue(undefined),
    };

    // 1. Running + Empty input => single round Stop button (no send button, no split dropdown)
    const runningEmptyHtml = renderToStaticMarkup(
      <ConversationComposer {...commonProps} isRunning={true} prompt="" />,
    );
    expect(runningEmptyHtml).toContain('data-testid="composer-stop-btn"');
    expect(runningEmptyHtml).toContain("nous-composer-stop-btn--circle");
    expect(runningEmptyHtml).not.toContain('id="send-turn-btn"');
    expect(runningEmptyHtml).not.toContain('data-testid="composer-busy-send-split"');
    expect(runningEmptyHtml).not.toContain('data-testid="composer-busy-mode-trigger"');
    expect(runningEmptyHtml).toContain("Enter 排队 · ⌘Enter 打断纠偏 · Esc 停止");

    // 2. Running + Has text => single round icon-only Send button (no label text, no chevron, no separate stop button)
    const runningWithTextHtml = renderToStaticMarkup(
      <ConversationComposer {...commonProps} isRunning={true} prompt="Next follow-up" />,
    );
    expect(runningWithTextHtml).toContain('id="send-turn-btn"');
    expect(runningWithTextHtml).toContain("nous-composer-send-btn--circle");
    expect(runningWithTextHtml).toContain('data-busy-mode="queue"');
    expect(runningWithTextHtml).not.toContain('data-testid="composer-stop-btn"');
    expect(runningWithTextHtml).not.toContain('data-testid="composer-busy-send-split"');
    expect(runningWithTextHtml).not.toContain('data-testid="composer-busy-mode-trigger"');
    expect(runningWithTextHtml).not.toContain(">排队发送<");
    expect(runningWithTextHtml).not.toContain(">立即打断并纠偏<");
    // Voice button sits right before the primary action button
    expect(runningWithTextHtml.indexOf('data-testid="composer-permission-trigger"')).toBeLessThan(
      runningWithTextHtml.indexOf('data-testid="composer-voice-btn"'),
    );
    expect(runningWithTextHtml.indexOf('data-testid="composer-voice-btn"')).toBeLessThan(
      runningWithTextHtml.indexOf('id="send-turn-btn"'),
    );

    // 3. Native-steer provider (pi-acp / supportsSteer: true) shows 立即插话 in shortcut placeholder
    const nativeSteerHtml = renderToStaticMarkup(
      <ConversationComposer
        {...commonProps}
        session={{ ...baseSession, provider: "pi-acp" }}
        isRunning={true}
        prompt="Soft steer now"
        nativeCapabilities={{
          provider: "pi-acp",
          availableCommands: [],
          availableModes: [],
          extraConfigOptions: [],
          supportsSteer: true,
          supportsCompact: true,
          updatedAt: 1700000000000,
        }}
      />,
    );
    expect(nativeSteerHtml).toContain('data-supports-steer="true"');
    expect(nativeSteerHtml).toContain("Enter 排队 · ⌘Enter 立即插话 · Esc 停止");

    // 4. Busy Enter shortcut resolver: Enter=default, Cmd/Ctrl+Enter=alternate, Shift+Enter=none
    expect(
      resolveBusyComposerEnterAction({ key: "Enter" }, { sendShortcut: "enter", busySendMode: "queue" }),
    ).toBe("queue");
    expect(
      resolveBusyComposerEnterAction(
        { key: "Enter", metaKey: true },
        { sendShortcut: "enter", busySendMode: "queue" },
      ),
    ).toBe("steer");
    expect(
      resolveBusyComposerEnterAction(
        { key: "Enter", ctrlKey: true },
        { sendShortcut: "enter", busySendMode: "steer" },
      ),
    ).toBe("queue");
    expect(
      resolveBusyComposerEnterAction(
        { key: "Enter", shiftKey: true },
        { sendShortcut: "enter", busySendMode: "queue" },
      ),
    ).toBe("none");
    expect(
      resolveBusyComposerEnterAction(
        { key: "Enter", isComposing: true },
        { sendShortcut: "enter", busySendMode: "queue" },
      ),
    ).toBe("none");
    expect(
      formatBusyComposerHints({
        sendShortcut: "enter",
        busySendMode: "queue",
        supportsNativeSteer: true,
        isMac: true,
      }).placeholder,
    ).toBe("Enter 排队 · ⌘Enter 立即插话 · Esc 停止");

    // 5. Queue/Steer default preference lives in Settings page only
    const settingsHtml = renderToStaticMarkup(
      <AppearanceSettingsSection
        themePreference="light"
        resolvedTheme="light"
        sendShortcut="enter"
        busySendMode="queue"
        shortcutLabels={{
          enterOptionLabel: "Enter 发送 / Shift+Enter 换行",
          modEnterOptionLabel: "⌘+Enter 发送 / Enter 换行",
        }}
        uiDensity="comfortable"
        uiZoomFactor={1}
        runningOnMac={true}
        isDesktop={false}
        autostart={null}
        autostartBusy={false}
        globalShortcutStatus={{
          shortcut: null,
          active: false,
          error: null,
        }}
        globalShortcutBusy={false}
        recordingGlobalShortcut={false}
        nodes={[]}
        onChangeThemePreference={vi.fn()}
        onChangeSendShortcut={vi.fn()}
        onChangeBusySendMode={vi.fn()}
        onChangeUiDensity={vi.fn()}
        onChangeUiZoom={vi.fn()}
        onToggleAutostart={vi.fn()}
        onApplyGlobalShortcut={vi.fn()}
        onToggleRecordingGlobalShortcut={vi.fn()}
        onPreviewSpotlightHud={vi.fn()}
      />,
    );
    expect(settingsHtml).toContain('data-testid="settings-busy-send-mode-row"');
    expect(settingsHtml).toContain('data-testid="settings-busy-mode-queue"');
    expect(settingsHtml).toContain('data-testid="settings-busy-mode-steer"');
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
