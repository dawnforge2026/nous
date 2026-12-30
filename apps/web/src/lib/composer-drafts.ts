import { useSyncExternalStore } from "react";
import type { UploadedArtifactRef } from "./api.js";
import type { PendingAttachment } from "../components/conversation/helpers.js";

export function revokeAttachmentPreviewUrl(url?: string): void {
  if (
    url &&
    url.startsWith("blob:") &&
    typeof URL !== "undefined" &&
    typeof URL.revokeObjectURL === "function"
  ) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore already-revoked blob URLs
    }
  }
}

export const COMPOSER_DRAFTS_STORAGE_KEY = "nous.composer.drafts.v1";
export const COMPOSER_DRAFTS_MAX_ENTRIES = 50;
export const COMPOSER_DRAFTS_PERSIST_DEBOUNCE_MS = 250;

export interface SessionComposerDraft {
  sessionId: string;
  text: string;
  attachments: PendingAttachment[];
  updatedAt: number;
}

export interface PersistedDraftAttachment {
  id: string;
  kind: "artifact" | "local_path";
  label: string;
  mimeType?: string;
  byteSize?: number;
  artifact?: UploadedArtifactRef;
  localPath?: string;
}

export interface PersistedSessionDraft {
  text: string;
  attachments: PersistedDraftAttachment[];
  updatedAt: number;
}

const memoryDrafts = new Map<string, SessionComposerDraft>();
const listeners = new Set<() => void>();
let storeVersion = 0;
let hydratedFromStorage = false;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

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

function resolveArtifactPreviewUrl(art?: UploadedArtifactRef, hubUrl?: string): string | undefined {
  if (!art) return undefined;
  const mime = (art.mime || "").split(";")[0]?.trim().toLowerCase() ?? "";
  const isSafeImage = mime.startsWith("image/") && mime !== "image/svg+xml";
  const isSafeVideo = mime === "video/mp4" || mime === "video/webm" || mime === "video/quicktime";
  if (!isSafeImage && !isSafeVideo) return undefined;
  const raw = art.downloadUrl?.trim();
  if (!raw) return undefined;
  if (/^(?:https?:|blob:|data:)/i.test(raw)) return raw;
  if (raw.startsWith("/") && hubUrl?.trim()) {
    return `${hubUrl.trim().replace(/\/+$/, "")}${raw}`;
  }
  return raw;
}

function hasNonEmptyDraftContent(draft: Pick<SessionComposerDraft, "text" | "attachments">): boolean {
  return draft.text.trim().length > 0 || draft.attachments.length > 0;
}

function hydrateFromLocalStorageOnce(): void {
  if (hydratedFromStorage) return;
  hydratedFromStorage = true;
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") return;
  try {
    const raw = window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const entries = Object.entries(parsed as Record<string, unknown>);
    const valid: SessionComposerDraft[] = [];
    for (const [sessionId, val] of entries) {
      if (!sessionId || !val || typeof val !== "object") continue;
      const obj = val as Record<string, unknown>;
      const text = typeof obj.text === "string" ? obj.text : "";
      const updatedAt = typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : Date.now();
      const rawAtts = Array.isArray(obj.attachments) ? obj.attachments : [];
      const attachments: PendingAttachment[] = [];
      for (const item of rawAtts) {
        if (!item || typeof item !== "object") continue;
        const a = item as Record<string, unknown>;
        const id = typeof a.id === "string" ? a.id : "";
        const kind = a.kind === "artifact" || a.kind === "local_path" ? a.kind : null;
        const label = typeof a.label === "string" ? a.label : "";
        if (!id || !kind || !label) continue;
        if (kind === "artifact" && (!a.artifact || typeof a.artifact !== "object")) continue;
        if (kind === "local_path" && typeof a.localPath !== "string") continue;
        attachments.push({
          id,
          kind,
          label,
          ...(typeof a.mimeType === "string" ? { mimeType: a.mimeType } : {}),
          ...(typeof a.byteSize === "number" ? { byteSize: a.byteSize } : {}),
          ...(kind === "artifact" ? { artifact: a.artifact as UploadedArtifactRef } : {}),
          ...(kind === "local_path" ? { localPath: a.localPath as string } : {}),
          status: "ready",
        });
      }
      if (hasNonEmptyDraftContent({ text, attachments })) {
        valid.push({ sessionId, text, attachments, updatedAt });
      }
    }
    valid.sort((a, b) => a.updatedAt - b.updatedAt);
    const trimmed = valid.slice(-COMPOSER_DRAFTS_MAX_ENTRIES);
    for (const d of trimmed) {
      if (!memoryDrafts.has(d.sessionId)) {
        memoryDrafts.set(d.sessionId, d);
      }
    }
  } catch {
    // Ignore corrupt or restricted localStorage
  }
}

