import type { WebSocket } from "ws";
import { z } from "zod";
import { sanitizeTakeoverUrl } from "@nous/channel-sdk";
import { redactSecrets } from "@nous/knowledge";
import {
  AcpWarmPoolDiagnosticsSchema,
  BrowserLaunchModeSchema,
  BrowserStreamFrameSchema,
  BrowserTakeoverHandoffKindSchema,
  BrowserTakeoverOriginSchema,
  BrowserTakeoverStatusSchema,
  NodeCapabilitiesSchema,
  NodeDoctorReportSchema,
  NodeDoctorSyncResultSchema,
  type AcpWarmPoolDiagnostics,
  type BrowserProfileMeta,
  type BrowserProfileSummary,
  type BrowserStreamFrame,
  type BrowserStreamMode,
  type BrowserTakeoverRecord,
  type NodeCapabilities,
  type NodeDoctorReport,
  type NodeDoctorSyncResult,
} from "@nous/protocol";

export const DEFAULT_INTERACTIVE_PROFILE_LOCK_TTL_MS = 10 * 60_000;
export const DEFAULT_BROWSER_TAKEOVER_AUTO_CLEAR_POLL_MS = 2_000;
export const DEFAULT_BROWSER_TAKEOVER_AUTO_CLEAR_MAX_TTL_MS = 10 * 60_000;
export const MAX_BROWSER_VIEWERS_PER_PROFILE = 8;

export const BROWSER_TAKEOVER_REQUEST_INSTRUCTION =
  "Human takeover requested. Stop calling browser tools in this turn, briefly inform the user why takeover is needed, and end your turn. Hub will automatically resume this session once the user completes or cancels takeover.";

export const BROWSER_TAKEOVER_PAUSED_INSTRUCTION =
  "This browser tab is paused for human takeover. Stop browser calls and end your turn; Hub will auto-resume when human finishes.";

export interface InteractiveProfileLock {
  viewerId: string;
  nodeId: string;
  profileId: string;
  sessionId?: string;
  takeoverId?: string;
  leaseId?: string;
  tabLabel?: string;
  lastActiveAt: number;
}

export interface PausedBrowserLeaseEntry {
  takeoverId: string;
  sessionId: string;
  nodeId: string;
  profileId: string;
  pausedAt: number;
}

export interface BrowserViewerTransport {
  readonly id?: string;
  readonly peerId?: string;
  readonly deviceId?: string;
  isOpen(): boolean;
  bufferedAmount(): number;
  send(raw: string): void;
  close(code?: number, reason?: string): void;
}

export interface BrowserViewerEntry {
  viewerId: string;
  ws?: WebSocket;
  transport?: BrowserViewerTransport;
  detach?: () => void;
  nodeId: string;
  profileId: string;
  mode: BrowserStreamMode;
  forceSpectate?: boolean;
  peerId?: string;
  deviceId?: string;
  leaseId?: string;
  takeoverId?: string;
  maxFps: number;
  connectedAt: number;
}

export type EnrichedBrowserTakeover = BrowserTakeoverRecord & {
  botName?: string;
  sessionTitle?: string;
  nodeName?: string;
  screenshotUrl?: string;
};

export const CreateBrowserTakeoverRestBodySchema = z.object({
  sessionId: z.string().trim().min(1),
  nodeId: z.string().trim().min(1).optional(),
  profileId: z.string().trim().min(1),
  leaseId: z.string().trim().min(1).optional(),
  tabLabel: z.string().trim().min(1).optional(),
  reason: z.string().trim().max(2000).optional(),
  hintUrl: z.string().url().optional(),
  checkUrl: z.string().url().optional(),
  loginUrlPattern: z.string().max(256).optional(),
  origin: BrowserTakeoverOriginSchema.default("human_interrupt"),
  handoffKind: BrowserTakeoverHandoffKindSchema.optional(),
  launchMode: BrowserLaunchModeSchema.optional(),
  autoResumeOnClear: z.boolean().optional(),
});
export type CreateBrowserTakeoverRestBody = z.infer<typeof CreateBrowserTakeoverRestBodySchema>;

export const TakeoverStatusFilterQuerySchema = z.union([
  z.literal("open"),
  z.literal("all"),
  BrowserTakeoverStatusSchema,
]);
export type TakeoverStatusFilterQuery = z.infer<typeof TakeoverStatusFilterQuerySchema>;

export function assertHttpOrHttpsUrl(rawUrl: string, label = "url"): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`BROWSER_SCHEME_BLOCKED: Invalid ${label} "${trimmed}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `BROWSER_SCHEME_BLOCKED: Disallowed URL scheme "${parsed.protocol}" for ${label}; only http: and https: are permitted`,
    );
  }
  return parsed.toString();
}

export function buildTakeoverDeepLinkUrl(
  baseUrl: string,
  takeover: Pick<BrowserTakeoverRecord, "id" | "nodeId" | "profileId" | "leaseId">,
): string | undefined {
  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  if (!cleanBase) return undefined;
  const params = new URLSearchParams();
  params.set("node", takeover.nodeId);
  params.set("profile", takeover.profileId);
  if (takeover.leaseId) {
    params.set("lease", takeover.leaseId);
  }
  params.set("takeover", takeover.id);
  params.set("mode", "interactive");
  return sanitizeTakeoverUrl(`${cleanBase}/#/browser?${params.toString()}`);
}

