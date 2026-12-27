import { useCallback, useSyncExternalStore } from "react";

export const TURN_BOOKMARKS_STORAGE_KEY = "nous.turn.bookmarks.v1";
export const TURN_BOOKMARKS_EVENT = "nous:turn-bookmarks-changed";
export const TURN_BOOKMARKS_MAX_SESSIONS = 100;
export const TURN_BOOKMARKS_MAX_PER_SESSION = 200;

export interface TurnBookmarkEntry {
  turnIndex: number;
  note?: string;
  createdAt: number;
}

export interface SessionTurnBookmarksRecord {
  entries: Record<string, TurnBookmarkEntry>;
  updatedAt: number;
}

type PersistedBookmarkStore = Record<string, SessionTurnBookmarksRecord>;

export interface TurnBookmarksChangeDetail {
  sessionId: string;
  turnIndex?: number;
  action: "add" | "remove" | "clear";
}

const listeners = new Set<() => void>();
const EMPTY_SET: ReadonlySet<number> = new Set<number>();

// In-memory store synchronized with localStorage; also serves as fallback if storage is unavailable/restricted.
let memoryStore = new Map<string, SessionTurnBookmarksRecord>();
let lastObservedRaw: string | null | undefined = undefined;
let storeVersion = 0;
let snapshotCacheVersion = -1;
const sessionSetCache = new Map<string, Set<number>>();
let windowListenersAttached = false;

function getSafeStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Restricted storage environment (e.g. sandboxed iframe or privacy mode)
  }
  return null;
}

function normalizeSessionId(sessionId: string): string {
  return typeof sessionId === "string" ? sessionId.trim() : "";
}

function isValidTurnIndex(turnIndex: number): boolean {
  return typeof turnIndex === "number" && Number.isInteger(turnIndex) && turnIndex >= 0;
}

