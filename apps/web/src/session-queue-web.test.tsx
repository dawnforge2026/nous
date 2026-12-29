import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { classifyDurableWsEvent } from "./lib/app-routing.js";
import type { SessionQueueState, SessionSummary } from "./lib/api.js";
import { ConversationComposer } from "./components/conversation/ConversationComposer.js";
import { QueuedTurnsTray } from "./components/conversation/QueuedTurnsTray.js";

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
    expect(steerHtml).toContain(">插话纠偏<");
    expect(steerHtml.match(/>插话纠偏</g)?.length).toBe(1);
    expect(steerHtml.match(/>排队发送</g)).toBeNull();
  });
});
