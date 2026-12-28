import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderSlashCommand, SessionSummary } from "./lib/api.js";
import {
  COMPOSER_SEND_SHORTCUT_CHANGED_EVENT,
  resolveComposerSendShortcutFromEvent,
} from "./lib/ime.js";
import {
  buildSandboxedVisualSrcDoc,
  INLINE_VISUAL_SANDBOX,
} from "./lib/inline-visuals.js";
import { createLiveStreamStore } from "./lib/live-stream-store.js";
import {
  clearInspectorPaneStates,
  getInspectorPaneState,
  patchInspectorPaneState,
} from "./lib/ui-prefs.js";
import { ConversationComposer } from "./components/conversation/ConversationComposer.js";
import { shouldReloadConversationEvents } from "./components/conversation/helpers.js";
import {
  resolveDirectTypedNativeSlashCommand,
  shouldAutoFocusComposer,
} from "./components/conversation/useConversationActions.js";
import { shouldClearCompactingOnLifecycleChange } from "./components/conversation/useSessionNativeCapabilities.js";
import {
  parseOpenInspectorTabDetail,
  resolveOpenInspectorTabAction,
} from "./hooks/useAppShellEvents.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function readSrc(relPath: string): string {
  return readFileSync(join(SRC_ROOT, relPath), "utf8");
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_primary",
    botId: "bot_1",
    nodeId: "node_1",
    title: "Primary Session",
    provider: "claude-code",
    model: "claude-sonnet-4",
    effort: "medium",
    generation: 1,
    status: "idle",
    turnCount: 1,
    totalInputTokens: 1000,
    totalCachedTokens: 500,
    totalOutputTokens: 200,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_010_000,
    ...overrides,
  };
}

