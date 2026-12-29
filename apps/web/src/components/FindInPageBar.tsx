import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { shouldBypassGlobalShortcutForBrowserTakeover } from "../lib/browser-takeover-ux.js";
import { useImeCompositionGuard } from "../lib/ime.js";

export const OPEN_FIND_IN_PAGE_EVENT = "nous:open-find-in-page";
const FIND_MARK_ATTR = "data-nous-find-mark";
const FIND_ACTIVE_ATTR = "data-nous-find-active";
const MAX_FIND_MARKS = 400;

export interface ShouldOpenGlobalFindInput {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  defaultPrevented?: boolean;
}

export interface ShouldOpenGlobalFindContext {
  activeElement?: Element | null;
  hasConversationFindOwner: boolean;
  isDiffPaneFocused?: boolean;
}

/**
 * Pure guard for cross-view Desktop Find-in-Page (`Cmd/Ctrl+F`):
 * - NEVER hijacks `Cmd/Ctrl+Shift+F` (Global Hub Search).
 * - Yields during IME composition, Browser Takeover, and when already claimed by
 *   `InspectorFilesPane` or `ConversationStreamList` (unless focus is explicitly in Diff pane).
 */
export function shouldOpenGlobalFindInPage(
  e: ShouldOpenGlobalFindInput,
  ctx: ShouldOpenGlobalFindContext,
): boolean {
  if (e.defaultPrevented) return false;
  if (e.isComposing || e.keyCode === 229) return false;
  if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return false;
  if (e.key.toLowerCase() !== "f") return false;
  if (shouldBypassGlobalShortcutForBrowserTakeover(ctx.activeElement)) return false;

  const activeEl = ctx.activeElement;
  if (
    activeEl &&
    typeof activeEl.closest === "function" &&
    activeEl.closest('[data-testid="inspector-files-pane"]')
  ) {
    return false;
  }

  if (ctx.hasConversationFindOwner && !ctx.isDiffPaneFocused) {
    return false;
  }

  return true;
}

function clearFindHighlights(root: ParentNode | null | undefined): void {
  if (!root || typeof root.querySelectorAll !== "function") return;
  const marks = root.querySelectorAll(`mark[${FIND_MARK_ATTR}="true"]`);
  const parentsToNormalize = new Set<Node>();
  for (let i = 0; i < marks.length; i += 1) {
    const mark = marks[i];
    if (!mark) continue;
    const parent = mark.parentNode;
    if (!parent) continue;
    const textNode = document.createTextNode(mark.textContent ?? "");
    parent.replaceChild(textNode, mark);
    parentsToNormalize.add(parent);
  }
  for (const p of parentsToNormalize) {
    if (typeof (p as Element).normalize === "function") {
      (p as Element).normalize();
    }
  }
}

const SKIP_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEXTAREA",
  "INPUT",
  "SELECT",
  "OPTION",
  "SVG",
  "CANVAS",
  "IFRAME",
]);

function isExcludedSearchAncestor(el: Element | null): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (SKIP_TAGS.has(cur.tagName)) return true;
    if (cur.getAttribute("data-testid") === "find-in-page-bar") return true;
    if (cur.getAttribute("aria-hidden") === "true") return true;
    if ((cur as HTMLElement).hidden) return true;
    if (cur.hasAttribute(FIND_MARK_ATTR)) return true;
    const style = (cur as HTMLElement).style;
    if (style?.display === "none" || style?.visibility === "hidden") return true;
    cur = cur.parentElement;
  }
  return false;
}

function applyFindHighlights(roots: Element[], rawQuery: string): HTMLElement[] {
  const query = rawQuery.trim();
  if (!query || typeof document === "undefined" || typeof document.createTreeWalker !== "function") {
    return [];
  }
  const needleLower = query.toLowerCase();
  const createdMarks: HTMLElement[] = [];

  for (const root of roots) {
    if (createdMarks.length >= MAX_FIND_MARKS) break;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let current = walker.nextNode();
    while (current) {
      if (
        current.nodeType === Node.TEXT_NODE &&
        current.nodeValue &&
        current.nodeValue.toLowerCase().includes(needleLower) &&
        !isExcludedSearchAncestor(current.parentElement)
      ) {
        textNodes.push(current as Text);
      }
      current = walker.nextNode();
    }

    for (const node of textNodes) {
      if (createdMarks.length >= MAX_FIND_MARKS) break;
      const text = node.nodeValue ?? "";
      const lower = text.toLowerCase();
      let cursor = 0;
      let hitIdx = lower.indexOf(needleLower, cursor);
      if (hitIdx < 0) continue;

      const frag = document.createDocumentFragment();
      while (hitIdx >= 0 && createdMarks.length < MAX_FIND_MARKS) {
        if (hitIdx > cursor) {
          frag.appendChild(document.createTextNode(text.slice(cursor, hitIdx)));
        }
        const mark = document.createElement("mark");
        mark.setAttribute(FIND_MARK_ATTR, "true");
        mark.style.background = "color-mix(in srgb, var(--status-warn) 32%, transparent)";
        mark.style.color = "inherit";
        mark.style.borderRadius = "2px";
        mark.style.padding = "0 1px";
        mark.textContent = text.slice(hitIdx, hitIdx + query.length);
        frag.appendChild(mark);
        createdMarks.push(mark);

        cursor = hitIdx + query.length;
        hitIdx = lower.indexOf(needleLower, cursor);
      }
      if (cursor < text.length) {
        frag.appendChild(document.createTextNode(text.slice(cursor)));
      }
      node.parentNode?.replaceChild(frag, node);
    }
  }

  return createdMarks;
}

