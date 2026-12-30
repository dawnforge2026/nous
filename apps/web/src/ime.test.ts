import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  IME_POST_COMPOSITION_ENTER_GUARD_MS,
  isImeComposingKeyEvent,
  isPostCompositionEnter,
  isRecentlyComposingState,
} from "./lib/ime.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

describe("CJK IME Enter-to-submit guard (Safari / macOS Tauri WKWebView + cross-browser)", () => {
  it("blocks active IME composition across isComposing, nativeEvent.isComposing, keyCode 229, Process, and ref state", () => {
    expect(isImeComposingKeyEvent({ key: "Enter", isComposing: true })).toBe(true);
    expect(isImeComposingKeyEvent({ key: "Enter", nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeComposingKeyEvent({ key: "Enter", keyCode: 229 })).toBe(true);
    expect(isImeComposingKeyEvent({ key: "Enter", nativeEvent: { keyCode: 229 } })).toBe(true);
    expect(isImeComposingKeyEvent({ key: "Process", isComposing: false })).toBe(true);
    expect(
      isImeComposingKeyEvent({ key: "Enter", isComposing: false }, { composing: true }),
    ).toBe(true);
  });

  it("blocks Safari/macOS WKWebView trailing Enter immediately after compositionend (< guardMs) and allows genuine Enter afterward", () => {
    const endAt = 10_000;
    // Immediate & jittered ghost Enter right after compositionend -> blocked
    expect(
      isImeComposingKeyEvent(
        { key: "Enter", isComposing: false, keyCode: 13 },
        { composing: false, lastCompositionEndAt: endAt, now: endAt },
      ),
    ).toBe(true);
    expect(
      isImeComposingKeyEvent(
        { key: "Enter", isComposing: false, keyCode: 13 },
        { composing: false, lastCompositionEndAt: endAt, now: endAt + 25 },
      ),
    ).toBe(true);
    expect(
      isImeComposingKeyEvent(
        { key: "Enter", isComposing: false, keyCode: 13 },
        {
          composing: false,
          lastCompositionEndAt: endAt,
          now: endAt + IME_POST_COMPOSITION_ENTER_GUARD_MS - 1,
        },
      ),
    ).toBe(true);

    // Non-Enter keys right after compositionend are NOT blocked
    expect(
      isPostCompositionEnter({ key: "Escape", isComposing: false }, endAt, endAt + 10),
    ).toBe(false);
    expect(
      isImeComposingKeyEvent(
        { key: "a", isComposing: false, keyCode: 65 },
        { composing: false, lastCompositionEndAt: endAt, now: endAt + 10 },
      ),
    ).toBe(false);

    // Deliberate human Enter at/after guardMs -> allowed
    expect(
      isImeComposingKeyEvent(
        { key: "Enter", isComposing: false, keyCode: 13 },
        {
          composing: false,
          lastCompositionEndAt: endAt,
          now: endAt + IME_POST_COMPOSITION_ENTER_GUARD_MS,
        },
      ),
    ).toBe(false);
    expect(
      isImeComposingKeyEvent(
        { key: "Enter", isComposing: false, keyCode: 13 },
        { composing: false, lastCompositionEndAt: endAt, now: endAt + 250 },
      ),
    ).toBe(false);
  });

  it("guards <form onSubmit> via isRecentlyComposingState without interfering with non-composing submits", () => {
    expect(isRecentlyComposingState({ composing: true })).toBe(true);
    expect(isRecentlyComposingState({ composing: false, lastCompositionEndAt: 0, now: 100 })).toBe(
      false,
    );
    expect(
      isRecentlyComposingState({ composing: false, lastCompositionEndAt: 5000, now: 5030 }),
    ).toBe(true);
    expect(
      isRecentlyComposingState({
        composing: false,
        lastCompositionEndAt: 5000,
        now: 5000 + IME_POST_COMPOSITION_ENTER_GUARD_MS,
      }),
    ).toBe(false);
  });

  it("wires useImeCompositionGuard across all Enter-to-submit inputs and upgrades DecisionCard to multi-line Cmd/Ctrl+Enter textarea", () => {
    const guardedFiles = [
      "components/DecisionCard.tsx",
      "components/conversation/ConversationComposer.tsx",
      "components/conversation/ConversationHeader.tsx",
      "components/conversation/QueuedTurnsTray.tsx",
      "components/layout/SidebarSessionRow.tsx",
      "components/DiffViewerPanel.tsx",
      "components/CommandPalette.tsx",
      "views/BotHubView.tsx",
      "views/BrowserTakeoverView.tsx",
      "components/needs-you/NeedsYouTriageEngine.tsx",
    ];

    for (const rel of guardedFiles) {
      const src = readFileSync(join(SRC_ROOT, rel), "utf8");
      expect(src, `${rel} must use useImeCompositionGuard`).toContain("useImeCompositionGuard");
      expect(src, `${rel} must attach compositionProps`).toContain("compositionProps");
    }

    const decisionSrc = readFileSync(join(SRC_ROOT, "components", "DecisionCard.tsx"), "utf8");
    expect(decisionSrc).toContain("<textarea");
    expect(decisionSrc).toContain('data-testid="decision-custom-input"');
    expect(decisionSrc).toContain("(e.metaKey || e.ctrlKey) && e.key === \"Enter\"");
  });
});
