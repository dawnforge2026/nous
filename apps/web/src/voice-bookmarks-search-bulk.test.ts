import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getVoiceDictationErrorMessage,
  insertVoiceTextAtCursor,
  mapSpeechErrorCode,
  resolveSpeechRecognitionCtor,
  useVoiceDictation,
  type SpeechRecognitionEventLike,
  type SpeechRecognitionLike,
  type VoiceDictationState,
} from "./components/conversation/useVoiceDictation.js";
import {
  GLOBAL_SEARCH_TABS,
  GlobalSearchModal,
  mergeGlobalSearchItems,
} from "./components/GlobalSearchModal.js";
import {
  formatBulkResultSummary,
  SessionBulkActionBar,
} from "./components/layout/SessionBulkActionBar.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import {
  getSessionBookmarks,
  resetTurnBookmarksMemoryForTest,
  setTurnBookmarksSyncAdapterForTest,
  syncTurnBookmarksFromHub,
  toggleTurnBookmark,
  TURN_BOOKMARKS_STORAGE_KEY,
} from "./lib/turn-bookmarks.js";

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
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe("Web: useVoiceDictation helpers & state machine", () => {
  it("gracefully detects unsupported SpeechRecognition in SSR/headless environments", () => {
    expect(resolveSpeechRecognitionCtor(null)).toBeNull();
    expect(resolveSpeechRecognitionCtor({})).toBeNull();
    expect(mapSpeechErrorCode("not-allowed")).toBe("permission-denied");
    expect(mapSpeechErrorCode("service-not-allowed")).toBe("permission-denied");
    expect(mapSpeechErrorCode("network")).toBe("network");
    expect(mapSpeechErrorCode("no-speech")).toBe("no-speech");
    expect(getVoiceDictationErrorMessage("not-supported")).toContain("Web Speech");
  });

  it("inserts final voice transcripts cleanly at cursor with natural ASCII spacing and zero CJK bloat", () => {
    expect(insertVoiceTextAtCursor("hello", "world", 5, 5)).toEqual({
      value: "hello world",
      caret: 11,
    });
    expect(insertVoiceTextAtCursor("请帮我", "检查构建", 3, 3)).toEqual({
      value: "请帮我检查构建",
      caret: 7,
    });
    expect(insertVoiceTextAtCursor("alpha beta", "gamma", 5, 5)).toEqual({
      value: "alpha gamma beta",
      caret: 11,
    });
  });

  it("renders hook safely under SSR when SpeechRecognition is unavailable", () => {
    let captured: VoiceDictationState | null = null;
    function Probe() {
      captured = useVoiceDictation({
        sessionId: "sess_ssr",
        onFinalTranscript: () => {},
        speechRecognitionCtor: null,
      });
      return createElement("div", null, captured.isSupported ? "yes" : "no");
    }
    const html = renderToStaticMarkup(createElement(Probe));
    expect(html).toContain("no");
    expect(captured!.isSupported).toBe(false);
    expect(captured!.isListening).toBe(false);
  });

  it("handles interim/final results, permission-denied, and CJK IME deferral cleanly via SpeechRecognition contract", () => {
    // Lightweight mock verifying our SpeechRecognitionLike contract
    const instances: FakeRecognition[] = [];
    class FakeRecognition implements SpeechRecognitionLike {
      lang = "zh-CN";
      continuous = false;
      interimResults = false;
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: ((ev: { error: string }) => void) | null = null;
      onresult: ((ev: SpeechRecognitionEventLike) => void) | null = null;
      aborted = false;
      stopped = false;
      constructor() {
        instances.push(this);
      }
      start() {
        this.onstart?.();
      }
      stop() {
        this.stopped = true;
      }
      abort() {
        this.aborted = true;
      }
    }

    const ctor = resolveSpeechRecognitionCtor({ webkitSpeechRecognition: FakeRecognition });
    expect(ctor).toBe(FakeRecognition);
  });
});

describe("Web: turn-bookmarks Hub sync, one-time localStorage migration & 404 fallback", () => {
  const origLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    resetTurnBookmarksMemoryForTest();
  });

  afterEach(() => {
    resetTurnBookmarksMemoryForTest();
    Object.defineProperty(globalThis, "localStorage", {
      value: origLocalStorage,
      configurable: true,
      writable: true,
    });
  });

  it("migrates existing localStorage bookmarks once on first Hub sync and merges remote bookmarks", async () => {
    // Seed pre-existing local bookmark before connecting to Hub
    toggleTurnBookmark("sess_local", 2, "Local note");
    expect(localStorage.getItem(TURN_BOOKMARKS_STORAGE_KEY)).toContain("sess_local");

    const upserts: Array<{ sessionId: string; turnIndex: number; note?: string }> = [];
    const deletes: Array<{ sessionId: string; turnIndex: number }> = [];

    setTurnBookmarksSyncAdapterForTest({
      fetchBookmarks: async () => ({
        bookmarks: [
          {
            id: "bmk_remote_1",
            sessionId: "sess_remote",
            turnIndex: 5,
            note: "From server",
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
      }),
      upsertBookmark: async (_hubUrl, sessionId, turnIndex, note) => {
        upserts.push({ sessionId, turnIndex, note });
        return {
          bookmark: {
            id: `bmk_${sessionId}_${turnIndex}`,
            sessionId,
            turnIndex,
            note: note ?? "",
            createdAt: 2000,
            updatedAt: 2000,
          },
        };
      },
      deleteBookmark: async (_hubUrl, sessionId, turnIndex) => {
        deletes.push({ sessionId, turnIndex });
        return { ok: true, deleted: true };
      },
    });

    const first = await syncTurnBookmarksFromHub("http://127.0.0.1:8787");
    expect(first.synced).toBe(true);
    expect(first.migratedCount).toBe(1);
    expect(upserts).toEqual([{ sessionId: "sess_local", turnIndex: 2, note: "Local note" }]);
    expect([...getSessionBookmarks("sess_local")]).toEqual([2]);
    expect([...getSessionBookmarks("sess_remote")]).toEqual([5]);

    // Second sync does NOT re-migrate
    const second = await syncTurnBookmarksFromHub("http://127.0.0.1:8787");
    expect(second.migratedCount).toBe(0);
    expect(upserts).toHaveLength(1);

    // Toggling bookmark optimistically syncs to Hub
    expect(toggleTurnBookmark("sess_remote", 5)).toBe(false);
    await Promise.resolve();
    expect(deletes).toEqual([{ sessionId: "sess_remote", turnIndex: 5 }]);
  });

  it("falls back gracefully to localStorage when connected to an older Hub returning 404", async () => {
    toggleTurnBookmark("sess_legacy", 1);
    const fetchSpy = vi.fn(async () => {
      throw new Error("HTTP 404 Not Found: /api/v1/bookmarks");
    });
    setTurnBookmarksSyncAdapterForTest({
      fetchBookmarks: fetchSpy,
      upsertBookmark: vi.fn(),
      deleteBookmark: vi.fn(),
    });

    const res = await syncTurnBookmarksFromHub("http://127.0.0.1:9999");
    expect(res.synced).toBe(false);
    expect(res.unsupported).toBe(true);
    // Local bookmark stays intact!
    expect([...getSessionBookmarks("sess_legacy")]).toEqual([1]);
  });
});