function updateActiveMarkStyles(marks: HTMLElement[], activeIndex: number): void {
  for (let i = 0; i < marks.length; i += 1) {
    const m = marks[i]!;
    if (i === activeIndex) {
      m.setAttribute(FIND_ACTIVE_ATTR, "true");
      m.style.background = "var(--status-warn)";
      m.style.color = "#0b0d10";
      m.style.outline = "2px solid color-mix(in srgb, var(--status-warn) 65%, transparent)";
    } else {
      m.removeAttribute(FIND_ACTIVE_ATTR);
      m.style.background = "color-mix(in srgb, var(--status-warn) 32%, transparent)";
      m.style.color = "inherit";
      m.style.outline = "none";
    }
  }
  const active = marks[activeIndex];
  if (active && typeof active.scrollIntoView === "function") {
    active.scrollIntoView({ block: "center", behavior: "smooth" });
  }
}

export interface FindInPageBarProps {
  /** Active route kind so highlights reset cleanly on view navigation. */
  routeKind?: string;
  /** Optional initial open state for deterministic unit tests. */
  initialOpen?: boolean;
  /** Optional initial query for deterministic unit tests. */
  initialQuery?: string;
}

export function FindInPageBar({
  routeKind,
  initialOpen = false,
  initialQuery = "",
}: FindInPageBarProps) {
  const ime = useImeCompositionGuard();
  const [open, setOpen] = useState(initialOpen);
  const [query, setQuery] = useState(initialQuery);
  const [matchCount, setMatchCount] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const marksRef = useRef<HTMLElement[]>([]);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  const cleanupMarks = useCallback(() => {
    if (typeof document !== "undefined") {
      clearFindHighlights(document.body);
    }
    marksRef.current = [];
    setMatchCount(0);
    setActiveIndex(0);
  }, []);

  const focusInput = useCallback(() => {
    if (typeof window === "undefined") return;
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, []);

  const openBar = useCallback(() => {
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      if (!document.activeElement.closest('[data-testid="find-in-page-bar"]')) {
        prevFocusRef.current = document.activeElement;
      }
    }
    setOpen(true);
    focusInput();
  }, [focusInput]);

  const closeBar = useCallback(() => {
    cleanupMarks();
    setOpen(false);
    const prev = prevFocusRef.current;
    prevFocusRef.current = null;
    if (prev && typeof prev.focus === "function" && prev.isConnected) {
      prev.focus();
    }
  }, [cleanupMarks]);

  const stepMatch = useCallback((delta: 1 | -1) => {
    const marks = marksRef.current;
    if (marks.length === 0) return;
    setActiveIndex((prev) => {
      const next = (prev + delta + marks.length) % marks.length;
      updateActiveMarkStyles(marks, next);
      return next;
    });
  }, []);

  // Reset marks cleanly on route switch
  useEffect(() => {
    if (!open) return;
    cleanupMarks();
    setOpen(false);
  }, [routeKind]);

  // Cleanup marks on unmount
  useEffect(() => () => cleanupMarks(), [cleanupMarks]);

  // Listen to global Cmd/Ctrl+F (yielding to ConversationStreamList & InspectorFilesPane) + native find event
  useEffect(() => {
    if (typeof window === "undefined") return undefined;

    const onKeyDown = (e: KeyboardEvent) => {
      const activeEl = typeof document !== "undefined" ? document.activeElement : null;
      const isDiffPaneFocused = Boolean(
        activeEl &&
          typeof activeEl.closest === "function" &&
          activeEl.closest('[data-testid="inspector-diff-pane"]'),
      );
      const hasConversationFindOwner = Boolean(
        typeof document !== "undefined" &&
          document.querySelector(".v2-conv-scroll, [data-testid='conversation-find-bar']"),
      );

      if (
        !shouldOpenGlobalFindInPage(e, {
          activeElement: activeEl,
          hasConversationFindOwner,
          isDiffPaneFocused,
        })
      ) {
        return;
      }

      e.preventDefault();
      if (isDiffPaneFocused) {
        e.stopPropagation();
      }
      openBar();
    };

    const onOpenEvent = () => {
      const activeEl = typeof document !== "undefined" ? document.activeElement : null;
      if (shouldBypassGlobalShortcutForBrowserTakeover(activeEl)) return;
      openBar();
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener(OPEN_FIND_IN_PAGE_EVENT, onOpenEvent);
    window.addEventListener("app:find_in_page", onOpenEvent);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener(OPEN_FIND_IN_PAGE_EVENT, onOpenEvent);
      window.removeEventListener("app:find_in_page", onOpenEvent);
    };
  }, [openBar]);

  // Re-run DOM highlight search whenever query changes while open
  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    clearFindHighlights(document.body);
    marksRef.current = [];
    const trimmed = query.trim();
    if (!trimmed) {
      setMatchCount(0);
      setActiveIndex(0);
      return;
    }

    const roots: Element[] = [];
    const diffPane = document.querySelector('[data-testid="inspector-diff-pane"]');
    const mainEl = document.querySelector("main");
    if (mainEl) roots.push(mainEl);
    const inspectorBody = document.querySelector(".v2-inspector-body");
    if (inspectorBody && !roots.includes(inspectorBody)) {
      roots.push(inspectorBody);
    } else if (diffPane && !roots.includes(diffPane)) {
      roots.push(diffPane);
    }
    if (roots.length === 0 && document.body) {
      roots.push(document.body);
    }

    const marks = applyFindHighlights(roots, trimmed);
    marksRef.current = marks;
    setMatchCount(marks.length);
    setActiveIndex(0);
    if (marks.length > 0) {
      updateActiveMarkStyles(marks, 0);
    }
  }, [open, query]);

  if (!open) return null;

  return (
    <div
      data-testid="find-in-page-bar"
      role="search"
      aria-label="页内查找"
      style={{
        position: "fixed",
        top: 56,
        right: 20,
        zIndex: 80,
        display: "flex",
        alignItems: "center",
        gap: 6,
        padding: "6px 8px",
        borderRadius: "var(--radius-md)",
        border: "1px solid var(--border-strong)",
        background: "var(--bg-surface)",
        boxShadow: "var(--shadow-md)",
        minWidth: 280,
        maxWidth: "min(380px, calc(100vw - 24px))",
      }}
    >
      <Search size={13} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
      <input
        ref={inputRef}
        type="text"
        data-testid="find-in-page-input"
        aria-label="在当前页面中查找"
        className="ui-input"
        style={{
          height: 26,
          fontSize: 12.5,
          flex: 1,
          minWidth: 120,
          border: "none",
          background: "transparent",
          padding: "0 4px",
          boxShadow: "none",
        }}
        placeholder="页内查找..."
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        {...ime.compositionProps}
        onKeyDown={(e) => {
          if (ime.isImeEnterOrComposing(e)) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            closeBar();
          } else if (e.key === "Enter") {
            e.preventDefault();
            stepMatch(e.shiftKey ? -1 : 1);
          }
        }}
      />
      <span
        data-testid="find-in-page-counter"
        className="mono"
        style={{
          fontSize: 11,
          color: "var(--text-muted)",
          minWidth: 42,
          textAlign: "right",
          flexShrink: 0,
        }}
      >
        {matchCount > 0 ? `${activeIndex + 1} / ${matchCount}` : "0 / 0"}
      </span>
      <button
        type="button"
        data-testid="find-in-page-prev-btn"
        className="ui-btn ui-btn-ghost ui-btn-xs"
        disabled={matchCount === 0}
        aria-label="上一个匹配"
        title="上一个匹配 (Shift+Enter)"
        onClick={() => stepMatch(-1)}
      >
        <ChevronUp size={13} />
      </button>
      <button
        type="button"
        data-testid="find-in-page-next-btn"
        className="ui-btn ui-btn-ghost ui-btn-xs"
        disabled={matchCount === 0}
        aria-label="下一个匹配"
        title="下一个匹配 (Enter)"
        onClick={() => stepMatch(1)}
      >
        <ChevronDown size={13} />
      </button>
      <button
        type="button"
        data-testid="find-in-page-close-btn"
        className="ui-btn ui-btn-ghost ui-btn-xs"
        aria-label="关闭页内查找"
        title="关闭 (Escape)"
        onClick={closeBar}
      >
        <X size={13} />
      </button>
    </div>
  );
}
