import { normalizeHubCacheKey } from "./hub-switch-cache.js";
import type { SyncWebBundleResult, WebBundleStatus } from "./tauri-bridge.js";

export const WEB_BUNDLE_FAILURE_BACKOFF_MS = 60_000;
export const WEB_BUNDLE_FOREGROUND_THROTTLE_MS = 60_000;

export type WebBundleCheckTrigger =
  | "initial"
  | "bootstrap"
  | "reconnect"
  | "foreground"
  | "manual";

export interface WebBundleCheckOptions {
  trigger: WebBundleCheckTrigger;
  /**
   * Optional `webBundleId` reported by `GET /api/v1/bootstrap`:
   * - non-empty string: Hub's current manifest fingerprint
   * - `null`: Hub explicitly reports no web bundle available
   * - `undefined`: unknown (older Hub or foreground/reconnect probe)
   */
  remoteBundleId?: string | null;
  token?: string | null;
  activeStatus: WebBundleStatus | null;
  hasUnsavedDrafts: boolean;
  /** Explicit user action (e.g. clicking the deferred-reload toast) bypasses dirty-draft suppression. */
  ignoreDirtyDrafts?: boolean;
  now?: number;
}

export type WebBundleSkipReason =
  | "follow_hub_disabled"
  | "invalid_hub_url"
  | "up_to_date"
  | "remote_unavailable"
  | "in_flight"
  | "backoff"
  | "throttled";

export type WebBundleCheckOutcome =
  | { kind: "skipped"; reason: WebBundleSkipReason }
  | {
      kind: "deferred_dirty_drafts";
      hubUrl: string;
      remoteBundleId: string | null;
      shouldNotify: boolean;
    }
  | { kind: "synced"; result: SyncWebBundleResult }
  | { kind: "failed"; error: string };

export interface PendingDeferredWebBundleUpdate {
  hubUrl: string;
  remoteBundleId: string | null;
}

export type SyncHubWebBundleFn = (
  hubUrl: string,
  token?: string | null,
  forceReload?: boolean,
) => Promise<SyncWebBundleResult>;

/**
 * Race-safe live `followHub` Web Bundle auto-sync coordinator:
 * - Prevents overlapping IPC sync calls via an in-flight guard;
 * - Applies per-`(hubUrl, remoteBundleId)` failure/unavailable backoff (default 60s) so transient
 *   errors or older Hubs never loop, while still syncing immediately if a newer `remoteBundleId` appears;
 * - Throttles `visibilitychange` / `focus` foreground probes to at most once per 60s;
 * - Suppresses automatic reloads while editor drafts are dirty, emitting a deduplicated notification
 *   signal and remembering the pending update to apply once drafts are clean or the user clicks reload.
 */
export class WebBundleAutoSyncController {
  private readonly failureBackoffMs: number;
  private readonly foregroundThrottleMs: number;
  private inFlight = false;
  private lastForegroundCheckAt: number | null = null;
  private readonly failureBackoffUntil = new Map<string, number>();
  private lastDeferredToastKey: string | null = null;
  private pendingDeferredUpdate: PendingDeferredWebBundleUpdate | null = null;

  constructor(opts?: { failureBackoffMs?: number; foregroundThrottleMs?: number }) {
    this.failureBackoffMs = opts?.failureBackoffMs ?? WEB_BUNDLE_FAILURE_BACKOFF_MS;
    this.foregroundThrottleMs = opts?.foregroundThrottleMs ?? WEB_BUNDLE_FOREGROUND_THROTTLE_MS;
  }

  public isInFlight(): boolean {
    return this.inFlight;
  }

  public getPendingDeferredUpdate(targetHubUrl?: string): PendingDeferredWebBundleUpdate | null {
    if (!this.pendingDeferredUpdate) return null;
    if (targetHubUrl !== undefined) {
      const normalized = normalizeHubCacheKey(targetHubUrl);
      if (!normalized || this.pendingDeferredUpdate.hubUrl !== normalized) {
        return null;
      }
    }
    return { ...this.pendingDeferredUpdate };
  }

