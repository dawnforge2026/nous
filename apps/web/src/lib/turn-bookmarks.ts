import { useCallback, useSyncExternalStore } from "react";
import {
  deleteBookmarkApi,
  fetchBookmarks,
  upsertBookmarkApi,
  type TurnBookmarkDto,
} from "./api.js";

export const TURN_BOOKMARKS_STORAGE_KEY = "nous.turn.bookmarks.v1";
export const TURN_BOOKMARKS_MIGRATED_PREFIX = "nous.turn.bookmarks.migrated.v1:";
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
  action: "add" | "remove" | "clear" | "sync";
}

export interface TurnBookmarksSyncAdapter {
  fetchBookmarks: (hubUrl: string, opts?: { sessionId?: string }) => Promise<{ bookmarks: TurnBookmarkDto[] }>;
  upsertBookmark: (hubUrl: string, sessionId: string, turnIndex: number, note?: string) => Promise<{ bookmark: TurnBookmarkDto }>;
  deleteBookmark: (hubUrl: string, sessionId: string, turnIndex: number) => Promise<{ ok: true; deleted: boolean }>;
}

const defaultSyncAdapter: TurnBookmarksSyncAdapter = {
  fetchBookmarks: (hubUrl, opts) => fetchBookmarks(hubUrl, opts),
  upsertBookmark: (hubUrl, sessionId, turnIndex, note) =>
    upsertBookmarkApi(hubUrl, sessionId, turnIndex, note),
  deleteBookmark: (hubUrl, sessionId, turnIndex) =>
    deleteBookmarkApi(hubUrl, sessionId, turnIndex),
};

const listeners = new Set<() => void>();
const EMPTY_SET: ReadonlySet<number> = new Set<number>();

// In-memory store synchronized with localStorage; also serves as fallback if storage is unavailable/restricted.
let memoryStore = new Map<string, SessionTurnBookmarksRecord>();
let lastObservedRaw: string | null | undefined = undefined;
let storeVersion = 0;
let snapshotCacheVersion = -1;
const sessionSetCache = new Map<string, Set<number>>();
let windowListenersAttached = false;

// Hub sync state
let activeHubUrl: string | null = null;
const unsupportedHubUrls = new Set<string>();
const migratedHubUrls = new Set<string>();
const inFlightSyncByHub = new Map<string, Promise<void>>();
let syncAdapter: TurnBookmarksSyncAdapter = defaultSyncAdapter;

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

function isHttp404Error(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  return /\b404\b/.test(msg) || /not\s+found/i.test(msg);
}

function normalizeHubKey(hubUrl: string | null | undefined): string | null {
  if (typeof hubUrl !== "string") return null;
  const clean = hubUrl.trim().replace(/\/+$/, "");
  return clean.length > 0 ? clean : null;
}

function hasHubMigrated(hubKey: string): boolean {
  if (migratedHubUrls.has(hubKey)) return true;
  const storage = getSafeStorage();
  if (!storage) return false;
  try {
    return storage.getItem(`${TURN_BOOKMARKS_MIGRATED_PREFIX}${hubKey}`) === "1";
  } catch {
    return false;
  }
}

