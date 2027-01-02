import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { toast } from "sonner";
import {
  configureTurnBookmarksHub,
  syncTurnBookmarksFromHub,
} from "../lib/turn-bookmarks.js";
import { clearHubPluginsStore, refreshHubPlugins } from "../lib/plugin-store.js";
import {
  authenticateHubSession,
  defaultHubBaseUrl,
  deriveHubDisplayName,
  fetchHubBootstrap,
  fetchSyncDelta,
  getHubApiToken,
  HubApiError,
  hubFetch,
  isCrossOriginHub,
  loadPersistedHubUrl,
  loadSavedHubs,
  logoutHubSession,
  savePersistedHubUrl,
  saveSavedHub,
  setHubApiToken,
  type BotSummary,
  type CronJobRecord,
  type HubFetchInit,
  type InboxPayload,
  type NodeSummary,
  type ObservatoryOverview,
  type ProjectSummary,
  type SavedHubBookmark,
  type SessionSummary,
  type SkillDraftRecord,
  type SyncEntityType,
  type WorkstreamSummary,
} from "../lib/api.js";
import type { ConnectionState, MainRoute } from "../lib/app-routing.js";
import {
  HubSnapshotCache,
  isAbortError,
  normalizeHubCacheKey,
  resolveSafeHubRoute,
  SwitchSequenceGuard,
} from "../lib/hub-switch-cache.js";
import {
  bookmarkMatchesHubUrl,
  isDualEndpointBookmark,
  normalizeComparableHubUrl,
  normalizeOptionalHubUrl,
  parseProxyTransportHeader,
  resolveBestHubEndpoint,
  type HubTransportKind,
} from "../lib/hub-endpoint-resolver.js";
import { credentialStoreName } from "../lib/platform.js";
import {
  confirmWebBundleBoot,
  getDesktopRuntimeInfo,
  getLocalProfileCredentials,
  getWebBundleStatus,
  isTauriDesktop,
  loadHubCredential,
  saveHubCredential,
  subscribeNativeProfileSwitch,
  syncHubWebBundle,
  type DesktopRuntimeInfo,
  type LocalProfileSummary,
  type WebBundleStatus,
} from "../lib/tauri-bridge.js";
import {
  WebBundleAutoSyncController,
  type WebBundleCheckOutcome,
  type WebBundleCheckTrigger,
} from "../lib/web-bundle-sync.js";
import { detectSessionReconciliationChange } from "../lib/ws-self-heal.js";

export interface HubStateSnapshot {
  nodes: NodeSummary[];
  bots: BotSummary[];
  sessions: SessionSummary[];
  projects: ProjectSummary[];
  workstreams: WorkstreamSummary[];
  inbox: InboxPayload | null;
  overview: ObservatoryOverview | null;
  drafts: SkillDraftRecord[];
  cronJobs: CronJobRecord[];
  activeProfile: string;
}