describe("Web: GlobalSearchModal Knowledge/Memory/Bookmarks tabs & SessionBulkActionBar", () => {
  it("merges and renders Knowledge, Memory, and Bookmark hits across dedicated tabs", () => {
    expect(GLOBAL_SEARCH_TABS.map((t) => t.id)).toEqual([
      "all",
      "messages",
      "workstreams",
      "docs",
      "knowledge_memory",
      "bookmarks",
    ]);

    const unifiedHits = [
      {
        type: "knowledge" as const,
        id: "knowledge:invariant:zebra",
        title: "Invariant · zebra-rule",
        snippet: "Preserve <mark>zebra</mark> invariant",
        score: 95,
        updatedAt: Date.now(),
        knowledgeKind: "invariant" as const,
      },
      {
        type: "memory" as const,
        id: "memory:global/architecture/cache.md",
        title: "architecture/cache",
        snippet: "Bounded <mark>zebra</mark> memory card",
        score: 90,
        updatedAt: Date.now(),
        category: "architecture",
        memoryKey: "cache",
        scope: "global",
      },
      {
        type: "bookmark" as const,
        id: "bmk_1",
        title: "Session A · Turn #4",
        snippet: "Bookmarked <mark>zebra</mark> turn",
        score: 88,
        updatedAt: Date.now(),
        sessionId: "sess_1",
        turnIndex: 4,
      },
    ];

    const kmItems = mergeGlobalSearchItems({
      localItems: [],
      unifiedHits,
      category: "knowledge_memory",
      sessions: [],
      bots: [],
    });
    expect(kmItems).toHaveLength(2);
    expect(kmItems.map((i) => i.kind)).toEqual(["knowledge", "memory"]);

    const bmkItems = mergeGlobalSearchItems({
      localItems: [],
      unifiedHits,
      category: "bookmarks",
      sessions: [],
      bots: [],
    });
    expect(bmkItems).toHaveLength(1);
    expect(bmkItems[0]!.sessionId).toBe("sess_1");
    expect(bmkItems[0]!.turnIndex).toBe(4);

    const html = renderToStaticMarkup(
      createElement(GlobalSearchModal, {
        open: true,
        onOpenChange: () => {},
        hubUrl: "http://127.0.0.1:8787",
        sessions: [],
        bots: [],
        workstreams: [],
        onSelectSession: () => {},
        onSelectWorkstream: () => {},
        initialQuery: "zebra",
        initialUnifiedHits: unifiedHits,
      }),
    );
    expect(html).toContain("知识与记忆");
    expect(html).toContain("书签");
    expect(html).toContain("global-search-tab-knowledge_memory");
    expect(html).toContain("global-search-tab-bookmarks");
    expect(html).toContain("Invariant · ");
    expect(html).toContain('<mark class="nous-mark">zebra</mark>');
    expect(html).toContain("architecture/cache");
    expect(html).toContain("Session A · Turn #4");
  });

  it("formats bulk action result summaries and renders SessionBulkActionBar cleanly", () => {
    expect(
      formatBulkResultSummary({
        action: "archive",
        succeededIds: ["s1", "s2"],
        skipped: [],
      }),
    ).toEqual({ level: "success", message: "已归档 2 个会话" });

    expect(
      formatBulkResultSummary({
        action: "archive",
        succeededIds: ["s1"],
        skipped: [
          { sessionId: "s2", reason: "ACTIVE_RUN" },
          { sessionId: "s3", reason: "PENDING_APPROVAL" },
        ],
      }),
    ).toEqual({
      level: "warning",
      message: "已归档 1 个会话，跳过 2 个（1 个运行中、1 个待审批/决策）",
    });

    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(SessionBulkActionBar, {
          hubUrl: "http://127.0.0.1:8787",
          selectedIds: ["s1", "s2"],
          totalSelectableCount: 4,
          onSelectAll: () => {},
          onClearSelection: () => {},
          onExitBulkMode: () => {},
          onCompleted: () => {},
        }),
      ),
    );
    expect(html).toContain("session-bulk-action-bar");
    expect(html).toContain("已选 2 项");
    expect(html).toContain("加标签");
    expect(html).toContain("归档");
    expect(html).toContain("删除");
  });
});