export function buildTakeoverResumePrompt(params: {
  takeover: BrowserTakeoverRecord;
  effectiveLeaseId?: string;
  reacquiredLease?: boolean;
}): string {
  const { takeover, effectiveLeaseId, reacquiredLease } = params;
  const leaseStr = effectiveLeaseId ?? "none";
  const safeResolvedUrl = takeover.resolvedUrl
    ? (sanitizeTakeoverUrl(takeover.resolvedUrl) ?? redactSecrets(takeover.resolvedUrl))
    : undefined;
  const safeNote = takeover.resolutionNote ? redactSecrets(takeover.resolutionNote) : undefined;

  if (takeover.status === "completed") {
    const lines = [
      `[BROWSER_TAKEOVER_COMPLETED takeoverId=${takeover.id} nodeId=${takeover.nodeId} profileId=${takeover.profileId} leaseId=${leaseStr}]`,
      "The human user has completed the browser takeover and handed control back to you.",
      `- Takeover ID: ${takeover.id}`,
      `- Node / Profile: ${takeover.nodeId} / ${takeover.profileId}`,
      effectiveLeaseId
        ? `- Lease ID: ${effectiveLeaseId}${reacquiredLease ? " (re-acquired automatically after reconnect with persistent profile cookies)" : ""}`
        : "- Lease ID: none (call `nous_browser_open` on this profile to open a tab)",
      ...(safeResolvedUrl ? [`- Resolved URL: ${safeResolvedUrl}`] : []),
      ...(takeover.ssoStatus ? [`- SSO Status: ${takeover.ssoStatus}`] : []),
      ...(safeNote ? [`- Resolution Note: ${safeNote}`] : []),
      "Continue your task from where you paused (inspect the current page state first with `nous_browser_inspect` or reuse the lease above).",
    ];
    return lines.join("\n");
  }

  const lines = [
    `[BROWSER_TAKEOVER_CANCELLED takeoverId=${takeover.id} nodeId=${takeover.nodeId} profileId=${takeover.profileId} leaseId=${leaseStr}]`,
    "The human user cancelled the browser takeover request.",
    `- Takeover ID: ${takeover.id}`,
    `- Node / Profile: ${takeover.nodeId} / ${takeover.profileId}`,
    ...(safeResolvedUrl ? [`- Last URL: ${safeResolvedUrl}`] : []),
    ...(safeNote ? [`- Resolution Note: ${safeNote}`] : ["- Resolution Note: Cancelled by user"]),
    "Do not immediately request takeover again unless the user asks; report the situation or choose an alternative approach.",
  ];
  return lines.join("\n");
}

export function mergeBrowserProfilesWithMeta(params: {
  profiles: BrowserProfileSummary[];
  metas: BrowserProfileMeta[];
  pausedLeases: ReadonlyMap<string, PausedBrowserLeaseEntry>;
  isStreamActive: (profileId: string) => boolean;
}): BrowserProfileSummary[] {
  const metaByProfile = new Map<string, BrowserProfileMeta>();
  for (const m of params.metas) {
    metaByProfile.set(m.profileId, m);
  }

  const seen = new Set<string>();
  const merged: BrowserProfileSummary[] = [];

  for (const profile of params.profiles) {
    seen.add(profile.profileId);
    const meta = metaByProfile.get(profile.profileId) ?? profile.meta ?? null;
    const fallbackSso =
      !profile.lastSsoHealth && meta?.lastSsoStatus
        ? {
            profileId: profile.profileId,
            status: meta.lastSsoStatus,
            ...(meta.lastSsoUrl ? { currentUrl: meta.lastSsoUrl } : {}),
            checkedAt: meta.lastCheckedAt ?? meta.updatedAt ?? Date.now(),
            ...(meta.lastSsoDetail ? { detail: meta.lastSsoDetail } : {}),
          }
        : undefined;
    const enrichedLeases = profile.leases?.map((lease) => {
      const pausedEntry = params.pausedLeases.get(lease.leaseId);
      if (!pausedEntry) return lease;
      return {
        ...lease,
        paused: true,
        takeoverId: lease.takeoverId ?? pausedEntry.takeoverId,
      };
    });
    merged.push({
      ...profile,
      streamActive: profile.streamActive || params.isStreamActive(profile.profileId),
      lastSsoHealth: profile.lastSsoHealth ?? fallbackSso ?? null,
      meta,
      ...(enrichedLeases ? { leases: enrichedLeases } : {}),
    });
  }

  const metaOnly = params.metas
    .filter((meta) => !seen.has(meta.profileId))
    .sort((a, b) => a.profileId.localeCompare(b.profileId));

  for (const meta of metaOnly) {
    merged.push({
      profileId: meta.profileId,
      activeLeaseCount: 0,
      streamActive: params.isStreamActive(meta.profileId),
      daemonRunning: false,
      sizeBytes: null,
      lastUsedAt: meta.updatedAt ?? null,
      lastSsoHealth: meta.lastSsoStatus
        ? {
            profileId: meta.profileId,
            status: meta.lastSsoStatus,
            ...(meta.lastSsoUrl ? { currentUrl: meta.lastSsoUrl } : {}),
            checkedAt: meta.lastCheckedAt ?? meta.updatedAt ?? Date.now(),
            ...(meta.lastSsoDetail ? { detail: meta.lastSsoDetail } : {}),
          }
        : null,
      meta,
      leases: [],
    });
  }

  return merged;
}

