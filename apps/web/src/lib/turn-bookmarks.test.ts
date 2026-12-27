import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearSessionBookmarks,
  getSessionBookmarkEntries,
  getSessionBookmarks,
  isTurnBookmarked,
  resetTurnBookmarksMemoryForTest,
  subscribeTurnBookmarks,
  toggleTurnBookmark,
  TURN_BOOKMARKS_EVENT,
  TURN_BOOKMARKS_MAX_SESSIONS,
  TURN_BOOKMARKS_STORAGE_KEY,
} from "./turn-bookmarks.js";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe("turn-bookmarks persistent localStorage store", () => {
  let mockStorage: Storage;
  let dispatchedEvents: Array<{ type: string; detail: unknown }>;
  const origWindow = globalThis.window;
  const origLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    mockStorage = createMemoryStorage();
    dispatchedEvents = [];
    const mockWindow = {
      localStorage: mockStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn((evt: Event) => {
        dispatchedEvents.push({
          type: evt.type,
          detail: (evt as CustomEvent).detail,
        });
        return true;
      }),
    };
    Object.defineProperty(globalThis, "window", {
      value: mockWindow,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "localStorage", {
      value: mockStorage,
      configurable: true,
      writable: true,
    });
    resetTurnBookmarksMemoryForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, "window", {
      value: origWindow,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "localStorage", {
      value: origLocalStorage,
      configurable: true,
      writable: true,
    });
    resetTurnBookmarksMemoryForTest();
  });

  it("toggles, adds, removes, and persists per-turn bookmarks keyed by sessionId", () => {
    expect(getSessionBookmarks("sess_1").size).toBe(0);
    expect(isTurnBookmarked("sess_1", 1)).toBe(false);

    // Add bookmarks with and without optional note
    expect(toggleTurnBookmark("sess_1", 1, "Key architecture decision")).toBe(true);
    expect(toggleTurnBookmark("sess_1", 4)).toBe(true);
    expect(toggleTurnBookmark("sess_2", 2)).toBe(true);

    expect(Array.from(getSessionBookmarks("sess_1")).sort((a, b) => a - b)).toEqual([1, 4]);
    expect(Array.from(getSessionBookmarks("sess_2"))).toEqual([2]);
    expect(isTurnBookmarked("sess_1", 1)).toBe(true);

    const entries = getSessionBookmarkEntries("sess_1");
    expect(entries.map((e) => e.turnIndex)).toEqual([1, 4]);
    expect(entries[0]?.note).toBe("Key architecture decision");

    // Simulate reload by wiping in-memory cache and re-hydrating from localStorage
    resetTurnBookmarksMemoryForTest();
    expect(Array.from(getSessionBookmarks("sess_1")).sort((a, b) => a - b)).toEqual([1, 4]);
    expect(getSessionBookmarkEntries("sess_1")[0]?.note).toBe("Key architecture decision");

    // Toggle off Turn 1
    expect(toggleTurnBookmark("sess_1", 1)).toBe(false);
    expect(Array.from(getSessionBookmarks("sess_1"))).toEqual([4]);
    expect(isTurnBookmarked("sess_1", 1)).toBe(false);

    // Clear remaining bookmarks
    clearSessionBookmarks("sess_1");
    expect(getSessionBookmarks("sess_1").size).toBe(0);
    expect(Array.from(getSessionBookmarks("sess_2"))).toEqual([2]);

    clearSessionBookmarks("sess_2");
    expect(mockStorage.getItem(TURN_BOOKMARKS_STORAGE_KEY)).toBeNull();
  });

  it("ignores invalid sessionIds or non-integer/negative turn indices safely", () => {
    expect(toggleTurnBookmark("", 1)).toBe(false);
    expect(toggleTurnBookmark("   ", 1)).toBe(false);
    expect(toggleTurnBookmark("sess_bad", -1)).toBe(false);
    expect(toggleTurnBookmark("sess_bad", 1.5)).toBe(false);
    expect(toggleTurnBookmark("sess_bad", Number.NaN)).toBe(false);
    expect(getSessionBookmarks("sess_bad").size).toBe(0);
    expect(mockStorage.getItem(TURN_BOOKMARKS_STORAGE_KEY)).toBeNull();
  });

  it("gracefully recovers from corrupt or hostile localStorage payloads", () => {
    mockStorage.setItem(TURN_BOOKMARKS_STORAGE_KEY, "{not valid json!!!");
    expect(getSessionBookmarks("sess_corrupt").size).toBe(0);

    mockStorage.setItem(TURN_BOOKMARKS_STORAGE_KEY, JSON.stringify([1, 2, 3]));
    expect(getSessionBookmarks("sess_corrupt").size).toBe(0);

    mockStorage.setItem(
      TURN_BOOKMARKS_STORAGE_KEY,
      JSON.stringify({
        sess_partial: {
          updatedAt: 1000,
          entries: {
            "2": { turnIndex: 2, createdAt: 1000 },
            "-5": { turnIndex: -5, createdAt: 1000 },
            bad: "not-an-object",
          },
        },
        sess_broken: null,
      }),
    );
    expect(Array.from(getSessionBookmarks("sess_partial"))).toEqual([2]);
    expect(getSessionBookmarks("sess_broken").size).toBe(0);

    // Throwing storage falls back to in-memory store without crashing
    const throwingStorage: Storage = {
      length: 0,
      clear: () => {
        throw new Error("SecurityError");
      },
      getItem: () => {
        throw new Error("SecurityError");
      },
      key: () => null,
      removeItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    Object.defineProperty(globalThis, "localStorage", {
      value: throwingStorage,
      configurable: true,
      writable: true,
    });
    (globalThis.window as unknown as { localStorage: Storage }).localStorage = throwingStorage;
    resetTurnBookmarksMemoryForTest();

    expect(() => toggleTurnBookmark("sess_mem", 3)).not.toThrow();
    expect(isTurnBookmarked("sess_mem", 3)).toBe(true);
  });

  it("enforces bounded LRU eviction per session at TURN_BOOKMARKS_MAX_SESSIONS", () => {
    let now = 1_750_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => {
      now += 10;
      return now;
    });

    const totalSessions = TURN_BOOKMARKS_MAX_SESSIONS + 6;
    for (let i = 1; i <= totalSessions; i++) {
      toggleTurnBookmark(`sess_${i}`, 1);
      // Touch sess_1 right before overflow so LRU keeps it alive while evicting sess_2..sess_7
      if (i === TURN_BOOKMARKS_MAX_SESSIONS) {
        toggleTurnBookmark("sess_1", 2);
      }
    }

    // Reload from persisted JSON to confirm storage itself is strictly bounded
    const raw = mockStorage.getItem(TURN_BOOKMARKS_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const persisted = JSON.parse(raw!) as Record<string, unknown>;
    expect(Object.keys(persisted).length).toBe(TURN_BOOKMARKS_MAX_SESSIONS);

    // sess_1 was touched recently so it survived; sess_2..sess_7 were evicted
    expect(getSessionBookmarks("sess_1").has(1)).toBe(true);
    expect(getSessionBookmarks("sess_1").has(2)).toBe(true);
    expect(getSessionBookmarks("sess_2").size).toBe(0);
    expect(getSessionBookmarks("sess_7").size).toBe(0);
    expect(getSessionBookmarks(`sess_${totalSessions}`).has(1)).toBe(true);
  });

  it("notifies subscribers and dispatches custom window event for Split View sync", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeTurnBookmarks(listener);

    toggleTurnBookmark("sess_split", 5);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(dispatchedEvents).toHaveLength(1);
    expect(dispatchedEvents[0]?.type).toBe(TURN_BOOKMARKS_EVENT);
    expect(dispatchedEvents[0]?.detail).toEqual({
      sessionId: "sess_split",
      turnIndex: 5,
      action: "add",
    });

    toggleTurnBookmark("sess_split", 5);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(dispatchedEvents[1]?.detail).toEqual({
      sessionId: "sess_split",
      turnIndex: 5,
      action: "remove",
    });

    unsubscribe();
    toggleTurnBookmark("sess_split", 6);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
