import { useCallback, useEffect, useRef, useState } from "react";
import { MessagesSquare } from "lucide-react";
import "../../styles/sidechat-v2.css";
import { dispatchOpenSidechat } from "../inspector/sidechat-helpers.js";
import { dispatchPinSelectionScrollAnchor } from "./useConversationStream.js";

export interface SelectionSidechatPillProps {
  containerRef: React.RefObject<HTMLElement | null>;
  sessionId: string;
  disabled?: boolean;
  onOpenSidechat?: () => void;
}

interface PillCoords {
  top: number;
  left: number;
  text: string;
}

const CITED_HIGHLIGHT_NAME = "nous-sidechat-cited";
const CITED_HIGHLIGHT_FADING_NAME = "nous-sidechat-cited-fading";
const CITED_HIGHLIGHT_FADE_START_MS = 1900;
const CITED_HIGHLIGHT_CLEAR_MS = 2600;

interface ActiveHighlightCleanup {
  cancel: () => void;
}

let activeTransientHighlight: ActiveHighlightCleanup | null = null;

function findEnclosingBlockElement(range: Range, container: HTMLElement): HTMLElement | null {
  const common = range.commonAncestorContainer;
  const startEl =
    common.nodeType === Node.ELEMENT_NODE
      ? (common as Element)
      : (common.parentElement ?? null);
  if (!startEl || !container.contains(startEl)) return null;
  const matched = startEl.closest<HTMLElement>(
    "p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, td, th, .nous-user-bubble, .nous-markdown, [data-turn-index]",
  );
  if (matched && container.contains(matched)) return matched;
  return startEl instanceof HTMLElement ? startEl : null;
}

/**
 * Applies a subtle, non-destructive transient highlight on the cited passage after the native
 * selection is cleared so the user can immediately spot the quoted text alongside Side Chat.
 * Uses CSS Custom Highlight API (`CSS.highlights`) when supported, with graceful fallback to a
 * fading CSS class on the enclosing block element.
 */
export function applyTransientCitedHighlight(
  range: Range | null,
  blockElement: HTMLElement | null,
): void {
  if (activeTransientHighlight) {
    activeTransientHighlight.cancel();
    activeTransientHighlight = null;
  }
  if (typeof window === "undefined") return;

  const cssWithHighlights =
    typeof CSS !== "undefined"
      ? (CSS as typeof CSS & {
          highlights?: {
            set: (name: string, highlight: unknown) => void;
            delete: (name: string) => void;
          };
        })
      : null;
  const HighlightCtor = (
    globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }
  ).Highlight;

  let usedCustomHighlight = false;
  if (range && cssWithHighlights?.highlights && typeof HighlightCtor === "function") {
    try {
      const hl = new HighlightCtor(range);
      cssWithHighlights.highlights.delete(CITED_HIGHLIGHT_FADING_NAME);
      cssWithHighlights.highlights.set(CITED_HIGHLIGHT_NAME, hl);
      usedCustomHighlight = true;
    } catch {
      usedCustomHighlight = false;
    }
  }

  if (blockElement) {
    blockElement.setAttribute("data-sidechat-cited", "true");
    if (!usedCustomHighlight) {
      blockElement.classList.remove("nous-sidechat-cited-block");
      // Force reflow so repeat citations on the same block restart the fade animation cleanly
      void blockElement.offsetWidth;
      blockElement.classList.add("nous-sidechat-cited-block");
    }
  }

  let fadeTimer: number | null = null;
  let clearTimer: number | null = null;

  const cleanup = () => {
    if (fadeTimer !== null) {
      window.clearTimeout(fadeTimer);
      fadeTimer = null;
    }
    if (clearTimer !== null) {
      window.clearTimeout(clearTimer);
      clearTimer = null;
    }
    if (usedCustomHighlight && cssWithHighlights?.highlights) {
      try {
        cssWithHighlights.highlights.delete(CITED_HIGHLIGHT_NAME);
        cssWithHighlights.highlights.delete(CITED_HIGHLIGHT_FADING_NAME);
      } catch {
        // ignore
      }
    }
    if (blockElement) {
      blockElement.removeAttribute("data-sidechat-cited");
      blockElement.classList.remove("nous-sidechat-cited-block");
    }
  };

  if (usedCustomHighlight && range && cssWithHighlights?.highlights && typeof HighlightCtor === "function") {
    fadeTimer = window.setTimeout(() => {
      try {
        cssWithHighlights.highlights?.delete(CITED_HIGHLIGHT_NAME);
        cssWithHighlights.highlights?.set(CITED_HIGHLIGHT_FADING_NAME, new HighlightCtor(range));
      } catch {
        // ignore
      }
    }, CITED_HIGHLIGHT_FADE_START_MS);
  }

  clearTimer = window.setTimeout(() => {
    cleanup();
    if (activeTransientHighlight?.cancel === cleanup) {
      activeTransientHighlight = null;
    }
  }, CITED_HIGHLIGHT_CLEAR_MS);

  activeTransientHighlight = { cancel: cleanup };
}

/**
 * Floating pill (`在旁聊中提问`) shown cleanly near text selected inside a main
 * conversation message. Clicking attaches the selection as a stackable quote chip
 * in Side Chat without dumping raw `> ` markdown into the composer textarea, while
 * pinning the main scroll viewport to the selected passage and applying a gentle
 * transient highlight.
 */
