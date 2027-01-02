import { GuardrailError } from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import type {
  BrowserChallengeInfo,
  BrowserInputMode,
  BrowserLaunchMode,
  BrowserTabLease,
} from "@nous/protocol";
import { NodeRpcError } from "../desktop-cua-helpers.js";
import { NodeNotConnectedError } from "../ws/node-bridge.js";

export const MAX_LEASES_PER_SESSION = 5;
export const DEFAULT_BROWSER_LEASE_SWEEP_INTERVAL_MS = 60_000;
export const DEFAULT_BROWSER_LEASE_IDLE_TTL_MS = 30 * 60_000;
export const BROWSER_SCREENSHOT_ARTIFACT_TTL_MS = 86_400_000;

export const STALE_BROWSER_LEASE_RE =
  /\bBROWSER_LEASE_NOT_FOUND\b|Unknown(?: or released)? browser(?: tab)? lease/i;

export const BROWSER_TIMEOUT_RE =
  /\bRPC timeout\b|\btimed\s*out\b|\btimeout\b(?:\s+\d+\s*ms|\s+exceeded|\s+expired|\s+waiting|\s+error|\s*\()|\bTimeoutError\b|\bETIMEDOUT\b|\bERR_TIMED_OUT\b/i;

const BROWSER_TRANSPORT_FAILURE_RE =
  /\b(?:binary\s+not\s+found|failed\s+to\s+launch|cannot\s+connect|ECONNREFUSED|ECONNRESET|socket\s+hang\s+up|stream\s+failed|daemon\b[^.\n]*(?:failed|not\s+running|crashed|closed))\b/i;

const BROWSER_ACTION_FAILURE_RE =
  /^agent-browser\s+failed\b|\b(?:element\s+not\s+found|no\s+element\s+(?:found|matches)|selector\b[^.\n]*(?:not\s+found|invalid|failed|matched)|invalid\s+selector|strict\s+mode\s+violation|element\s+is\s+not\s+(?:visible|interactable|editable|enabled|attached)|not\s+(?:visible|interactable|editable|attached)|unknown\s+ref|ref\s+@?\w+\s+not\s+found|browser\.action\b|browser\s+text\s+input\s+failed|unsupported\s+browser\s+action)\b/i;

export interface TrackedBrowserLease {
  leaseId: string;
  nodeId: string;
  profileId: string;
  sessionId: string;
  allowedDomains: string[];
  ephemeral: boolean;
  lastUsedAt: number;
  source: "mcp" | "api";
  tabIndex?: number;
  targetId?: string;
  url?: string;
  launchMode?: BrowserLaunchMode;
  inputMode?: BrowserInputMode;
  challenge?: BrowserChallengeInfo;
}

export function normalizeBrowserAllowedDomains(domains?: string[]): string[] {
  if (!domains || domains.length === 0) return [];
  const unique = new Set<string>();
  for (const raw of domains) {
    let norm = raw.trim().toLowerCase().replace(/\.$/, "");
    if (!norm) continue;
    if (norm.startsWith("http://") || norm.startsWith("https://")) {
      try {
        norm = new URL(norm).host.toLowerCase().replace(/\.$/, "");
      } catch {
        // Keep normalized raw value
      }
    }
    if (norm) unique.add(norm);
  }
  return [...unique].sort();
}

function sameNormalizedStringArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export class BrowserLeaseRegistry {
  private readonly leases = new Map<string, TrackedBrowserLease>();

  public register(lease: TrackedBrowserLease): TrackedBrowserLease {
    const normalized: TrackedBrowserLease = {
      ...lease,
      allowedDomains: normalizeBrowserAllowedDomains(lease.allowedDomains),
    };
    this.leases.set(normalized.leaseId, normalized);
    return normalized;
  }

  public get(leaseId: string): TrackedBrowserLease | undefined {
    return this.leases.get(leaseId);
  }

  public listAll(): TrackedBrowserLease[] {
    return [...this.leases.values()];
  }

  public listBySession(sessionId: string): TrackedBrowserLease[] {
    return [...this.leases.values()]
      .filter((l) => l.sessionId === sessionId)
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  }

  public listByNode(nodeId: string): TrackedBrowserLease[] {
    return [...this.leases.values()].filter((l) => l.nodeId === nodeId);
  }

  public countBySession(sessionId: string): number {
    let count = 0;
    for (const l of this.leases.values()) {
      if (l.sessionId === sessionId) count += 1;
    }
    return count;
  }

  public findReusable(params: {
    sessionId: string;
    nodeId: string;
    profileId: string;
    allowedDomains: string[];
    ephemeral: boolean;
  }): TrackedBrowserLease | undefined {
    const normDomains = normalizeBrowserAllowedDomains(params.allowedDomains);
    const candidates = this.listBySession(params.sessionId);
    return candidates.find(
      (l) =>
        l.nodeId === params.nodeId &&
        l.profileId === params.profileId &&
        l.ephemeral === params.ephemeral &&
        sameNormalizedStringArray(l.allowedDomains, normDomains),
    );
  }

  public resolveForSession(sessionId: string, leaseId?: string): TrackedBrowserLease {
    if (leaseId && leaseId.trim().length > 0) {
      const trimmed = leaseId.trim();
      const lease = this.leases.get(trimmed);
      if (!lease) {
        throw new Error(`BROWSER_LEASE_NOT_FOUND: Unknown or expired browser lease "${trimmed}"`);
      }
      if (lease.sessionId !== sessionId) {
        throw new Error(
          `BROWSER_LEASE_FORBIDDEN: Browser lease "${trimmed}" does not belong to session "${sessionId}"`,
        );
      }
      return lease;
    }
    const latest = this.listBySession(sessionId)[0];
    if (!latest) {
      throw new Error(
        `BROWSER_NO_ACTIVE_LEASE: Session "${sessionId}" has no active browser lease. Call nous_browser_open first.`,
      );
    }
    return latest;
  }

  public touch(
    leaseId: string,
    patch?: {
      url?: string;
      now?: number;
      launchMode?: BrowserLaunchMode;
      inputMode?: BrowserInputMode;
      challenge?: BrowserChallengeInfo | null;
      targetId?: string;
    },
  ): TrackedBrowserLease | undefined {
    const lease = this.leases.get(leaseId);
    if (!lease) return undefined;
    lease.lastUsedAt = patch?.now ?? Date.now();
    if (patch?.url !== undefined) {
      lease.url = patch.url;
    }
    if (patch?.launchMode !== undefined) {
      lease.launchMode = patch.launchMode;
    }
    if (patch?.inputMode !== undefined) {
      lease.inputMode = patch.inputMode;
    }
    if (patch?.targetId !== undefined) {
      lease.targetId = patch.targetId;
    }
    if (patch?.challenge === null) {
      delete lease.challenge;
    } else if (patch?.challenge !== undefined) {
      lease.challenge = patch.challenge;
    }
    return lease;
  }

  public updateProfileMode(
    nodeId: string,
    profileId: string,
    patch: {
      launchMode: BrowserLaunchMode;
      inputMode?: BrowserInputMode;
      leaseIds?: readonly string[];
      leases?: readonly BrowserTabLease[];
    },
  ): TrackedBrowserLease[] {
    const updated: TrackedBrowserLease[] = [];
    const seen = new Set<string>();
    const now = Date.now();

    if (patch.leases) {
      for (const reported of patch.leases) {
        const existing = this.leases.get(reported.leaseId);
        if (!existing) continue;
        seen.add(existing.leaseId);
        existing.launchMode = reported.launchMode ?? patch.launchMode;
        if (reported.inputMode ?? patch.inputMode) {
          existing.inputMode = reported.inputMode ?? patch.inputMode;
        }
        if (reported.url !== undefined) existing.url = reported.url;
        if (reported.targetId !== undefined) existing.targetId = reported.targetId;
        if (reported.challenge) existing.challenge = reported.challenge;
        existing.lastUsedAt = Math.max(existing.lastUsedAt, reported.lastUsedAt ?? now);
        updated.push(existing);
      }
    }

    if (patch.leaseIds) {
      for (const leaseId of patch.leaseIds) {
        if (seen.has(leaseId)) continue;
        const existing = this.leases.get(leaseId);
        if (!existing) continue;
        seen.add(existing.leaseId);
        existing.launchMode = patch.launchMode;
        if (patch.inputMode !== undefined) {
          existing.inputMode = patch.inputMode;
        }
        existing.lastUsedAt = now;
        updated.push(existing);
      }
    }

    for (const existing of this.leases.values()) {
      if (seen.has(existing.leaseId)) continue;
      if (existing.nodeId !== nodeId || existing.profileId !== profileId || existing.ephemeral) {
        continue;
      }
      seen.add(existing.leaseId);
      existing.launchMode = patch.launchMode;
      if (patch.inputMode !== undefined) {
        existing.inputMode = patch.inputMode;
      }
      existing.lastUsedAt = now;
      updated.push(existing);
    }

    return updated;
  }

  public delete(leaseId: string): TrackedBrowserLease | undefined {
    const existing = this.leases.get(leaseId);
    if (existing) {
      this.leases.delete(leaseId);
    }
    return existing;
  }

  public deleteBySession(sessionId: string): TrackedBrowserLease[] {
    const removed: TrackedBrowserLease[] = [];
    for (const [id, lease] of [...this.leases.entries()]) {
      if (lease.sessionId === sessionId) {
        this.leases.delete(id);
        removed.push(lease);
      }
    }
    return removed;
  }

  public findIdleLeases(
    maxIdleMs: number,
    now = Date.now(),
    isProfileStreamActive?: (nodeId: string, profileId: string) => boolean,
    shouldPreserveLease?: (lease: TrackedBrowserLease) => boolean,
  ): TrackedBrowserLease[] {
    const expired: TrackedBrowserLease[] = [];
    for (const lease of this.leases.values()) {
      if (now - lease.lastUsedAt <= maxIdleMs) continue;
      if (isProfileStreamActive?.(lease.nodeId, lease.profileId)) continue;
      if (shouldPreserveLease?.(lease)) continue;
      expired.push(lease);
    }
    return expired;
  }

  public clear(): void {
    this.leases.clear();
  }
}

export function classifyBrowserRpcError(
  err: unknown,
): { status: 400 | 403 | 404 | 409 | 413 | 422 | 502 | 503 | 504; body: { error: string; message: string } } | null {
  if (err instanceof NodeNotConnectedError) {
    return { status: 503, body: { error: "NODE_OFFLINE", message: redactSecrets(err.message) } };
  }
  if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
    return { status: 400, body: { error: "INVALID_REQUEST", message: redactSecrets(err.message) } };
  }
  if (err instanceof GuardrailError) {
    return { status: 400, body: { error: err.code, message: redactSecrets(err.message) } };
  }
  if (err instanceof Error) {
    const msg = err.message;
    const safeMsg = redactSecrets(msg);
    if (/\bBROWSER_DOMAIN_BLOCKED\b/.test(msg)) {
      return { status: 403, body: { error: "BROWSER_DOMAIN_BLOCKED", message: safeMsg } };
    }
    if (/\bBROWSER_SCHEME_BLOCKED\b/.test(msg)) {
      return { status: 400, body: { error: "BROWSER_SCHEME_BLOCKED", message: safeMsg } };
    }
    if (/\bBROWSER_HEADED_UNAVAILABLE\b/.test(msg)) {
      return { status: 422, body: { error: "BROWSER_HEADED_UNAVAILABLE", message: safeMsg } };
    }
    if (/\bBROWSER_ATTACH_UNSUPPORTED\b/.test(msg)) {
      return { status: 400, body: { error: "BROWSER_ATTACH_UNSUPPORTED", message: safeMsg } };
    }
    if (/\bBROWSER_FLOW_INVALID_INPUT\b/.test(msg)) {
      return { status: 400, body: { error: "BROWSER_FLOW_INVALID_INPUT", message: safeMsg } };
    }
    if (/\bBROWSER_FLOW_COMPILE_EMPTY\b/.test(msg)) {
      return { status: 400, body: { error: "BROWSER_FLOW_COMPILE_EMPTY", message: safeMsg } };
    }
    if (/\bSECRET_DETECTED\b/.test(msg)) {
      return { status: 400, body: { error: "SECRET_DETECTED", message: safeMsg } };
    }
    if (/\bPROFILE_IN_HUMAN_TAKEOVER\b/.test(msg)) {
      return { status: 409, body: { error: "PROFILE_IN_HUMAN_TAKEOVER", message: safeMsg } };
    }
    if (/\bBROWSER_SCRIPT_OP_FORBIDDEN\b/.test(msg)) {
      return { status: 403, body: { error: "BROWSER_SCRIPT_OP_FORBIDDEN", message: safeMsg } };
    }
    if (/\bBROWSER_SCRIPT_MAX_OPS_EXCEEDED\b/.test(msg)) {
      return { status: 422, body: { error: "BROWSER_SCRIPT_MAX_OPS_EXCEEDED", message: safeMsg } };
    }
    if (/\bBROWSER_SCRIPT_ERROR\b/.test(msg)) {
      return { status: 422, body: { error: "BROWSER_SCRIPT_ERROR", message: safeMsg } };
    }
    if (/\bUPLOAD_SENSITIVE_PATH\b/.test(msg)) {
      return { status: 403, body: { error: "UPLOAD_SENSITIVE_PATH", message: safeMsg } };
    }
    if (/\bUPLOAD_SENSITIVE_FILE\b/.test(msg)) {
      return { status: 403, body: { error: "UPLOAD_SENSITIVE_FILE", message: safeMsg } };
    }
    if (/\bUPLOAD_INVALID_FILES\b/.test(msg)) {
      return { status: 400, body: { error: "UPLOAD_INVALID_FILES", message: safeMsg } };
    }
    if (/\bUPLOAD_TOO_MANY_FILES\b/.test(msg)) {
      return { status: 400, body: { error: "UPLOAD_TOO_MANY_FILES", message: safeMsg } };
    }
    if (/\bUPLOAD_FILE_NOT_FOUND\b/.test(msg)) {
      return { status: 400, body: { error: "UPLOAD_FILE_NOT_FOUND", message: safeMsg } };
    }
    if (/\bUPLOAD_NOT_REGULAR_FILE\b/.test(msg)) {
      return { status: 400, body: { error: "UPLOAD_NOT_REGULAR_FILE", message: safeMsg } };
    }
    if (/\bUPLOAD_FILE_TOO_LARGE\b/.test(msg)) {
      return { status: 400, body: { error: "UPLOAD_FILE_TOO_LARGE", message: safeMsg } };
    }
    if (/\bDOWNLOAD_SENSITIVE_PATH\b/.test(msg)) {
      return { status: 403, body: { error: "DOWNLOAD_SENSITIVE_PATH", message: safeMsg } };
    }
    if (/\bDOWNLOAD_INVALID_SAVE_PATH\b/.test(msg)) {
      return { status: 400, body: { error: "DOWNLOAD_INVALID_SAVE_PATH", message: safeMsg } };
    }
    if (/\bDOWNLOAD_FILE_TOO_LARGE\b/.test(msg)) {
      return { status: 413, body: { error: "DOWNLOAD_FILE_TOO_LARGE", message: safeMsg } };
    }
    if (/\bDOWNLOAD_CANCELED\b/.test(msg)) {
      return { status: 400, body: { error: "DOWNLOAD_CANCELED", message: safeMsg } };
    }
    if (/\bDOWNLOAD_TRANSFER_NOT_FOUND\b/.test(msg)) {
      return { status: 404, body: { error: "DOWNLOAD_TRANSFER_NOT_FOUND", message: safeMsg } };
    }
    if (/\bDOWNLOAD_TIMEOUT\b/.test(msg)) {
      return { status: 504, body: { error: "DOWNLOAD_TIMEOUT", message: safeMsg } };
    }
    if (/\bSENSITIVE_FILE_BLOCKED\b/.test(msg)) {
      return { status: 403, body: { error: "SENSITIVE_FILE_BLOCKED", message: safeMsg } };
    }
    if (/\bPATH_OUTSIDE_ALLOWED_ROOTS\b|outside\s+allowed\s*roots/i.test(msg)) {
      return { status: 403, body: { error: "PATH_OUTSIDE_ALLOWED_ROOTS", message: safeMsg } };
    }
    if (STALE_BROWSER_LEASE_RE.test(msg)) {
      return { status: 404, body: { error: "BROWSER_LEASE_NOT_FOUND", message: safeMsg } };
    }
    if (BROWSER_TIMEOUT_RE.test(msg)) {
      return { status: 504, body: { error: "BROWSER_TIMEOUT", message: safeMsg } };
    }
    if (err instanceof NodeRpcError || /^agent-browser\b/i.test(msg)) {
      if (!BROWSER_TRANSPORT_FAILURE_RE.test(msg) && BROWSER_ACTION_FAILURE_RE.test(msg)) {
        return { status: 422, body: { error: "BROWSER_ACTION_FAILED", message: safeMsg } };
      }
      return { status: 502, body: { error: "BROWSER_RPC_FAILED", message: safeMsg } };
    }
  }
  return null;
}

export function unwrapAcquiredBrowserLease(raw: unknown): BrowserTabLease | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as { lease?: unknown; leaseId?: unknown };
  const candidate =
    record.lease && typeof record.lease === "object" && !Array.isArray(record.lease)
      ? (record.lease as Partial<BrowserTabLease>)
      : (record as Partial<BrowserTabLease>);
  if (typeof candidate.leaseId === "string" && candidate.leaseId.trim().length > 0) {
    return candidate as BrowserTabLease;
  }
  return null;
}