function parsePersistedStore(raw: string): Map<string, SessionTurnBookmarksRecord> {
  const next = new Map<string, SessionTurnBookmarksRecord>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return next;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return next;
  }

  const validRecords: Array<{ sessionId: string; record: SessionTurnBookmarksRecord }> = [];
  for (const [rawSessionId, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
    const sessionId = normalizeSessionId(rawSessionId);
    if (!sessionId || !rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;

    const obj = rawVal as Record<string, unknown>;
    const rawEntries = obj.entries;
    if (!rawEntries || typeof rawEntries !== "object" || Array.isArray(rawEntries)) continue;

    const entries: Record<string, TurnBookmarkEntry> = {};
    const validEntries: TurnBookmarkEntry[] = [];
    for (const [rawKey, rawEntry] of Object.entries(rawEntries as Record<string, unknown>)) {
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
      const e = rawEntry as Record<string, unknown>;
      const turnIndex =
        typeof e.turnIndex === "number" ? e.turnIndex : Number.parseInt(rawKey, 10);
      if (!isValidTurnIndex(turnIndex)) continue;
      const createdAt =
        typeof e.createdAt === "number" && Number.isFinite(e.createdAt) ? e.createdAt : 0;
      const note = typeof e.note === "string" && e.note.trim() ? e.note.trim() : undefined;
      validEntries.push({
        turnIndex,
        ...(note ? { note } : {}),
        createdAt,
      });
    }

    if (validEntries.length === 0) continue;

    // Keep most recently created entries within per-session cap
    if (validEntries.length > TURN_BOOKMARKS_MAX_PER_SESSION) {
      validEntries.sort((a, b) => a.createdAt - b.createdAt);
      validEntries.splice(0, validEntries.length - TURN_BOOKMARKS_MAX_PER_SESSION);
    }
    for (const entry of validEntries) {
      entries[String(entry.turnIndex)] = entry;
    }

    const updatedAt =
      typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0;
    validRecords.push({
      sessionId,
      record: { entries, updatedAt },
    });
  }

  // Sort oldest -> newest so Map insertion order reflects LRU recency
  validRecords.sort((a, b) => a.record.updatedAt - b.record.updatedAt);
  const trimmed =
    validRecords.length > TURN_BOOKMARKS_MAX_SESSIONS
      ? validRecords.slice(-TURN_BOOKMARKS_MAX_SESSIONS)
      : validRecords;
  for (const item of trimmed) {
    next.set(item.sessionId, item.record);
  }
  return next;
}

function syncFromStorageIfChanged(): void {
  const storage = getSafeStorage();
  if (!storage) return;
  let raw: string | null = null;
  try {
    raw = storage.getItem(TURN_BOOKMARKS_STORAGE_KEY);
  } catch {
    return;
  }
  if (raw === lastObservedRaw) return;
  lastObservedRaw = raw;
  memoryStore = raw ? parsePersistedStore(raw) : new Map();
  storeVersion += 1;
}

function evictOverflowSessions(maxSessions: number = TURN_BOOKMARKS_MAX_SESSIONS): void {
  while (memoryStore.size > maxSessions) {
    const oldestKey = memoryStore.keys().next().value;
    if (!oldestKey) break;
    memoryStore.delete(oldestKey);
  }
}

function evictOverflowTurns(record: SessionTurnBookmarksRecord): void {
  const keys = Object.keys(record.entries);
  if (keys.length <= TURN_BOOKMARKS_MAX_PER_SESSION) return;
  const sorted = keys
    .map((k) => record.entries[k]!)
    .sort((a, b) => a.createdAt - b.createdAt);
  const toKeep = sorted.slice(-TURN_BOOKMARKS_MAX_PER_SESSION);
  const nextEntries: Record<string, TurnBookmarkEntry> = {};
  for (const entry of toKeep) {
    nextEntries[String(entry.turnIndex)] = entry;
  }
  record.entries = nextEntries;
}

function persistStore(detail: TurnBookmarksChangeDetail): void {
  evictOverflowSessions();
  storeVersion += 1;
  sessionSetCache.clear();

  const storage = getSafeStorage();
  if (storage) {
    try {
      if (memoryStore.size === 0) {
        storage.removeItem(TURN_BOOKMARKS_STORAGE_KEY);
        lastObservedRaw = null;
      } else {
        const serializedObj: PersistedBookmarkStore = {};
        for (const [sid, rec] of memoryStore.entries()) {
          if (Object.keys(rec.entries).length > 0) {
            serializedObj[sid] = rec;
          }
        }
        const raw = JSON.stringify(serializedObj);
        storage.setItem(TURN_BOOKMARKS_STORAGE_KEY, raw);
        lastObservedRaw = raw;
      }
    } catch {
      // Ignore quota / security errors; keep in-memory state intact
    }
  }

  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors
    }
  }

  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(new CustomEvent<TurnBookmarksChangeDetail>(TURN_BOOKMARKS_EVENT, { detail }));
    } catch {
      // Ignore CustomEvent dispatch issues in non-DOM test shims
    }
  }
}

function ensureWindowSyncListeners(): void {
  if (windowListenersAttached || typeof window === "undefined") return;
  if (typeof window.addEventListener !== "function") return;
  windowListenersAttached = true;

  const handleExternalChange = () => {
    const prevVersion = storeVersion;
    syncFromStorageIfChanged();
    if (storeVersion !== prevVersion) {
      sessionSetCache.clear();
      for (const listener of listeners) {
        try {
          listener();
        } catch {
          // Ignore subscriber errors
        }
      }
    }
  };

  window.addEventListener("storage", (e: StorageEvent) => {
    if (e.key === null || e.key === TURN_BOOKMARKS_STORAGE_KEY) {
      handleExternalChange();
    }
  });
  window.addEventListener(TURN_BOOKMARKS_EVENT, handleExternalChange);
}

/**
 * Returns a fresh `Set<number>` of bookmarked turn indices for `sessionId`.
 */
export function getSessionBookmarks(sessionId: string): Set<number> {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return new Set<number>();
  syncFromStorageIfChanged();
  const record = memoryStore.get(sid);
  if (!record) return new Set<number>();
  const result = new Set<number>();
  for (const entry of Object.values(record.entries)) {
    if (isValidTurnIndex(entry.turnIndex)) {
      result.add(entry.turnIndex);
    }
  }
  return result;
}