function hexToRelativeLuminance(hex: string): number {
  const clean = hex.replace(/^#/, "");
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(hex1: string, hex2: string): number {
  const l1 = hexToRelativeLuminance(hex1);
  const l2 = hexToRelativeLuminance(hex2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("Web Cockpit P0/P1/P2 Hardening Regressions", () => {
  beforeEach(() => {
    clearInspectorPaneStates();
  });

  // -------------------------------------------------------------------------
  // Defect 1 [P0]: Split View & Race Arena Secondary Pane Durable WS Events
  // -------------------------------------------------------------------------
  describe("P0-1: per-session durable event ticks in LiveStreamStore & reload guard", () => {
    it("notifies both primary and secondary Split View panes independently without notifying unrelated sessions", () => {
      const store = createLiveStreamStore();
      const listenerA = vi.fn();
      const listenerB = vi.fn();
      const listenerC = vi.fn();

      const unsubA = store.subscribeSession("sess_a", listenerA);
      const unsubB = store.subscribeSession("sess_b", listenerB);
      const unsubC = store.subscribeSession("sess_c", listenerC);

      store.bumpDurableEventTicks(["sess_a", "sess_b", "sess_a"]);

      expect(listenerA).toHaveBeenCalledTimes(1);
      expect(listenerB).toHaveBeenCalledTimes(1);
      expect(listenerC).toHaveBeenCalledTimes(0);
      expect(store.getSessionSnapshot("sess_a").durableEventTick).toBe(1);
      expect(store.getSessionSnapshot("sess_b").durableEventTick).toBe(1);
      expect(store.getSessionSnapshot("sess_c").durableEventTick).toBe(0);

      store.bumpDurableEventTick("sess_b");
      expect(store.getSessionSnapshot("sess_b").durableEventTick).toBe(2);
      expect(listenerA).toHaveBeenCalledTimes(1);
      expect(listenerB).toHaveBeenCalledTimes(2);

      // Pruning removes unknown sessions while preserving known sessions
      store.pruneForSessions([makeSession({ id: "sess_a" })]);
      expect(store.getSessionSnapshot("sess_a").durableEventTick).toBe(1);
      expect(store.getSessionSnapshot("sess_b").durableEventTick).toBe(0);

      store.clearAll();
      expect(store.getSessionSnapshot("sess_a").durableEventTick).toBe(0);

      unsubA();
      unsubB();
      unsubC();
    });

    it("triggers reload for secondary pane when its own sessionEventTickChanged is true even if global lastEventSessionId belongs to primary pane", () => {
      expect(
        shouldReloadConversationEvents({
          targetChanged: false,
          eventTickChanged: true,
          sessionEventTickChanged: true,
          reconnectTickChanged: false,
          activeStreamSessionId: "sess_b",
          lastEventSessionId: "sess_a",
        }),
      ).toBe(true);

      // Unrelated session C with neither tick changed still skips reload
      expect(
        shouldReloadConversationEvents({
          targetChanged: false,
          eventTickChanged: true,
          sessionEventTickChanged: false,
          reconnectTickChanged: false,
          activeStreamSessionId: "sess_c",
          lastEventSessionId: "sess_a",
        }),
      ).toBe(false);
    });

    it("wires bumpDurableEventTicks into useHubWebSocket durableRefresh batch flush", () => {
      const wsSrc = readSrc("hooks/useHubWebSocket.ts");
      expect(wsSrc).toContain("liveStreamStore.bumpDurableEventTicks(pendingEventSessionIds)");
      expect(wsSrc).toContain("liveStreamStore.bumpDurableEventTick(sessionId)");
    });
  });

  // -------------------------------------------------------------------------
  // Defect 2 [P0]: Native /compact UI Infinite Spinner Unlock
  // -------------------------------------------------------------------------
  describe("P0-2: native /compact lifecycle reset", () => {
    it("clears compacting when turn terminates without compaction_update(completed) or on reconnect while idle", () => {
      // Turn terminated cleanly/error/cancel -> MUST clear
      expect(
        shouldClearCompactingOnLifecycleChange({
          compacting: true,
          prevRunning: true,
          isRunning: false,
          reconnectTickChanged: false,
        }),
      ).toBe(true);

      // WS reconnected while session is no longer running -> MUST clear
      expect(
        shouldClearCompactingOnLifecycleChange({
          compacting: true,
          prevRunning: false,
          isRunning: false,
          reconnectTickChanged: true,
        }),
      ).toBe(true);

      // Still running -> keep compacting spinner visible
      expect(
        shouldClearCompactingOnLifecycleChange({
          compacting: true,
          prevRunning: true,
          isRunning: true,
          reconnectTickChanged: true,
        }),
      ).toBe(false);

      // Optimistic pre-turn window right after clicking /compact -> keep spinner
      expect(
        shouldClearCompactingOnLifecycleChange({
          compacting: true,
          prevRunning: false,
          isRunning: false,
          reconnectTickChanged: false,
        }),
      ).toBe(false);

      // Not compacting -> no-op
      expect(
        shouldClearCompactingOnLifecycleChange({
          compacting: false,
          prevRunning: true,
          isRunning: false,
          reconnectTickChanged: true,
        }),
      ).toBe(false);
    });

    it("distinguishes client-requested compaction state and resets on turn end, terminal WS frame, or reconnectTick", () => {
      const src = readSrc("components/conversation/useSessionNativeCapabilities.ts");
      expect(src).toContain('setCompactionStatus("requested")');
      expect(src).toContain("shouldClearCompactingOnLifecycleChange");
      expect(src).toContain('st === "turn_terminated"');
      expect(src).toContain("setCompactionStatus(null)");
      const wsSrc = readSrc("hooks/useHubWebSocket.ts");
      expect(wsSrc).toContain('status: "turn_terminated"');
      const stageSrc = readSrc("components/ConversationStage.tsx");
      expect(stageSrc).toContain("reconnectTick,");
    });
  });

  // -------------------------------------------------------------------------
  // Defect 3 [P0]: Cross-Session State Poisoning Across All 5 RightInspector Panes
  // -------------------------------------------------------------------------
  describe("P0-3: RightInspector cross-session state isolation & hydration guards", () => {
    it("isolates per-session pane prefs cleanly in ui-prefs store", () => {
      patchInspectorPaneState("sess_a", {
        lastPreviewSubTab: "web",
        visitedDiff: true,
        diffMode: "checkpoint",
        openFilePath: "src/a.ts",
        filesExpandedDirs: { src: true },
        webPreviewHistory: { entries: ["https://a.example.com/"], index: 0 },
        sidechatActiveTabId: "side_a_1",
        sidechatShowDraftTab: false,
      });
      patchInspectorPaneState("sess_b", {
        lastPreviewSubTab: "files",
        visitedFiles: true,
        diffMode: "working_tree",
        openFilePath: "src/b.ts",
        filesExpandedDirs: { docs: true },
        webPreviewHistory: { entries: ["https://b.example.com/"], index: 0 },
        sidechatActiveTabId: "side_b_1",
        sidechatShowDraftTab: true,
      });

      expect(getInspectorPaneState("sess_a")?.webPreviewHistory?.entries).toEqual([
        "https://a.example.com/",
      ]);
      expect(getInspectorPaneState("sess_b")?.webPreviewHistory?.entries).toEqual([
        "https://b.example.com/",
      ]);
      expect(getInspectorPaneState("sess_a")?.sidechatActiveTabId).toBe("side_a_1");
      expect(getInspectorPaneState("sess_b")?.sidechatActiveTabId).toBe("side_b_1");
      expect(getInspectorPaneState("sess_a")?.openFilePath).toBe("src/a.ts");
      expect(getInspectorPaneState("sess_b")?.openFilePath).toBe("src/b.ts");
    });

    it("guards persistence until hydrated in all 5 RightInspector panes and re-hydrates WebPreview history", () => {
      const rightInspectorSrc = readSrc("components/RightInspector.tsx");
      expect(rightInspectorSrc).toContain("useRightInspectorPanePrefs(");
      const rightPrefsSrc = readSrc("components/inspector/useRightInspectorPanePrefs.ts");
      expect(rightPrefsSrc).toContain("if (hydratedSessionId !== sessionId) return;");

      const sidechatSrc = readSrc("components/inspector/InspectorSidechatPane.tsx");
      expect(sidechatSrc).toContain("hydratedParentSessionId !== parentSessionId");
      expect(sidechatSrc).toContain("loadedSidechatsSessionId !== parentSessionId");

      const webPreviewSrc = readSrc("components/inspector/InspectorWebPreviewPane.tsx");
      expect(webPreviewSrc).toContain("if (hydratedSessionId === sessionId) return;");
      expect(webPreviewSrc).toContain("if (hydratedSessionId !== sessionId) return;");

      const diffSrc = readSrc("components/inspector/InspectorDiffPane.tsx");
      expect(diffSrc).toContain("if (hydratedDiffSessionId !== currentDiffSessionId) return;");

      const filesSrc = readSrc("components/inspector/InspectorFilesPane.tsx");
      expect(filesSrc).toContain("if (hydratedFilesSessionId !== currentFilesSessionId) return;");
      expect(filesSrc).toContain("selectedFilePathRef.current = null;");
    });
  });

  // -------------------------------------------------------------------------
  // Defect 4 [P0]: Main Composer & SideChat Send Failure Preservation
  // -------------------------------------------------------------------------
  describe("P0-4: composer & SideChat preserve attachments, citations, and text on send failure", () => {
    it("defers blob revocation until sendTurnPrompt succeeds and restores attachments on failure", () => {
      const actionsSrc = readSrc("components/conversation/useConversationActions.ts");
      expect(actionsSrc).toContain("const snapshotAttachments = [...currentAttachments];");
      expect(actionsSrc).toContain("clearAllAttachments({ revokeUrls: false });");
      expect(actionsSrc).toContain("clearSessionComposerDraft(targetSessionId, { revokeUrls: false });");
      expect(actionsSrc).toContain("revokeUnusedAttachmentUrls(snapshotAttachments);");
      expect(actionsSrc).toContain("setAttachments(snapshotAttachments);");
    });

    it("snapshots and restores SideChat inputText, citations, and previous status on failure", () => {
      const sidechatSrc = readSrc("components/inspector/InspectorSidechatPane.tsx");
      expect(sidechatSrc).toContain("const snapshotInputText = inputText;");
      expect(sidechatSrc).toContain("const snapshotCitations = citations;");
      expect(sidechatSrc).toContain("setInputText(snapshotInputText);");
      expect(sidechatSrc).toContain("setCitations(snapshotCitations);");
      expect(sidechatSrc).toContain("status: revertStatus");
    });
  });

  // -------------------------------------------------------------------------
  // Defect 5 [P1]: SideChat Live Tool Calls
  // -------------------------------------------------------------------------
  describe("P1-5: SideChat handles tool_call & tool_result WS events", () => {
    it("refreshes SideChat events immediately on tool_call and tool_result frames", () => {
      const sidechatSrc = readSrc("components/inspector/InspectorSidechatPane.tsx");
      expect(sidechatSrc).toContain('detail.kind === "tool_call"');
      expect(sidechatSrc).toContain('detail.kind === "tool_result"');
    });
  });

  // -------------------------------------------------------------------------
  // Defect 6 [P1]: Split View SideChat Routing
  // -------------------------------------------------------------------------
  describe("P1-6: Split View SideChat routing and toggle semantics", () => {
    it("parses sessionId from both top-level detail and nested ctx", () => {
      expect(
        parseOpenInspectorTabDetail({
          tab: "sidechat",
          toggle: true,
          ctx: { sessionId: "sess_b" },
        }),
      ).toEqual({
        tab: "sidechat",
        toggle: true,
        ctx: { sessionId: "sess_b" },
      });

      expect(
        parseOpenInspectorTabDetail({
          tab: "sidechat",
          toggle: false,
          sessionId: "sess_b",
        }),
      ).toEqual({
        tab: "sidechat",
        toggle: false,
        ctx: { sessionId: "sess_b" },
      });
    });

    it("switches Inspector to Pane B instead of closing when clicking Pane B SideChat toggle while Pane A is inspected", () => {
      const parsedB = parseOpenInspectorTabDetail({
        tab: "sidechat",
        toggle: true,
        ctx: { sessionId: "sess_b" },
      })!;

      // Currently inspecting Pane A -> clicking Pane B SideChat MUST open/switch to Pane B
      expect(
        resolveOpenInspectorTabAction({
          inspectorOpen: true,
          currentTab: "sidechat",
          currentInspectedSessionId: "sess_a",
          parsed: parsedB,
        }),
      ).toBe("open");

      // Already inspecting Pane B on SideChat -> clicking Pane B SideChat again closes cleanly
      expect(
        resolveOpenInspectorTabAction({
          inspectorOpen: true,
          currentTab: "sidechat",
          currentInspectedSessionId: "sess_b",
          parsed: parsedB,
        }),
      ).toBe("close");
    });

    it("passes ctx.sessionId from ConversationHeader and ConversationStreamList", () => {
      const headerSrc = readSrc("components/conversation/ConversationHeader.tsx");
      expect(headerSrc).toContain("ctx: { sessionId: activeStreamSessionId }");
      const streamSrc = readSrc("components/conversation/ConversationStreamList.tsx");
      expect(streamSrc).toContain("ctx: { sessionId: activeStreamSessionId }");
    });
  });

  // -------------------------------------------------------------------------
  // Defect 7 [P1]: Dark Mode Settings Toggle Contrast & Valid font-size
  // -------------------------------------------------------------------------
  describe("P1-7: Dark & Light mode Settings toggle contrast + valid CSS unit", () => {
    it("fixes unitless font-size: 12.5 and uses high-contrast active track/knob tokens (>= 3:1 in both themes)", () => {
      const viewsCss = readSrc("styles/views-v2.css");
      expect(viewsCss).not.toMatch(/font-size:\s*12\.5\s*;/);
      expect(viewsCss).toContain("font-size: 12.5px;");
      expect(viewsCss).toMatch(
        /\.v2-settings-toggle\[aria-checked="true"\]\s*\{[^}]*background:\s*var\(--accent-primary\)/,
      );
      expect(viewsCss).toMatch(
        /\.v2-settings-toggle\[aria-checked="true"\]\s+\.v2-settings-toggle-knob\s*\{[^}]*background:\s*var\(--accent-btn-fg\)/,
      );

      // Verify actual WCAG contrast ratios of theme tokens from index.css
      const indexCss = readSrc("styles/index.css");
      const lightBlock = indexCss.slice(0, indexCss.indexOf('[data-theme="dark"]'));
      const darkBlock = indexCss.slice(indexCss.indexOf('[data-theme="dark"]'));

      const lightAccent = lightBlock.match(/--accent-primary:\s*(#[0-9a-fA-F]{6})/)?.[1];
      const lightKnob = lightBlock.match(/--accent-btn-fg:\s*(#[0-9a-fA-F]{6})/)?.[1];
      const darkAccent = darkBlock.match(/--accent-primary:\s*(#[0-9a-fA-F]{6})/)?.[1];
      const darkKnob = darkBlock.match(/--accent-btn-fg:\s*(#[0-9a-fA-F]{6})/)?.[1];

      expect(lightAccent).toBeTruthy();
      expect(lightKnob).toBeTruthy();
      expect(darkAccent).toBeTruthy();
      expect(darkKnob).toBeTruthy();

      expect(contrastRatio(lightAccent!, lightKnob!)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(darkAccent!, darkKnob!)).toBeGreaterThanOrEqual(4.5);
    });
  });

  // -------------------------------------------------------------------------
  // Defect 8 [P1]: Custom Dialogs/Lightboxes Shortcuts, Non-Passive Wheel & CSP
  // -------------------------------------------------------------------------
  describe("P1-8: non-Radix dialogs & lightboxes hardening + InlineVisualCard CSP invariant", () => {
    it("detects [role=dialog][aria-modal=true] in useCockpitShortcuts and marks all 4 overlays data-state=open", () => {
      const shortcutsSrc = readSrc("hooks/useCockpitShortcuts.ts");
      expect(shortcutsSrc).toContain('[role="dialog"][aria-modal="true"]');

      const drawerSrc = readSrc("components/conversation/SubagentDetailDrawer.tsx");
      expect(drawerSrc).toContain('data-state="open"');
      expect(drawerSrc).toContain("if (e.isComposing || e.keyCode === 229) return;");
      expect(drawerSrc).toContain("e.stopPropagation();");
      expect(drawerSrc).toContain('window.addEventListener("keydown", onKeyDown, true)');

      const mermaidSrc = readSrc("components/MermaidDiagramCard.tsx");
      expect(mermaidSrc).toContain('data-state="open"');
      expect(mermaidSrc).not.toContain("onWheel={");
      expect(mermaidSrc).toContain('el.addEventListener("wheel", onWheel, { passive: false })');
      expect(mermaidSrc).toContain("!e.metaKey");
      expect(mermaidSrc).toContain("!e.ctrlKey");
      expect(mermaidSrc).toContain("!e.altKey");

      const svgSrc = readSrc("components/SvgDiagramCard.tsx");
      expect(svgSrc).toContain('data-state="open"');
      expect(svgSrc).not.toContain("onWheel={");
      expect(svgSrc).toContain('el.addEventListener("wheel", onWheel, { passive: false })');
      expect(svgSrc).toContain("!e.metaKey");

      const visualSrc = readSrc("components/InlineVisualCard.tsx");
      expect(visualSrc).toContain('data-state="open"');
      expect(visualSrc).toContain("e.stopPropagation();");
      // Non-negotiable security invariant check (runtime + source)
      expect(INLINE_VISUAL_SANDBOX).toBe("allow-scripts");
      expect(INLINE_VISUAL_SANDBOX).not.toContain("allow-same-origin");
      expect(visualSrc).toContain("sandbox={INLINE_VISUAL_SANDBOX}");
      const srcDoc = buildSandboxedVisualSrcDoc("<div>hello</div>", "vis_1");
      expect(srcDoc).toContain("default-src 'none'");
    });
  });

  // -------------------------------------------------------------------------
  // Defect 9 [P1]: Touch Hover Fallbacks & Unique Split View DOM IDs
  // -------------------------------------------------------------------------
  describe("P1-9: touch hover-only fallbacks, unique Split View DOM IDs & focus-steal guard", () => {
    it("includes @media (hover: none), (pointer: coarse) fallbacks for all 5 hover-only controls", () => {
      const indexCss = readSrc("styles/index.css");
      expect(indexCss).toMatch(/@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)[\s\S]*\.sidebar-row-menu-float/);

      const convCss = readSrc("styles/conversation-v2.css");
      expect(convCss).toMatch(/@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)[\s\S]*\.nous-table-toolbar/);
      expect(convCss).toMatch(/@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)[\s\S]*\.nous-composer-thumb-remove/);

      const sidechatCss = readSrc("styles/sidechat-v2.css");
      expect(sidechatCss).toMatch(/@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)[\s\S]*\.sidechat-tab-close/);
    });

    it("renders unique DOM IDs for secondary Split View composer while preserving primary IDs", () => {
      const baseProps = {
        hubUrl: "http://127.0.0.1:4096",
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: createRef<HTMLTextAreaElement>(),
        fileInputRef: createRef<HTMLInputElement>(),
        attachments: [],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: { primary: [], others: [] },
        customModelInput: "",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1" as const,
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "⌘V",
        promptTemplates: [],
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      };

      const primaryHtml = renderToStaticMarkup(
        createElement(ConversationComposer, {
          ...baseProps,
          session: makeSession({ id: "sess_primary" }),
          isSecondaryPane: false,
        }),
      );
      expect(primaryHtml).toContain('id="turn-prompt-input"');
      expect(primaryHtml).toContain('id="send-turn-btn"');
      expect(primaryHtml).toContain('data-composer-session-id="sess_primary"');

      const secondaryHtml = renderToStaticMarkup(
        createElement(ConversationComposer, {
          ...baseProps,
          session: makeSession({ id: "sess_secondary" }),
          isSecondaryPane: true,
        }),
      );
      expect(secondaryHtml).toContain('id="turn-prompt-input-sess_secondary"');
      expect(secondaryHtml).toContain('id="send-turn-btn-sess_secondary"');
      expect(secondaryHtml).toContain('data-composer-session-id="sess_secondary"');
      expect(secondaryHtml).not.toContain('id="turn-prompt-input"');
      expect(secondaryHtml).not.toContain('id="send-turn-btn"');
    });

    it("prevents primary pane reload from stealing focus away from secondary Split View composer", () => {
      const secondaryTextarea = {
        tagName: "TEXTAREA",
        id: "turn-prompt-input-sess_b",
        isContentEditable: false,
        getAttribute: (attr: string) => (attr === "data-composer-session-id" ? "sess_b" : null),
      };
      const fakeDoc = {
        querySelector: () => null,
        activeElement: secondaryTextarea as unknown as Element,
        body: {} as HTMLElement,
        documentElement: {} as HTMLElement,
      };

      // Primary pane (sess_a) must NOT steal focus from Pane B's textarea
      expect(
        shouldAutoFocusComposer({
          isMobileViewport: false,
          isFocusedPane: true,
          isViewingOlderSegment: false,
          targetSessionId: "sess_a",
          doc: fakeDoc,
          win: { getSelection: () => null },
        }),
      ).toBe(false);

      // Same pane (sess_b) retains auto-focus eligibility
      expect(
        shouldAutoFocusComposer({
          isMobileViewport: false,
          isFocusedPane: true,
          isViewingOlderSegment: false,
          targetSessionId: "sess_b",
          doc: fakeDoc,
          win: { getSelection: () => null },
        }),
      ).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // Defect 10 [P2]: Direct-Typed Native Slash Commands, Send Shortcut & Smart Toggle
  // -------------------------------------------------------------------------
  describe("P2-10: direct-typed native slash commands, shared send shortcut & header toggle", () => {
    it("resolves direct-typed single-token /compact, /plan, /clear, /model, /effort, /rename without sending literal chat text", () => {
      const nativeCommands: ProviderSlashCommand[] = [
        {
          name: "compact",
          description: "Compact",
          tier: "workflow",
          action: "immediate",
          semanticTags: ["compact"],
        },
        {
          name: "plan",
          description: "Plan",
          tier: "workflow",
          action: "mode_toggle",
          semanticTags: ["plan"],
          targetModeId: "plan",
        },
        {
          name: "clear",
          description: "Clear",
          tier: "blocked",
          action: "nous_remap",
          semanticTags: ["remap"],
          remapTarget: "/new",
        },
      ];

      expect(
        resolveDirectTypedNativeSlashCommand(" /compact ", { nativeCommands, supportsCompact: true }),
      ).toEqual({ kind: "compact" });
      expect(
        resolveDirectTypedNativeSlashCommand("/PLAN", { nativeCommands, hasPlanMode: true }),
      ).toEqual({ kind: "toggle_plan", targetModeId: "plan" });
      expect(resolveDirectTypedNativeSlashCommand("/clear", { nativeCommands })).toEqual({
        kind: "new_session",
      });
      expect(resolveDirectTypedNativeSlashCommand("/model")).toEqual({ kind: "open_model_menu" });
      expect(resolveDirectTypedNativeSlashCommand("/effort")).toEqual({ kind: "open_model_menu" });
      expect(resolveDirectTypedNativeSlashCommand("/rename")).toEqual({ kind: "open_rename" });

      // Multi-token text with arguments must NOT be hijacked as a zero-arg command
      expect(resolveDirectTypedNativeSlashCommand("/plan refactor auth", { nativeCommands })).toBeNull();
      expect(resolveDirectTypedNativeSlashCommand("hello world")).toBeNull();
    });

    it("syncs send shortcut across SideChat and RaceBroadcastComposer via shared useComposerSendShortcut", () => {
      expect(COMPOSER_SEND_SHORTCUT_CHANGED_EVENT).toBe("nous:send-shortcut-changed");
      expect(
        resolveComposerSendShortcutFromEvent(
          new CustomEvent(COMPOSER_SEND_SHORTCUT_CHANGED_EVENT, { detail: "mod_enter" }),
        ),
      ).toBe("mod_enter");
      expect(
        resolveComposerSendShortcutFromEvent(
          new CustomEvent(COMPOSER_SEND_SHORTCUT_CHANGED_EVENT, { detail: { sendShortcut: "enter" } }),
        ),
      ).toBe("enter");

      const sidechatSrc = readSrc("components/inspector/InspectorSidechatPane.tsx");
      expect(sidechatSrc).toContain("useComposerSendShortcut()");
      expect(sidechatSrc).toContain("shouldTriggerComposerSend(e, sendShortcut)");

      const raceSrc = readSrc("components/race/RaceBroadcastComposer.tsx");
      expect(raceSrc).toContain("useComposerSendShortcut()");
      expect(raceSrc).toContain("shouldTriggerComposerSend(e, sendShortcut)");
    });

    it("threads smart onToggleInspector from App -> CenterStage -> ConversationStage/SplitSessionPane -> ConversationHeader", () => {
      const appSrc = readSrc("App.tsx");
      expect(appSrc).toContain("onToggleInspector={cockpit.toggleInspectorSmart}");

      const centerSrc = readSrc("components/layout/CenterStage.tsx");
      expect(centerSrc).toContain("onToggleInspector={onToggleInspector ? handleStageToggleInspector : undefined}");
      expect(centerSrc).toContain("onToggleInspector={onToggleInspector ? handleSplitToggleInspector : undefined}");

      const splitSrc = readSrc("components/layout/SplitSessionPane.tsx");
      expect(splitSrc).toContain("onToggleInspector={onToggleInspector ? handleToggleInspector : undefined}");
      expect(splitSrc).toContain("isSecondaryPane={true}");

      const stageSrc = readSrc("components/ConversationStage.tsx");
      expect(stageSrc).toContain("onToggleInspector={onToggleInspector}");
    });
  });
});
