import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SessionSummary } from "./lib/api.js";
import {
  COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
  COMPOSER_TEXTAREA_MIN_HEIGHT_PX,
  computeComposerTextareaHeight,
  ConversationComposer,
} from "./components/conversation/ConversationComposer.js";
import { syncComposerTextareaHeight } from "./components/conversation/helpers.js";
import {
  resolveResizeScrollAdjustment,
  resolveScrollLockStateOnScroll,
  resolveScrollStateOnUserSubmit,
  shouldAutoFollowScroll,
} from "./components/conversation/useConversationStream.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  const now = 1_750_000_000_000;
  return {
    id: "sess_w36_scroll_composer",
    botId: "bot_1",
    nodeId: "node_1",
    title: "Wave 3.6 Scroll & Composer Ergonomics",
    status: "idle",
    provider: "codex",
    model: "gpt-5.4",
    effort: "high",
    turnCount: 8,
    generation: 1,
    totalInputTokens: 8000,
    totalCachedTokens: 4000,
    totalOutputTokens: 1600,
    createdAt: now - 60_000,
    updatedAt: now - 5_000,
    ...overrides,
  };
}

describe("UI v2 Wave 3.6 — Zero Composer Jump, Resize Bottom-Anchor & Submit Scroll Unlock", () => {
  // =========================================================================
  // 1. Composer Baseline Height Consistency (0px delta between empty & 1-line)
  // =========================================================================

  it("keeps empty initial render and single-line typing at the exact same baseline height (0px delta)", () => {
    expect(COMPOSER_TEXTAREA_MIN_HEIGHT_PX).toBe(24);
    expect(COMPOSER_TEXTAREA_MAX_HEIGHT_PX).toBe(200);

    // Empty render vs 1-line typing (scrollHeight 22..24px) => exact 24px (0px delta)
    expect(computeComposerTextareaHeight(22, "")).toBe(COMPOSER_TEXTAREA_MIN_HEIGHT_PX);
    expect(computeComposerTextareaHeight(22, "a")).toBe(COMPOSER_TEXTAREA_MIN_HEIGHT_PX);
    expect(computeComposerTextareaHeight(24, "Hello world")).toBe(COMPOSER_TEXTAREA_MIN_HEIGHT_PX);

    // Even if wrapped placeholder inflates scrollHeight when empty on narrow panes, empty stays at 24px
    expect(computeComposerTextareaHeight(48, "")).toBe(COMPOSER_TEXTAREA_MIN_HEIGHT_PX);

    // Grows smoothly on line 2..4 and clamps cleanly at 200px
    expect(computeComposerTextareaHeight(44, "line 1\nline 2")).toBe(44);
    expect(computeComposerTextareaHeight(65.4, "line 1\nline 2\nline 3")).toBe(66);
    expect(computeComposerTextareaHeight(88, "1\n2\n3\n4")).toBe(88);
    expect(computeComposerTextareaHeight(360, "very tall paste")).toBe(COMPOSER_TEXTAREA_MAX_HEIGHT_PX);

    // SSR markup of ConversationComposer enforces unified baseline styles on #turn-prompt-input
    const noop = () => undefined;
    const asyncNoop = async () => undefined;
    const html = renderToStaticMarkup(
      createElement(ConversationComposer, {
        hubUrl: "http://127.0.0.1:4310",
        session: makeSession(),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "",
        setPromptState: noop,
        setPromptProgrammatically: noop,
        syncTextareaHeight: noop,
        textareaRef: { current: null },
        fileInputRef: { current: null },
        attachments: [],
        onRemoveAttachment: noop,
        onUploadFiles: asyncNoop,
        onPaste: noop,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: noop,
        executeSlashCommand: () => false,
        modelGroups: { primary: [], others: [] },
        customModelInput: "gpt-5.4",
        setCustomModelInput: noop,
        onSwitchModel: asyncNoop,
        permissionLevel: "L1",
        setPermissionLevel: noop,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "Ctrl+V",
        rollbackEdit: null,
        rollingBackTurn: null,
        sendShortcut: "enter",
        onChangeSendShortcut: noop,
        onCancel: asyncNoop,
        onSendOrSteer: asyncNoop,
      }),
    );

    expect(html).toContain('id="turn-prompt-input"');
    expect(html).toContain('rows="1"');
    expect(html).toContain(`min-height:${COMPOSER_TEXTAREA_MIN_HEIGHT_PX}px`);
    expect(html).toContain(`max-height:${COMPOSER_TEXTAREA_MAX_HEIGHT_PX}px`);
    expect(html).toContain("line-height:1.55");
    expect(html).toContain("padding:0");
    expect(html).toContain("box-sizing:border-box");

    // Verify no legacy hardcoded Math.max(44, ...) remains in useConversationActions.ts
    const actionsSrc = readFileSync(
      join(SRC_ROOT, "components", "conversation", "useConversationActions.ts"),
      "utf8",
    );
    expect(actionsSrc).not.toContain("Math.max(44");
    expect(actionsSrc).toContain("syncComposerTextareaHeight");
  });

  it("locks parent card minHeight during synchronous height:auto reflow so multiline typing never clamps sibling scrollTop", () => {
    const parentStyle = { minHeight: "" };
    const fakeParent = {
      style: parentStyle,
      offsetHeight: 142,
      getBoundingClientRect: () => ({ height: 142 }),
    } as unknown as HTMLElement;

    let observedParentMinHeightDuringScrollRead = "";
    let observedTextareaHeightDuringScrollRead = "";
    const textareaStyle = { height: "87px" };
    const fakeTextarea = {
      value: "line 1\nline 2\nline 3\nline four content",
      style: textareaStyle,
      parentElement: fakeParent,
      get scrollHeight() {
        observedParentMinHeightDuringScrollRead = parentStyle.minHeight;
        observedTextareaHeightDuringScrollRead = textareaStyle.height;
        return 87;
      },
    } as unknown as HTMLTextAreaElement;

    const nextHeight = syncComposerTextareaHeight(fakeTextarea);
    expect(nextHeight).toBe(87);
    expect(observedTextareaHeightDuringScrollRead).toBe("auto");
    expect(observedParentMinHeightDuringScrollRead).toBe("142px");
    expect(textareaStyle.height).toBe("87px");
    expect(parentStyle.minHeight).toBe("");

    // Clearing back to empty skips height:auto collapse and sets exact baseline height
    fakeTextarea.value = "";
    const clearedHeight = syncComposerTextareaHeight(fakeTextarea);
    expect(clearedHeight).toBe(COMPOSER_TEXTAREA_MIN_HEIGHT_PX);
    expect(textareaStyle.height).toBe(`${COMPOSER_TEXTAREA_MIN_HEIGHT_PX}px`);
    expect(parentStyle.minHeight).toBe("");
  });

  // =========================================================================
  // 2. ResizeObserver Bottom-Anchor Compensation & Shrink Guard
  // =========================================================================

  it("keeps pinned-at-bottom conversations anchored when clientHeight shrinks and leaves reading-in-middle untouched", () => {
    // Case A: Pinned at bottom, composer grows 4 lines (+66px -> clientHeight 600 -> 534)
    const pinnedShrink = resolveResizeScrollAdjustment({
      prevClientHeight: 600,
      nextClientHeight: 534,
      scrollHeight: 2400,
      scrollTop: 1800,
      userAtBottom: true,
      userLockedReading: false,
    });
    expect(pinnedShrink).toEqual({
      shouldPinToBottom: true,
      nextScrollTop: 2400,
      nextUserAtBottom: true,
      nextUserLockedReading: false,
    });

    // Case B: Pinned at bottom, composer clears/shrinks back (clientHeight 534 -> 600)
    const pinnedGrow = resolveResizeScrollAdjustment({
      prevClientHeight: 534,
      nextClientHeight: 600,
      scrollHeight: 2400,
      scrollTop: 1866,
      userAtBottom: true,
      userLockedReading: false,
    });
    expect(pinnedGrow).toEqual({
      shouldPinToBottom: true,
      nextScrollTop: 2400,
      nextUserAtBottom: true,
      nextUserLockedReading: false,
    });

    // Case C: Short non-overflowing session at bottom — no scrollTop mutation needed
    const shortSession = resolveResizeScrollAdjustment({
      prevClientHeight: 600,
      nextClientHeight: 534,
      scrollHeight: 400,
      scrollTop: 0,
      userAtBottom: true,
      userLockedReading: false,
    });
    expect(shortSession).toEqual({
      shouldPinToBottom: false,
      nextScrollTop: null,
      nextUserAtBottom: true,
      nextUserLockedReading: false,
    });

    // Case D: User scrolled up reading middle (~40%), composer grows (+80px) -> NEVER touches scrollTop!
    const readingShrink = resolveResizeScrollAdjustment({
      prevClientHeight: 600,
      nextClientHeight: 520,
      scrollHeight: 2400,
      scrollTop: 960,
      userAtBottom: false,
      userLockedReading: true,
    });
    expect(readingShrink).toEqual({
      shouldPinToBottom: false,
      nextScrollTop: null,
      nextUserAtBottom: false,
      nextUserLockedReading: true,
    });

    // Case E: Initial observation (prevClientHeight === 0) or hidden tab (nextClientHeight === 0) -> no-op
    expect(
      resolveResizeScrollAdjustment({
        prevClientHeight: 0,
        nextClientHeight: 600,
        scrollHeight: 2400,
        scrollTop: 960,
        userAtBottom: true,
        userLockedReading: false,
      }).shouldPinToBottom,
    ).toBe(false);
    expect(
      resolveResizeScrollAdjustment({
        prevClientHeight: 600,
        nextClientHeight: 0,
        scrollHeight: 2400,
        scrollTop: 1800,
        userAtBottom: true,
        userLockedReading: false,
      }).shouldPinToBottom,
    ).toBe(false);

    // Case F: Scroll event firing before ResizeObserver after a shrink does NOT falsely lock reading
    expect(
      resolveScrollLockStateOnScroll({
        distanceFromBottom: 80,
        prevUserLockedReading: false,
        nowMs: 10_000,
        lastUserScrollIntentAtMs: 0,
        clientHeightShrinkDelta: 80,
        prevUserAtBottom: true,
      }),
    ).toEqual({ userAtBottom: true, userLockedReading: false });

    // Genuine user scroll-up (200px away despite 24px shrink) STILL locks reading immediately
    expect(
      resolveScrollLockStateOnScroll({
        distanceFromBottom: 200,
        prevUserLockedReading: false,
        nowMs: 10_000,
        lastUserScrollIntentAtMs: 9_950,
        clientHeightShrinkDelta: 24,
        prevUserAtBottom: true,
      }),
    ).toEqual({ userAtBottom: false, userLockedReading: true });

    // Already locked reading stays locked even if shrinkDelta > 0
    expect(
      resolveScrollLockStateOnScroll({
        distanceFromBottom: 80,
        prevUserLockedReading: true,
        nowMs: 10_000,
        lastUserScrollIntentAtMs: 0,
        clientHeightShrinkDelta: 80,
        prevUserAtBottom: false,
      }),
    ).toEqual({ userAtBottom: false, userLockedReading: true });
  });

  // =========================================================================
  // 3. Explicit User Submit Unlocks Reading Lock & Passive Events Respect Lock
  // =========================================================================

  it("unlocks reading lock and scrolls to bottom on explicit submit while passive updates honor lock", () => {
    // 1. User scrolled up reading history: passive streaming / heartbeat updates MUST NOT hijack scroll
    expect(
      shouldAutoFollowScroll({
        isRunning: true,
        hasLiveText: true,
        hasLiveThinking: true,
        hasOptimisticMsg: false,
        userAtBottom: false,
        userLockedReading: true,
      }),
    ).toBe(false);

    // 2. User explicitly submits a message / quick reply / live steer -> unlocks reading & pins to bottom
    const afterSubmit = resolveScrollStateOnUserSubmit();
    expect(afterSubmit).toEqual({
      userAtBottom: true,
      userLockedReading: false,
      showScrollBottomBtn: false,
      shouldScrollToBottom: true,
    });

    // Optimistic bubble & incoming streaming response now follow cleanly
    expect(
      shouldAutoFollowScroll({
        isRunning: false,
        hasLiveText: false,
        hasLiveThinking: false,
        hasOptimisticMsg: true,
        userAtBottom: afterSubmit.userAtBottom,
        userLockedReading: afterSubmit.userLockedReading,
      }),
    ).toBe(true);
    expect(
      shouldAutoFollowScroll({
        isRunning: true,
        hasLiveText: true,
        hasLiveThinking: false,
        hasOptimisticMsg: false,
        userAtBottom: afterSubmit.userAtBottom,
        userLockedReading: afterSubmit.userLockedReading,
      }),
    ).toBe(true);

    // 3. Scrolling back up right after submitting re-locks reading immediately
    const afterScrollUp = resolveScrollLockStateOnScroll({
      distanceFromBottom: 320,
      prevUserLockedReading: afterSubmit.userLockedReading,
      nowMs: 20_000,
      lastUserScrollIntentAtMs: 19_980,
    });
    expect(afterScrollUp).toEqual({ userAtBottom: false, userLockedReading: true });
    expect(
      shouldAutoFollowScroll({
        isRunning: true,
        hasLiveText: true,
        hasLiveThinking: true,
        hasOptimisticMsg: false,
        userAtBottom: afterScrollUp.userAtBottom,
        userLockedReading: afterScrollUp.userLockedReading,
      }),
    ).toBe(false);

    // 4. Verify wiring across useConversationActions, useConversationStream, and ConversationStage
    const actionsSrc = readFileSync(
      join(SRC_ROOT, "components", "conversation", "useConversationActions.ts"),
      "utf8",
    );
    const streamSrc = readFileSync(
      join(SRC_ROOT, "components", "conversation", "useConversationStream.ts"),
      "utf8",
    );
    const stageSrc = readFileSync(
      join(SRC_ROOT, "components", "ConversationStage.tsx"),
      "utf8",
    );

    // Both sendTurnPrompt (normal Send + handleQuickReply + rollback-resend) and live steer invoke onUserSubmittedMessage
    expect(actionsSrc).toMatch(/async function sendTurnPrompt[\s\S]{0,400}onUserSubmittedMessage\(\);/);
    expect(actionsSrc).toMatch(/if \(isRunning\) \{\s*onUserSubmittedMessage\(\);/);
    expect(streamSrc).toContain("new ResizeObserver(");
    expect(streamSrc).toContain("resolveResizeScrollAdjustment(");
    expect(streamSrc).toContain("resolveScrollStateOnUserSubmit()");
    expect(stageSrc).toContain("onUserSubmittedMessage: stream.onUserSubmittedMessage");
  });
});