export function extractDoctorReportResponse(raw: unknown): {
  report: NodeDoctorReport | Record<string, unknown>;
  capabilities?: NodeCapabilities;
  acpWarmPool?: AcpWarmPoolDiagnostics;
} {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const candidateReport =
      obj.report && typeof obj.report === "object" && !Array.isArray(obj.report)
        ? (obj.report as Record<string, unknown>)
        : obj;
    const parsedReport = NodeDoctorReportSchema.safeParse(candidateReport);
    const report: NodeDoctorReport | Record<string, unknown> = parsedReport.success
      ? parsedReport.data
      : candidateReport;

    const rawCaps =
      obj.capabilities ??
      (parsedReport.success ? parsedReport.data.capabilities : candidateReport.capabilities);
    const parsedCaps = NodeCapabilitiesSchema.safeParse(rawCaps);
    const rawWarmPool = obj.acpWarmPool ?? (parsedCaps.success ? parsedCaps.data.acpWarmPool : undefined);
    const parsedWarmPool = AcpWarmPoolDiagnosticsSchema.safeParse(rawWarmPool);
    return {
      report,
      ...(parsedCaps.success ? { capabilities: parsedCaps.data } : {}),
      ...(parsedWarmPool.success ? { acpWarmPool: parsedWarmPool.data } : {}),
    };
  }
  return { report: {} };
}

export function extractDoctorSyncResponse(raw: unknown): {
  report: NodeDoctorSyncResult | Record<string, unknown>;
  capabilities?: NodeCapabilities;
  acpWarmPool?: AcpWarmPoolDiagnostics;
} {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const candidateReport =
      obj.report && typeof obj.report === "object" && !Array.isArray(obj.report)
        ? (obj.report as Record<string, unknown>)
        : obj;
    const parsedReport = NodeDoctorSyncResultSchema.safeParse(candidateReport);
    const report: NodeDoctorSyncResult | Record<string, unknown> = parsedReport.success
      ? parsedReport.data
      : candidateReport;

    const rawCaps =
      obj.capabilities ??
      (parsedReport.success
        ? (parsedReport.data.capabilities ?? parsedReport.data.doctor.capabilities)
        : (candidateReport.capabilities ??
          (candidateReport.doctor &&
          typeof candidateReport.doctor === "object" &&
          !Array.isArray(candidateReport.doctor)
            ? (candidateReport.doctor as Record<string, unknown>).capabilities
            : undefined)));
    const parsedCaps = NodeCapabilitiesSchema.safeParse(rawCaps);
    const rawWarmPool =
      obj.acpWarmPool ?? (parsedCaps.success ? parsedCaps.data.acpWarmPool : undefined);
    const parsedWarmPool = AcpWarmPoolDiagnosticsSchema.safeParse(rawWarmPool);
    return {
      report,
      ...(parsedCaps.success ? { capabilities: parsedCaps.data } : {}),
      ...(parsedWarmPool.success ? { acpWarmPool: parsedWarmPool.data } : {}),
    };
  }
  return { report: {} };
}

export function unwrapStreamFramePayload(raw: unknown): BrowserStreamFrame | null {
  const direct = BrowserStreamFrameSchema.safeParse(raw);
  if (direct.success) {
    return direct.data;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const wrapped = raw as { profileId?: unknown; viewerId?: unknown; frame?: unknown };
    if (wrapped.frame && typeof wrapped.frame === "object" && !Array.isArray(wrapped.frame)) {
      const merged = {
        ...(wrapped.frame as Record<string, unknown>),
        ...(typeof wrapped.profileId === "string" && !(wrapped.frame as Record<string, unknown>).profileId
          ? { profileId: wrapped.profileId }
          : {}),
        ...(typeof wrapped.viewerId === "string" && !(wrapped.frame as Record<string, unknown>).viewerId
          ? { viewerId: wrapped.viewerId }
          : {}),
      };
      const parsed = BrowserStreamFrameSchema.safeParse(merged);
      if (parsed.success) {
        return parsed.data;
      }
    }
  }
  return null;
}