function serializeForStorage(): Record<string, PersistedSessionDraft> {
  const out: Record<string, PersistedSessionDraft> = {};
  for (const [sessionId, draft] of memoryDrafts.entries()) {
    const persistedAtts: PersistedDraftAttachment[] = [];
    for (const att of draft.attachments) {
      if (att.kind === "local_path" && att.localPath) {
        persistedAtts.push({
          id: att.id,
          kind: "local_path",
          label: att.label,
          ...(att.mimeType ? { mimeType: att.mimeType } : {}),
          ...(typeof att.byteSize === "number" ? { byteSize: att.byteSize } : {}),
          localPath: att.localPath,
        });
      } else if (
        att.kind === "artifact" &&
        att.artifact &&
        att.status !== "uploading" &&
        att.status !== "error"
      ) {
        persistedAtts.push({
          id: att.id,
          kind: "artifact",
          label: att.label,
          ...(att.mimeType || att.artifact.mime ? { mimeType: att.mimeType || att.artifact.mime } : {}),
          ...(typeof att.byteSize === "number"
            ? { byteSize: att.byteSize }
            : typeof att.artifact.byteSize === "number"
              ? { byteSize: att.artifact.byteSize }
              : {}),
          artifact: att.artifact,
        });
      }
    }
    if (draft.text.trim().length > 0 || persistedAtts.length > 0) {
      out[sessionId] = {
        text: draft.text,
        attachments: persistedAtts,
        updatedAt: draft.updatedAt,
      };
    }
  }
  return out;
}

export function flushComposerDraftPersistence(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") return;
  try {
    const payload = serializeForStorage();
    if (Object.keys(payload).length === 0) {
      window.localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(payload));
    }
  } catch {
    // Ignore quota or privacy storage restrictions
  }
}

function schedulePersist(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
  }
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushComposerDraftPersistence();
  }, COMPOSER_DRAFTS_PERSIST_DEBOUNCE_MS);
}

function evictOverflowDrafts(): void {
  while (memoryDrafts.size > COMPOSER_DRAFTS_MAX_ENTRIES) {
    const oldestKey = memoryDrafts.keys().next().value;
    if (!oldestKey) break;
    const evicted = memoryDrafts.get(oldestKey);
    memoryDrafts.delete(oldestKey);
    if (evicted) {
      for (const att of evicted.attachments) {
        revokeAttachmentPreviewUrl(att.previewUrl);
      }
    }
  }
}

export function getSessionComposerDraft(
  sessionId: string,
  hubUrl?: string,
  opts?: { activeUploadIds?: ReadonlySet<string> },
): SessionComposerDraft | null {
  if (!sessionId) return null;
  hydrateFromLocalStorageOnce();
  const existing = memoryDrafts.get(sessionId);
  if (!existing) return null;

  let changed = false;
  const filteredAttachments: PendingAttachment[] = [];
  for (const att of existing.attachments) {
    // Never restore orphaned `status: "uploading"` items when no matching upload is active
    if (
      att.status === "uploading" &&
      opts?.activeUploadIds &&
      !opts.activeUploadIds.has(att.id)
    ) {
      changed = true;
      revokeAttachmentPreviewUrl(att.previewUrl);
      continue;
    }
    if (hubUrl && !att.previewUrl && att.kind === "artifact" && att.artifact) {
      const url = resolveArtifactPreviewUrl(att.artifact, hubUrl);
      if (url) {
        changed = true;
        filteredAttachments.push({ ...att, previewUrl: url });
        continue;
      }
    }
    filteredAttachments.push(att);
  }

  if (changed) {
    if (!hasNonEmptyDraftContent({ text: existing.text, attachments: filteredAttachments })) {
      memoryDrafts.delete(sessionId);
      schedulePersist();
      notifyListeners();
      return null;
    }
    const updated: SessionComposerDraft = { ...existing, attachments: filteredAttachments };
    memoryDrafts.set(sessionId, updated);
    return updated;
  }
  return existing;
}