export function SelectionSidechatPill({
  containerRef,
  sessionId,
  disabled = false,
  onOpenSidechat,
}: SelectionSidechatPillProps) {
  const [pill, setPill] = useState<PillCoords | null>(null);
  const timerRef = useRef<number | null>(null);
  const pillScrollTopRef = useRef<number | null>(null);

  const computeSelection = useCallback(() => {
    if (disabled || typeof window === "undefined") {
      setPill(null);
      return;
    }
    const container = containerRef.current;
    if (!container) {
      setPill(null);
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setPill(null);
      return;
    }
    const selectedText = sel.toString().trim();
    if (selectedText.length < 2) {
      setPill(null);
      return;
    }

    const range = sel.getRangeAt(0);
    const common = range.commonAncestorContainer;
    const anchorEl =
      common.nodeType === Node.ELEMENT_NODE
        ? (common as Element)
        : (common.parentElement ?? null);
    if (!anchorEl || !container.contains(anchorEl)) {
      setPill(null);
      return;
    }
    // Never trigger inside editable inputs, buttons, or sidechat pane
    if (
      anchorEl.closest(
        'input, textarea, select, [contenteditable="true"], [data-testid="sidechat-pane"]',
      )
    ) {
      setPill(null);
      return;
    }
    // Must originate inside a conversation turn message surface
    if (
      !anchorEl.closest(
        '[data-sidechat-selectable="true"], .nous-markdown, .nous-assistant-body, .nous-user-bubble, [data-turn-index]',
      )
    ) {
      setPill(null);
      return;
    }

    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      setPill(null);
      return;
    }

    const clampedLeft = Math.min(
      Math.max(96, rect.left + rect.width / 2),
      Math.max(96, window.innerWidth - 96),
    );
    const clampedTop = Math.max(44, rect.top - 8);
    const nextText = selectedText.slice(0, 2000);
    pillScrollTopRef.current = container.scrollTop;
    setPill((prev) => {
      if (
        prev &&
        Math.abs(prev.top - clampedTop) < 1 &&
        Math.abs(prev.left - clampedLeft) < 1 &&
        prev.text === nextText
      ) {
        return prev;
      }
      return {
        top: clampedTop,
        left: clampedLeft,
        text: nextText,
      };
    });
  }, [containerRef, disabled]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const schedule = (ev?: Event) => {
      const target = ev?.target;
      if (
        target instanceof Element &&
        target.closest('[data-testid="sidechat-selection-pill"]')
      ) {
        return;
      }
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(computeSelection, 40);
    };
    const container = containerRef.current;
    const hideOnScroll = () => {
      if (
        container &&
        pillScrollTopRef.current !== null &&
        Math.abs(container.scrollTop - pillScrollTopRef.current) <= 4
      ) {
        return;
      }
      pillScrollTopRef.current = null;
      setPill(null);
    };
    document.addEventListener("mouseup", schedule);
    document.addEventListener("keyup", schedule);
    document.addEventListener("selectionchange", schedule);
    container?.addEventListener("scroll", hideOnScroll, { passive: true });
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      document.removeEventListener("mouseup", schedule);
      document.removeEventListener("keyup", schedule);
      document.removeEventListener("selectionchange", schedule);
      container?.removeEventListener("scroll", hideOnScroll);
    };
  }, [computeSelection, containerRef]);

  if (!pill) return null;

  return (
    <button
      type="button"
      data-testid="sidechat-selection-pill"
      className="sidechat-selection-pill"
      style={{ top: pill.top, left: pill.left }}
      onMouseDown={(e) => {
        e.preventDefault();
      }}
      onClick={() => {
        const text = pill.text;
        const container = containerRef.current;
        const sel = window.getSelection();
        let clonedRange: Range | null = null;
        let blockElement: HTMLElement | null = null;
        let viewportOffsetPx: number | null = null;

        if (container && sel && sel.rangeCount > 0 && !sel.isCollapsed) {
          try {
            clonedRange = sel.getRangeAt(0).cloneRange();
            blockElement = findEnclosingBlockElement(clonedRange, container);
            const containerRect = container.getBoundingClientRect();
            const rangeRect = clonedRange.getBoundingClientRect();
            if (rangeRect && (rangeRect.width > 0 || rangeRect.height > 0)) {
              viewportOffsetPx = rangeRect.top - containerRect.top;
            } else if (blockElement) {
              viewportOffsetPx = blockElement.getBoundingClientRect().top - containerRect.top;
            }
          } catch {
            clonedRange = null;
          }
        }

        // Pin main scroll anchor BEFORE clearing selection & opening docked RightInspector
        if (viewportOffsetPx !== null && (clonedRange || blockElement)) {
          dispatchPinSelectionScrollAnchor({
            sessionId,
            range: clonedRange,
            blockElement,
            viewportOffsetPx,
          });
        }

        setPill(null);
        sel?.removeAllRanges();
        if (clonedRange || blockElement) {
          applyTransientCitedHighlight(clonedRange, blockElement);
        }
        onOpenSidechat?.();
        dispatchOpenSidechat({
          parentSessionId: sessionId,
          cite: {
            id: `cite_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            text,
          },
          focusComposer: true,
        });
      }}
    >
      <MessagesSquare size={12} />
      <span>在旁聊中提问</span>
    </button>
  );
}
