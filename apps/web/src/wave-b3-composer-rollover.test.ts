import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  BotSummary,
  DurableEventRecord,
  SessionSummary,
  UploadedArtifactRef,
} from "./lib/api.js";
import {
  buildConversationTimeline,
  buildPhasedChronologicalBlocks,
  formatPhaseTimeAnchor,
  parseChannelMessage,
} from "./lib/chat-stream.js";
import {
  COMPOSER_SEND_SHORTCUT_STORAGE_KEY,
  formatSendShortcutLabels,
  IME_POST_COMPOSITION_ENTER_GUARD_MS,
  loadComposerSendShortcut,
  saveComposerSendShortcut,
  shouldTriggerComposerSend,
} from "./lib/ime.js";
import {
  artifactsToComposerAttachments,
  buildRollbackOnlyPlan,
  cancelRollbackEditMode,
  enterRollbackEditMode,
  executeRollbackAndResend,
  executeRollbackOnly,
  formatRollbackEditBannerText,
  getTurnRollbackPreviewState,
  resolveRecalledTurnForRollback,
} from "./lib/rollback-ux.js";
import { ConversationComposer } from "./components/conversation/ConversationComposer.js";
import type { PendingAttachment } from "./components/conversation/helpers.js";
import {
  buildRolloverContinuitySummary,
  collectPriorSegmentDelegations,
  enrichRolloverDividerMeta,
  extractPriorPlanProgress,
  RolloverChapterDivider,
} from "./components/conversation/RolloverChapterDivider.js";
import { ConversationTurnBlock } from "./components/conversation/TurnBlock.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

const BASE_SESSION: SessionSummary = {
  id: "sess_b3_main",
  botId: "bot_coord",
  nodeId: "node_local",
  title: "Wave B3 UX Session",
  provider: "mock-acp",
  model: "mock-model-pro",
  effort: "high",
  generation: 1,
  status: "idle",
  turnCount: 3,
  stepCount: 8,
  totalInputTokens: 4200,
  totalCachedTokens: 1600,
  totalOutputTokens: 900,
  createdAt: 1_750_000_000_000,
  updatedAt: 1_750_000_060_000,
};

function makeArtifact(
  id: string,
  filename: string,
  mime: string,
  downloadUrl?: string,
): UploadedArtifactRef {
  return {
    artifactId: id,
    filename,
    mime,
    byteSize: 2048,
    sha256: "a".repeat(64),
    ...(downloadUrl ? { downloadUrl } : {}),
  };
}

function makeComposerProps(
  overrides: Partial<Parameters<typeof ConversationComposer>[0]> = {},
): Parameters<typeof ConversationComposer>[0] {
  return {
    session: BASE_SESSION,
    isRunning: false,
    sending: false,
    isViewingOlderSegment: false,
    prompt: "",
    setPromptState: () => {},
    setPromptProgrammatically: () => {},
    syncTextareaHeight: () => {},
    textareaRef: { current: null },
    fileInputRef: { current: null },
    attachments: [],
    onRemoveAttachment: () => {},
    onUploadFiles: async () => {},
    onPaste: () => {},
    matchedSlashCommands: [],
    showSlashHints: false,
    slashActiveIdx: 0,
    setSlashActiveIdx: () => {},
    executeSlashCommand: () => false,
    modelGroups: { primary: [{ id: "mock-model-pro", label: "mock-model-pro" }], others: [] },
    customModelInput: "mock-model-pro",
    setCustomModelInput: () => {},
    onSwitchModel: async () => {},
    permissionLevel: "L1",
    setPermissionLevel: () => {},
    botPermissionCeiling: 1,
    botPermissionBadgeShortLabel: "L1",
    pasteShortcutLabel: "⌘V",
    onCancel: async () => {},
    onSendOrSteer: async () => {},
    ...overrides,
  };
}

function makeTurnBlockProps(
  overrides: Partial<Parameters<typeof ConversationTurnBlock>[0]> & {
    turn: Parameters<typeof ConversationTurnBlock>[0]["turn"];
    turnEvents: DurableEventRecord[];
  },
): Parameters<typeof ConversationTurnBlock>[0] {
  return {
    segmentSessionId: BASE_SESSION.id,
    readOnly: false,
    isCurrentSegment: true,
    hubUrl: "http://127.0.0.1:8787",
    theme: "light",
    session: BASE_SESSION,
    bot: {
      id: "bot_coord",
      slug: "coord",
      name: "Coordinator",
      defaultNodeId: "node_local",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model-pro",
      defaultEffort: "high",
      permissionPolicy: "L1",
      homeDir: "/workspace/bots/coord",
      updatedAt: 1_750_000_000_000,
    },
    bots: [],
    botById: new Map(),
    nodeById: new Map(),
    childSessionById: new Map(),
    activeStreamSessionId: BASE_SESSION.id,
    flashedTurn: null,
    liveAttachesToLastTurn: false,
    lastTurnIndex: 3,
    latestFinalTurnIndex: 3,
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
    onOpenInspector: () => {},
    onOpenFile: () => {},
    onCopyText: async () => {},
    onQuickReply: async () => {},
    onResolveApproval: async () => {},
    onCancelTakeover: async () => {},
    onAnswerDecision: async () => {},
    onDismissDecision: async () => {},
    onInlineRollback: async () => {},
    onRollbackAndResend: async () => {},
    ...overrides,
  };
}

