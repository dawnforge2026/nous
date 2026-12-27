import { useSyncExternalStore } from "react";
import type { SessionDerivedState } from "./api.js";

export const SESSION_READ_STATE_STORAGE_KEY = "nous.session.readState.v1";
export const SESSION_READ_STATE_MAX_ENTRIES = 200;
export const SUBSTANTIVE_BACKGROUND_TURN_MIN_MS = 15_000;

export type SessionUnseenStatus = "completed" | "error";

export interface SessionLaneUnseenRecord {
  laneKey: string;
  status: SessionUnseenStatus;
  sessionId: string;
  updatedAt: number;
}

const memoryUnseenByLane = new Map<string, SessionLaneUnseenRecord>();
const listeners = new Set<() => void>();
let storeVersion = 0;
let hydratedFromStorage = false;

function notifyListeners(): void {
  storeVersion += 1;
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors
    }
  }
}

function normalizeLaneKey(raw: string | null | undefined): string {
  return typeof raw === "string" ? raw.trim() : "";
}

function hydrateFromLocalStorageOnce(): void {
  if (hydratedFromStorage) return;
  hydratedFromStorage = true;
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") return;
  try {
    const raw = window.localStorage.getItem(SESSION_READ_STATE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;

    const valid: SessionLaneUnseenRecord[] = [];
    for (const [laneKey, val] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanKey = normalizeLaneKey(laneKey);
      if (!cleanKey || !val || typeof val !== "object") continue;
      const obj = val as Record<string, unknown>;
      const status =
        obj.status === "completed" || obj.status === "error" ? obj.status : null;
      if (!status) continue;
      const sessionId =
        typeof obj.sessionId === "string" && obj.sessionId.trim().length > 0
          ? obj.sessionId.trim()
          : cleanKey;
      const updatedAt =
        typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt)
          ? Math.trunc(obj.updatedAt)
          : Date.now();
      valid.push({ laneKey: cleanKey, status, sessionId, updatedAt });
    }

    valid.sort((a, b) => a.updatedAt - b.updatedAt);
    const trimmed = valid.slice(-SESSION_READ_STATE_MAX_ENTRIES);
    for (const item of trimmed) {
      if (!memoryUnseenByLane.has(item.laneKey)) {
        memoryUnseenByLane.set(item.laneKey, item);
      }
    }
  } catch {
    // Ignore corrupt or restricted localStorage
  }
}

