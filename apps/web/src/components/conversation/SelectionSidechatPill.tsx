import { useCallback, useEffect, useRef, useState } from "react";
import { MessagesSquare } from "lucide-react";
import "../../styles/sidechat-v2.css";
import { dispatchOpenSidechat } from "../inspector/sidechat-helpers.js";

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

/**
 * Floating pill (`在旁聊中提问`) shown cleanly near text selected inside a main
 * conversation message. Clicking attaches the selection as a stackable quote chip
 * in Side Chat without dumping raw `> ` markdown into the composer textarea.
 */
export function SelectionSidechatPill({
  containerRef,
  sessionId,
  disabled = false,
  onOpenSidechat,
}: SelectionSidechatPillProps) {
  const [pill, setPill] = useState<PillCoords | null>(null);
  const timerRef = useRef<number | null>(null);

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
    setPill({
      top: clampedTop,
      left: clampedLeft,
      text: selectedText.slice(0, 2000),
    });
  }, [containerRef, disabled]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const schedule = () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(computeSelection, 40);
    };
    const hideOnScroll = () => setPill(null);
    document.addEventListener("mouseup", schedule);
    document.addEventListener("keyup", schedule);
    document.addEventListener("selectionchange", schedule);
    const container = containerRef.current;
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
        setPill(null);
        window.getSelection()?.removeAllRanges();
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
