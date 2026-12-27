import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "../../lib/api.js";
import type { ConversationTurn, ToolExecutionStep } from "../../lib/chat-stream.js";
import { formatShortcut } from "../../lib/platform.js";
import { buildShortcutGroups } from "../ui/ShortcutCheatSheetModal.js";
import {
  buildOutlineTurnEntries,
  computeOutlineCounts,
  ConversationOutlinePopover,
  ConversationOutlineQuickJumpBar,
  ConversationOutlineTurnRow,
  filterOutlineTurnEntries,
  hasBlockingModalForOutline,
  shouldToggleOutlineShortcut,
} from "./ConversationOutlinePopover.js";
import { ConversationTurnBlock } from "./TurnBlock.js";

function makeTool(idx: number, isError = false): ToolExecutionStep {
  return {
    id: `tool_${idx}`,
    callId: `call_${idx}`,
    name: "read_file",
    label: `Tool #${idx}`,
    detail: `apps/web/src/file_${idx}.ts`,
    category: "read",
    input: {},
    status: isError ? "error" : "done",
    isError,
    durationMs: 45,
  };
}

function makeTurn(
  turnIndex: number,
  userText: string,
  opts: {
    assistantText?: string;
    toolCount?: number;
    errorMessage?: string;
    cancelled?: boolean;
    withCheckpoint?: boolean;
  } = {},
): ConversationTurn {
  const baseTs = 1_750_000_000_000 + turnIndex * 60_000;
  return {
    turnIndex,
    userEvent: {
      eventId: `ev_u_${turnIndex}`,
      text: userText,
      permissionLevel: "L1",
      artifacts: [],
      createdAt: baseTs,
    },
    childReports: [],
    steers: [],
    tools: Array.from({ length: opts.toolCount ?? 0 }, (_, i) => makeTool(i + 1)),
    failovers: [],
    acpExtensions: [],
    approvals: [],
    takeovers: [],
    decisions: [],
    delegations: [],
    ...(opts.withCheckpoint
      ? {
          checkpoint: {
            turnIndex,
            refName: `refs/nous/cp/${turnIndex}`,
            commitOid: "abcdef1234567890",
            filesChanged: 3,
            additions: 42,
            deletions: 7,
          },
        }
      : {}),
    ...(opts.errorMessage
      ? {
          error: {
            eventId: `ev_err_${turnIndex}`,
            code: "TOOL_FAILED",
            message: opts.errorMessage,
          },
        }
      : opts.cancelled
        ? {
            cancelled: true,
          }
        : {
            assistantFinal: {
              eventId: `ev_a_${turnIndex}`,
              seq: turnIndex * 2,
              finalText: opts.assistantText ?? `Completed turn ${turnIndex}.`,
              createdAt: baseTs + 5_000,
            },
          }),
  };
}

/**
 * Recursively locates a React element matching `predicate` inside a rendered React element tree.
 */
function findReactElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findReactElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return null;
  if (predicate(node)) return node;
  return findReactElement(node.props.children as ReactNode, predicate);
}

const SAMPLE_TURNS: ConversationTurn[] = [
  makeTurn(1, "Design the architecture for Turn Outline Navigator", {
    assistantText: "We will store bookmarks in localStorage with LRU cleanup.",
    toolCount: 2,
    withCheckpoint: true,
  }),
  makeTurn(2, "Fix broken typecheck in ConversationHeader", {
    errorMessage: "TS2322: Property outlineTurns does not exist",
    toolCount: 6,
  }),
  makeTurn(3, "Implement dark mode token polish", {
    assistantText: "Updated amber star highlight tokens for Obsidian Dark.",
  }),
  makeTurn(4, "Run Playwright verification on Split View", {
    assistantText: "Running now...",
    toolCount: 1,
  }),
];

