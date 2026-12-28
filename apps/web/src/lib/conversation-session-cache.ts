import type { DurableEventRecord, SubagentSummaryRecord } from "./api.js";

export const MAX_SESSION_SCROLL_MEMORY_ENTRIES = 100;
export const MAX_SESSION_EVENTS_CACHE_ENTRIES = 20;

export interface SessionScrollSnapshot {
  wasAtBottom: boolean;
  scrollTop: number;
  anchorTurnIndex: number | null;
  anchorOffsetPx: number;
  visibleTurnCount: number;
  updatedAt: number;
}

export interface CachedSessionEventsEntry {
  events: DurableEventRecord[];
  subagentSummaries: SubagentSummaryRecord[];
  hasMore: boolean;
  activeTurnStartedAt: number | null;
  cachedAt: number;
}

export interface ScrollBottomPillState {
  mode: "streaming" | "new_reply" | "idle";
  label: string;
  showPulseDot: boolean;
}

const scrollMemoryMap = new Map<string, SessionScrollSnapshot>();
const eventsCacheMap = new Map<string, CachedSessionEventsEntry>();

function touchLru<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export function getSavedSessionScrollPosition(
  sessionId: string | null | undefined,
): SessionScrollSnapshot | null {
  const key = sessionId?.trim();
  if (!key) return null;
  const hit = scrollMemoryMap.get(key);
  if (!hit) return null;
  // Promote in LRU order
  scrollMemoryMap.delete(key);
  scrollMemoryMap.set(key, hit);
  return hit;
}

export function saveSessionScrollPosition(
  sessionId: string | null | undefined,
  snapshot: Omit<SessionScrollSnapshot, "updatedAt"> & { updatedAt?: number },
): void {
  const key = sessionId?.trim();
  if (!key) return;
  touchLru(
    scrollMemoryMap,
    key,
    {
      wasAtBottom: Boolean(snapshot.wasAtBottom),
      scrollTop: Math.max(0, Math.round(snapshot.scrollTop)),
      anchorTurnIndex:
        typeof snapshot.anchorTurnIndex === "number" && Number.isFinite(snapshot.anchorTurnIndex)
          ? snapshot.anchorTurnIndex
          : null,
      anchorOffsetPx: Number.isFinite(snapshot.anchorOffsetPx)
        ? Math.round(snapshot.anchorOffsetPx)
        : 0,
      visibleTurnCount: Math.max(1, Math.trunc(snapshot.visibleTurnCount)),
      updatedAt: snapshot.updatedAt ?? Date.now(),
    },
    MAX_SESSION_SCROLL_MEMORY_ENTRIES,
  );
}

export function clearSessionScrollMemory(): void {
  scrollMemoryMap.clear();
}

export function getSessionScrollMemorySize(): number {
  return scrollMemoryMap.size;
}

function makeEventsCacheKey(hubUrl: string, sessionId: string): string {
  return `${hubUrl.trim()}::${sessionId.trim()}`;
}

export function getCachedSessionEvents(
  hubUrl: string,
  sessionId: string | null | undefined,
): CachedSessionEventsEntry | null {
  const sid = sessionId?.trim();
  if (!sid) return null;
  const key = makeEventsCacheKey(hubUrl, sid);
  const hit = eventsCacheMap.get(key);
  if (!hit) return null;
  eventsCacheMap.delete(key);
  eventsCacheMap.set(key, hit);
  return hit;
}

export function setCachedSessionEvents(
  hubUrl: string,
  sessionId: string | null | undefined,
  entry: Omit<CachedSessionEventsEntry, "cachedAt"> & { cachedAt?: number },
): void {
  const sid = sessionId?.trim();
  if (!sid) return;
  const key = makeEventsCacheKey(hubUrl, sid);
  touchLru(
    eventsCacheMap,
    key,
    {
      events: entry.events,
      subagentSummaries: entry.subagentSummaries,
      hasMore: Boolean(entry.hasMore),
      activeTurnStartedAt: entry.activeTurnStartedAt ?? null,
      cachedAt: entry.cachedAt ?? Date.now(),
    },
    MAX_SESSION_EVENTS_CACHE_ENTRIES,
  );
}