export function setSessionComposerDraft(
  sessionId: string,
  draft: { text: string; attachments: PendingAttachment[] },
): void {
  if (!sessionId) return;
  hydrateFromLocalStorageOnce();
  if (!hasNonEmptyDraftContent(draft)) {
    if (memoryDrafts.has(sessionId)) {
      memoryDrafts.delete(sessionId);
      schedulePersist();
      notifyListeners();
    }
    return;
  }
  // Maintain insertion order as LRU (delete + set moves sessionId to newest tail)
  memoryDrafts.delete(sessionId);
  memoryDrafts.set(sessionId, {
    sessionId,
    text: draft.text,
    attachments: draft.attachments,
    updatedAt: Date.now(),
  });
  evictOverflowDrafts();
  schedulePersist();
  notifyListeners();
}

export function updateSessionDraftAttachment(
  sessionId: string,
  attachmentId: string,
  updater: (att: PendingAttachment) => PendingAttachment,
): void {
  if (!sessionId || !attachmentId) return;
  hydrateFromLocalStorageOnce();
  const existing = memoryDrafts.get(sessionId);
  if (!existing) return;
  let found = false;
  const nextAttachments = existing.attachments.map((att) => {
    if (att.id !== attachmentId) return att;
    found = true;
    return updater(att);
  });
  if (!found) return;
  memoryDrafts.delete(sessionId);
  memoryDrafts.set(sessionId, {
    ...existing,
    attachments: nextAttachments,
    updatedAt: Date.now(),
  });
  schedulePersist();
  notifyListeners();
}

export function clearSessionComposerDraft(
  sessionId: string,
  opts?: { revokeUrls?: boolean },
): void {
  if (!sessionId) return;
  hydrateFromLocalStorageOnce();
  const existing = memoryDrafts.get(sessionId);
  if (existing && opts?.revokeUrls) {
    for (const att of existing.attachments) {
      revokeAttachmentPreviewUrl(att.previewUrl);
    }
  }
  if (memoryDrafts.delete(sessionId)) {
    flushComposerDraftPersistence();
    notifyListeners();
  }
}

export function hasSessionComposerDraft(sessionId: string): boolean {
  if (!sessionId) return false;
  hydrateFromLocalStorageOnce();
  const d = memoryDrafts.get(sessionId);
  return Boolean(d && hasNonEmptyDraftContent(d));
}

export function hasChainComposerDraft(sessionIds: readonly string[]): boolean {
  if (!sessionIds || sessionIds.length === 0) return false;
  hydrateFromLocalStorageOnce();
  for (const id of sessionIds) {
    if (hasSessionComposerDraft(id)) return true;
  }
  return false;
}

export function isPreviewUrlRetainedInDrafts(url?: string): boolean {
  if (!url) return false;
  for (const draft of memoryDrafts.values()) {
    if (draft.attachments.some((a) => a.previewUrl === url)) {
      return true;
    }
  }
  return false;
}

export function subscribeComposerDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function hasAnyComposerDraft(sessionIds: string | readonly string[]): boolean {
  if (typeof sessionIds === "string") {
    return hasSessionComposerDraft(sessionIds);
  }
  return hasChainComposerDraft(sessionIds);
}

export function useHasSessionDraft(sessionIds: string | readonly string[]): boolean {
  const getSnapshot = () => hasAnyComposerDraft(sessionIds);
  return useSyncExternalStore(
    subscribeComposerDrafts,
    getSnapshot,
    getSnapshot,
  );
}

/**
 * Resets in-memory draft store state cleanly (used in unit tests to verify reload persistence).
 */
export function resetComposerDraftStoreForTests(opts?: {
  clearStorage?: boolean;
  revokeUrls?: boolean;
}): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (opts?.revokeUrls) {
    for (const draft of memoryDrafts.values()) {
      for (const att of draft.attachments) {
        revokeAttachmentPreviewUrl(att.previewUrl);
      }
    }
  }
  memoryDrafts.clear();
  hydratedFromStorage = false;
  if (opts?.clearStorage && typeof window !== "undefined" && typeof window.localStorage !== "undefined") {
    try {
      window.localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }
  notifyListeners();
}