describe("ConversationOutlinePopover & Per-Turn Starred Bookmarks", () => {
  it("builds chronological entries, computes counts, and filters by All / Starred / Errors / Tools / Search query", () => {
    const bookmarks = new Set<number>([1, 3]);
    const entries = buildOutlineTurnEntries(SAMPLE_TURNS, bookmarks, 4);
    expect(entries).toHaveLength(4);

    expect(entries[0]).toMatchObject({
      turnIndex: 1,
      status: "ok",
      toolCount: 2,
      hasCheckpoint: true,
      checkpointFilesChanged: 3,
      isBookmarked: true,
    });
    expect(entries[1]).toMatchObject({
      turnIndex: 2,
      status: "error",
      toolCount: 6,
      isBookmarked: false,
    });
    expect(entries[3]).toMatchObject({
      turnIndex: 4,
      status: "running",
      toolCount: 1,
      isBookmarked: false,
    });

    const counts = computeOutlineCounts(entries);
    expect(counts).toEqual({
      total: 4,
      starred: 2,
      errors: 1,
      withTools: 3,
      latestErrorTurnIndex: 2,
      firstTurnIndex: 1,
      lastTurnIndex: 4,
    });

    // Quick filter pills
    expect(filterOutlineTurnEntries(entries, "all", "").map((e) => e.turnIndex)).toEqual([1, 2, 3, 4]);
    expect(filterOutlineTurnEntries(entries, "starred", "").map((e) => e.turnIndex)).toEqual([1, 3]);
    expect(filterOutlineTurnEntries(entries, "errors", "").map((e) => e.turnIndex)).toEqual([2]);
    expect(filterOutlineTurnEntries(entries, "tools", "").map((e) => e.turnIndex)).toEqual([1, 2, 4]);

    // Search query combines with active filter mode (matches user prompt, assistant text, error message, or #N)
    expect(filterOutlineTurnEntries(entries, "all", "obsidian").map((e) => e.turnIndex)).toEqual([3]);
    expect(filterOutlineTurnEntries(entries, "all", "TS2322").map((e) => e.turnIndex)).toEqual([2]);
    expect(filterOutlineTurnEntries(entries, "starred", "architecture").map((e) => e.turnIndex)).toEqual([1]);
    expect(filterOutlineTurnEntries(entries, "starred", "TS2322")).toEqual([]);
  });

  it("renders trigger badge, filter pills, tool/checkpoint chips, error jump bar, and star states in markup", () => {
    const bookmarks = new Set<number>([1]);
    const html = renderToStaticMarkup(
      createElement(ConversationOutlinePopover, {
        turns: SAMPLE_TURNS,
        bookmarkedTurns: bookmarks,
        runningTurnIndex: 4,
        open: true,
        renderInlineForTest: true,
        onJumpToTurn: () => undefined,
        onToggleBookmark: () => undefined,
      }),
    );

    // Trigger button with turn count + starred badge
    expect(html).toContain('data-testid="conversation-outline-btn"');
    expect(html).toContain('data-turn-count="4"');
    expect(html).toContain('data-starred-count="1"');
    expect(html).toContain('data-testid="conversation-outline-starred-badge"');
    expect(html).toContain("★1");

    // Popover & filter pills
    expect(html).toContain('data-testid="conversation-outline-popover"');
    expect(html).toContain("全部轮次 (4)");
    expect(html).toContain("星标 (1)");
    expect(html).toContain("异常 (1)");
    expect(html).toContain("含工具 (3)");
    expect(html).toContain('placeholder="筛选轮次内容..."');

    // Quick jump bar includes latest error + top/bottom
    expect(html).toContain('data-testid="outline-jump-latest-error"');
    expect(html).toContain("跳至最新异常");
    expect(html).toContain('data-testid="outline-jump-top"');
    expect(html).toContain('data-testid="outline-jump-bottom"');

    // Chronological turn rows with tool chip, checkpoint chip, status dots, and starred state
    expect(html).toContain('data-testid="outline-turn-row-1"');
    expect(html).toContain('data-testid="outline-turn-row-2"');
    expect(html).toContain('data-testid="outline-turn-row-3"');
    expect(html).toContain('data-testid="outline-turn-row-4"');
    expect(html).toContain("6 工具");
    expect(html).toContain('data-testid="outline-turn-checkpoint-1"');
    expect(html).toContain('data-testid="outline-turn-star-btn-1"');
    expect(html).toContain('data-bookmarked="true"');
    expect(html).toContain("nous-outline-status-ok");
    expect(html).toContain("nous-outline-status-error");
    expect(html).toContain("nous-outline-status-running");

    // When zero bookmarks exist, starred badge is hidden on trigger
    const noStarHtml = renderToStaticMarkup(
      createElement(ConversationOutlinePopover, {
        turns: SAMPLE_TURNS,
        bookmarkedTurns: new Set<number>(),
        open: false,
        renderInlineForTest: true,
        onJumpToTurn: () => undefined,
        onToggleBookmark: () => undefined,
      }),
    );
    expect(noStarHtml).not.toContain('data-testid="conversation-outline-starred-badge"');
  });

  it("renders filtered views and triggers exact jump & bookmark callbacks on click", () => {
    const bookmarks = new Set<number>([1]);
    const entries = buildOutlineTurnEntries(SAMPLE_TURNS, bookmarks, 4);
    const counts = computeOutlineCounts(entries);

    // Starred-only filter hides non-starred turns
    const starredOnlyHtml = renderToStaticMarkup(
      createElement(ConversationOutlinePopover, {
        turns: SAMPLE_TURNS,
        bookmarkedTurns: bookmarks,
        open: true,
        initialFilterMode: "starred",
        renderInlineForTest: true,
        onJumpToTurn: () => undefined,
        onToggleBookmark: () => undefined,
      }),
    );
    expect(starredOnlyHtml).toContain('data-testid="outline-turn-row-1"');
    expect(starredOnlyHtml).not.toContain('data-testid="outline-turn-row-2"');
    expect(starredOnlyHtml).not.toContain('data-testid="outline-turn-row-3"');

    // Interactive callback verification on ConversationOutlineTurnRow & ConversationOutlineQuickJumpBar
    const onJumpToTurn = vi.fn();
    const onJumpToEdge = vi.fn();
    const onToggleBookmark = vi.fn();

    const rowTree = ConversationOutlineTurnRow({
      entry: entries[1]!,
      onJump: onJumpToTurn,
      onToggleBookmark,
    });
    const jumpBtn = findReactElement(
      rowTree,
      (el) => el.props["data-testid"] === "outline-turn-jump-btn-2",
    );
    const starBtn = findReactElement(
      rowTree,
      (el) => el.props["data-testid"] === "outline-turn-star-btn-2",
    );
    expect(jumpBtn).not.toBeNull();
    expect(starBtn).not.toBeNull();

    // Clicking star toggles bookmark & stops propagation without jumping
    const stopPropagation = vi.fn();
    (starBtn!.props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onToggleBookmark).toHaveBeenCalledWith(2);
    expect(onJumpToTurn).not.toHaveBeenCalled();

    // Clicking turn row jumps directly to exact turnIndex
    (jumpBtn!.props.onClick as () => void)();
    expect(onJumpToTurn).toHaveBeenCalledWith(2);

    // Quick jump bar triggers latest error turnIndex and top/bottom edge jumps
    const jumpBarTree = ConversationOutlineQuickJumpBar({
      counts,
      onJumpToTurn,
      onJumpToEdge,
    });
    const errJumpBtn = findReactElement(
      jumpBarTree,
      (el) => el.props["data-testid"] === "outline-jump-latest-error",
    );
    const topJumpBtn = findReactElement(
      jumpBarTree,
      (el) => el.props["data-testid"] === "outline-jump-top",
    );
    const bottomJumpBtn = findReactElement(
      jumpBarTree,
      (el) => el.props["data-testid"] === "outline-jump-bottom",
    );
    expect(errJumpBtn).not.toBeNull();
    expect(topJumpBtn).not.toBeNull();
    expect(bottomJumpBtn).not.toBeNull();

    onJumpToTurn.mockClear();
    (errJumpBtn!.props.onClick as () => void)();
    expect(onJumpToTurn).toHaveBeenCalledWith(2);
    (topJumpBtn!.props.onClick as () => void)();
    expect(onJumpToEdge).toHaveBeenCalledWith("top");
    (bottomJumpBtn!.props.onClick as () => void)();
    expect(onJumpToEdge).toHaveBeenCalledWith("bottom");

    // Verify search filter hides non-matching turns
    const searchFilteredHtml = renderToStaticMarkup(
      createElement(ConversationOutlinePopover, {
        turns: SAMPLE_TURNS,
        bookmarkedTurns: bookmarks,
        open: true,
        initialSearchQuery: "TS2322",
        renderInlineForTest: true,
        onJumpToTurn,
        onToggleBookmark,
      }),
    );
    expect(searchFilteredHtml).toContain('data-testid="outline-turn-row-2"');
    expect(searchFilteredHtml).not.toContain('data-testid="outline-turn-row-1"');
    expect(searchFilteredHtml).not.toContain('data-testid="outline-turn-row-3"');

    // Verify TurnBlock renders turn-bookmark-btn-{N} and data-outline-flash="true"
    const session: SessionSummary = {
      id: "sess_outline_test",
      botId: "bot_1",
      nodeId: "node_1",
      title: "Outline Test",
      provider: "mock-acp",
      model: "claude-sonnet-4",
      effort: "high",
      generation: 1,
      status: "idle",
      turnCount: 4,
      stepCount: 8,
      totalInputTokens: 1000,
      totalCachedTokens: 200,
      totalOutputTokens: 400,
      createdAt: 1_750_000_000_000,
      updatedAt: 1_750_000_100_000,
    };

    const turnHtml = renderToStaticMarkup(
      createElement(ConversationTurnBlock, {
        turn: SAMPLE_TURNS[0]!,
        turnEvents: [],
        segmentSessionId: session.id,
        readOnly: false,
        isCurrentSegment: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        session,
        bot: null,
        bots: [],
        botById: new Map(),
        nodeById: new Map(),
        childSessionById: new Map(),
        activeStreamSessionId: session.id,
        flashedTurn: null,
        outlineFlashedTurn: 1,
        isBookmarked: true,
        onToggleBookmark,
        liveAttachesToLastTurn: false,
        lastTurnIndex: 4,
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
      }),
    );

    expect(turnHtml).toContain('data-testid="turn-bookmark-btn-1"');
    expect(turnHtml).toContain('data-bookmarked="true"');
    expect(turnHtml).toContain('aria-pressed="true"');
    expect(turnHtml).toContain('data-outline-flash="true"');
    expect(turnHtml).toContain("nous-turn-outline-flash");
  });

  it("enforces Cmd/Ctrl+Shift+O scoped strictly to focused pane in Split View and documents it in ShortcutCheatSheetModal", () => {
    // Focused pane: Cmd+Shift+O (macOS) & Ctrl+Shift+O (Win/Linux) both trigger
    expect(
      shouldToggleOutlineShortcut(
        { key: "O", metaKey: true, shiftKey: true },
        { paneFocused: true },
      ),
    ).toBe(true);
    expect(
      shouldToggleOutlineShortcut(
        { key: "o", ctrlKey: true, shiftKey: true },
        { paneFocused: true },
      ),
    ).toBe(true);

    // Unfocused pane in Split View MUST NOT toggle
    expect(
      shouldToggleOutlineShortcut(
        { key: "O", metaKey: true, shiftKey: true },
        { paneFocused: false },
      ),
    ).toBe(false);
    expect(
      shouldToggleOutlineShortcut(
        { key: "o", ctrlKey: true, shiftKey: true },
        { paneFocused: false },
      ),
    ).toBe(false);

    // Guards against missing Shift, Alt modifier, IME composition, or blocking modal
    expect(
      shouldToggleOutlineShortcut(
        { key: "o", metaKey: true, shiftKey: false },
        { paneFocused: true },
      ),
    ).toBe(false);
    expect(
      shouldToggleOutlineShortcut(
        { key: "o", metaKey: true, shiftKey: true, altKey: true },
        { paneFocused: true },
      ),
    ).toBe(false);
    expect(
      shouldToggleOutlineShortcut(
        { key: "o", metaKey: true, shiftKey: true, isComposing: true },
        { paneFocused: true },
      ),
    ).toBe(false);
    expect(
      shouldToggleOutlineShortcut(
        { key: "o", metaKey: true, shiftKey: true, keyCode: 229 },
        { paneFocused: true },
      ),
    ).toBe(false);
    expect(
      shouldToggleOutlineShortcut(
        { key: "o", metaKey: true, shiftKey: true },
        { paneFocused: true, hasBlockingModal: true },
      ),
    ).toBe(false);

    // Regression (DEF-1): Radix Popover renders Content with role="dialog" data-state="open".
    // The Outline popover itself MUST NOT count as a blocking modal, so Cmd/Ctrl+Shift+O toggles closed.
    const outlineDialogEl = {
      classList: { contains: (cls: string) => cls === "nous-outline-popover" },
      querySelector: (sel: string) =>
        sel === '[data-testid="conversation-outline-popover"]' ? {} : null,
    };
    const outlineByChildOnlyEl = {
      classList: { contains: () => false },
      querySelector: (sel: string) =>
        sel === '[data-testid="conversation-outline-popover"]' ? {} : null,
    };
    const forkModalEl = {
      classList: { contains: () => false },
      querySelector: () => null,
    };
    expect(
      hasBlockingModalForOutline({
        querySelectorAll: () => [outlineDialogEl] as unknown as NodeListOf<Element>,
      }),
    ).toBe(false);
    expect(
      hasBlockingModalForOutline({
        querySelectorAll: () => [outlineByChildOnlyEl] as unknown as NodeListOf<Element>,
      }),
    ).toBe(false);
    expect(
      hasBlockingModalForOutline({
        querySelectorAll: () => [outlineDialogEl, forkModalEl] as unknown as NodeListOf<Element>,
      }),
    ).toBe(true);
    expect(
      shouldToggleOutlineShortcut(
        { key: "o", ctrlKey: true, shiftKey: true },
        {
          paneFocused: true,
          hasBlockingModal: hasBlockingModalForOutline({
            querySelectorAll: () => [outlineDialogEl] as unknown as NodeListOf<Element>,
          }),
        },
      ),
    ).toBe(true);

    // Documented in ShortcutCheatSheetModal under Conversation group
    const macGroups = buildShortcutGroups(true);
    const winGroups = buildShortcutGroups(false);
    const macConv = macGroups.find((g) => g.id === "conversation");
    const winConv = winGroups.find((g) => g.id === "conversation");
    expect(macConv?.items.some((i) => i.keys.includes(formatShortcut("O", { shift: true, isMac: true })))).toBe(true);
    expect(winConv?.items.some((i) => i.keys.includes(formatShortcut("O", { shift: true, isMac: false })))).toBe(true);
  });
});
