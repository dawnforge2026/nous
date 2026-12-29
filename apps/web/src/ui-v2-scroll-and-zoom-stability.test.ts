import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DurableEventRecord, NodeSummary, SessionSummary } from "./lib/api.js";
import type { ConversationTurn } from "./lib/chat-stream.js";
import {
  areActiveLinkContextsEqual,
  areMarkdownRendererPropsEqual,
  MARKDOWN_COMPONENTS,
  MarkdownRenderer,
} from "./components/MarkdownRenderer.js";
import { ConversationStage } from "./components/ConversationStage.js";
import { ConversationStreamList } from "./components/conversation/ConversationStreamList.js";
import { computeAnchorCompensationScrollTop } from "./components/conversation/useConversationStream.js";
import {
  areConversationTurnBlockPropsEqual,
  ConversationTurnBlock,
  type ConversationTurnBlockProps,
} from "./components/conversation/TurnBlock.js";
import {
  ALLOW_PINCH_ZOOM_SELECTOR,
  installGlobalPinchZoomGuard,
  isTargetInsidePinchZoomAllowed,
  shouldPreventPinchGestureEvent,
  shouldPreventPinchZoomWheelEvent,
} from "./hooks/useThemeAndViewport.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));
const REACT_MEMO_SYMBOL = Symbol.for("react.memo");

const SAMPLE_SESSION: SessionSummary = {
  id: "sess_scroll_stability",
  botId: "bot_1",
  nodeId: "node_1",
  title: "Scroll Stability Regression",
  provider: "mock-acp",
  model: "claude-sonnet-4",
  effort: "high",
  generation: 1,
  status: "idle",
  turnCount: 3,
  stepCount: 3,
  totalInputTokens: 1000,
  totalCachedTokens: 0,
  totalOutputTokens: 500,
  createdAt: 1_750_000_000_000,
  updatedAt: 1_750_000_020_000,
};

function makeTurn(turnIndex: number): ConversationTurn {
  return {
    turnIndex,
    userEvent: {
      eventId: `ev_u_${turnIndex}`,
      text: `Question ${turnIndex}`,
      permissionLevel: "L1",
      artifacts: [],
      createdAt: 1_750_000_000_000 + turnIndex * 1000,
    },
    childReports: [],
    steers: [],
    tools: [],
    failovers: [],
    acpExtensions: [],
    approvals: [],
    takeovers: [],
    decisions: [],
    delegations: [],
    assistantFinal: {
      eventId: `ev_a_${turnIndex}`,
      seq: turnIndex * 2,
      finalText: [
        `Answer ${turnIndex}`,
        "",
        "```ts",
        `const turn = ${turnIndex};`,
        "```",
        "",
        "| Key | Value |",
        "| --- | --- |",
        `| turn | ${turnIndex} |`,
      ].join("\n"),
      createdAt: 1_750_000_000_500 + turnIndex * 1000,
    },
  };
}

function makeTurnBlockProps(
  overrides: Partial<ConversationTurnBlockProps> = {},
): ConversationTurnBlockProps {
  const noop = () => {};
  const asyncNoop = async () => {};
  return {
    turn: makeTurn(1),
    turnEvents: [] as DurableEventRecord[],
    segmentSessionId: SAMPLE_SESSION.id,
    readOnly: false,
    isCurrentSegment: true,
    hubUrl: "http://127.0.0.1:8787",
    theme: "light",
    session: SAMPLE_SESSION,
    bot: null,
    bots: [],
    botById: new Map(),
    nodeById: new Map(),
    childSessionById: new Map(),
    activeStreamSessionId: SAMPLE_SESSION.id,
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
    onOpenInspector: noop,
    onOpenFile: noop,
    linkContext: {
      hubUrl: "http://127.0.0.1:8787",
      activeNodeId: "node_1",
      activeNodeName: "dev-box",
      isLocalNode: true,
    },
    onCopyText: asyncNoop,
    onQuickReply: asyncNoop,
    onResolveApproval: asyncNoop,
    onCancelTakeover: asyncNoop,
    onAnswerDecision: asyncNoop,
    onDismissDecision: asyncNoop,
    onInlineRollback: asyncNoop,
    onRollbackAndResend: asyncNoop,
    ...overrides,
  };
}