function normalizeProfileName(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Identifies SideChat sessions that must never pollute main session lists or sidebar tabs.
 */
export function isSidechatSession(s: Pick<SessionSummary, "id" | "edgeKind">): boolean {
  return s.edgeKind === "sidechat" || s.id.startsWith("side_");
}

/**
 * Filters out any SideChat rows while preserving the original array reference when already clean.
 */
export function filterMainSessions<T extends Pick<SessionSummary, "id" | "edgeKind">>(
  list: readonly T[],
): T[] {
  let hasSidechat = false;
  for (let i = 0; i < list.length; i++) {
    if (isSidechatSession(list[i]!)) {
      hasSidechat = true;
      break;
    }
  }
  if (!hasSidechat) return list as T[];
  return list.filter((s) => !isSidechatSession(s));
}

/**
 * Applies incremental `/api/v1/sync/delta` upserts and deletes to an entity array
 * keyed by `id`, returning the original array reference when unchanged.
 */
export function mergeEntityUpsertsAndDeletes<T extends { id: string }>(
  prev: readonly T[],
  upserts: readonly T[],
  deletedIds: ReadonlySet<string>,
): T[] {
  if (upserts.length === 0 && deletedIds.size === 0) {
    return prev as T[];
  }
  const upsertById = new Map<string, T>();
  for (let i = 0; i < upserts.length; i++) {
    const item = upserts[i]!;
    upsertById.set(item.id, item);
  }
  let changed = false;
  const next: T[] = [];
  for (let i = 0; i < prev.length; i++) {
    const item = prev[i]!;
    if (deletedIds.has(item.id)) {
      changed = true;
      continue;
    }
    const replacement = upsertById.get(item.id);
    if (replacement) {
      upsertById.delete(item.id);
      next.push(replacement);
      changed = true;
    } else {
      next.push(item);
    }
  }
  for (const remaining of upsertById.values()) {
    next.push(remaining);
    changed = true;
  }
  return changed ? next : (prev as T[]);
}

export interface UseHubConnectionParams {
  route: MainRoute;
  routeRef: MutableRefObject<MainRoute>;
  setRoute: Dispatch<SetStateAction<MainRoute>>;
  hasInitialRoutedRef: MutableRefObject<boolean>;
  setHubSwitcherOpen: Dispatch<SetStateAction<boolean>>;
  confirmLeaveUnsavedDrafts: (next?: MainRoute) => Promise<boolean>;
  hasUnsavedDrafts: () => boolean;
  onPruneLiveForSessionsRef: MutableRefObject<(nextSessions: SessionSummary[]) => void>;
  onTriggerSessionReloadRef: MutableRefObject<(sessionId: string) => void>;
  onClearLiveOnHubSwitchRef: MutableRefObject<() => void>;
}

export function useHubConnection({
  route,
  routeRef,
  setRoute,
  hasInitialRoutedRef,
  setHubSwitcherOpen,
  confirmLeaveUnsavedDrafts,
  hasUnsavedDrafts,
  onPruneLiveForSessionsRef,
  onTriggerSessionReloadRef,
  onClearLiveOnHubSwitchRef,
}: UseHubConnectionParams) {
  const [hubUrl, setHubUrl] = useState<string>(defaultHubBaseUrl);
  const [activeProfile, setActiveProfile] = useState<string>("work");
  const [desktopInfo, setDesktopInfo] = useState<DesktopRuntimeInfo | null>(null);
  const [localProfiles, setLocalProfiles] = useState<LocalProfileSummary[]>([]);
  const [savedHubs, setSavedHubs] = useState<SavedHubBookmark[]>(loadSavedHubs);
  const [isFirstTimeSetup, setIsFirstTimeSetup] = useState(false);

  const [connState, setConnState] = useState<ConnectionState>("booting");
  const [connError, setConnError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [switchingHub, setSwitchingHub] = useState(false);
  const [authEpoch, setAuthEpoch] = useState(0);
  const [hubTransport, setHubTransport] = useState<HubTransportKind | null>(null);
  const [reprobingLan, setReprobingLan] = useState(false);

  const savedHubsRef = useRef<SavedHubBookmark[]>(savedHubs);
  savedHubsRef.current = savedHubs;
  const hubTransportRef = useRef<HubTransportKind | null>(hubTransport);
  hubTransportRef.current = hubTransport;
  const reprobingLanRef = useRef<boolean>(false);
  const lastAutoReprobeAtRef = useRef<number>(0);

  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [workstreams, setWorkstreams] = useState<WorkstreamSummary[]>([]);
  const [inbox, setInbox] = useState<InboxPayload | null>(null);
  const [overview, setOverview] = useState<ObservatoryOverview | null>(null);
  const [drafts, setDrafts] = useState<SkillDraftRecord[]>([]);
  const [cronJobs, setCronJobs] = useState<CronJobRecord[]>([]);

  const [webBundleStatus, setWebBundleStatus] = useState<WebBundleStatus | null>(null);
  const webBundleStatusRef = useRef<WebBundleStatus | null>(null);
  webBundleStatusRef.current = webBundleStatus;
  const webBundleRollbackToastedRef = useRef(false);
  const webBundleSyncControllerRef = useRef<WebBundleAutoSyncController>(
    new WebBundleAutoSyncController(),
  );
  const lastBootstrapBundleIdByHubRef = useRef<Map<string, string | null>>(new Map());
  /** Monotonic sync cursor strictly reflecting changes already applied to local React state. */
  const appliedSyncSeqByHubRef = useRef<Map<string, number>>(new Map());
  /** Observed remote high-water mark from `/ws/ui` `hello` & durable frames (never pre-advances applied cursor). */
  const observedRemoteSyncSeqByHubRef = useRef<Map<string, number>>(new Map());
  const syncDeltaInFlightRef = useRef<boolean>(false);
  const prevConnStateRef = useRef<ConnectionState>(connState);

  const hubCacheRef = useRef<HubSnapshotCache<MainRoute>>(new HubSnapshotCache<MainRoute>(12));
  const switchGuardRef = useRef<SwitchSequenceGuard>(new SwitchSequenceGuard());
  const connStateRef = useRef(connState);
  connStateRef.current = connState;
  const updateConnState = useCallback((next: ConnectionState) => {
    connStateRef.current = next;
    setConnState(next);
  }, []);
  const hubUrlRef = useRef(hubUrl);
  hubUrlRef.current = hubUrl;
  const isScopedRefreshStillValid = useCallback((seqAtStart: number, base: string): boolean => {
    if (!switchGuardRef.current.isCurrent(seqAtStart)) return false;
    if (normalizeHubCacheKey(hubUrlRef.current) !== base) return false;
    if (connStateRef.current !== "connected") return false;
    return true;
  }, []);
  const stateSnapshotRef = useRef<HubStateSnapshot>({
    nodes,
    bots,
    sessions,
    projects,
    workstreams,
    inbox,
    overview,
    drafts,
    cronJobs,
    activeProfile,
  });
  stateSnapshotRef.current = {
    nodes,
    bots,
    sessions,
    projects,
    workstreams,
    inbox,
    overview,
    drafts,
    cronJobs,
    activeProfile,
  };
  const updateActiveProfile = useCallback((next: string) => {
    const clean = normalizeProfileName(next);
    if (!clean) return;
    stateSnapshotRef.current.activeProfile = clean;
    setActiveProfile(clean);
  }, []);

  // Authoritative session commit: updates sessions, prunes stale live streaming state for any
  // non-active session, and triggers ConversationStage reload if the active route session finished
  const reconcileFreshSessions = useCallback(
    (
      nextSessions: SessionSummary[],
      opts?: {
        prevSessionsOverride?: SessionSummary[];
        reloadOnAnyActiveSessionChange?: boolean;
      },
    ) => {
      const filteredNextSessions = filterMainSessions(nextSessions);
      const prevSessions = opts?.prevSessionsOverride ?? stateSnapshotRef.current.sessions;
      setSessions(filteredNextSessions);
      onPruneLiveForSessionsRef.current(filteredNextSessions);

      const activeRouteSessionId =
        routeRef.current.kind === "session" ? routeRef.current.sessionId : null;
      const reconciliation = detectSessionReconciliationChange({
        prevSessions,
        nextSessions: filteredNextSessions,
        activeRouteSessionId,
        reloadOnAnyActiveSessionChange: opts?.reloadOnAnyActiveSessionChange,
      });
      if (reconciliation.reloadSessionId) {
        onTriggerSessionReloadRef.current(reconciliation.reloadSessionId);
      }
    },
    [routeRef, onPruneLiveForSessionsRef, onTriggerSessionReloadRef],
  );

  const noteSyncSeq = useCallback((syncSeq: number, targetUrl?: string) => {
    if (!Number.isSafeInteger(syncSeq) || syncSeq <= 0) return;
    const base = normalizeHubCacheKey(targetUrl ?? hubUrlRef.current);
    if (!base) return;
    const prev = observedRemoteSyncSeqByHubRef.current.get(base) ?? 0;
    if (syncSeq > prev) {
      observedRemoteSyncSeqByHubRef.current.set(base, syncSeq);
    }
  }, []);

  /**
   * Attempts monotonic incremental catch-up via `GET /api/v1/sync/delta?afterSyncSeq=...`.
   * Returns `"fallback"` on missing cursor, pruning reset, pagination overflow, older Hub 404,
   * or transient error so callers fall back cleanly to full/scoped refreshes.
   */
  const applySyncDelta = useCallback(
    async (
      targetUrl?: string,
      opts?: {
        maxPages?: number;
        onAppliedSummary?: (summary: {
          sessionUpsertCount: number;
          sessionDeleteCount: number;
        }) => void;
      },
    ): Promise<"applied" | "fallback"> => {
      const seqAtStart = switchGuardRef.current.currentSeq();
      const base = normalizeHubCacheKey(targetUrl ?? hubUrlRef.current);
      if (!base || connStateRef.current !== "connected") return "fallback";
      const seededCursor = appliedSyncSeqByHubRef.current.get(base);
      if (seededCursor === undefined || seededCursor < 0 || syncDeltaInFlightRef.current) {
        return "fallback";
      }
      let cursor = seededCursor;

      syncDeltaInFlightRef.current = true;
      const maxPages = Math.max(1, opts?.maxPages ?? 3);
      let sessionUpsertCount = 0;
      let sessionDeleteCount = 0;
      try {
        for (let page = 0; page < maxPages; page++) {
          const delta = await fetchSyncDelta(base, cursor, { limit: 200 });
          if (!isScopedRefreshStillValid(seqAtStart, base)) return "applied";
          if (!delta || typeof delta.latestSyncSeq !== "number") {
            return "fallback";
          }
          if (delta.reset) {
            const nextResetSeq = Math.max(0, delta.latestSyncSeq);
            appliedSyncSeqByHubRef.current.set(base, nextResetSeq);
            const prevObserved = observedRemoteSyncSeqByHubRef.current.get(base) ?? 0;
            if (nextResetSeq > prevObserved) {
              observedRemoteSyncSeqByHubRef.current.set(base, nextResetSeq);
            }
            return "fallback";
          }
          const deletedByType: Record<SyncEntityType, Set<string>> = {
            bot: new Set(),
            node: new Set(),
            session: new Set(),
            workstream: new Set(),
            approval: new Set(),
            decision: new Set(),
            takeover: new Set(),
            terminal_attention: new Set(),
            job: new Set(),
            draft: new Set(),
          };
          for (const del of delta.deletes ?? []) {
            deletedByType[del.entityType]?.add(del.entityId);
          }

          if (delta.upserts.bots.length > 0 || deletedByType.bot.size > 0) {
            setBots((prev) =>
              mergeEntityUpsertsAndDeletes(prev, delta.upserts.bots, deletedByType.bot),
            );
          }
          if (delta.upserts.nodes.length > 0 || deletedByType.node.size > 0) {
            setNodes((prev) =>
              mergeEntityUpsertsAndDeletes(prev, delta.upserts.nodes, deletedByType.node),
            );
          }
          if (delta.upserts.workstreams.length > 0 || deletedByType.workstream.size > 0) {
            setWorkstreams((prev) =>
              mergeEntityUpsertsAndDeletes(
                prev,
                delta.upserts.workstreams,
                deletedByType.workstream,
              ),
            );
          }
          const mainSessionUpserts = filterMainSessions(delta.upserts.sessions);
          if (mainSessionUpserts.length > 0 || deletedByType.session.size > 0) {
            sessionUpsertCount += mainSessionUpserts.length;
            sessionDeleteCount += deletedByType.session.size;
            const prevSessions = stateSnapshotRef.current.sessions;
            const nextSessions = filterMainSessions(
              mergeEntityUpsertsAndDeletes(
                prevSessions,
                mainSessionUpserts,
                deletedByType.session,
              ),
            );
            if (nextSessions !== prevSessions) {
              reconcileFreshSessions(nextSessions, { prevSessionsOverride: prevSessions });
            }
          }
          if (delta.inbox !== null) {
            setInbox(delta.inbox);
          }

          cursor = Math.max(cursor, delta.latestSyncSeq);
          const prevApplied = appliedSyncSeqByHubRef.current.get(base) ?? 0;
          if (cursor >= prevApplied) {
            appliedSyncSeqByHubRef.current.set(base, cursor);
          }
          const prevObserved = observedRemoteSyncSeqByHubRef.current.get(base) ?? 0;
          if (cursor > prevObserved) {
            observedRemoteSyncSeqByHubRef.current.set(base, cursor);
          }
          if (!delta.hasMore) {
            opts?.onAppliedSummary?.({ sessionUpsertCount, sessionDeleteCount });
            return "applied";
          }
        }
        return "fallback";
      } catch {
        return "fallback";
      } finally {
        syncDeltaInFlightRef.current = false;
      }
    },
    [isScopedRefreshStillValid, reconcileFreshSessions],
  );

  // Domain-scoped refresh helpers (P2-5: avoid hammering all 8 endpoints on single-entity mutations)
  const refreshSessions = useCallback(
    async (
      targetUrl?: string,
      opts?: { reloadOnAnyActiveSessionChange?: boolean },
    ) => {
      const seqAtStart = switchGuardRef.current.currentSeq();
      const base = normalizeHubCacheKey(targetUrl ?? hubUrlRef.current);
      if (!base || connStateRef.current !== "connected") return;
      try {
        const res = await hubFetch<{ sessions: SessionSummary[] }>(base, "/api/v1/sessions");
        if (!isScopedRefreshStillValid(seqAtStart, base)) return;
        reconcileFreshSessions(res.sessions, {
          reloadOnAnyActiveSessionChange: opts?.reloadOnAnyActiveSessionChange,
        });
      } catch {
        // ignore transient refresh failure
      }
    },
    [isScopedRefreshStillValid, reconcileFreshSessions],
  );

  const refreshInbox = useCallback(
    async (targetUrl?: string) => {
      const seqAtStart = switchGuardRef.current.currentSeq();
      const base = normalizeHubCacheKey(targetUrl ?? hubUrlRef.current);
      if (!base || connStateRef.current !== "connected") return;
      try {
        const res = await hubFetch<InboxPayload>(base, "/api/v1/inbox");
        if (!isScopedRefreshStillValid(seqAtStart, base)) return;
        setInbox(res);
      } catch {
        // ignore
      }
    },
    [isScopedRefreshStillValid],
  );

  const refreshNodes = useCallback(
    async (targetUrl?: string) => {
      const seqAtStart = switchGuardRef.current.currentSeq();
      const base = normalizeHubCacheKey(targetUrl ?? hubUrlRef.current);
      if (!base || connStateRef.current !== "connected") return;
      try {
        const res = await hubFetch<{ nodes: NodeSummary[] }>(base, "/api/v1/nodes");
        if (!isScopedRefreshStillValid(seqAtStart, base)) return;
        setNodes(res.nodes);
      } catch {
        // ignore
      }
    },
    [isScopedRefreshStillValid],
  );

  const refreshBots = useCallback(
    async (targetUrl?: string) => {
      const seqAtStart = switchGuardRef.current.currentSeq();
      const base = normalizeHubCacheKey(targetUrl ?? hubUrlRef.current);
      if (!base || connStateRef.current !== "connected") return;
      try {
        const res = await hubFetch<{ bots: BotSummary[] }>(base, "/api/v1/bots");
        if (!isScopedRefreshStillValid(seqAtStart, base)) return;
        setBots(res.bots);
      } catch {
        // ignore
      }
    },
    [isScopedRefreshStillValid],
  );

  const refreshProjects = useCallback(
    async (targetUrl?: string) => {
      const seqAtStart = switchGuardRef.current.currentSeq();
      const base = normalizeHubCacheKey(targetUrl ?? hubUrlRef.current);
      if (!base || connStateRef.current !== "connected") return;
      try {
        const res = await hubFetch<{ projects: ProjectSummary[] }>(base, "/api/v1/projects");
        if (!isScopedRefreshStillValid(seqAtStart, base)) return;
        setProjects(res.projects);
      } catch {
        // ignore
      }
    },
    [isScopedRefreshStillValid],
  );

  const refreshWorkstreams = useCallback(
    async (targetUrl?: string) => {
      const seqAtStart = switchGuardRef.current.currentSeq();
      const base = normalizeHubCacheKey(targetUrl ?? hubUrlRef.current);
      if (!base || connStateRef.current !== "connected") return;
      try {
        const res = await hubFetch<{ workstreams: WorkstreamSummary[] }>(
          base,
          "/api/v1/workstreams?status=all",
        );
        if (!isScopedRefreshStillValid(seqAtStart, base)) return;
        setWorkstreams(res.workstreams ?? []);
      } catch {
        // ignore transient refresh failure or older Hub without workstreams
      }
    },
    [isScopedRefreshStillValid],
  );

  const refreshObservatory = useCallback(
    async (targetUrl?: string) => {
      const seqAtStart = switchGuardRef.current.currentSeq();
      const base = normalizeHubCacheKey(targetUrl ?? hubUrlRef.current);
      if (!base || connStateRef.current !== "connected") return;
      try {
        const [oRes, dRes, cRes] = await Promise.all([
          hubFetch<ObservatoryOverview>(base, "/api/v1/observatory?range=7d"),
          hubFetch<{ drafts: SkillDraftRecord[] }>(base, "/api/v1/drafts"),
          hubFetch<{ jobs: CronJobRecord[] }>(base, "/api/v1/cron"),
        ]);
        if (!isScopedRefreshStillValid(seqAtStart, base)) return;
        setOverview(oRes);
        setDrafts(dRes.drafts);
        setCronJobs(cRes.jobs);
      } catch {
        // ignore
      }
    },
    [isScopedRefreshStillValid],
  );

  const saveCurrentHubToCache = useCallback(() => {
    if (connStateRef.current !== "connected") return;
    const base = normalizeHubCacheKey(hubUrlRef.current);
    if (!base) return;
    const snap = stateSnapshotRef.current;
    const existingCached = hubCacheRef.current.get(base);
    const profileToSave = existingCached
      ? existingCached.profile
      : normalizeProfileName(snap.activeProfile);
    hubCacheRef.current.set(base, {
      ...(profileToSave ? { profile: profileToSave } : {}),
      nodes: snap.nodes,
      bots: snap.bots,
      sessions: snap.sessions,
      projects: snap.projects,
      workstreams: snap.workstreams,
      inbox: snap.inbox,
      overview: snap.overview,
      drafts: snap.drafts,
      cronJobs: snap.cronJobs,
      lastRoute: routeRef.current,
      cachedToken: getHubApiToken(),
      updatedAt: Date.now(),
    });
  }, [routeRef]);

  // Keep current Hub's lastRoute up-to-date in the per-Hub cache as the user navigates
  useEffect(() => {
    if (connState === "connected") {
      hubCacheRef.current.saveRoute(hubUrl, route);
    }
  }, [connState, hubUrl, route]);

  const refreshSecondaryAsync = useCallback(
    async (
      base: string,
      opts?: {
        explicitToken?: string | null;
        signal?: AbortSignal;
        switchSeq?: number;
      },
    ) => {
      const seqAtStart = opts?.switchSeq ?? switchGuardRef.current.currentSeq();
      const normalizedBase = normalizeHubCacheKey(base);
      if (!normalizedBase) return;
      const fetchInit: HubFetchInit = {
        ...(opts && "explicitToken" in opts ? { explicitToken: opts.explicitToken } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      };
      try {
        const [oRes, dRes, cRes] = await Promise.all([
          hubFetch<ObservatoryOverview>(normalizedBase, "/api/v1/observatory?range=7d", fetchInit),
          hubFetch<{ drafts: SkillDraftRecord[] }>(normalizedBase, "/api/v1/drafts", fetchInit),
          hubFetch<{ jobs: CronJobRecord[] }>(normalizedBase, "/api/v1/cron", fetchInit),
        ]);
        if (opts?.signal?.aborted || !isScopedRefreshStillValid(seqAtStart, normalizedBase)) {
          return;
        }
        setOverview(oRes);
        setDrafts(dRes.drafts);
        setCronJobs(cRes.jobs);
        hubCacheRef.current.updateSecondary(normalizedBase, {
          overview: oRes,
          drafts: dRes.drafts,
          cronJobs: cRes.jobs,
        });
      } catch {
        // Non-blocking secondary refresh errors must never disrupt primary Hub state
      }
    },
    [isScopedRefreshStillValid],
  );

  const checkHubWebBundleUpdate = useCallback(
    async (
      targetHubUrl: string,
      opts?: {
        trigger?: WebBundleCheckTrigger;
        remoteBundleId?: string | null;
        token?: string | null;
        ignoreDirtyDrafts?: boolean;
      },
    ): Promise<WebBundleCheckOutcome | null> => {
      if (!isTauriDesktop()) return null;
      const normalizedHub = normalizeHubCacheKey(targetHubUrl);
      if (!normalizedHub) return null;

      const outcome = await webBundleSyncControllerRef.current.check(
        normalizedHub,
        {
          trigger: opts?.trigger ?? "manual",
          remoteBundleId: opts?.remoteBundleId,
          token: opts && "token" in opts ? opts.token : getHubApiToken(),
          activeStatus: webBundleStatusRef.current,
          hasUnsavedDrafts: hasUnsavedDrafts(),
          ignoreDirtyDrafts: opts?.ignoreDirtyDrafts,
        },
        syncHubWebBundle,
      );

      if (outcome.kind === "synced") {
        if (outcome.result.bundleStatus) {
          setWebBundleStatus(outcome.result.bundleStatus);
        }
        if (outcome.result.reloaded) {
          toast.info(outcome.result.message);
        }
      } else if (outcome.kind === "deferred_dirty_drafts" && outcome.shouldNotify) {
        toast.info("检测到 Hub 前端已更新，当前有未保存草稿，已暂缓自动刷新", {
          duration: 10_000,
          action: {
            label: "立即刷新",
            onClick: () => {
              void checkHubWebBundleUpdate(normalizedHub, {
                trigger: "manual",
                remoteBundleId: outcome.remoteBundleId,
                ignoreDirtyDrafts: true,
              });
            },
          },
        });
      }
      return outcome;
    },
    [hasUnsavedDrafts],
  );

  const flushDeferredWebBundleUpdate = useCallback(() => {
    if (!isTauriDesktop() || connStateRef.current !== "connected") return;
    if (hasUnsavedDrafts()) return;
    const normalizedHub = normalizeHubCacheKey(hubUrlRef.current);
    if (!normalizedHub) return;
    const pending = webBundleSyncControllerRef.current.getPendingDeferredUpdate(normalizedHub);
    if (!pending) return;
    void checkHubWebBundleUpdate(pending.hubUrl, {
      trigger: pending.remoteBundleId ? "bootstrap" : "foreground",
      remoteBundleId: pending.remoteBundleId ?? undefined,
    });
  }, [checkHubWebBundleUpdate, hasUnsavedDrafts]);

  const refreshAll = useCallback(
    async (
      targetUrl?: string,
      opts?: {
        explicitToken?: string | null;
        signal?: AbortSignal;
        switchSeq?: number;
        commitStateOnError?: boolean;
        restoreRouteForHub?: boolean;
        preferredRoute?: MainRoute | null;
        profileLabel?: string;
        tokenToCache?: string | null;
        onSuccessBeforeCommit?: () => void;
        onProfileResolved?: (profile: string | undefined) => void;
        onFingerprintResolved?: (fingerprint: string | null | undefined) => void;
        transportHint?: HubTransportKind | null;
        checkWebBundleOnLegacyHub?: boolean;
        webBundleTrigger?: WebBundleCheckTrigger;
      },
    ): Promise<"connected" | "auth_required" | "connection_error" | "aborted"> => {
      const seqAtStart = opts?.switchSeq ?? switchGuardRef.current.currentSeq();
      const base = normalizeHubCacheKey(targetUrl ?? hubUrlRef.current);
      if (!base) {
        return "aborted";
      }
      const connStateAtStart = connStateRef.current;
      const prevHubBaseAtStart = normalizeHubCacheKey(hubUrlRef.current);
      const isIntentionalSwitch =
        opts?.switchSeq !== undefined && Boolean(opts?.onSuccessBeforeCommit);
      const isDifferentHubTarget = Boolean(prevHubBaseAtStart && prevHubBaseAtStart !== base);
      const commitStateOnError = opts?.commitStateOnError ?? true;
      let observedProxyTransport: HubTransportKind | null = null;
      const fetchInit: HubFetchInit = {
        ...(opts && "explicitToken" in opts ? { explicitToken: opts.explicitToken } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
        onResponseHeaders: (headers) => {
          const parsed = parseProxyTransportHeader(headers.get("x-nous-proxy-transport"));
          if (parsed) {
            observedProxyTransport = parsed;
          }
        },
      };
      try {
        const bootRes = await fetchHubBootstrap(base, fetchInit);

        if (
          opts?.signal?.aborted ||
          !switchGuardRef.current.isCurrent(seqAtStart) ||
          (!isIntentionalSwitch && normalizeHubCacheKey(hubUrlRef.current) !== base) ||
          (opts?.switchSeq === undefined &&
            connStateAtStart === "connected" &&
            connStateRef.current !== "connected")
        ) {
          return "aborted";
        }

        opts?.onSuccessBeforeCommit?.();
        if (
          opts?.signal?.aborted ||
          !switchGuardRef.current.isCurrent(seqAtStart) ||
          normalizeHubCacheKey(hubUrlRef.current) !== base
        ) {
          return "aborted";
        }
        const prevCached = hubCacheRef.current.get(base);
        const resolvedProfile =
          normalizeProfileName(bootRes.profileName) ??
          normalizeProfileName(opts?.profileLabel) ??
          normalizeProfileName(prevCached?.profile) ??
          (!isIntentionalSwitch && !isDifferentHubTarget
            ? normalizeProfileName(stateSnapshotRef.current.activeProfile)
            : undefined);
        const nextNodes = bootRes.nodes ?? [];
        const nextBots = bootRes.bots ?? [];
        const nextSessions = filterMainSessions(bootRes.sessions ?? []);
        const nextProjects = bootRes.projects ?? [];
        const nextWorkstreams = bootRes.workstreams ?? [];
        const nextInbox = bootRes.inbox;

        if (resolvedProfile) {
          updateActiveProfile(resolvedProfile);
        }
        setNodes(nextNodes);
        setBots(nextBots);
        reconcileFreshSessions(nextSessions, {
          ...(opts?.restoreRouteForHub ? { prevSessionsOverride: [] } : {}),
        });
        setProjects(nextProjects);
        setWorkstreams(nextWorkstreams);
        setInbox(nextInbox);
        if (
          typeof bootRes.latestSyncSeq === "number" &&
          Number.isSafeInteger(bootRes.latestSyncSeq) &&
          bootRes.latestSyncSeq >= 0
        ) {
          const prevApplied = appliedSyncSeqByHubRef.current.get(base);
          if (prevApplied === undefined || bootRes.latestSyncSeq > prevApplied) {
            appliedSyncSeqByHubRef.current.set(base, bootRes.latestSyncSeq);
          }
          const prevObserved = observedRemoteSyncSeqByHubRef.current.get(base) ?? 0;
          if (bootRes.latestSyncSeq > prevObserved) {
            observedRemoteSyncSeqByHubRef.current.set(base, bootRes.latestSyncSeq);
          }
        }
        updateConnState("connected");
        setConnError(null);
        setIsFirstTimeSetup(false);

        let committedRoute: MainRoute = routeRef.current;
        if (opts?.restoreRouteForHub) {
          hasInitialRoutedRef.current = true;
          const desired = opts.preferredRoute ?? prevCached?.lastRoute ?? null;
          committedRoute = resolveSafeHubRoute<MainRoute>(desired, {
            sessions: nextSessions,
            bots: nextBots,
            projects: nextProjects,
            workstreams: nextWorkstreams,
            inbox: nextInbox,
          });
          setRoute(committedRoute);
        } else if (!hasInitialRoutedRef.current) {
          hasInitialRoutedRef.current = true;
          committedRoute = resolveSafeHubRoute<MainRoute>(null, {
            sessions: nextSessions,
            bots: nextBots,
            projects: nextProjects,
            workstreams: nextWorkstreams,
            inbox: nextInbox,
          });
          setRoute(committedRoute);
        }

        const effectiveToken =
          opts && "tokenToCache" in opts
            ? (opts.tokenToCache ?? null)
            : opts && "explicitToken" in opts
              ? (opts.explicitToken ?? null)
              : getHubApiToken();

        hubCacheRef.current.set(base, {
          ...(resolvedProfile ? { profile: resolvedProfile } : {}),
          nodes: nextNodes,
          bots: nextBots,
          sessions: nextSessions,
          projects: nextProjects,
          workstreams: nextWorkstreams,
          inbox: nextInbox,
          overview: prevCached?.overview ?? null,
          drafts: prevCached?.drafts ?? [],
          cronJobs: prevCached?.cronJobs ?? [],
          lastRoute: committedRoute,
          cachedToken: effectiveToken,
          updatedAt: Date.now(),
        });
        opts?.onProfileResolved?.(resolvedProfile);
        const resolvedFingerprint =
          typeof bootRes.hubFingerprint === "string" && bootRes.hubFingerprint.trim()
            ? bootRes.hubFingerprint.trim()
            : null;
        opts?.onFingerprintResolved?.(resolvedFingerprint);

        // Determine active transport: authoritative x-nous-proxy-transport header > explicit hint > dual-endpoint bookmark
        let nextTransport: HubTransportKind | null = observedProxyTransport;
        if (!nextTransport && opts?.transportHint !== undefined) {
          nextTransport = opts.transportHint;
        }
        if (!nextTransport) {
          const matchedBm = savedHubsRef.current.find(
            (bm) => isDualEndpointBookmark(bm) && bookmarkMatchesHubUrl(bm, base),
          );
          if (matchedBm) {
            const normBase = normalizeComparableHubUrl(base);
            if (normalizeComparableHubUrl(matchedBm.lanUrl) === normBase) {
              nextTransport = "lan";
            } else if (
              normalizeComparableHubUrl(matchedBm.fallbackUrl) === normBase ||
              normalizeComparableHubUrl(matchedBm.hubUrl) === normBase
            ) {
              nextTransport = "relay";
            }
          }
        }
        setHubTransport(nextTransport);
        hubTransportRef.current = nextTransport;

        if (typeof bootRes.webBundleId === "string" && bootRes.webBundleId.trim().length > 0) {
          const remoteBundleId = bootRes.webBundleId.trim();
          lastBootstrapBundleIdByHubRef.current.set(base, remoteBundleId);
          if (isTauriDesktop() && webBundleStatusRef.current?.followHub) {
            void checkHubWebBundleUpdate(base, {
              trigger: "bootstrap",
              remoteBundleId,
              token: effectiveToken,
            });
          }
        } else if (bootRes.webBundleId === null) {
          lastBootstrapBundleIdByHubRef.current.set(base, null);
        } else {
          lastBootstrapBundleIdByHubRef.current.delete(base);
          if (
            opts?.checkWebBundleOnLegacyHub &&
            isTauriDesktop() &&
            webBundleStatusRef.current?.followHub
          ) {
            void checkHubWebBundleUpdate(base, {
              trigger: opts.webBundleTrigger ?? "reconnect",
              token: effectiveToken,
            });
          }
        }

        void refreshSecondaryAsync(base, {
          ...(opts && "explicitToken" in opts ? { explicitToken: opts.explicitToken } : {}),
          ...(opts?.signal ? { signal: opts.signal } : {}),
          switchSeq: seqAtStart,
        });

        return "connected";
      } catch (err) {
        if (
          isAbortError(err) ||
          opts?.signal?.aborted ||
          !switchGuardRef.current.isCurrent(seqAtStart) ||
          (!isIntentionalSwitch && normalizeHubCacheKey(hubUrlRef.current) !== base) ||
          (opts?.switchSeq === undefined &&
            connStateAtStart === "connected" &&
            connStateRef.current !== "connected")
        ) {
          return "aborted";
        }
        if (err instanceof HubApiError && err.status === 401) {
          if (commitStateOnError) {
            updateConnState("auth_required");
            setConnError(err.message);
          }
          return "auth_required";
        }
        const detail =
          err instanceof HubApiError
            ? `Hub 返回 HTTP ${err.status}: ${err.message}`
            : err instanceof Error
              ? `${err.message}（目标地址：${base}）`
              : `无法连接到 ${base}`;
        if (commitStateOnError) {
          updateConnState("connection_error");
          setConnError(detail);
        }
        return "connection_error";
      }
    },
    [
      checkHubWebBundleUpdate,
      hasInitialRoutedRef,
      reconcileFreshSessions,
      refreshSecondaryAsync,
      routeRef,
      setRoute,
      updateActiveProfile,
      updateConnState,
    ],
  );

  const resolveHubSwitchToken = useCallback(
    async (targetUrl: string, rawToken: string | null): Promise<string | null> => {
      const clean = rawToken?.trim() || null;
      if (!clean) return null;
      if (isCrossOriginHub(targetUrl)) {
        return clean;
      }
      return await authenticateHubSession(targetUrl, clean, { persistToken: false });
    },
    [],
  );

  const performHubSwitch = useCallback(
    async (params: {
      targetUrl: string;
      profileLabel?: string;
      transportHint?: HubTransportKind | null;
      resolveRawToken: () => Promise<string | null>;
      onColdSuccessExtra?: (info: { resolvedProfile?: string; resolvedFingerprint?: string | null }) => void;
      onWarmRevalidateSuccessExtra?: (info: { resolvedProfile?: string; resolvedFingerprint?: string | null }) => void;
      successToast: string;
      authRequiredToast: string;
      failureToast: string;
      closeSwitcher?: boolean;
    }): Promise<boolean> => {
      const targetUrl = normalizeHubCacheKey(params.targetUrl);
      if (!targetUrl) return false;
      if (!(await confirmLeaveUnsavedDrafts())) {
        return false;
      }
      if (params.closeSwitcher !== false) {
        setHubSwitcherOpen(false);
      }

      const wasConnected = connStateRef.current === "connected";
      const prevHubUrl = normalizeHubCacheKey(hubUrlRef.current);
      const isSameHub = targetUrl === prevHubUrl;

      saveCurrentHubToCache();
      const prevSnapshot =
        wasConnected && prevHubUrl ? hubCacheRef.current.get(prevHubUrl) : null;

      const { seq, signal } = switchGuardRef.current.begin();
      const cached = hubCacheRef.current.get(targetUrl);

      // Fast path (Stale-While-Revalidate): warm Hub snapshot commits in 0ms!
      if (cached && !isSameHub) {
        const restoredRoute = resolveSafeHubRoute<MainRoute>(cached.lastRoute, {
          sessions: cached.sessions,
          bots: cached.bots,
          projects: cached.projects,
          workstreams: cached.workstreams,
          inbox: cached.inbox,
        });
        const warmProfile =
          normalizeProfileName(params.profileLabel) ?? normalizeProfileName(cached.profile);
        setHubApiToken(cached.cachedToken);
        if (warmProfile) {
          updateActiveProfile(warmProfile);
        }
        savePersistedHubUrl(targetUrl);
        setHubUrl(targetUrl);
        hubUrlRef.current = targetUrl;
        setNodes(cached.nodes);
        setBots(cached.bots);
        setSessions(filterMainSessions(cached.sessions));
        setProjects(cached.projects);
        setWorkstreams(cached.workstreams);
        setInbox(cached.inbox);
        setOverview(cached.overview);
        setDrafts(cached.drafts);
        setCronJobs(cached.cronJobs);
        onClearLiveOnHubSwitchRef.current();
        setRoute(restoredRoute);
        hasInitialRoutedRef.current = true;
        updateConnState("connected");
        setConnError(null);
        setIsFirstTimeSetup(false);
        setAuthEpoch((n) => n + 1);
        setSwitchingHub(true);

        try {
          let probeToken: string | null = cached.cachedToken;
          try {
            const freshRaw = await params.resolveRawToken();
            if (!switchGuardRef.current.isCurrent(seq)) return false;
            if (freshRaw) {
              probeToken = await resolveHubSwitchToken(targetUrl, freshRaw);
            }
          } catch {
            // Keep cachedToken if credential lookup fails
          }
          if (!switchGuardRef.current.isCurrent(seq)) return false;

          let resolvedProfile: string | undefined;
          let resolvedFingerprint: string | null | undefined;
          const status = await refreshAll(targetUrl, {
            explicitToken: probeToken,
            signal,
            switchSeq: seq,
            restoreRouteForHub: true,
            preferredRoute: routeRef.current,
            profileLabel: warmProfile,
            tokenToCache: probeToken,
            commitStateOnError: false,
            transportHint: params.transportHint,
            onSuccessBeforeCommit: () => {
              if (probeToken !== cached.cachedToken) {
                setHubApiToken(probeToken);
                setAuthEpoch((n) => n + 1);
              }
            },
            onProfileResolved: (profile) => {
              resolvedProfile = profile;
            },
            onFingerprintResolved: (fp) => {
              resolvedFingerprint = fp;
            },
          });
          if (status === "aborted" || !switchGuardRef.current.isCurrent(seq)) return false;
          if (status === "connected") {
            params.onWarmRevalidateSuccessExtra?.({ resolvedProfile, resolvedFingerprint });
            return true;
          }
          if (status === "auth_required") {
            hubCacheRef.current.delete(targetUrl);
            if (wasConnected && prevSnapshot && prevHubUrl && prevHubUrl !== targetUrl) {
              setHubApiToken(prevSnapshot.cachedToken);
              if (prevSnapshot.profile) {
                updateActiveProfile(prevSnapshot.profile);
              }
              savePersistedHubUrl(prevHubUrl);
              setHubUrl(prevHubUrl);
              hubUrlRef.current = prevHubUrl;
              setNodes(prevSnapshot.nodes);
              setBots(prevSnapshot.bots);
              setSessions(filterMainSessions(prevSnapshot.sessions));
              setProjects(prevSnapshot.projects);
              setWorkstreams(prevSnapshot.workstreams);
              setInbox(prevSnapshot.inbox);
              setOverview(prevSnapshot.overview);
              setDrafts(prevSnapshot.drafts);
              setCronJobs(prevSnapshot.cronJobs);
              onClearLiveOnHubSwitchRef.current();
              if (prevSnapshot.lastRoute) {
                setRoute(prevSnapshot.lastRoute);
              }
              updateConnState("connected");
              setConnError(null);
              setAuthEpoch((n) => n + 1);
              toast.error(params.authRequiredToast);
              return false;
            }
            const reauthMessage = `目标 Hub (${targetUrl}) 需要重新认证，请输入新的 API Token`;
            updateConnState("auth_required");
            setConnError(reauthMessage);
            toast.error(reauthMessage);
            return false;
          }
          toast.warning(`已显示缓存视图，但刷新 ${targetUrl} 失败（目标 Hub 可能离线）`);
          return false;
        } finally {
          if (switchGuardRef.current.isCurrent(seq)) {
            setSwitchingHub(false);
          }
        }
      }

      // Cold path: single-RTT compressed `/api/v1/bootstrap` with immediate loading indicator
      setSwitchingHub(true);
      setConnecting(true);
      if (!wasConnected) setConnError(null);
      try {
        let candidateToken: string | null = null;
        try {
          const rawToken = await params.resolveRawToken();
          if (!switchGuardRef.current.isCurrent(seq)) return false;
          if (rawToken) {
            candidateToken = await resolveHubSwitchToken(targetUrl, rawToken);
          }
        } catch {
          candidateToken = null;
        }
        if (!switchGuardRef.current.isCurrent(seq)) return false;

        const probeToken =
          candidateToken ?? (wasConnected && isSameHub ? getHubApiToken() : null);
        let resolvedProfile: string | undefined;
        let resolvedFingerprint: string | null | undefined;
        const status = await refreshAll(targetUrl, {
          explicitToken: probeToken,
          signal,
          switchSeq: seq,
          restoreRouteForHub: !isSameHub,
          profileLabel: params.profileLabel,
          tokenToCache: probeToken,
          commitStateOnError: !wasConnected,
          transportHint: params.transportHint,
          onSuccessBeforeCommit: () => {
            setHubApiToken(probeToken);
            if (params.profileLabel) {
              updateActiveProfile(params.profileLabel);
            }
            savePersistedHubUrl(targetUrl);
            setHubUrl(targetUrl);
            hubUrlRef.current = targetUrl;
            onClearLiveOnHubSwitchRef.current();
            setAuthEpoch((n) => n + 1);
          },
          onProfileResolved: (profile) => {
            resolvedProfile = profile;
          },
          onFingerprintResolved: (fp) => {
            resolvedFingerprint = fp;
          },
        });
        if (status === "aborted" || !switchGuardRef.current.isCurrent(seq)) return false;
        if (status === "connected") {
          params.onColdSuccessExtra?.({ resolvedProfile, resolvedFingerprint });
          toast.success(params.successToast);
          return true;
        }
        if (status === "auth_required") {
          toast.error(params.authRequiredToast);
        } else {
          toast.error(params.failureToast);
        }
        return false;
      } catch (err) {
        if (isAbortError(err) || !switchGuardRef.current.isCurrent(seq)) return false;
        const msg = err instanceof Error ? err.message : params.failureToast;
        if (!wasConnected) {
          setConnError(msg);
        }
        toast.error(wasConnected ? `${msg}，已保留原 Hub 连接` : msg);
        return false;
      } finally {
        if (switchGuardRef.current.isCurrent(seq)) {
          setSwitchingHub(false);
          setConnecting(false);
        }
      }
    },
    [
      confirmLeaveUnsavedDrafts,
      hasInitialRoutedRef,
      onClearLiveOnHubSwitchRef,
      refreshAll,
      resolveHubSwitchToken,
      routeRef,
      saveCurrentHubToCache,
      setHubSwitcherOpen,
      setRoute,
      updateActiveProfile,
      updateConnState,
    ],
  );

  // Stabilized node refresh callback so NodesView's 15s polling interval is NEVER starved by 60fps streaming (PR-A-P0-8)
  const handleRefreshNodes = useCallback(() => {
    void refreshNodes();
  }, [refreshNodes]);

  // Atomic Hub URL update handler for SettingsView: probes with isolated explicitToken BEFORE committing (PR-A-P0-8, FE-P1-6)
  const handleUpdateHubUrl = useCallback(
    async (u: string): Promise<boolean> => {
      const target = normalizeHubCacheKey(u);
      if (!target) return false;
      return await performHubSwitch({
        targetUrl: target,
        resolveRawToken: async () => (isTauriDesktop() ? await loadHubCredential(target) : null),
        onColdSuccessExtra: ({ resolvedProfile }) => {
          setSavedHubs(
            saveSavedHub({
              name: deriveHubDisplayName(target),
              hubUrl: target,
              ...(resolvedProfile ? { profile: resolvedProfile } : {}),
            }),
          );
        },
        onWarmRevalidateSuccessExtra: ({ resolvedProfile }) => {
          setSavedHubs(
            saveSavedHub({
              name: deriveHubDisplayName(target),
              hubUrl: target,
              ...(resolvedProfile ? { profile: resolvedProfile } : {}),
            }),
          );
        },
        successToast: `已切换到 ${deriveHubDisplayName(target)}`,
        authRequiredToast: `目标 Hub (${target}) 需要新的 API Token，已保留当前在线连接；如需切换请先断开连接后重新登录`,
        failureToast: `无法连接到 ${target}，已保留当前 Hub 连接与登录态`,
        closeSwitcher: false,
      });
    },
    [performHubSwitch],
  );

  // Zero-config Tauri cold-start auto-discovery + OS credential store auto-auth (P0-04, P1-03)
  useEffect(() => {
    let cancelled = false;
    async function boot() {
      const bootSeq = switchGuardRef.current.currentSeq();
      const info = await getDesktopRuntimeInfo();
      if (cancelled || !switchGuardRef.current.isCurrent(bootSeq)) return;

      if (info) {
        setDesktopInfo(info);
        const discovered = info.availableProfiles ?? [];
        setLocalProfiles(discovered);

        const savedCustomUrl = loadPersistedHubUrl();
        const existingBookmarks = loadSavedHubs();
        const resolvedUrl = normalizeHubCacheKey(savedCustomUrl || info.hubUrl);
        const bootProfileHint =
          discovered.find((p) => normalizeHubCacheKey(p.hubUrl) === resolvedUrl)?.profile ??
          existingBookmarks.find((b) => normalizeHubCacheKey(b.hubUrl) === resolvedUrl)?.profile ??
          (resolvedUrl === normalizeHubCacheKey(info.hubUrl) ? info.profile : undefined);
        updateActiveProfile(bootProfileHint ?? info.profile);
        if (resolvedUrl && resolvedUrl !== normalizeHubCacheKey(hubUrlRef.current)) {
          setHubUrl(resolvedUrl);
          hubUrlRef.current = resolvedUrl;
        }

        const firstRun =
          discovered.length === 0 && existingBookmarks.length === 0 && !savedCustomUrl;

        let bootToken: string | null = getHubApiToken();
        if (!bootToken && isCrossOriginHub(resolvedUrl)) {
          const keychainToken = await loadHubCredential(resolvedUrl);
          if (!cancelled && switchGuardRef.current.isCurrent(bootSeq) && keychainToken) {
            bootToken = keychainToken;
          } else if (!cancelled && switchGuardRef.current.isCurrent(bootSeq)) {
            const matchingProf =
              discovered.find((p) => normalizeHubCacheKey(p.hubUrl) === resolvedUrl && p.hasToken) ??
              discovered.find((p) => p.profile === info.profile && p.hasToken) ??
              discovered.find((p) => p.hasToken);
            if (matchingProf) {
              const creds = await getLocalProfileCredentials(matchingProf.profile);
              if (!cancelled && switchGuardRef.current.isCurrent(bootSeq) && creds?.apiToken) {
                bootToken = creds.apiToken;
              }
            }
          }
        }
        if (cancelled || !switchGuardRef.current.isCurrent(bootSeq)) return;

        const firstStatus = await refreshAll(resolvedUrl, {
          ...(bootToken ? { explicitToken: bootToken, tokenToCache: bootToken } : {}),
          profileLabel: bootProfileHint,
          onSuccessBeforeCommit: bootToken
            ? () => {
                setHubApiToken(bootToken);
                setAuthEpoch((n) => n + 1);
              }
            : undefined,
        });
        if (
          cancelled ||
          !switchGuardRef.current.isCurrent(bootSeq) ||
          firstStatus === "connected" ||
          firstStatus === "aborted"
        ) {
          return;
        }

        if (firstStatus === "connection_error" && firstRun) {
          setIsFirstTimeSetup(true);
          return;
        }

        if (firstStatus === "auth_required") {
          const keychainToken = await loadHubCredential(resolvedUrl);
          if (
            !cancelled &&
            switchGuardRef.current.isCurrent(bootSeq) &&
            keychainToken &&
            keychainToken !== bootToken
          ) {
            try {
              const resolvedTok = await resolveHubSwitchToken(resolvedUrl, keychainToken);
              if (cancelled || !switchGuardRef.current.isCurrent(bootSeq)) return;
              const afterKeychain = await refreshAll(resolvedUrl, {
                explicitToken: resolvedTok,
                tokenToCache: resolvedTok,
                profileLabel: bootProfileHint,
                onSuccessBeforeCommit: () => {
                  setHubApiToken(resolvedTok);
                  setAuthEpoch((n) => n + 1);
                },
              });
              if (afterKeychain === "connected" || afterKeychain === "aborted") return;
            } catch {
              // Saved credential may be stale; fall through cleanly
            }
          }

          const matchingProf =
            discovered.find((p) => normalizeHubCacheKey(p.hubUrl) === resolvedUrl && p.hasToken) ??
            discovered.find((p) => p.profile === info.profile && p.hasToken) ??
            discovered.find((p) => p.hasToken);
          if (matchingProf) {
            const creds = await getLocalProfileCredentials(matchingProf.profile);
            if (
              !cancelled &&
              switchGuardRef.current.isCurrent(bootSeq) &&
              creds?.apiToken &&
              creds.apiToken !== bootToken
            ) {
              try {
                const resolvedTok = await resolveHubSwitchToken(resolvedUrl, creds.apiToken);
                if (cancelled || !switchGuardRef.current.isCurrent(bootSeq)) return;
                await refreshAll(resolvedUrl, {
                  explicitToken: resolvedTok,
                  tokenToCache: resolvedTok,
                  profileLabel: matchingProf.profile,
                  onSuccessBeforeCommit: () => {
                    setHubApiToken(resolvedTok);
                    updateActiveProfile(matchingProf.profile);
                    setAuthEpoch((n) => n + 1);
                  },
                });
                return;
              } catch {
                // Fall back to ConnectHubScreen cleanly
              }
            }
          }
        }
        return;
      }

      await refreshAll();
    }
    void boot();
    return () => {
      cancelled = true;
    };
  }, []);

  // Confirm healthy React boot to disarm the 10s desktop hot-reload watchdog & load bundle status.
  useEffect(() => {
    if (!isTauriDesktop()) return;
    let cancelled = false;
    void (async () => {
      const confirmed = (await confirmWebBundleBoot()) ?? (await getWebBundleStatus());
      if (cancelled || !confirmed) return;
      setWebBundleStatus(confirmed);
      if (confirmed.lastRollbackReason && !webBundleRollbackToastedRef.current) {
        webBundleRollbackToastedRef.current = true;
        toast.warning(confirmed.lastRollbackReason, { duration: 8_000 });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-follow connected Hub Web bundle on initial connect, reconnect recovery, Hub switch,
  // or when `followHub` transitions on (without caching a one-shot key that prevents live re-checks).
  useEffect(() => {
    const prevConn = prevConnStateRef.current;
    prevConnStateRef.current = connState;
    if (!isTauriDesktop()) return;
    if (connState !== "connected" || !webBundleStatus?.followHub) return;
    const normalizedHub = normalizeHubCacheKey(hubUrl);
    if (!normalizedHub) return;
    const recoveredFromDisconnect = prevConn !== "connected" && prevConn !== "booting";
    const cachedBootstrapId = lastBootstrapBundleIdByHubRef.current.get(normalizedHub);
    void checkHubWebBundleUpdate(normalizedHub, {
      trigger: recoveredFromDisconnect ? "reconnect" : "initial",
      remoteBundleId: cachedBootstrapId,
    });
  }, [connState, hubUrl, webBundleStatus?.followHub, checkHubWebBundleUpdate]);

  // Throttled foreground (`visibilitychange` visible / `focus`) Web bundle check (max once per 60s).
  useEffect(() => {
    if (!isTauriDesktop()) return;
    if (connState !== "connected" || !webBundleStatus?.followHub) return;
    const triggerForegroundCheck = () => {
      if (document.visibilityState !== "visible") return;
      const normalizedHub = normalizeHubCacheKey(hubUrlRef.current);
      if (!normalizedHub) return;
      void checkHubWebBundleUpdate(normalizedHub, { trigger: "foreground" });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        triggerForegroundCheck();
      }
    };
    const onWindowFocus = () => {
      triggerForegroundCheck();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onWindowFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onWindowFocus);
    };
  }, [connState, webBundleStatus?.followHub, checkHubWebBundleUpdate]);

  // Native Tauri Tray profile switching — instant cached switch + race-safe revalidation
  useEffect(() => {
    return subscribeNativeProfileSwitch(({ profile, hubUrl: nextHub }) => {
      const targetUrl = normalizeHubCacheKey(nextHub);
      void performHubSwitch({
        targetUrl,
        profileLabel: profile,
        resolveRawToken: async () => {
          const creds = await getLocalProfileCredentials(profile);
          return creds?.apiToken ?? (await loadHubCredential(targetUrl));
        },
        successToast: `已切换到 ${profile} Profile`,
        authRequiredToast: `无法切换到 ${profile} Profile（${targetUrl} 需要认证），已保留原连接`,
        failureToast: `无法切换到 ${profile} Profile（${targetUrl} 不可达），已保留原连接`,
      });
    });
  }, [performHubSwitch]);

  async function handleSubmitAuth(
    targetUrl: string,
    token: string,
    opts: { rememberCredential: boolean; label?: string; lanUrl?: string; fallbackUrl?: string },
  ) {
    const normalizedTarget = normalizeHubCacheKey(targetUrl);
    if (!normalizedTarget) return;
    const prevHub = normalizeHubCacheKey(hubUrlRef.current);
    const { seq, signal } = switchGuardRef.current.begin();
    setConnecting(true);
    setConnError(null);
    try {
      const resolvedToken = await authenticateHubSession(normalizedTarget, token, {
        persistToken: false,
      });
      if (!switchGuardRef.current.isCurrent(seq)) return;
      let resolvedProfile: string | undefined;
      let resolvedFingerprint: string | null | undefined;
      const cleanLanUrl = normalizeOptionalHubUrl(opts.lanUrl);
      const cleanFallbackUrl = normalizeOptionalHubUrl(opts.fallbackUrl);
      const status = await refreshAll(normalizedTarget, {
        explicitToken: resolvedToken,
        tokenToCache: resolvedToken,
        signal,
        switchSeq: seq,
        restoreRouteForHub: normalizedTarget !== prevHub,
        onSuccessBeforeCommit: () => {
          setHubApiToken(resolvedToken);
          savePersistedHubUrl(normalizedTarget);
          setHubUrl(normalizedTarget);
          hubUrlRef.current = normalizedTarget;
          if (normalizedTarget !== prevHub) {
            onClearLiveOnHubSwitchRef.current();
          }
          setAuthEpoch((n) => n + 1);
        },
        onProfileResolved: (profile) => {
          resolvedProfile = profile;
        },
        onFingerprintResolved: (fp) => {
          resolvedFingerprint = fp;
        },
      });
      if (status === "aborted" || !switchGuardRef.current.isCurrent(seq)) return;
      if (status === "connected") {
        const updated = saveSavedHub({
          name: opts.label || deriveHubDisplayName(normalizedTarget),
          hubUrl: normalizedTarget,
          ...(cleanLanUrl ? { lanUrl: cleanLanUrl } : {}),
          ...(cleanFallbackUrl ? { fallbackUrl: cleanFallbackUrl } : {}),
          ...(resolvedFingerprint ? { hubFingerprint: resolvedFingerprint } : {}),
          ...(resolvedProfile ? { profile: resolvedProfile } : {}),
        });
        setSavedHubs(updated);
        if (isTauriDesktop() && opts.rememberCredential) {
          const credRes = await saveHubCredential(normalizedTarget, token);
          if (!credRes.ok) {
            const storeName = credentialStoreName();
            toast.error(
              `已连接 Hub，但保存凭据到${storeName}失败：${credRes.error ?? `请检查系统凭据权限或解锁${storeName}`}`,
            );
          }
        }
      }
    } catch (err) {
      if (isAbortError(err) || !switchGuardRef.current.isCurrent(seq)) return;
      setConnError(err instanceof Error ? err.message : "认证失败");
    } finally {
      if (switchGuardRef.current.isCurrent(seq)) {
        setConnecting(false);
      }
    }
  }

  async function handleRetryConnection(
    targetUrl: string,
    opts?: { label?: string; lanUrl?: string; fallbackUrl?: string },
  ) {
    const normalizedTarget = normalizeHubCacheKey(targetUrl);
    if (!normalizedTarget) return;
    const prevHub = normalizeHubCacheKey(hubUrlRef.current);
    const { seq, signal } = switchGuardRef.current.begin();
    setConnecting(true);
    setConnError(null);
    setIsFirstTimeSetup(false);
    try {
      let candidateToken: string | null = null;
      if (isTauriDesktop()) {
        const savedToken = await loadHubCredential(normalizedTarget);
        if (!switchGuardRef.current.isCurrent(seq)) return;
        if (savedToken) {
          try {
            candidateToken = await authenticateHubSession(normalizedTarget, savedToken, {
              persistToken: false,
            });
          } catch {
            candidateToken = null;
          }
        }
      }
      if (!switchGuardRef.current.isCurrent(seq)) return;
      let resolvedProfile: string | undefined;
      let resolvedFingerprint: string | null | undefined;
      const cleanLanUrl = normalizeOptionalHubUrl(opts?.lanUrl);
      const cleanFallbackUrl = normalizeOptionalHubUrl(opts?.fallbackUrl);
      const status = await refreshAll(normalizedTarget, {
        explicitToken: candidateToken,
        tokenToCache: candidateToken,
        signal,
        switchSeq: seq,
        restoreRouteForHub: normalizedTarget !== prevHub,
        commitStateOnError: true,
        onSuccessBeforeCommit: () => {
          setHubApiToken(candidateToken);
          savePersistedHubUrl(normalizedTarget);
          setHubUrl(normalizedTarget);
          hubUrlRef.current = normalizedTarget;
          if (normalizedTarget !== prevHub) {
            onClearLiveOnHubSwitchRef.current();
          }
          setAuthEpoch((n) => n + 1);
        },
        onProfileResolved: (profile) => {
          resolvedProfile = profile;
        },
        onFingerprintResolved: (fp) => {
          resolvedFingerprint = fp;
        },
      });
      if (status === "aborted" || !switchGuardRef.current.isCurrent(seq)) return;
      if (status === "connected") {
        const updated = saveSavedHub({
          name: opts?.label || deriveHubDisplayName(normalizedTarget),
          hubUrl: normalizedTarget,
          ...(cleanLanUrl ? { lanUrl: cleanLanUrl } : {}),
          ...(cleanFallbackUrl ? { fallbackUrl: cleanFallbackUrl } : {}),
          ...(resolvedFingerprint ? { hubFingerprint: resolvedFingerprint } : {}),
          ...(resolvedProfile ? { profile: resolvedProfile } : {}),
        });
        setSavedHubs(updated);
      }
    } finally {
      if (switchGuardRef.current.isCurrent(seq)) {
        setConnecting(false);
      }
    }
  }

  async function handleConnectLocalProfile(profileSummary: LocalProfileSummary) {
    const targetUrl = normalizeHubCacheKey(profileSummary.hubUrl);
    const wasConnected = connStateRef.current === "connected";
    await performHubSwitch({
      targetUrl,
      profileLabel: profileSummary.profile,
      resolveRawToken: async () => {
        const creds = await getLocalProfileCredentials(profileSummary.profile);
        return creds?.apiToken ?? (await loadHubCredential(targetUrl));
      },
      successToast: `已切换到本机 ${profileSummary.profile} Profile`,
      authRequiredToast: wasConnected
        ? `切换 ${profileSummary.profile} 需要重新认证，已保留原 Hub 连接`
        : `切换 ${profileSummary.profile} 需要认证，请检查该 Profile 的 Token`,
      failureToast: wasConnected
        ? `切换 ${profileSummary.profile} 失败，已保留原 Hub 连接`
        : `切换 ${profileSummary.profile} 失败，请检查该 Profile 的 Hub 状态`,
    });
  }

  async function handleConnectSavedHub(bookmark: SavedHubBookmark) {
    let targetUrl = normalizeHubCacheKey(bookmark.hubUrl);
    let transportHint: HubTransportKind | null | undefined = undefined;
    const hasDualLan = Boolean(normalizeOptionalHubUrl(bookmark.lanUrl));

    if (hasDualLan) {
      const desktopLanTok = isTauriDesktop()
        ? (await loadHubCredential(normalizeHubCacheKey(bookmark.lanUrl!))) ??
          (await loadHubCredential(targetUrl))
        : null;
      const resolved = await resolveBestHubEndpoint(bookmark, {
        token: desktopLanTok ?? getHubApiToken(),
      });
      if (resolved.url) {
        targetUrl = normalizeHubCacheKey(resolved.url);
      }
      transportHint = resolved.transport;
    }

    const wasConnected = connStateRef.current === "connected";
    await performHubSwitch({
      targetUrl,
      profileLabel: bookmark.profile,
      transportHint,
      resolveRawToken: async () => {
        if (!isTauriDesktop()) return null;
        return (
          (await loadHubCredential(targetUrl)) ??
          (targetUrl !== normalizeHubCacheKey(bookmark.hubUrl)
            ? await loadHubCredential(normalizeHubCacheKey(bookmark.hubUrl))
            : null)
        );
      },
      onColdSuccessExtra: ({ resolvedProfile, resolvedFingerprint }) => {
        setSavedHubs(
          saveSavedHub({
            ...bookmark,
            hubUrl: hasDualLan ? normalizeHubCacheKey(bookmark.hubUrl) : targetUrl,
            ...(resolvedFingerprint && !bookmark.hubFingerprint
              ? { hubFingerprint: resolvedFingerprint }
              : {}),
            ...(resolvedProfile ? { profile: resolvedProfile } : {}),
            lastConnectedAt: Date.now(),
          }),
        );
      },
      onWarmRevalidateSuccessExtra: ({ resolvedProfile, resolvedFingerprint }) => {
        setSavedHubs(
          saveSavedHub({
            ...bookmark,
            hubUrl: hasDualLan ? normalizeHubCacheKey(bookmark.hubUrl) : targetUrl,
            ...(resolvedFingerprint && !bookmark.hubFingerprint
              ? { hubFingerprint: resolvedFingerprint }
              : {}),
            ...(resolvedProfile ? { profile: resolvedProfile } : {}),
            lastConnectedAt: Date.now(),
          }),
        );
      },
      successToast: `已切换到 ${bookmark.name}${transportHint === "lan" ? " (LAN)" : transportHint === "relay" ? " (Relay)" : ""}`,
      authRequiredToast: `${bookmark.name} 需要重新认证，请先断开连接或输入新的 API Token`,
      failureToast: wasConnected
        ? `切换到 ${bookmark.name} 失败，已保留原 Hub 连接`
        : `切换到 ${bookmark.name} 失败，请检查目标 Hub 状态`,
    });
  }

  const handleReprobeLan = useCallback(
    async (opts?: { silent?: boolean }): Promise<boolean> => {
      if (reprobingLanRef.current || connStateRef.current !== "connected") return false;
      const currentBase = normalizeHubCacheKey(hubUrlRef.current);
      if (!currentBase) return false;
      reprobingLanRef.current = true;
      setReprobingLan(true);
      try {
        const matchedDualBm = savedHubsRef.current.find(
          (bm) => isDualEndpointBookmark(bm) && bookmarkMatchesHubUrl(bm, currentBase),
        );
        if (matchedDualBm && matchedDualBm.lanUrl) {
          const lanTarget = normalizeHubCacheKey(matchedDualBm.lanUrl);
          const tok = isTauriDesktop()
            ? (await loadHubCredential(lanTarget)) ??
              (await loadHubCredential(normalizeHubCacheKey(matchedDualBm.hubUrl))) ??
              getHubApiToken()
            : getHubApiToken();
          const resolved = await resolveBestHubEndpoint(matchedDualBm, { token: tok });
          if (resolved.lanReachable && resolved.transport === "lan") {
            if (normalizeComparableHubUrl(currentBase) === normalizeComparableHubUrl(lanTarget)) {
              setHubTransport("lan");
              hubTransportRef.current = "lan";
              if (!opts?.silent) toast.success("当前已处于局域网直连 (LAN)");
              return true;
            }
            return await performHubSwitch({
              targetUrl: lanTarget,
              profileLabel: matchedDualBm.profile,
              transportHint: "lan",
              resolveRawToken: async () => tok,
              onColdSuccessExtra: ({ resolvedProfile, resolvedFingerprint }) => {
                setSavedHubs(
                  saveSavedHub({
                    ...matchedDualBm,
                    ...(resolvedFingerprint && !matchedDualBm.hubFingerprint
                      ? { hubFingerprint: resolvedFingerprint }
                      : {}),
                    ...(resolvedProfile ? { profile: resolvedProfile } : {}),
                    lastConnectedAt: Date.now(),
                  }),
                );
              },
              onWarmRevalidateSuccessExtra: ({ resolvedProfile, resolvedFingerprint }) => {
                setSavedHubs(
                  saveSavedHub({
                    ...matchedDualBm,
                    ...(resolvedFingerprint && !matchedDualBm.hubFingerprint
                      ? { hubFingerprint: resolvedFingerprint }
                      : {}),
                    ...(resolvedProfile ? { profile: resolvedProfile } : {}),
                    lastConnectedAt: Date.now(),
                  }),
                );
              },
              successToast: `已切换至局域网直连 (${matchedDualBm.name})`,
              authRequiredToast: `${matchedDualBm.name} 局域网端需要重新认证，已保留 Relay 连接`,
              failureToast: `${matchedDualBm.name} 局域网直连切换失败，已保留 Relay 连接`,
              closeSwitcher: false,
            });
          }
          if (!opts?.silent) {
            toast.info("局域网地址暂不可达，保持 Relay 连接");
          }
          return false;
        }

        // Single-URL local relay proxy: inspect /_nous/proxy-status or re-read bootstrap transport header
        if (typeof globalThis.fetch === "function") {
          try {
            const statusRes = await fetch(`${currentBase}/_nous/proxy-status`, {
              method: "GET",
              signal: AbortSignal.timeout(1_200),
            });
            if (statusRes.ok) {
              const statusJson = (await statusRes.json().catch(() => null)) as {
                transport?: string;
              } | null;
              const parsed = parseProxyTransportHeader(
                statusJson?.transport ?? statusRes.headers?.get?.("x-nous-proxy-transport"),
              );
              if (parsed) {
                setHubTransport(parsed);
                hubTransportRef.current = parsed;
                if (parsed === "lan") {
                  if (!opts?.silent) toast.success("代理已恢复局域网直连 (LAN)");
                  return true;
                }
                if (!opts?.silent) toast.info("局域网地址暂不可达，代理保持 Relay 连接");
                return false;
              }
            }
          } catch {
            // Fall through to bootstrap refresh
          }
        }
        await refreshAll(currentBase);
        const nowLan = hubTransportRef.current === "lan";
        if (!opts?.silent) {
          if (nowLan) toast.success("已切换至局域网直连 (LAN)");
          else toast.info("局域网暂不可达，保持 Relay 连接");
        }
        return nowLan;
      } finally {
        reprobingLanRef.current = false;
        setReprobingLan(false);
      }
    },
    [performHubSwitch, refreshAll],
  );

  // Auto re-probe LAN on network online / window focus after cooldown when currently on Relay
  useEffect(() => {
    if (connState !== "connected" || hubTransport !== "relay") return;
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const AUTO_REPROBE_COOLDOWN_MS = 30_000;
    const maybeReprobe = () => {
      if (connStateRef.current !== "connected" || hubTransportRef.current !== "relay") return;
      const now = Date.now();
      if (now - lastAutoReprobeAtRef.current < AUTO_REPROBE_COOLDOWN_MS) return;
      lastAutoReprobeAtRef.current = now;
      void handleReprobeLan({ silent: true });
    };
    window.addEventListener("online", maybeReprobe);
    window.addEventListener("focus", maybeReprobe);
    return () => {
      window.removeEventListener("online", maybeReprobe);
      window.removeEventListener("focus", maybeReprobe);
    };
  }, [connState, hubTransport, handleReprobeLan]);

  const canReprobeLan =
    hubTransport === "relay" ||
    savedHubs.some((bm) => isDualEndpointBookmark(bm) && bookmarkMatchesHubUrl(bm, hubUrl));

  async function handleDisconnect() {
    setHubSwitcherOpen(false);
    const ok = await confirmLeaveUnsavedDrafts();
    if (!ok) return;
    const activeUrl = hubUrlRef.current;
    switchGuardRef.current.cancel();
    hubCacheRef.current.delete(activeUrl);
    const normalizedActive = normalizeHubCacheKey(activeUrl);
    appliedSyncSeqByHubRef.current.delete(normalizedActive);
    observedRemoteSyncSeqByHubRef.current.delete(normalizedActive);
    setSwitchingHub(false);
    setHubTransport(null);
    hubTransportRef.current = null;
    updateConnState("auth_required");
    setConnError("已主动断开连接，可切换 Hub 地址或重新登录。");
    await logoutHubSession(activeUrl);
  }

  // Sync server-backed turn bookmarks & discovered plugins with Hub on connect
  useEffect(() => {
    if (connState === "connected" && hubUrl) {
      configureTurnBookmarksHub(hubUrl);
      void syncTurnBookmarksFromHub(hubUrl);
      void refreshHubPlugins(hubUrl);
    } else {
      configureTurnBookmarksHub(null);
      clearHubPluginsStore();
    }
  }, [connState, hubUrl]);

  return {
    hubUrl,
    setHubUrl,
    activeProfile,
    hubTransport,
    reprobingLan,
    canReprobeLan,
    handleReprobeLan,
    desktopInfo,
    localProfiles,
    savedHubs,
    setSavedHubs,
    isFirstTimeSetup,
    connState,
    connError,
    connecting,
    switchingHub,
    authEpoch,
    nodes,
    bots,
    sessions,
    setSessions,
    projects,
    workstreams,
    inbox,
    overview,
    drafts,
    cronJobs,
    webBundleStatus,
    setWebBundleStatus,
    checkHubWebBundleUpdate,
    flushDeferredWebBundleUpdate,
    stateSnapshotRef,
    refreshSessions,
    refreshInbox,
    refreshNodes,
    refreshBots,
    refreshProjects,
    refreshWorkstreams,
    refreshObservatory,
    refreshAll,
    noteSyncSeq,
    applySyncDelta,
    handleRefreshNodes,
    handleUpdateHubUrl,
    handleSubmitAuth,
    handleRetryConnection,
    handleConnectLocalProfile,
    handleConnectSavedHub,
    handleDisconnect,
  };
}