export function clearSessionEventsCache(): void {
  eventsCacheMap.clear();
}

export function getSessionEventsCacheSize(): number {
  return eventsCacheMap.size;
}

/**
 * Captures the first visible `[data-turn-index]` element inside a scrollable conversation
 * container along with its visual offset (`elRect.top - containerRect.top`) so returning
 * to the session restores the exact reading line even if new messages arrived below.
 */
export function captureScrollAnchorFromContainer(
  container: Pick<HTMLElement, "getBoundingClientRect" | "querySelectorAll"> | null,
): { anchorTurnIndex: number | null; anchorOffsetPx: number } {
  if (!container || typeof container.querySelectorAll !== "function") {
    return { anchorTurnIndex: null, anchorOffsetPx: 0 };
  }
  const containerTop = container.getBoundingClientRect().top;
  const turnEls = container.querySelectorAll<HTMLElement>("[data-turn-index]");
  let bestTurnIndex: number | null = null;
  let bestOffsetPx = 0;

  for (let i = 0; i < turnEls.length; i++) {
    const el = turnEls[i];
    if (!el) continue;
    const rawIdx = el.getAttribute("data-turn-index");
    if (rawIdx === null) continue;
    const turnIdx = Number(rawIdx);
    if (!Number.isFinite(turnIdx)) continue;
    const rect = el.getBoundingClientRect();
    // Pick the first turn that is at least partially visible below the container's top edge
    if (rect.bottom > containerTop + 4) {
      bestTurnIndex = turnIdx;
      bestOffsetPx = rect.top - containerTop;
      break;
    }
  }
  return {
    anchorTurnIndex: bestTurnIndex,
    anchorOffsetPx: Math.round(bestOffsetPx),
  };
}

/**
 * Computes the exact `scrollTop` needed to restore a saved `SessionScrollSnapshot`,
 * anchoring to `[data-turn-index="${snapshot.anchorTurnIndex}"]` when present and falling
 * back cleanly to `snapshot.scrollTop`.
 */
export function computeRestoredScrollTop(
  container: Pick<
    HTMLElement,
    "scrollTop" | "scrollHeight" | "clientHeight" | "getBoundingClientRect" | "querySelector"
  >,
  snapshot: Pick<SessionScrollSnapshot, "scrollTop" | "anchorTurnIndex" | "anchorOffsetPx">,
): number {
  const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
  if (
    snapshot.anchorTurnIndex !== null &&
    typeof container.querySelector === "function"
  ) {
    const anchorEl = container.querySelector<HTMLElement>(
      `[data-turn-index="${snapshot.anchorTurnIndex}"]`,
    );
    if (anchorEl) {
      const containerTop = container.getBoundingClientRect().top;
      const anchorTop = anchorEl.getBoundingClientRect().top;
      const desired = container.scrollTop + (anchorTop - containerTop) - snapshot.anchorOffsetPx;
      if (Number.isFinite(desired)) {
        return Math.max(0, Math.min(maxScrollTop, Math.round(desired)));
      }
    }
  }
  return Math.max(0, Math.min(maxScrollTop, Math.round(snapshot.scrollTop)));
}

/**
 * Resolves the dynamic floating scroll-to-bottom pill label and pulse indicator when scrolled up.
 */
export function resolveScrollBottomPillState(params: {
  isStreaming: boolean;
  hasUnseenNewContent: boolean;
}): ScrollBottomPillState {
  if (params.isStreaming) {
    return {
      mode: "streaming",
      label: "正在生成 · 回到底部",
      showPulseDot: true,
    };
  }
  if (params.hasUnseenNewContent) {
    return {
      mode: "new_reply",
      label: "有新回复 · 回到底部",
      showPulseDot: true,
    };
  }
  return {
    mode: "idle",
    label: "回到底部",
    showPulseDot: false,
  };
}