describe("@nous/web Scroll Stability, Zero Idle DOM Churn & Trackpad Pinch-Zoom Guard", () => {
  it("keeps MARKDOWN_COMPONENTS 100% constant across renders with zero inline ReactMarkdown component lambdas", () => {
    expect(Object.isFrozen(MARKDOWN_COMPONENTS)).toBe(true);
    expect(typeof MARKDOWN_COMPONENTS.pre).toBe("function");
    expect(typeof MARKDOWN_COMPONENTS.table).toBe("function");
    expect(typeof MARKDOWN_COMPONENTS.code).toBe("function");
    expect(typeof MARKDOWN_COMPONENTS.a).toBe("function");

    const source = readFileSync(join(SRC_ROOT, "components", "MarkdownRenderer.tsx"), "utf8");
    expect(source).toContain("components={MARKDOWN_COMPONENTS}");
    expect(source).not.toMatch(/components=\{\{\s*pre:/);

    // Rendering code block + table still produces full interactive wrappers
    const html = renderToStaticMarkup(
      createElement(MarkdownRenderer, {
        content: "```ts\nconst x = 1;\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |",
        eventId: "ev_stable_1",
        theme: "light",
        onFileClick: () => {},
      }),
    );
    expect(html).toContain("nous-codeblock");
    expect(html).toContain('data-testid="md-table-wrap"');
  });

  it("memoizes MarkdownRenderer, ConversationTurnBlock, ConversationStreamList, and ConversationStage and ignores heartbeat/unrelated churn", () => {
    expect((MarkdownRenderer as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_SYMBOL);
    expect((ConversationTurnBlock as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_SYMBOL);
    expect((ConversationStreamList as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_SYMBOL);
    expect((ConversationStage as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_SYMBOL);

    // MarkdownRenderer comparator treats value-equal linkContext objects as equal
    const onFile = () => {};
    expect(
      areMarkdownRendererPropsEqual(
        {
          content: "hello",
          eventId: "e1",
          streaming: false,
          theme: "dark",
          onFileClick: onFile,
          linkContext: { hubUrl: "http://h", activeNodeId: "n1", activeNodeName: "Box", isLocalNode: false },
        },
        {
          content: "hello",
          eventId: "e1",
          streaming: false,
          theme: "dark",
          onFileClick: onFile,
          linkContext: { hubUrl: "http://h", activeNodeId: "n1", activeNodeName: "Box", isLocalNode: false },
        },
      ),
    ).toBe(true);
    expect(
      areActiveLinkContextsEqual(
        { hubUrl: "http://h", activeNodeId: "n1", activeNodeName: "Box", isLocalNode: false },
        { hubUrl: "http://h", activeNodeId: "n2", activeNodeName: "Box", isLocalNode: false },
      ),
    ).toBe(false);

    // TurnBlock comparator skips re-renders on 10s node heartbeat nodeById replacement & unrelated copiedKey/flashedTurn
    const baseProps = makeTurnBlockProps();
    const heartbeatNode: NodeSummary = {
      id: "node_1",
      name: "dev-box",
      platform: "linux",
      arch: "x64",
      status: "online",
      lastHeartbeat: Date.now(),
      cpuLoadPct: 42,
      memoryUsedMb: 4096,
      capabilities: {
        acpProviders: [],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
    };
    const nextAfterHeartbeat: ConversationTurnBlockProps = {
      ...baseProps,
      nodeById: new Map([["node_1", heartbeatNode]]),
      copiedKey: `${SAMPLE_SESSION.id}_a_99`,
      flashedTurn: 99,
      linkContext: { ...baseProps.linkContext! },
    };
    expect(areConversationTurnBlockPropsEqual(baseProps, nextAfterHeartbeat)).toBe(true);

    // Genuine prop change on THIS turn (e.g., flashedTurn matches turnIndex) DOES trigger re-render
    expect(areConversationTurnBlockPropsEqual(baseProps, { ...baseProps, flashedTurn: 1 })).toBe(false);

    // useResolvedLinkContext memoizes strictly on primitive values (never raw `node` object reference)
    const linkPolicySrc = readFileSync(join(SRC_ROOT, "lib", "link-policy.ts"), "utf8");
    expect(linkPolicySrc).toContain("[hubUrl, activeNodeId, effectiveNodeName, isLocalNode]");
  });

  it("blocks trackpad pinch wheel (ctrlKey=true) and gesture* events globally while allowing opt-in [data-allow-pinch-zoom='true'] viewers", () => {
    const cockpitTarget = {
      closest: (_sel: string) => null,
    } as unknown as EventTarget;
    const lightboxChildTarget = {
      closest: (sel: string) => (sel === ALLOW_PINCH_ZOOM_SELECTOR ? ({} as Element) : null),
    } as unknown as EventTarget;
    const textNodeInsideLightbox = {
      parentElement: lightboxChildTarget,
    } as unknown as EventTarget;

    expect(isTargetInsidePinchZoomAllowed(cockpitTarget)).toBe(false);
    expect(isTargetInsidePinchZoomAllowed(lightboxChildTarget)).toBe(true);
    expect(isTargetInsidePinchZoomAllowed(textNodeInsideLightbox)).toBe(true);

    expect(shouldPreventPinchZoomWheelEvent({ ctrlKey: true, target: cockpitTarget })).toBe(true);
    expect(shouldPreventPinchZoomWheelEvent({ ctrlKey: false, target: cockpitTarget })).toBe(false);
    expect(shouldPreventPinchZoomWheelEvent({ ctrlKey: true, target: lightboxChildTarget })).toBe(false);

    expect(shouldPreventPinchGestureEvent({ target: cockpitTarget })).toBe(true);
    expect(shouldPreventPinchGestureEvent({ target: lightboxChildTarget })).toBe(false);

    // Verify installGlobalPinchZoomGuard wires non-passive listeners & cleans up cleanly
    const listeners = new Map<string, { fn: EventListener; options?: AddEventListenerOptions | boolean }>();
    const fakeWin = {
      addEventListener: (
        type: string,
        fn: EventListenerOrEventListenerObject,
        options?: AddEventListenerOptions | boolean,
      ) => {
        listeners.set(type, { fn: fn as EventListener, options });
      },
      removeEventListener: (type: string) => {
        listeners.delete(type);
      },
    } as unknown as Pick<Window, "addEventListener" | "removeEventListener">;

    const dispose = installGlobalPinchZoomGuard(fakeWin);
    expect([...listeners.keys()].sort()).toEqual(["gesturechange", "gestureend", "gesturestart", "wheel"]);
    expect(listeners.get("wheel")?.options).toEqual({ passive: false });
    expect(listeners.get("gesturestart")?.options).toEqual({ passive: false });

    // Pinch wheel on normal cockpit -> prevented
    let prevented = false;
    listeners.get("wheel")!.fn({
      ctrlKey: true,
      target: cockpitTarget,
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as Event);
    expect(prevented).toBe(true);

    // Normal scroll wheel (ctrlKey=false) -> NOT prevented
    prevented = false;
    listeners.get("wheel")!.fn({
      ctrlKey: false,
      target: cockpitTarget,
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as Event);
    expect(prevented).toBe(false);

    // Pinch wheel inside [data-allow-pinch-zoom="true"] -> NOT prevented
    prevented = false;
    listeners.get("wheel")!.fn({
      ctrlKey: true,
      target: lightboxChildTarget,
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as Event);
    expect(prevented).toBe(false);

    // gesturestart on normal cockpit -> prevented; inside lightbox -> allowed
    prevented = false;
    listeners.get("gesturestart")!.fn({
      target: cockpitTarget,
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as Event);
    expect(prevented).toBe(true);

    prevented = false;
    listeners.get("gesturestart")!.fn({
      target: lightboxChildTarget,
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as Event);
    expect(prevented).toBe(false);

    dispose();
    expect(listeners.size).toBe(0);

    // Verify CSS root touch-action & ArtifactGallery lightbox opt-in attribute
    const css = readFileSync(join(SRC_ROOT, "styles", "index.css"), "utf8");
    expect(css).toContain("touch-action: pan-x pan-y;");
    expect(css).toContain('[data-allow-pinch-zoom="true"]');

    const gallerySrc = readFileSync(
      join(SRC_ROOT, "components", "conversation", "ArtifactGallery.tsx"),
      "utf8",
    );
    expect(gallerySrc).toContain('data-allow-pinch-zoom="true"');
  });

  it("computes horizontal-reflow & selection-anchor scroll compensation cleanly while preserving overflow-anchor: none", () => {
    expect(
      computeAnchorCompensationScrollTop({
        currentTopRelativeToContainer: 440,
        targetOffsetPx: 200,
        containerClientHeight: 700,
        currentScrollTop: 500,
        maxScrollTop: 2000,
        clampToComfortBand: false,
      }),
    ).toBe(740);

    expect(
      computeAnchorCompensationScrollTop({
        currentTopRelativeToContainer: 620,
        targetOffsetPx: 300,
        containerClientHeight: 800,
        currentScrollTop: 900,
        maxScrollTop: 3000,
        clampToComfortBand: true,
      }),
    ).toBe(1220);

    expect(
      computeAnchorCompensationScrollTop({
        currentTopRelativeToContainer: 780,
        targetOffsetPx: 760,
        containerClientHeight: 800,
        currentScrollTop: 1000,
        maxScrollTop: 3000,
        clampToComfortBand: true,
      }),
    ).toBe(1180);

    const css = readFileSync(join(SRC_ROOT, "styles", "conversation-v2.css"), "utf8");
    expect(css).toContain("overflow-anchor: none");

    const sidechatSrc = readFileSync(
      join(SRC_ROOT, "components", "inspector", "InspectorSidechatPane.tsx"),
      "utf8",
    );
    expect(sidechatSrc).toContain("focus({ preventScroll: true })");
  });
});
