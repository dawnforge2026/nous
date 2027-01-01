import type { ExternalDelegationRecord, SessionDerivedState } from "../../lib/api.js";

export const EXTERNAL_DELEGATION_UPDATED_EVENT = "nous:external-delegation-updated";

export interface ExternalDelegationUpdatedEventDetail {
  action?: "created" | "updated" | "callback" | string;
  delegation?: ExternalDelegationRecord;
  externalDelegationId?: string;
  parentSessionId?: string;
  activeParentSessionId?: string;
  rootSessionId?: string;
  workstreamId?: string | null;
  parentDerivedState?: SessionDerivedState;
  parentActiveDelegationsCount?: number;
  parentActiveDelegationTargets?: string[];
}

export function dispatchExternalDelegationUpdatedEvent(
  detail: ExternalDelegationUpdatedEventDetail,
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<ExternalDelegationUpdatedEventDetail>(EXTERNAL_DELEGATION_UPDATED_EVENT, {
      detail,
    }),
  );
}

export function isActiveExternalDelegationStatus(status: string | null | undefined): boolean {
  return status === "pending" || status === "running";
}

export function upsertExternalDelegationRecord(
  list: readonly ExternalDelegationRecord[],
  record: ExternalDelegationRecord,
): ExternalDelegationRecord[] {
  const idx = list.findIndex((item) => item.id === record.id);
  if (idx === -1) {
    return [...list, record];
  }
  const next = list.slice();
  next[idx] = record;
  return next;
}

export function doesExternalDelegationEventMatchSession(
  detail: ExternalDelegationUpdatedEventDetail,
  sessionIds: ReadonlySet<string>,
  rootSessionId?: string | null,
): boolean {
  const candidates = [
    detail.activeParentSessionId,
    detail.parentSessionId,
    detail.delegation?.parentSessionId,
  ].filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  for (const id of candidates) {
    if (sessionIds.has(id)) return true;
  }
  const eventRootId = detail.rootSessionId ?? detail.delegation?.rootSessionId;
  if (rootSessionId && eventRootId && (eventRootId === rootSessionId || sessionIds.has(eventRootId))) {
    return true;
  }
  return false;
}

export function formatFederationElapsed(elapsedMs: number): string {
  const safeSec = Math.max(0, Math.floor((Number.isFinite(elapsedMs) ? elapsedMs : 0) / 1000));
  if (safeSec < 60) {
    return `0:${String(safeSec).padStart(2, "0")}`;
  }
  const totalMin = Math.floor(safeSec / 60);
  const remSec = safeSec % 60;
  if (totalMin < 60) {
    return `${totalMin}m ${String(remSec).padStart(2, "0")}s`;
  }
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return `${hours}h ${String(remMin).padStart(2, "0")}m`;
}