/**
 * Returns sorted bookmark entries (including optional note & timestamp) for `sessionId`.
 */
export function getSessionBookmarkEntries(sessionId: string): TurnBookmarkEntry[] {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return [];
  syncFromStorageIfChanged();
  const record = memoryStore.get(sid);
  if (!record) return [];
  return Object.values(record.entries).sort((a, b) => a.turnIndex - b.turnIndex);
}

/**
 * Returns `true` if `turnIndex` is bookmarked in `sessionId`.
 */
export function isTurnBookmarked(sessionId: string, turnIndex: number): boolean {
  const sid = normalizeSessionId(sessionId);
  if (!sid || !isValidTurnIndex(turnIndex)) return false;
  syncFromStorageIfChanged();
  const record = memoryStore.get(sid);
  return Boolean(record?.entries[String(turnIndex)]);
}

/**
 * Toggles a per-turn bookmark in `sessionId`.
 * Returns `true` if the turn is now bookmarked, `false` if it was removed.
 */
export function toggleTurnBookmark(
  sessionId: string,
  turnIndex: number,
  note?: string,
): boolean {
  const sid = normalizeSessionId(sessionId);
  if (!sid || !isValidTurnIndex(turnIndex)) return false;
  syncFromStorageIfChanged();

  const now = Date.now();
  const key = String(turnIndex);
  const existing = memoryStore.get(sid);
  const entries: Record<string, TurnBookmarkEntry> = existing ? { ...existing.entries } : {};

  let added: boolean;
  if (entries[key]) {
    delete entries[key];
    added = false;
  } else {
    const cleanNote = typeof note === "string" && note.trim() ? note.trim() : undefined;
    entries[key] = {
      turnIndex,
      ...(cleanNote ? { note: cleanNote } : {}),
      createdAt: now,
    };
    added = true;
  }

  // Maintain Map insertion order as LRU (delete + set moves sessionId to newest tail)
  memoryStore.delete(sid);
  if (Object.keys(entries).length > 0) {
    const nextRecord: SessionTurnBookmarksRecord = { entries, updatedAt: now };
    evictOverflowTurns(nextRecord);
    memoryStore.set(sid, nextRecord);
  }

  persistStore({
    sessionId: sid,
    turnIndex,
    action: added ? "add" : "remove",
  });
  return added;
}

/**
 * Removes all bookmarks for `sessionId`.
 */
export function clearSessionBookmarks(sessionId: string): void {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return;
  syncFromStorageIfChanged();
  if (!memoryStore.has(sid)) return;
  memoryStore.delete(sid);
  persistStore({
    sessionId: sid,
    action: "clear",
  });
}

/**
 * Subscribes to bookmark changes (in-memory, Split View custom events, and cross-tab storage events).
 */
export function subscribeTurnBookmarks(listener: () => void): () => void {
  ensureWindowSyncListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getCachedSessionBookmarkSet(sessionId: string): ReadonlySet<number> {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return EMPTY_SET;
  syncFromStorageIfChanged();
  if (snapshotCacheVersion !== storeVersion) {
    sessionSetCache.clear();
    snapshotCacheVersion = storeVersion;
  }
  let cached = sessionSetCache.get(sid);
  if (!cached) {
    cached = getSessionBookmarks(sid);
    sessionSetCache.set(sid, cached);
  }
  return cached;
}

/**
 * React hook subscribed to persistent per-turn bookmarks for `sessionId`.
 * Automatically syncs across Split View panes and browser tabs.
 */
export function useSessionBookmarks(sessionId: string): ReadonlySet<number> {
  const getSnapshot = useCallback(
    () => getCachedSessionBookmarkSet(sessionId),
    [sessionId],
  );
  return useSyncExternalStore(subscribeTurnBookmarks, getSnapshot, getSnapshot);
}

/**
 * Resets internal memory cache (for isolated unit tests).
 */
export function resetTurnBookmarksMemoryForTest(): void {
  memoryStore = new Map();
  lastObservedRaw = undefined;
  storeVersion += 1;
  snapshotCacheVersion = -1;
  sessionSetCache.clear();
}
