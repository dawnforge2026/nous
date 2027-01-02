import type {
  BotSummary,
  CronJobRecord,
  InboxPayload,
  NodeSummary,
  ObservatoryOverview,
  ProjectSummary,
  SessionSummary,
  SkillDraftRecord,
  WorkstreamSummary,
} from "./api.js";

export type SwitchableRoute =
  | { kind: "inbox" }
  | { kind: "workstreams" }
  | { kind: "workstream"; workstreamId: string }
  | { kind: "room"; roomId: string }
  | { kind: "session"; sessionId: string }
  | { kind: "bot"; botId: string; subTab?: string }
  | { kind: "project"; projectId: string }
  | { kind: "nodes" }
  | { kind: "cua"; nodeId?: string }
  | { kind: "browser" }
  | { kind: "observatory" }
  | { kind: "settings" }
  | { kind: "spotlight" }
  | { kind: "plugin"; pluginId: string; surfaceId: string; slot?: string };

export interface HubSnapshotCacheEntry<TRoute extends SwitchableRoute = SwitchableRoute> {
  hubUrl: string;
  profile?: string;
  nodes: NodeSummary[];
  bots: BotSummary[];
  sessions: SessionSummary[];
  projects: ProjectSummary[];
  workstreams: WorkstreamSummary[];
  inbox: InboxPayload | null;
  overview: ObservatoryOverview | null;
  drafts: SkillDraftRecord[];
  cronJobs: CronJobRecord[];
  lastRoute: TRoute | null;
  cachedToken: string | null;
  updatedAt: number;
}

export function normalizeHubCacheKey(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * Bounded per-Hub in-memory snapshot & last-route cache supporting 0ms perceived
 * Stale-While-Revalidate multi-Hub switching without leaking unbounded memory.
 */
export class HubSnapshotCache<TRoute extends SwitchableRoute = SwitchableRoute> {
  private readonly map = new Map<string, HubSnapshotCacheEntry<TRoute>>();
  private readonly maxEntries: number;

  constructor(maxEntries = 12) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  public get size(): number {
    return this.map.size;
  }

  public get(hubUrl: string): HubSnapshotCacheEntry<TRoute> | null {
    const key = normalizeHubCacheKey(hubUrl);
    if (!key) return null;
    const entry = this.map.get(key);
    if (!entry) return null;
    // Refresh LRU recency
    this.map.delete(key);
    this.map.set(key, entry);
    return entry;
  }

  public set(hubUrl: string, entry: Omit<HubSnapshotCacheEntry<TRoute>, "hubUrl">): void {
    const key = normalizeHubCacheKey(hubUrl);
    if (!key) return;
    this.map.delete(key);
    this.map.set(key, { ...entry, hubUrl: key });
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
    }
  }

  public saveRoute(hubUrl: string, route: TRoute): void {
    const existing = this.get(hubUrl);
    if (!existing) return;
    existing.lastRoute = route;
  }

  public updateSecondary(
    hubUrl: string,
    secondary: {
      overview?: ObservatoryOverview | null;
      drafts?: SkillDraftRecord[];
      cronJobs?: CronJobRecord[];
    },
  ): void {
    const existing = this.get(hubUrl);
    if (!existing) return;
    if (secondary.overview !== undefined) existing.overview = secondary.overview;
    if (secondary.drafts !== undefined) existing.drafts = secondary.drafts;
    if (secondary.cronJobs !== undefined) existing.cronJobs = secondary.cronJobs;
    existing.updatedAt = Date.now();
  }

  public delete(hubUrl: string): void {
    const key = normalizeHubCacheKey(hubUrl);
    if (!key) return;
    this.map.delete(key);
  }

  public clear(): void {
    this.map.clear();
  }
}

/**
 * Computes a valid route for a target Hub after switching or revalidating so stale IDs
 * from another Hub never flash "该会话已删除或已归档".
 */
export function resolveSafeHubRoute<TRoute extends SwitchableRoute>(
  preferredRoute: TRoute | null | undefined,
  data: {
    sessions: readonly SessionSummary[];
    bots: readonly BotSummary[];
    projects: readonly ProjectSummary[];
    workstreams: readonly WorkstreamSummary[];
    inbox: InboxPayload | null;
  },
): TRoute {
  if (preferredRoute) {
    switch (preferredRoute.kind) {
      case "session":
        if (data.sessions.some((s) => s.id === preferredRoute.sessionId)) {
          return preferredRoute;
        }
        break;
      case "bot":
        if (data.bots.some((b) => b.id === preferredRoute.botId)) {
          return preferredRoute;
        }
        break;
      case "project":
        if (data.projects.some((p) => p.id === preferredRoute.projectId)) {
          return preferredRoute;
        }
        break;
      case "workstream":
        if (data.workstreams.some((w) => w.id === preferredRoute.workstreamId)) {
          return preferredRoute;
        }
        break;
      default:
        return preferredRoute;
    }
  }

  const pendingActionCount =
    (data.inbox?.pendingApprovals.length ?? 0) +
    (data.inbox?.pendingDecisions?.length ?? 0) +
    (data.inbox?.pendingTakeovers?.length ?? 0) +
    (data.inbox?.pendingDrafts.length ?? 0);
  if (pendingActionCount > 0) {
    return { kind: "inbox" } as TRoute;
  }

  const activeNonArchived = data.sessions
    .filter((s) => !s.archived && s.status !== "closed")
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (activeNonArchived[0]) {
    return { kind: "session", sessionId: activeNonArchived[0].id } as TRoute;
  }

  if (data.bots[0]) {
    return { kind: "bot", botId: data.bots[0].id, subTab: "chats" } as TRoute;
  }

  return { kind: "inbox" } as TRoute;
}

/**
 * Monotonic switch sequence guard + AbortController coordinator so rapid concurrent
 * Hub switches cancel previous in-flight requests and never commit stale out-of-order state.
 */
export class SwitchSequenceGuard {
  private seq = 0;
  private activeController: AbortController | null = null;

  public begin(): { seq: number; signal: AbortSignal } {
    this.activeController?.abort();
    this.seq += 1;
    const controller = new AbortController();
    this.activeController = controller;
    return { seq: this.seq, signal: controller.signal };
  }

  public isCurrent(seq: number): boolean {
    return seq === this.seq;
  }

  public currentSeq(): number {
    return this.seq;
  }

  public cancel(): void {
    this.activeController?.abort();
    this.activeController = null;
    this.seq += 1;
  }
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "AbortError";
}