function markHubMigrated(hubKey: string): void {
  migratedHubUrls.add(hubKey);
  const storage = getSafeStorage();
  if (!storage) return;
  try {
    storage.setItem(`${TURN_BOOKMARKS_MIGRATED_PREFIX}${hubKey}`, "1");
  } catch {
    // ignore storage quota errors
  }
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
 * Configures the active Hub URL used for optimistic server-synced bookmark writes.
 */
export function configureTurnBookmarksHub(hubUrl: string | null): void {
  activeHubUrl = normalizeHubKey(hubUrl);
}

/**
 * Syncs turn bookmarks with Hub `/api/v1/bookmarks`, performing a seamless one-time migration
 * of any pre-existing `localStorage` bookmarks to Hub on first connect, while gracefully
 * falling back to local-only mode if the connected Hub returns 404.
 */
export async function syncTurnBookmarksFromHub(
  hubUrl: string,
  opts?: { sessionId?: string },
): Promise<{ synced: boolean; migratedCount: number; unsupported?: boolean }> {
  const hubKey = normalizeHubKey(hubUrl);
  if (!hubKey) return { synced: false, migratedCount: 0 };
  activeHubUrl = hubKey;

  if (unsupportedHubUrls.has(hubKey)) {
    return { synced: false, migratedCount: 0, unsupported: true };
  }

  const dedupKey = opts?.sessionId ? `${hubKey}::${opts.sessionId}` : hubKey;
  let migratedCount = 0;

  const runSync = async (): Promise<void> => {
    syncFromStorageIfChanged();
    let remoteRes: { bookmarks: TurnBookmarkDto[] };
    try {
      remoteRes = await syncAdapter.fetchBookmarks(hubKey, opts?.sessionId ? { sessionId: opts.sessionId } : undefined);
    } catch (err) {
      if (isHttp404Error(err)) {
        unsupportedHubUrls.add(hubKey);
      }
      return;
    }

    const remoteBookmarks = Array.isArray(remoteRes.bookmarks) ? remoteRes.bookmarks : [];
    const remoteKeys = new Set(remoteBookmarks.map((b) => `${b.sessionId}:${b.turnIndex}`));

    // Seamless one-time migration of pre-existing localStorage bookmarks to Hub on full sync
    if (!opts?.sessionId && !hasHubMigrated(hubKey)) {
      const localItems: Array<{ sessionId: string; entry: TurnBookmarkEntry }> = [];
      for (const [sid, rec] of memoryStore.entries()) {
        for (const entry of Object.values(rec.entries)) {
          if (!remoteKeys.has(`${sid}:${entry.turnIndex}`)) {
            localItems.push({ sessionId: sid, entry });
          }
        }
      }
      for (const item of localItems) {
        try {
          const res = await syncAdapter.upsertBookmark(
            hubKey,
            item.sessionId,
            item.entry.turnIndex,
            item.entry.note,
          );
          remoteBookmarks.push(res.bookmark);
          remoteKeys.add(`${res.bookmark.sessionId}:${res.bookmark.turnIndex}`);
          migratedCount += 1;
        } catch (err) {
          if (isHttp404Error(err)) {
            // Session may have been deleted on Hub or older Hub — skip gracefully
            continue;
          }
        }
      }
      markHubMigrated(hubKey);
    }

    // Reconcile remote bookmarks into local mirror
    if (opts?.sessionId) {
      const sid = normalizeSessionId(opts.sessionId);
      if (sid) {
        const entries: Record<string, TurnBookmarkEntry> = {};
        let maxUpdated = 0;
        for (const b of remoteBookmarks) {
          if (b.sessionId !== sid || !isValidTurnIndex(b.turnIndex)) continue;
          const note = b.note?.trim() || undefined;
          entries[String(b.turnIndex)] = {
            turnIndex: b.turnIndex,
            ...(note ? { note } : {}),
            createdAt: b.createdAt,
          };
          maxUpdated = Math.max(maxUpdated, b.updatedAt || b.createdAt);
        }
        memoryStore.delete(sid);
        if (Object.keys(entries).length > 0) {
          memoryStore.set(sid, { entries, updatedAt: maxUpdated || Date.now() });
        }
        persistStore({ sessionId: sid, action: "sync" });
      }
    } else {
      const bySession = new Map<string, SessionTurnBookmarksRecord>();
      for (const b of remoteBookmarks) {
        const sid = normalizeSessionId(b.sessionId);
        if (!sid || !isValidTurnIndex(b.turnIndex)) continue;
        const existing = bySession.get(sid) ?? { entries: {}, updatedAt: 0 };
        const note = b.note?.trim() || undefined;
        existing.entries[String(b.turnIndex)] = {
          turnIndex: b.turnIndex,
          ...(note ? { note } : {}),
          createdAt: b.createdAt,
        };
        existing.updatedAt = Math.max(existing.updatedAt, b.updatedAt || b.createdAt);
        bySession.set(sid, existing);
      }
      // Replace local mirror with server truth (retaining LRU order oldest -> newest)
      const sortedSessions = [...bySession.entries()].sort(
        (a, b) => a[1].updatedAt - b[1].updatedAt,
      );
      memoryStore = new Map(sortedSessions);
      persistStore({ sessionId: "*", action: "sync" });
    }
  };

  const existingPromise = inFlightSyncByHub.get(dedupKey);
  if (existingPromise) {
    await existingPromise;
    return { synced: !unsupportedHubUrls.has(hubKey), migratedCount };
  }

  const p = runSync().finally(() => {
    inFlightSyncByHub.delete(dedupKey);
  });
  inFlightSyncByHub.set(dedupKey, p);
  await p;
  return {
    synced: !unsupportedHubUrls.has(hubKey),
    migratedCount,
    ...(unsupportedHubUrls.has(hubKey) ? { unsupported: true } : {}),
  };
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
 * Optimistically updates the local mirror and syncs in background with Hub when connected.
 * Returns `true` if the turn is now bookmarked, `false` if it was removed.
 */
export function toggleTurnBookmark(
  sessionId: string,
  turnIndex: number,
  note?: string,
  opts?: { hubUrl?: string },
): boolean {
  const sid = normalizeSessionId(sessionId);
  if (!sid || !isValidTurnIndex(turnIndex)) return false;
  syncFromStorageIfChanged();

  const now = Date.now();
  const key = String(turnIndex);
  const existing = memoryStore.get(sid);
  const entries: Record<string, TurnBookmarkEntry> = existing ? { ...existing.entries } : {};

  let added: boolean;
  const cleanNote = typeof note === "string" && note.trim() ? note.trim() : undefined;
  if (entries[key]) {
    delete entries[key];
    added = false;
  } else {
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

  const targetHub = normalizeHubKey(opts?.hubUrl) ?? activeHubUrl;
  if (targetHub && !unsupportedHubUrls.has(targetHub)) {
    const op = added
      ? syncAdapter.upsertBookmark(targetHub, sid, turnIndex, cleanNote)
      : syncAdapter.deleteBookmark(targetHub, sid, turnIndex);
    void op.catch((err) => {
      if (isHttp404Error(err)) {
        // Older Hub without bookmark endpoints — gracefully keep local mirror
        if (err instanceof Error && /\/bookmarks/.test(err.message)) {
          unsupportedHubUrls.add(targetHub);
        }
      }
    });
  }

  return added;
}

/**
 * Removes all bookmarks for `sessionId`.
 */
export function clearSessionBookmarks(sessionId: string): void {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return;
  syncFromStorageIfChanged();
  const existing = memoryStore.get(sid);
  if (!existing) return;
  const turnIndices = Object.values(existing.entries).map((e) => e.turnIndex);
  memoryStore.delete(sid);
  persistStore({
    sessionId: sid,
    action: "clear",
  });
  if (activeHubUrl && !unsupportedHubUrls.has(activeHubUrl)) {
    const hub = activeHubUrl;
    for (const ti of turnIndices) {
      void syncAdapter.deleteBookmark(hub, sid, ti).catch(() => {});
    }
  }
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
 * Automatically syncs across Split View panes, browser tabs, and Hub server state.
 */
export function useSessionBookmarks(sessionId: string): ReadonlySet<number> {
  const getSnapshot = useCallback(
    () => getCachedSessionBookmarkSet(sessionId),
    [sessionId],
  );
  return useSyncExternalStore(subscribeTurnBookmarks, getSnapshot, getSnapshot);
}

/**
 * Overrides the Hub sync adapter (for isolated unit tests).
 */
export function setTurnBookmarksSyncAdapterForTest(adapter?: TurnBookmarksSyncAdapter): void {
  syncAdapter = adapter ?? defaultSyncAdapter;
}

/**
 * Resets internal memory cache and Hub sync flags (for isolated unit tests).
 */
export function resetTurnBookmarksMemoryForTest(): void {
  memoryStore = new Map();
  lastObservedRaw = undefined;
  storeVersion += 1;
  snapshotCacheVersion = -1;
  sessionSetCache.clear();
  activeHubUrl = null;
  unsupportedHubUrls.clear();
  migratedHubUrls.clear();
  inFlightSyncByHub.clear();
  syncAdapter = defaultSyncAdapter;
}