  public clearDeferredUpdate(targetHubUrl?: string): void {
    if (!this.pendingDeferredUpdate) return;
    if (targetHubUrl === undefined) {
      this.pendingDeferredUpdate = null;
      this.lastDeferredToastKey = null;
      return;
    }
    const normalized = normalizeHubCacheKey(targetHubUrl);
    if (this.pendingDeferredUpdate.hubUrl === normalized) {
      this.pendingDeferredUpdate = null;
      this.lastDeferredToastKey = null;
    }
  }

  public async check(
    targetHubUrl: string,
    opts: WebBundleCheckOptions,
    syncFn: SyncHubWebBundleFn,
  ): Promise<WebBundleCheckOutcome> {
    const hub = normalizeHubCacheKey(targetHubUrl);
    if (!hub) {
      return { kind: "skipped", reason: "invalid_hub_url" };
    }
    if (!opts.activeStatus?.followHub) {
      return { kind: "skipped", reason: "follow_hub_disabled" };
    }

    const now = opts.now ?? Date.now();
    const normalizedRemoteId =
      typeof opts.remoteBundleId === "string" && opts.remoteBundleId.trim().length > 0
        ? opts.remoteBundleId.trim()
        : null;

    // Hub explicitly reported `webBundleId: null` (web bundle unavailable on this Hub)
    if (opts.remoteBundleId === null && opts.trigger !== "manual" && opts.trigger !== "foreground") {
      return { kind: "skipped", reason: "remote_unavailable" };
    }

    // Bootstrap without `webBundleId` (older Hub): only probe on explicit reconnect/initial/manual/foreground
    if (opts.trigger === "bootstrap" && normalizedRemoteId === null) {
      return { kind: "skipped", reason: "remote_unavailable" };
    }

    // Short-circuit when already running the exact Hub bundle reported by bootstrap
    if (
      normalizedRemoteId !== null &&
      opts.activeStatus.source === "hub" &&
      opts.activeStatus.activeBundleId === normalizedRemoteId
    ) {
      this.clearDeferredUpdate(hub);
      return { kind: "skipped", reason: "up_to_date" };
    }

    // Throttle foreground (`visibilitychange` / `focus`) probes to at most once per window
    if (
      opts.trigger === "foreground" &&
      this.lastForegroundCheckAt !== null &&
      now - this.lastForegroundCheckAt < this.foregroundThrottleMs
    ) {
      return { kind: "skipped", reason: "throttled" };
    }

    if (this.inFlight) {
      return { kind: "skipped", reason: "in_flight" };
    }

    const backoffKey = `${hub}::${normalizedRemoteId ?? "unknown"}`;
    const backoffUntil = this.failureBackoffUntil.get(backoffKey);
    if (opts.trigger !== "manual" && backoffUntil !== undefined && now < backoffUntil) {
      return { kind: "skipped", reason: "backoff" };
    }

    // Draft safety: never force-reload mid-edit while editor drafts are unsaved
    if (opts.hasUnsavedDrafts && !opts.ignoreDirtyDrafts) {
      if (opts.trigger === "foreground") {
        this.lastForegroundCheckAt = now;
      }
      this.pendingDeferredUpdate = {
        hubUrl: hub,
        remoteBundleId: normalizedRemoteId,
      };
      const notifyKey = `${hub}::${normalizedRemoteId ?? "unknown"}`;
      const shouldNotify = normalizedRemoteId !== null && this.lastDeferredToastKey !== notifyKey;
      if (shouldNotify) {
        this.lastDeferredToastKey = notifyKey;
      }
      return {
        kind: "deferred_dirty_drafts",
        hubUrl: hub,
        remoteBundleId: normalizedRemoteId,
        shouldNotify,
      };
    }

    this.inFlight = true;
    if (opts.trigger === "foreground") {
      this.lastForegroundCheckAt = now;
    }
    try {
      const result = await syncFn(hub, opts.token ?? null, false);
      if (result.status === "unavailable") {
        this.failureBackoffUntil.set(backoffKey, now + this.failureBackoffMs);
      } else {
        this.failureBackoffUntil.delete(backoffKey);
        this.clearDeferredUpdate(hub);
      }
      return { kind: "synced", result };
    } catch (err) {
      this.failureBackoffUntil.set(backoffKey, now + this.failureBackoffMs);
      return {
        kind: "failed",
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.inFlight = false;
    }
  }
}