function persistToLocalStorage(): void {
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") return;
  try {
    if (memoryUnseenByLane.size === 0) {
      window.localStorage.removeItem(SESSION_READ_STATE_STORAGE_KEY);
      return;
    }
    const payload: Record<string, { status: SessionUnseenStatus; sessionId: string; updatedAt: number }> = {};
    for (const [laneKey, rec] of memoryUnseenByLane.entries()) {
      payload[laneKey] = {
        status: rec.status,
        sessionId: rec.sessionId,
        updatedAt: rec.updatedAt,
      };
    }
    window.localStorage.setItem(SESSION_READ_STATE_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore quota or privacy storage restrictions
  }
}

function evictOverflowEntries(): void {
  while (memoryUnseenByLane.size > SESSION_READ_STATE_MAX_ENTRIES) {
    const oldestKey = memoryUnseenByLane.keys().next().value;
    if (!oldestKey) break;
    memoryUnseenByLane.delete(oldestKey);
  }
}

/**
 * Marks a logical session lane as having an unseen background completion or error.
 */
export function markSessionLaneUnseen(
  laneKey: string,
  status: SessionUnseenStatus,
  sessionId?: string,
  nowMs = Date.now(),
): void {
  const cleanKey = normalizeLaneKey(laneKey);
  if (!cleanKey) return;
  hydrateFromLocalStorageOnce();
  const cleanSessionId = normalizeLaneKey(sessionId) || cleanKey;
  const existing = memoryUnseenByLane.get(cleanKey);
  if (
    existing &&
    existing.status === status &&
    existing.sessionId === cleanSessionId
  ) {
    // Refresh LRU timestamp without churning listeners unnecessarily
    memoryUnseenByLane.delete(cleanKey);
    memoryUnseenByLane.set(cleanKey, {
      laneKey: cleanKey,
      status,
      sessionId: cleanSessionId,
      updatedAt: nowMs,
    });
    persistToLocalStorage();
    return;
  }
  memoryUnseenByLane.delete(cleanKey);
  memoryUnseenByLane.set(cleanKey, {
    laneKey: cleanKey,
    status,
    sessionId: cleanSessionId,
    updatedAt: nowMs,
  });
  evictOverflowEntries();
  persistToLocalStorage();
  notifyListeners();
}

/**
 * Clears any unseen marker for a single lane key or a list of lane/segment aliases.
 * Optionally restrict clearing to a specific status (e.g. clearing premature "completed"
 * when a session enters `waiting_delegation`).
 */
export function clearSessionLaneUnseen(
  laneKeys: string | readonly (string | null | undefined)[],
  opts?: { onlyStatus?: SessionUnseenStatus },
): boolean {
  hydrateFromLocalStorageOnce();
  const keys = typeof laneKeys === "string" ? [laneKeys] : laneKeys;
  let changed = false;
  for (const raw of keys) {
    const key = normalizeLaneKey(raw);
    if (!key) continue;
    const existing = memoryUnseenByLane.get(key);
    if (!existing) continue;
    if (opts?.onlyStatus && existing.status !== opts.onlyStatus) continue;
    memoryUnseenByLane.delete(key);
    changed = true;
  }
  if (changed) {
    persistToLocalStorage();
    notifyListeners();
  }
  return changed;
}

/**
 * Reads the current unseen status for a lane key or a list of lane/segment aliases.
 * Error takes precedence over completed if multiple aliases exist.
 */
export function getSessionLaneUnseenStatus(
  laneKeys: string | readonly (string | null | undefined)[],
): SessionUnseenStatus | null {
  hydrateFromLocalStorageOnce();
  const keys = typeof laneKeys === "string" ? [laneKeys] : laneKeys;
  let foundCompleted = false;
  for (const raw of keys) {
    const key = normalizeLaneKey(raw);
    if (!key) continue;
    const rec = memoryUnseenByLane.get(key);
    if (!rec) continue;
    if (rec.status === "error") return "error";
    if (rec.status === "completed") foundCompleted = true;
  }
  return foundCompleted ? "completed" : null;
}

export function subscribeSessionReadState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSessionReadStateVersion(): number {
  hydrateFromLocalStorageOnce();
  return storeVersion;
}

export function useSessionLaneUnseenStatus(
  laneKeys: string | readonly (string | null | undefined)[],
): SessionUnseenStatus | null {
  useSyncExternalStore(
    subscribeSessionReadState,
    getSessionReadStateVersion,
    getSessionReadStateVersion,
  );
  return getSessionLaneUnseenStatus(laneKeys);
}

/**
 * Resets in-memory unseen store state cleanly (used in unit tests to verify reload persistence).
 */
export function resetSessionReadStateForTests(opts?: { clearStorage?: boolean }): void {
  memoryUnseenByLane.clear();
  hydratedFromStorage = false;
  if (
    opts?.clearStorage &&
    typeof window !== "undefined" &&
    typeof window.localStorage !== "undefined"
  ) {
    try {
      window.localStorage.removeItem(SESSION_READ_STATE_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }
  notifyListeners();
}

export interface BackgroundTurnNotificationInput {
  outcome: "completed" | "error";
  isActiveRouteSession: boolean;
  isDocumentHidden: boolean;
  isTauri: boolean;
  durationMs: number;
  resumedFromAsyncCallback: boolean;
  isDelegatedChild?: boolean;
  derivedState?: SessionDerivedState | null;
  activeDelegationsCount?: number;
  pendingWakeupsCount?: number;
  pendingAttentionCount?: number;
}

export interface BackgroundTurnNotificationDecision {
  markUnseen: SessionUnseenStatus | null;
  shouldToast: boolean;
  shouldNativeNotify: boolean;
  toastTitle: string;
}

/**
 * Pure gating policy for background task completion & error feedback:
 * - Foreground focused active session -> silent (user is watching live).
 * - Internal delegated child sessions (`isDelegatedChild`) -> silent at top-level.
 * - Background/unfocused completion while still waiting on delegation/wakeup/needs_you -> silent.
 * - Background/unfocused settled completion -> marks `unseenCompleted` badge; fires Toast only
 *   for substantive turns (`durationMs >= 15s` or resumed from delegation/wakeup callback),
 *   and native desktop notification only when `isTauri && isDocumentHidden`.
 * - Background/unfocused unrecovered error -> marks `unseenError` + Toast + native notification when hidden.
 */
export function evaluateBackgroundTurnNotification(
  input: BackgroundTurnNotificationInput,
): BackgroundTurnNotificationDecision {
  if (input.isDelegatedChild) {
    return {
      markUnseen: null,
      shouldToast: false,
      shouldNativeNotify: false,
      toastTitle: "",
    };
  }

  const isForegroundFocused = input.isActiveRouteSession && !input.isDocumentHidden;
  if (isForegroundFocused) {
    return {
      markUnseen: null,
      shouldToast: false,
      shouldNativeNotify: false,
      toastTitle: "",
    };
  }

  if (input.outcome === "error") {
    return {
      markUnseen: "error",
      shouldToast: true,
      shouldNativeNotify: Boolean(input.isTauri && input.isDocumentHidden),
      toastTitle: "任务执行异常",
    };
  }

  const stillWaiting =
    input.derivedState === "waiting_delegation" ||
    input.derivedState === "waiting_wakeup" ||
    input.derivedState === "needs_you" ||
    (input.activeDelegationsCount ?? 0) > 0 ||
    (input.pendingWakeupsCount ?? 0) > 0 ||
    (input.pendingAttentionCount ?? 0) > 0;

  if (stillWaiting) {
    return {
      markUnseen: null,
      shouldToast: false,
      shouldNativeNotify: false,
      toastTitle: "",
    };
  }

  const safeDuration =
    typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
      ? Math.max(0, input.durationMs)
      : 0;
  const isSubstantive =
    Boolean(input.resumedFromAsyncCallback) ||
    safeDuration >= SUBSTANTIVE_BACKGROUND_TURN_MIN_MS;

  return {
    markUnseen: "completed",
    shouldToast: isSubstantive,
    shouldNativeNotify: Boolean(isSubstantive && input.isTauri && input.isDocumentHidden),
    toastTitle: "任务已完成",
  };
}