describe("Wave B3: Composer Rollback-Edit Mode, Send Shortcut Preference & Phased Narration / Rollover Continuity", () => {
  // =========================================================================
  // Feature 1: Composer Rollback-Edit Mode & Rollback-Only Backfill
  // =========================================================================

  it("Rollback-edit mode stashes & restores unsent draft on cancel, loads turn text + editable artifacts, and preserves original draft when switching targets", () => {
    const draftAttachment: PendingAttachment = {
      id: "draft_att_1",
      kind: "artifact",
      label: "unsent-notes.png",
      previewUrl: "blob:unsent-preview",
      artifact: makeArtifact("art_draft", "unsent-notes.png", "image/png"),
    };
    const turn2Img = makeArtifact(
      "art_turn2_img",
      "bug-report.png",
      "image/png",
      "/api/v1/artifacts/art_turn2_img?token=t1",
    );
    const turn2Svg = makeArtifact(
      "art_turn2_svg",
      "diagram.svg",
      "image/svg+xml",
      "/api/v1/artifacts/art_turn2_svg?token=t2",
    );
    const turn2Log = makeArtifact("art_turn2_log", "stack.log", "text/plain");

    // 1. Enter rollback-edit mode on Turn 2 out of [1, 2, 3, 4]
    const entered = enterRollbackEditMode<PendingAttachment>({
      currentDraft: {
        text: "待发送的新想法草稿",
        attachments: [draftAttachment],
      },
      targetTurnIndex: 2,
      targetPrompt: "请排查第 2 轮里的截图报错",
      targetArtifacts: [turn2Img, turn2Svg, turn2Log],
      allTurnIndices: [1, 2, 3, 4],
      hubUrl: "http://127.0.0.1:8787",
    });

    expect(entered.editSession.turnIndex).toBe(2);
    expect(entered.editSession.subsequentTurnCount).toBe(2);
    expect(formatRollbackEditBannerText(entered.editSession)).toBe(
      "正在编辑第 2 轮 · 发送后将回退其后 2 轮对话",
    );
    expect(entered.nextPrompt).toBe("请排查第 2 轮里的截图报错");
    expect(entered.nextAttachments).toHaveLength(3);
    // Raster image gets resolved thumbnail preview; SVG stays non-inline for XSS safety
    expect(entered.nextAttachments[0]?.previewUrl).toBe(
      "http://127.0.0.1:8787/api/v1/artifacts/art_turn2_img?token=t1",
    );
    expect(entered.nextAttachments[1]?.previewUrl).toBeUndefined();
    expect(entered.nextAttachments[2]?.label).toBe("stack.log");

    // 2. Switching directly to edit Turn 1 preserves the ORIGINAL stashed unsent draft
    const switched = enterRollbackEditMode<PendingAttachment>({
      currentDraft: {
        text: "用户在第2轮里改了一半的文字",
        attachments: entered.nextAttachments,
      },
      existingEdit: entered.editSession,
      targetTurnIndex: 1,
      targetPrompt: "第 1 轮原始指令",
      targetArtifacts: [],
      allTurnIndices: [1, 2, 3, 4],
      hubUrl: "http://127.0.0.1:8787",
    });
    expect(switched.editSession.turnIndex).toBe(1);
    expect(switched.editSession.subsequentTurnCount).toBe(3);
    expect(switched.editSession.stashedDraft.text).toBe("待发送的新想法草稿");
    expect(switched.editSession.stashedDraft.attachments).toEqual([draftAttachment]);

    // 3. Cancelling restores the user's original unsent draft & attachments verbatim
    const restored = cancelRollbackEditMode(switched.editSession);
    expect(restored.text).toBe("待发送的新想法草稿");
    expect(restored.attachments).toEqual([draftAttachment]);
  });

  it("ConversationComposer renders rollback-edit banner, editable artifact chips & submit label; TurnBlock removes inline textarea and dims target response + subsequent turns", () => {
    const art1 = makeArtifact(
      "art_keep",
      "screenshot.png",
      "image/png",
      "http://127.0.0.1:8787/api/v1/artifacts/art_keep?token=sig1",
    );
    const art2 = makeArtifact("art_doc", "spec.md", "text/markdown");

    const entered = enterRollbackEditMode<PendingAttachment>({
      currentDraft: { text: "原有草稿", attachments: [] },
      targetTurnIndex: 2,
      targetPrompt: "重构路由与附件回传",
      targetArtifacts: [art1, art2],
      allTurnIndices: [1, 2, 3],
      hubUrl: "http://127.0.0.1:8787",
    });

    const composerHtml = renderToStaticMarkup(
      createElement(
        ConversationComposer,
        makeComposerProps({
          prompt: entered.nextPrompt,
          attachments: entered.nextAttachments,
          rollbackEdit: entered.editSession,
        }),
      ),
    );
    expect(composerHtml).toContain('data-testid="composer-rollback-edit-banner"');
    expect(composerHtml).toContain("正在编辑第 2 轮 · 发送后将回退其后 1 轮对话");
    expect(composerHtml).toContain("已暂存原草稿");
    expect(composerHtml).toContain('data-testid="cancel-rollback-edit-btn"');
    expect(composerHtml).toContain("取消并恢复草稿");
    expect(composerHtml).toContain("screenshot.png");
    expect(composerHtml).toContain("spec.md");
    expect(composerHtml).toContain('aria-label="移除附件 screenshot.png"');
    expect(composerHtml).toContain("回退并重发");

    // Verify TurnBlock dimming states across Turn 1 (unaffected), Turn 2 (editing_target), Turn 3 (will_rollback)
    expect(getTurnRollbackPreviewState(1, 2, true)).toBe("none");
    expect(getTurnRollbackPreviewState(2, 2, true)).toBe("editing_target");
    expect(getTurnRollbackPreviewState(3, 2, true)).toBe("will_rollback");
    expect(getTurnRollbackPreviewState(3, 2, false)).toBe("none");

    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "ev_1",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "第一轮提问", permissionLevel: "L1", artifacts: [] },
        createdAt: 1_750_000_001_000,
      },
      {
        seq: 2,
        eventId: "ev_2",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "第一轮回复" },
        createdAt: 1_750_000_005_000,
      },
      {
        seq: 3,
        eventId: "ev_3",
        sessionId: BASE_SESSION.id,
        turnIndex: 2,
        generation: 1,
        kind: "user_msg",
        payload: { text: "第二轮提问", permissionLevel: "L1", artifacts: [art1] },
        createdAt: 1_750_000_010_000,
      },
      {
        seq: 4,
        eventId: "ev_4",
        sessionId: BASE_SESSION.id,
        turnIndex: 2,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "第二轮回复将被回退" },
        createdAt: 1_750_000_016_000,
      },
      {
        seq: 5,
        eventId: "ev_5",
        sessionId: BASE_SESSION.id,
        turnIndex: 3,
        generation: 1,
        kind: "user_msg",
        payload: { text: "第三轮提问", permissionLevel: "L1", artifacts: [] },
        createdAt: 1_750_000_020_000,
      },
      {
        seq: 6,
        eventId: "ev_6",
        sessionId: BASE_SESSION.id,
        turnIndex: 3,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "第三轮回复" },
        createdAt: 1_750_000_025_000,
      },
    ];
    const turns = buildConversationTimeline(events);

    const turn1Html = renderToStaticMarkup(
      createElement(
        ConversationTurnBlock,
        makeTurnBlockProps({
          turn: turns[0]!,
          turnEvents: events.filter((e) => e.turnIndex === 1),
          rollbackEditTurnIndex: 2,
        }),
      ),
    );
    expect(turn1Html).toContain('data-rollback-preview="none"');
    expect(turn1Html).not.toContain("发送后将被回退");

    const turn2Html = renderToStaticMarkup(
      createElement(
        ConversationTurnBlock,
        makeTurnBlockProps({
          turn: turns[1]!,
          turnEvents: events.filter((e) => e.turnIndex === 2),
          rollbackEditTurnIndex: 2,
        }),
      ),
    );
    // Bare inline <textarea> is completely removed from TurnBlock
    expect(turn2Html).not.toContain("<textarea");
    expect(turn2Html).toContain('data-editing-in-composer="true"');
    expect(turn2Html).toContain("正在底部输入框编辑");
    expect(turn2Html).toContain('data-rollback-preview="response"');
    expect(turn2Html).toContain('data-testid="turn-rollback-preview-badge"');
    expect(turn2Html).toContain("发送后将被回退");

    const turn3Html = renderToStaticMarkup(
      createElement(
        ConversationTurnBlock,
        makeTurnBlockProps({
          turn: turns[2]!,
          turnEvents: events.filter((e) => e.turnIndex === 3),
          rollbackEditTurnIndex: 2,
        }),
      ),
    );
    expect(turn3Html).toContain('data-rollback-preview="will_rollback"');
    expect(turn3Html).toContain("opacity:0.44");
    expect(turn3Html).toContain("发送后将被回退");
  });

  it("Atomic rollback-edit submit forwards kept original artifacts plus newly uploaded artifacts and excludes removed ones", async () => {
    const oldKept = makeArtifact("art_old_kept", "keep.png", "image/png");
    const oldRemoved = makeArtifact("art_old_removed", "drop.png", "image/png");
    const newlyUploaded = makeArtifact("art_new_1", "pasted-shot.png", "image/png");

    // Enter rollback-edit mode with [oldKept, oldRemoved]
    const entered = enterRollbackEditMode<PendingAttachment>({
      currentDraft: { text: "stashed", attachments: [] },
      targetTurnIndex: 2,
      targetPrompt: "旧指令",
      targetArtifacts: [oldKept, oldRemoved],
      allTurnIndices: [1, 2, 3],
    });
    // User removes oldRemoved and adds newlyUploaded
    const modifiedAttachments: PendingAttachment[] = [
      ...entered.nextAttachments.filter((a) => a.artifact?.artifactId !== "art_old_removed"),
      {
        id: newlyUploaded.artifactId,
        kind: "artifact",
        label: newlyUploaded.filename!,
        artifact: newlyUploaded,
      },
    ];
    const submittedArtifacts = modifiedAttachments
      .filter((a) => a.kind === "artifact" && a.artifact)
      .map((a) => a.artifact!);

    const order: string[] = [];
    const sentPayloads: Array<{ text: string; artifactIds: string[] }> = [];
    let rollbackEditActive = true;

    const result = await executeRollbackAndResend({
      targetTurnIndex: 1,
      cleanPrompt: "修改后的第 2 轮指令",
      actionLabel: "编辑重发",
      artifacts: submittedArtifacts,
      performRollback: async () => {
        order.push("rollback");
        return { ok: true, restored: { skipped: true, reason: "no_worktree", restoredFiles: 0 } };
      },
      sendPrompt: async (text, arts) => {
        order.push("send");
        sentPayloads.push({ text, artifactIds: arts.map((a) => a.artifactId) });
      },
      onRollbackSucceeded: () => {
        order.push("clear_edit_mode");
        rollbackEditActive = false;
      },
      onResendFailedAfterRollback: () => {
        throw new Error("unexpected failure");
      },
      onSuccessToast: () => {},
      onErrorToast: () => {},
    });

    expect(result).toEqual({ rolledBack: true, resent: true });
    expect(rollbackEditActive).toBe(false);
    expect(order).toEqual(["rollback", "clear_edit_mode", "send"]);
    expect(sentPayloads).toEqual([
      {
        text: "修改后的第 2 轮指令",
        artifactIds: ["art_old_kept", "art_new_1"],
      },
    ]);
  });

  it("Rollback-only with backfill recalls the reverted turn prompt & artifacts into the composer", async () => {
    const art = makeArtifact(
      "art_recalled",
      "logs.txt",
      "text/plain",
      "/api/v1/artifacts/art_recalled?token=abc",
    );
    const turns = [
      {
        turnIndex: 1,
        userEvent: { text: "第 1 轮任务", artifacts: [] },
      },
      {
        turnIndex: 2,
        userEvent: {
          text: "【来自主人飞书私聊】\n请把日志上传并分析根因\n（执行说明：简明输出）",
          artifacts: [art],
        },
      },
      {
        turnIndex: 3,
        userEvent: { text: "第 3 轮追问", artifacts: [] },
      },
    ];

    const recalled = resolveRecalledTurnForRollback(turns, 1, (raw) => parseChannelMessage(raw).body);
    expect(recalled).toEqual({
      turnIndex: 2,
      text: "请把日志上传并分析根因",
      artifacts: [art],
    });

    const plan = buildRollbackOnlyPlan({
      targetTurnIndex: 1,
      worktreePath: "/workspace/wt/feature",
      checkpoint: {
        turnIndex: 1,
        refName: "refs/nous/checkpoints/sess_1/turn-1",
        commitOid: "abcdef1234567890",
        filesChanged: 3,
      },
      recalledTurn: recalled,
    });
    expect(plan.mode).toBe("worktree_with_checkpoint");
    expect(plan.payload.targetTurnIndex).toBe(1);
    expect(plan.payload.refName).toBe("refs/nous/checkpoints/sess_1/turn-1");
    expect(plan.recalledTurn?.text).toBe("请把日志上传并分析根因");

    let composerPrompt = "";
    let composerAttachments: PendingAttachment[] = [];
    const toasts: string[] = [];

    const outcome = await executeRollbackOnly({
      targetTurnIndex: plan.targetTurnIndex,
      backfillToComposer: true,
      recalledTurn: plan.recalledTurn,
      hasCheckpoint: true,
      performRollback: async () => ({ ok: true }),
      onRollbackSucceeded: () => {},
      onBackfillComposer: (msg) => {
        composerPrompt = msg.text;
        composerAttachments = artifactsToComposerAttachments(
          msg.artifacts,
          "http://127.0.0.1:8787",
        ) as PendingAttachment[];
      },
      onSuccessToast: (m) => toasts.push(m),
      onErrorToast: () => {
        throw new Error("unexpected error");
      },
    });

    expect(outcome).toEqual({ rolledBack: true, backfilled: true });
    expect(composerPrompt).toBe("请把日志上传并分析根因");
    expect(composerAttachments.map((a) => a.artifact?.artifactId)).toEqual(["art_recalled"]);
    expect(toasts[0]).toContain("并将撤回消息回填至输入框");

    // When backfillToComposer is unchecked, composer is NOT overwritten
    const backfillSpy = vi.fn();
    const noBackfillOutcome = await executeRollbackOnly({
      targetTurnIndex: 1,
      backfillToComposer: false,
      recalledTurn: plan.recalledTurn,
      performRollback: async () => ({ ok: true }),
      onRollbackSucceeded: () => {},
      onBackfillComposer: backfillSpy,
      onSuccessToast: () => {},
      onErrorToast: () => {},
    });
    expect(noBackfillOutcome).toEqual({ rolledBack: true, backfilled: false });
    expect(backfillSpy).not.toHaveBeenCalled();

    // Verify RollbackOnlyConfirmDialog includes the default backfill option & ConversationComposer wires Esc cancel
    const composerSrc = readFileSync(
      join(SRC_ROOT, "components", "conversation", "ConversationComposer.tsx"),
      "utf8",
    );
    expect(composerSrc).toContain("同时将撤回消息回填至输入框");
    expect(composerSrc).toContain('data-testid="rollback-backfill-checkbox"');
    expect(composerSrc).toContain('e.key === "Escape" && rollbackEdit');
  });

  // =========================================================================
  // Feature 2: Configurable Send Shortcut Preference + CJK IME Guard
  // =========================================================================

  it("Send shortcut preference persists to localStorage, handles Enter vs Cmd/Ctrl+Enter, respects CJK IME & 80ms WKWebView guard in BOTH modes, and updates composer hints", () => {
    const store = new Map<string, string>();
    const mockStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };

    // Default is "enter" for backward compatibility
    expect(loadComposerSendShortcut(mockStorage)).toBe("enter");
    saveComposerSendShortcut("mod_enter", mockStorage);
    expect(store.get(COMPOSER_SEND_SHORTCUT_STORAGE_KEY)).toBe("mod_enter");
    expect(loadComposerSendShortcut(mockStorage)).toBe("mod_enter");
    store.set(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, "invalid_value");
    expect(loadComposerSendShortcut(mockStorage)).toBe("enter");

    // Mode 1: "enter" -> plain Enter sends, Shift+Enter inserts newline
    expect(shouldTriggerComposerSend({ key: "Enter" }, "enter")).toBe(true);
    expect(shouldTriggerComposerSend({ key: "Enter", shiftKey: true }, "enter")).toBe(false);
    expect(shouldTriggerComposerSend({ key: "Enter", altKey: true }, "enter")).toBe(false);

    // Mode 2: "mod_enter" -> Cmd+Enter / Ctrl+Enter sends, plain Enter & Shift+Enter insert newline
    expect(shouldTriggerComposerSend({ key: "Enter" }, "mod_enter")).toBe(false);
    expect(shouldTriggerComposerSend({ key: "Enter", shiftKey: true }, "mod_enter")).toBe(false);
    expect(shouldTriggerComposerSend({ key: "Enter", metaKey: true }, "mod_enter")).toBe(true);
    expect(shouldTriggerComposerSend({ key: "Enter", ctrlKey: true }, "mod_enter")).toBe(true);
    expect(shouldTriggerComposerSend({ key: "Enter", metaKey: true, altKey: true }, "mod_enter")).toBe(false);

    // CRITICAL: CJK IME guard (isComposing, keyCode 229, Process, 80ms WKWebView post-compositionend)
    // MUST block send in BOTH "enter" and "mod_enter" modes!
    const endAt = 50_000;
    for (const mode of ["enter", "mod_enter"] as const) {
      const modFlags = mode === "mod_enter" ? { metaKey: true } : {};
      expect(shouldTriggerComposerSend({ key: "Enter", isComposing: true, ...modFlags }, mode)).toBe(false);
      expect(
        shouldTriggerComposerSend({ key: "Enter", nativeEvent: { isComposing: true }, ...modFlags }, mode),
      ).toBe(false);
      expect(shouldTriggerComposerSend({ key: "Enter", keyCode: 229, ...modFlags }, mode)).toBe(false);
      expect(shouldTriggerComposerSend({ key: "Process", ...modFlags }, mode)).toBe(false);
      expect(
        shouldTriggerComposerSend(
          { key: "Enter", isComposing: false, keyCode: 13, ...modFlags },
          mode,
          { composing: false, lastCompositionEndAt: endAt, now: endAt + IME_POST_COMPOSITION_ENTER_GUARD_MS - 1 },
        ),
      ).toBe(false);
      // Genuine press at/after 80ms guard window succeeds
      expect(
        shouldTriggerComposerSend(
          { key: "Enter", isComposing: false, keyCode: 13, ...modFlags },
          mode,
          { composing: false, lastCompositionEndAt: endAt, now: endAt + IME_POST_COMPOSITION_ENTER_GUARD_MS },
        ),
      ).toBe(true);
    }

    // Dynamic hints & toggle pill rendering across macOS and Windows/Linux
    const enterLabels = formatSendShortcutLabels("enter", true);
    expect(enterLabels.hintText).toBe("Enter 发送，Shift+Enter 换行");
    const macModLabels = formatSendShortcutLabels("mod_enter", true);
    expect(macModLabels.hintText).toBe("⌘+Enter 发送，Enter 换行");
    const winModLabels = formatSendShortcutLabels("mod_enter", false);
    expect(winModLabels.hintText).toBe("Ctrl+Enter 发送，Enter 换行");

    const enterHtml = renderToStaticMarkup(
      createElement(
        ConversationComposer,
        makeComposerProps({ sendShortcut: "enter", isMac: true }),
      ),
    );
    expect(enterHtml).not.toContain('data-testid="send-shortcut-toggle"');
    expect(enterHtml).toContain('data-send-shortcut="enter"');
    expect(enterHtml).toContain("Enter 发送，Shift+Enter 换行");

    const modEnterHtml = renderToStaticMarkup(
      createElement(
        ConversationComposer,
        makeComposerProps({ sendShortcut: "mod_enter", isMac: true }),
      ),
    );
    expect(modEnterHtml).toContain('data-send-shortcut="mod_enter"');
    expect(modEnterHtml).toContain("⌘+Enter 发送");
    expect(modEnterHtml).toContain("⌘+Enter 发送，Enter 换行");

    const runningModHtml = renderToStaticMarkup(
      createElement(
        ConversationComposer,
        makeComposerProps({ sendShortcut: "mod_enter", isRunning: true, isMac: false }),
      ),
    );
    expect(runningModHtml).toContain("Ctrl+Enter");
    expect(runningModHtml).toContain("打断纠偏");
    expect(runningModHtml).toContain("Esc 停止");

    const runningNativeModHtml = renderToStaticMarkup(
      createElement(
        ConversationComposer,
        makeComposerProps({
          session: { ...makeComposerProps({}).session, provider: "pi-acp" },
          sendShortcut: "mod_enter",
          isRunning: true,
          isMac: false,
        }),
      ),
    );
    expect(runningNativeModHtml).toContain("Ctrl+Enter");
    expect(runningNativeModHtml).toContain("立即插话");
    expect(runningNativeModHtml).toContain("Esc 停止");
  });

  // =========================================================================
  // Feature 3: Phased Narration Anchors & Rollover Visual Continuity
  // =========================================================================

  it("Phased narration anchors interleave narration segments & tool bursts chronologically with relative timestamps without losing the full final answer", () => {
    const t0 = Date.UTC(2026, 11, 27, 6, 0, 0);
    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "ev_u1",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "全面排查并修复竞态问题", permissionLevel: "L1", artifacts: [] },
        createdAt: t0,
      },
      {
        seq: 2,
        eventId: "ev_tc1",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: { callId: "c1", name: "read_file", input: { path: "src/app.ts" } },
        createdAt: t0 + 2_000,
      },
      {
        seq: 3,
        eventId: "ev_tr1",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "tool_result",
        payload: { callId: "c1", output: "ok", isError: false, durationMs: 800 },
        createdAt: t0 + 2_800,
      },
      {
        seq: 4,
        eventId: "ev_n1",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "assistant_narration",
        payload: {
          text: "已完成代码基线扫描，接下来运行单测复现问题。",
          phaseLabel: "阶段 1 · 基线扫描",
        },
        createdAt: t0 + 10_000,
      },
      {
        seq: 5,
        eventId: "ev_tc2",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "tool_call",
        payload: { callId: "c2", name: "run_command", input: { command: "pnpm test" } },
        createdAt: t0 + 12_000,
      },
      {
        seq: 6,
        eventId: "ev_tr2",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "tool_result",
        payload: { callId: "c2", output: "2 failed", isError: false, durationMs: 6_000 },
        createdAt: t0 + 18_000,
      },
      {
        seq: 7,
        eventId: "ev_dec1",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "decision_requested",
        payload: {
          decisionId: "dec_1",
          title: "选择并发策略",
          question: "采用锁队列还是 CAS 重试？",
          options: [
            { id: "cas", label: "CAS 重试", recommended: true },
            { id: "mutex", label: "串行锁" },
          ],
        },
        createdAt: t0 + 20_000,
      },
      {
        seq: 8,
        eventId: "ev_n2",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "assistant_narration",
        payload: {
          text: "已按 CAS 重试方案完成修改，全部 152 条用例通过。",
        },
        createdAt: t0 + 28_000,
      },
      {
        seq: 9,
        eventId: "ev_final",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: {
          finalText: "完整总结：已修复 2 处竞态缺陷，并补充端到端回归测试。",
        },
        createdAt: t0 + 35_000,
      },
    ];

    const turns = buildConversationTimeline(events);
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn.narrationSegments).toHaveLength(2);

    const phased = buildPhasedChronologicalBlocks(turn, events);
    expect(phased.blocks.map((b) => b.kind)).toEqual([
      "tools",
      "narration",
      "tools",
      "decision",
      "narration",
    ]);
    expect(phased.narrationCount).toBe(2);
    expect(phased.toolBurstCount).toBe(2);
    expect(phased.shouldShowFinalPhaseAnchor).toBe(true);
    expect(phased.finalPhaseAnchor?.relativeOffset).toBe("+35s");

    const anchor10 = formatPhaseTimeAnchor(t0 + 10_000, t0);
    expect(anchor10.relativeOffset).toBe("+10s");
    expect(anchor10.clockTime).toMatch(/^\d{2}:\d{2}:\d{2}$/);

    const html = renderToStaticMarkup(
      createElement(
        ConversationTurnBlock,
        makeTurnBlockProps({
          turn,
          turnEvents: events,
        }),
      ),
    );
    expect(html).toContain('data-testid="phased-narration-segment"');
    expect(html).toContain('data-testid="phased-narration-anchor"');
    expect(html).toContain("阶段 1 · 基线扫描");
    expect(html).toContain("+10s");
    expect(html).toContain("阶段 2");
    expect(html).toContain("+28s");
    expect(html).toContain("最终答复");
    expect(html).toContain("+35s");
    expect(html).toContain("2 组工具后");
    // Full final answer is preserved verbatim
    expect(html).toContain("完整总结：已修复 2 处竞态缺陷，并补充端到端回归测试。");
    // Ordering check (Wave B3 phased narration + Wave B2 post-summary DecisionCard placement):
    // phase 1 -> phase 2 -> final answer -> post-summary DecisionCard
    expect(html.indexOf("阶段 1 · 基线扫描")).toBeLessThan(
      html.indexOf("已按 CAS 重试方案完成修改"),
    );
    expect(html.indexOf("已按 CAS 重试方案完成修改")).toBeLessThan(
      html.indexOf("完整总结：已修复 2 处竞态缺陷"),
    );
    expect(html.indexOf("完整总结：已修复 2 处竞态缺陷")).toBeLessThan(
      html.indexOf('data-testid="turn-post-summary-decisions"'),
    );
    expect(html.indexOf('data-testid="turn-post-summary-decisions"')).toBeLessThan(
      html.indexOf("选择并发策略"),
    );

    // Simple 1-turn Q&A with no tools/narrations stays clean (zero phase anchor clutter)
    const simpleEvents: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "ev_s1",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "你好", permissionLevel: "L1", artifacts: [] },
        createdAt: t0,
      },
      {
        seq: 2,
        eventId: "ev_s2",
        sessionId: BASE_SESSION.id,
        turnIndex: 1,
        generation: 1,
        kind: "assistant_final",
        payload: { finalText: "你好！请问有什么需要帮忙？" },
        createdAt: t0 + 1_200,
      },
    ];
    const simpleTurn = buildConversationTimeline(simpleEvents)[0]!;
    expect(buildPhasedChronologicalBlocks(simpleTurn, simpleEvents).shouldShowFinalPhaseAnchor).toBe(
      false,
    );
  });

  it("RolloverChapterDivider displays prior completed plan progress, turn/tool counts, and predecessor delegated child sessions", () => {
    const seg1: SessionSummary = {
      ...BASE_SESSION,
      id: "sess_gen1",
      rolledOverTo: "sess_gen2",
      turnCount: 4,
      stepCount: 9,
      latestPlan: {
        entries: [
          { content: "调研现有 Composer 状态流", status: "completed", priority: "high" },
          { content: "实现草稿暂存与附件回填", status: "completed", priority: "high" },
          { content: "实现快捷键切换与 IME 保护", status: "completed", priority: "high" },
          { content: "实现分段叙事时间锚点", status: "in_progress", priority: "medium" },
          { content: "增强滚新分割线连续性摘要", status: "pending", priority: "medium" },
          { content: "补充全套单测并构建验证", status: "pending", priority: "high" },
        ],
        turnIndex: 4,
        updatedAt: 1_750_000_050_000,
      },
    };
    const seg2: SessionSummary = {
      ...BASE_SESSION,
      id: "sess_gen2",
      parentSessionId: "sess_gen1",
      edgeKind: "rollover",
      turnCount: 1,
    };
    const childDone: SessionSummary = {
      ...BASE_SESSION,
      id: "sess_child_audit",
      botId: "bot_reviewer",
      parentSessionId: "sess_gen1",
      edgeKind: "delegation",
      title: "审查附件预览安全性",
      status: "idle",
      turnCount: 2,
    };
    const childRunning: SessionSummary = {
      ...BASE_SESSION,
      id: "sess_child_perf",
      botId: "bot_perf",
      parentSessionId: "sess_gen1",
      edgeKind: "delegation",
      title: "压测大列表滚动性能",
      status: "running",
      turnCount: 1,
    };
    const bots = new Map<string, BotSummary>([
      [
        "bot_reviewer",
        {
          id: "bot_reviewer",
          slug: "reviewer",
          name: "安全审查员",
          defaultNodeId: "node_local",
          defaultProvider: "mock-acp",
          defaultModel: "mock",
          defaultEffort: "medium",
          permissionPolicy: "L1",
          homeDir: "/bots/reviewer",
        },
      ],
      [
        "bot_perf",
        {
          id: "bot_perf",
          slug: "perf",
          name: "性能专家",
          defaultNodeId: "node_local",
          defaultProvider: "mock-acp",
          defaultModel: "mock",
          defaultEffort: "medium",
          permissionPolicy: "L1",
          homeDir: "/bots/perf",
        },
      ],
    ]);

    const planProgress = extractPriorPlanProgress({
      priorSegmentPlan: seg1.latestPlan,
      successorSegmentPlan: seg2.latestPlan,
    });
    expect(planProgress).toEqual({
      completed: 3,
      total: 6,
      summaries: [
        "调研现有 Composer 状态流",
        "实现草稿暂存与附件回填",
        "实现快捷键切换与 IME 保护",
      ],
    });

    // Rollover & fork child sessions MUST be excluded from delegated sub-tasks
    const delegations = collectPriorSegmentDelegations({
      fromSessionId: "sess_gen1",
      childSessions: [seg2, childDone, childRunning],
      resolveBotName: (id) => bots.get(id)?.name,
    });
    expect(delegations).toHaveLength(2);
    expect(delegations.map((d) => d.botName)).toEqual(["安全审查员", "性能专家"]);

    const summary = buildRolloverContinuitySummary({
      priorPlanProgress: planProgress,
      priorMetrics: { turnCount: 4, stepCount: 9, toolCount: 12 },
      priorDelegations: delegations,
    });
    expect(summary.planProgressLabel).toBe("前序进度 3/6 步");
    expect(summary.turnToolLabel).toBe("4 轮 · 12 次工具");
    expect(summary.delegationLabel).toBe("委派 1/2");
    expect(summary.compactPillParts).toEqual([
      "前序进度 3/6 步",
      "4 轮 · 12 次工具",
      "委派 1/2",
    ]);

    // Enrich divider meta helper combines plan progress + loaded tool count + predecessor delegations
    const enriched = enrichRolloverDividerMeta({
      base: {
        fromSessionId: "sess_gen1",
        toSessionId: "sess_gen2",
        priorMetrics: {
          turnCount: 4,
          stepCount: 9,
          tokens: {
            grossInput: 120_000,
            cachedInput: 90_000,
            uncachedInput: 30_000,
            output: 8_000,
            weightedCostUnits: 71_000,
          },
        },
      },
      fromGen: { sessionId: "sess_gen1" },
      toSessionId: "sess_gen2",
      segmentById: new Map([
        [seg1.id, seg1],
        [seg2.id, seg2],
      ]),
      priorTimelineBySessionId: new Map([
        [
          "sess_gen1",
          {
            turns: [
              {
                turnIndex: 1,
                childReports: [],
                steers: [],
                tools: Array.from({ length: 12 }, (_, i) => ({
                  id: `t_${i}`,
                  callId: `c_${i}`,
                  name: "read_file",
                  label: "读取",
                  detail: `f${i}.ts`,
                  category: "read" as const,
                  input: {},
                  status: "done" as const,
                })),
                failovers: [],
                acpExtensions: [],
                approvals: [],
                takeovers: [],
                decisions: [],
                delegations: [],
              },
            ],
          },
        ],
      ]),
      delegationChildSessions: [childDone, childRunning],
      botById: bots,
    });
    expect(enriched.priorMetrics?.toolCount).toBe(12);
    expect(enriched.priorPlanProgress?.completed).toBe(3);
    expect(enriched.priorDelegations).toHaveLength(2);

    // Collapsed SSR check: compact continuity summary pill visible immediately
    const collapsedHtml = renderToStaticMarkup(
      createElement(RolloverChapterDivider, {
        fromSessionId: "sess_gen1",
        toSessionId: "sess_gen2",
        toGenerationIndex: 2,
        timestamp: 1_750_000_055_000,
        rolloverReason: "context_threshold",
        continuityBrief: "### 交接要点\n- 已完成前半段改造，继续推进叙事锚点与测试。",
        priorMetrics: enriched.priorMetrics,
        priorPlanProgress: enriched.priorPlanProgress,
        priorDelegations: enriched.priorDelegations,
        theme: "light",
      }),
    );
    expect(collapsedHtml).toContain('data-testid="rollover-continuity-pill"');
    expect(collapsedHtml).toContain("前序进度 3/6 步");
    expect(collapsedHtml).toContain("4 轮 · 12 次工具");
    expect(collapsedHtml).toContain("委派 1/2");

    // Expanded SSR check: continuity summary card + completed plan steps + delegated sub-tasks + brief
    const expandedHtml = renderToStaticMarkup(
      createElement(RolloverChapterDivider, {
        fromSessionId: "sess_gen1",
        toSessionId: "sess_gen2",
        toGenerationIndex: 2,
        timestamp: 1_750_000_055_000,
        rolloverReason: "context_threshold",
        continuityBrief: "### 交接要点\n- 已完成前半段改造，继续推进叙事锚点与测试。",
        priorMetrics: enriched.priorMetrics,
        priorPlanProgress: enriched.priorPlanProgress,
        priorDelegations: enriched.priorDelegations,
        defaultOpen: true,
        theme: "light",
        onOpenChildSession: () => {},
      }),
    );
    expect(expandedHtml).toContain('data-testid="rollover-brief-card"');
    expect(expandedHtml).toContain('data-testid="rollover-continuity-summary"');
    expect(expandedHtml).toContain('data-testid="rollover-prior-plan-badge"');
    expect(expandedHtml).toContain("前序进度 3/6 步");
    expect(expandedHtml).toContain("实现草稿暂存与附件回填");
    expect(expandedHtml).toContain("12 次工具");
    expect(expandedHtml).toContain("缓存命中 75%");
    expect(expandedHtml).toContain('data-testid="rollover-prior-delegations"');
    expect(expandedHtml).toContain("前序委派子任务（1/2 已完成）");
    expect(expandedHtml).toContain("安全审查员");
    expect(expandedHtml).toContain("审查附件预览安全性");
    expect(expandedHtml).toContain("性能专家");
    expect(expandedHtml).toContain("压测大列表滚动性能");
  });
});
